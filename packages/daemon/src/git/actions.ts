/**
 * What the user does to a repository from the phone: commit, push, and open a
 * pull request (with GitHub's own `gh`, signed in as the user). Every one of
 * these is a tap by the user; nothing here runs on its own.
 *
 * Commits are the user's: their identity, their hooks, their signing. Writes
 * to one repository go one at a time.
 */
import type { GitPr, GitPrState } from '@wandr/protocol';
import { log } from '../log.ts';
import { UserError } from '../util/errors.ts';
import { isRecord } from '../util/guards.ts';
import { Serial } from '../util/serial.ts';
import type { Repo } from './repo.ts';
import { git, GitError, gitText } from './run.ts';

/** Hooks (a pre-commit running the tests, say) can take a while. */
const COMMIT_TIMEOUT_MS = 5 * 60_000;
const PUSH_TIMEOUT_MS = 2 * 60_000;
const GH_TIMEOUT_MS = 30_000;

/** One per repository ever written to: a handful. */
const queues = new Map<string, Serial>();

/** Writes to one repository (by its common dir), in order. */
function serial<T>(repo: Repo, op: () => Promise<T>): Promise<T> {
  let queue = queues.get(repo.commonDir);
  if (queue === undefined) {
    queue = new Serial();
    queues.set(repo.commonDir, queue);
  }
  return queue.run(op);
}

/**
 * Commits what is not committed: every change, or only `paths` (relative to
 * the top level). Untracked files are added; ignored ones never are.
 *
 * Everything goes through the user's own index. When the commit fails (a hook
 * says no) the index is put back as it was, not left with everything staged.
 */
export async function commit(repo: Repo, message: string, paths?: readonly string[]): Promise<void> {
  const msg = message.trim();
  if (msg === '') throw new UserError('A commit needs a message.');
  if (paths !== undefined && paths.length === 0) throw new UserError('No files to commit.');
  await serial(repo, async () => {
    // Every change: no pathspec at all, which a commit that ends a merge needs (git refuses
    // "a partial commit during a merge", and a pathspec makes one partial).
    const spec = paths === undefined ? [] : ['--', ...paths.map((p) => `:(literal)${p}`)];
    // An index with conflicts in it has no tree: there is nothing to put back then.
    const saved = await gitText(repo.root, ['write-tree']).then(
      (t) => t.trim(),
      () => undefined,
    );
    try {
      await git(repo.root, ['add', '--all', ...spec], { timeoutMs: 60_000 });
      // git says "nothing to commit" on stdout, and its failure would say nothing useful.
      // A merge is committed even when it brings no change.
      const staged = await git(repo.root, ['diff', '--cached', '--quiet', ...spec], { okCodes: [1] });
      if (staged.code === 0 && !(await merging(repo)))
        throw new UserError('Nothing to commit: those files have no changes.');
      // Only these paths: what else is staged stays staged, out of this commit.
      try {
        await git(repo.root, ['commit', '--file=-', ...spec], {
          stdin: `${msg}\n`,
          timeoutMs: COMMIT_TIMEOUT_MS,
        });
      } catch (err) {
        throw hookError(err);
      }
    } catch (err) {
      if (saved !== undefined)
        await git(repo.root, ['read-tree', saved]).catch((e: unknown) =>
          log.warn('could not restore the index', e),
        );
      throw err;
    }
  });
}

/**
 * A commit a hook turned down: git passes on what the hook printed (on stderr)
 * and adds nothing of its own, and a hook's verdict is its last line, not its first.
 */
function hookError(err: unknown): unknown {
  if (!(err instanceof GitError)) return err;
  const lines = err.stderr
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('hint:'));
  if (lines.length === 0 || lines.some((l) => /^(fatal|error):/.test(l))) return err;
  return new GitError(lines.at(-1) ?? err.message, err.code, err.stderr);
}

/** A merge waits to be committed. */
async function merging(repo: Repo): Promise<boolean> {
  const head = await git(repo.root, ['rev-parse', '--quiet', '--verify', 'MERGE_HEAD'], { okCodes: [1] });
  return head.code === 0;
}

/** The remote to push a branch with no upstream to: origin, else the only one. */
async function defaultRemote(repo: Repo): Promise<string> {
  const remotes = (await gitText(repo.root, ['remote'])).split('\n').filter(Boolean);
  if (remotes.includes('origin')) return 'origin';
  if (remotes.length === 1 && remotes[0] !== undefined) return remotes[0];
  throw new UserError(
    remotes.length === 0
      ? 'This repository has no remote to push to.'
      : 'Which remote? Set an upstream first.',
  );
}

/** Pushes the branch checked out; one with no upstream yet gets one. */
export function push(repo: Repo): Promise<void> {
  return serial(repo, async () => {
    const branch = (
      await gitText(repo.root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { okCodes: [1] })
    ).trim();
    if (branch === '') throw new UserError('Not on a branch: check one out to push it.');
    const upstream = await git(
      repo.root,
      ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'],
      {
        okCodes: [128],
      },
    );
    const args =
      upstream.code === 0
        ? ['push']
        : ['push', '--set-upstream', await defaultRemote(repo), `HEAD:refs/heads/${branch}`];
    try {
      await git(repo.root, args, { timeoutMs: PUSH_TIMEOUT_MS });
    } catch (err) {
      if (!(err instanceof GitError)) throw err;
      // Behind the remote: pulling is the answer.
      if (/non-fast-forward|fetch first/i.test(err.stderr)) {
        throw new UserError(
          'The remote has commits this branch does not: pull them first (or ask the agent to).',
        );
      }
      // The remote itself said no (a hook, a protected branch): what it said, not a pull.
      const declined = /\[remote rejected\][^\n]*\(([^)\n]*)\)/.exec(err.stderr);
      if (declined !== null) {
        const said = err.stderr
          .split('\n')
          .filter((l) => l.startsWith('remote:'))
          .map((l) => l.slice('remote:'.length).trim())
          .findLast((l) => l !== '');
        throw new UserError(
          `The remote turned the push down (${declined[1] ?? 'rejected'})${said === undefined ? '' : `: ${said}`}`,
        );
      }
      throw err;
    }
  });
}

// ------------------------------------------------------------------ gh

/** `gh`, GitHub's command line tool, in the repository; fails with a UserError worth showing. */
async function gh(repo: Repo, args: string[], stdin?: string): Promise<string> {
  let proc;
  try {
    proc = Bun.spawn(['gh', ...args], {
      cwd: repo.root,
      env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' },
      stdin: stdin === undefined ? 'ignore' : new Blob([stdin]),
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: GH_TIMEOUT_MS,
    });
  } catch {
    throw new GhUnavailable('GitHub CLI (gh) is not installed on this computer.');
  }
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    if (/auth login|not logged in|authentication/i.test(err)) {
      throw new GhUnavailable('GitHub CLI (gh) is not signed in: run `gh auth login` on this computer.');
    }
    const last = err.trim().split('\n').at(-1)?.trim() ?? '';
    throw new GhError(last === '' ? `gh ${args[0] ?? ''} failed` : last, err);
  }
  return out;
}

/** gh cannot be used at all (missing, signed out): said once, not per action. */
export class GhUnavailable extends UserError {}

class GhError extends UserError {
  constructor(
    message: string,
    readonly stderr: string,
  ) {
    super(message);
  }
}

const PR_FIELDS =
  'number,url,title,state,isDraft,headRefName,baseRefName,statusCheckRollup,reviewDecision,mergeable';

interface RawCheck {
  /** A check run's name, or a commit status's context. */
  name?: string;
  status?: string;
  conclusion?: string;
  state?: string;
}

const FAILED = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE']);

const failed = (c: RawCheck): boolean => FAILED.has((c.conclusion ?? c.state ?? '').toUpperCase());

/** The checks of a PR, rolled up: what someone glancing at it needs. */
export function rollUp(checks: readonly RawCheck[]): GitPr['checks'] {
  if (checks.length === 0) return 'none';
  let pending = false;
  for (const c of checks) {
    // Check runs have status + conclusion; commit statuses have state.
    const result = (c.conclusion ?? c.state ?? '').toUpperCase();
    if (failed(c)) return 'failing';
    if (
      (c.status !== undefined && c.status.toUpperCase() !== 'COMPLETED') ||
      ['PENDING', 'EXPECTED'].includes(result)
    ) {
      pending = true;
    }
  }
  return pending ? 'pending' : 'passing';
}

const STATES: readonly GitPrState[] = ['open', 'closed', 'merged'];

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

function asPr(v: unknown): GitPr | undefined {
  if (!isRecord(v)) return undefined;
  const r = v;
  if (typeof r['number'] !== 'number' || typeof r['url'] !== 'string') return undefined;
  const state = STATES.find((s) => s === String(r['state']).toLowerCase()) ?? 'open';
  const checks: RawCheck[] = [];
  for (const c of Array.isArray(r['statusCheckRollup']) ? r['statusCheckRollup'] : []) {
    if (!isRecord(c)) continue;
    const check: RawCheck = {};
    const status = str(c['status']);
    const conclusion = str(c['conclusion']);
    const commitState = str(c['state']);
    const name = str(c['name']) ?? str(c['context']);
    if (name !== undefined) check.name = name;
    if (status !== undefined) check.status = status;
    if (conclusion !== undefined) check.conclusion = conclusion;
    if (commitState !== undefined) check.state = commitState;
    checks.push(check);
  }
  const review = typeof r['reviewDecision'] === 'string' ? r['reviewDecision'] : '';
  return {
    number: r['number'],
    url: r['url'],
    title: typeof r['title'] === 'string' ? r['title'] : '',
    state,
    draft: r['isDraft'] === true,
    ...(typeof r['baseRefName'] === 'string' ? { base: r['baseRefName'] } : {}),
    checks: rollUp(checks),
    ...(checks.some(failed)
      ? { failing: checks.filter(failed).flatMap((c) => (c.name === undefined ? [] : [c.name])) }
      : {}),
    ...(review === 'APPROVED'
      ? { review: 'approved' as const }
      : review === 'CHANGES_REQUESTED'
        ? { review: 'changes' as const }
        : {}),
    ...(r['mergeable'] === 'CONFLICTING' ? { conflicts: true } : {}),
  };
}

/**
 * Comments and reviews on a pull request (gh's `comments` and `reviews`), but
 * for those by `me`: the user's own, and the agent's, which comments as them.
 */
export function activityOf(raw: Record<string, unknown>, me: string | undefined): number {
  const byOthers = (v: unknown): number =>
    Array.isArray(v)
      ? v.filter(
          (c) => me === undefined || !isRecord(c) || !isRecord(c['author']) || c['author']['login'] !== me,
        ).length
      : 0;
  return byOthers(raw['comments']) + byOthers(raw['reviews']);
}

/** Who gh is signed in as; asked once (again after a failure). */
let login: Promise<string> | undefined;

async function signedIn(repo: Repo): Promise<string | undefined> {
  login ??= gh(repo, ['api', 'user', '--jq', '.login']).then((out) => out.trim());
  try {
    const me = await login;
    return me === '' ? undefined : me;
  } catch {
    login = undefined;
    return undefined;
  }
}

/** A pull request as the watcher reads it: and how much others said on it (comments and reviews). */
export async function watchPr(repo: Repo, n: number): Promise<{ pr: GitPr; activity: number }> {
  const [out, me] = await Promise.all([
    gh(repo, ['pr', 'view', String(n), '--json', `${PR_FIELDS},comments,reviews`]),
    signedIn(repo),
  ]);
  const raw: unknown = JSON.parse(out);
  const pr = asPr(raw);
  if (pr === undefined || !isRecord(raw)) throw new UserError(`GitHub did not describe #${n}.`);
  return { pr, activity: activityOf(raw, me) };
}

/** The pull request of the branch checked out, if it has one. */
export async function currentPr(repo: Repo): Promise<GitPr | undefined> {
  try {
    return asPr(JSON.parse(await gh(repo, ['pr', 'view', '--json', PR_FIELDS])));
  } catch (err) {
    if (err instanceof GhError && /no pull requests? found/i.test(err.stderr)) return undefined;
    throw err;
  }
}

/** Opens a pull request for the branch checked out (pushed first if it has to be). */
export async function createPr(repo: Repo, title: string, body: string, draft: boolean): Promise<GitPr> {
  const t = title.trim();
  if (t === '') throw new UserError('A pull request needs a title.');
  await push(repo);
  await gh(repo, ['pr', 'create', '--title', t, '--body-file', '-', ...(draft ? ['--draft'] : [])], body);
  const pr = await currentPr(repo);
  if (pr === undefined) throw new UserError('The pull request was opened, but GitHub does not list it yet.');
  return pr;
}
