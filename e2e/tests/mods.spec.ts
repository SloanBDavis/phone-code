/**
 * Mods (docs/mods.md), with the example mods in e2e/mods as the API contract:
 * an ACP agent from a manifest, an agent made with the harness kit, a mod with
 * a permission policy, hooks, slash commands and a tool server, a theme, and
 * broken ones. Installed with the real CLI (`wandr mod …`) into the test's state.
 */
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO, type Daemon } from '../lib/daemon.ts';
import { DESKTOP, expect, test, type Phone } from '../lib/fixtures.ts';
import { parse, record } from '../lib/json.ts';
import { WsClient } from '../lib/ws.ts';
import {
  closeComputer,
  closeSidebar,
  lastText,
  newChat,
  openComputer,
  send,
  shot,
  waitTurn,
} from '../lib/ui.ts';

const MODS = join(REPO, 'e2e/mods');
const FAKES = join(REPO, 'e2e/fakes');

test.use({
  // The manifest-only mod names its agent by command ("fake-acp.mjs"), found on PATH like a real one.
  daemonOptions: { env: { PATH: `${FAKES}:${process.env['PATH'] ?? ''}` } },
  // Screenshots at 2x, for review.
  phoneOptions: { deviceScaleFactor: 2 },
});

/** `wandr mod add <example> --yes`: installed and loaded by the running daemon. */
async function install(daemon: Daemon, name: string): Promise<string> {
  const r = await daemon.cli('mod', 'add', join(MODS, name), '--yes');
  expect(r.code, r.out).toBe(0);
  return r.out;
}

function modRow(phone: Phone, id: string): ReturnType<Phone['testId']> {
  return phone.page.locator(`[data-testid="mod-row"][data-mod="${id}"]`);
}

/**
 * Whether the harness picker offers `id` (or no longer does): it lists what the computer
 * said when it opened, so it is opened again until the change has arrived.
 */
async function offered(phone: Phone, id: string, yes = true): Promise<void> {
  await expect(async () => {
    await phone.testId('composer-harness').click();
    try {
      await expect(phone.testId('harness-menu').getByTestId(`harness-${id}`)).toHaveCount(yes ? 1 : 0, {
        timeout: 1000,
      });
    } finally {
      await phone.page.keyboard.press('Escape');
      await expect(phone.testId('harness-menu')).toBeHidden();
    }
  }).toPass();
}

async function openMods(phone: Phone): Promise<void> {
  await openComputer(phone);
  await phone.testId('settings-mods').scrollIntoViewIfNeeded();
  await expect(phone.testId('settings-mods')).toBeVisible();
}

/** The app's --ink token, as the page has it now. */
function ink(p: Phone): Promise<string> {
  return p.page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--ink').trim());
}

/** Midnight's --ink for the page's theme. */
async function midnightInk(p: Phone): Promise<string> {
  return (await p.page.evaluate(() => document.documentElement.dataset.theme)) === 'dark'
    ? '#a78bfa'
    : '#6d28d9';
}

test('a manifest-only mod adds an ACP agent that chats end to end', async ({ phone, daemon }) => {
  const out = await install(daemon, 'acme-acp');
  expect(out).toContain('Acme Agent');
  expect(out).toContain('agent Acme (acme): runs fake-acp.mjs');
  expect(out).toContain('Added Acme Agent');

  await offered(phone, 'acme');
  await newChat(phone, 'acme');
  await expect(phone.testId('composer-input')).toHaveAttribute('placeholder', 'Message Acme');
  await send(phone, 'hello acme');
  await waitTurn(phone, 1);
  await expect(lastText(phone)).toHaveAttribute('data-streaming', 'false');
  await send(phone, 'run tests');
  const perm = phone.testId('chat-item-permission');
  await expect(perm).toHaveAttribute('data-status', 'pending');
  await perm.getByTestId('permission-allow').click();
  await waitTurn(phone, 2);
  await shot(phone, 'mods-chat-acp');
});

test('a harness-kit agent streams, runs a tool, asks, and resumes after a restart', async ({
  phone,
  daemon,
}) => {
  await install(daemon, 'kit-echo');
  await offered(phone, 'kit');
  await newChat(phone, 'kit');
  await expect(phone.testId('composer-input')).toHaveAttribute('placeholder', 'Message Kit Echo');
  await send(phone, 'hello kit');
  await waitTurn(phone, 1);
  await expect(lastText(phone)).toHaveText('You said: hello kit');

  await send(phone, 'use a tool');
  await waitTurn(phone, 2);
  const tool = phone.testId('chat-item-tool').last();
  await expect(tool).toHaveAttribute('data-status', 'done');
  await expect(tool).toContainText('ls src');
  await expect(lastText(phone)).toHaveText('There are two files in src.');

  // An approval the user answers.
  await send(phone, 'permission please');
  const perm = phone.testId('chat-item-permission').last();
  await expect(perm).toHaveAttribute('data-status', 'pending');
  await expect(perm).toContainText('rm -rf build');
  await perm.getByTestId('permission-deny').click();
  await waitTurn(phone, 3);
  await expect(perm).toHaveAttribute('data-status', 'denied');
  await expect(lastText(phone)).toHaveText('Did not run rm -rf build.');

  // A question.
  await send(phone, 'a question for you');
  const q = phone.testId('chat-item-question');
  await expect(q).toHaveAttribute('data-status', 'pending');
  await expect(q).toContainText('Which color?');
  await q.getByTestId('question-option').filter({ hasText: 'Blue' }).click();
  await q.getByTestId('question-submit').click();
  await waitTurn(phone, 4);
  await expect(lastText(phone)).toHaveText('You picked Blue.');
  await shot(phone, 'mods-chat-kit');

  // The same conversation, after wandr restarts: the kit hands the harness its session id.
  phone.allowConsole(/WebSocket connection to .* failed/);
  await daemon.restart();
  await expect(phone.testId('conn-state')).toHaveAttribute('data-status', 'open', { timeout: 20_000 });
  await send(phone, 'what came before');
  await waitTurn(phone, 5);
  await expect(lastText(phone)).toContainText('"hello kit", "use a tool"');
});

test('a mod decides approvals, hears turns, adds slash commands and a tool server', async ({
  phone,
  daemon,
}) => {
  await install(daemon, 'kit-echo');
  await install(daemon, 'toolbox');

  // The policy approves `echo safe` before anyone is asked, and the chat says who did.
  await newChat(phone, 'kit');
  await send(phone, 'permission safe');
  await waitTurn(phone, 1);
  const perm = phone.testId('chat-item-permission');
  await expect(perm).toHaveAttribute('data-status', 'allowed');
  await expect(perm.getByTestId('permission-decided-by')).toHaveText('by Toolbox');
  await expect(lastText(phone)).toHaveText('Ran echo safe.');
  // Anything else is still the user's to answer.
  await send(phone, 'permission please');
  await expect(perm.last()).toHaveAttribute('data-status', 'pending');
  await perm.last().getByTestId('permission-allow').click();
  await waitTurn(phone, 2);
  await expect(perm.last().getByTestId('permission-decided-by')).toHaveCount(0);

  // The hooks saw both turns, in plain data.
  const log = join(daemon.home, 'mod-data', 'toolbox', 'turns.jsonl');
  await expect
    .poll(() => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').length : 0))
    .toBe(4);
  const events = readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .map((l) => record(parse(l)));
  expect(events.map((e) => e['event'])).toEqual(['turnStart', 'turnEnd', 'turnStart', 'turnEnd']);
  expect(events[0]).toMatchObject({ agent: 'kit', text: 'permission safe' });
  expect(events[1]).toMatchObject({ agent: 'kit', outcome: 'completed', reply: 'Ran echo safe.' });

  // Its slash commands are offered for every agent, under "Mods".
  await phone.testId('composer-slash').click();
  const palette = phone.testId('slash-palette');
  const group = palette.locator('[data-testid="slash-group"][data-source="mod"]');
  await expect(group.getByTestId('slash-item').filter({ hasText: 'shout' })).toHaveCount(1);
  await expect(group.getByTestId('slash-item').filter({ hasText: 'turns' })).toHaveCount(1);
  await shot(phone, 'mods-slash');
  await phone.page.keyboard.press('Escape');

  // A command that sends: you see what you typed, the agent gets what it made of it.
  await send(phone, '/shout hello there');
  await waitTurn(phone, 3);
  await expect(phone.testId('chat-item-user').last()).toHaveText('/shout hello there');
  await expect(lastText(phone)).toHaveText('You said: HELLO THERE');
  // A command that answers in the chat itself: no turn.
  await send(phone, '/turns');
  await expect(phone.testId('chat-item-notice').last()).toContainText('3 turns ended since wandr started.');
  await expect(phone.testId('chat-item-turn')).toHaveCount(3);

  // Its tool server is given to every agent that takes them: the kit agent…
  await send(phone, 'tools please');
  await waitTurn(phone, 4);
  await expect(lastText(phone)).toContainText('notes (notes-mcp)');
  // …and Claude Code, in its --mcp-config.
  await newChat(phone, 'claude', { folder: daemon.folder('with-tools') });
  await send(phone, 'hello claude');
  await waitTurn(phone, 1);
  const args = daemon.agentArgs('with-tools').flat();
  const config = args[args.indexOf('--mcp-config') + 1] ?? '{}';
  const servers = record(record(parse(config))['mcpServers']);
  expect(record(servers['notes'])).toMatchObject({ command: 'notes-mcp', args: ['--stdio'] });
  expect(servers['wandr']).toBeDefined();
});

test('a theme mod restyles the app on every device, and stops when switched off', async ({
  phone,
  daemon,
  newPhone,
}) => {
  const before = await ink(phone);
  await install(daemon, 'midnight-theme');
  await expect.poll(() => ink(phone)).toBe(await midnightInk(phone));
  // On screen: the send button is ink.
  await phone.testId('composer-input').fill('violet');
  await expect(phone.testId('composer-send')).toHaveCSS(
    'background-color',
    (await midnightInk(phone)) === '#6d28d9' ? 'rgb(109, 40, 217)' : 'rgb(167, 139, 250)',
  );
  await shot(phone, 'mods-theme');

  // Another device, in dark mode, gets it as it opens.
  const other = await newPhone();
  await other.page.emulateMedia({ colorScheme: 'dark' });
  await other.pair();
  await expect.poll(() => ink(other)).toBe('#a78bfa');
  await shot(other, 'mods-theme-dark');

  const r = await daemon.cli('mod', 'disable', 'midnight-theme');
  expect(r.out).toContain('midnight-theme is off');
  await expect.poll(() => ink(phone)).toBe(before);
  await expect(phone.page.locator('link[data-mod-theme]')).toHaveCount(0);
  await daemon.cli('mod', 'enable', 'midnight-theme');
  await expect.poll(() => ink(other)).toBe('#a78bfa');
  await daemon.cli('mod', 'remove', 'midnight-theme');
  await expect.poll(() => ink(other)).not.toBe('#a78bfa');
});

test('wandr mod: add from a folder and a git URL, list, disable, enable, remove, new', async ({
  phone,
  daemon,
}) => {
  // Not a mod wandr can load: refused, with why, and nothing installed.
  const bad = await daemon.cli('mod', 'add', join(MODS, 'broken-manifest'), '--yes');
  expect(bad.code).toBe(1);
  expect(bad.out).toContain('"theme" names missing.css');
  const future = await daemon.cli('mod', 'add', join(MODS, 'future-api'), '--yes');
  expect(future.code).toBe(1);
  expect(future.out).toContain('needs mod API ^2');
  // Not asked (no terminal): it says how to add it anyway.
  const unasked = await daemon.cli('mod', 'add', join(MODS, 'acme-acp'));
  expect(unasked.code).toBe(1);
  expect(unasked.out).toContain('--yes');

  // From a git repository (cloned, --depth 1).
  const repo = join(daemon.root, 'git-mod');
  mkdirSync(repo, { recursive: true });
  writeFileSync(
    join(repo, 'mod.json'),
    JSON.stringify({
      id: 'git-theme',
      name: 'Git Theme',
      version: '0.0.1',
      api: '>=1.0.0 <2',
      theme: 'theme.css',
    }),
  );
  writeFileSync(join(repo, 'theme.css'), ':root[data-theme] { --label-3: #888; }\n');
  const git = (...args: string[]): void => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      cwd: repo,
    });
    expect(r.status, r.stderr.toString()).toBe(0);
  };
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'a theme');
  const cloned = await daemon.cli('mod', 'add', `file://${repo}`, '--yes');
  expect(cloned.code, cloned.out).toBe(0);
  expect(cloned.out).toContain('Added Git Theme');

  // From a folder.
  await install(daemon, 'kit-echo');
  const list = await daemon.cli('mod', 'list');
  expect(list.out).toMatch(/git-theme\s+Git Theme 0\.0\.1\s+on/);
  expect(list.out).toContain('agents: Kit Echo');

  await openMods(phone);
  await expect(modRow(phone, 'git-theme')).toHaveAttribute('data-state', 'running');
  await closeComputer(phone);
  await closeSidebar(phone);

  // Off: its harness is gone; on: back.
  expect((await daemon.cli('mod', 'disable', 'kit-echo')).out).toContain('kit-echo is off');
  await offered(phone, 'kit', false);
  expect((await daemon.cli('mod', 'enable', 'kit-echo')).out).toContain('kit-echo is on');
  await offered(phone, 'kit');

  // Remove keeps what it saved, unless --purge.
  const data = join(daemon.home, 'mod-data', 'kit-echo');
  mkdirSync(data, { recursive: true });
  writeFileSync(join(data, 'keep.json'), '[]');
  const removed = await daemon.cli('mod', 'remove', 'git-theme');
  expect(removed.out).toContain('Removed git-theme.');
  const kept = await daemon.cli('mod', 'remove', 'kit-echo');
  expect(kept.out).toContain('What it saved is kept');
  expect(existsSync(join(data, 'keep.json'))).toBe(true);
  await install(daemon, 'kit-echo');
  await daemon.cli('mod', 'remove', 'kit-echo', '--purge');
  expect(existsSync(data)).toBe(false);
  expect((await daemon.cli('mod', 'list')).out).not.toContain('git-theme');

  // A new mod: made, installed and running; its command works in a chat.
  const made = await daemon.cli('mod', 'new', 'hello-mod');
  expect(made.code, made.out).toBe(0);
  expect(made.out).toContain('It is installed and on.');
  for (const f of ['mod.json', 'daemon.ts', 'wandr-mod-api.ts', 'tsconfig.json'])
    expect(existsSync(join(daemon.home, 'mods', 'hello-mod', f))).toBe(true);
  await install(daemon, 'kit-echo');
  await offered(phone, 'kit');
  await newChat(phone, 'kit');
  await send(phone, '/hello-mod Ada');
  await waitTurn(phone, 1);
  await expect(lastText(phone)).toHaveText('You said: Say hello to Ada, in one short sentence.');
  await daemon.cli('mod', 'remove', 'hello-mod', '--purge');
});

test('broken mods are switched off with the reason; wandr and the other mods carry on', async ({
  phone,
  daemon,
}) => {
  await install(daemon, 'kit-echo');
  // Put in place by hand (the CLI refuses some of them): wandr must start all the same.
  for (const m of ['broken-manifest', 'future-api', 'activate-throws', 'hook-throws'])
    cpSync(join(MODS, m), join(daemon.home, 'mods', m), { recursive: true });
  phone.allowConsole(/WebSocket connection to .* failed/);
  await daemon.restart();
  await expect(phone.testId('conn-state')).toHaveAttribute('data-status', 'open', { timeout: 20_000 });

  // The other mods work: a chat with the kit agent, whose turn the faulty hook hears.
  await newChat(phone, 'kit');
  await send(phone, 'still here?');
  await waitTurn(phone, 1);
  await expect(lastText(phone)).toHaveText('You said: still here?');
  // Its turnEnd hook threw: counted on that mod, with what it said.
  await expect
    .poll(async () => (await daemon.cli('mod', 'list')).out)
    .toContain('1 error: turnEnd: the turnEnd hook failed on purpose');
  // A command that throws: an error in the chat, nothing sent.
  await send(phone, '/oops');
  await expect(phone.testId('chat-item-notice').last()).toContainText(
    '/oops failed: this command always fails',
  );
  // What a failed activate() had added is gone again.
  await phone.testId('composer-slash').click();
  await expect(
    phone.testId('slash-palette').getByTestId('slash-item').filter({ hasText: 'oops' }),
  ).toHaveCount(1);
  await expect(
    phone.testId('slash-palette').getByTestId('slash-item').filter({ hasText: 'never-added' }),
  ).toHaveCount(0);
  await phone.page.keyboard.press('Escape');

  await openMods(phone);
  await expect(modRow(phone, 'broken-manifest')).toHaveAttribute('data-state', 'failed');
  await expect(modRow(phone, 'broken-manifest').getByTestId('mod-error')).toContainText('missing.css');
  await expect(modRow(phone, 'future-api').getByTestId('mod-error')).toContainText('needs mod API ^2');
  await expect(modRow(phone, 'activate-throws').getByTestId('mod-error')).toContainText(
    'activate failed on purpose',
  );
  await expect(modRow(phone, 'hook-throws')).toHaveAttribute('data-state', 'running');
  await expect(modRow(phone, 'hook-throws').getByTestId('mod-errors')).toHaveText(
    '2 errors: /oops: this command always fails',
  );
  await expect(modRow(phone, 'kit-echo')).toHaveAttribute('data-state', 'running');
  // The theme of a mod that failed is not applied.
  await expect(phone.page.locator('link[data-mod-theme]')).toHaveCount(0);
  await shot(phone, 'mods-settings-failed');

  // The CLI says the same.
  const list = await daemon.cli('mod', 'list');
  expect(list.out).toContain('activate failed on purpose');
  expect(list.out).toMatch(/hook-throws\s+Faulty Hook 1\.0\.0\s+on/);
  await closeComputer(phone);
  for (const m of ['broken-manifest', 'future-api', 'activate-throws', 'hook-throws'])
    expect((await daemon.cli('mod', 'remove', m, '--purge')).code).toBe(0);
});

test.describe('Settings: mods on a phone and on a computer', () => {
  test('the phone sees the mods; only this computer switches them', async ({ phone, newPhone, daemon }) => {
    await install(daemon, 'kit-echo');
    await install(daemon, 'toolbox');
    await install(daemon, 'midnight-theme');
    await install(daemon, 'acme-acp');

    // This computer (a loopback connection): switches.
    await openMods(phone);
    const toolbox = modRow(phone, 'toolbox');
    await expect(toolbox.getByTestId('mod-adds')).toContainText('/shout');
    await expect(toolbox.getByTestId('mod-adds')).toContainText('Approvals');
    await expect(modRow(phone, 'kit-echo').getByTestId('mod-adds')).toContainText('Kit Echo');
    await expect(modRow(phone, 'midnight-theme').getByTestId('mod-adds')).toContainText('Theme');
    await toolbox.getByTestId('mod-toggle').click();
    await expect(toolbox).toHaveAttribute('data-state', 'off');
    await expect(toolbox.getByTestId('mod-toggle')).not.toBeChecked();
    await toolbox.getByTestId('mod-toggle').click();
    await expect(toolbox).toHaveAttribute('data-state', 'running');
    // The theme off, for the pictures: wandr's own look.
    await modRow(phone, 'midnight-theme').getByTestId('mod-toggle').click();
    await expect(modRow(phone, 'midnight-theme')).toHaveAttribute('data-state', 'off');
    await expect(phone.page.locator('link[data-mod-theme]')).toHaveCount(0);
    await phone.testId('settings-mods').evaluate((el) => el.scrollIntoView({ block: 'start' }));
    await shot(phone, 'mods-settings-phone-light');
    await phone.page.emulateMedia({ colorScheme: 'dark' });
    await shot(phone, 'mods-settings-phone-dark');

    // A phone through a proxy (as over Tailscale or a tunnel): the list, but no switches.
    const remote = await newPhone();
    await remote.context.setExtraHTTPHeaders({
      'x-forwarded-for': '100.64.0.7',
      'x-forwarded-proto': 'https',
    });
    await remote.pair();
    await openMods(remote);
    await expect(modRow(remote, 'toolbox')).toHaveAttribute('data-state', 'running');
    await expect(remote.testId('mod-toggle')).toHaveCount(0);
    await expect(modRow(remote, 'toolbox').getByTestId('mod-state')).toHaveText('On');
    await expect(remote.testId('mods-note')).toContainText('on the computer itself');
    await shot(remote, 'mods-settings-remote');

    // Nor can it switch one through the protocol.
    const ws = await WsClient.connect(daemon, await daemon.pairToken(), {
      'x-forwarded-for': '100.64.0.8',
      'x-forwarded-proto': 'https',
    });
    const refused = await ws.rpc({ t: 'mods.enable', id: 'm1', mod: 'toolbox', enabled: false });
    expect(refused['ok']).toBe(false);
    expect(String(refused['error'])).toContain('on the computer itself');
    const listed = record((await ws.rpc({ t: 'mods.list', id: 'm2' }))['data']);
    expect(listed['canManage']).toBe(false);
    ws.close();
    await expect(modRow(phone, 'toolbox')).toHaveAttribute('data-state', 'running');
  });

  test.describe('on a computer', () => {
    test.use({ phoneOptions: { ...DESKTOP, deviceScaleFactor: 2 } });

    test('the list, light and dark', async ({ phone, daemon }) => {
      for (const m of ['kit-echo', 'toolbox', 'midnight-theme', 'acme-acp']) await install(daemon, m);
      cpSync(join(MODS, 'activate-throws'), join(daemon.home, 'mods', 'activate-throws'), {
        recursive: true,
      });
      // Picked up when the CLI next changes something.
      await daemon.cli('mod', 'disable', 'acme-acp');
      await daemon.cli('mod', 'disable', 'midnight-theme');
      await openMods(phone);
      await phone.testId('settings-mods').evaluate((el) => el.scrollIntoView({ block: 'start' }));
      await expect(modRow(phone, 'activate-throws')).toHaveAttribute('data-state', 'failed');
      await expect(modRow(phone, 'acme-acp')).toHaveAttribute('data-state', 'off');
      await shot(phone, 'mods-settings-desktop-light');
      await phone.page.emulateMedia({ colorScheme: 'dark' });
      await shot(phone, 'mods-settings-desktop-dark');
      await daemon.cli('mod', 'remove', 'activate-throws');
      await daemon.cli('mod', 'enable', 'acme-acp');
    });
  });
});

test('agents.json keeps working next to mods; a mod cannot take its id', async ({ phone, daemon }) => {
  for (const m of ['broken-manifest', 'future-api', 'activate-throws', 'hook-throws', 'midnight-theme'])
    rmSync(join(daemon.home, 'mods', m), { recursive: true, force: true });
  await install(daemon, 'acme-acp');
  writeFileSync(
    join(daemon.home, 'agents.json'),
    JSON.stringify({
      agents: [{ id: 'acme', name: 'Acme From agents.json', command: join(FAKES, 'fake-acp.mjs') }],
    }),
  );
  phone.allowConsole(/WebSocket connection to .* failed/);
  await daemon.restart();
  await expect(phone.testId('conn-state')).toHaveAttribute('data-status', 'open', { timeout: 20_000 });
  await newChat(phone, 'acme');
  await expect(phone.testId('composer-input')).toHaveAttribute(
    'placeholder',
    'Message Acme From agents.json',
  );
  await send(phone, 'hello json');
  await waitTurn(phone, 1);
  await openMods(phone);
  await expect(modRow(phone, 'acme-acp').getByTestId('mod-error')).toContainText(
    'harness "acme" is already Acme From agents.json\'s id',
  );
  rmSync(join(daemon.home, 'agents.json'));
});
