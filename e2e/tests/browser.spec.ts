/**
 * The new chat screen's quick picks (an agent, a terminal, a browser), the
 * browser panel (a local server through the preview proxy, a site that refuses
 * being framed), and tiles put away and brought back from the sidebar.
 */
import { createServer, type Server } from 'node:http';
import { DESKTOP, expect, test, type Phone } from '../lib/fixtures.ts';
import { record, str } from '../lib/json.ts';
import { call } from '../lib/protocol.ts';
import { closeSidebar, openSidebar, pickFolder, row, send, shot, startNewChat, waitTurn } from '../lib/ui.ts';
import { WsClient } from '../lib/ws.ts';

const page = (title: string, body = ''): string =>
  `<!doctype html><title>${title}</title><body style="font:16px system-ui"><h1 id="title">${title}</h1>${body}</body>`;

/** A server for these tests on `host`, its pages by path; answers with its port. */
async function serve(
  host: string,
  pages: Record<string, { body: string; headers?: Record<string, string> }>,
): Promise<{ port: number; server: Server }> {
  const server = createServer((req, res) => {
    const p = pages[new URL(req.url ?? '/', 'http://x').pathname];
    if (p === undefined) {
      res.writeHead(404).end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...p.headers }).end(p.body);
  });
  await new Promise<void>((ok) => server.listen(0, host, ok));
  const addr = server.address();
  return { port: typeof addr === 'object' && addr !== null ? addr.port : 0, server };
}

async function bothThemes(phone: Phone, name: string): Promise<void> {
  await phone.page.emulateMedia({ colorScheme: 'light' });
  await shot(phone, `${name}-light`);
  await phone.page.emulateMedia({ colorScheme: 'dark' });
  await shot(phone, `${name}-dark`);
  await phone.page.emulateMedia({ colorScheme: 'light' });
}

const picks = (phone: Phone): ReturnType<Phone['testId']> => phone.testId('quick-pick');
const pick = (phone: Phone, id: string): ReturnType<Phone['page']['locator']> =>
  phone.page.locator(`[data-testid="quick-pick"][data-pick="${id}"]`);

test('new chat: the agents used last, a terminal and a browser, a tap each', async ({ phone }) => {
  await expect(phone.testId('quick-picks')).toBeVisible();
  // The agent this chat is set to is checked; Terminal and Browser close the list.
  const current = await phone.testId('composer-harness').getAttribute('data-harness');
  await expect(pick(phone, current ?? '')).toHaveAttribute('data-current', 'true');
  await expect(picks(phone).nth(-2)).toHaveAttribute('data-pick', 'terminal');
  await expect(picks(phone).nth(-1)).toHaveAttribute('data-pick', 'browser');
  await bothThemes(phone, 'quick-picks-phone');

  // Another agent: this chat is set to it, as with the chip, and the message box has the keyboard.
  await pick(phone, 'codex').click();
  await expect(phone.testId('composer-harness')).toHaveAttribute('data-harness', 'codex');
  await expect(pick(phone, 'codex')).toHaveAttribute('data-current', 'true');
  await expect(phone.testId('composer-input')).toBeFocused();
  await expect(phone.testId('new-chat-empty')).toContainText('Codex');

  // A chat started with it puts it first next time.
  await send(phone, 'hello');
  await waitTurn(phone, 1);
  await startNewChat(phone);
  await expect(picks(phone).first()).toHaveAttribute('data-pick', 'codex');

  // Arrow keys move between the picks.
  await picks(phone).first().focus();
  await phone.page.keyboard.press('End');
  await expect(pick(phone, 'browser')).toBeFocused();
  await phone.page.keyboard.press('ArrowUp');
  await expect(pick(phone, 'terminal')).toBeFocused();

  // Terminal: a shell in the folder the new chat is set to.
  await pickFolder(phone, 'project');
  await pick(phone, 'terminal').click();
  await expect(phone.testId('screen-terminal')).toBeVisible();
  await expect(phone.testId('term-title')).toContainText('~/project');

  // Browser: a blank panel that asks for an address.
  await startNewChat(phone);
  await pick(phone, 'browser').click();
  const screen = phone.testId('screen-browser');
  await expect(screen).toHaveAttribute('data-state', 'blank');
  await expect(phone.testId('browser-address')).toBeFocused();
  await openSidebar(phone);
  const id = (await screen.getAttribute('data-session-id')) ?? '';
  await expect(row(phone, id)).toContainText('Browser');
});

test('browser: a local server through the preview proxy, a site that refuses frames', async ({ phone }) => {
  const local = await serve('127.0.0.1', {
    '/': { body: page('Local page', '<a id="about" href="/about">About</a>') },
    '/about': { body: page('About page') },
  });
  // Not this computer's localhost: a site of its own, loaded in a frame as it is.
  const site = await serve('127.0.0.2', {
    '/framable': { body: page('Framable site') },
    '/denied': { body: page('Denied site'), headers: { 'x-frame-options': 'DENY' } },
  });
  try {
    await startNewChat(phone);
    await pick(phone, 'browser').click();
    const address = phone.testId('browser-address');
    const screen = phone.testId('screen-browser');
    const frame = phone.page.frameLocator('[data-testid="browser-frame"]');

    // A bare port: the server on this computer, through the previews' origin.
    await address.fill(String(local.port));
    await address.press('Enter');
    await expect(frame.locator('#title')).toHaveText('Local page');
    await expect(screen).toHaveAttribute('data-state', 'frame');
    const src = await phone.testId('browser-frame').getAttribute('src');
    expect(new URL(src ?? '').pathname).toBe(`/p/${local.port}/`);
    await expect(address).toHaveValue(`localhost:${local.port}`);
    await expect(phone.testId('browser-back')).toBeDisabled();
    await bothThemes(phone, 'browser-local-phone');

    // The page moves on: the address follows, and back and forward walk it.
    await frame.locator('#about').click();
    await expect(frame.locator('#title')).toHaveText('About page');
    await expect(address).toHaveValue(`localhost:${local.port}/about`);
    await phone.testId('browser-back').click();
    await expect(frame.locator('#title')).toHaveText('Local page');
    await expect(address).toHaveValue(`localhost:${local.port}`);
    await expect(phone.testId('browser-forward')).toBeEnabled();
    await phone.testId('browser-forward').click();
    await expect(frame.locator('#title')).toHaveText('About page');

    // It keeps its address: listed under it, and there again after a reload.
    const id = (await screen.getAttribute('data-session-id')) ?? '';
    await phone.page.reload();
    await expect(frame.locator('#title')).toHaveText('About page');
    await openSidebar(phone);
    await expect(row(phone, id)).toContainText(`localhost:${local.port}`);
    await closeSidebar(phone);

    // A site that allows frames shows in one.
    await address.fill(`127.0.0.2:${site.port}/framable`);
    await address.press('Enter');
    await expect(frame.locator('#title')).toHaveText('Framable site');
    expect(await phone.testId('browser-frame').getAttribute('src')).toBe(
      `http://127.0.0.2:${site.port}/framable`,
    );

    // One that refuses says so, with the way to see it, instead of an empty frame.
    await address.fill(`http://127.0.0.2:${site.port}/denied`);
    await address.press('Enter');
    const card = phone.testId('browser-refused');
    await expect(card).toContainText(`127.0.0.2:${site.port} doesn’t allow being shown inside wandr`);
    await expect(phone.testId('browser-frame')).toHaveCount(0);
    await expect(card.getByTestId('browser-open-outside')).toBeVisible();
    await bothThemes(phone, 'browser-refused-phone');

    // Not an address: nothing changes.
    await address.fill('not an address');
    await address.press('Enter');
    await expect(phone.page.getByText('Type a port, like 5173, or a web address')).toBeVisible();
    await expect(card).toBeVisible();
  } finally {
    local.server.close();
    site.server.close();
  }
});

test.describe('on a computer', () => {
  test.use({ phoneOptions: DESKTOP });

  test('new chat and browser at desktop width', async ({ phone }) => {
    const local = await serve('127.0.0.1', { '/': { body: page('Local page') } });
    try {
      await expect(phone.testId('quick-picks')).toBeVisible();
      await bothThemes(phone, 'quick-picks-desktop');
      await pick(phone, 'browser').click();
      await expect(phone.testId('screen-browser')).toHaveAttribute('data-state', 'blank');
      await bothThemes(phone, 'browser-blank-desktop');
      await phone.testId('browser-address').fill(`localhost:${local.port}`);
      await phone.testId('browser-address').press('Enter');
      await expect(phone.page.frameLocator('[data-testid="browser-frame"]').locator('#title')).toHaveText(
        'Local page',
      );
      await bothThemes(phone, 'browser-local-desktop');
    } finally {
      local.server.close();
    }
  });

  test('tiles put away when a chat is opened alone, and back from the sidebar with their sizes', async ({
    phone,
    daemon,
  }) => {
    const ws = await WsClient.connect(daemon, await daemon.pairToken());
    const tag = Date.now().toString(36);
    const ids: string[] = [];
    for (const name of ['Alpha', 'Beta', 'Gamma']) {
      // oxlint-disable-next-line no-await-in-loop -- in order, so the sidebar lists them the same way every time
      const info = record(
        await call(ws, { t: 'session.create', params: { kind: 'browser', title: `${name} ${tag}` } }),
      );
      ids.push(str(info, 'id'));
    }
    const [alpha = '', beta = '', gamma = ''] = ids;
    const panes = phone.testId('pane');
    const mark = (id: string): ReturnType<Phone['page']['locator']> =>
      row(phone, id).getByTestId('session-split-mark');
    const widths = async (): Promise<number[]> =>
      Promise.all([0, 1].map(async (i) => Math.round((await panes.nth(i).boundingBox())?.width ?? 0)));
    const shows = (i: number, id: string): ReturnType<Phone['page']['locator']> =>
      panes.nth(i).locator(`[data-session-id="${id}"]`);

    // Alpha and Beta side by side, the line between them moved.
    await row(phone, alpha).click();
    await row(phone, beta).click({ modifiers: ['ControlOrMeta'] });
    await expect(panes).toHaveCount(2);
    const line = await phone.testId('tile-divider').boundingBox();
    if (line === null) throw new Error('no divider');
    await phone.page.mouse.move(line.x + line.width / 2, 400);
    await phone.page.mouse.down();
    await phone.page.mouse.move(line.x + line.width / 2 + 120, 400, { steps: 6 });
    await phone.page.mouse.up();
    const sized = await widths();
    expect(sized[0]).toBeGreaterThan(sized[1] ?? 0);

    // Gamma from the sidebar: alone. Alpha and Beta are marked as the tiles put away.
    await row(phone, gamma).click();
    await expect(panes).toHaveCount(1);
    await expect(shows(0, gamma)).toBeVisible();
    await expect(mark(alpha)).toBeVisible();
    await expect(mark(beta)).toBeVisible();
    await expect(mark(gamma)).toHaveCount(0);
    await bothThemes(phone, 'split-put-away');

    // Beta brings both back, as they were, with Beta focused.
    await row(phone, beta).click();
    await expect(panes).toHaveCount(2);
    await expect(shows(0, alpha)).toBeVisible();
    await expect(shows(1, beta)).toBeVisible();
    await expect(panes.nth(1)).toHaveAttribute('data-focused', 'true');
    expect(await widths()).toEqual(sized);
    await expect(phone.testId('session-split-mark')).toHaveCount(0);
    await bothThemes(phone, 'split-restored');

    // A new chat gets the whole area too, from the button and from the keyboard; the tiles wait.
    await phone.testId('sidebar-new-chat').click();
    await expect(panes).toHaveCount(1);
    await expect(phone.testId('composer-input')).toBeVisible();
    await expect(mark(alpha)).toBeVisible();
    await expect(mark(beta)).toBeVisible();
    await row(phone, alpha).click();
    await expect(panes).toHaveCount(2);
    await phone.page.keyboard.press('ControlOrMeta+n');
    await expect(panes).toHaveCount(1);
    await expect(mark(beta)).toBeVisible();
    await row(phone, beta).click();
    await expect(panes).toHaveCount(2);
    expect(await widths()).toEqual(sized);

    // Put away again, and still there after a reload.
    await row(phone, gamma).click();
    await expect(panes).toHaveCount(1);
    await phone.page.reload();
    await expect(phone.testId('conn-state')).toHaveAttribute('data-status', 'open');
    await expect(mark(alpha)).toBeVisible();
    await row(phone, alpha).click();
    await expect(panes).toHaveCount(2);
    await expect(panes.nth(0)).toHaveAttribute('data-focused', 'true');
    expect(await widths()).toEqual(sized);

    // New tiles replace the ones put away.
    await row(phone, gamma).click();
    await expect(panes).toHaveCount(1);
    await row(phone, alpha).click({ modifiers: ['ControlOrMeta'] });
    await expect(panes).toHaveCount(2);
    await row(phone, beta).click();
    await expect(panes).toHaveCount(1);
    await expect(mark(gamma)).toBeVisible();
    await expect(mark(alpha)).toBeVisible();
    await expect(mark(beta)).toHaveCount(0);
  });
});
