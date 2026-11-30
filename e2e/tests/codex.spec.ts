import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '../lib/fixtures.ts';
import { newChat, lastText, send, shot, waitTurn } from '../lib/ui.ts';

test('streams an answer', async ({ phone }) => {
  await newChat(phone, 'codex');
  await send(phone, 'hello codex');
  await waitTurn(phone, 1);
  await expect(lastText(phone)).toHaveAttribute('data-streaming', 'false');
  await expect(lastText(phone)).not.toHaveText('');
  await shot(phone, 'codex-hello');
});

test('command approval: allow, deny, allow for the session', async ({ phone }) => {
  await newChat(phone, 'codex');
  const perm = phone.testId('chat-item-permission');
  await send(phone, 'run tests');
  await expect(perm.nth(0)).toHaveAttribute('data-status', 'pending');
  await expect(perm.nth(0)).toContainText('npm test');
  await shot(phone, 'codex-perm');
  await perm.nth(0).getByTestId('permission-allow').click();
  await waitTurn(phone, 1);
  await expect(perm.nth(0)).toHaveAttribute('data-status', 'allowed');
  const tool = phone.page.locator('[data-testid="chat-item-tool"][data-tool="Bash"]').first();
  await expect(tool).toHaveAttribute('data-status', 'done');
  await tool.locator('.tool-head').click();
  await expect(tool).toContainText('pass');

  await send(phone, 'run tests again');
  await expect(perm.nth(1)).toHaveAttribute('data-status', 'pending');
  // Codex's approval takes no reason back: a note is not offered, plain Deny is.
  await expect(perm.nth(1).getByTestId('permission-deny-feedback')).toHaveCount(0);
  await perm.nth(1).getByTestId('permission-deny').click();
  await waitTurn(phone, 2);
  await expect(perm.nth(1)).toHaveAttribute('data-status', 'denied');

  await send(phone, 'run tests always');
  await expect(perm.nth(2)).toHaveAttribute('data-status', 'pending');
  await perm.nth(2).getByTestId('permission-allow-always').click();
  await waitTurn(phone, 3);
  await send(phone, 'run tests without asking');
  await waitTurn(phone, 4);
  await expect(perm).toHaveCount(3);
});

test('file change approval with a diff, the file changes on disk', async ({ phone, daemon }) => {
  await newChat(phone, 'codex', { folder: daemon.folder('edit-codex') });
  const file = join(daemon.userHome, 'edit-codex', 'notes.md');
  await send(phone, 'edit file');
  let perm = phone.testId('chat-item-permission').last();
  await expect(perm).toHaveAttribute('data-status', 'pending');
  await perm.getByTestId('permission-allow').click();
  await waitTurn(phone, 1);
  expect(readFileSync(file, 'utf8')).toContain('hello');
  const before = readFileSync(file, 'utf8');

  await send(phone, 'edit file again');
  perm = phone.testId('chat-item-permission').last();
  await expect(perm).toHaveAttribute('data-status', 'pending');
  await expect(perm.getByTestId('diff-view')).toBeVisible();
  await perm.getByTestId('permission-allow').click();
  await waitTurn(phone, 2);
  expect(readFileSync(file, 'utf8')).not.toBe(before);
  const edit = phone.page.locator('[data-testid="chat-item-tool"][data-tool="Edit"]').last();
  await expect(edit).toHaveAttribute('data-status', 'done');
});

test('question, plan and interrupt', async ({ phone }) => {
  await newChat(phone, 'codex');
  await send(phone, 'ask me');
  const q = phone.testId('chat-item-question');
  await expect(q).toHaveAttribute('data-status', 'pending');
  await q.getByTestId('question-other').click();
  await q.getByTestId('question-other-input').fill('my own answer');
  await q.getByTestId('question-submit').click();
  await expect(q).toHaveAttribute('data-status', 'answered');
  await expect(q).toContainText('my own answer');
  await waitTurn(phone, 1);

  await send(phone, 'make a plan');
  const todo = phone.testId('chat-item-todo').last();
  await expect(todo).toBeVisible();
  await waitTurn(phone, 2);
  await expect(todo.locator('.todo-progress')).toHaveText(/(\d+) of \1/);

  await send(phone, 'something long');
  await expect(lastText(phone)).toHaveAttribute('data-streaming', 'true');
  await phone.testId('composer-stop').click();
  await waitTurn(phone, 3, 'interrupted');
});

test('crash and recovery', async ({ phone }) => {
  await newChat(phone, 'codex');
  await send(phone, 'crash please');
  await expect(phone.testId('chat-item-notice').last()).toBeVisible();
  await waitTurn(phone, 1, 'error');
  await send(phone, 'hello, are you back?');
  await waitTurn(phone, 2);
  await expect(phone.testId('chat-title')).toContainText('Ready');
});

test('model and mode switching', async ({ phone }) => {
  await newChat(phone, 'codex');
  await phone.testId('composer-model').click();
  const items = phone.testId('model-menu').getByRole('menuitem');
  // The label's first line (a description may follow).
  const second = (await items.nth(1).innerText()).split('\n')[0]?.trim() ?? '';
  await items.nth(1).click();
  await expect(phone.testId('composer-model')).toContainText(second);
  await phone.testId('composer-mode').click();
  await phone.testId('mode-menu').getByTestId('mode-bypassPermissions').click();
  await expect(phone.testId('composer-mode')).toHaveText(/Bypass/);
  // Bypass: commands run without approval.
  await send(phone, 'run tests');
  await waitTurn(phone, 1);
  await expect(phone.testId('chat-item-permission')).toHaveCount(0);
  await expect(phone.testId('composer-model')).toContainText(second);
});

test('thinking level: a change applies from the next turn', async ({ phone }) => {
  await newChat(phone, 'codex');
  const chip = phone.testId('composer-effort');
  const menu = phone.testId('effort-menu');
  // The model's default level until one is chosen.
  await expect(chip).toHaveText('Medium');
  await send(phone, 'what is your thinking level');
  await waitTurn(phone, 1);
  await expect(lastText(phone)).toContainText('Thinking level: medium');

  await chip.click();
  await expect(menu.getByTestId('effort-medium')).toHaveClass(/\bchecked\b/);
  await expect(menu.getByTestId('effort-high')).toContainText('Greater reasoning depth for complex problems');
  await menu.getByTestId('effort-high').click();
  await expect(chip).toHaveText('High');
  await send(phone, 'what is your thinking level now');
  await waitTurn(phone, 2);
  await expect(lastText(phone)).toContainText('Thinking level: high');

  // A model without reasoning levels: no chip.
  await phone.testId('composer-model').click();
  await phone.testId('model-menu').getByTestId('model-gpt-fake-mini').click();
  await expect(chip).toHaveCount(0);
});

test('an app-server that stops reading its input: an error, and the next message restarts it', async ({
  phone,
}) => {
  await newChat(phone, 'codex');
  await send(phone, 'close input');
  await waitTurn(phone, 1);
  // Long enough that the write fails (Bun reports EPIPE only for writes it cannot finish at once).
  await send(phone, `are you there ${'z'.repeat(20_000)}`);
  await expect(phone.testId('chat-item-notice').last()).toContainText('stopped reading its input');
  await waitTurn(phone, 2, 'error');
  await expect(phone.testId('chat-title')).toContainText('Error');
  await send(phone, 'hello, are you back?');
  await waitTurn(phone, 3);
  await expect(phone.testId('chat-title')).toContainText('Ready');
});

test('stop declines an approval asked after the turn ended', async ({ phone }) => {
  await newChat(phone, 'codex');
  await send(phone, 'late ask');
  await waitTurn(phone, 1);
  const perm = phone.testId('chat-item-permission').last();
  await expect(perm).toHaveAttribute('data-status', 'pending');
  await expect(perm).toContainText('git fetch');
  await phone.testId('composer-stop').click();
  await expect(perm).toHaveAttribute('data-status', 'cancelled');
  await expect(phone.testId('chat-title')).toContainText('Ready');
  await send(phone, 'background decision?');
  await waitTurn(phone, 2);
  await expect(lastText(phone)).toContainText('Background request: decline');
});

test('a sub-agent: its card, what it did and said inside, and its report', async ({ phone }) => {
  await newChat(phone, 'codex');
  await send(phone, 'use a sub-agent to list the files');
  await waitTurn(phone, 1);
  // One card, for the call that started the agent: the later wait call updates it.
  const task = phone.testId('chat-item-task');
  await expect(task).toHaveCount(1);
  await expect(task).toHaveAttribute('data-status', 'done');
  await expect(task.locator('.task-title')).toContainText('List the files');
  await expect(task.getByTestId('task-status')).toHaveText('Done · 1 step');
  await expect(task.locator('.task-result')).toContainText('Two entries: README.md and src.');
  // Its message is the report, shown once, and nothing of the agent's is in the main thread.
  await expect(phone.page.getByText('Two entries: README.md and src.')).toHaveCount(1);
  await expect(phone.page.locator('[data-testid="chat-item-tool"][data-tool="Bash"]')).toHaveCount(0);
  await expect(lastText(phone)).toContainText('2 entries');
  await shot(phone, 'codex-subagent');
  // Its steps are in its own view.
  await task.getByTestId('task-open').click();
  const sheet = phone.testId('watch-sheet');
  await expect(sheet.locator('h2')).toContainText('List the files');
  const nested = sheet.locator('[data-testid="chat-item-tool"][data-tool="Bash"]');
  await expect(nested).toHaveAttribute('data-status', 'done');
  await shot(phone, 'codex-subagent-open');
  await sheet.getByTestId('watch-close').click();
});

test('listing or waiting on sub-agents is a step, not a sub-agent', async ({ phone }) => {
  await newChat(phone, 'codex');
  await send(phone, 'list the agents');
  await waitTurn(phone, 1);
  await expect(lastText(phone)).toContainText('No sub-agents are running.');
  await expect(phone.testId('chat-item-task')).toHaveCount(0);
  await expect(phone.testId('running-strip')).toHaveCount(0);
  const steps = phone.page.locator('[data-testid="chat-item-tool"][data-tool="Sub-agents"]');
  await expect(steps).toHaveCount(2);
  await expect(steps.nth(0)).toContainText('List sub-agents');
  await expect(steps.nth(1)).toContainText('Wait for a sub-agent');
  await expect(steps.nth(1)).toHaveAttribute('data-status', 'done');
});

test('a start that fails: the message starts Codex again', async ({ phone, daemon }) => {
  const folder = daemon.folder('codex-start');
  writeFileSync(join(daemon.userHome, folder, 'fail-thread-start'), '');
  await newChat(phone, 'codex', { folder });
  await send(phone, 'hello codex');
  await expect(phone.testId('chat-item-notice').first()).toContainText('Could not start Codex');
  await waitTurn(phone, 1);
  await expect(lastText(phone)).toContainText('fake Codex');
  await expect(phone.testId('chat-title')).toContainText('Ready');
});

test('stop pressed before Codex has named the turn still stops it', async ({ phone }) => {
  await newChat(phone, 'codex');
  // The answer to `turn/start`, which carries the turn's id, takes a moment.
  await send(phone, 'slow start, then something long');
  await phone.testId('composer-stop').click();
  await waitTurn(phone, 1, 'interrupted');
  await expect(phone.testId('chat-title')).toContainText('Ready');
});

test('a stop that Codex refuses: the turn runs on and ends as completed', async ({ phone }) => {
  await newChat(phone, 'codex');
  await send(phone, 'this cannot be stopped');
  await expect(lastText(phone)).toHaveAttribute('data-streaming', 'true');
  await phone.testId('composer-stop').click();
  await expect(phone.testId('chat-item-notice').last()).toContainText('Interrupt failed');
  await waitTurn(phone, 1);
  await expect(lastText(phone)).toContainText('nine ten.');
});
