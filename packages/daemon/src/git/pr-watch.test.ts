import { describe, expect, test } from 'bun:test';
import type { GitPr } from '@wandr/protocol';
import { PrWatcher, prEvents, type PrEvent, type PrSnapshot, type WatchedChat } from './pr-watch.ts';

const PR: GitPr = {
  number: 12,
  url: 'https://github.com/o/r/pull/12',
  title: 'T',
  state: 'open',
  draft: false,
  base: 'main',
  checks: 'pending',
};

const snap = (pr: Partial<GitPr>, activity = 0): PrSnapshot => ({ pr: { ...PR, ...pr }, activity });
const texts = (prev: PrSnapshot, next: PrSnapshot): string[] => prEvents(prev, next).map((e) => e.text);

describe('prEvents', () => {
  test('nothing changed: nothing to tell', () => {
    expect(prEvents(snap({}), snap({}))).toEqual([]);
  });

  test('checks failing, with their names, and a job for the agent', () => {
    const [e] = prEvents(snap({}), snap({ checks: 'failing', failing: ['lint', 'e2e'] }));
    expect(e?.text).toBe('Checks failed on pull request #12: lint, e2e.');
    expect(e?.agent).toContain('gh pr checks 12');
    // Still failing on the next read: not news again.
    expect(texts(snap({ checks: 'failing' }), snap({ checks: 'failing' }))).toEqual([]);
  });

  test('checks passing after running: told, nothing for the agent', () => {
    expect(prEvents(snap({}), snap({ checks: 'passing' }))).toEqual([
      { text: 'Checks passed on pull request #12.' },
    ]);
  });

  test('reviews and comments', () => {
    expect(texts(snap({}), snap({ review: 'changes' }, 1))).toEqual([
      'Changes were requested on pull request #12.',
    ]);
    expect(texts(snap({}), snap({ review: 'approved' }, 1))).toEqual(['Pull request #12 was approved.']);
    expect(texts(snap({}, 2), snap({}, 3))).toEqual(['New comments on pull request #12.']);
  });

  test('a conflict', () => {
    const [e] = prEvents(snap({}), snap({ conflicts: true }));
    expect(e?.text).toBe('Pull request #12 has conflicts with main.');
    expect(e?.agent).toContain('Bring main in');
  });

  test('merged or closed is the last word', () => {
    expect(texts(snap({}), snap({ state: 'merged', checks: 'failing' }, 5))).toEqual([
      'Pull request #12 was merged.',
    ]);
    expect(texts(snap({}), snap({ state: 'closed' }))).toEqual(['Pull request #12 was closed.']);
  });
});

function chat(id: string, pr: GitPr | undefined, prWatch?: string) {
  const events: PrEvent[] = [];
  const c: WatchedChat & { events: PrEvent[] } = {
    info: { id, cwd: `/repo/${id}`, ...(pr ? { pr } : {}), ...(prWatch ? { prWatch } : {}) },
    setPr: (p) => {
      c.info.pr = p;
    },
    prEvent: (e) => events.push(e),
    events,
  };
  return c;
}

describe('PrWatcher', () => {
  test('reads open pull requests of chats that watch; the first read sets the baseline', async () => {
    const reads: string[] = [];
    let next = snap({}, 4);
    const watched = chat('a', PR);
    const off = chat('b', PR, 'off');
    const merged = chat('c', { ...PR, state: 'merged' });
    const none = chat('d', undefined);
    const w = new PrWatcher(
      () => [watched, off, merged, none],
      60_000,
      (cwd) => {
        reads.push(cwd);
        return Promise.resolve(next);
      },
    );
    await w.sweep();
    expect(reads).toEqual(['/repo/a']);
    // Four comments were there before: no news.
    expect(watched.events).toEqual([]);

    next = snap({ checks: 'failing', failing: ['ci'] }, 5);
    await w.sweep();
    expect(watched.events.map((e) => e.text)).toEqual([
      'Checks failed on pull request #12: ci.',
      'New comments on pull request #12.',
    ]);
    expect(watched.info.pr?.checks).toBe('failing');

    // Merged: told once, then no longer read.
    next = snap({ state: 'merged' }, 5);
    await w.sweep();
    await w.sweep();
    expect(watched.events.at(-1)?.text).toBe('Pull request #12 was merged.');
    expect(reads).toHaveLength(3);
  });

  test('a pull request that cannot be read is tried later, not every sweep', async () => {
    let reads = 0;
    const c = chat('a', PR);
    const w = new PrWatcher(
      () => [c],
      60_000,
      () => {
        reads += 1;
        return Promise.reject(new Error('offline'));
      },
    );
    await w.sweep();
    await w.sweep();
    expect(reads).toBe(1);
    expect(c.events).toEqual([]);
  });
});

describe('PrWatcher, one pull request after another', () => {
  test('a chat that opens another pull request starts over with it: its comments so far are not news', async () => {
    let next = snap({}, 2);
    const c = chat('a', PR);
    const w = new PrWatcher(
      () => [c],
      60_000,
      () => Promise.resolve(next),
    );
    await w.sweep();
    c.info.pr = { ...PR, number: 13 };
    next = snap({ number: 13 }, 7);
    await w.sweep();
    expect(c.events).toEqual([]);
  });

  test('a chat that is gone is forgotten: back again, its first read is a baseline', async () => {
    let next = snap({}, 2);
    const c = chat('a', PR);
    let chats = [c];
    const w = new PrWatcher(
      () => chats,
      60_000,
      () => Promise.resolve(next),
    );
    await w.sweep();
    chats = [];
    await w.sweep();
    chats = [c];
    next = snap({}, 5);
    await w.sweep();
    expect(c.events).toEqual([]);
  });

  test('the pull request is set again only when it changed', async () => {
    let sets = 0;
    let next = snap({}, 0);
    const c = chat('a', PR);
    c.setPr = (p) => {
      sets += 1;
      c.info.pr = p;
    };
    const w = new PrWatcher(
      () => [c],
      60_000,
      () => Promise.resolve(next),
    );
    await w.sweep();
    await w.sweep();
    expect(sets).toBe(0);
    next = snap({ checks: 'passing' }, 0);
    await w.sweep();
    await w.sweep();
    expect(sets).toBe(1);
  });

  test('a read that comes back after the chat got another pull request changes nothing', async () => {
    const c = chat('a', PR);
    const opened: GitPr = { ...PR, number: 13, url: 'https://github.com/o/r/pull/13' };
    const w = new PrWatcher(
      () => [c],
      60_000,
      () => {
        // While #12 is read, #13 is opened from the app.
        c.info.pr = opened;
        return Promise.resolve(snap({ checks: 'failing' }, 3));
      },
    );
    await w.sweep();
    expect(c.info.pr).toBe(opened);
    expect(c.events).toEqual([]);
  });
});
