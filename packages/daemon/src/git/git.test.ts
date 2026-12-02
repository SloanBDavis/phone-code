import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activityOf, commit, currentPr, push, rollUp } from './actions.ts';
import { Checkpoints, snapshot } from './checkpoints.ts';
import { cleanDraft, commitPrompt } from './drafts.ts';
import { diffRevs, diffWorktree, unquote } from './diff.ts';
import { findRepo, type Repo } from './repo.ts';
import { createWorktree, removeWorktree, slugify } from './worktrees.ts';
import { git, gitText, safeRev } from './run.ts';
import { parseNumstat, parsePorcelainV2, readStatus } from './status.ts';

const made: string[] = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

/** A fresh repository with git's identity set, so commits work anywhere. */
async function repo(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'wandr-git-'));
  made.push(dir);
  await gitText(dir, ['init', '-q', '-b', 'main']);
  await gitText(dir, ['config', 'user.email', 'test@example.com']);
  await gitText(dir, ['config', 'user.name', 'Test']);
  return dir;
}

const write = (dir: string, path: string, text: string | Uint8Array): void => {
  mkdirSync(join(dir, path, '..'), { recursive: true });
  writeFileSync(join(dir, path), text);
};

async function repoOf(dir: string): Promise<Repo> {
  const r = await findRepo(dir);
  if (r === undefined) throw new Error(`${dir} is not a repository`);
  return r;
}

/** The error a call fails with (a GitError, or a UserError worth showing). */
async function failure(p: Promise<unknown>): Promise<Error> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(err instanceof Error)) throw new Error('expected it to fail');
  return err;
}

async function commitAll(dir: string, message = 'commit'): Promise<void> {
  await gitText(dir, ['add', '-A']);
  await gitText(dir, ['commit', '-q', '-m', message]);
}

describe('findRepo', () => {
  test('a repository, from a subfolder', async () => {
    const dir = await repo();
    write(dir, 'a/b.txt', 'x\n');
    await commitAll(dir);
    const r = await findRepo(join(dir, 'a'));
    expect(r?.hasHead).toBe(true);
    expect(r?.gitDir).toBe(join(r?.root ?? '', '.git'));
    expect(r?.commonDir).toBe(r?.gitDir ?? '');
  });
  test('no commit yet', async () => {
    const r = await findRepo(await repo());
    expect(r?.hasHead).toBe(false);
  });
  test('not a repository', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wandr-nogit-'));
    made.push(dir);
    expect(await findRepo(dir)).toBeUndefined();
  });
  test('a linked worktree shares the common dir', async () => {
    const dir = await repo();
    write(dir, 'f.txt', '1\n');
    await commitAll(dir);
    const wt = join(dir, '..', `${dir.split('/').at(-1) ?? ''}-wt`);
    made.push(wt);
    await gitText(dir, ['worktree', 'add', '-q', '-b', 'side', wt]);
    const main = await findRepo(dir);
    const linked = await findRepo(wt);
    expect(linked?.commonDir).toBe(main?.commonDir ?? '');
    expect(linked?.gitDir).not.toBe(main?.gitDir ?? '');
  });
});

describe('readStatus', () => {
  test('clean', async () => {
    const dir = await repo();
    write(dir, 'f.txt', '1\n');
    await commitAll(dir);
    const s = await readStatus(await repoOf(dir));
    expect(s.branch).toBe('main');
    expect(s.files).toEqual([]);
    expect(s.head).toMatch(/^[0-9a-f]{12}$/);
  });

  test('modified, staged, added, deleted, renamed, untracked and binary', async () => {
    const dir = await repo();
    write(dir, 'mod.txt', 'a\nb\nc\n');
    write(dir, 'gone.txt', 'x\ny\n');
    write(dir, 'old name.txt', 'one\ntwo\nthree\nfour\nfive\n');
    write(dir, 'img.bin', new Uint8Array([0, 1, 2, 3]));
    await commitAll(dir);
    write(dir, 'mod.txt', 'a\nB\nc\nd\n');
    rmSync(join(dir, 'gone.txt'));
    await gitText(dir, ['mv', 'old name.txt', 'new name.txt']);
    write(dir, 'staged.txt', 's\n');
    await gitText(dir, ['add', 'staged.txt']);
    write(dir, 'dir/untracked.txt', 'u1\nu2\nu3');
    write(dir, 'img.bin', new Uint8Array([0, 9, 9, 9, 9]));
    const s = await readStatus(await repoOf(dir));
    const by = new Map(s.files.map((f) => [f.path, f]));
    expect(by.get('mod.txt')).toMatchObject({ kind: 'modified', staged: false, added: 2, removed: 1 });
    expect(by.get('gone.txt')).toMatchObject({ kind: 'deleted', added: 0, removed: 2 });
    expect(by.get('new name.txt')).toMatchObject({ kind: 'renamed', from: 'old name.txt', staged: true });
    expect(by.get('staged.txt')).toMatchObject({ kind: 'added', staged: true, added: 1, removed: 0 });
    expect(by.get('dir/untracked.txt')).toMatchObject({ kind: 'untracked', staged: false, added: 3 });
    expect(by.get('img.bin')).toMatchObject({ kind: 'modified', binary: true });
    expect(s.added).toBe(2 + 1 + 3);
    expect(s.removed).toBe(1 + 2);
  });

  test('before the first commit', async () => {
    const dir = await repo();
    write(dir, 'a.txt', '1\n2\n');
    await gitText(dir, ['add', 'a.txt']);
    write(dir, 'b.txt', 'x\n');
    const s = await readStatus(await repoOf(dir));
    expect(s.head).toBeUndefined();
    expect(s.branch).toBe('main');
    expect(s.files.find((f) => f.path === 'a.txt')).toMatchObject({ kind: 'added', added: 2 });
    expect(s.files.find((f) => f.path === 'b.txt')).toMatchObject({ kind: 'untracked', added: 1 });
  });

  test('detached, and ahead of its upstream', async () => {
    const dir = await repo();
    write(dir, 'f.txt', '1\n');
    await commitAll(dir, 'one');
    await gitText(dir, ['branch', 'base']);
    await gitText(dir, ['branch', '--set-upstream-to=base']);
    write(dir, 'f.txt', '2\n');
    await commitAll(dir, 'two');
    let s = await readStatus(await repoOf(dir));
    expect(s).toMatchObject({ branch: 'main', upstream: 'base', ahead: 1, behind: 0 });
    await gitText(dir, ['checkout', '-q', '--detach']);
    s = await readStatus(await repoOf(dir));
    expect(s.detached).toBe(true);
    expect(s.branch).toBeUndefined();
  });

  test('a conflict', async () => {
    const dir = await repo();
    write(dir, 'f.txt', 'base\n');
    await commitAll(dir);
    await gitText(dir, ['checkout', '-q', '-b', 'other']);
    write(dir, 'f.txt', 'other\n');
    await commitAll(dir);
    await gitText(dir, ['checkout', '-q', 'main']);
    write(dir, 'f.txt', 'main\n');
    await commitAll(dir);
    await gitText(dir, ['merge', 'other'], { okCodes: [1] });
    const s = await readStatus(await repoOf(dir));
    expect(s.files).toEqual([expect.objectContaining({ path: 'f.txt', kind: 'conflicted' })]);
  });

  test('an untracked FIFO, or a symlink to one, is not read', async () => {
    const dir = await repo();
    write(dir, 'a.txt', '1\n');
    await commitAll(dir);
    Bun.spawnSync(['mkfifo', join(dir, 'pipe')]);
    symlinkSync(join(dir, 'pipe'), join(dir, 'link'));
    write(dir, 'new.txt', 'one\ntwo\n');
    const s = await Promise.race([
      readStatus(await repoOf(dir)),
      new Promise<undefined>((resolve) => setTimeout(resolve, 3000)),
    ]);
    expect(s?.files.find((f) => f.path === 'new.txt')).toMatchObject({ added: 2 });
    expect(s?.files.find((f) => f.path === 'link')?.added).toBeUndefined();
  });

  test('status never takes the index lock', async () => {
    const dir = await repo();
    write(dir, 'f.txt', '1\n');
    await commitAll(dir);
    // Another git (the agent's) holds the lock: status still answers, and leaves it alone.
    writeFileSync(join(dir, '.git', 'index.lock'), '');
    write(dir, 'f.txt', '2\n');
    const s = await readStatus(await repoOf(dir));
    expect(s.files).toHaveLength(1);
  });
});

describe('diff', () => {
  test('the working tree: edits, new untracked files, deletions and odd names; the index is left alone', async () => {
    const dir = await repo();
    write(dir, 'a.txt', '1\n2\n3\n');
    write(dir, 'gone.txt', 'bye\n');
    await commitAll(dir);
    write(dir, 'a.txt', '1\nTWO\n3\n4\n');
    rmSync(join(dir, 'gone.txt'));
    write(dir, 'new file.txt', 'hi\n');
    write(dir, 'tab\tname.txt', 't\n');
    write(dir, 'pic.bin', new Uint8Array([0, 1, 2]));
    const before = await gitText(dir, ['status', '--porcelain']);
    const d = await diffWorktree(await repoOf(dir));
    const by = new Map(d.files.map((f) => [f.path, f]));
    expect(by.get('a.txt')).toMatchObject({ kind: 'modified', added: 2, removed: 1 });
    expect(by.get('a.txt')?.patch).toStartWith('@@ -1,3 +1,4 @@');
    expect(by.get('a.txt')?.patch).toContain('+TWO\n');
    expect(by.get('gone.txt')).toMatchObject({ kind: 'deleted', added: 0, removed: 1 });
    expect(by.get('new file.txt')).toMatchObject({
      kind: 'added',
      added: 1,
      removed: 0,
      patch: '@@ -0,0 +1 @@\n+hi\n',
    });
    expect(by.get('tab\tname.txt')).toMatchObject({ kind: 'added', added: 1 });
    expect(by.get('pic.bin')).toMatchObject({ kind: 'added', binary: true });
    expect(by.get('pic.bin')?.patch).toBeUndefined();
    expect(d).toMatchObject({ added: 4, removed: 2 });
    expect(await gitText(dir, ['status', '--porcelain'])).toBe(before);
  });

  test('one file, and before the first commit', async () => {
    const dir = await repo();
    write(dir, 'x.txt', 'x\n');
    write(dir, 'y.txt', 'y\n');
    const d = await diffWorktree(await repoOf(dir), 'y.txt');
    expect(d.files.map((f) => f.path)).toEqual(['y.txt']);
  });

  test('between two commits, with a rename', async () => {
    const dir = await repo();
    write(dir, 'old.txt', 'a\nb\nc\nd\ne\n');
    await commitAll(dir, 'one');
    const one = (await gitText(dir, ['rev-parse', 'HEAD'])).trim();
    await gitText(dir, ['mv', 'old.txt', 'new.txt']);
    write(dir, 'new.txt', 'a\nb\nc\nd\nE\n');
    await commitAll(dir, 'two');
    const d = await diffRevs(await repoOf(dir), one, 'HEAD');
    expect(d.files).toEqual([
      expect.objectContaining({ path: 'new.txt', from: 'old.txt', kind: 'renamed', added: 1, removed: 1 }),
    ]);
  });

  test('a file too long to send is listed without its hunks', async () => {
    const dir = await repo();
    write(dir, 'f.txt', '');
    await commitAll(dir);
    write(dir, 'f.txt', 'line\n'.repeat(40_000));
    write(dir, 'small.txt', 's\n');
    const d = await diffWorktree(await repoOf(dir));
    expect(d.files.find((f) => f.path === 'f.txt')).toMatchObject({ added: 40_000, tooLarge: true });
    expect(d.files.find((f) => f.path === 'small.txt')?.patch).toBe('@@ -0,0 +1 @@\n+s\n');
  });

  test('a diff too large to send at all: its files, with renames, and only the one asked for', async () => {
    const dir = await repo();
    write(dir, 'old.txt', 'a\nb\nc\nd\ne\n');
    write(dir, 'big.txt', '');
    await commitAll(dir, 'one');
    const one = (await gitText(dir, ['rev-parse', 'HEAD'])).trim();
    rmSync(join(dir, 'old.txt'));
    write(dir, 'new.txt', 'a\nb\nc\nd\nE\n');
    // Over the 16 MB git may print for one diff.
    write(dir, 'big.txt', 'x\n'.repeat(6_000_000));
    await commitAll(dir, 'two');
    const r = await repoOf(dir);
    const all = await diffRevs(r, one, 'HEAD');
    expect(all.truncated).toBe(true);
    expect(all.files).toEqual([
      { path: 'big.txt', kind: 'modified', tooLarge: true, added: 6_000_000, removed: 0 },
      { path: 'new.txt', from: 'old.txt', kind: 'renamed', tooLarge: true, added: 1, removed: 1 },
    ]);
    const big = await diffRevs(r, one, 'HEAD', 'big.txt');
    expect(big.files.map((f) => f.path)).toEqual(['big.txt']);
  });

  test('unquote', () => {
    expect(unquote('plain')).toBe('plain');
    expect(unquote('"a\\tb"')).toBe('a\tb');
    expect(unquote('"caf\\303\\251"')).toBe('café');
  });
});

describe('checkpoints', () => {
  test("a turn's changes, without touching the index, branch, stash or HEAD", async () => {
    const dir = await repo();
    write(dir, 'a.txt', '1\n2\n');
    write(dir, '.gitignore', 'build/\n');
    await commitAll(dir);
    write(dir, 'a.txt', '1\n2\nuser edit before the turn\n');
    await gitText(dir, ['add', 'a.txt']);
    const state = async (): Promise<string> =>
      [
        await gitText(dir, ['status', '--porcelain=v2', '--branch']),
        await gitText(dir, ['rev-parse', 'HEAD']),
        await gitText(dir, ['stash', 'list']),
        await gitText(dir, ['log', '--oneline', '--exclude=refs/wandr/*', '--all']),
      ].join('|');
    const before = await state();

    const cp = new Checkpoints(dir, 'chat1');
    await cp.start('u_turn1');
    // The agent works: an edit, a new file, a deletion, and something ignored.
    write(dir, 'a.txt', '1\nTWO\nuser edit before the turn\n');
    write(dir, 'src/new.ts', 'export {};\n');
    write(dir, 'build/out.js', 'ignored\n');
    const changes = await cp.end();
    expect(changes).toEqual({ files: 2, added: 2, removed: 1, checkpoint: 'u_turn1' });

    const d = await cp.diff('u_turn1');
    expect(d.files.map((f) => [f.path, f.kind])).toEqual([
      ['a.txt', 'modified'],
      ['src/new.ts', 'added'],
    ]);
    // Only what the turn did: the user's earlier edit is not in it.
    expect(d.files[0]?.patch).not.toContain('+user edit');

    // The working tree and everything the user sees are as they were, but for the agent's edits.
    write(dir, 'a.txt', '1\n2\nuser edit before the turn\n');
    rmSync(join(dir, 'src'), { recursive: true });
    rmSync(join(dir, 'build'), { recursive: true });
    expect(await state()).toBe(before);
    expect(await gitText(dir, ['for-each-ref', '--format=%(refname)', 'refs/wandr'])).toBe(
      'refs/wandr/checkpoints/chat1/u_turn1/end\nrefs/wandr/checkpoints/chat1/u_turn1/start\n',
    );

    await cp.drop();
    expect(await gitText(dir, ['for-each-ref', 'refs/wandr'])).toBe('');
  });

  test('back to back: the next turn, sent as one ends, counts only its own changes', async () => {
    const dir = await repo();
    write(dir, 'a.txt', '1\n');
    await commitAll(dir);
    const cp = new Checkpoints(dir, 'chat5');
    await cp.start('u_one');
    write(dir, 'one.txt', '1\n');
    // Not awaited: the queued message goes out the moment the turn ends.
    const ended = cp.end();
    const next = cp.start('u_two');
    expect(await ended).toMatchObject({ files: 1, checkpoint: 'u_one' });
    await next;
    write(dir, 'two.txt', '2\n2\n');
    expect(await cp.end()).toEqual({ files: 1, added: 2, removed: 0, checkpoint: 'u_two' });
    expect((await cp.diff('u_two')).files.map((f) => f.path)).toEqual(['two.txt']);
  });

  test('a message taken in the middle of a turn: its own turn starts where that one ends', async () => {
    const dir = await repo();
    write(dir, 'a.txt', '1\n');
    await commitAll(dir);
    const cp = new Checkpoints(dir, 'chat6');
    await cp.start('u_one');
    write(dir, 'one.txt', '1\n');
    await cp.follow('u_two');
    expect(await cp.end()).toMatchObject({ files: 1, checkpoint: 'u_one' });
    write(dir, 'two.txt', '2\n2\n');
    expect(await cp.end()).toEqual({ files: 1, added: 2, removed: 0, checkpoint: 'u_two' });
    expect((await cp.diff('u_two')).files.map((f) => f.path)).toEqual(['two.txt']);

    // Taken just after the turn it was sent in had ended: from that end too.
    await cp.start('u_three');
    write(dir, 'three.txt', '3\n');
    expect(await cp.end()).toMatchObject({ checkpoint: 'u_three' });
    await cp.follow('u_four');
    write(dir, 'four.txt', '4\n');
    expect(await cp.end()).toEqual({ files: 1, added: 1, removed: 0, checkpoint: 'u_four' });

    // A start that was not used (the message was taken back) leaves no turn behind.
    await cp.start('u_five');
    await cp.cancel('u_five');
    write(dir, 'five.txt', '5\n');
    expect(await cp.end()).toBeUndefined();
  });

  test('big untracked files stay out of snapshots', async () => {
    const dir = await repo();
    write(dir, 'a.txt', '1\n');
    await commitAll(dir);
    write(dir, 'small.txt', 's\n');
    write(dir, 'data/huge.bin', new Uint8Array(21 * 1024 * 1024));
    const snap = await snapshot(await repoOf(dir), 15_000);
    expect((await gitText(dir, ['ls-tree', '-r', '--name-only', snap])).trim().split('\n')).toEqual([
      'a.txt',
      'small.txt',
    ]);
    // Nothing of it reached the object store either.
    const blob = (await gitText(dir, ['hash-object', 'data/huge.bin'])).trim();
    expect((await git(dir, ['cat-file', '-e', blob], { okCodes: [1, 128] })).code).not.toBe(0);
  });

  test('a turn that changed nothing has no changes', async () => {
    const dir = await repo();
    write(dir, 'a.txt', '1\n');
    await commitAll(dir);
    const cp = new Checkpoints(dir, 'chat2');
    await cp.start('u_t');
    expect(await cp.end()).toBeUndefined();
  });

  test('before the first commit, and with commit signing on', async () => {
    const dir = await repo();
    // A snapshot must never ask for a signature (a passphrase prompt on every turn).
    await gitText(dir, ['config', 'commit.gpgSign', 'true']);
    await gitText(dir, ['config', 'gpg.program', '/bin/false']);
    const cp = new Checkpoints(dir, 'chat3');
    await cp.start('u_t');
    write(dir, 'first.txt', 'x\n');
    expect(await cp.end()).toEqual({ files: 1, added: 1, removed: 0, checkpoint: 'u_t' });
  });

  test('outside a repository: nothing, and no error', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wandr-nogit-'));
    made.push(dir);
    const cp = new Checkpoints(dir, 'chat4');
    await cp.start('u_t');
    write(dir, 'f.txt', 'x');
    expect(await cp.end()).toBeUndefined();
  });

  test('a snapshot over its budget is given up', async () => {
    const dir = await repo();
    write(dir, 'a.txt', '1\n');
    await commitAll(dir);
    // A clean filter that hangs stands in for a repository too big to read in time.
    write(dir, '.gitattributes', '*.slow filter=slow\n');
    await gitText(dir, ['config', 'filter.slow.clean', 'sleep 5; cat']);
    write(dir, 'x.slow', 'data\n');
    const started = Date.now();
    await failure(snapshot(await repoOf(dir), 300));
    expect(Date.now() - started).toBeLessThan(2500);
  });

  test('ids that are not safe in a ref name are refused', async () => {
    const dir = await repo();
    const cp = new Checkpoints(dir, '../x');
    await cp.start('u_t');
    expect(await cp.end()).toBeUndefined();
    expect(await gitText(dir, ['for-each-ref', 'refs/wandr'])).toBe('');
  });
});

describe('actions', () => {
  test('commit everything, untracked files and deletions included; the hooks run', async () => {
    const dir = await repo();
    write(dir, 'a.txt', '1\n');
    write(dir, 'gone.txt', 'x\n');
    await commitAll(dir);
    write(dir, 'a.txt', '2\n');
    rmSync(join(dir, 'gone.txt'));
    write(dir, 'new.txt', 'n\n');
    write(dir, '.git/hooks/commit-msg', '#!/bin/sh\necho "$(cat "$1") [hooked]" > "$1"\n');
    chmodSync(join(dir, '.git/hooks/commit-msg'), 0o755);
    await commit(await repoOf(dir), '  Change things  \n');
    expect((await gitText(dir, ['log', '-1', '--format=%s'])).trim()).toBe('Change things [hooked]');
    expect((await readStatus(await repoOf(dir))).files).toEqual([]);
  });

  test('commit only some files: the rest, staged or not, stays out', async () => {
    const dir = await repo();
    write(dir, 'a.txt', '1\n');
    write(dir, 'b.txt', '1\n');
    await commitAll(dir);
    write(dir, 'a.txt', '2\n');
    write(dir, 'b.txt', '2\n');
    await gitText(dir, ['add', 'b.txt']);
    write(dir, 'c.txt', 'new\n');
    await commit(await repoOf(dir), 'Only a and c', ['a.txt', 'c.txt']);
    expect((await gitText(dir, ['show', '--name-only', '--format=', 'HEAD'])).trim().split('\n')).toEqual([
      'a.txt',
      'c.txt',
    ]);
    const s = await readStatus(await repoOf(dir));
    expect(s.files).toEqual([expect.objectContaining({ path: 'b.txt', staged: true })]);
  });

  test('commit everything after a merge whose conflict was resolved', async () => {
    const dir = await repo();
    write(dir, 'a.txt', 'base\n');
    await commitAll(dir);
    await gitText(dir, ['checkout', '-q', '-b', 'other']);
    write(dir, 'a.txt', 'theirs\n');
    await commitAll(dir, 'theirs');
    await gitText(dir, ['checkout', '-q', 'main']);
    write(dir, 'a.txt', 'ours\n');
    await commitAll(dir, 'ours');
    await git(dir, ['merge', '-q', 'other'], { okCodes: [1] });
    write(dir, 'a.txt', 'both\n');
    await commit(await repoOf(dir), 'Merge other');
    // A merge commit: two parents.
    expect(
      (await gitText(dir, ['log', '-1', '--format=%s|%p'])).trim().split('|')[1]?.split(' '),
    ).toHaveLength(2);
    expect((await readStatus(await repoOf(dir))).files).toEqual([]);
  });

  test('a hook that says no: its own words, and the index as it was', async () => {
    const dir = await repo();
    write(dir, 'a.txt', '1\n');
    write(dir, 'b.txt', '1\n');
    await commitAll(dir);
    write(dir, 'a.txt', '2\n');
    write(dir, 'b.txt', '2\n');
    await gitText(dir, ['add', 'b.txt']);
    write(dir, 'new.txt', 'n\n');
    const before = await gitText(dir, ['status', '--porcelain']);
    write(dir, '.git/hooks/pre-commit', '#!/bin/sh\necho "checking"\necho "lint failed: a.txt"\nexit 1\n');
    chmodSync(join(dir, '.git/hooks/pre-commit'), 0o755);
    const err = await failure(commit(await repoOf(dir), 'Change'));
    expect(err.message).toBe('lint failed: a.txt');
    expect(await gitText(dir, ['status', '--porcelain'])).toBe(before);
    // And with some files only.
    await failure(commit(await repoOf(dir), 'Change', ['a.txt', 'new.txt']));
    expect(await gitText(dir, ['status', '--porcelain'])).toBe(before);
  });

  test('nothing to commit, and no message, are said plainly', async () => {
    const dir = await repo();
    write(dir, 'a.txt', '1\n');
    await commitAll(dir);
    expect((await failure(commit(await repoOf(dir), 'msg'))).message).toMatch(/Nothing to commit/);
    expect((await failure(commit(await repoOf(dir), '   '))).message).toBe('A commit needs a message.');
  });

  test('push: the first time it sets the upstream; a rejected push says to pull', async () => {
    const remote = mkdtempSync(join(tmpdir(), 'wandr-remote-'));
    made.push(remote);
    await gitText(remote, ['init', '-q', '--bare', '-b', 'main']);
    const dir = await repo();
    await gitText(dir, ['remote', 'add', 'origin', remote]);
    write(dir, 'a.txt', '1\n');
    await commitAll(dir);
    await gitText(dir, ['checkout', '-q', '-b', 'feature']);
    write(dir, 'a.txt', '2\n');
    await commitAll(dir);
    await push(await repoOf(dir));
    expect((await gitText(dir, ['rev-parse', '--abbrev-ref', '@{upstream}'])).trim()).toBe('origin/feature');
    expect((await gitText(remote, ['rev-parse', 'feature'])).trim()).toBe(
      (await gitText(dir, ['rev-parse', 'HEAD'])).trim(),
    );

    // Someone else pushes to the branch.
    const other = await repo();
    await gitText(other, ['fetch', '-q', remote, 'feature']);
    await gitText(other, ['checkout', '-q', '-b', 'feature', 'FETCH_HEAD']);
    write(other, 'b.txt', 'theirs\n');
    await commitAll(other);
    await gitText(other, ['push', '-q', remote, 'feature']);
    write(dir, 'a.txt', '3\n');
    await commitAll(dir);
    expect((await failure(push(await repoOf(dir)))).message).toMatch(/pull them first/);
  });

  test('a push the remote turns down (a hook, a protected branch) is not a reason to pull', async () => {
    const remote = mkdtempSync(join(tmpdir(), 'wandr-remote-'));
    made.push(remote);
    await gitText(remote, ['init', '-q', '--bare', '-b', 'main']);
    write(remote, 'hooks/pre-receive', '#!/bin/sh\necho "main is protected" >&2\nexit 1\n');
    chmodSync(join(remote, 'hooks/pre-receive'), 0o755);
    const dir = await repo();
    await gitText(dir, ['remote', 'add', 'origin', remote]);
    write(dir, 'a.txt', '1\n');
    await commitAll(dir);
    const err = await failure(push(await repoOf(dir)));
    expect(err.message).toBe(
      'The remote turned the push down (pre-receive hook declined): main is protected',
    );
  });

  test('gh failing without a word says which command failed', async () => {
    const dir = await repo();
    const bin = mkdtempSync(join(tmpdir(), 'wandr-bin-'));
    made.push(bin);
    write(bin, 'gh', '#!/bin/sh\nexit 1\n');
    chmodSync(join(bin, 'gh'), 0o755);
    const path = process.env['PATH'];
    process.env['PATH'] = `${bin}:${path ?? ''}`;
    try {
      expect((await failure(currentPr(await repoOf(dir)))).message).toBe('gh pr failed');
    } finally {
      process.env['PATH'] = path;
    }
  });

  test("activity on a pull request leaves out the signed-in user's own (the agent's) comments", () => {
    const raw = {
      comments: [{ author: { login: 'me' } }, { author: { login: 'reviewer' } }, { body: 'no author' }],
      reviews: [{ author: { login: 'me' } }, { author: { login: 'reviewer' } }],
    };
    expect(activityOf(raw, 'me')).toBe(3);
    expect(activityOf(raw, undefined)).toBe(5);
  });

  test('push needs a branch and a remote', async () => {
    const dir = await repo();
    write(dir, 'a.txt', '1\n');
    await commitAll(dir);
    expect((await failure(push(await repoOf(dir)))).message).toBe(
      'This repository has no remote to push to.',
    );
    await gitText(dir, ['checkout', '-q', '--detach']);
    expect((await failure(push(await repoOf(dir)))).message).toMatch(/Not on a branch/);
  });

  test('checks roll up: any failure fails, anything running is pending', () => {
    expect(rollUp([])).toBe('none');
    expect(rollUp([{ status: 'COMPLETED', conclusion: 'SUCCESS' }, { state: 'SUCCESS' }])).toBe('passing');
    expect(rollUp([{ status: 'IN_PROGRESS' }, { status: 'COMPLETED', conclusion: 'SUCCESS' }])).toBe(
      'pending',
    );
    expect(rollUp([{ state: 'PENDING' }])).toBe('pending');
    expect(rollUp([{ status: 'IN_PROGRESS' }, { status: 'COMPLETED', conclusion: 'FAILURE' }])).toBe(
      'failing',
    );
    expect(rollUp([{ state: 'ERROR' }])).toBe('failing');
  });

  test('the commit prompt carries the changes and the style; drafts lose a code fence', async () => {
    const dir = await repo();
    write(dir, 'a.txt', '1\n');
    await commitAll(dir, 'feat: first');
    write(dir, 'a.txt', '2\n');
    const prompt = await commitPrompt(await repoOf(dir));
    expect(prompt).toContain('feat: first');
    expect(prompt).toContain('--- modified a.txt (+1 -1)');
    expect(prompt).toContain('+2');
    expect(cleanDraft('```\nFix it\n\nBody\n```')).toBe('Fix it\n\nBody');
    expect(cleanDraft('  Fix it  ')).toBe('Fix it');
  });
});

/** A throwaway state folder (where worktrees go). */
function stateDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'wandr-state-'));
  made.push(d);
  return d;
}

describe('worktrees', () => {
  test('slugify', () => {
    expect(slugify('Fix the flaky auth test!')).toBe('fix-the-flaky-auth-test');
    expect(slugify('  Café — déjà vu  ')).toBe('cafe-deja-vu');
    expect(slugify('!!!')).toBe('chat');
    expect(slugify('a'.repeat(80))).toHaveLength(40);
  });

  test("a chat's worktree: its own branch and checkout, the same subfolder, a free name", async () => {
    const dir = await repo();
    write(dir, 'src/a.txt', '1\n');
    await commitAll(dir);
    write(dir, 'src/a.txt', 'not committed\n');
    const root = stateDir();
    const one = await createWorktree(root, join(dir, 'src'), 'Fix the tests');
    expect(one.worktree.branch).toBe('wandr/fix-the-tests');
    expect(one.cwd).toBe(join(one.worktree.path, 'src'));
    expect(one.worktree.path.startsWith(join(root, 'worktrees'))).toBe(true);
    // From what is committed: the uncommitted edit stays in the original checkout.
    expect(await Bun.file(join(one.cwd, 'a.txt')).text()).toBe('1\n');
    expect((await gitText(one.cwd, ['branch', '--show-current'])).trim()).toBe('wandr/fix-the-tests');
    const two = await createWorktree(root, dir, 'Fix the tests');
    expect(two.worktree.branch).toBe('wandr/fix-the-tests-2');
    // The original checkout is as it was.
    expect((await gitText(dir, ['branch', '--show-current'])).trim()).toBe('main');
  });

  test('removed when clean; kept with uncommitted work; the branch always stays', async () => {
    const dir = await repo();
    write(dir, 'a.txt', '1\n');
    await commitAll(dir);
    const root = stateDir();
    const clean = await createWorktree(root, dir, 'clean');
    write(clean.cwd, 'a.txt', 'committed in the worktree\n');
    await commitAll(clean.cwd, 'work');
    expect(await removeWorktree(clean.worktree)).toBe('removed');
    expect(await Bun.file(join(clean.worktree.path, 'a.txt')).exists()).toBe(false);
    expect((await gitText(dir, ['log', '-1', '--format=%s', 'wandr/clean'])).trim()).toBe('work');

    const dirty = await createWorktree(root, dir, 'dirty');
    write(dirty.cwd, 'new.txt', 'not committed\n');
    expect(await removeWorktree(dirty.worktree)).toBe('kept');
    expect(await Bun.file(join(dirty.cwd, 'new.txt')).exists()).toBe(true);

    const gone = await createWorktree(root, dir, 'gone');
    rmSync(gone.worktree.path, { recursive: true });
    expect(await removeWorktree(gone.worktree)).toBe('gone');
    expect(await gitText(dir, ['worktree', 'list'])).not.toContain(gone.worktree.path);
  });

  test('from a folder reached through a symlink; a subfolder not in the checkout gives its top level', async () => {
    const dir = await repo();
    write(dir, 'src/a.txt', '1\n');
    await commitAll(dir);
    write(dir, 'scratch/x.txt', 'not committed\n');
    const links = mkdtempSync(join(tmpdir(), 'wandr-link-'));
    made.push(links);
    const link = join(links, 'code');
    symlinkSync(dir, link);
    const root = stateDir();
    const one = await createWorktree(root, join(link, 'src'), 'linked');
    expect(one.cwd).toBe(join(one.worktree.path, 'src'));
    expect(await Bun.file(join(one.cwd, 'a.txt')).text()).toBe('1\n');
    const two = await createWorktree(root, join(link, 'scratch'), 'scratch');
    expect(two.cwd).toBe(two.worktree.path);
  });

  test('needs a repository with a commit', async () => {
    const plain = mkdtempSync(join(tmpdir(), 'wandr-nogit-'));
    made.push(plain);
    expect((await failure(createWorktree(stateDir(), plain, 'x'))).message).toBe(
      'A worktree needs a folder in a git repository.',
    );
    expect((await failure(createWorktree(stateDir(), await repo(), 'x'))).message).toBe(
      'A worktree needs a repository with at least one commit.',
    );
  });
});

describe('run', () => {
  test('a command that hangs is stopped at its timeout', async () => {
    const dir = await repo();
    const started = Date.now();
    const err = await failure(git(dir, ['-c', 'alias.slow=!sleep 5', 'slow'], { timeoutMs: 300 }));
    expect(err.message).toContain('took too long');
    expect(Date.now() - started).toBeLessThan(3000);
  });
  test('output over the cap fails instead of filling memory', async () => {
    const dir = await repo();
    write(dir, 'big.txt', 'x'.repeat(10_000));
    await commitAll(dir);
    const err = await failure(git(dir, ['show', 'HEAD:big.txt'], { maxBytes: 1000 }));
    expect(err.message).toContain('output too large');
    expect((await git(dir, ['show', 'HEAD:big.txt'])).stdout.byteLength).toBe(10_000);
  });
  test('a folder that is not there is said so (not "git is not installed")', async () => {
    const gone = join(tmpdir(), 'wandr-no-such-folder');
    expect((await failure(git(gone, ['status']))).message).toBe(`${gone} does not exist`);
  });
  test('with nothing on stderr, the last line on stdout says why', async () => {
    const dir = await repo();
    const err = await failure(git(dir, ['-c', 'alias.bad=!echo working; echo it broke; exit 3', 'bad']));
    expect(err.message).toBe('it broke');
  });
  test("git's own message, without its prefix", async () => {
    const dir = await repo();
    const err = await failure(git(dir, ['show', 'nope']));
    expect(err.message).toMatch(/^ambiguous argument 'nope'/);
  });
});

describe('parsers', () => {
  test('porcelain v2 paths with spaces, renames and copies', () => {
    const z = [
      '# branch.oid 0123456789abcdef0123456789abcdef01234567',
      '# branch.head feature/x y',
      '1 .M N... 100644 100644 100644 aaa bbb a file.txt',
      '2 R. N... 100644 100644 100644 aaa bbb R100 to dir/b.txt',
      'from dir/a.txt',
      '2 C. N... 100644 100644 100644 aaa bbb C075 copy.txt',
      'orig.txt',
      '? new thing.txt',
      '',
    ].join('\0');
    const { branch, entries } = parsePorcelainV2(z);
    expect(branch).toEqual({ head: '0123456789ab', branch: 'feature/x y' });
    expect(entries).toEqual([
      { path: 'a file.txt', xy: '.M', kind: 'modified' },
      { path: 'to dir/b.txt', from: 'from dir/a.txt', xy: 'R.', kind: 'renamed' },
      { path: 'copy.txt', from: 'orig.txt', xy: 'C.', kind: 'copied' },
      { path: 'new thing.txt', xy: '??', kind: 'untracked' },
    ]);
  });
  test('numstat with a rename and a binary file', () => {
    const z = ['3\t1\ta.txt', '0\t0\t', 'old.txt', 'new.txt', '-\t-\tpic.png', ''].join('\0');
    const m = parseNumstat(z);
    expect(m.get('a.txt')).toEqual({ added: 3, removed: 1 });
    expect(m.get('new.txt')).toEqual({ added: 0, removed: 0, from: 'old.txt' });
    expect(m.get('pic.png')).toEqual({ binary: true });
  });
  test('numstat paths with tabs keep their counts', () => {
    const m = parseNumstat(['2\t1\ta\tb.txt', ''].join('\0'));
    expect(m.get('a\tb.txt')).toEqual({ added: 2, removed: 1 });
  });
  test('safeRev refuses options and odd characters', () => {
    expect(safeRev('HEAD')).toBe('HEAD');
    expect(safeRev('refs/wandr/checkpoints/a/1/start')).toBe('refs/wandr/checkpoints/a/1/start');
    for (const bad of ['-x', '--output=/tmp/x', 'a b', 'a:b', 'HEAD~1', 'HEAD^{tree}', ''])
      expect(() => safeRev(bad)).toThrow();
  });
});
