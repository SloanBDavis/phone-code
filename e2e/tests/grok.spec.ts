/**
 * Grok Build (Cursor's CLI is part of it now), played by the ACP fake started as
 * `grok agent stdio` (e2e/fakes/README.md): models from the CLI, thinking levels per
 * model (only the ones the model offers), the context window sizes a model offers, and
 * its fast mode.
 */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator } from '@playwright/test';
import { Chat } from '../lib/chat.ts';
import { REPO } from '../lib/daemon.ts';
import { parse, record } from '../lib/json.ts';
import { expect, test, type Phone } from '../lib/fixtures.ts';
import { lastText, newChat, send, shot, waitTurn } from '../lib/ui.ts';

const FAKE = join(REPO, 'e2e/fakes/fake-acp.mjs');
test.use({ daemonOptions: { env: { WANDR_GROK_BIN: FAKE } } });

/** A screenshot in the light and in the dark. */
async function shots(phone: Phone, name: string): Promise<void> {
  await phone.page.emulateMedia({ colorScheme: 'light' });
  await shot(phone, `${name}-light`);
  await phone.page.emulateMedia({ colorScheme: 'dark' });
  await shot(phone, `${name}-dark`);
  await phone.page.emulateMedia({ colorScheme: 'light' });
}

const modelMenu = (phone: Phone): Locator => phone.testId('model-menu');
const effortMenu = (phone: Phone): Locator => phone.testId('effort-menu');

async function pickModel(phone: Phone, id: string): Promise<void> {
  await phone.testId('composer-model').click();
  await modelMenu(phone).getByTestId(`model-${id}`).click();
}

async function pickEffort(phone: Phone, id: string): Promise<void> {
  await phone.testId('composer-effort').click();
  await effortMenu(phone).getByTestId(`effort-${id}`).click();
}

test('model, thinking level and context window, as the CLI offers them for each model', async ({ phone }) => {
  await phone.testId('composer-harness').click();
  await expect(phone.testId('harness-grok')).toContainText('Grok Build');
  await phone.page.keyboard.press('Escape');
  await newChat(phone, 'grok');
  await expect(phone.testId('composer-input')).toHaveAttribute('placeholder', 'Message Grok Build');
  await send(phone, 'hello grok');
  await waitTurn(phone, 1);

  // What the CLI runs by default: its first model, at that model's default level and window.
  const model = phone.testId('composer-model');
  const effort = phone.testId('composer-effort');
  await expect(model).toHaveText('Grok 4.6');
  await expect(effort).toHaveText('High');
  await effort.click();
  await expect(effortMenu(phone).getByRole('menuitem')).toHaveText(['Low', 'Medium', 'High', 'X-High']);
  await shots(phone, 'grok-effort-menu');
  await phone.page.keyboard.press('Escape');

  // The window sizes are under the models, in the same menu.
  await model.click();
  const menu = modelMenu(phone);
  await expect(menu.getByTestId('model-grok-4.6')).toHaveClass(/\bchecked\b/);
  await expect(menu.getByRole('menuitem')).toHaveCount(5);
  await expect(menu.getByTestId('context-256000')).toHaveClass(/\bchecked\b/);
  await expect(menu.getByTestId('context-256000')).toContainText('Default');
  await shots(phone, 'grok-model-menu');
  await menu.getByTestId('context-500000').click();
  await expect(model).toHaveText('Grok 4.6 · 500K');
  await send(phone, 'what is your context window');
  await waitTurn(phone, 2);
  await expect(lastText(phone)).toContainText('Context window: 500000 tokens on grok-4.6');

  await pickEffort(phone, 'xhigh');
  await expect(effort).toHaveText('X-High');
  await send(phone, 'what is your thinking level');
  await waitTurn(phone, 3);
  await expect(lastText(phone)).toContainText('Thinking level: xhigh');

  // Grok 4.5 has no X-High and one window: its own levels, and no window to pick.
  await pickModel(phone, 'grok-4.5');
  await expect(model).toHaveText('Grok 4.5');
  await expect(effort).toHaveText('Medium');
  await effort.click();
  await expect(effortMenu(phone).getByRole('menuitem')).toHaveText(['Low', 'Medium', 'High']);
  await phone.page.keyboard.press('Escape');
  await model.click();
  await expect(menu.getByTestId('context-500000')).toHaveCount(0);
  await phone.page.keyboard.press('Escape');

  // A model without levels has no level chip.
  await pickModel(phone, 'grok-code-fast');
  await expect(model).toHaveText('Grok Code Fast');
  await expect(effort).toHaveCount(0);

  // Back on Grok 4.6, what was picked for it comes back.
  await pickModel(phone, 'grok-4.6');
  await expect(model).toHaveText('Grok 4.6 · 500K');
  await expect(effort).toHaveText('X-High');
  await send(phone, 'what is your context window');
  await waitTurn(phone, 4);
  await expect(lastText(phone)).toContainText('Context window: 500000 tokens on grok-4.6');
  await shots(phone, 'grok-chat');
});

test('a new chat offers what the last session named, and starts with the size picked', async ({ phone }) => {
  await newChat(phone, 'grok');
  await send(phone, 'hello grok');
  await waitTurn(phone, 1);

  await phone.page.reload();
  await expect(phone.testId('conn-state')).toHaveAttribute('data-status', 'open');
  await newChat(phone, 'grok');
  await pickModel(phone, 'grok-4.6');
  await phone.testId('composer-model').click();
  await modelMenu(phone).getByTestId('context-500000').click();
  await expect(phone.testId('composer-model')).toHaveText('Grok 4.6 · 500K');
  await pickEffort(phone, 'low');
  await shots(phone, 'grok-new-chat');
  await send(phone, 'what is your context window');
  await waitTurn(phone, 1);
  await expect(lastText(phone)).toContainText('Context window: 500000 tokens on grok-4.6');
  await send(phone, 'what is your thinking level');
  await waitTurn(phone, 2);
  await expect(lastText(phone)).toContainText('Thinking level: low');
});

test('a level or a size the model does not offer: the CLI refuses the level, wandr the size', async ({
  daemon,
}) => {
  const chat = await Chat.open(daemon, 'grok');
  await chat.turn('hello');
  // Grok 4.5 offers High too, so the level stays.
  chat.tell('chat.setModel', { model: 'grok-4.5' });
  await expect.poll(() => chat.info()['model']).toBe('grok-4.5');
  await expect.poll(() => chat.info()['effort']).toBe('high');

  // Grok 4.5 has no xhigh: the CLI says so, and the level stays what it was.
  chat.tell('chat.setEffort', { effort: 'xhigh' });
  await expect.poll(() => chat.of('notice').length).toBe(1);
  expect(chat.of('notice')[0]).toMatchObject({
    level: 'warn',
    text: expect.stringContaining('unknown reasoning_effort value'),
  });
  await expect.poll(() => chat.info()['effort']).toBe('high');

  chat.tell('chat.setContextSize', { contextSize: 500000 });
  await expect.poll(() => chat.of('notice').length).toBe(2);
  expect(chat.of('notice')[1]).toMatchObject({
    level: 'info',
    text: 'Grok Build cannot run Grok 4.5 with a 500K context.',
  });
  expect(await chat.turn('what is your context window')).toBe('completed');
  expect(chat.lastText()).toContain('Context window: **256000** tokens on grok-4.5');

  // Both apply once the model offers them.
  chat.tell('chat.setModel', { model: 'grok-4.6' });
  await expect.poll(() => [chat.info()['contextSize'], chat.info()['effort']]).toEqual([500000, 'xhigh']);
  expect(await chat.turn('what is your context window')).toBe('completed');
  expect(chat.lastText()).toContain('Context window: **500000** tokens on grok-4.6');
  chat.close();
});

const fastRow = (phone: Phone): Locator => modelMenu(phone).getByTestId('model-fast');

test('fast mode: a switch under the models, a bolt on the chip, for each model that has one', async ({
  phone,
}) => {
  await newChat(phone, 'grok');
  await send(phone, 'hello grok');
  await waitTurn(phone, 1);
  const model = phone.testId('composer-model');
  await expect(model).not.toHaveAttribute('data-fast');

  // Grok 4.6 has a fast mode, off until turned on.
  await model.click();
  await expect(fastRow(phone)).toHaveAttribute('aria-checked', 'false');
  await expect(fastRow(phone)).toContainText('Fast');
  await fastRow(phone).click();
  await expect(model).toHaveAttribute('data-fast', 'on');
  await expect(model).toHaveText('Grok 4.6');
  await send(phone, 'what is your fast mode');
  await waitTurn(phone, 2);
  await expect(lastText(phone)).toContainText('Fast mode: on on grok-4.6');
  await model.click();
  await expect(fastRow(phone)).toHaveAttribute('aria-checked', 'true');
  await shots(phone, 'grok-fast-menu');
  // With a window other than the default, both show on the chip.
  await modelMenu(phone).getByTestId('context-500000').click();
  await expect(model).toHaveText('Grok 4.6 · 500K');
  await expect(model).toHaveAttribute('data-fast', 'on');
  await shots(phone, 'grok-fast-chip');

  // Grok 4.5 has one too: it stays on.
  await pickModel(phone, 'grok-4.5');
  await expect(model).toHaveText('Grok 4.5');
  await expect(model).toHaveAttribute('data-fast', 'on');
  await send(phone, 'what is your fast mode');
  await waitTurn(phone, 3);
  await expect(lastText(phone)).toContainText('Fast mode: on on grok-4.5');

  // Grok Code Fast has none: no switch, no bolt.
  await pickModel(phone, 'grok-code-fast');
  await expect(model).not.toHaveAttribute('data-fast');
  await model.click();
  await expect(modelMenu(phone).getByTestId('model-grok-code-fast')).toHaveClass(/\bchecked\b/);
  await expect(fastRow(phone)).toHaveCount(0);
  await phone.page.keyboard.press('Escape');
  await send(phone, 'what is your fast mode');
  await waitTurn(phone, 4);
  await expect(lastText(phone)).toContainText('Fast mode: off on grok-code-fast');

  // Back on Grok 4.6 it is on again, until turned off.
  await pickModel(phone, 'grok-4.6');
  await expect(model).toHaveAttribute('data-fast', 'on');
  await send(phone, 'what is your fast mode');
  await waitTurn(phone, 5);
  await expect(lastText(phone)).toContainText('Fast mode: on on grok-4.6');
  await model.click();
  await fastRow(phone).click();
  await expect(model).not.toHaveAttribute('data-fast');
  await send(phone, 'what is your fast mode');
  await waitTurn(phone, 6);
  await expect(lastText(phone)).toContainText('Fast mode: off on grok-4.6');
});

test('a new chat starts in fast mode when it was turned on last', async ({ phone }) => {
  await newChat(phone, 'grok');
  await send(phone, 'hello grok');
  await waitTurn(phone, 1);

  await newChat(phone, 'grok');
  await pickModel(phone, 'grok-4.6');
  await phone.testId('composer-model').click();
  await fastRow(phone).click();
  await expect(phone.testId('composer-model')).toHaveAttribute('data-fast', 'on');
  await send(phone, 'what is your fast mode');
  await waitTurn(phone, 1);
  await expect(lastText(phone)).toContainText('Fast mode: on on grok-4.6');
});

test('fast mode survives a restart of the daemon; a model without one says so', async ({ daemon }) => {
  const before = await Chat.open(daemon, 'grok');
  await before.turn('hello');
  before.tell('chat.setFast', { fast: true });
  await expect.poll(() => before.info()['fast']).toBe(true);
  expect(await before.turn('what is your fast mode')).toBe('completed');
  expect(before.lastText()).toContain('Fast mode: **on** on grok-4.6');
  before.close();
  await daemon.stop();
  // The agent forgets it, so only wandr can bring it back.
  const store = join(daemon.root, 'fake-acp', 'sessions');
  for (const name of readdirSync(store)) {
    const file = join(store, name);
    writeFileSync(
      file,
      JSON.stringify(Object.assign(record(parse(readFileSync(file, 'utf8'))), { fast: false })),
    );
  }
  await daemon.restart();

  const chat = await before.reopen(daemon);
  expect(chat.info()['fast']).toBe(true);
  expect(await chat.turn('what is your fast mode')).toBe('completed');
  expect(chat.lastText()).toContain('Fast mode: **on** on grok-4.6');

  chat.tell('chat.setModel', { model: 'grok-code-fast' });
  await expect.poll(() => chat.info()['model']).toBe('grok-code-fast');
  await expect.poll(() => chat.info()['fast']).toBeUndefined();
  chat.tell('chat.setFast', { fast: true });
  await expect.poll(() => chat.of('notice').length).toBe(1);
  expect(chat.of('notice')[0]).toMatchObject({
    level: 'info',
    text: 'Grok Build has no fast mode for Grok Code Fast.',
  });
  await expect.poll(() => chat.info()['fast']).toBeUndefined();
  chat.close();
});

test('a chat saved when the agent was Cursor carries on as Grok Build', async ({ daemon }) => {
  const before = await Chat.open(daemon, 'grok');
  await before.turn('hello');
  before.close();
  await daemon.stop();
  // As a wandr from before the rename saved it.
  const file = join(daemon.home, 'sessions.json');
  writeFileSync(
    file,
    readFileSync(file, 'utf8')
      .replaceAll(/"agent": ?"grok"/g, '"agent":"cursor"')
      .replaceAll(/"agentName": ?"Grok Build"/g, '"agentName":"Cursor"'),
  );
  expect(readFileSync(file, 'utf8')).toContain('"agent":"cursor"');
  await daemon.restart();

  const chat = await before.reopen(daemon);
  expect(chat.info()).toMatchObject({ agent: 'grok', agentName: 'Grok Build' });
  expect(await chat.turn('what came before')).toBe('completed');
  expect(chat.lastText()).toContain('"hello"');
  chat.close();
});
