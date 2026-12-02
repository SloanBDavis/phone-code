/**
 * Git, over the websocket: a chat in a repository learns what each turn
 * changed (TurnItem.changes), and `git.status` / `git.diff` answer for the
 * working tree and for one turn. The agent is the scripted Claude fake, whose
 * "edit file" writes notes.md in the chat's folder.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Chat } from '../lib/chat.ts';
import type { Daemon } from '../lib/daemon.ts';
import { expect, test } from '../lib/fixtures.ts';
import { record } from '../lib/json.ts';
import { call, callFails, list } from '../lib/protocol.ts';
import { currentId, newChat, openChat, openSidebar, pickFolder, row, send } from '../lib/ui.ts';
import { WsClient } from '../lib/ws.ts';

// Debug logs: a test sees in them when a snapshot was given up.
test.use({ daemonOptions: { env: { WANDR_LOG: 'debug' } } });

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

/** The ids of the sessions in the last list this connection got. */
const latestIds = (chat: Chat): string[] => {
  const lists = chat.ws.frames.filter((f) => f.t === 'sessions');
  return list(lists.at(-1)?.['sessions'])
    .map((s) => String(s['id']))
    .toSorted();
};

/** Every session id any list on this connection ever had. */
const seenIds = (chat: Chat): string[] =>
  [
    ...new Set(
      chat.ws.frames
        .filter((f) => f.t === 'sessions')
        .flatMap((f) => list(f['sessions']).map((s) => String(s['id']))),
    ),
  ].toSorted();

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

  // A chat's snapshots are taken one after another: once a later turn's changes (or
  // its end) are in, a late `changes` for the first turn would have come before them.
  expect(await inRepo.turn('edit file')).toBe('completed');
  await expect.poll(() => inRepo.of('turn')[1]?.['changes']).toBeDefined();
  expect(await outside.turn('edit file again')).toBe('completed');
  expect(inRepo.of('turn')[0]?.['changes']).toBeUndefined();
  expect(outside.of('turn').map((t) => t['changes'])).toEqual([undefined, undefined]);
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
  // In the turn's footer: how many files, how many lines (a zero count is left out).
  await expect(phone.testId('chat-item-turn').last()).toContainText('3 files');
  await expect(chip).toHaveAccessibleName('Changed 3 files: show them');
  await expect(chip).toContainText('+4');
  await chip.click();
  const view = phone.testId('changes-view');
  await expect(view).toHaveAttribute('data-view', 'turn');
  await expect(phone.testId('git-branch')).toContainText('vite-6');
  const files = phone.testId('git-file');
  await expect(files).toHaveCount(3);
  // A screen reader hears the kind of change in words, not the badge's letter.
  await expect(files.nth(1).locator('button').first()).toHaveAccessibleName(/^Modified: vite\.config\.ts/);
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

test('outside a repository: no Changes in the menu; a folder that stopped being one says so', async ({
  daemon,
  phone,
}) => {
  // The daemon says whether a chat's folder is in a repository, without running git.
  const plain = await openIn(daemon, daemon.folder('git-plain'));
  await expect.poll(() => plain.info()['repo']).toBe(false);
  await openChat(phone, plain.id);
  await phone.testId('chat-title').click();
  await expect(phone.testId('menu-rename')).toBeVisible();
  await expect(phone.testId('menu-changes')).toHaveCount(0);
  await phone.page.keyboard.press('Escape');

  const folder = repo(daemon, 'git-gone');
  const chat = await openIn(daemon, folder);
  await expect.poll(() => chat.info()['repo']).toBe(true);
  // The repository goes: the chat learns it when a turn ends; a sheet opened before says it plainly.
  rmSync(join(daemon.userHome, folder, '.git'), { recursive: true, force: true });
  await openChat(phone, chat.id);
  await phone.testId('chat-title').click();
  await phone.testId('menu-changes').click();
  await expect(phone.testId('changes-no-repo')).toHaveText("This folder isn't a git repository.");
  await expect(phone.testId('changes-view').getByRole('alert')).toHaveCount(0);
  await phone.testId('changes-close').click();
  expect(await chat.turn('hello')).toBe('completed');
  await expect.poll(() => chat.info()['repo']).toBe(false);
});

test('commit and push over the websocket; the agent drafts in a side chat no one sees', async ({
  daemon,
}) => {
  const folder = repo(daemon, 'git-commit');
  const dir = join(daemon.userHome, folder);
  const remote = join(daemon.userHome, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: dir });
  const chat = await openIn(daemon, folder);
  expect(await chat.turn('edit file')).toBe('completed');

  // The draft comes from a side chat that is never listed (the fake answers with one of its scripts).
  const sessionsBefore = latestIds(chat);
  const draft = record(await call(chat.ws, { t: 'git.draft', sessionId: chat.id, kind: 'commit' }));
  expect(String(draft['text']).length).toBeGreaterThan(0);
  expect(latestIds(chat)).toEqual(sessionsBefore);
  expect(seenIds(chat)).toEqual(sessionsBefore);
  // Its agent worked in plan mode, without wandr's tools (the chat it drafts for has them).
  const started = daemon.agentArgs(folder);
  expect(started).toHaveLength(2);
  const hidden = started.filter((a) => a.join(' ').includes('--permission-mode plan'));
  expect(hidden).toHaveLength(1);
  expect(hidden[0]).not.toContain('--mcp-config');
  expect(started.find((a) => a !== hidden[0])).toContain('--mcp-config');
  // And nothing of it is left in the state folder: every transcript is a listed chat's.
  const transcripts = readdirSync(join(daemon.home, 'transcripts')).map((f) => f.replace(/\.jsonl$/, ''));
  expect(transcripts.filter((id) => !sessionsBefore.includes(id))).toEqual([]);

  const status = record(await call(chat.ws, { t: 'git.commit', sessionId: chat.id, message: 'Add notes' }));
  expect(status['files']).toEqual([]);
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  expect(git('log', '-1', '--format=%s')).toBe('Add notes');
  expect(git('show', '--name-only', '--format=', 'HEAD')).toBe('notes.md');

  const pushed = record(await call(chat.ws, { t: 'git.push', sessionId: chat.id }));
  expect(pushed).toMatchObject({ branch: 'main', upstream: 'origin/main', ahead: 0 });
  expect(execFileSync('git', ['rev-parse', 'main'], { cwd: remote, encoding: 'utf8' }).trim()).toBe(
    git('rev-parse', 'HEAD'),
  );

  // Nothing left to commit: said plainly.
  const err = await call(chat.ws, { t: 'git.commit', sessionId: chat.id, message: 'again' }).catch(
    (e: unknown) => e,
  );
  expect(String(err)).toContain('Nothing to commit');
});

test('a draft whose agent cannot start fails at once, not minutes later', async ({ daemon }) => {
  const folder = repo(daemon, 'git-draft-fails');
  const chat = await openIn(daemon, folder);
  expect(await chat.turn('edit file')).toBe('completed');
  // The chat's agent runs already; the hidden chat's cannot start in this folder now.
  writeFileSync(join(daemon.userHome, folder, 'fail-start'), '');
  const t0 = Date.now();
  const error = await callFails(chat.ws, { t: 'git.draft', sessionId: chat.id, kind: 'commit' });
  expect(error).not.toContain('took too long');
  expect(Date.now() - t0).toBeLessThan(30_000);
});

test('a commit whose hook takes 25 s, from the Changes sheet: the app waits for it, and it commits once', async ({
  daemon,
  phone,
}) => {
  test.setTimeout(90_000);
  const folder = repo(daemon, 'git-slow-hook');
  const dir = join(daemon.userHome, folder);
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  writeFileSync(join(dir, '.git/hooks/pre-commit'), '#!/bin/sh\nsleep 25\n');
  chmodSync(join(dir, '.git/hooks/pre-commit'), 0o755);
  writeFileSync(join(dir, 'new.txt'), 'hello\n');
  const chat = await Chat.open(daemon, 'claude', folder);
  await openChat(phone, chat.id);
  await phone.testId('chat-title').click();
  await phone.testId('menu-changes').click();
  await phone.testId('commit-message').fill('Add new.txt');
  await phone.testId('commit-submit').click();
  // Longer than the app used to wait for any answer (20 s).
  await expect(phone.testId('changes-empty')).toBeVisible({ timeout: 60_000 });
  await expect(phone.testId('commit-error')).toHaveCount(0);
  expect(git('log', '--format=%s')).toBe('Add new.txt\nfirst');
});

test('the Changes view: write the message, commit, push, open a pull request', async ({ newPhone }) => {
  const phone = await newPhone();
  await phone.page.goto('/?demo=1#/s/demo-vite');
  await phone.testId('turn-changes').click();
  await phone.testId('changes-worktree').click();
  // While files are not committed, Commit is the one step: no Push, no pull request.
  await expect(phone.testId('commit-submit')).toHaveText('Commit 3 files');
  await expect(phone.testId('git-push')).toHaveCount(0);
  await expect(phone.testId('pr-open-form')).toHaveCount(0);
  await expect(phone.testId('commit-draft')).toHaveAccessibleName('Write it for me');
  await phone.testId('commit-draft').click();
  await expect(phone.testId('commit-message')).toHaveValue(/^Move the site to Vite 6/);
  await phone.testId('commit-submit').click();
  await expect(phone.testId('changes-empty')).toBeVisible();
  // Then the next step: push (the branch has no upstream yet), then open a pull request.
  await expect(phone.testId('git-push')).toHaveText(/Push vite-6/);
  await expect(phone.testId('pr-open-form')).toHaveCount(0);
  await phone.testId('git-push').click();
  await expect(phone.testId('git-push')).toHaveCount(0);
  await phone.testId('pr-open-form').click();
  // Its own sheet: title, description, Draft, Open.
  const form = phone.testId('pr-sheet');
  await expect(form).toBeVisible();
  await form.getByTestId('pr-draft').click();
  await expect(form.getByTestId('pr-title')).toHaveValue('Move the site to Vite 6');
  await expect(form.getByTestId('pr-as-draft')).not.toBeChecked();
  await form.getByTestId('pr-submit').click();
  await expect(form).toHaveCount(0);
  await expect(phone.testId('git-pr')).toContainText('#52');
  await expect(phone.testId('git-pr')).toContainText('Checks running');
  await expect(phone.testId('pr-open-form')).toHaveCount(0);

  // A branch whose pull request exists shows it, checks and all.
  await phone.testId('changes-close').click();
  await phone.page.goto('/?demo=1#/s/demo-auth');
  await phone.testId('chat-title').click();
  await phone.testId('menu-changes').click();
  await expect(phone.testId('git-pr')).toHaveAttribute('data-checks', 'failing');
  await expect(phone.testId('git-pr')).toContainText('Checks failed');
  // What happens when it needs attention: told to the user, by default; or to the agent.
  const watch = phone.testId('pr-watch');
  await expect(watch).toHaveAttribute('data-mode', 'notify');
  await expect(watch).toContainText('Tell me');
  await watch.click();
  await phone.testId('pr-watch-agent').click();
  await expect(watch).toHaveAttribute('data-mode', 'agent');
  await expect(watch).toContainText('Tell the agent');
  // The demo then shows what that looks like: one notice, and wandr's message as a quiet line.
  await phone.testId('changes-close').click();
  await expect(phone.testId('chat-item-notice').last()).toHaveText(
    'Checks failed on pull request #418 · sent to the agent',
  );
  const note = phone.testId('chat-item-wandr');
  await expect(note).toContainText('Sent to the agent: Checks failed on pull request #418');
  await note.locator('button').click();
  await expect(note.locator('code').first()).toHaveText('gh pr checks 418');
});

test('a chat in a worktree of its own: its own branch and checkout; deleting it keeps uncommitted work', async ({
  daemon,
}) => {
  const folder = repo(daemon, 'git-worktree');
  const original = join(daemon.userHome, folder);
  const chat = await Chat.open(daemon, 'claude', folder, {
    permissionMode: 'bypassPermissions',
    worktree: { name: 'Edit the notes' },
  });
  const w = record(chat.info()['worktree']);
  expect(w).toMatchObject({ branch: 'wandr/edit-the-notes', repo: original });
  expect(chat.info()['cwd']).toBe(w['path']);

  expect(await chat.turn('edit file')).toBe('completed');
  // The agent's edit is in the worktree, not in the checkout it came from.
  expect(existsSync(join(String(w['path']), 'notes.md'))).toBe(true);
  expect(existsSync(join(original, 'notes.md'))).toBe(false);
  const status = record(await call(chat.ws, { t: 'git.status', sessionId: chat.id }));
  expect(status).toMatchObject({ branch: 'wandr/edit-the-notes', root: w['path'] });

  // notes.md is not committed: the worktree stays, and the answer says where.
  const res = record(await call(chat.ws, { t: 'session.delete', sessionId: chat.id }));
  expect(res['worktreeKept']).toBe(w['path']);
  expect(existsSync(String(w['path']))).toBe(true);

  // A clean one goes with its chat; its branch stays.
  const clean = await Chat.open(daemon, 'claude', folder, { worktree: { name: 'Nothing' } });
  const cw = record(clean.info()['worktree']);
  expect(await call(clean.ws, { t: 'session.delete', sessionId: clean.id })).toBeUndefined();
  expect(existsSync(String(cw['path']))).toBe(false);
  expect(
    execFileSync('git', ['branch', '--list', 'wandr/nothing'], { cwd: original, encoding: 'utf8' }),
  ).toContain('wandr/nothing');
});

test('a worktree needs a repository', async ({ daemon }) => {
  const err = await Chat.open(daemon, 'claude', daemon.folder('plain'), { worktree: {} }).catch(
    (e: unknown) => e,
  );
  expect(String(err)).toContain('A worktree needs a folder in a git repository.');
});

test('the folder sheet: Own worktree in a repository gives the chat its own branch, named from the message', async ({
  daemon,
  phone,
}) => {
  // Not offered outside a repository.
  const bar = phone.testId('composer-pickers');
  const empty = phone.testId('new-chat-empty');
  await newChat(phone, 'claude', { folder: daemon.folder('git-ui-plain') });
  await expect(phone.testId('composer-folder')).toContainText('git-ui-plain');
  await expect(bar).toHaveAttribute('data-repo', 'no');
  await phone.testId('composer-folder').click();
  const picker = phone.testId('folder-picker');
  await expect(picker.getByTestId('folder-up')).toBeVisible();
  await expect(picker.getByTestId('folder-worktree')).toHaveCount(0);
  await phone.testId('folder-close').click();
  await expect(picker).toBeHidden();

  const inRepo = repo(daemon, 'git-ui');
  await pickFolder(phone, inRepo, { worktree: true });
  await expect(bar).toHaveAttribute('data-repo', 'yes');
  await expect(empty).toContainText(', in a new worktree');
  // Another folder: the choice does not carry over, there or back here.
  await pickFolder(phone, daemon.folder('git-ui-plain'));
  await expect(bar).toHaveAttribute('data-repo', 'no');
  await expect(empty).not.toContainText('worktree');
  await pickFolder(phone, inRepo);
  await expect(bar).toHaveAttribute('data-repo', 'yes');
  await expect(empty).not.toContainText('worktree');
  // Opened again on the same folder, the sheet shows the choice made.
  await phone.testId('composer-folder').click();
  const sw = picker.getByTestId('folder-worktree');
  await expect(sw).not.toBeChecked();
  await sw.check();
  await picker.getByTestId('folder-choose').click();
  await expect(empty).toContainText(', in a new worktree');
  await phone.testId('composer-folder').click();
  await expect(sw).toBeChecked();
  await picker.getByTestId('folder-choose').click();
  await expect(picker).toBeHidden();
  await send(phone, 'Fix the login page');
  // The title shows the branch without wandr's own prefix.
  await expect(phone.testId('chat-branch')).toHaveText('fix-the-login-page');
  const id = await currentId(phone);
  const ws = await WsClient.connect(daemon, await daemon.pairToken());
  const info = record((await call(ws, { t: 'session.rename', sessionId: id, title: 'Login' })) ?? {});
  expect(record(info['worktree'])['branch']).toBe('wandr/fix-the-login-page');
  ws.close();

  // Deleting it says what happens to the worktree, ignored files and all.
  await openSidebar(phone);
  await row(phone, id).click({ button: 'right' });
  await phone.testId('row-menu').getByTestId('menu-delete').click();
  await expect(phone.testId('delete-dialog')).toContainText(
    'Its worktree is removed unless it has changes not committed, and files git ignores in it go with it.',
  );
});

test('a message the agent takes in the middle of a turn: its own turn says what it changed', async ({
  daemon,
}) => {
  const chat = await openIn(daemon, repo(daemon, 'git-follow'));
  await chat.send('long');
  await expect.poll(() => chat.of('text').length).toBeGreaterThan(0);
  // Claude takes it at once; it becomes the turn after this one.
  await chat.send('edit file');
  expect(await chat.turns(2)).toEqual(['completed', 'completed']);
  await expect
    .poll(() => record(chat.of('turn')[1]?.['changes'] ?? {}))
    .toEqual({ files: 1, added: 5, removed: 0, checkpoint: expect.any(String) });
  expect(chat.of('turn')[0]?.['changes']).toBeUndefined();
});

test('Stop while the snapshot before a turn is taken: the message stays queued, and nothing runs', async ({
  daemon,
}) => {
  const folder = repo(daemon, 'git-slow');
  const dir = join(daemon.userHome, folder);
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  // A clean filter that takes its time stands in for a repository slow to snapshot.
  writeFileSync(join(dir, '.gitattributes'), '*.slow filter=slow\n');
  git('config', 'filter.slow.clean', 'sleep 4; cat');
  writeFileSync(join(dir, 'x.slow'), 'one\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'slow');
  // Changed since: every snapshot runs the filter on it.
  writeFileSync(join(dir, 'x.slow'), 'two\n');
  const chat = await openIn(daemon, folder);

  const id = await chat.send('edit file');
  chat.tell('chat.interrupt');
  await chat.queued([id]);
  // The snapshot is given up (it takes longer than its 2 s): the message would go out right after.
  await expect
    .poll(() => daemon.output.includes(`no checkpoint at the start of a turn in ${chat.id}`))
    .toBe(true);
  // What the daemon sent before it answers this is here once it has.
  await call(chat.ws, { t: 'git.status', sessionId: chat.id });
  await chat.queued([id]);
  expect(chat.of('user')).toEqual([]);
  expect(existsSync(join(dir, 'notes.md'))).toBe(false);
});
