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

/** `git --version` as numbers; undefined when git cannot run. */
export async function gitVersion(): Promise<{ text: string; ok: boolean } | undefined> {
  try {
    const out = (await gitText(process.cwd(), ['--version'])).trim();
    const m = /(\d+)\.(\d+)/.exec(out);
    if (m === null) return { text: out, ok: false };
    const [major, minor] = [Number(m[1]), Number(m[2])];
    return { text: out.replace(/^git version /, ''), ok: major > 2 || (major === 2 && minor >= MIN_MINOR) };
  } catch {
    return undefined;
  }
}

/** git 2.31 or newer (`rev-parse --path-format`, 2021; macOS's own git is newer). */
const MIN_MINOR = 31;
