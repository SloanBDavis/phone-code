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
  UnlinkResult,
} from '@wandr/protocol';
import { log } from '../log.ts';
import type { AttentionReason } from '../sessions/types.ts';
import { UserError } from '../util/errors.ts';
import { randomId } from '../util/files.ts';
import { isLoopbackHost } from '../net/transport.ts';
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
  // The device token would cross the network in the clear.
  if (url.protocol === 'http:' && !isLoopbackHost(url.hostname))
    throw new UserError(
      'That link is plain http: only an https link can be linked (http only for this same computer, localhost).',
    );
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

/** Requests answered with a SessionInfo (RpcResults). */
const SESSION_ANSWERS: ReadonlySet<ClientMessage['t']> = new Set([
  'session.create',
  'session.rename',
  'session.archive',
  'git.watch',
]);

/** The answer to a request of type `t` there, with the sessions in it as listed here. */
export function localResult(t: ClientMessage['t'], data: unknown, m: MachineLink): unknown {
  if (SESSION_ANSWERS.has(t) && isRecord(data) && typeof data['id'] === 'string') {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the SessionInfo a wandr daemon answers these with
    return asLocal(data as unknown as SessionInfo, m);
  }
  // ResumableSession[]: those already in wandr name their session.
  if (t === 'history.list' && Array.isArray(data)) {
    return data.map((r: unknown) =>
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
  /** A frame of a session there, its id as listed here. */
  frame(msg: SessionFrame): void;
  /** Anything else for the client (an error the other computer reported). */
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
    private readonly closed: (t: Tunnels) => void,
  ) {}

  private tunnel(machine: string): { remote: RemoteMachine; link: MachineLink } {
    const link = this.hub.link(machine);
    const open = this.open.get(machine);
    if (open !== undefined) return { remote: open, link };
    const remote = new RemoteMachine(link, {
      changed: () => undefined,
      frame: (f) => this.client.frame({ ...f, sessionId: `${link.id}${SEP}${f.sessionId}` }),
      ready: () => {
        // Each session there this client looks at, with a fresh snapshot: the
        // first time, and after the other computer was away.
        for (const id of this.client.subs) {
          const split = splitId(id);
          if (split?.machine === machine) remote.send({ t: 'sub', sessionId: split.id });
        }
      },
      error: (e) => {
        // About this tunnel's own sign-in, not the client's: an app would take it as being unpaired.
        if (e.code !== 'unauthorized' && e.code !== 'version') this.client.send(e);
      },
    });
    this.open.set(machine, remote);
    remote.connect();
    return { remote, link };
  }

  /** Sends a message about a session there (sub, approvals, keystrokes …). */
  send(machine: string, msg: ClientMessage): void {
    const { remote } = this.tunnel(machine);
    if (remote.send(msg)) return;
    // Not connected: subscriptions are made on `ready` from the client's subs,
    // however long that takes; the rest goes once it is connected, if soon.
    if (msg.t === 'sub') return;
    void this.later(remote, msg);
  }

  private async later(remote: RemoteMachine, msg: ClientMessage): Promise<void> {
    try {
      await remote.whenReady();
    } catch {
      return;
    }
    remote.send(msg);
  }

  /** Asks it something; the answer, its sessions as listed here. */
  async rpc(machine: string, msg: Extract<ClientMessage, { id: string }>): Promise<unknown> {
    const { remote, link } = this.tunnel(machine);
    await remote.whenReady();
    return localResult(msg.t, await remote.rpc(msg), link);
  }

  /**
   * Closes the tunnel to a computer that was unlinked or linked again (its
   * token changed). Linked again, it opens anew if this client looks at a
   * session there.
   */
  drop(machine: string, reopen: boolean): void {
    const remote = this.open.get(machine);
    if (remote === undefined) return;
    remote.close();
    this.open.delete(machine);
    if (reopen && [...this.client.subs].some((id) => splitId(id)?.machine === machine)) this.tunnel(machine);
  }

  close(): void {
    for (const r of this.open.values()) r.close();
    this.open.clear();
    this.closed(this);
  }
}

export class Hub {
  private readonly remotes = new Map<string, RemoteMachine>();
  /** Every client's tunnels, to close those to a computer that is unlinked or linked again. */
  private readonly live = new Set<Tunnels>();
  /** Waiting for a snapshot of a session there (snapshot()), by `<machine>~<its id>`. */
  private readonly snapshots = new Map<string, (items: ChatItem[]) => void>();
  /** The snapshot being fetched for each such key, shared by everyone who asks meanwhile. */
  private readonly fetching = new Map<string, Promise<ChatItem[]>>();
  /** Status last seen per session there: a change to `waiting` or a turn ending is news. */
  private readonly statuses = new Map<string, string>();

  private constructor(
    private readonly store: LinkStore,
    private readonly events: HubEvents,
    /** This daemon's instance id (/api/health), to know a link back to itself. */
    private readonly instance: string,
  ) {}

  static async load(path: string, events: HubEvents, instance: string): Promise<Hub> {
    const hub = new Hub(await LinkStore.load(path), events, instance);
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
      ready: () => undefined,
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

  /** Is that linked computer connected now? */
  online(machine: string): boolean {
    return this.remotes.get(machine)?.online === true;
  }

  /** A client's tunnels (closed with the client). */
  tunnels(client: TunnelClient): Tunnels {
    const t = new Tunnels(this, client, (closed) => this.live.delete(closed));
    this.live.add(t);
    return t;
  }

  /** The instance id a wandr at `origin` reports; undefined from one too old to say. */
  private async instanceOf(origin: string): Promise<string | undefined> {
    let body: unknown;
    try {
      const res = await fetch(new URL('/api/health', origin), { signal: AbortSignal.timeout(15_000) });
      body = await res.json();
    } catch {
      throw new UserError(`Could not reach ${origin}.`);
    }
    return isRecord(body) && typeof body['instance'] === 'string' ? body['instance'] : undefined;
  }

  /**
   * Links another computer from a pairing link it shows: pairs with it as a
   * device named after this computer, and keeps its token.
   */
  async add(pairLink: string, ownOrigin?: string): Promise<MachineInfo> {
    const { origin, code } = parsePairLink(pairLink);
    if (ownOrigin !== undefined && origin === ownOrigin) throw new UserError('That is this computer.');
    // A URL proves little (localhost, a tailnet name and a tunnel can all lead
    // here): ask which wandr it is before pairing with it.
    const instance = await this.instanceOf(origin);
    if (instance === this.instance) throw new UserError('That is this computer.');
    const same = instance === undefined ? undefined : this.store.all().find((l) => l.instance === instance);
    if (same !== undefined && same.url !== origin)
      throw new UserError(`That is ${same.name}, already linked (${same.url}).`);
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
      ...(instance === undefined ? {} : { instance }),
      linkedAt: Date.now(),
    };
    await this.store.add(link);
    this.remotes.get(link.id)?.close();
    this.watch(link);
    // Linked again: the connections made with the old token close, and the token goes.
    for (const t of this.live) t.drop(link.id, true);
    if (existing !== undefined) {
      const failed = await this.signOut(existing);
      if (failed !== undefined) log.warn(`could not sign out the old link to ${existing.name}: ${failed}`);
    }
    this.events.changed();
    log.info(`linked ${link.name} (${origin})`);
    const info = this.machines().find((m) => m.id === link.id);
    if (info === undefined) throw new UserError('The link was saved, but cannot be listed.');
    return info;
  }

  /** Signs this computer out of a linked one (its token there); why it could not, if it could not. */
  private async signOut(link: MachineLink): Promise<string | undefined> {
    try {
      const res = await fetch(new URL('/api/unpair', link.url), {
        method: 'POST',
        headers: { authorization: `Bearer ${link.token}` },
        signal: AbortSignal.timeout(10_000),
      });
      await res.body?.cancel();
      // 401: the token does not work there any more anyway.
      return res.ok || res.status === 401 ? undefined : `it answered HTTP ${res.status}`;
    } catch {
      return 'it is not reachable';
    }
  }

  /**
   * Forgets a linked computer, and signs this one out of it. When that fails
   * (it is offline), it is forgotten here all the same, and the answer says
   * how to revoke this computer there.
   */
  async remove(id: string): Promise<UnlinkResult> {
    const link = await this.store.remove(id);
    if (link === undefined) throw new UserError('That computer is not linked.');
    this.remotes.get(id)?.close();
    this.remotes.delete(id);
    for (const t of this.live) t.drop(id, false);
    for (const key of this.statuses.keys()) if (key.startsWith(`${id}${SEP}`)) this.statuses.delete(key);
    this.events.changed();
    const failed = await this.signOut(link);
    if (failed === undefined) return { signedOut: true };
    log.warn(`unlinked ${link.name}, but could not sign out of it: ${failed}`);
    return {
      signedOut: false,
      warning:
        `Unlinked here, but this computer could not be signed out of ${link.name} (${failed}): its access there still works. ` +
        `To end it, run \`wandr revoke ${link.deviceId}\` on ${link.name} (\`wandr devices\` there lists it as "wandr on ${hostname()}").`,
    };
  }

  close(): void {
    for (const r of this.remotes.values()) r.close();
  }

  /** Asks a linked computer something, over the hub's own connection; sessions in the answer as listed here. */
  async call(machine: string, msg: Extract<ClientMessage, { id: string }>): Promise<unknown> {
    const remote = this.remotes.get(machine);
    if (remote === undefined) throw new UserError('That computer is not linked any more.');
    await remote.whenReady();
    return localResult(msg.t, await remote.rpc(msg), remote.link);
  }

  /** The items of a chat there, as they are now (`id` is its own id there). */
  snapshot(machine: string, id: string): Promise<ChatItem[]> {
    const key = `${machine}${SEP}${id}`;
    // One subscription per chat at a time: whoever asks meanwhile gets the same answer.
    const fetching = this.fetching.get(key);
    if (fetching !== undefined) return fetching;
    const p = this.fetchSnapshot(machine, id, key).finally(() => this.fetching.delete(key));
    this.fetching.set(key, p);
    return p;
  }

  private async fetchSnapshot(machine: string, id: string, key: string): Promise<ChatItem[]> {
    const remote = this.remotes.get(machine);
    if (remote === undefined) throw new UserError('That computer is not linked any more.');
    await remote.whenReady();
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
