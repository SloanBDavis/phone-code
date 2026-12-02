/**
 * Dev servers to preview: TCP ports listening on this computer, and which
 * session's processes they belong to (its agent, its shell, or anything
 * started under them).
 *
 * Read from what the OS offers, with no new dependencies. On Linux, /proc:
 * the listening sockets in /proc/net/tcp and tcp6, who holds them from the
 * links in /proc/<pid>/fd, and the process tree from /proc/<pid>/stat. On
 * macOS, `lsof` and `ps`. A scan is cached for a few seconds and bounded:
 * commands time out, and only so many processes and file descriptors are
 * looked at.
 */
import { readdir, readFile, readlink } from 'node:fs/promises';
import type { PreviewServer } from '@wandr/protocol';
import { log } from '../log.ts';

/** A listening TCP socket. */
export interface Listener {
  port: number;
  /** The address it is bound to, e.g. `0.0.0.0`, `127.0.0.1`, `::1`, `*`. */
  address: string;
  /** Linux: the socket's inode, to find who holds it. */
  inode?: number;
  /** Who owns it, when known. */
  uid?: number;
  pid?: number;
  command?: string;
}

/** A session's own process (preview attribution). */
export interface SessionRoot {
  sessionId: string;
  /** An agent's own process: its ports are never offered, only its descendants'. */
  agent: boolean;
}

/** One scan of the computer. */
interface Scan {
  listeners: Listener[];
  /** pid -> parent pid, for the processes looked at. */
  parents: Map<number, number>;
}

const CACHE_MS = 3000;
/** How long one read of the listening sockets answers for the proxy's ownership checks. */
const LISTEN_CACHE_MS = 2000;
const COMMAND_TIMEOUT_MS = 3000;
/** Processes and file descriptors looked at, at most, in one scan. */
const MAX_PROCS = 4000;
const MAX_FDS = 4096;
/** Steps up the process tree from a listener to a session's process. */
const MAX_DEPTH = 64;

// ------------------------------------------------------------------ parsing

/** Hex address from /proc/net/tcp (each 32-bit word in host order, little endian here). */
function procAddress(hex: string): string | undefined {
  if (!/^[0-9A-Fa-f]+$/.test(hex) || (hex.length !== 8 && hex.length !== 32)) return undefined;
  const bytes: number[] = [];
  for (let w = 0; w < hex.length; w += 8) {
    const word = hex.slice(w, w + 8);
    for (let b = 6; b >= 0; b -= 2) bytes.push(Number.parseInt(word.slice(b, b + 2), 16));
  }
  if (bytes.length === 4) return bytes.join('.');
  const groups: string[] = [];
  for (let i = 0; i < 16; i += 2) groups.push((((bytes[i] ?? 0) << 8) | (bytes[i + 1] ?? 0)).toString(16));
  // ::ffff:a.b.c.d, as IPv4-mapped sockets are written elsewhere.
  if (groups.slice(0, 5).every((g) => g === '0') && groups[5] === 'ffff')
    return `::ffff:${bytes.slice(12).join('.')}`;
  return compressV6(groups);
}

function compressV6(groups: string[]): string {
  // The longest run of zero groups becomes "::".
  let best = -1;
  let bestLen = 0;
  for (let i = 0; i < groups.length;) {
    if (groups[i] !== '0') {
      i++;
      continue;
    }
    let j = i;
    while (j < groups.length && groups[j] === '0') j++;
    if (j - i > bestLen) {
      best = i;
      bestLen = j - i;
    }
    i = j;
  }
  if (bestLen < 2) return groups.join(':');
  return `${groups.slice(0, best).join(':')}::${groups.slice(best + bestLen).join(':')}`;
}

/** The LISTEN entries of /proc/net/tcp or /proc/net/tcp6. */
function parseProcNetTcp(text: string): Listener[] {
  const out: Listener[] = [];
  for (const line of text.split('\n').slice(1)) {
    const f = line.trim().split(/\s+/);
    // sl local rem st tx:rx tr:when retrnsmt uid timeout inode
    const [local, state, uid, inode] = [f[1], f[3], f[7], f[9]];
    if (local === undefined || state !== '0A' || uid === undefined || inode === undefined) continue;
    const colon = local.lastIndexOf(':');
    const address = procAddress(local.slice(0, colon));
    const port = Number.parseInt(local.slice(colon + 1), 16);
    if (address === undefined || !(port > 0 && port < 65536)) continue;
    out.push({ port, address, uid: Number(uid), inode: Number(inode) });
  }
  return out;
}

/** Parent pid and command name from /proc/<pid>/stat. The name may hold spaces and parentheses. */
function parseProcStat(text: string): { ppid: number; comm: string } | undefined {
  const open = text.indexOf('(');
  const close = text.lastIndexOf(')');
  if (open < 0 || close < open) return undefined;
  const ppid = Number(text.slice(close + 2).split(' ')[1]);
  return Number.isInteger(ppid) ? { ppid, comm: text.slice(open + 1, close) } : undefined;
}

/**
 * `lsof -nP -iTCP -sTCP:LISTEN -F pcutn` output: a `p` line starts a process,
 * then its `c`ommand and `u`id, then `f`, `t` (IPv4 or IPv6) and `n` lines for
 * each socket (`n*:5173`, `n127.0.0.1:3000`, `n[::1]:8080`). A wildcard is
 * written `*` for both families: it becomes `0.0.0.0` or `::`.
 */
function parseLsof(text: string): Listener[] {
  const out: Listener[] = [];
  let pid: number | undefined;
  let command: string | undefined;
  let uid: number | undefined;
  let family: string | undefined;
  for (const line of text.split('\n')) {
    const tag = line[0];
    const value = line.slice(1);
    if (tag === 'p') {
      pid = Number(value);
      command = undefined;
      uid = undefined;
    } else if (tag === 'c') command = value;
    else if (tag === 'u') uid = Number(value);
    else if (tag === 'f') family = undefined;
    else if (tag === 't') family = value;
    else if (tag === 'n' && pid !== undefined) {
      const m = /^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/.exec(value);
      const port = Number(m?.[3]);
      const given = m?.[1] ?? m?.[2];
      const address = given === '*' && family !== undefined ? (family === 'IPv6' ? '::' : '0.0.0.0') : given;
      if (address === undefined || !(port > 0 && port < 65536)) continue;
      out.push({
        port,
        address,
        pid,
        ...(command === undefined ? {} : { command }),
        ...(uid === undefined || Number.isNaN(uid) ? {} : { uid }),
      });
    }
  }
  return out;
}

/** `ps -axo pid=,ppid=`: pid -> parent pid. */
function parsePs(text: string): Map<number, number> {
  const parents = new Map<number, number>();
  for (const line of text.split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (pid !== undefined && ppid !== undefined && Number.isInteger(pid) && Number.isInteger(ppid))
      parents.set(pid, ppid);
  }
  return parents;
}

/** A server bound here can be reached at 127.0.0.1 or [::1]. */
function reachableFromLoopback(address: string): boolean {
  const a = address.toLowerCase();
  return (
    a === '*' ||
    a === '0.0.0.0' ||
    a === '::' ||
    a === '::1' ||
    /^127\.\d+\.\d+\.\d+$/.test(a) ||
    /^::ffff:(?:127\.\d+\.\d+\.\d+|0\.0\.0\.0)$/.test(a)
  );
}

/** Why a port cannot be previewed. */
export type PortRefusal = 'self' | 'nothing' | 'foreign';

/** Where the proxy connects for a port (`127.0.0.1`, `[::1]`), or why it may not. */
export type PortTarget = { host: string } | { refusal: PortRefusal };

/** The loopback address that reaches a listener bound to `address`, written for a URL. */
function loopbackHost(address: string): string | undefined {
  const a = address.toLowerCase();
  if (a === '::' || a === '::1') return '[::1]';
  if (a === '*' || a === '0.0.0.0' || a === '::ffff:0.0.0.0') return '127.0.0.1';
  return /^(?:::ffff:)?(127\.\d+\.\d+\.\d+)$/.exec(a)?.[1];
}

/**
 * Where to reach `port` so that the server answering is this user's (`uid`,
 * or root's, who can do anything anyway): an address one of its own
 * listeners holds. A specific address beats a wildcard (the more specific
 * socket gets the connection), so a wildcard of ours counts only where no
 * one else holds the address it would use: another user's server on
 * 127.0.0.1 is never reached through our `0.0.0.0` or our `[::1]`.
 */
function targetFor(listeners: readonly Listener[], port: number, uid: number): PortTarget {
  const here = listeners.filter((l) => l.port === port && reachableFromLoopback(l.address));
  if (here.length === 0) return { refusal: 'nothing' };
  const owned = (l: Listener): boolean => l.uid === uid || l.uid === 0;
  const wildcard = (l: Listener): boolean => /^(?:\*|0\.0\.0\.0|::|::ffff:0\.0\.0\.0)$/i.test(l.address);
  const taken = new Set(here.filter((l) => !owned(l) && !wildcard(l)).map((l) => loopbackHost(l.address)));
  const ours = here.filter(owned).toSorted((a, b) => Number(wildcard(a)) - Number(wildcard(b)));
  for (const l of ours) {
    const host = loopbackHost(l.address);
    if (host !== undefined && !taken.has(host)) return { host };
  }
  return { refusal: 'foreign' };
}

/**
 * The session whose server a listening process is: walk up from `pid` until a
 * session's own process (`roots`). An agent's own process does not count as
 * its server (only what it started does); a shell or a command does.
 */
function sessionOf(
  pid: number,
  parents: ReadonlyMap<number, number>,
  roots: ReadonlyMap<number, SessionRoot>,
): string | undefined {
  if (roots.get(pid)?.agent === true) return undefined;
  let at: number | undefined = pid;
  for (let depth = 0; at !== undefined && at > 1 && depth < MAX_DEPTH; depth++) {
    const root = roots.get(at);
    if (root !== undefined) return root.sessionId;
    at = parents.get(at);
  }
  return undefined;
}

// ----------------------------------------------------------------- scanning

/** Runs a command and returns its output, or undefined (missing, failed, too slow). */
async function run(argv: string[]): Promise<string | undefined> {
  try {
    const proc = Bun.spawn(argv, { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' });
    const timer = setTimeout(() => proc.kill('SIGKILL'), COMMAND_TIMEOUT_MS);
    try {
      const [text, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
      // lsof exits 1 when nothing matches, with the output still good.
      return code === 0 || code === 1 ? text : undefined;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return undefined;
  }
}

async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return undefined;
  }
}

/** Every process below `top` (the daemon), from the whole table. */
function descendants(top: number, parents: ReadonlyMap<number, number>): number[] {
  const children = new Map<number, number[]>();
  for (const [pid, ppid] of parents) {
    const list = children.get(ppid);
    if (list === undefined) children.set(ppid, [pid]);
    else list.push(pid);
  }
  const out: number[] = [];
  const stack = [...(children.get(top) ?? [])];
  while (stack.length > 0 && out.length < MAX_PROCS) {
    const pid = stack.pop();
    if (pid === undefined) break;
    out.push(pid);
    stack.push(...(children.get(pid) ?? []));
  }
  return out;
}

/** The socket inodes a process holds, among `wanted`. */
async function socketsOf(pid: number, wanted: ReadonlySet<number>): Promise<number[]> {
  let fds: string[];
  try {
    fds = (await readdir(`/proc/${pid}/fd`)).slice(0, MAX_FDS);
  } catch {
    return [];
  }
  const links = await Promise.all(fds.map((fd) => readlink(`/proc/${pid}/fd/${fd}`).catch(() => '')));
  return links.flatMap((l) => {
    const inode = Number(/^socket:\[(\d+)\]$/.exec(l)?.[1]);
    return wanted.has(inode) ? [inode] : [];
  });
}

/** Linux: the listening sockets and their owners, from /proc/net alone (cheap). */
async function listenersLinux(): Promise<Listener[]> {
  const [v4, v6] = await Promise.all([readText('/proc/net/tcp'), readText('/proc/net/tcp6')]);
  return [...parseProcNetTcp(v4 ?? ''), ...parseProcNetTcp(v6 ?? '')];
}

async function listenersMac(): Promise<Listener[]> {
  return parseLsof((await run(['lsof', '+c', '0', '-nP', '-iTCP', '-sTCP:LISTEN', '-Fpcutn'])) ?? '');
}

async function scanLinux(): Promise<Scan> {
  const listeners = await listenersLinux();
  const parents = new Map<number, number>();
  const names = new Map<number, string>();
  if (listeners.length === 0) return { listeners, parents };
  const pids = (await readdir('/proc').catch(() => []))
    .filter((n) => /^\d+$/.test(n))
    .slice(0, MAX_PROCS * 4)
    .map(Number);
  const stats = await Promise.all(pids.map((pid) => readText(`/proc/${pid}/stat`)));
  stats.forEach((text, i) => {
    const pid = pids[i];
    const st = text === undefined ? undefined : parseProcStat(text);
    if (pid === undefined || st === undefined) return;
    parents.set(pid, st.ppid);
    names.set(pid, st.comm);
  });
  // Only the daemon's own processes can belong to a session: their sockets are all we look for.
  const ours = descendants(process.pid, parents);
  const wanted = new Set(listeners.flatMap((l) => (l.inode === undefined || l.inode === 0 ? [] : [l.inode])));
  const held = await Promise.all(ours.map((pid) => socketsOf(pid, wanted)));
  const holder = new Map<number, number>();
  held.forEach((inodes, i) => {
    const pid = ours[i];
    if (pid !== undefined) for (const inode of inodes) if (!holder.has(inode)) holder.set(inode, pid);
  });
  for (const l of listeners) {
    const pid = l.inode === undefined ? undefined : holder.get(l.inode);
    if (pid === undefined) continue;
    l.pid = pid;
    const command = names.get(pid);
    if (command !== undefined) l.command = command;
  }
  return { listeners, parents };
}

async function scanMac(): Promise<Scan> {
  const [listeners, ps] = await Promise.all([listenersMac(), run(['ps', '-axo', 'pid=,ppid='])]);
  return { listeners, parents: parsePs(ps ?? '') };
}

/** Listening ports and their sessions, cached for a few seconds. */
export class PortScanner {
  private cached: { at: number; scan: Promise<Scan> } | undefined;
  /** The listening sockets alone, for the checks on each proxied request. */
  private listened: { at: number; listeners: Promise<Listener[]> } | undefined;
  private readonly uid = process.getuid?.() ?? -1;

  constructor(
    /** The daemon's own ports: never offered or proxied. */
    private readonly selfPorts: () => readonly number[],
  ) {}

  private scan(): Promise<Scan> {
    const now = Date.now();
    if (this.cached !== undefined && now - this.cached.at < CACHE_MS) return this.cached.scan;
    const scan = (
      process.platform === 'linux' ? scanLinux() : process.platform === 'darwin' ? scanMac() : undefined
    )?.catch((err: unknown) => {
      log.warn('could not list listening ports', err);
      return { listeners: [], parents: new Map<number, number>() };
    });
    this.cached = { at: now, scan: scan ?? Promise.resolve({ listeners: [], parents: new Map() }) };
    return this.cached.scan;
  }

  /** The servers of the sessions in `roots` (pid of a session's process -> whose it is), by port. */
  async servers(roots: ReadonlyMap<number, SessionRoot>): Promise<PreviewServer[]> {
    const { listeners, parents } = await this.scan();
    const self = new Set(this.selfPorts());
    const byPort = new Map<number, PreviewServer>();
    for (const l of listeners) {
      if (l.pid === undefined || self.has(l.port) || byPort.has(l.port)) continue;
      if (!reachableFromLoopback(l.address)) continue;
      const sessionId = sessionOf(l.pid, parents, roots);
      if (sessionId === undefined) continue;
      byPort.set(l.port, {
        port: l.port,
        pid: l.pid,
        sessionId,
        ...(l.command === undefined ? {} : { process: l.command }),
      });
    }
    return [...byPort.values()].toSorted((a, b) => a.port - b.port);
  }

  /** The listening sockets, read again when the last read is older than LISTEN_CACHE_MS. */
  private listeners(): { at: number; listeners: Promise<Listener[]> } {
    const now = Date.now();
    if (this.listened !== undefined && now - this.listened.at < LISTEN_CACHE_MS) return this.listened;
    const read =
      process.platform === 'linux'
        ? listenersLinux()
        : process.platform === 'darwin'
          ? listenersMac()
          : undefined;
    this.listened = {
      at: now,
      listeners: (read ?? Promise.resolve([])).catch((err: unknown) => {
        log.warn('could not list listening ports', err);
        return [];
      }),
    };
    return this.listened;
  }

  /**
   * Where the proxy may connect for `port`, asked on every request (a few
   * seconds' cache): an address that one of this user's listeners holds,
   * where 127.0.0.1 or ::1 reaches. On a computer shared with other people,
   * their servers are never put into this user's app, even when theirs
   * shares the port with one of ours or takes it over later.
   */
  async target(port: number): Promise<PortTarget> {
    const started = Date.now();
    const first = this.listeners();
    const t = targetFor(await first.listeners, port, this.uid);
    // Typed right after the server started: look again rather than trust a read from before.
    if ('refusal' in t && t.refusal === 'nothing' && first.at < started) {
      this.listened = undefined;
      return targetFor(await this.listeners().listeners, port, this.uid);
    }
    return t;
  }

  /** Why `port` may not be previewed, or undefined when it may. */
  async refusal(port: number): Promise<PortRefusal | undefined> {
    if (this.selfPorts().includes(port)) return 'self';
    const t = await this.target(port);
    return 'refusal' in t ? t.refusal : undefined;
  }
}
