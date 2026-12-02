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

/** One scan of the computer. */
interface Scan {
  listeners: Listener[];
  /** pid -> parent pid, for the processes looked at. */
  parents: Map<number, number>;
}

const CACHE_MS = 3000;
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
export function parseProcNetTcp(text: string): Listener[] {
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
export function parseProcStat(text: string): { ppid: number; comm: string } | undefined {
  const open = text.indexOf('(');
  const close = text.lastIndexOf(')');
  if (open < 0 || close < open) return undefined;
  const ppid = Number(text.slice(close + 2).split(' ')[1]);
  return Number.isInteger(ppid) ? { ppid, comm: text.slice(open + 1, close) } : undefined;
}

/**
 * `lsof -nP -iTCP -sTCP:LISTEN -F pcun` output: a `p` line starts a process,
 * then its `c`ommand and `u`id, then `f` and `n` lines for each socket
 * (`n*:5173`, `n127.0.0.1:3000`, `n[::1]:8080`).
 */
export function parseLsof(text: string): Listener[] {
  const out: Listener[] = [];
  let pid: number | undefined;
  let command: string | undefined;
  let uid: number | undefined;
  for (const line of text.split('\n')) {
    const tag = line[0];
    const value = line.slice(1);
    if (tag === 'p') {
      pid = Number(value);
      command = undefined;
      uid = undefined;
    } else if (tag === 'c') command = value;
    else if (tag === 'u') uid = Number(value);
    else if (tag === 'n' && pid !== undefined) {
      const m = /^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/.exec(value);
      const port = Number(m?.[3]);
      const address = m?.[1] ?? m?.[2];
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
export function parsePs(text: string): Map<number, number> {
  const parents = new Map<number, number>();
  for (const line of text.split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (pid !== undefined && ppid !== undefined && Number.isInteger(pid) && Number.isInteger(ppid))
      parents.set(pid, ppid);
  }
  return parents;
}

/** A server bound here can be reached at 127.0.0.1 or [::1]. */
export function reachableFromLoopback(address: string): boolean {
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

/**
 * The session a process belongs to: walk up from `pid` until a session's own
 * process (`roots`: pid -> session id).
 */
export function sessionOf(
  pid: number,
  parents: ReadonlyMap<number, number>,
  roots: ReadonlyMap<number, string>,
): string | undefined {
  let at: number | undefined = pid;
  for (let depth = 0; at !== undefined && at > 1 && depth < MAX_DEPTH; depth++) {
    const id = roots.get(at);
    if (id !== undefined) return id;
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

async function scanLinux(): Promise<Scan> {
  const [v4, v6] = await Promise.all([readText('/proc/net/tcp'), readText('/proc/net/tcp6')]);
  const listeners = [...parseProcNetTcp(v4 ?? ''), ...parseProcNetTcp(v6 ?? '')];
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
  const [lsof, ps] = await Promise.all([
    run(['lsof', '+c', '0', '-nP', '-iTCP', '-sTCP:LISTEN', '-Fpcun']),
    run(['ps', '-axo', 'pid=,ppid=']),
  ]);
  return { listeners: parseLsof(lsof ?? ''), parents: parsePs(ps ?? '') };
}

/** Why a port cannot be previewed, or undefined when it can. */
export type PortRefusal = 'self' | 'nothing' | 'foreign';

/** Listening ports and their sessions, cached for a few seconds. */
export class PortScanner {
  private cached: { at: number; scan: Promise<Scan> } | undefined;
  private readonly uid = process.getuid?.() ?? -1;

  constructor(
    /** The daemon's own ports: never offered or proxied. */
    private readonly selfPorts: () => readonly number[],
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  private scan(): Promise<Scan> {
    const now = Date.now();
    if (this.cached !== undefined && now - this.cached.at < CACHE_MS) return this.cached.scan;
    const scan = (
      this.platform === 'linux' ? scanLinux() : this.platform === 'darwin' ? scanMac() : undefined
    )?.catch((err: unknown) => {
      log.warn('could not list listening ports', err);
      return { listeners: [], parents: new Map<number, number>() };
    });
    this.cached = { at: now, scan: scan ?? Promise.resolve({ listeners: [], parents: new Map() }) };
    return this.cached.scan;
  }

  /** The servers of the sessions in `roots` (pid of a session's process -> session id), by port. */
  async servers(roots: ReadonlyMap<number, string>): Promise<PreviewServer[]> {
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

  /**
   * Whether `port` may be previewed: not the daemon's, and a program of this
   * user (or of root, who can do anything anyway) listens on it where
   * 127.0.0.1 or ::1 reaches. On a computer shared with other people, their
   * servers are never put into this user's app.
   */
  async refusal(port: number): Promise<PortRefusal | undefined> {
    if (this.selfPorts().includes(port)) return 'self';
    let here = await this.listening(port);
    if (here.length === 0) {
      // Typed right after the server started: look again rather than trust a scan from before.
      this.cached = undefined;
      here = await this.listening(port);
    }
    if (here.length === 0) return 'nothing';
    return here.some((l) => l.uid === this.uid || l.uid === 0) ? undefined : 'foreign';
  }

  /** The addresses `port` listens on that loopback reaches (from the last scan). */
  async addresses(port: number): Promise<string[]> {
    return (await this.listening(port)).map((l) => l.address);
  }

  private async listening(port: number): Promise<Listener[]> {
    const { listeners } = await this.scan();
    return listeners.filter((l) => l.port === port && reachableFromLoopback(l.address));
  }
}
