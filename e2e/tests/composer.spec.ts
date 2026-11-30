/**
 * The message box: what Return does on a phone and on a computer, Stop while there is
 * text, input methods, drafts, and the size of the text controls (iOS zooms into small ones).
 */
import type { Locator } from '@playwright/test';
import { DESKTOP, expect, test } from '../lib/fixtures.ts';
import { currentId, newChat, send, waitTurn } from '../lib/ui.ts';

/**
 * Enter as WebKit reports the one that confirms an input method's candidate: the
 * composition has already ended (`isComposing` is false), only the key code says so.
 */
const confirmCandidate = (field: Locator): Promise<boolean> =>
  field.evaluate((el) =>
    el.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true, cancelable: true }),
    ),
  );

test('on a phone Return is a new line and its key says so; ⌘⏎ sends', async ({ phone }) => {
  await newChat(phone, 'claude');
  const input = phone.testId('composer-input');
  await expect(input).toHaveAttribute('enterkeyhint', 'enter');
  await input.click();
  await phone.page.keyboard.type('hello');
  await phone.page.keyboard.press('Enter');
  await phone.page.keyboard.type('there');
  await expect(input).toHaveValue('hello\nthere');
  await expect(phone.testId('chat-item-user')).toHaveCount(0);
  // A keyboard attached to the phone or tablet: ⌘⏎ (Ctrl+⏎) sends.
  await phone.page.keyboard.press('Meta+Enter');
  await expect(input).toHaveValue('');
  await waitTurn(phone, 1);
  await expect(phone.testId('chat-item-user')).toHaveText('hello\nthere');
  await input.fill('hello again');
  await phone.page.keyboard.press('Control+Enter');
  await waitTurn(phone, 2);
});

test('Stop stays within reach while there is text in the message box', async ({ phone }) => {
  await newChat(phone, 'claude');
  await send(phone, 'give me a long answer');
  const stop = phone.testId('composer-stop');
  await expect(stop).toBeVisible();
  await expect(phone.testId('composer-send')).toHaveCount(0);
  await phone.testId('composer-input').fill('next, the tests');
  await expect(phone.testId('composer-send')).toBeEnabled();
  await expect(stop).toBeVisible();
  await stop.click();
  await waitTurn(phone, 1, 'interrupted');
  await expect(stop).toHaveCount(0);
  await expect(phone.testId('composer-input')).toHaveValue('next, the tests');
});

test('a draft is saved as it is typed, and the hidden jump button is not announced', async ({ phone }) => {
  await newChat(phone, 'claude');
  await send(phone, 'hello');
  await waitTurn(phone, 1);
  const id = await currentId(phone);
  await phone.testId('composer-input').fill('half a thou');
  expect(await phone.page.evaluate((k) => localStorage.getItem(k), `pc.draft.${id}`)).toBe('"half a thou"');
  await expect(phone.testId('jump-latest')).toHaveAttribute('aria-hidden', 'true');
});

test('pinch zoom is allowed, and no text field is small enough for iOS to zoom into', async ({ phone }) => {
  const viewport = await phone.page.locator('meta[name="viewport"]').getAttribute('content');
  expect(viewport).not.toContain('maximum-scale');
  expect(viewport).not.toContain('user-scalable');
  // A tablet: wide enough for the desktop layout, still a touch screen.
  await phone.page.setViewportSize({ width: 1180, height: 820 });
  await expect(phone.testId('shell')).toHaveClass(/\bwide\b/);
  await newChat(phone, 'claude');
  await send(phone, 'please run tests');
  await phone.testId('permission-deny-feedback').click();
  await expect(phone.testId('permission-deny-message')).toBeVisible();
  await phone.testId('chat-title').click();
  await phone.testId('menu-rename').click();
  await expect(phone.testId('rename-dialog-input')).toBeVisible();
  const sizes = await phone.page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('input:not([type=checkbox]):not([type=file]), textarea')].map(
      (el) => [el.getAttribute('data-testid') ?? el.className, parseFloat(getComputedStyle(el).fontSize)],
    ),
  );
  expect(sizes.map(([name]) => name)).toEqual(
    expect.arrayContaining([
      'composer-input',
      'search-input',
      'permission-deny-message',
      'rename-dialog-input',
    ]),
  );
  for (const [name, px] of sizes) expect(px, String(name)).toBeGreaterThanOrEqual(16);
});

test.describe('with a keyboard and a mouse', () => {
  test.use({ phoneOptions: DESKTOP });

  test('Return sends, ⇧Return is a new line, and the key hint says send', async ({ phone }) => {
    await newChat(phone, 'claude');
    const input = phone.testId('composer-input');
    await expect(input).toHaveAttribute('enterkeyhint', 'send');
    await input.click();
    await phone.page.keyboard.type('hello');
    await phone.page.keyboard.press('Shift+Enter');
    await phone.page.keyboard.type('there');
    await expect(input).toHaveValue('hello\nthere');
    await phone.page.keyboard.press('Enter');
    await expect(input).toHaveValue('');
    await waitTurn(phone, 1);
  });

  test('Enter that confirms an input method candidate does not send, choose or save', async ({ phone }) => {
    await newChat(phone, 'claude');
    const input = phone.testId('composer-input');
    // In the message box: the text stays, nothing is sent.
    await input.fill('こんにちは');
    await confirmCandidate(input);
    await expect(input).toHaveValue('こんにちは');
    await expect(phone.testId('chat-item-pending')).toHaveCount(0);
    await expect(phone.testId('screen-chat')).toHaveAttribute('data-draft', 'true');
    // With the commands open: none is chosen.
    await input.fill('/co');
    await expect(phone.testId('slash-palette')).toBeVisible();
    await confirmCandidate(input);
    await expect(input).toHaveValue('/co');
    // The real Enter still sends.
    await input.fill('hello');
    await phone.page.keyboard.press('Enter');
    await waitTurn(phone, 1);
    // The rename dialog: the name is not saved half-typed.
    await phone.testId('chat-title').click();
    await phone.testId('menu-rename').click();
    const name = phone.testId('rename-dialog-input');
    await name.fill('名前');
    await confirmCandidate(name);
    await expect(phone.testId('rename-dialog')).toBeVisible();
    await phone.page.keyboard.press('Enter');
    await expect(phone.testId('rename-dialog')).toBeHidden();
    await expect(phone.testId('chat-title')).toContainText('名前');
  });
});
