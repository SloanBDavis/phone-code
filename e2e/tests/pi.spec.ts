/**
 * Pi (pi.dev) through its RPC mode, against the scripted fake (fakes/fake-pi.mjs): a
 * chat with its models and thinking levels, its tools as cards, an extension's
 * question, stopping a turn, a provider's error, a message sent mid-turn, and a
 * session reopened from "All chats".
 */
import { expect, test } from '../lib/fixtures.ts';
import { currentId, lastText, newChat, searchAll, send, shot, waitTurn } from '../lib/ui.ts';

test('a chat with Pi: its models and thinking levels, and no permission modes', async ({ phone }) => {
  await newChat(phone, 'pi');
  // Pi runs its tools without asking: there is no permissions chip.
  await expect(phone.testId('composer-mode')).toHaveCount(0);
  await expect(phone.testId('composer-model')).toContainText('Fake Sonnet');
  await expect(phone.testId('composer-effort')).toContainText('Medium');
  await send(phone, 'hello pi');
  await expect(lastText(phone)).toContainText('You said: hello pi');
  await waitTurn(phone, 1);
  await expect(phone.testId('composer-input')).toHaveAttribute('placeholder', 'Message Pi');
  await shot(phone, 'pi-chat');

  // Another model: one with no thinking levels takes the chip away.
  await phone.testId('composer-model').click();
  await phone.page.getByRole('menuitem', { name: 'Fake Mini' }).click();
  await expect(phone.testId('composer-model')).toContainText('Fake Mini');
  await expect(phone.testId('composer-effort')).toHaveCount(0);
  await send(phone, 'again');
  await expect(lastText(phone)).toContainText('You said: again');
  await waitTurn(phone, 2);
});

test("Pi's tools: a command with its output and exit code, an edit as a diff, a read", async ({ phone }) => {
  await newChat(phone, 'pi');
  await send(phone, 'run tests and fix add');
  await waitTurn(phone, 1);
  const bash = phone.page.locator('[data-testid="chat-item-tool"][data-tool="Bash"]');
  await expect(bash).toHaveAttribute('data-status', 'error');
  await expect(bash).toContainText('npm test');
  await bash.locator('.tool-head').click();
  await expect(bash.locator('.tool-output')).toContainText('✖ parses config');
  await expect(bash.locator('.tool-output')).not.toContainText('Command exited with code');
  await expect(bash).toContainText('exit 1');
  const edit = phone.page.locator('[data-testid="chat-item-tool"][data-tool="Edit"]');
  await expect(edit).toHaveAttribute('data-status', 'done');
  await expect(edit).toContainText('src/math.js');
  await edit.locator('.tool-head').click();
  await expect(edit.getByTestId('diff-view')).toContainText('return a + b;');
  await expect(phone.page.locator('[data-testid="chat-item-tool"][data-tool="Read"]')).toHaveAttribute(
    'data-status',
    'done',
  );
  await expect(lastText(phone)).toContainText('it subtracted');
  await shot(phone, 'pi-tools');
});

test('an extension asks: the question card, and the answer goes back to Pi', async ({ phone }) => {
  await newChat(phone, 'pi');
  await send(phone, 'ask me something');
  const q = phone.testId('chat-item-question');
  await expect(q).toHaveAttribute('data-status', 'pending');
  await expect(q).toContainText('Which database?');
  await q.getByTestId('question-option').filter({ hasText: 'SQLite' }).click();
  await q.getByTestId('question-submit').click();
  await expect(lastText(phone)).toContainText('You picked SQLite.');
  await waitTurn(phone, 1);
});

test("stop, a provider's error, and a message sent while Pi works", async ({ phone }) => {
  await newChat(phone, 'pi');
  await send(phone, 'give me a long answer');
  await expect(phone.testId('composer-stop')).toBeVisible();
  await phone.testId('composer-stop').click();
  await waitTurn(phone, 1, 'interrupted');

  await send(phone, 'this is broken');
  await waitTurn(phone, 2, 'error');
  await expect(phone.testId('chat-item-turn').nth(1)).toContainText(
    '402: Your prepayment credits are depleted.',
  );

  // Sent during a turn: it waits, then is answered in a turn of its own.
  await send(phone, 'give me a long answer');
  await expect(phone.testId('composer-stop')).toBeVisible();
  await send(phone, 'and then this');
  await expect(lastText(phone)).toContainText('You said: and then this', { timeout: 30_000 });
  await waitTurn(phone, 4);
  await expect(phone.testId('chat-item-turn').nth(2)).toHaveAttribute('data-outcome', 'completed');
});

test('a crash with a message waiting, and a Node too old: each says what happened; Pi starts again', async ({
  phone,
}) => {
  await newChat(phone, 'pi');
  await send(phone, 'crash, please');
  await expect(phone.testId('composer-stop')).toBeVisible();
  await send(phone, 'and then this');
  // An error of Pi's own is not blamed on Node.
  const notices = phone.testId('chat-item-notice');
  await expect(notices.first()).toContainText('Pi exited unexpectedly (code 3)');
  await expect(notices.first()).toContainText('SyntaxError: Unexpected token');
  await expect(phone.testId('chat-title')).toContainText('Error');

  await send(phone, 'are you back?');
  await expect(lastText(phone)).toContainText('You said: are you back?');
  await expect(phone.testId('chat-title')).toContainText('Ready');

  await send(phone, 'run on an old node');
  await expect(notices.last()).toContainText('Pi needs Node.js 22.19 or newer');
});

test('a Pi session is in "All chats" and reopens with its conversation', async ({ phone }) => {
  await newChat(phone, 'pi');
  await send(phone, 'remember the walrus');
  await waitTurn(phone, 1);
  const first = await currentId(phone);
  // Pi's own session file has it: archived here, it is still found and reopened from there.
  const rows = await searchAll(phone, 'walrus');
  await expect(rows.first()).toContainText('remember the walrus');
  await rows.first().click();
  await expect(phone.testId('screen-chat')).toHaveAttribute('data-session-id', first);
  await expect(phone.testId('chat-item-user').first()).toContainText('remember the walrus');
});
