/**
 * The one way the daemon runs git.
 *
 * - Never takes optional locks (status would otherwise grab index.lock from
 *   under the agent), never prompts for credentials, never starts a gc.
 * - Ignores GIT_DIR and friends inherited from wherever the daemon started.
 * - Bounded: a timeout, a cap on output, and at most MAX_PROCS git processes
 *   at once across the daemon. git runs in its own process group, and the
 *   whole group is killed: a hung ssh or credential helper under it would
 *   otherwise keep its output open, and the call waiting, after git is gone.
 */
import { stat } from 'node:fs/promises';
import { UserError } from '../util/errors.ts';

/** git failed in a way worth showing (its own message, trimmed). */
export class GitError extends UserError {
  constructor(
    message: string,
    readonly code: number | null,
    readonly stderr: string,
  ) {
    super(message);
  }
}

export interface GitOptions {
  /** Default 10 s. */
  timeoutMs?: number;
  /** Bytes of stdout kept; more fails the call. Default 4 MB. */
  maxBytes?: number;
  /** Extra environment (e.g. GIT_INDEX_FILE for a snapshot). */
  env?: Record<string, string>;
  /** Exit codes that are not failures (git diff --exit-code uses 1). */
  okCodes?: readonly number[];
  stdin?: string;
}

export interface GitResult {
  stdout: Uint8Array;
  code: number;
}

const MAX_PROCS = 6;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;

/** Set before every command: wandr's own calls never maintain the user's repository. */
const CONFIG = ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'core.quotepath=off'];

/** Inherited variables that would point git somewhere else. */
const DROP = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
]);

const decoder = new TextDecoder();

let running = 0;
const waiting: Array<() => void> = [];

async function slot(): Promise<() => void> {
  if (running >= MAX_PROCS) await new Promise<void>((resolve) => waiting.push(resolve));
  running++;
  return () => {
    running--;
    waiting.shift()?.();
  };
}

function baseEnv(extra: Record<string, string> | undefined): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !DROP.has(k)) env[k] = v;
  return {
    ...env,
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '',
    SSH_ASKPASS: '',
    LC_ALL: 'C',
    LANGUAGE: 'C',
    ...extra,
  };
}

const meaningful = (text: string): string[] =>
  text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('hint:'));

/**
 * The first line of what git said, without its "fatal: " prefix. Hooks print
 * on stdout: with nothing on stderr, the last line there says why.
 */
function messageOf(stderr: string, stdout: string, args: readonly string[]): string {
  const line = meaningful(stderr)[0] ?? meaningful(stdout).at(-1);
  return line?.replace(/^(fatal|error): /, '') ?? `git ${args[0] ?? ''} failed`;
}

/** Why git could not be started: no git at all, or no such folder (both are ENOENT). */
async function spawnError(err: unknown, cwd: string): Promise<GitError> {
  const code = typeof err === 'object' && err !== null && 'code' in err ? String(err.code) : '';
  if (code !== 'ENOENT') return new GitError(`could not run git in ${cwd}`, null, '');
  let there = false;
  try {
    there = (await stat(cwd)).isDirectory();
  } catch {
    // Not there: said below.
  }
  return new GitError(there ? 'git is not installed' : `${cwd} does not exist`, null, '');
}

/** Runs `git <args>` in `cwd`. Fails with GitError on a non-zero exit (except okCodes). */
export async function git(cwd: string, args: readonly string[], opts: GitOptions = {}): Promise<GitResult> {
  const release = await slot();
  try {
    const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
    let proc;
    try {
      proc = Bun.spawn(['git', ...CONFIG, ...args], {
        cwd,
        env: baseEnv(opts.env),
        stdin: opts.stdin === undefined ? 'ignore' : new Blob([opts.stdin]),
        stdout: 'pipe',
        stderr: 'pipe',
        detached: true,
      });
    } catch (err) {
      throw await spawnError(err, cwd);
    }
    const group = proc.pid;
    const killGroup = (): void => {
      try {
        process.kill(-group, 'SIGKILL');
      } catch {
        // Already gone.
      }
    };
    const stopped: { why?: 'timeout' | 'size' } = {};
    const timer = setTimeout(() => {
      stopped.why = 'timeout';
      killGroup();
    }, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const chunks: Uint8Array[] = [];
    let size = 0;
    const readAll = async (): Promise<void> => {
      for await (const chunk of proc.stdout) {
        size += chunk.byteLength;
        if (size > maxBytes) {
          stopped.why = 'size';
          killGroup();
          return;
        }
        chunks.push(chunk);
      }
    };
    const [stderr, code] = await Promise.all([
      new Response(proc.stderr).text(),
      proc.exited,
      readAll(),
    ]).finally(() => clearTimeout(timer));
    if (stopped.why === 'size') throw new GitError(`git ${args[0] ?? ''}: output too large`, null, '');
    if (stopped.why === 'timeout') throw new GitError(`git ${args[0] ?? ''} took too long`, null, stderr);
    const stdout = new Uint8Array(size);
    let at = 0;
    for (const c of chunks) {
      stdout.set(c, at);
      at += c.byteLength;
    }
    if (code !== 0 && !(opts.okCodes ?? []).includes(code)) {
      throw new GitError(messageOf(stderr, decoder.decode(stdout), args), code, stderr);
    }
    return { stdout, code };
  } finally {
    release();
  }
}

/** stdout as text. */
export async function gitText(cwd: string, args: readonly string[], opts?: GitOptions): Promise<string> {
  return decoder.decode((await git(cwd, args, opts)).stdout);
}

/** NUL-separated records (`-z` output), without the empty one after the last NUL. */
export function splitZ(text: string): string[] {
  const parts = text.split('\0');
  if (parts.at(-1) === '') parts.pop();
  return parts;
}

/** A ref or revision from outside: never an option, never anything odd. */
export function safeRev(rev: string): string {
  if (rev === '' || rev.startsWith('-') || /[\s\0~^:?*[\\]/.test(rev)) {
    throw new GitError(`not a revision: ${rev}`, null, '');
  }
  return rev;
}
