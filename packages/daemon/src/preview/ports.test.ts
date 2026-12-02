import { describe, expect, test } from 'bun:test';
import {
  parseLsof,
  parseProcNetTcp,
  parseProcStat,
  parsePs,
  type Listener,
  PortScanner,
  reachableFromLoopback,
  sessionOf,
  targetFor,
} from './ports.ts';

const HEADER =
  '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode';

describe('parseProcNetTcp', () => {
  test('IPv4: only LISTEN entries, address and port decoded', () => {
    const text = [
      HEADER,
      '   0: 0100007F:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 42617 1 0000 100 0 0 10 0',
      '   1: 00000000:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 12415 1 0000 100 0 0 10 0',
      // ESTABLISHED (01): not a server.
      '   2: 0100007F:1435 0100007F:D6D8 01 00000000:00000000 00:00000000 00000000  1000        0 99999 1 0000 20 4 30 10 -1',
      '',
    ].join('\n');
    expect(parseProcNetTcp(text)).toEqual([
      { port: 5173, address: '127.0.0.1', uid: 1000, inode: 42617 },
      { port: 3000, address: '0.0.0.0', uid: 0, inode: 12415 },
    ]);
  });

  test('IPv6: ::1, :: and an IPv4-mapped address', () => {
    const text = [
      HEADER,
      '   0: 00000000000000000000000001000000:1F90 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 555 1 0000 100 0 0 10 0',
      '   1: 00000000000000000000000000000000:2328 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 556 1 0000 100 0 0 10 0',
      '   2: 0000000000000000FFFF00000100007F:2329 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 557 1 0000 100 0 0 10 0',
      '   3: B80D01200000000000000000ACDE4800:0050 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 558 1 0000 100 0 0 10 0',
    ].join('\n');
    expect(parseProcNetTcp(text).map((l) => [l.address, l.port])).toEqual([
      ['::1', 8080],
      ['::', 9000],
      ['::ffff:127.0.0.1', 9001],
      ['2001:db8::48:deac', 80],
    ]);
  });

  test('junk lines are skipped', () => {
    expect(parseProcNetTcp(`${HEADER}\nnot a line\n   0: ZZ:QQ 0 0A\n`)).toEqual([]);
  });
});

describe('parseProcStat', () => {
  test('a name with spaces and parentheses', () => {
    expect(parseProcStat('4242 (node (vite) dev) S 4100 4242 4100 0 -1 4194560 1')).toEqual({
      ppid: 4100,
      comm: 'node (vite) dev',
    });
  });

  test('garbage', () => {
    expect(parseProcStat('nothing here')).toBeUndefined();
  });
});

describe('parseLsof', () => {
  test('processes, their commands and uids, and each listening address', () => {
    const text = [
      'p501',
      'cnode',
      'u501',
      'f23',
      'n*:5173',
      'f24',
      'n[::1]:5173',
      'p777',
      'cPython',
      'u0',
      'f3',
      'n127.0.0.1:8000',
      'f4',
      'nlocalhost:9999',
      'f5',
      'nweird',
      'f6',
      'tIPv4',
      'n*:3000',
      'f7',
      'tIPv6',
      'n*:3000',
      '',
    ].join('\n');
    expect(parseLsof(text)).toEqual([
      { port: 5173, address: '*', pid: 501, command: 'node', uid: 501 },
      { port: 5173, address: '::1', pid: 501, command: 'node', uid: 501 },
      { port: 8000, address: '127.0.0.1', pid: 777, command: 'Python', uid: 0 },
      { port: 9999, address: 'localhost', pid: 777, command: 'Python', uid: 0 },
      // A wildcard says its family with `t`.
      { port: 3000, address: '0.0.0.0', pid: 777, command: 'Python', uid: 0 },
      { port: 3000, address: '::', pid: 777, command: 'Python', uid: 0 },
    ]);
  });
});

describe('parsePs', () => {
  test('pid and parent pid per line', () => {
    expect([...parsePs('    1     0\n  501     1\n 9000   501\n\nbad line\n')]).toEqual([
      [1, 0],
      [501, 1],
      [9000, 501],
    ]);
  });
});

describe('reachableFromLoopback', () => {
  test('any address and loopback, not another interface', () => {
    for (const a of ['*', '0.0.0.0', '::', '::1', '127.0.0.1', '127.1.2.3', '::ffff:127.0.0.1'])
      expect(reachableFromLoopback(a)).toBe(true);
    for (const a of ['192.168.1.5', '10.0.0.2', 'fe80::1', '::ffff:10.0.0.1'])
      expect(reachableFromLoopback(a)).toBe(false);
  });
});

const ME = 1000;
const OTHER = 1001;
const at = (address: string, uid: number, port = 5173): Listener => ({ port, address, uid });

describe('targetFor', () => {
  test('a server of this user is reached where it listens', () => {
    expect(targetFor([at('127.0.0.1', ME)], 5173, ME)).toEqual({ host: '127.0.0.1' });
    expect(targetFor([at('::1', ME)], 5173, ME)).toEqual({ host: '[::1]' });
    expect(targetFor([at('0.0.0.0', ME)], 5173, ME)).toEqual({ host: '127.0.0.1' });
    expect(targetFor([at('::', ME)], 5173, ME)).toEqual({ host: '[::1]' });
    expect(targetFor([at('::ffff:127.0.0.1', ME)], 5173, ME)).toEqual({ host: '127.0.0.1' });
    // Root's servers are not another user's.
    expect(targetFor([at('127.0.0.1', 0)], 5173, ME)).toEqual({ host: '127.0.0.1' });
  });

  test("another user's server on the same port is never the one reached", () => {
    // Theirs on 127.0.0.1, ours on [::1] (Vite on "localhost"): [::1], not 127.0.0.1.
    expect(targetFor([at('127.0.0.1', OTHER), at('::1', ME)], 5173, ME)).toEqual({ host: '[::1]' });
    expect(targetFor([at('::1', ME), at('127.0.0.1', OTHER)], 5173, ME)).toEqual({ host: '[::1]' });
    // Ours on every address, theirs on 127.0.0.1 (more specific, it gets those connections).
    expect(targetFor([at('0.0.0.0', ME), at('127.0.0.1', OTHER)], 5173, ME)).toEqual({ refusal: 'foreign' });
    expect(targetFor([at('0.0.0.0', ME), at('::ffff:127.0.0.1', OTHER)], 5173, ME)).toEqual({
      refusal: 'foreign',
    });
    // A specific address of ours is tried before a wildcard.
    expect(targetFor([at('::', ME), at('::1', OTHER), at('127.0.0.1', ME)], 5173, ME)).toEqual({
      host: '127.0.0.1',
    });
    // Theirs only, or an owner not known.
    expect(targetFor([at('127.0.0.1', OTHER), at('::1', OTHER)], 5173, ME)).toEqual({ refusal: 'foreign' });
    expect(targetFor([{ port: 5173, address: '127.0.0.1' }], 5173, ME)).toEqual({ refusal: 'foreign' });
  });

  test('nothing on the port, or only where loopback does not reach', () => {
    expect(targetFor([at('127.0.0.1', ME, 3000)], 5173, ME)).toEqual({ refusal: 'nothing' });
    expect(targetFor([at('192.168.1.5', ME)], 5173, ME)).toEqual({ refusal: 'nothing' });
  });
});

describe('sessionOf', () => {
  // daemon 100 -> shell 200 -> npm 300 -> node 400; agent 210 -> bash 310
  const parents = new Map([
    [100, 1],
    [200, 100],
    [300, 200],
    [400, 300],
    [210, 100],
    [310, 210],
    [999, 1],
  ]);
  const roots = new Map([
    [200, 'term'],
    [210, 'chat'],
  ]);

  test('a descendant belongs to the nearest session process above it', () => {
    expect(sessionOf(400, parents, roots)).toBe('term');
    expect(sessionOf(310, parents, roots)).toBe('chat');
    expect(sessionOf(210, parents, roots)).toBe('chat');
  });

  test('anything else belongs to no session', () => {
    expect(sessionOf(999, parents, roots)).toBeUndefined();
    expect(sessionOf(100, parents, roots)).toBeUndefined();
    expect(sessionOf(12345, parents, roots)).toBeUndefined();
  });

  test('a loop in the table ends', () => {
    expect(
      sessionOf(
        5,
        new Map([
          [5, 6],
          [6, 5],
        ]),
        roots,
      ),
    ).toBeUndefined();
  });
});

describe.if(process.platform === 'linux')('PortScanner on this computer', () => {
  test("finds a server a session's process started, and never offers the daemon's own port", async () => {
    // This test process plays the daemon; a child it starts plays a session's shell.
    const child = Bun.spawn(
      [
        process.execPath,
        '-e',
        "const s = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('ok') }); console.log(s.port);",
      ],
      { stdout: 'pipe' },
    );
    try {
      const reader = child.stdout.getReader();
      const { value } = await reader.read();
      const port = Number(new TextDecoder().decode(value).trim());
      expect(port).toBeGreaterThan(0);
      const roots = new Map([[child.pid, 'term-1']]);
      const scanner = new PortScanner(() => []);
      expect(await scanner.servers(roots)).toContainEqual({
        port,
        pid: child.pid,
        sessionId: 'term-1',
        process: 'bun',
      });
      expect(await scanner.refusal(port)).toBeUndefined();
      expect(await scanner.target(port)).toEqual({ host: '127.0.0.1' });
      // The same listener as the daemon's own port: a session's process holds it, and still it is not offered.
      const self = new PortScanner(() => [port]);
      expect((await self.servers(roots)).some((s) => s.port === port)).toBe(false);
      expect(await self.refusal(port)).toBe('self');
    } finally {
      child.kill();
    }
  });
});
