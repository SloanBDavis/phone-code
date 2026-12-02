/**
 * Pull requests through GitHub's gh, scripted (e2e/fakes/bin/gh): opening one
 * from a chat, and the watcher that reads it (git/pr-watch.ts) telling the
 * user, or the agent, what needs attention.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Chat } from '../lib/chat.ts';
import { REPO, type Daemon } from '../lib/daemon.ts';
import { expect, test } from '../lib/fixtures.ts';
import { record } from '../lib/json.ts';
import { call, list } from '../lib/protocol.ts';

/** `HOME/<name>` as a repository with one commit. */
function repo(daemon: Daemon, name: string): string {
  const folder = daemon.folder(name);
  const dir = join(daemon.userHome, folder);
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  writeFileSync(join(dir, 'README.md'), '# Project\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'first');
  return folder;
}

/** A Claude chat in `folder` that edits without asking. */
const openIn = (daemon: Daemon, folder: string): Promise<Chat> =>
  Chat.open(daemon, 'claude', folder, { permissionMode: 'bypassPermissions' });

const ghDir = mkdtempSync(join(tmpdir(), 'wandr-fake-gh-'));
test.use({
  daemonOptions: {
    env: {
      PATH: `${join(REPO, 'e2e/fakes/bin')}:${process.env['PATH'] ?? ''}`,
      FAKE_GH_DIR: ghDir,
      WANDR_PR_POLL_MS: '400',
    },
  },
});

test('opening one from the chat, then the watcher: a failing check, a comment, and the agent told', async ({
  daemon,
}) => {
  rmSync(join(ghDir, 'pr.json'), { force: true });
  const folder = repo(daemon, 'git-pr');
  const dir = join(daemon.userHome, folder);
  const remote = join(daemon.userHome, 'pr-remote.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: dir });
  const chat = await openIn(daemon, folder);

  expect(record(await call(chat.ws, { t: 'git.pr', sessionId: chat.id }))).toEqual({});
  const pr = record(
    await call(chat.ws, { t: 'git.createPr', sessionId: chat.id, title: 'Add notes', body: 'Notes.' }),
  );
  expect(pr).toMatchObject({ number: 7, state: 'open', checks: 'pending' });
  // Opening it pushed the branch, and the chat remembers its pull request.
  expect(execFileSync('git', ['rev-parse', 'main'], { cwd: remote, encoding: 'utf8' }).trim()).toBe(
    execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim(),
  );
  await expect.poll(() => record(chat.info()['pr'] ?? {})['number']).toBe(7);

  // CI fails, and someone comments.
  const edit = (patch: Record<string, unknown>): void => {
    const now = record(JSON.parse(readFileSync(join(ghDir, 'pr.json'), 'utf8')));
    writeFileSync(join(ghDir, 'pr.json'), JSON.stringify({ ...now, ...patch }));
  };
  edit({ statusCheckRollup: [{ name: 'test', status: 'COMPLETED', conclusion: 'FAILURE' }] });
  await expect
    .poll(() => chat.of('notice').map((n) => n['text']))
    .toContain('Checks failed on pull request #7: test.');
  // The list comes a moment after the notice (it is debounced).
  await expect.poll(() => record(chat.info()['pr'])['checks']).toBe('failing');

  // Handed to the agent from now on: a comment becomes a message it gets.
  record(await call(chat.ws, { t: 'git.watch', sessionId: chat.id, mode: 'agent' }));
  edit({ comments: [{ body: 'Please add a heading' }] });
  await expect
    .poll(() => chat.of('user').map((u) => String(u['text'])))
    .toContainEqual(expect.stringContaining('There are new comments on pull request #7'));
  // Marked as wandr's (the app shows it as a note, not as the user's message), and told once.
  const fromWandr = chat.of('user').find((u) => String(u['text']).includes('There are new comments'));
  expect(fromWandr?.['from']).toBe('wandr');
  expect(chat.of('notice').map((n) => n['text'])).toContain(
    'New comments on pull request #7 · sent to the agent',
  );
  await chat.turns(1);

  // After a Stop the queue is the user's: what comes from the pull request waits in it.
  await chat.send('long');
  await expect.poll(() => chat.of('text').length).toBeGreaterThan(1);
  chat.tell('chat.interrupt');
  expect(await chat.turns(2)).toEqual(['completed', 'interrupted']);
  const queuedTexts = (): string[] => list(chat.info()['queued'] ?? []).map((m) => String(m['text']));
  edit({
    comments: [{ body: 'Please add a heading' }, { body: 'And a date', author: { login: 'reviewer' } }],
  });
  await expect
    .poll(queuedTexts)
    .toEqual([expect.stringContaining('There are new comments on pull request #7')]);
  expect(list(chat.info()['queued'] ?? [])[0]?.['from']).toBe('wandr');
  expect(chat.of('notice').map((n) => n['text'])).toContain(
    'New comments on pull request #7 · queued for the agent',
  );
  expect(chat.of('turn')).toHaveLength(2);

  // The agent's own comments (it comments as the signed-in user) are no news to it; a conflict is.
  edit({
    comments: [
      { body: 'Please add a heading' },
      { body: 'And a date', author: { login: 'reviewer' } },
      { body: 'Done: heading and date added.', author: { login: 'wandr-tester' } },
    ],
    mergeable: 'CONFLICTING',
  });
  await expect
    .poll(queuedTexts)
    .toEqual([
      expect.stringContaining('There are new comments on pull request #7'),
      expect.stringContaining('Pull request #7 has conflicts with main'),
    ]);

  // Another chat's open pull request, read on every sweep: a clock for the one that merges.
  const clockFolder = repo(daemon, 'git-pr-clock');
  writeFileSync(
    join(ghDir, `${clockFolder}.json`),
    JSON.stringify({ ...record(JSON.parse(readFileSync(join(ghDir, 'pr.json'), 'utf8'))), number: 8 }),
  );
  const clock = await openIn(daemon, clockFolder);
  expect(record(record(await call(clock.ws, { t: 'git.pr', sessionId: clock.id }))['pr'])['number']).toBe(8);
  const reads = (folderName: string): number =>
    readFileSync(join(ghDir, 'views.log'), 'utf8')
      .split('\n')
      .filter((l) => l === folderName).length;

  // Merged: told once, then no more reads.
  edit({ state: 'MERGED' });
  await expect.poll(() => chat.of('notice').map((n) => n['text'])).toContain('Pull request #7 was merged.');
  const readsWhenMerged = reads(folder);
  const ticks = reads(clockFolder);
  await expect.poll(() => reads(clockFolder), { timeout: 15_000 }).toBeGreaterThanOrEqual(ticks + 3);
  expect(reads(folder)).toBe(readsWhenMerged);
  const notices = chat.of('notice').map((n) => n['text']);
  expect(notices.filter((t) => t === 'Pull request #7 was merged.')).toHaveLength(1);
  // The checks failed once and stayed failing through every read since: told once.
  expect(notices.filter((t) => t === 'Checks failed on pull request #7: test.')).toHaveLength(1);
  clock.close();
});
