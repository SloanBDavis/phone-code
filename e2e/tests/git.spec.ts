/**
 * Git, over the websocket: a chat in a repository learns what each turn
 * changed (TurnItem.changes), and `git.status` / `git.diff` answer for the
 * working tree and for one turn. The agent is the scripted Claude fake, whose
 * "edit file" writes notes.md in the chat's folder.
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Chat } from '../lib/chat.ts';
import type { Daemon } from '../lib/daemon.ts';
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

test("each turn says what it changed, and its diff is the turn's own", async ({ daemon }) => {
  const chat = await openIn(daemon, repo(daemon, 'git-turns'));

  // Turn 1 creates notes.md.
  expect(await chat.turn('edit file')).toBe('completed');
  await expect
    .poll(() => record(chat.of('turn')[0]?.['changes'] ?? {}))
    .toEqual({ files: 1, added: 5, removed: 0, checkpoint: expect.any(String) });

  // Turn 2 edits it: its changes are only its own.
  expect(await chat.turn('edit file again')).toBe('completed');
  await expect.poll(() => record(chat.of('turn')[1]?.['changes'] ?? {})['files']).toBe(1);
  const second = record(chat.of('turn')[1]?.['changes']);
  expect(second).toMatchObject({ added: 2, removed: 1 });

  const diff = record(
    await call(chat.ws, {
      t: 'git.diff',
      sessionId: chat.id,
      scope: { kind: 'turn', checkpoint: second['checkpoint'] },
    }),
  );
  const files = list(diff['files']);
  expect(files).toHaveLength(1);
  expect(files[0]).toMatchObject({ path: 'notes.md', kind: 'modified', added: 2, removed: 1 });
  expect(String(files[0]?.['patch'])).toContain('-hello world\n+hello wandr\n+edited by the fake agent\n');

  // The working tree against HEAD has both turns, the file still untracked.
  const status = record(await call(chat.ws, { t: 'git.status', sessionId: chat.id }));
  expect(status).toMatchObject({ branch: 'main', added: 6, removed: 0 });
  expect(status['files']).toEqual([
    { path: 'notes.md', kind: 'untracked', staged: false, added: 6, removed: 0 },
  ]);
  const worktree = record(
    await call(chat.ws, { t: 'git.diff', sessionId: chat.id, scope: { kind: 'worktree' } }),
  );
  expect(worktree).toMatchObject({ added: 6, removed: 0 });
});

test('a turn that changes nothing, and a chat outside a repository, say nothing', async ({ daemon }) => {
  const inRepo = await openIn(daemon, repo(daemon, 'git-quiet'));
  expect(await inRepo.turn('hello')).toBe('completed');

  const outside = await openIn(daemon, daemon.folder('not-a-repo'));
  expect(await outside.turn('edit file')).toBe('completed');
  expect(await call(outside.ws, { t: 'git.status', sessionId: outside.id })).toBeNull();

  // Long enough for a late `changes` to have come, if one were coming.
  await new Promise((r) => setTimeout(r, 1500));
  expect(inRepo.of('turn')[0]?.['changes']).toBeUndefined();
  expect(outside.of('turn')[0]?.['changes']).toBeUndefined();
});

test('deleting a chat removes its snapshots from the repository', async ({ daemon }) => {
  const folder = repo(daemon, 'git-delete');
  const chat = await openIn(daemon, folder);
  expect(await chat.turn('edit file')).toBe('completed');
  await expect.poll(() => chat.of('turn')[0]?.['changes']).toBeDefined();
  const refs = (): string =>
    execFileSync('git', ['for-each-ref', '--format=%(refname)', 'refs/wandr'], {
      cwd: join(daemon.userHome, folder),
      encoding: 'utf8',
    });
  expect(refs()).toContain(`refs/wandr/checkpoints/${chat.id}/`);
  await call(chat.ws, { t: 'session.delete', sessionId: chat.id });
  expect(refs()).toBe('');
});

test('the Changes view: a turn’s changes from its chip, everything not committed from the menu', async ({
  newPhone,
}) => {
  const phone = await newPhone();
  await phone.page.goto('/?demo=1#/s/demo-vite');
  const chip = phone.testId('turn-changes');
  await expect(chip).toContainText('Changed 3 files');
  await expect(chip).toContainText('+4');
  await chip.click();
  const view = phone.testId('changes-view');
  await expect(view).toHaveAttribute('data-view', 'turn');
  await expect(phone.testId('git-branch')).toContainText('vite-6');
  const files = phone.testId('git-file');
  await expect(files).toHaveCount(3);
  // A file opens to its diff.
  await files.nth(1).locator('button').click();
  await expect(files.nth(1).getByTestId('diff-view')).toContainText('preprocessorOptions');
  await phone.testId('changes-close').click();
  await expect(phone.testId('changes-sheet')).toHaveCount(0);

  // From the chat's menu, in another repository: everything not committed, a new file too.
  await phone.page.goto('/?demo=1#/s/demo-auth');
  await phone.testId('chat-title').click();
  await phone.testId('menu-changes').click();
  await expect(view).toHaveAttribute('data-view', 'worktree');
  await expect(phone.testId('changes-turn')).toHaveCount(0);
  await expect(files).toHaveCount(3);
  await expect(files.last()).toHaveAttribute('data-path', 'docs/clock-skew.md');
  await expect(phone.testId('changes-summary')).toContainText('3 files');
});

test('the Changes view outside a repository says so', async ({ newPhone }) => {
  const phone = await newPhone();
  // The demo's notes chat is in a folder that is not a repository.
  await phone.page.goto('/?demo=1#/s/demo-notes');
  await phone.testId('chat-title').click();
  await phone.testId('menu-changes').click();
  await expect(phone.testId('changes-view').getByRole('alert')).toHaveText('not in a git repository');
});
