/**
 * Codex for real: the signed-in `codex` on this computer, real model turns. Skipped
 * unless WANDR_REAL_CODEX=1 (it needs `codex` installed and signed in, and spends quota;
 * the prompts are tiny, and `--retries 0` keeps a failure from spending it twice):
 *
 *   WANDR_REAL_CODEX=1 bunx playwright test tests/codex-real.spec.ts --retries 0
 *
 * codex runs with the real HOME and CODEX_HOME (where its sign-in is), through a small
 * wrapper; the daemon and everything else keep the test's own HOME.
 */
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { expect, test, type Phone } from '../lib/fixtures.ts';
import { lastText, newChat, send, shot, waitTurn } from '../lib/ui.ts';

const REAL = process.env['WANDR_REAL_CODEX'] === '1';
const CODEX = (process.env['PATH'] ?? '')
  .split(delimiter)
  .map((dir) => join(dir, 'codex'))
  .find(existsSync);
const WRAPPER = join(tmpdir(), 'wandr-real-codex.sh');
if (REAL && CODEX) {
  const home = homedir();
  writeFileSync(
    WRAPPER,
    `#!/bin/sh\nHOME=${JSON.stringify(home)} CODEX_HOME=${JSON.stringify(join(home, '.codex'))} exec ${JSON.stringify(CODEX)} "$@"\n`,
  );
  chmodSync(WRAPPER, 0o755);
}

test.skip(!REAL || !CODEX, 'set WANDR_REAL_CODEX=1 with codex installed and signed in');
test.use({ daemonOptions: { env: { WANDR_CODEX_BIN: WRAPPER } } });
test.setTimeout(300_000);

const pending = (phone: Phone) =>
  phone.page.locator('[data-testid="chat-item-permission"][data-status="pending"]');

/** Allows whatever Codex asks until turn `n` has ended; returns the titles of what it asked. */
async function approveUntilTurn(phone: Phone, n: number): Promise<string[]> {
  const asked: string[] = [];
  const turns = phone.testId('chat-item-turn');
  const deadline = Date.now() + 240_000;
  while (Date.now() < deadline) {
    // oxlint-disable-next-line no-await-in-loop -- one step at a time, as a person would
    if ((await turns.count()) >= n) return asked;
    // oxlint-disable-next-line no-await-in-loop
    if ((await pending(phone).count()) > 0) {
      // oxlint-disable-next-line no-await-in-loop
      asked.push(await pending(phone).first().innerText());
      // oxlint-disable-next-line no-await-in-loop
      await pending(phone).first().getByTestId('permission-allow').click();
    }
    // oxlint-disable-next-line no-await-in-loop
    else await phone.page.waitForTimeout(300);
  }
  throw new Error(`turn ${n} did not end`);
}

test('a plain answer, and the same conversation after the daemon restarts', async ({ phone, daemon }) => {
  await newChat(phone, 'codex');
  await send(phone, 'Reply with exactly this one word and nothing else: pelican');
  await waitTurn(phone, 1);
  await expect(lastText(phone)).toHaveAttribute('data-streaming', 'false');
  await expect(lastText(phone)).toContainText('pelican');
  await expect(phone.testId('chat-title')).toContainText('Ready');
  await shot(phone, 'codex-real-answer');

  // While the daemon is down the browser logs failed reconnects.
  phone.allowConsole(/WebSocket connection to .* failed/);
  await daemon.restart();
  await expect(phone.testId('conn-state')).toHaveAttribute('data-status', 'open', { timeout: 20_000 });
  await send(phone, 'Which one word did I ask you to reply with? Answer with that word only.');
  await waitTurn(phone, 2);
  await expect(lastText(phone)).toContainText('pelican');
  await expect(phone.testId('chat-item-user')).toHaveCount(2);
});

test('a command that needs approval: the card, then its output', async ({ phone, daemon }) => {
  await newChat(phone, 'codex');
  await send(phone, 'Run exactly this shell command and then say done: echo walrus > made.txt');
  await expect(pending(phone)).toHaveCount(1, { timeout: 120_000 });
  await expect(pending(phone)).toContainText('made.txt');
  await shot(phone, 'codex-real-permission');
  await approveUntilTurn(phone, 1);
  await waitTurn(phone, 1);
  expect(readFileSync(join(daemon.project, 'made.txt'), 'utf8').trim()).toBe('walrus');
  const cmd = phone.page.locator('[data-testid="chat-item-tool"][data-tool="Bash"]').first();
  await expect(cmd).toHaveAttribute('data-status', 'done');
  await expect(cmd).toContainText('made.txt');
  await shot(phone, 'codex-real-command');
});

test('a file edit is a diff to approve, and the file changes', async ({ phone, daemon }) => {
  writeFileSync(join(daemon.project, 'notes.md'), '# Notes\n\nhello world\n');
  await newChat(phone, 'codex');
  await send(
    phone,
    'In notes.md replace the word world with wandr, using your apply_patch tool. Change nothing else.',
  );
  const asked = await approveUntilTurn(phone, 1);
  await waitTurn(phone, 1);
  expect(asked.join('\n')).toContain('notes.md');
  expect(readFileSync(join(daemon.project, 'notes.md'), 'utf8')).toContain('hello wandr');
  const edit = phone.page.locator('[data-testid="chat-item-tool"][data-tool="Edit"]').first();
  await expect(edit).toHaveAttribute('data-status', 'done');
  await expect(edit).toContainText('notes.md');
  await expect(edit.locator('.diff-counts')).toContainText('+1');
  await edit.locator('.tool-head').click();
  await expect(edit.getByTestId('diff-view')).toContainText('hello wandr');
  await shot(phone, 'codex-real-edit');
});

test('stop interrupts a turn, and the chat takes the next message', async ({ phone }) => {
  await newChat(phone, 'codex');
  await send(phone, 'Count from 1 to 300, one number per line, no other text.');
  await expect(lastText(phone)).toHaveAttribute('data-streaming', 'true', { timeout: 120_000 });
  await phone.testId('composer-stop').click();
  await waitTurn(phone, 1, 'interrupted');
  await expect(lastText(phone)).not.toContainText('300');
  await send(phone, 'Reply with exactly this one word and nothing else: heron');
  await waitTurn(phone, 2);
  await expect(lastText(phone)).toContainText('heron');
});
