/**
 * Watching the pull requests of chats (SessionInfo.pr): while one is open,
 * the daemon reads it every couple of minutes with the user's `gh`, and what
 * needs attention (checks failed, changes requested, new comments, a
 * conflict, merged or closed) becomes a notice in the chat and a
 * notification, or, when the chat says so (prWatch: 'agent'), a message the
 * agent gets to deal with it.
 */
import type { GitPr } from '@wandr/protocol';
import { log } from '../log.ts';
import { watchPr } from './actions.ts';
import { findRepo } from './repo.ts';

const POLL_MS = 2 * 60_000;
/** A pull request that cannot be read is tried less often, up to this. */
const MAX_BACKOFF_MS = 30 * 60_000;

export interface PrSnapshot {
  pr: GitPr;
  /** Comments and reviews so far, but for the user's own (the agent's `gh pr comment` among them). */
  activity: number;
}

export interface PrEvent {
  /** For the user: the notice and the notification. */
  text: string;
  /** For the agent, when the chat hands these to it; absent when there is nothing for it to do. */
  agent?: string;
}

const list = (names: readonly string[] | undefined): string =>
  names !== undefined && names.length > 0
    ? `: ${names.slice(0, 5).join(', ')}${names.length > 5 ? ', …' : ''}`
    : '';

/** What changed between two reads of a pull request that is worth telling. */
export function prEvents(prev: PrSnapshot, next: PrSnapshot): PrEvent[] {
  const n = next.pr.number;
  const a = prev.pr;
  const b = next.pr;
  if (a.state === 'open' && b.state !== 'open') {
    return [
      { text: b.state === 'merged' ? `Pull request #${n} was merged.` : `Pull request #${n} was closed.` },
    ];
  }
  const events: PrEvent[] = [];
  if (b.checks === 'failing' && a.checks !== 'failing') {
    events.push({
      text: `Checks failed on pull request #${n}${list(b.failing)}.`,
      agent:
        `Checks failed on pull request #${n}${list(b.failing)}. Look at what failed (\`gh pr checks ${n}\`, ` +
        `\`gh run view --log-failed\`), fix it, commit and push.`,
    });
  } else if (b.checks === 'passing' && a.checks === 'pending') {
    events.push({ text: `Checks passed on pull request #${n}.` });
  }
  if (b.review === 'changes' && a.review !== 'changes') {
    events.push({
      text: `Changes were requested on pull request #${n}.`,
      agent: `Changes were requested on pull request #${n}. Read the review (\`gh pr view ${n} --comments\`), address it, commit and push.`,
    });
  } else if (b.review === 'approved' && a.review !== 'approved') {
    events.push({ text: `Pull request #${n} was approved.` });
  } else if (next.activity > prev.activity) {
    events.push({
      text: `New comments on pull request #${n}.`,
      agent: `There are new comments on pull request #${n}. Read them (\`gh pr view ${n} --comments\`) and address what asks for a change; commit and push.`,
    });
  }
  if (b.conflicts === true && a.conflicts !== true) {
    const base = b.base ?? 'its base branch';
    events.push({
      text: `Pull request #${n} has conflicts with ${base}.`,
      agent: `Pull request #${n} has conflicts with ${base}. Bring ${base} in, resolve the conflicts, commit and push.`,
    });
  }
  return events;
}

/** What the watcher needs of a chat. */
export interface WatchedChat {
  readonly info: { id: string; cwd: string; pr?: GitPr; prWatch?: string; archived?: boolean };
  setPr(pr: GitPr): void;
  prEvent(event: PrEvent): void;
}

const sorted = (pr: GitPr): string =>
  JSON.stringify(Object.entries(pr).toSorted(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)));

/** The same pull request, as the app shows it: setting it again would only send the list again. */
function samePr(a: GitPr, b: GitPr): boolean {
  return sorted(a) === sorted(b);
}

async function readWithGh(cwd: string, n: number): Promise<PrSnapshot | undefined> {
  const repo = await findRepo(cwd);
  return repo === undefined ? undefined : watchPr(repo, n);
}

/** One chat's one pull request: a chat that opens another starts over with it. */
const keyOf = (chatId: string, pr: GitPr): string => `${chatId}#${pr.number}`;

export class PrWatcher {
  private timer: ReturnType<typeof setInterval> | undefined;
  /** Activity last read, by chat and pull request. */
  private readonly seen = new Map<string, number>();
  private readonly backoff = new Map<string, { until: number; ms: number }>();
  private sweeping = false;

  constructor(
    private readonly chats: () => WatchedChat[],
    private readonly intervalMs = Number(process.env['WANDR_PR_POLL_MS']) || POLL_MS,
    /** How a pull request is read: GitHub's gh, in the chat's repository. */
    private readonly read: (cwd: string, n: number) => Promise<PrSnapshot | undefined> = readWithGh,
  ) {}

  start(): void {
    this.timer ??= setInterval(() => void this.sweep(), this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Reads every watched pull request once. */
  async sweep(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      const now = Date.now();
      const watched = new Map<string, WatchedChat>();
      for (const c of this.chats()) {
        const pr = c.info.pr;
        if (pr?.state === 'open' && c.info.prWatch !== 'off' && c.info.archived !== true)
          watched.set(keyOf(c.info.id, pr), c);
      }
      // Chats deleted, pull requests closed or replaced: forgotten.
      for (const map of [this.seen, this.backoff])
        for (const key of map.keys()) if (!watched.has(key)) map.delete(key);
      const due = [...watched].filter(([key]) => (this.backoff.get(key)?.until ?? 0) <= now);
      await Promise.all(due.map(([key, c]) => this.check(key, c)));
    } finally {
      this.sweeping = false;
    }
  }

  private async check(key: string, chat: WatchedChat): Promise<void> {
    const before = chat.info.pr;
    if (before === undefined) return;
    try {
      const next = await this.read(chat.info.cwd, before.number);
      if (next === undefined) return;
      // While it was read, the chat got another pull request (one just opened): this read is stale.
      if (chat.info.pr?.number !== before.number) return;
      // The first read since the daemon started: comments so far are not news.
      const prev: PrSnapshot = { pr: before, activity: this.seen.get(key) ?? next.activity };
      this.seen.set(key, next.activity);
      this.backoff.delete(key);
      if (!samePr(chat.info.pr, next.pr)) chat.setPr(next.pr);
      for (const e of prEvents(prev, next)) chat.prEvent(e);
    } catch (err) {
      const ms = Math.min(MAX_BACKOFF_MS, (this.backoff.get(key)?.ms ?? this.intervalMs) * 2);
      this.backoff.set(key, { until: Date.now() + ms, ms });
      log.debug(`could not read pull request #${before.number} of ${chat.info.id}`, err);
    }
  }
}
