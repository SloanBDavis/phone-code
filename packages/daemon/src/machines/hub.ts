/**
 * Linked computers, as the app sees them through this one.
 *
 * A session on a linked computer is listed here as `<machine>~<its id>`,
 * marked with SessionInfo.machine. What a client asks of such a session goes
 * through a tunnel: a connection to that computer of the client's own (one
 * per client and computer), so subscriptions, replays and answers pass
 * through one to one, with only the ids translated. One more connection per
 * computer, the hub's own, keeps its session list and host info, and tells
 * this computer's phones when a chat there needs them.
 */
import { hostname } from 'node:os';
import type {
  ChatItem,
  ClientMessage,
  MachineInfo,
  PairResponse,
  ServerMessage,
  SessionInfo,
} from '@wandr/protocol';
import { log } from '../log.ts';
import type { AttentionReason } from '../sessions/types.ts';
import { UserError } from '../util/errors.ts';
import { randomId } from '../util/files.ts';
import { isRecord } from '../util/guards.ts';
import { LinkStore, type MachineLink } from './links.ts';
import { RemoteMachine, type SessionFrame } from './remote.ts';

/** Between a machine's id and its own session id in the ids shown here. */
export const SEP = '~';

export function splitId(id: string): { machine: string; id: string } | undefined {
  const at = id.indexOf(SEP);
  return at <= 0 ? undefined : { machine: id.slice(0, at), id: id.slice(at + 1) };
}

/** A pairing link (https://host/#/pair?c=CODE), or an origin and a code. */
export function parsePairLink(input: string): { origin: string; code: string } {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new UserError('That is not a link: copy the pairing link the other computer shows (wandr pair).');
  }
  const hash = new URLSearchParams(url.hash.replace(/^#\/?pair\??/, ''));
  const code = hash.get('c') ?? url.searchParams.get('c');
  if (code === null || code === '') throw new UserError('That link has no pairing code in it.');
  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    throw new UserError('Only http(s) links can be linked.');
  return { origin: url.origin, code };
}

/** A session there, as listed here. */
function asLocal(s: SessionInfo, m: MachineLink): SessionInfo {
  return {
    ...s,
    id: `${m.id}${SEP}${s.id}`,
    ...(s.parentId === undefined ? {} : { parentId: `${m.id}${SEP}${s.parentId}` }),
    machine: { id: m.id, name: m.name },
  };
}

/** Results that carry a session there: as listed here. */
function localResult(data: unknown, m: MachineLink): unknown {
  if (isRecord(data) && typeof data['id'] === 'string' && typeof data['kind'] === 'string' && 'cwd' in data) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a SessionInfo from a wandr daemon
    return asLocal(data as unknown as SessionInfo, m);
  }
  if (Array.isArray(data)) {
    return data.map((r) =>
      isRecord(r) && typeof r['sessionId'] === 'string'
        ? { ...r, sessionId: `${m.id}${SEP}${r['sessionId']}` }
        : r,
    );
  }
  return data;
}

export interface HubEvents {
  /** The list of sessions there (or which computers are online) changed. */
  changed(): void;
  /** A chat there needs the user, or finished a turn. */
  attention(session: SessionInfo, reason: AttentionReason): void;
}

/** What a client connection gets from its tunnels. */
export interface TunnelClient {
  send(msg: ServerMessage): void;
  /** Sessions there it subscribes to, as listed here. */
  readonly subs: ReadonlySet<string>;
}

/** One client's connections to the linked computers. */
export class Tunnels {
  private readonly open = new Map<string, RemoteMachine>();

  constructor(
    private readonly hub: Hub,
    private readonly client: TunnelClient,
  ) {}

  private tunnel(machine: string): { remote: RemoteMachine; link: MachineLink } {
    const link = this.hub.link(machine);
    let remote = this.open.get(machine);
    if (remote === undefined) {
      remote = new RemoteMachine(link, {
        changed: () => undefined,
        frame: (f) => this.client.send({ ...f, sessionId: `${link.id}${SEP}${f.sessionId}` }),
        reconnected: () => {
          // A fresh snapshot of each session there this client looks at.
          for (const id of this.client.subs) {
            const split = splitId(id);
            if (split?.machine === machine) this.open.get(machine)?.send({ t: 'sub', sessionId: split.id });
          }
        },
      });
      this.open.set(machine, remote);
      remote.connect();
    }
    return { remote, link };
  }

  /** Sends a message about a session there (sub, approvals, keystrokes …). */
  send(machine: string, msg: ClientMessage): void {
    const { remote } = this.tunnel(machine);
    if (!remote.send(msg)) {
      // Not connected yet: it goes once it is (sub and the like should not be lost).
      void remote.whenReady().then(
        () => remote.send(msg),
        () => undefined,
      );
    }
  }

  /** Asks it something; the answer, its sessions as listed here. */
  async rpc(machine: string, msg: Extract<ClientMessage, { id: string }>): Promise<unknown> {
    const { remote, link } = this.tunnel(machine);
    await remote.whenReady();
    return localResult(await remote.rpc(msg), link);
  }

  close(): void {
    for (const r of this.open.values()) r.close();
    this.open.clear();
  }
}

export class Hub {
  private readonly remotes = new Map<string, RemoteMachine>();
  /** Waiting for a snapshot of a session there (snapshot()), by `<machine>~<its id>`. */
  private readonly snapshots = new Map<string, (items: ChatItem[]) => void>();
  /** Status last seen per session there: a change to `waiting` or a turn ending is news. */
  private readonly statuses = new Map<string, string>();

  private constructor(
    private readonly store: LinkStore,
    private readonly events: HubEvents,
  ) {}

  static async load(path: string, events: HubEvents): Promise<Hub> {
    const hub = new Hub(await LinkStore.load(path), events);
    for (const link of hub.store.all()) hub.watch(link);
    return hub;
  }

  private watch(link: MachineLink): void {
    const remote = new RemoteMachine(link, {
      changed: () => {
        this.notice(remote);
        this.events.changed();
      },
      frame: (f) => {
        if (f.t !== 'chat.snapshot') return;
        this.snapshots.get(`${link.id}${SEP}${f.sessionId}`)?.(f.items);
      },
      reconnected: () => undefined,
    });
    this.remotes.set(link.id, remote);
    remote.connect();
  }

  /** Chats there that started waiting for the user, or ended a turn, since last seen. */
  private notice(remote: RemoteMachine): void {
    for (const s of remote.sessions) {
      const key = `${remote.link.id}${SEP}${s.id}`;
      const before = this.statuses.get(key);
      this.statuses.set(key, s.status);
      if (before === undefined || before === s.status) continue;
      if (s.status === 'waiting') this.events.attention(asLocal(s, remote.link), 'waiting');
      else if (before === 'running' && s.status === 'idle')
        this.events.attention(asLocal(s, remote.link), 'turn');
    }
  }

  link(id: string): MachineLink {
    const link = this.remotes.get(id)?.link;
    if (link === undefined) throw new UserError('That computer is not linked any more.');
    return link;
  }

  machines(): MachineInfo[] {
    const out: MachineInfo[] = [];
    for (const r of this.remotes.values()) {
      const m: MachineInfo = { id: r.link.id, name: r.link.name, url: r.link.url, online: r.online };
      if (r.error !== undefined && !r.online) m.error = r.error;
      if (r.link.platform !== undefined) m.platform = r.link.platform;
      out.push(m);
    }
    return out;
  }

  /** The sessions on every linked computer, as listed here. */
  sessions(): SessionInfo[] {
    return [...this.remotes.values()].flatMap((r) => r.sessions.map((s) => asLocal(s, r.link)));
  }

  /** A client's tunnels (closed with the client). */
  tunnels(client: TunnelClient): Tunnels {
    return new Tunnels(this, client);
  }

  /**
   * Links another computer from a pairing link it shows: pairs with it as a
   * device named after this computer, and keeps its token.
   */
  async add(pairLink: string, ownOrigin?: string): Promise<MachineInfo> {
    const { origin, code } = parsePairLink(pairLink);
    if (ownOrigin !== undefined && origin === ownOrigin) throw new UserError('That is this computer.');
    let res: Response;
    try {
      res = await fetch(new URL('/api/pair', origin), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          code,
          deviceName: `wandr on ${hostname()}`,
          clientId: `machine-${randomId(9)}`,
        }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new UserError(`Could not reach ${origin}.`);
    }
    const body: unknown = await res.json().catch(() => undefined);
    if (!res.ok) {
      const error =
        isRecord(body) && typeof body['error'] === 'string' ? body['error'] : `HTTP ${res.status}`;
      throw new UserError(`${origin} said: ${error}`);
    }
    if (!isRecord(body) || typeof body['token'] !== 'string' || typeof body['deviceId'] !== 'string') {
      throw new UserError(`${origin} did not answer like wandr.`);
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- checked above, the rest is informational
    const pair = body as unknown as PairResponse;
    const existing = this.store.all().find((l) => l.url === origin);
    const link: MachineLink = {
      id: existing?.id ?? this.store.newId(),
      name: pair.host.name || new URL(origin).hostname,
      url: origin,
      token: pair.token,
      deviceId: pair.deviceId,
      ...(pair.host.platform ? { platform: pair.host.platform } : {}),
      linkedAt: Date.now(),
    };
    await this.store.add(link);
    this.remotes.get(link.id)?.close();
    this.watch(link);
    this.events.changed();
    log.info(`linked ${link.name} (${origin})`);
    const info = this.machines().find((m) => m.id === link.id);
    if (info === undefined) throw new UserError('The link was saved, but cannot be listed.');
    return info;
  }

  /** Forgets a linked computer, and signs this one out of it when it can. */
  async remove(id: string): Promise<void> {
    const link = await this.store.remove(id);
    if (link === undefined) throw new UserError('That computer is not linked.');
    this.remotes.get(id)?.close();
    this.remotes.delete(id);
    for (const key of this.statuses.keys()) if (key.startsWith(`${id}${SEP}`)) this.statuses.delete(key);
    this.events.changed();
    await fetch(new URL('/api/unpair', link.url), {
      method: 'POST',
      headers: { authorization: `Bearer ${link.token}` },
      signal: AbortSignal.timeout(10_000),
    }).catch(() => undefined);
  }

  close(): void {
    for (const r of this.remotes.values()) r.close();
  }

  /** Asks a linked computer something, over the hub's own connection; sessions in the answer as listed here. */
  async call(machine: string, msg: Extract<ClientMessage, { id: string }>): Promise<unknown> {
    const remote = this.remotes.get(machine);
    if (remote === undefined) throw new UserError('That computer is not linked any more.');
    await remote.whenReady();
    return localResult(await remote.rpc(msg), remote.link);
  }

  /** The items of a chat there, as they are now (`id` is its own id there). */
  async snapshot(machine: string, id: string): Promise<ChatItem[]> {
    const remote = this.remotes.get(machine);
    if (remote === undefined) throw new UserError('That computer is not linked any more.');
    await remote.whenReady();
    const key = `${machine}${SEP}${id}`;
    try {
      return await new Promise<ChatItem[]>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new UserError(`${remote.link.name} did not send the chat.`)),
          30_000,
        );
        this.snapshots.set(key, (items) => {
          clearTimeout(timer);
          resolve(items);
        });
        remote.send({ t: 'sub', sessionId: id });
      });
    } finally {
      this.snapshots.delete(key);
      remote.send({ t: 'unsub', sessionId: id });
    }
  }

  /** An image of a session there, fetched with this computer's token for it. */
  async image(machine: string, path: string): Promise<Response> {
    const link = this.link(machine);
    return fetch(new URL(path, link.url), {
      headers: { authorization: `Bearer ${link.token}` },
      signal: AbortSignal.timeout(30_000),
    });
  }
}

export type { SessionFrame };
