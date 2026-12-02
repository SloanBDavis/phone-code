/**
 * The hub and its connections against a stand-in for another computer's
 * wandr: a WebSocket server that speaks just enough of the protocol.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PROTOCOL_VERSION, type SessionInfo } from '@wandr/protocol';
import { isRecord, parseJson } from '../util/guards.ts';
import { type ClientContext, Connection, ConnectionRegistry, type WsData } from '../ws-client.ts';
import { Hub, localResult, type TunnelClient } from './hub.ts';
import { LinkStore, type MachineLink } from './links.ts';
import { RemoteMachine, type RemoteEvents } from './remote.ts';

type Sock = Bun.ServerWebSocket<{ n: number }>;

/** Another computer's wandr, as far as a linked computer sees it. */
class FakeWandr {
  /** Messages received after `hello`, per connection (1, 2, …). */
  readonly got: Array<{ n: number; msg: Record<string, unknown> }> = [];
  readonly sockets = new Set<Sock>();
  connections = 0;
  instance = 'other-instance';
  unpairStatus = 200;
  unpaired = 0;
  sessions: SessionInfo[] = [];
  /** How to answer `hello`: ready, or refuse the token. */
  accept = true;
  private readonly server: Bun.Server<{ n: number }>;

  constructor() {
    this.server = Bun.serve<{ n: number }>({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (req, server) => {
        const path = new URL(req.url).pathname;
        if (path === '/ws') {
          this.connections += 1;
          return server.upgrade(req, { data: { n: this.connections } })
            ? undefined
            : new Response('no', { status: 400 });
        }
        if (path === '/api/health') return Response.json({ ok: true, version: '0', instance: this.instance });
        if (path === '/api/unpair') {
          this.unpaired += 1;
          return Response.json({ ok: this.unpairStatus === 200 }, { status: this.unpairStatus });
        }
        return new Response('not found', { status: 404 });
      },
      websocket: {
        open: (ws) => {
          this.sockets.add(ws);
        },
        close: (ws) => {
          this.sockets.delete(ws);
        },
        message: (ws, raw) => {
          const msg = parseJson(String(raw));
          if (!isRecord(msg)) return;
          if (msg['t'] === 'hello') {
            if (!this.accept) {
              ws.send(JSON.stringify({ t: 'error', code: 'unauthorized', message: 'invalid token' }));
              ws.close(4401, 'invalid token');
              return;
            }
            ws.send(JSON.stringify({ t: 'ready', v: 1, host: { name: 'box' }, deviceId: 'dev1' }));
            ws.send(JSON.stringify({ t: 'sessions', sessions: this.sessions }));
            return;
          }
          this.got.push({ n: ws.data.n, msg });
          if (msg['t'] === 'sub') {
            ws.send(
              JSON.stringify({
                t: 'chat.snapshot',
                sessionId: msg['sessionId'],
                seq: 1,
                items: [],
                live: false,
              }),
            );
          }
        },
      },
    });
  }

  get url(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }

  /** Sends a frame to every connection. */
  broadcast(frame: unknown): void {
    for (const ws of this.sockets) ws.send(JSON.stringify(frame));
  }

  /** Drops every connection, as a restart would. */
  drop(): void {
    for (const ws of this.sockets) ws.close(1001, 'restarting');
  }

  subs(id: string): number[] {
    return this.got.filter((g) => g.msg['t'] === 'sub' && g.msg['sessionId'] === id).map((g) => g.n);
  }

  stop(): void {
    void this.server.stop(true);
  }
}

const session = (id: string, extra: Partial<SessionInfo> = {}): SessionInfo => ({
  id,
  kind: 'agent',
  title: id,
  cwd: '/tmp',
  status: 'idle',
  createdAt: 1,
  updatedAt: 1,
  ...extra,
});

async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('timed out');
    // oxlint-disable-next-line no-await-in-loop -- polling, one look after another
    await Bun.sleep(10);
  }
}

/** What a promise fails with ('' when it does not). */
async function failure(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return '';
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).toReversed()) {
    // oxlint-disable-next-line no-await-in-loop -- undo in order
    await f();
  }
});

function fake(): FakeWandr {
  const f = new FakeWandr();
  cleanup.push(() => f.stop());
  return f;
}

const linkTo = (f: FakeWandr, extra: Partial<MachineLink> = {}): MachineLink => ({
  id: 'bx1',
  name: 'box',
  url: f.url,
  token: 't'.repeat(40),
  deviceId: 'dev1',
  linkedAt: 1,
  ...extra,
});

function counting(): RemoteEvents & { n: { changed: number; ready: number; errors: string[] } } {
  const n = { changed: 0, ready: 0, errors: [] as string[] };
  return {
    n,
    changed: () => (n.changed += 1),
    frame: () => undefined,
    ready: () => (n.ready += 1),
    error: (e) => n.errors.push(e.code),
  };
}

function remote(f: FakeWandr, backoffMs?: number): { r: RemoteMachine; n: ReturnType<typeof counting>['n'] } {
  const events = counting();
  const r = new RemoteMachine(linkTo(f), events, backoffMs);
  cleanup.push(() => r.close());
  r.connect();
  return { r, n: events.n };
}

async function hubWith(links: MachineLink[], changed = (): void => undefined): Promise<Hub> {
  const dir = await mkdtemp(join(tmpdir(), 'wandr-hub-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'links.json');
  await writeFile(path, JSON.stringify({ v: 1, links }));
  const hub = await Hub.load(path, { changed, attention: () => undefined }, 'this-instance');
  cleanup.push(() => hub.close());
  return hub;
}

describe('ids as listed here', () => {
  const m = { id: 'bx1', name: 'box', url: 'https://box', token: '', deviceId: '', linkedAt: 0 };

  test('a session in an answer, by what was asked', () => {
    expect(localResult('session.create', session('abc', { parentId: 'p' }), m)).toMatchObject({
      id: 'bx1~abc',
      parentId: 'bx1~p',
      machine: { id: 'bx1', name: 'box' },
    });
    expect(localResult('git.watch', session('abc'), m)).toMatchObject({ id: 'bx1~abc' });
    expect(localResult('history.list', [{ sessionId: 'abc', id: 'n1' }, { id: 'n2' }], m)).toEqual([
      { sessionId: 'bx1~abc', id: 'n1' },
      { id: 'n2' },
    ]);
  });

  test('answers that only look like a session are left alone', () => {
    const lookalike = { id: 'x', kind: 'file', cwd: '/' };
    expect(localResult('fs.list', lookalike, m)).toBe(lookalike);
    expect(localResult('chat.send', { itemId: 'i1' }, m)).toEqual({ itemId: 'i1' });
    const list = [{ sessionId: 'abc' }];
    expect(localResult('session.commands', list, m)).toBe(list);
  });
});

describe('the connection to a linked computer', () => {
  test('its list is news only when it changed, not every time it is sent', async () => {
    const f = fake();
    f.sessions = [session('a')];
    const { r, n } = remote(f);
    await until(() => r.online && r.sessions.length === 1);
    const after = n.changed;
    // What two computers linked both ways send each other: the same list again,
    // or the list with the other's own sessions in it (marked with `machine`).
    for (let i = 0; i < 50; i++) f.broadcast({ t: 'sessions', sessions: [session('a')] });
    f.broadcast({
      t: 'sessions',
      sessions: [session('a'), session('zz~b', { machine: { id: 'zz', name: 'here' } })],
    });
    f.broadcast({ t: 'sessions', sessions: [session('a', { status: 'running' })] });
    await until(() => r.sessions[0]?.status === 'running');
    expect(n.changed).toBe(after + 1);
  });

  test('ready on every sign-in, the first one too', async () => {
    const f = fake();
    const { r, n } = remote(f);
    await until(() => r.online);
    expect(n.ready).toBe(1);
    f.drop();
    await until(() => n.ready === 2, 5000);
  });

  test('refused (4401): it stops asking, and says why', async () => {
    const f = fake();
    f.accept = false;
    // Retrying after 5 ms: twenty times over in the 100 ms below, if it retried at all.
    const { r } = remote(f, 5);
    await until(() => r.error !== undefined);
    expect(r.error).toContain('no longer accepting this computer');
    expect(await failure(r.whenReady(10_000))).toContain('no longer accepting');
    await Bun.sleep(100);
    expect(f.connections).toBe(1);
  });

  test('closed (unlinked, linked again): what it was asked fails at once', async () => {
    const f = fake();
    const { r } = remote(f);
    await until(() => r.online);
    // The fake never answers git.commit: only closing ends the wait.
    const asked = failure(r.rpc({ t: 'git.commit', id: '', sessionId: 's1', message: 'm' }));
    await until(() => f.got.some((g) => g.msg['t'] === 'git.commit'));
    r.close();
    expect(await asked).toContain('not linked this way any more');
  });

  test('its errors are told', async () => {
    const f = fake();
    const { r, n } = remote(f);
    await until(() => r.online);
    f.broadcast({ t: 'error', code: 'not_found', message: 'no session x' });
    await until(() => n.errors.length === 1);
    expect(n.errors).toEqual(['not_found']);
  });
});

describe('the links file', () => {
  test('one that cannot be read is moved aside, not saved over', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wandr-links-'));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, 'links.json');
    await writeFile(path, '{"v":1,"links":[{"id":"bx1"');
    const store = await LinkStore.load(path);
    expect(store.all()).toEqual([]);
    const files = await readdir(dir);
    expect(files.filter((n) => n.startsWith('links.json.corrupt-'))).toHaveLength(1);
    expect(files).not.toContain('links.json');
  });
});

describe('the hub', () => {
  test('republishes only when a linked computer’s own list changed', async () => {
    const f = fake();
    let changed = 0;
    const hub = await hubWith([linkTo(f)], () => (changed += 1));
    await until(() => hub.machines()[0]?.online === true);
    const after = changed;
    for (let i = 0; i < 20; i++) f.broadcast({ t: 'sessions', sessions: [] });
    f.broadcast({ t: 'sessions', sessions: [session('a')] });
    await until(() => hub.sessions().length === 1);
    expect(changed).toBe(after + 1);
    expect(hub.sessions()[0]?.id).toBe('bx1~a');
  });

  test('a subscription made before the other computer answers is made once it does, and again after', async () => {
    const f = fake();
    const hub = await hubWith([linkTo(f)]);
    const subs = new Set(['bx1~s1']);
    const client: TunnelClient = { frame: () => undefined, send: () => undefined, subs };
    const tunnels = hub.tunnels(client);
    cleanup.push(() => tunnels.close());
    tunnels.send('bx1', { t: 'sub', sessionId: 's1' });
    await until(() => f.subs('s1').length === 1);
    const first = f.subs('s1')[0];
    // The tunnel is the hub's second connection: the sub went over it, once.
    expect(first).toBeGreaterThan(1);
    for (const ws of f.sockets) if (ws.data.n === first) ws.close(1001, 'restarting');
    await until(() => f.subs('s1').length === 2, 5000);
  });

  test('unlinking closes every client’s tunnel there, and signs out', async () => {
    const f = fake();
    const hub = await hubWith([linkTo(f)]);
    const tunnels = hub.tunnels({ frame: () => undefined, send: () => undefined, subs: new Set(['bx1~s1']) });
    cleanup.push(() => tunnels.close());
    tunnels.send('bx1', { t: 'sub', sessionId: 's1' });
    await until(() => f.sockets.size === 2);
    expect(await hub.remove('bx1')).toEqual({ signedOut: true });
    await until(() => f.sockets.size === 0);
    expect(f.unpaired).toBe(1);
  });

  test('unlinking a computer that cannot sign this one out says how to revoke it there', async () => {
    const f = fake();
    f.unpairStatus = 500;
    const hub = await hubWith([linkTo(f)]);
    const r = await hub.remove('bx1');
    expect(r.signedOut).toBe(false);
    expect(r.warning).toContain('wandr revoke dev1');
    expect(hub.machines()).toEqual([]);
  });

  test('a link back to this computer, or to one already linked under another URL, is refused', async () => {
    const f = fake();
    f.instance = 'this-instance';
    const hub = await hubWith([]);
    expect(await failure(hub.add(`${f.url}/#/pair?c=CODE`))).toBe('That is this computer.');
    const g = fake();
    g.instance = 'known';
    const other = await hubWith([linkTo(f, { url: 'http://127.0.0.1:1', instance: 'known' })]);
    expect(await failure(other.add(`${g.url}/#/pair?c=CODE`))).toContain('already linked');
  });

  test('snapshots of one chat asked for at the same time share one subscription', async () => {
    const f = fake();
    const hub = await hubWith([linkTo(f)]);
    await until(() => hub.machines()[0]?.online === true);
    const [a, b] = await Promise.all([hub.snapshot('bx1', 'c1'), hub.snapshot('bx1', 'c1')]);
    expect(a).toEqual([]);
    expect(b).toEqual([]);
    expect(f.subs('c1')).toHaveLength(1);
  });
});

describe("a client's frames from a linked computer", () => {
  test('are held to the soft buffer limit: dropped while backed up, then a fresh snapshot', async () => {
    const f = fake();
    const hub = await hubWith([linkTo(f)]);
    const sent: Array<Record<string, unknown>> = [];
    let buffered = 0;
    const socket = {
      data: { connId: 1, ip: '127.0.0.1' },
      send: (frame: string): number => {
        const msg = parseJson(frame);
        if (isRecord(msg)) sent.push(msg);
        return frame.length;
      },
      getBufferedAmount: (): number => buffered,
      close: (): void => undefined,
      cork: (fn: () => void): void => fn(),
      subscribe: (): void => undefined,
    };
    const ctx = {
      devices: { authenticate: () => ({ id: 'd1', name: 'phone' }) },
      host: { full: () => Promise.resolve({ name: 'here' }) },
      hub,
      registry: new ConnectionRegistry(),
      push: undefined,
      sessions: () => [],
      manager: { get: () => undefined },
    };
    // Only what a connection uses of its socket and of the daemon.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a stand-in socket
    const ws = socket as unknown as Bun.ServerWebSocket<WsData>;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a stand-in daemon
    const conn = new Connection(ws, ctx as unknown as ClientContext);
    cleanup.push(() => conn.onClose());
    conn.onMessage(JSON.stringify({ t: 'hello', v: PROTOCOL_VERSION, token: 'x'.repeat(40) }));
    await until(() => sent.some((m) => m['t'] === 'ready'));
    conn.onMessage(JSON.stringify({ t: 'sub', sessionId: 'bx1~s1' }));
    const snapshots = (): number =>
      sent.filter((m) => m['t'] === 'chat.snapshot' && m['sessionId'] === 'bx1~s1').length;
    await until(() => snapshots() === 1);

    // Backed up: the next frame is not sent, and the subscription there is dropped.
    buffered = 2_000_000;
    const item = {
      t: 'chat.item',
      sessionId: 's1',
      seq: 2,
      item: { id: 'i', ts: 1, kind: 'user', text: 'x' },
    };
    f.broadcast(item);
    await until(() => f.got.some((g) => g.msg['t'] === 'unsub' && g.msg['sessionId'] === 's1'));
    f.broadcast(item);
    await Bun.sleep(100);
    expect(sent.some((m) => m['t'] === 'chat.item')).toBe(false);

    // Drained: subscribed again, with a fresh snapshot.
    buffered = 0;
    conn.onDrain();
    await until(() => snapshots() === 2);
    expect(f.subs('s1')).toHaveLength(2);
  });
});
