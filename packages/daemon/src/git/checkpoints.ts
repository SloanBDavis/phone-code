/**
 * What each turn of a chat changed, from snapshots of the working tree taken
 * when the turn starts and when it ends.
 *
 * A snapshot is a commit made from a temporary copy of the index (so the
 * user's own index, branch and stash never change), with every file that is
 * not ignored added to it. It is kept alive by a ref under
 * refs/wandr/checkpoints/<chat>/<turn>/{start,end}, so gc never prunes it;
 * `git for-each-ref refs/wandr` lists them, and deleting the chat removes them.
 *
 * A snapshot that takes longer than its budget is given up: that turn shows no
 * changes rather than holding up the agent.
 */
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GitDiff, TurnChanges } from '@wandr/protocol';
import { log } from '../log.ts';
import { diffRevs } from './diff.ts';
import { findRepo, type Repo } from './repo.ts';
import { git, gitText, splitZ } from './run.ts';

const PREFIX = 'refs/wandr/checkpoints';
/** How long the snapshot at the start of a turn may hold up the message. */
const START_BUDGET_MS = 4000;
const END_BUDGET_MS = 15_000;
/** A turn that starts this soon after the last one ended starts from its end snapshot. */
const REUSE_END_MS = 2000;
/** Turns whose snapshots a chat keeps. */
const KEEP_TURNS = 100;

/** Who made a snapshot: not the user (who may have no identity configured). */
const IDENTITY = {
  GIT_AUTHOR_NAME: 'wandr',
  GIT_AUTHOR_EMAIL: 'wandr@localhost',
  GIT_COMMITTER_NAME: 'wandr',
  GIT_COMMITTER_EMAIL: 'wandr@localhost',
};

const SAFE = /^[A-Za-z0-9_-]{1,64}$/;

/** A commit of the working tree as it is now (ignored files left out). */
export async function snapshot(repo: Repo, budgetMs: number): Promise<string> {
  const deadline = Date.now() + budgetMs;
  const left = (): number => Math.max(500, deadline - Date.now());
  const dir = await mkdtemp(join(tmpdir(), 'wandr-snap-'));
  try {
    const index = join(dir, 'index');
    // A copy of the real index: its stat data spares reading files that did not change.
    await copyFile(join(repo.gitDir, 'index'), index).catch(() => undefined);
    const env = { GIT_INDEX_FILE: index, ...IDENTITY };
    await git(repo.root, ['add', '--all', '--ignore-errors', '--', '.'], { env, timeoutMs: left() });
    const tree = (await gitText(repo.root, ['write-tree'], { env, timeoutMs: left() })).trim();
    const parent = repo.hasHead ? ['-p', 'HEAD'] : [];
    const commit = await gitText(
      repo.root,
      ['commit-tree', '--no-gpg-sign', tree, ...parent, '-m', 'wandr checkpoint'],
      { env, timeoutMs: left() },
    );
    return commit.trim();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const refOf = (chat: string, turn: string, end: 'start' | 'end'): string =>
  `${PREFIX}/${chat}/${turn}/${end}`;

/** The snapshots of one chat. */
export class Checkpoints {
  private repo: Repo | undefined;
  private looked = 0;
  /** The snapshot taken at the start of the turn that runs, and the turn it belongs to. */
  private started: { turn: string; commit: string } | undefined;
  /** The last turn's end: the next turn, sent right after it, starts from it. */
  private lastEnd: { commit: string; at: number } | undefined;
  /**
   * One snapshot at a time, in order: a message queued behind a turn goes out as
   * that turn ends, and its start must not be taken before the end it follows.
   */
  private chain: Promise<unknown> = Promise.resolve();

  private serial<T>(op: () => Promise<T>): Promise<T> {
    const next = this.chain.then(op, op);
    this.chain = next.catch(() => undefined);
    return next;
  }

  constructor(
    private readonly cwd: string,
    private readonly chatId: string,
  ) {}

  /** The repository, looked up again at most once a minute while there is none (a `git init` later). */
  private async repository(): Promise<Repo | undefined> {
    if (this.repo !== undefined) return this.repo;
    if (Date.now() - this.looked < 60_000) return undefined;
    this.looked = Date.now();
    this.repo = await findRepo(this.cwd).catch(() => undefined);
    return this.repo;
  }

  /** Before turn `turn` starts (a user message id). Never fails; may take up to its budget. */
  start(turn: string): Promise<void> {
    return this.serial(async () => {
      this.started = undefined;
      if (!SAFE.test(this.chatId) || !SAFE.test(turn)) return;
      const last = this.lastEnd;
      this.lastEnd = undefined;
      if (last !== undefined && Date.now() - last.at < REUSE_END_MS) {
        this.started = { turn, commit: last.commit };
        return;
      }
      try {
        let repo = await this.repository();
        if (repo === undefined) return;
        // A repository may get its first commit during the chat.
        if (!repo.hasHead) repo = this.repo = (await findRepo(this.cwd)) ?? repo;
        this.started = { turn, commit: await snapshot(repo, START_BUDGET_MS) };
      } catch (err) {
        log.debug(`no checkpoint at the start of a turn in ${this.chatId}`, err);
      }
    });
  }

  /** After the turn that `start` began: what it changed, or undefined (nothing, or no snapshot). */
  end(): Promise<TurnChanges | undefined> {
    return this.serial(() => this.finish());
  }

  private async finish(): Promise<TurnChanges | undefined> {
    const started = this.started;
    this.started = undefined;
    const repo = this.repo;
    if (started === undefined || repo === undefined) return undefined;
    try {
      const commit = await snapshot(repo, END_BUDGET_MS);
      this.lastEnd = { commit, at: Date.now() };
      const { turn } = started;
      await git(repo.root, ['update-ref', '--stdin'], {
        stdin:
          `update ${refOf(this.chatId, turn, 'start')} ${started.commit}\n` +
          `update ${refOf(this.chatId, turn, 'end')} ${commit}\n`,
      });
      const stat = await gitText(repo.root, [
        'diff',
        '--numstat',
        '-z',
        '--find-renames',
        started.commit,
        commit,
        '--',
      ]);
      let files = 0;
      let added = 0;
      let removed = 0;
      const records = splitZ(stat);
      for (let i = 0; i < records.length; i++) {
        const [a, r, path] = (records[i] ?? '').split('\t');
        if (a === undefined || r === undefined) continue;
        if (path === '') i += 2; // a rename: from and to follow
        files++;
        added += a === '-' ? 0 : Number(a);
        removed += r === '-' ? 0 : Number(r);
      }
      void this.prune(repo);
      return files === 0 ? undefined : { files, added, removed, checkpoint: turn };
    } catch (err) {
      log.debug(`no checkpoint at the end of a turn in ${this.chatId}`, err);
      return undefined;
    }
  }

  /** What turn `turn` changed, file by file. */
  async diff(turn: string, path?: string): Promise<GitDiff> {
    if (!SAFE.test(turn)) throw new Error('no such turn');
    const repo = this.repo ?? (await findRepo(this.cwd));
    if (repo === undefined) throw new Error('not in a git repository');
    return diffRevs(repo, refOf(this.chatId, turn, 'start'), refOf(this.chatId, turn, 'end'), path);
  }

  /** Only the newest KEEP_TURNS turns keep their snapshots. */
  private async prune(repo: Repo): Promise<void> {
    try {
      const out = await gitText(repo.root, [
        'for-each-ref',
        '--sort=-creatordate',
        '--format=%(refname)',
        `${PREFIX}/${this.chatId}/`,
      ]);
      const turns = new Map<string, string[]>();
      for (const ref of out.split('\n').filter(Boolean)) {
        const turn = ref.split('/').at(-2) ?? '';
        turns.set(turn, [...(turns.get(turn) ?? []), ref]);
      }
      const old = [...turns.values()].slice(KEEP_TURNS).flat();
      if (old.length > 0) await deleteRefs(repo, old);
    } catch (err) {
      log.debug(`pruning checkpoints of ${this.chatId} failed`, err);
    }
  }

  /** The chat is deleted: so are its snapshots. */
  drop(): Promise<void> {
    return this.serial(() => this.dropNow());
  }

  private async dropNow(): Promise<void> {
    if (!SAFE.test(this.chatId)) return;
    const repo = this.repo ?? (await findRepo(this.cwd).catch(() => undefined));
    if (repo === undefined) return;
    try {
      const out = await gitText(repo.root, [
        'for-each-ref',
        '--format=%(refname)',
        `${PREFIX}/${this.chatId}/`,
      ]);
      const refs = out.split('\n').filter(Boolean);
      if (refs.length > 0) await deleteRefs(repo, refs);
    } catch (err) {
      log.debug(`removing checkpoints of ${this.chatId} failed`, err);
    }
  }
}

async function deleteRefs(repo: Repo, refs: string[]): Promise<void> {
  await git(repo.root, ['update-ref', '--stdin'], { stdin: refs.map((r) => `delete ${r}\n`).join('') });
}
