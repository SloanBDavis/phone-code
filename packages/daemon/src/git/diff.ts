/**
 * Diffs for the app: one entry per file, with its kind, lines added and
 * removed, and its hunks (what DiffView shows), capped in size.
 *
 * One `git diff` call; the file headers are parsed here. The working tree is
 * diffed through a temporary copy of the index in which untracked files are
 * marked intent-to-add, so they show as new files without the user's own
 * index changing.
 */
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GitChangeKind, GitDiff, GitDiffFile } from '@wandr/protocol';
import { emptyTree, type Repo } from './repo.ts';
import { git, GitError, gitText, safeRev } from './run.ts';
import { parseNumstat } from './status.ts';

/** A file's hunks longer than this are left out (`tooLarge`). */
const MAX_FILE_PATCH = 128 * 1024;
/** All hunks together: files past it are listed without theirs (`truncated`). */
const MAX_TOTAL_PATCH = 1024 * 1024;
/** What git may print for one diff. */
const MAX_OUTPUT = 16 * 1024 * 1024;

const decoder = new TextDecoder();

/** A path as git prints it: C-quoted ("a\tb") when it has odd characters. */
export function unquote(p: string): string {
  if (!p.startsWith('"') || !p.endsWith('"')) return p;
  const bytes: number[] = [];
  const s = p.slice(1, -1);
  const enc = new TextEncoder();
  const simple: Record<string, number> = { n: 10, t: 9, r: 13, '"': 34, '\\': 92, a: 7, b: 8, f: 12, v: 11 };
  for (let i = 0; i < s.length; i++) {
    const c = s[i] ?? '';
    if (c !== '\\') {
      bytes.push(...enc.encode(c));
      continue;
    }
    const n = s[i + 1] ?? '';
    if (/[0-7]/.test(n)) {
      bytes.push(parseInt(s.slice(i + 1, i + 4), 8));
      i += 3;
    } else {
      bytes.push(simple[n] ?? n.charCodeAt(0));
      i += 1;
    }
  }
  return decoder.decode(new Uint8Array(bytes));
}

/** `a/x` or `"a/x"` -> `x`; undefined for /dev/null. */
function stripPrefix(raw: string, prefix: 'a/' | 'b/'): string | undefined {
  // git ends a name that has a space with a tab, so the name can be cut where it ends.
  const p = unquote(raw.replace(/\t$/, ''));
  if (p === '/dev/null') return undefined;
  return p.startsWith(prefix) ? p.slice(2) : p;
}

/** The path in a `diff --git a/P b/P` line, for a file that has no ---/+++ lines (mode, binary). */
function pathFromGitLine(rest: string): string {
  if (rest.startsWith('"')) {
    const end = rest.indexOf('" ');
    return stripPrefix(rest.slice(end + 2), 'b/') ?? '';
  }
  // a/P b/P with the same P: half of what is left after "a/" and " b/".
  const len = (rest.length - 5) / 2;
  return Number.isInteger(len) ? rest.slice(2, 2 + len) : rest.slice(2);
}

/** Splits `git diff` output into files. Exported for tests. */
export function parsePatch(text: string): GitDiffFile[] {
  const files: GitDiffFile[] = [];
  let total = 0;
  const chunks = text.split(/^(?=diff --git )/m).filter((c) => c.startsWith('diff --git '));
  for (const chunk of chunks) {
    const lines = chunk.split('\n');
    const first = lines[0] ?? '';
    let kind: GitChangeKind = 'modified';
    let path: string | undefined;
    let from: string | undefined;
    let oldPath: string | undefined;
    let binary = false;
    let added = 0;
    let removed = 0;
    let hunkStart = -1;
    for (let i = 1; i < lines.length; i++) {
      const l = lines[i] ?? '';
      if (l.startsWith('@@')) {
        hunkStart = i;
        break;
      }
      if (l.startsWith('new file mode')) kind = 'added';
      else if (l.startsWith('deleted file mode')) kind = 'deleted';
      else if (l.startsWith('rename from ')) {
        kind = 'renamed';
        from = unquote(l.slice('rename from '.length));
      } else if (l.startsWith('rename to ')) path = unquote(l.slice('rename to '.length));
      else if (l.startsWith('copy from ')) {
        kind = 'copied';
        from = unquote(l.slice('copy from '.length));
      } else if (l.startsWith('copy to ')) path = unquote(l.slice('copy to '.length));
      else if (l.startsWith('Binary files ') || l === 'GIT binary patch') binary = true;
      else if (l.startsWith('--- ')) oldPath = stripPrefix(l.slice(4), 'a/');
      else if (l.startsWith('+++ ')) path ??= stripPrefix(l.slice(4), 'b/');
    }
    path ??= oldPath ?? pathFromGitLine(first.slice('diff --git '.length));
    let patch: string | undefined;
    if (hunkStart >= 0) {
      const body = lines.slice(hunkStart);
      if (body.at(-1) === '') body.pop();
      for (const l of body) {
        if (l.startsWith('+')) added++;
        else if (l.startsWith('-')) removed++;
      }
      patch = `${body.join('\n')}\n`;
    }
    const file: GitDiffFile = { path, kind, ...(from === undefined ? {} : { from }) };
    if (binary) file.binary = true;
    else {
      file.added = added;
      file.removed = removed;
    }
    if (patch !== undefined) {
      if (patch.length > MAX_FILE_PATCH) file.tooLarge = true;
      else if (total + patch.length > MAX_TOTAL_PATCH) file.omitted = true;
      else {
        file.patch = patch;
        total += patch.length;
      }
    }
    files.push(file);
  }
  return files;
}

const DIFF_ARGS = [
  'diff',
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--no-relative',
  '--find-renames',
  '--src-prefix=a/',
  '--dst-prefix=b/',
];

function summarize(files: GitDiffFile[]): GitDiff {
  let added = 0;
  let removed = 0;
  for (const f of files) {
    added += f.added ?? 0;
    removed += f.removed ?? 0;
  }
  return { files, added, removed };
}

async function runDiff(repo: Repo, revs: string[], path: string | undefined, env?: Record<string, string>) {
  const pathspec = path === undefined ? [] : [`:(literal)${path}`];
  const args = [...DIFF_ARGS, ...revs, '--', ...pathspec];
  try {
    const out = await git(repo.root, args, {
      maxBytes: MAX_OUTPUT,
      timeoutMs: 20_000,
      ...(env ? { env } : {}),
    });
    return summarize(parsePatch(decoder.decode(out.stdout)));
  } catch (err) {
    if (err instanceof GitError && err.message.endsWith('output too large')) {
      // Too big to show: the files and their sizes, without hunks.
      const stat = await gitText(
        repo.root,
        [...DIFF_ARGS, '--numstat', '-z', ...revs, '--', ...pathspec],
        env ? { env } : {},
      );
      const files: GitDiffFile[] = [];
      for (const [p, n] of parseNumstat(stat)) {
        const f: GitDiffFile = {
          path: p,
          kind: n.from === undefined ? 'modified' : 'renamed',
          ...(n.from === undefined ? {} : { from: n.from }),
          tooLarge: true,
        };
        if (n.binary === true) f.binary = true;
        else {
          f.added = n.added ?? 0;
          f.removed = n.removed ?? 0;
        }
        files.push(f);
      }
      return { ...summarize(files), truncated: true };
    }
    throw err;
  }
}

/** Between two commits (or trees): what a turn changed. */
export function diffRevs(repo: Repo, from: string, to: string, path?: string): Promise<GitDiff> {
  return runDiff(repo, [safeRev(from), safeRev(to)], path);
}

/** HEAD (or nothing, before the first commit) against the working tree, untracked files as new. */
export async function diffWorktree(repo: Repo, path?: string): Promise<GitDiff> {
  const dir = await mkdtemp(join(tmpdir(), 'wandr-index-'));
  try {
    const index = join(dir, 'index');
    await copyFile(join(repo.gitDir, 'index'), index).catch(() => undefined); // none yet: empty
    let env: Record<string, string> | undefined = { GIT_INDEX_FILE: index };
    try {
      await git(repo.root, ['add', '--intent-to-add', '--ignore-errors', '--', '.'], {
        env,
        timeoutMs: 20_000,
      });
    } catch {
      // An index git cannot copy (a split index, say): the tracked files only, read from the real one.
      env = undefined;
    }
    const base = repo.hasHead ? 'HEAD' : await emptyTree(repo);
    return await runDiff(repo, [base], path, env);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
