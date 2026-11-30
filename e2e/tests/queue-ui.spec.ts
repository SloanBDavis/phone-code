/**
 * The message queue as the app shows it: what waits for the agent sits above the
 * message box (not in the transcript), can be taken back, and after Stop stays
 * there until it is sent. The agent is the scripted ACP fake as Gemini CLI, which
 * takes one prompt at a time. tests/queue.spec.ts covers the daemon's side.
 */
import { join } from 'node:path';
import { REPO } from '../lib/daemon.ts';
import { expect, test, type Phone } from '../lib/fixtures.ts';
import { closeSidebar, openChat, openSidebar, row, send, startChat, waitTurn } from '../lib/ui.ts';

const FAKE = join(REPO, 'e2e/fakes/fake-acp.mjs');
// At the fake's own pace: its long answer takes 10 s, room for what a test does meanwhile.
test.use({ daemonOptions: { env: { WANDR_GEMINI_BIN: FAKE, FAKE_SPEED: '1' } } });

// 8x8 red PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC',
  'base64',
);

/** A new chat whose agent is in the middle of a long answer; its session id. */
async function working(phone: Phone): Promise<string> {
  const id = await startChat(phone, 'gemini', 'a long answer please');
  await expect(phone.testId('chat-item-text')).toBeVisible();
  return id;
}

/** Stops the turn that runs: what is queued stays, held. */
async function stop(phone: Phone): Promise<void> {
  await phone.testId('composer-stop').click();
  await waitTurn(phone, 1, 'interrupted');
  await expect(phone.testId('queue')).toHaveAttribute('data-held', 'true');
}

const userTexts = (phone: Phone): Promise<string[]> => phone.testId('chat-item-user').allInnerTexts();

test('a message sent while the agent works waits above the message box and goes out when the turn ends', async ({
  phone,
}) => {
  await working(phone);
  // From here on: is a message ever on screen twice (its bubble while it is sent, the message, its place in the queue)?
  await phone.page.evaluate(() => {
    new MutationObserver(() => {
      const texts = [...document.querySelectorAll('.msg-user .bubble, .queue-text')].map(
        (el) => el.textContent,
      );
      if (new Set(texts).size < texts.length) document.body.dataset['twice'] = 'true';
    }).observe(document.body, { childList: true, subtree: true });
  });
  await send(phone, 'then the tests');
  const queued = phone.testId('queue-item');
  await expect(queued).toHaveText(['then the tests']);
  await expect(phone.testId('queue')).toHaveAttribute('data-held', 'false');
  await expect(phone.testId('queue-label')).toHaveText('Queued');
  // Only there: not a bubble in the transcript, sent or being sent.
  await expect(phone.testId('chat-item-pending')).toHaveCount(0);
  expect(await userTexts(phone)).toEqual(['a long answer please']);

  await waitTurn(phone, 2, 'completed', { folded: true });
  await expect(phone.testId('queue')).toHaveCount(0);
  expect(await userTexts(phone)).toEqual(['a long answer please', 'then the tests']);
  // A message to an agent that is free goes straight to the transcript.
  await send(phone, 'and the docs');
  await waitTurn(phone, 3, 'completed', { folded: true });
  await expect(phone.testId('queue')).toHaveCount(0);
  expect(await phone.page.evaluate(() => document.body.dataset['twice'])).toBeUndefined();
});

test('a queued message whose acknowledgement is lost is still shown once, in the queue', async ({
  phone,
}) => {
  // On the phone's link to the daemon: answers to what the app asks can be dropped.
  let lose = false;
  await phone.page.routeWebSocket(/\/ws$/, (ws) => {
    const server = ws.connectToServer();
    server.onMessage((m) => {
      if (!lose || !String(m).includes('"t":"res"')) ws.send(m);
    });
  });
  await phone.page.reload();
  await expect(phone.testId('conn-state')).toHaveAttribute('data-status', 'open');
  await working(phone);
  lose = true;
  await send(phone, 'then the tests');
  await expect(phone.testId('queue-item')).toHaveText(['then the tests']);
  await expect(phone.testId('chat-item-pending')).toHaveCount(0);
});

test('taking a queued message back puts it in the message box, below what is typed there', async ({
  phone,
}) => {
  await working(phone);
  await send(phone, 'first thought');
  await send(phone, 'second thought');
  const queued = phone.testId('queue-item');
  await expect(queued).toHaveText(['first thought', 'second thought']);
  await expect(phone.testId('queue-label')).toHaveText('Queued · 2');

  // The box is empty: the message comes back to be edited. By the keyboard too.
  const input = phone.testId('composer-input');
  await queued.first().getByTestId('queue-take-back').press('Enter');
  await expect(input).toHaveValue('first thought');
  await expect(input).toBeFocused();
  await expect(queued).toHaveText(['second thought']);

  // Sent again, reworded: it waits behind the other.
  await input.fill('first thought, reworded');
  await phone.testId('composer-send').click();
  await expect(queued).toHaveText(['second thought', 'first thought, reworded']);
  await expect(phone.testId('chat-item-pending')).toHaveCount(0);

  // Something is typed: nothing is lost, the message joins it.
  await input.fill('a third');
  await queued.first().getByTestId('queue-take-back').click();
  await expect(input).toHaveValue('a third\n\nsecond thought');
  await expect(queued).toHaveText(['first thought, reworded']);
});

test('Stop leaves what is queued where it is, paused, until Send now', async ({ phone }) => {
  const id = await working(phone);
  await send(phone, 'after that, the changelog');
  await expect(phone.testId('queue-send')).toHaveCount(0);
  await stop(phone);
  await expect(phone.testId('queue-label')).toHaveText('Paused');
  await expect(phone.testId('queue-item')).toHaveText(['after that, the changelog']);
  // Nothing went out, and the chat does not look done in the sidebar.
  expect(await userTexts(phone)).toEqual(['a long answer please']);
  await openSidebar(phone);
  await expect(row(phone, id)).toContainText('Paused · 1 queued');
  await closeSidebar(phone);

  await phone.testId('queue-send').click();
  await waitTurn(phone, 2, 'completed', { folded: true });
  await expect(phone.testId('queue')).toHaveCount(0);
  expect(await userTexts(phone)).toEqual(['a long answer please', 'after that, the changelog']);
  await openSidebar(phone);
  await expect(row(phone, id)).not.toContainText('Paused');
});

test('a paused queue: sending a new message lets it go, in order', async ({ phone }) => {
  await working(phone);
  await send(phone, 'held one');
  await send(phone, 'held two');
  await stop(phone);
  await expect(phone.testId('queue-label')).toHaveText('Paused · 2');

  // With something to send in the box, Send is the one primary button.
  const input = phone.testId('composer-input');
  await expect(phone.testId('queue-send')).not.toHaveClass(/beside/);
  await input.fill('my own words');
  await expect(phone.testId('queue-send')).toHaveClass(/beside/);

  await phone.testId('composer-send').click();
  await waitTurn(phone, 4, 'completed', { folded: true });
  await expect(phone.testId('queue')).toHaveCount(0);
  expect(await userTexts(phone)).toEqual(['a long answer please', 'held one', 'held two', 'my own words']);
});

test('a queued message shows its photo, keeps it when taken back, and survives a reload', async ({
  phone,
}) => {
  const id = await working(phone);
  await phone.testId('composer-file').setInputFiles({ name: 'shot.png', mimeType: 'image/png', buffer: PNG });
  await send(phone, 'what is in this photo');
  const queued = phone.testId('queue-item');
  await expect(queued.getByTestId('chat-image')).toHaveClass(/loaded/);
  await stop(phone);

  // Another phone, or this one opened again: the queue is the computer's.
  await phone.page.reload();
  await openChat(phone, id);
  await expect(queued).toHaveText(['what is in this photo']);
  await expect(phone.testId('queue-label')).toHaveText('Paused');

  await queued.getByTestId('queue-take-back').click();
  await expect(phone.testId('composer-input')).toHaveValue('what is in this photo');
  await expect(phone.testId('composer-att').locator('img')).toBeVisible();
  await expect(queued).toHaveCount(0);
  await phone.testId('composer-send').click();
  await waitTurn(phone, 2, 'completed', { folded: true });
  await expect(phone.testId('chat-item-user').last().locator('img')).toBeVisible();
  await expect(phone.testId('chat-item-text').last()).toContainText('[with 1 image(s): image/png]');
});

test('the demo queues like the real thing', async ({ newPhone }) => {
  const phone = await newPhone();
  await phone.page.goto('/?demo=1');
  await expect(phone.testId('screen-chat')).toHaveAttribute('data-draft', 'true');
  // Its Codex chat is at work.
  await openChat(phone, 'demo-billing');
  await send(phone, 'also update the docs');
  await send(phone, 'and bump the version');
  const queued = phone.testId('queue-item');
  await expect(queued).toHaveText(['also update the docs', 'and bump the version']);
  await queued.last().getByTestId('queue-take-back').click();
  await expect(phone.testId('composer-input')).toHaveValue('and bump the version');
  await phone.testId('composer-input').fill('');

  await phone.testId('composer-stop').click();
  await expect(phone.testId('queue')).toHaveAttribute('data-held', 'true');
  await expect(phone.testId('chat-item-turn').last()).toHaveAttribute('data-outcome', 'interrupted');
  await phone.testId('queue-send').click();
  await expect(phone.testId('queue')).toHaveCount(0);
  await expect(phone.testId('chat-item-user').last()).toHaveText('also update the docs');
  // It answers; a message sent meanwhile waits and goes out when that turn ends.
  await send(phone, 'thanks');
  await expect(queued).toHaveText(['thanks']);
  await expect(phone.testId('chat-item-user').last()).toHaveText('thanks', { timeout: 20_000 });
  await expect(phone.testId('queue')).toHaveCount(0);
});
