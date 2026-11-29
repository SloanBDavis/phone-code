import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DESKTOP, expect, test, type Phone } from '../lib/fixtures.ts';
import { REPO } from '../lib/daemon.ts';
import { currentId, newChat, openSidebar, row, send, shot, waitTurn } from '../lib/ui.ts';

// Gemini CLI (an ACP agent, which cannot fork) through the scripted ACP fake; Claude is the default fake.
test.use({ daemonOptions: { env: { WANDR_GEMINI_BIN: join(REPO, 'e2e/fakes/fake-acp.mjs') } } });

/** Sends `text` in the chat at the front (with several panes: the focused one). */
async function sendHere(phone: Phone, text: string): Promise<void> {
  const pane = phone.page.locator('.pane.focused, .main:not(:has(.pane))').first();
  const input = pane.getByTestId('composer-input');
  await input.fill(text);
  await pane.getByTestId('composer-send').click();
  await expect(input).toHaveValue('');
}

/** Every Claude conversation file in `folder`'s project directory, by file name. */
function claudeFiles(home: string): Map<string, string> {
  const root = join(home, '.claude', 'projects');
  const out = new Map<string, string>();
  for (const dir of readdirSync(root)) {
    if (!dir.endsWith('side-claude')) continue;
    for (const f of readdirSync(join(root, dir)))
      if (f.endsWith('.jsonl')) out.set(f, readFileSync(join(root, dir, f), 'utf8'));
  }
  return out;
}

test.describe('on a computer', () => {
  test.use({ phoneOptions: DESKTOP });

  test('/btw forks a Claude chat into a side chat beside it, which can send its answer back', async ({
    phone,
    daemon,
  }) => {
    await newChat(phone, 'claude', { folder: daemon.folder('side-claude') });
    await send(phone, 'hello there');
    await waitTurn(phone, 1);
    const parentId = await currentId(phone);

    await sendHere(phone, '/btw what came before');
    const panes = phone.testId('pane');
    await expect(panes).toHaveCount(2);
    const main = panes.nth(0);
    const side = panes.nth(1);
    await expect(main.getByTestId('screen-chat')).toHaveAttribute('data-session-id', parentId);
    await expect(side.getByTestId('side-bar')).toContainText('Side chat of hello there');
    // A fork of Claude's own conversation: it knows what was said there.
    await expect(side.getByTestId('chat-item-text').last()).toContainText(
      'Before this you said: "hello there"',
      { timeout: 20_000 },
    );
    await expect(side.getByTestId('chat-item-user')).toHaveText(['what came before']);
    // Read-only by default, and the chat it came from is as it was.
    await expect(side.getByTestId('composer-mode')).toHaveClass(/mode-plan/);
    await expect(main.getByTestId('chat-item-user')).toHaveCount(1);
    // Claude wrote the fork to a file of its own; the original never saw the question.
    await expect
      .poll(
        () => [...claudeFiles(daemon.userHome).values()].filter((t) => t.includes('what came before')).length,
      )
      .toBe(1);
    const files = [...claudeFiles(daemon.userHome).values()];
    expect(files.filter((t) => t.includes('hello there'))).toHaveLength(2);

    // In the sidebar, right under its chat.
    const rows = phone.page.locator('[data-testid="section-chats"] [data-testid="session-row"]');
    await expect(rows.nth(0)).toHaveAttribute('data-session-id', parentId);
    await expect(rows.nth(1)).toHaveClass(/\bside\b/);
    await shot(phone, 'side-chat-desktop');

    // Send to main: the answer waits in the chat's message box, not sent.
    await side.getByTestId('side-send').click();
    const input = main.getByTestId('composer-input');
    await expect(input).toHaveValue(/^From a side chat:\n\nBefore this you said: "hello there"/);
    await expect(main.getByTestId('chat-item-user')).toHaveCount(1);
    await input.fill('');

    // Done: archived, its pane closes and it leaves the sidebar.
    const sideId = (await side.getByTestId('screen-chat').getAttribute('data-session-id')) ?? '';
    await side.getByTestId('side-done').click();
    await expect(panes).toHaveCount(1);
    await expect(row(phone, sideId)).toHaveCount(0);
  });

  test('a side chat goes with its chat when that chat is deleted', async ({ phone, daemon }) => {
    await newChat(phone, 'claude', { folder: daemon.folder('side-claude') });
    await send(phone, 'hello again');
    await waitTurn(phone, 1);
    const parentId = await currentId(phone);
    // From the chat's menu this time, with nothing asked yet.
    await phone.testId('chat-title').first().click();
    await phone.testId('menu-side-chat').click();
    const side = phone.testId('pane').nth(1);
    await expect(side.getByTestId('side-empty')).toContainText('hello again');
    const sideId = (await side.getByTestId('screen-chat').getAttribute('data-session-id')) ?? '';
    expect(sideId).not.toBe(parentId);
    await expect(row(phone, sideId)).toBeVisible();

    await phone.testId('pane').nth(0).getByTestId('chat-title').click();
    await phone.testId('menu-delete').click();
    await phone.testId('delete-dialog').getByRole('button', { name: 'Delete' }).click();
    await expect(row(phone, parentId)).toHaveCount(0);
    await expect(row(phone, sideId)).toHaveCount(0);
    await expect(phone.testId('pane')).toHaveCount(1);
  });
});

test('an agent that cannot fork gets the chat as text; on a phone the side chat takes the screen', async ({
  phone,
}) => {
  await newChat(phone, 'gemini');
  await send(phone, 'remember the heron');
  await waitTurn(phone, 1);
  const parentId = await currentId(phone);

  await send(phone, '/btw what did I say?');
  const screen = phone.testId('screen-chat');
  await expect(screen).not.toHaveAttribute('data-session-id', parentId);
  await expect(phone.testId('side-bar')).toBeVisible();
  await waitTurn(phone, 1);
  // The agent got the conversation with the first message; the bubble shows only the question.
  const answer = phone.testId('chat-item-text').last();
  await expect(answer).toContainText('<conversation>');
  await expect(answer).toContainText('User: remember the heron');
  await expect(answer).toContainText('what did I say?');
  await expect(phone.testId('chat-item-user')).toHaveText(['what did I say?']);
  await shot(phone, 'side-chat-phone');

  // Back to the chat it came from, which has not changed.
  await phone.testId('side-parent').click();
  await expect(screen).toHaveAttribute('data-session-id', parentId);
  await expect(phone.testId('chat-item-user')).toHaveCount(1);
  await openSidebar(phone);
  await expect(row(phone, parentId)).toBeVisible();
});
