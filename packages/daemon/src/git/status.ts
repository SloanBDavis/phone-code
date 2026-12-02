/**
 * A repository's status: branch, upstream, and the changed files with lines
 * added and removed. Read-only and lock-free (run.ts).
 */
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import type { GitChangeKind, GitFileChange, GitStatus } from '@wandr/protocol';
import type { Repo } from './repo.ts';
import { gitText, splitZ } from './run.ts';

/** Files listed at most; more sets `truncated`. */
const MAX_FILES = 1000;
/** Untracked files whose lines are counted (reading each), and how big each may be. */
const COUNT_UNTRACKED = 200;
const COUNT_UNTRACKED_BYTES = 256 * 1024;

interface Branch {
  head?: string;
  branch?: string;
  detached?: boolean;
  upstream?: string;
  ahead?: number;
  behind?: number;
}

interface Entry {
  path: string;
  from?: string;
  xy: string;
  kind: GitChangeKind;
}

function kindOf(xy: string): GitChangeKind {
  if (xy.includes('A')) return 'added';
  if (xy.includes('D')) return 'deleted';
  if (xy.includes('T')) return 'typechange';
  return 'modified';
}

/** `git status --porcelain=v2 --branch -z`, parsed. */
export function parsePorcelainV2(text: string): { branch: Branch; entries: Entry[] } {
  const branch: Branch = {};
  const entries: Entry[] = [];
  const records = splitZ(text);
  for (let i = 0; i < records.length; i++) {
    const r = records[i] ?? '';
    if (r.startsWith('# ')) {
      const [, key, ...rest] = r.split(' ');
      const value = rest.join(' ');
      if (key === 'branch.oid' && value !== '(initial)') branch.head = value.slice(0, 12);
      else if (key === 'branch.head') {
        if (value === '(detached)') branch.detached = true;
        else branch.branch = value;
      } else if (key === 'branch.upstream') branch.upstream = value;
      else if (key === 'branch.ab') {
        const m = /^\+(\d+) -(\d+)$/.exec(value);
        if (m) {
          branch.ahead = Number(m[1]);
          branch.behind = Number(m[2]);
        }
      }
      continue;
    }
    const type = r[0];
    if (type === '1') {
      // 1 XY sub mH mI mW hH hI path
      const f = r.split(' ');
      const xy = f[1] ?? '..';
      entries.push({ path: f.slice(8).join(' '), xy, kind: kindOf(xy) });
    } else if (type === '2') {
      // 2 XY sub mH mI mW hH hI Xscore path NUL origPath
      const f = r.split(' ');
      const xy = f[1] ?? '..';
      const score = f[8] ?? '';
      const from = records[++i];
      entries.push({
        path: f.slice(9).join(' '),
        ...(from === undefined ? {} : { from }),
        xy,
        kind: score.startsWith('C') ? 'copied' : 'renamed',
      });
    } else if (type === 'u') {
      // u XY sub m1 m2 m3 mW h1 h2 h3 path
      const f = r.split(' ');
      entries.push({ path: f.slice(10).join(' '), xy: f[1] ?? 'UU', kind: 'conflicted' });
    } else if (type === '?') {
      entries.push({ path: r.slice(2), xy: '??', kind: 'untracked' });
    }
  }
  return { branch, entries };
}

/** `git diff --numstat -z`, by path: lines added and removed, or binary. */
export function parseNumstat(
  text: string,
): Map<string, { added?: number; removed?: number; binary?: boolean }> {
  const out = new Map<string, { added?: number; removed?: number; binary?: boolean }>();
  const records = splitZ(text);
  for (let i = 0; i < records.length; i++) {
    const [a, r, path] = (records[i] ?? '').split('\t');
    if (a === undefined || r === undefined) continue;
    // A rename: "a\tr\t" NUL from NUL to.
    let target = path;
    if (target === '') {
      i++;
      target = records[++i];
    }
    if (target === undefined) continue;
    out.set(target, a === '-' ? { binary: true } : { added: Number(a), removed: Number(r) });
  }
  return out;
}

/** Lines in a small text file; undefined for a binary, unreadable or large one. */
async function countLines(path: string): Promise<{ added: number } | { binary: true } | undefined> {
  let fh;
  try {
    fh = await open(path, 'r');
    const st = await fh.stat();
    if (!st.isFile() || st.size > COUNT_UNTRACKED_BYTES) return undefined;
    const buf = new Uint8Array(st.size);
    await fh.read(buf, 0, st.size, 0);
    if (buf.includes(0)) return { binary: true };
    let n = 0;
    for (const b of buf) if (b === 10) n++;
    if (buf.length > 0 && buf[buf.length - 1] !== 10) n++;
    return { added: n };
  } catch {
    return undefined;
  } finally {
    await fh?.close();
  }
}

/** The empty tree's id in this repository's hash (sha1 or sha256). */
async function emptyTree(repo: Repo): Promise<string> {
  return (await gitText(repo.root, ['hash-object', '-t', 'tree', '--stdin'], { stdin: '' })).trim();
}

export async function readStatus(repo: Repo): Promise<GitStatus> {
  const base = repo.hasHead ? 'HEAD' : await emptyTree(repo);
  const [porcelain, numstat] = await Promise.all([
    gitText(repo.root, [
      'status',
      '--porcelain=v2',
      '--branch',
      '-z',
      '--untracked-files=all',
      '--find-renames',
    ]),
    gitText(repo.root, [
      'diff',
      '--numstat',
      '-z',
      '--find-renames',
      '--no-ext-diff',
      '--no-textconv',
      base,
      '--',
    ]),
  ]);
  const { branch, entries } = parsePorcelainV2(porcelain);
  const counts = parseNumstat(numstat);

  const listed = entries.slice(0, MAX_FILES);
  // Untracked files have no numstat: their lines are counted from the files (the first few).
  const toCount = listed
    .filter((e) => e.kind === 'untracked' && !counts.has(e.path))
    .slice(0, COUNT_UNTRACKED);
  const lines = await Promise.all(toCount.map((e) => countLines(join(repo.root, e.path))));
  toCount.forEach((e, i) => {
    const c = lines[i];
    if (c !== undefined)
      counts.set(e.path, 'binary' in c ? { binary: true } : { added: c.added, removed: 0 });
  });

  const files: GitFileChange[] = [];
  let added = 0;
  let removed = 0;
  for (const e of listed) {
    const file: GitFileChange = {
      path: e.path,
      ...(e.from === undefined ? {} : { from: e.from }),
      kind: e.kind,
      staged: e.xy[0] !== '.' && e.xy[0] !== '?',
    };
    const n = counts.get(e.path);
    if (n?.binary) file.binary = true;
    if (n?.added !== undefined) {
      file.added = n.added;
      added += n.added;
    }
    if (n?.removed !== undefined) {
      file.removed = n.removed;
      removed += n.removed;
    }
    files.push(file);
  }
  return {
    root: repo.root,
    ...branch,
    files,
    ...(entries.length > MAX_FILES ? { truncated: true } : {}),
    added,
    removed,
  };
}
