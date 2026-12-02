/**
 * The connection to one linked computer: this daemon is a paired device of
 * that one's wandr, over the same WebSocket protocol as a phone. It keeps
 * that computer's session list and host info, forwards what is asked of its
 * sessions, and passes back what they send. It reconnects by itself.
 */
import {
  PROTOCOL_VERSION,
  type ClientMessage,
  type HostInfo,
  type ServerMessage,
  type SessionInfo,
} from '@wandr/protocol';
import { log } from '../log.ts';
import { UserError } from '../util/errors.ts';
import { isRecord, parseJson } from '../util/guards.ts';
import type { MachineLink } from './links.ts';

const RPC_TIMEOUT_MS = 60_000;
const MIN_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 60_000;

/** A frame about one of that computer's sessions (chat or terminal events). */
export type SessionFrame = Extract<ServerMessage, { sessionId: string }>;

export interface RemoteEvents {
  /** Its sessions or host info changed, or it connected or went away. */
  changed(): void;
  /** A frame for a session there, with that computer's own session id. */
  frame(frame: SessionFrame): void;
  /** It came back after being away: subscriptions must be made again. */
  reconnected(): void;
}

interface Pending {
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class RemoteMachine {
  private ws: WebSocket | undefined;
  private ready = false;
  private closed = false;
  private backoff = MIN_BACKOFF_MS;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private counter = 0;
  private readonly pending = new Map<string, Pending>();
  private everReady = false;
  private readyWaiters: Array<() => void> = [];
  host: HostInfo | undefined;
  /** Its own sessions (not the ones it shows from computers linked to it). */
  sessions: SessionInfo[] = [];
  error: string | undefined;

  constructor(
    readonly link: MachineLink,
    private readonly events: RemoteEvents,
  ) {}

  get online(): boolean {
    return this.ready;
  }

  connect(): void {
    if (this.closed) return;
    const url = new URL('/ws', this.link.url);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    let ws: WebSocket;
    try {
      ws = new WebSocket(url.toString());
    } catch (err) {
      this.lost(err instanceof Error ? err.message : 'cannot connect');
      return;
    }
    this.ws = ws;
    ws.addEventListener('open', () => {
      const hello: ClientMessage = { t: 'hello', v: PROTOCOL_VERSION, token: this.link.token };
      ws.send(JSON.stringify(hello));
    });
    ws.addEventListener('message', (e) => {
      if (typeof e.data === 'string') this.onMessage(e.data);
    });
    ws.addEventListener('close', (e) => {
      if (this.ws !== ws) return;
      this.lost(e.code === 4401 ? 'it no longer accepts this computer: link it again' : 'not reachable');
    });
    ws.addEventListener('error', () => {
      // `close` follows; it says what happened.
    });
  }

  private lost(reason: string): void {
    const was = this.ready;
    this.ready = false;
    this.ws = undefined;
    this.error = reason;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new UserError(`${this.link.name} is ${reason}.`));
    }
    this.pending.clear();
    if (was) this.events.changed();
    if (this.closed) return;
    this.retry = setTimeout(() => this.connect(), this.backoff);
    this.backoff = Math.min(MAX_BACKOFF_MS, this.backoff * 2);
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.retry);
    this.ws?.close();
    this.ws = undefined;
    this.ready = false;
  }

  private onMessage(text: string): void {
    const raw = parseJson(text);
    if (!isRecord(raw) || typeof raw['t'] !== 'string') return;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- frames from a wandr daemon, typed by the protocol
    const msg = raw as unknown as ServerMessage;
    switch (msg.t) {
      case 'ready':
        this.host = msg.host;
        this.ready = true;
        this.error = undefined;
        this.backoff = MIN_BACKOFF_MS;
        if (this.everReady) this.events.reconnected();
        this.everReady = true;
        for (const w of this.readyWaiters.splice(0)) w();
        this.events.changed();
        return;
      case 'sessions':
        // Only that computer's own: the ones it shows from its links are theirs to tell.
        this.sessions = msg.sessions.filter((s) => s.machine === undefined);
        this.events.changed();
        return;
      case 'res': {
        const p = this.pending.get(msg.id);
        if (p === undefined) return;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg.data);
        else p.reject(new UserError(msg.error));
        return;
      }
      case 'error':
        log.debug(`${this.link.name}: ${msg.code}: ${msg.message}`);
        return;
      case 'pong':
        return;
      case 'chat.snapshot':
      case 'chat.item':
      case 'chat.delta':
      case 'term.snapshot':
      case 'term.data':
      case 'term.exit':
        this.events.frame(msg);
        return;
      default: {
        const never: never = msg;
        return never;
      }
    }
  }

  /** Resolves once connected and signed in; fails after `timeoutMs`. */
  whenReady(timeoutMs = 15_000): Promise<void> {
    if (this.ready) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.readyWaiters = this.readyWaiters.filter((w) => w !== done);
        reject(new UserError(`${this.link.name} is ${this.error ?? 'not reachable'}.`));
      }, timeoutMs);
      const done = (): void => {
        clearTimeout(timer);
        resolve();
      };
      this.readyWaiters.push(done);
    });
  }

  /** Sends a message that has no answer (an approval, a keystroke). False when not connected. */
  send(msg: ClientMessage): boolean {
    if (!this.ready || this.ws === undefined) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  /** Asks it something and resolves with its answer. `msg` gets an id of this connection. */
  rpc(msg: Extract<ClientMessage, { id: string }>, timeoutMs = RPC_TIMEOUT_MS): Promise<unknown> {
    if (!this.ready || this.ws === undefined) {
      return Promise.reject(new UserError(`${this.link.name} is ${this.error ?? 'not connected'}.`));
    }
    this.counter += 1;
    const id = `m${this.counter}`;
    const ws = this.ws;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new UserError(`${this.link.name} did not answer.`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ ...msg, id }));
    });
  }
}
