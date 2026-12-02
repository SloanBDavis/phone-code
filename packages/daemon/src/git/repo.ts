/**
 * A folder -> the git repository it is in, if any.
 */
import { isAbsolute, resolve } from 'node:path';
import { GitError, gitText } from './run.ts';

export interface Repo {
  /** The working tree's top level (a linked worktree's own folder for a worktree). */
  root: string;
  /** This working tree's git dir (`.git`, or `.git/worktrees/<name>` for a linked worktree). */
  gitDir: string;
  /** Shared by every worktree of the repository: objects and refs live here. */
  commonDir: string;
  /** False in a repository with no commit yet. */
  hasHead: boolean;
}

const abs = (base: string, p: string): string => (isAbsolute(p) ? p : resolve(base, p));

/** The repository `cwd` is in; undefined when it is not in one (or inside a .git dir). */
export async function findRepo(cwd: string): Promise<Repo | undefined> {
  let out: string;
  try {
    // With no commit yet, `--verify --quiet HEAD` prints nothing and exits 1 after the rest.
    out = await gitText(
      cwd,
      [
        'rev-parse',
        '--path-format=absolute',
        '--show-toplevel',
        '--git-dir',
        '--git-common-dir',
        '--verify',
        '--quiet',
        'HEAD',
      ],
      { okCodes: [1] },
    );
  } catch (err) {
    if (err instanceof GitError && err.code !== null) return undefined; // not a repository
    throw err;
  }
  const [root, gitDir, commonDir, head] = out.split('\n');
  if (!root || !gitDir || !commonDir) return undefined;
  return { root, gitDir: abs(cwd, gitDir), commonDir: abs(cwd, commonDir), hasHead: (head ?? '') !== '' };
}

/** The empty tree's id in this repository's hash (sha1 or sha256): what a repository with no commit diffs against. */
export async function emptyTree(repo: Repo): Promise<string> {
  return (await gitText(repo.root, ['hash-object', '-t', 'tree', '--stdin'], { stdin: '' })).trim();
}
