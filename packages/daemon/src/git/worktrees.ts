/**
 * A worktree per chat: the chat works in a checkout of its own, on a branch
 * of its own, so several agents can work on one repository at once.
 *
 * Worktrees live in wandr's state folder (worktrees/<repo>-<id>/<name>), out
 * of the user's own folders. The branch is wandr/<name>, from the commit the
 * repository has checked out. Uncommitted changes there are not carried over.
 *
 * When the chat is deleted its worktree goes too, unless it has uncommitted
 * changes; the branch always stays, with whatever was committed on it. Files
 * git ignores do not count as changes and go with the worktree (.env, local
 * databases, build output): counting them would keep every worktree that has
 * node_modules. The app says so before the chat is deleted.
 */
import { createHash } from 'node:crypto';
import { mkdir, realpath, stat } from 'node:fs/promises';
import { basename, join, relative } from 'node:path';
import type { SessionWorktree } from '@wandr/protocol';
import { UserError } from '../util/errors.ts';
import { findRepo, type Repo } from './repo.ts';
import { git, gitText } from './run.ts';

/** `Fix the flaky auth test!` -> `fix-the-flaky-auth-test`, at most 40 characters. */
export function slugify(text: string): string {
  const slug = text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return slug === '' ? 'chat' : slug;
}

const exists = (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  );

const isDir = (path: string): Promise<boolean> =>
  stat(path).then(
    (s) => s.isDirectory(),
    () => false,
  );

/** A branch name not taken yet: wandr/<slug>, then wandr/<slug>-2, … */
async function freeName(repo: Repo, dir: string, slug: string): Promise<string> {
  for (let n = 1; n < 100; n++) {
    const name = n === 1 ? slug : `${slug}-${n}`;
    // oxlint-disable-next-line no-await-in-loop -- one name after another, until one is free
    const taken = await git(repo.root, ['show-ref', '--verify', '--quiet', `refs/heads/wandr/${name}`], {
      okCodes: [1],
    });
    // oxlint-disable-next-line no-await-in-loop -- see above
    if (taken.code === 1 && !(await exists(join(dir, name)))) return name;
  }
  throw new UserError('Could not find a free name for the worktree.');
}

/**
 * Makes a worktree for a new chat in `cwd`'s repository. The chat's folder is
 * the same place inside it as `cwd` is in the repository, or its top level when
 * that folder is not in the checkout.
 */
export async function createWorktree(
  stateRoot: string,
  cwd: string,
  name: string | undefined,
): Promise<{ cwd: string; worktree: SessionWorktree }> {
  const repo = await findRepo(cwd);
  if (repo === undefined) throw new UserError('A worktree needs a folder in a git repository.');
  if (!repo.hasHead) throw new UserError('A worktree needs a repository with at least one commit.');
  // Worktrees of a worktree belong with the repository's own: one place per repository.
  const main = (await findRepo(join(repo.commonDir, '..'))) ?? repo;
  const id = createHash('sha256').update(repo.commonDir).digest('hex').slice(0, 8);
  const dir = join(stateRoot, 'worktrees', `${basename(main.root)}-${id}`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const slug = await freeName(repo, dir, slugify(name ?? ''));
  const path = join(dir, slug);
  const branch = `wandr/${slug}`;
  await git(repo.root, ['worktree', 'add', '-b', branch, path, 'HEAD'], { timeoutMs: 120_000 });
  // git's top level is a real path; `cwd` may go through a symlink (macOS's /tmp, a linked ~/code).
  const inside = relative(repo.root, await realpath(cwd));
  const there = inside === '' || inside.startsWith('..') ? path : join(path, inside);
  return {
    cwd: (await isDir(there)) ? there : path,
    worktree: { branch, path, repo: repo.root },
  };
}

/**
 * Removes a chat's worktree when it has nothing uncommitted. Returns what
 * happened, so the user can be told where kept work is.
 */
export async function removeWorktree(w: SessionWorktree): Promise<'removed' | 'kept' | 'gone'> {
  if (!(await exists(w.path))) {
    // Deleted by hand: let git forget it.
    await git(w.repo, ['worktree', 'prune'], { timeoutMs: 30_000 }).catch(() => undefined);
    return 'gone';
  }
  const dirty = (await gitText(w.path, ['status', '--porcelain', '--untracked-files=normal'])).trim() !== '';
  if (dirty) return 'kept';
  await git(w.repo, ['worktree', 'remove', w.path], { timeoutMs: 60_000 });
  return 'removed';
}
