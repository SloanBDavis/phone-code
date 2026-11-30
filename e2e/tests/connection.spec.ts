/**
 * What the app does when the link to the computer is not what it seems: a computer
 * that never answers, frames that go nowhere, answers that get lost, a page nobody
 * looks at. The test sits between the app and the daemon (Playwright's websocket
 * routing) and drops, changes or cuts what passes.
 */
import type { WebSocketRoute } from '@playwright/test';
import { expect, test, type Phone } from '../lib/fixtures.ts';
import { isRecord, parse, record } from '../lib/json.ts';
import { lastText, newChat, openChat, openSidebar, row, send, startChat, waitTurn } from '../lib/ui.ts';

const LONG = `Here is a long answer: ${Array.from({ length: 100 }, (_, i) => `word${i + 1}`).join(' ')}.`;

interface Link {
  /** Nobody answers: sockets open and stay silent. */
  dead: boolean;
  /** A frame from the app: what to pass on to the daemon, or null to drop it. */
  out: (frame: string) => string | null;
  /** A frame from the daemon: what to pass on to the app, or null to drop it. */
  back: (frame: string) => string | null;
  /** Every frame the app sent (dropped ones too), parsed. */
  sent: Array<Record<string, unknown>>;
  /** Cuts the connection, as a network that went away would. */
  cut: () => void;
}

/** Puts the test on the phone's link to the daemon (the page is loaded again, onto it). */
async function tap(phone: Phone): Promise<Link> {
  let page: WebSocketRoute | undefined;
  const link: Link = {
    dead: false,
    out: (f) => f,
    back: (f) => f,
    sent: [],
    cut: () => void page?.close(),
  };
  await phone.page.routeWebSocket(/\/ws$/, (ws) => {
    if (link.dead) return;
    page = ws;
    const server = ws.connectToServer();
    ws.onMessage((m) => {
      link.sent.push(record(parse(String(m))));
      const f = link.out(String(m));
      if (f !== null) server.send(f);
    });
    server.onMessage((m) => {
      const f = link.back(String(m));
      if (f !== null) ws.send(f);
    });
  });
  await phone.page.reload();
  await expect(phone.testId('conn-state')).toHaveAttribute('data-status', 'open');
  return link;
}

/** The page goes to the background (or comes back), as far as the app can tell. */
async function setHidden(phone: Phone, hidden: boolean): Promise<void> {
  await phone.page.evaluate((h) => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => h });
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => (h ? 'hidden' : 'visible'),
    });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

test('a computer that does not answer at launch says so, and Retry tries again', async ({ phone }) => {
  const id = await startChat(phone, 'claude', 'hello');
  await waitTurn(phone, 1);
  const link = await tap(phone);
  link.dead = true;
  await phone.page.reload();
  const state = phone.testId('conn-state');
  await expect(state).toHaveAttribute('data-status', 'connecting');
  await expect(phone.testId('away-note')).toHaveCount(0);
  // A few seconds in, it is no longer "connecting": it says what is wrong and offers to try again.
  await expect(state).toHaveAttribute('data-status', 'unreachable', { timeout: 10_000 });
  await expect(phone.testId('away-note')).toContainText('Could not reach');
  await openSidebar(phone);
  await expect(state).toContainText('Unreachable');
  await expect(phone.testId('sidebar-list')).toContainText(
    'It may be asleep, or wandr is not running on it.',
  );
  // Retry while still nobody answers: back to trying, then the same note.
  await phone.testId('conn-retry').click();
  await expect(state).toHaveAttribute('data-status', 'connecting');
  await expect(state).toHaveAttribute('data-status', 'unreachable', { timeout: 10_000 });
  // The computer is back.
  link.dead = false;
  await phone.testId('conn-retry').click();
  await expect(state).toHaveAttribute('data-status', 'open');
  await expect(phone.testId('conn-retry')).toHaveCount(0);
  await expect(phone.testId('screen-chat')).toHaveAttribute('data-session-id', id);
});

test('an app older than the wandr on the computer asks to be reloaded', async ({ phone }) => {
  const link = await tap(phone);
  // As a cached copy of the app would: it greets with a protocol version the daemon no longer speaks.
  link.out = (f) => (f.includes('"t":"hello"') ? f.replace(/"v":\d+/, '"v":0') : f);
  await phone.page.reload();
  await openSidebar(phone);
  const state = phone.testId('conn-state');
  await expect(state).toHaveAttribute('data-status', 'outdated');
  await expect(state).toContainText('Outdated');
  await expect(phone.testId('conn-retry')).toHaveText('Reload');
  // It does not keep knocking with the same greeting.
  const hellos = link.sent.filter((m) => m['t'] === 'hello').length;
  await phone.page.waitForTimeout(1500);
  expect(link.sent.filter((m) => m['t'] === 'hello').length).toBe(hellos);
  link.out = (f) => f;
  await phone.testId('conn-retry').click();
  await expect(state).toHaveAttribute('data-status', 'open');
});

test('a hidden page stops watching its chat, and catches up when it is back', async ({ phone }) => {
  const id = await startChat(phone, 'claude', 'hello');
  await waitTurn(phone, 1);
  await send(phone, 'something long');
  await expect(lastText(phone)).toContainText('word3');
  await setHidden(phone, true);
  // Nobody is watching now: the daemon marks what happens as unread (and would notify).
  await expect(row(phone, id).getByTestId('session-unread')).toHaveCount(1);
  await expect(row(phone, id)).toHaveAttribute('data-status', 'idle', { timeout: 20_000 });
  await expect(phone.testId('chat-item-turn')).toHaveCount(1);
  await expect(lastText(phone)).not.toContainText('word100');
  // Back on screen: only what was missed arrives, once.
  await setHidden(phone, false);
  await waitTurn(phone, 2);
  await expect(lastText(phone)).toHaveText(LONG);
  await expect(phone.testId('chat-item-user')).toHaveCount(2);
  await expect(phone.testId('chat-item-text')).toHaveCount(2);
  await expect(row(phone, id).getByTestId('session-unread')).toHaveCount(0);
});

test('an approval that went into a dead connection is given again when it is back', async ({
  phone,
  newPhone,
}) => {
  const link = await tap(phone);
  const id = await startChat(phone, 'claude', 'please run tests');
  const perm = phone.testId('chat-item-permission');
  await expect(perm).toHaveAttribute('data-status', 'pending');
  const watcher = await newPhone();
  await watcher.pair();
  await openChat(watcher, id);
  const seen = watcher.testId('chat-item-permission');
  await expect(seen).toHaveAttribute('data-status', 'pending');

  // The link dies without the app knowing: what it sends goes nowhere.
  link.out = () => null;
  await perm.getByTestId('permission-allow').click();
  await expect(perm).toHaveAttribute('data-status', 'allowed');
  await watcher.page.waitForTimeout(600);
  await expect(seen).toHaveAttribute('data-status', 'pending');

  // The app reconnects: the agent gets the answer after all.
  link.out = (f) => f;
  link.cut();
  await expect(seen).toHaveAttribute('data-status', 'allowed');
  await waitTurn(watcher, 1);
  await waitTurn(phone, 1);
  await expect(phone.testId('chat-item-permission')).toHaveAttribute('data-status', 'allowed');
});

test('a message whose acknowledgement is lost does not stay behind as a pending bubble', async ({
  phone,
}) => {
  const link = await tap(phone);
  await startChat(phone, 'claude', 'hello');
  await waitTurn(phone, 1);
  link.back = (f) => (f.includes('"t":"res"') ? null : f);
  await send(phone, 'hello again');
  await waitTurn(phone, 2);
  await expect(phone.testId('chat-item-user')).toHaveCount(2);
  await expect(phone.testId('chat-item-pending')).toHaveCount(0);
});

test('Retry sends the same message under the same key, with its files', async ({ phone }) => {
  test.setTimeout(90_000);
  const link = await tap(phone);
  await startChat(phone, 'claude', 'hello');
  await waitTurn(phone, 1);
  // The message never reaches the daemon: after its time, the bubble says so.
  link.out = (f) => (f.includes('"t":"chat.send"') ? null : f);
  await phone
    .testId('composer-file')
    .setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('remember the milk\n') });
  await expect(phone.testId('composer-att')).toHaveCount(1);
  await send(phone, 'read my notes');
  const pending = phone.testId('chat-item-pending');
  await expect(pending).toHaveAttribute('data-status', 'sending');
  await expect(pending).toHaveAttribute('data-status', 'failed', { timeout: 30_000 });

  link.out = (f) => f;
  await pending.locator('.bubble-retry').click();
  await waitTurn(phone, 2);
  await expect(pending).toHaveCount(0);
  await expect(phone.testId('chat-item-user')).toHaveCount(2);
  const sends = link.sent.filter((m) => m['t'] === 'chat.send' && m['text'] === 'read my notes');
  expect(sends).toHaveLength(2);
  expect(sends[0]?.['key']).toMatch(/.+/);
  expect(sends[1]?.['key']).toBe(sends[0]?.['key']);
  for (const s of sends) expect(s['attachments']).toEqual([expect.objectContaining({ name: 'notes.txt' })]);
});

test('opening the agent picker asks the computer what it has now', async ({ phone }) => {
  const link = await tap(phone);
  await newChat(phone, 'claude');
  // An agent that is not set up, as the computer said when the app connected.
  await phone.testId('composer-harness').click();
  const missing = phone.testId('harness-menu').locator('.dim').first();
  const testid = (await missing.getAttribute('data-testid')) ?? '';
  const agent = testid.replace('harness-', '');
  expect(agent).not.toBe('');
  await phone.page.keyboard.press('Escape');
  await expect(phone.testId('harness-menu')).toBeHidden();

  // It has been installed since: the computer's answer to `host.info` says so.
  link.back = (f) => {
    const m = record(parse(f));
    const data = m['data'];
    if (m['t'] !== 'res' || !isRecord(data) || !Array.isArray(data['agentCatalog'])) return f;
    for (const a of data['agentCatalog']) {
      if (!isRecord(a) || a['id'] !== agent) continue;
      a['available'] = true;
      delete a['setupHint'];
    }
    return JSON.stringify(m);
  };
  const asked = link.sent.filter((m) => m['t'] === 'host.info').length;
  await phone.testId('composer-harness').click();
  await expect.poll(() => link.sent.filter((m) => m['t'] === 'host.info').length).toBe(asked + 1);
  await phone.page.keyboard.press('Escape');
  await expect(phone.testId('harness-menu')).toBeHidden();
  await phone.testId('composer-harness').click();
  await expect(phone.testId(testid)).toBeVisible();
  await expect(phone.testId(testid)).not.toHaveClass(/\bdim\b/);
});

test('Stop pressed while disconnected says so, and does not stop a later turn', async ({ phone }) => {
  await startChat(phone, 'claude', 'hello');
  await waitTurn(phone, 1);
  await send(phone, 'something long');
  await expect(phone.testId('composer-stop')).toBeVisible();
  await phone.goOffline();
  await phone.testId('composer-stop').click();
  await expect(phone.testId('toast')).toContainText('Not connected');
  await phone.goOnline();
  await waitTurn(phone, 2, 'completed');
  await expect(lastText(phone)).toHaveText(LONG);
});

test('what is typed while a new chat is being created stays in its message box', async ({ phone }) => {
  await newChat(phone, 'claude');
  await phone.goOffline();
  await send(phone, 'hello from the tunnel');
  await expect(phone.testId('chat-item-pending')).toHaveAttribute('data-status', 'sending');
  await phone.testId('composer-input').fill('and one more thing');
  await phone.goOnline();
  await waitTurn(phone, 1);
  await expect(phone.testId('screen-chat')).toHaveAttribute('data-session-id', /.+/);
  await expect(phone.testId('composer-input')).toHaveValue('and one more thing');
  // It is this chat's draft now, not the next new chat's.
  const drafts = await phone.page.evaluate(() => ({
    fresh: localStorage.getItem('pc.draft.new'),
    all: Object.keys(localStorage).filter((k) => k.startsWith('pc.draft.')).length,
  }));
  expect(drafts).toEqual({ fresh: null, all: 1 });
});
