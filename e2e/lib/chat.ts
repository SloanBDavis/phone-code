/**
 * One chat over a raw websocket, for protocol-level tests: its transcript and
 * SessionInfo as a client sees them, and what a client can ask of it.
 */
import { expect } from '@playwright/test';
import type { Daemon } from './daemon.ts';
import { record } from './json.ts';
import { call, item, latestSessions, list, newChat } from './protocol.ts';
import { WsClient } from './ws.ts';

export type Item = Record<string, unknown>;

/** Is something about this item still going on? */
function isOpen(i: Item): boolean {
  if (i['kind'] === 'text' || i['kind'] === 'thinking') return i['streaming'] === true;
  if (i['kind'] === 'tool') return i['status'] === 'running';
  return (i['kind'] === 'permission' || i['kind'] === 'question') && i['status'] === 'pending';
}

let folders = 0;

export class Chat {
  private constructor(
    readonly ws: WsClient,
    readonly id: string,
    /** The chat's folder, under the daemon's HOME. */
    readonly folder: string,
  ) {}

  /**
   * A new chat with `agent`, subscribed, in a folder of its own (or in `folder`);
   * `params` are more of session.create's (e.g. a permissionMode).
   */
  static async open(
    daemon: Daemon,
    agent: string,
    folder?: string,
    params: Record<string, unknown> = {},
  ): Promise<Chat> {
    const ws = await WsClient.connect(daemon, await daemon.pairToken());
    const name = daemon.folder(folder ?? `chat-${agent}-${++folders}`);
    return new Chat(ws, await newChat(ws, agent, name, params), name).subscribe();
  }

  /** The same chat on a new connection, as after a restart of the daemon. */
  async reopen(daemon: Daemon): Promise<Chat> {
    this.ws.close();
    const ws = await WsClient.connect(daemon, await daemon.pairToken());
    return new Chat(ws, this.id, this.folder).subscribe();
  }

  private async subscribe(): Promise<this> {
    this.ws.send({ t: 'sub', sessionId: this.id });
    await this.ws.waitFor((f) => f.t === 'chat.snapshot' && f['sessionId'] === this.id);
    // Listed too: `statuses` starts with the status the chat was found in.
    await this.ws.until(() => this.info()['id'] === this.id);
    return this;
  }

  close(): void {
    this.ws.close();
  }

  // ------------------------------------------------------- what a client sees

  /** The transcript: items in the order they first came, each in its latest state. */
  items(): Item[] {
    const latest = new Map<string, Item>();
    for (const f of this.ws.frames) {
      if (f['sessionId'] !== this.id) continue;
      if (f.t === 'chat.snapshot') for (const it of list(f['items'])) latest.set(String(it['id']), it);
      if (f.t === 'chat.item') latest.set(String(item(f)['id']), item(f));
    }
    return [...latest.values()];
  }

  /** The transcript's items of one kind. */
  of(kind: string): Item[] {
    return this.items().filter((i) => i['kind'] === kind);
  }

  /** What the user said and how each turn ended, in order: `['hello', '(completed)']`. */
  story(): string[] {
    return this.items()
      .filter((i) => i['kind'] === 'user' || i['kind'] === 'turn')
      .map((i) => (i['kind'] === 'user' ? String(i['text']) : `(${String(i['outcome'])})`));
  }

  /** The agent's last message. */
  lastText(): string {
    const text = this.of('text').at(-1)?.['text'];
    return typeof text === 'string' ? text : '';
  }

  /** How many pieces of streamed text came (`chat.delta`). */
  deltas(): number {
    return this.ws.frames.filter((f) => f.t === 'chat.delta' && f['sessionId'] === this.id).length;
  }

  /** Items with something still going on: streaming text, a running tool, a pending ask. */
  open(): Item[] {
    return this.items().filter(isOpen);
  }

  /** The chat's SessionInfo, as last pushed. */
  info(): Record<string, unknown> {
    return latestSessions(this.ws).find((s) => s['id'] === this.id) ?? {};
  }

  /** Every status this connection saw the chat in, in order. */
  statuses(): string[] {
    const seen: string[] = [];
    for (const f of this.ws.frames) {
      if (f.t !== 'sessions') continue;
      const status = list(f['sessions']).find((s) => s['id'] === this.id)?.['status'];
      if (typeof status === 'string' && status !== seen.at(-1)) seen.push(status);
    }
    return seen;
  }

  // ------------------------------------------------------ what a client asks

  /** `chat.send`; the id the message got. */
  async send(text: string, extra: Record<string, unknown> = {}): Promise<string> {
    const data = await call(this.ws, { t: 'chat.send', sessionId: this.id, text, ...extra });
    return String(record(data)['itemId']);
  }

  /** Sends `text` and waits for the next turn to end; how it ended. */
  async turn(text: string): Promise<unknown> {
    const before = this.of('turn').length;
    await this.send(text);
    return (await this.turns(before + 1)).at(-1);
  }

  /** Any other chat message of the protocol: `tell('chat.interrupt')`. */
  tell(t: string, fields: Record<string, unknown> = {}): void {
    this.ws.send({ t, sessionId: this.id, ...fields });
  }

  async archive(): Promise<void> {
    await call(this.ws, { t: 'session.archive', sessionId: this.id, archived: true });
  }

  // ----------------------------------------------------------------- waiting

  /** Waits for `cond`. When it does not come, the caller's `expect` says what is missing. */
  private async until(cond: () => boolean, ms = 10_000): Promise<void> {
    await this.ws.until(cond, ms).catch(() => undefined);
  }

  /** Waits for an item like `want` (in its latest state). */
  async item(want: Item): Promise<Item> {
    const find = (): Item | undefined =>
      this.items().find((i) => Object.entries(want).every(([k, v]) => i[k] === v));
    await this.until(() => find() !== undefined);
    const found = find();
    expect(found, `an item like ${JSON.stringify(want)}`).toBeDefined();
    return record(found);
  }

  /** Waits until `n` turns have ended; how each ended. */
  async turns(n: number): Promise<unknown[]> {
    await this.until(() => this.of('turn').length >= n, 20_000);
    const outcomes = this.of('turn').map((i) => i['outcome']);
    expect(outcomes).toHaveLength(n);
    return outcomes;
  }

  /** Waits until the chat's status is `status`. */
  async status(status: string): Promise<void> {
    await this.until(() => this.info()['status'] === status);
    expect(this.info()['status']).toBe(status);
  }

  /** Waits until exactly these messages wait in the queue (`SessionInfo.queued`). */
  async queued(ids: string[]): Promise<void> {
    const waiting = (): unknown[] => list(this.info()['queued'] ?? []).map((m) => m['id']);
    await this.until(() => waiting().join() === ids.join());
    expect(waiting()).toEqual(ids);
  }

  /** Waits until the chat rests in `status`; nothing in it may still be going on or waiting to go out. */
  async settled(status: string): Promise<void> {
    await this.status(status);
    expect(this.open()).toEqual([]);
    expect(this.info()['queued']).toBeUndefined();
  }
}
