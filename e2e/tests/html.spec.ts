/**
 * HTML from the agent: an ```html block shown as a page in a sandboxed frame, a few
 * harmless tags in its text (`<details>`, `<kbd>`, …), a page file it wrote previewed as
 * it is on disk, and none of it able to reach the app: its storage, its page, the daemon.
 * The agent is the scripted Claude fake (`say verbatim:`, `write page`).
 */
import { execFileSync } from 'node:child_process';
import { symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FrameLocator, Locator } from '@playwright/test';
import { Chat } from '../lib/chat.ts';
import { DESKTOP, expect, test, type Phone } from '../lib/fixtures.ts';
import { call, callFails } from '../lib/protocol.ts';
import { newChat, pickFolder, send, shot, startNewChat, waitTurn } from '../lib/ui.ts';

const fence = '```';

/** Has the fake say `markdown`, word for word, and waits for its turn to end. */
async function say(phone: Phone, markdown: string, turns = 1): Promise<void> {
  await send(phone, `say verbatim:\n${markdown}`);
  await waitTurn(phone, turns, 'completed', { folded: true });
}

/** A chart drawn by its script: proof that scripts run inside the frame. */
const CHART = `${fence}html
<!doctype html>
<html>
<head>
<style>
  body { font: 15px/1.4 system-ui, sans-serif; margin: 16px; color: #1d2433; }
  h2 { margin: 0 0 10px; font-size: 17px; }
  .bar { height: 22px; margin: 6px 0; border-radius: 6px; background: linear-gradient(90deg, #4f7cff, #8f6bff); color: #fff; padding-left: 8px; font-size: 13px; line-height: 22px; }
</style>
</head>
<body>
  <h2>Build times</h2>
  <div id="chart"></div>
  <p id="out">not yet</p>
  <script>
    const data = [['web', 62], ['daemon', 38], ['e2e', 90]];
    const chart = document.getElementById('chart');
    for (const [name, v] of data) {
      const bar = document.createElement('div');
      bar.className = 'bar';
      bar.style.width = v + '%';
      bar.textContent = name + ' ' + v + 's';
      chart.appendChild(bar);
    }
    document.getElementById('out').textContent = 'script ran: ' + data.length + ' bars';
  </script>
</body>
</html>
${fence}`;

const frameOf = (block: Locator): FrameLocator => block.frameLocator('iframe.page-frame');

test('an html block is a page: its script runs in a sandboxed frame sized to it, with Source, Open and Copy', async ({
  phone,
}) => {
  await newChat(phone, 'claude');
  await say(phone, `Here is the chart:\n\n${CHART}\n\nThe e2e suite is the slowest.`);
  const block = phone.page.locator('[data-page]');
  await expect(block).toHaveCount(1);
  const frame = block.locator('iframe.page-frame');
  await expect(frameOf(block).locator('#out')).toHaveText('script ran: 3 bars');
  await expect(frameOf(block).locator('.bar')).toHaveCount(3);
  // Scripts and nothing more: no same origin, no top navigation, no popups.
  await expect(frame).toHaveAttribute('sandbox', 'allow-scripts');
  // As tall as the page (within bounds), as wide as the message.
  await expect(frame).toHaveAttribute('data-sized', '1');
  const inner = await frameOf(block)
    .locator('html')
    .evaluate((el) => Math.ceil(el.getBoundingClientRect().height));
  const box = await frame.boundingBox();
  expect(Math.abs((box?.height ?? 0) - inner)).toBeLessThanOrEqual(2);
  const text = await phone.testId('chat-item-text').last().boundingBox();
  expect(Math.abs((box?.width ?? 0) - (text?.width ?? 0))).toBeLessThanOrEqual(2);
  await expect(block.locator('pre')).toBeHidden();
  await phone.page.emulateMedia({ colorScheme: 'light' });
  await shot(phone, 'html-page-light');
  await phone.page.emulateMedia({ colorScheme: 'dark' });
  await shot(phone, 'html-page-dark');
  await phone.page.emulateMedia({ colorScheme: 'light' });

  // Source shows what it was made from, and back to the page (which kept running).
  const source = block.locator('[data-page-source]');
  await source.click();
  await expect(source).toHaveText('Preview');
  await expect(block.locator('pre')).toContainText("getElementById('chart')");
  await expect(frame).toBeHidden();
  await source.click();
  await expect(frameOf(block).locator('#out')).toHaveText('script ran: 3 bars');

  // Copy: the source.
  await phone.context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await block.locator('[data-copy]').click();
  await expect(block.locator('[data-copy]')).toHaveText('Copied');
  expect(await phone.page.evaluate(() => navigator.clipboard.readText())).toContain('<h2>Build times</h2>');

  // Open: the page full screen, in the same kind of frame.
  await block.locator('[data-page-open]').click();
  const sheet = phone.testId('page-sheet');
  await expect(sheet).toBeVisible();
  await expect(sheet.locator('iframe.page-frame')).toHaveAttribute('sandbox', 'allow-scripts');
  await expect(sheet.frameLocator('iframe.page-frame').locator('#out')).toHaveText('script ran: 3 bars');
  await shot(phone, 'html-page-sheet');
  await phone.testId('page-sheet-close').click();
  await expect(sheet).toHaveCount(0);
});

test.describe('on a computer', () => {
  test.use({ phoneOptions: DESKTOP });

  test('the page is as wide as the message, in both themes', async ({ phone }) => {
    await newChat(phone, 'claude');
    await say(phone, `Here is the chart:\n\n${CHART}\n\nPress <kbd>Ctrl</kbd>+<kbd>R</kbd> to run it again.`);
    const block = phone.page.locator('[data-page]');
    await expect(frameOf(block).locator('#out')).toHaveText('script ran: 3 bars');
    await expect(block.locator('iframe.page-frame')).toHaveAttribute('data-sized', '1');
    const frame = await block.locator('iframe.page-frame').boundingBox();
    const text = await phone.testId('chat-item-text').last().boundingBox();
    expect(Math.abs((frame?.width ?? 0) - (text?.width ?? 0))).toBeLessThanOrEqual(2);
    await phone.page.emulateMedia({ colorScheme: 'light' });
    await shot(phone, 'html-page-desktop-light');
    await phone.page.emulateMedia({ colorScheme: 'dark' });
    await shot(phone, 'html-page-desktop-dark');
  });
});

test('a page is shown once its block is complete, and not reloaded while the rest is written', async ({
  phone,
}) => {
  await newChat(phone, 'claude');
  const page = `${fence}html\n<p id="n">x</p><script>document.getElementById('n').textContent = String(Math.random());</script>\n${fence}`;
  const rest = Array.from({ length: 260 }, (_, i) => `word${i}`).join(' ');
  await send(phone, `say verbatim:\nFirst the page.\n\n${page}\n\nThen ${rest} done.`);
  const text = phone.testId('chat-item-text').last();
  const block = text.locator('[data-page]');
  const n = frameOf(block).locator('#n');
  await expect(n).toHaveText(/^0\.\d+/);
  // Shown while the answer is still being written.
  await expect(text.locator('.md.streaming')).toHaveCount(1);
  const first = await n.textContent();
  await waitTurn(phone, 1, 'completed', { folded: true });
  await expect(text).toContainText('done.');
  expect(await n.textContent()).toBe(first);
});

test('inline HTML: details, kbd and friends are shown as tags, the rest as text, and an unclosed tag stays in its paragraph', async ({
  phone,
}) => {
  await newChat(phone, 'claude');
  await say(
    phone,
    [
      '<details>',
      '<summary>Why it <b>failed</b></summary>',
      '',
      'The cache was **stale**: H<sub>2</sub>O, x<sup>2</sup>, <mark>marked</mark>, <ins>in</ins>, <del>out</del>.',
      '',
      '</details>',
      '',
      'Press <kbd>Ctrl</kbd>+<kbd>C</kbd> to stop, <abbr title="Hypertext Markup Language" onclick="alert(1)">HTML</abbr> is fine, line<br>break.',
      '',
      'A <span style="color:red">span</span> and a <div class="x">div</div> stay text.',
      '',
      'This <s>strike never closes',
      '',
      'and this paragraph is not struck.',
    ].join('\n'),
  );
  const md = phone.testId('chat-item-text').last();
  const details = md.locator('details');
  await expect(details).toHaveCount(1);
  await expect(details.locator('summary')).toHaveText('Why it failed');
  await expect(details.locator('summary b')).toHaveText('failed');
  // Closed, the Markdown inside is hidden; a tap opens it.
  const inside = details.locator('strong', { hasText: 'stale' });
  await expect(inside).toBeHidden();
  await details.locator('summary').click();
  await expect(inside).toBeVisible();
  for (const tag of ['sub', 'sup', 'mark', 'ins', 'del']) await expect(details.locator(tag)).toHaveCount(1);
  await expect(md.locator('kbd')).toHaveText(['Ctrl', 'C']);
  // Only the attributes on the list: a title stays, a handler does not.
  const abbr = md.locator('abbr');
  await expect(abbr).toHaveAttribute('title', 'Hypertext Markup Language');
  expect(await abbr.evaluate((el) => el.getAttributeNames())).toEqual(['title']);
  await expect(md.locator('br')).toHaveCount(1);
  // Anything else is shown as the text it is.
  await expect(md.locator('span[style], div.x')).toHaveCount(0);
  await expect(md).toContainText('<span style="color:red">span</span>');
  await expect(md).toContainText('<div class="x">div</div>');
  // The strike ends with its paragraph.
  await expect(md.locator('s')).toHaveCount(1);
  await expect(md.locator('p', { hasText: 'is not struck' }).locator('s')).toHaveCount(0);
  expect(await md.locator('p', { hasText: 'is not struck' }).evaluate((p) => p.closest('s'))).toBeNull();
  await shot(phone, 'html-inline');
});

test('a malicious page or message reaches nothing: not the app, its storage, the daemon or the window', async ({
  phone,
  daemon,
}) => {
  // What the page's attempts make the browser say about itself.
  phone.allowConsole(/Content Security Policy|Refused to|sandbox|Blocked|Unsafe attempt|SecurityError|ERR_/);
  const before = {
    origin: new URL(phone.page.url()).origin,
    creds: await phone.page.evaluate(() => localStorage.getItem('pc.creds')),
    title: await phone.page.title(),
  };
  const asked: string[] = [];
  // Requests answered: one the policy or the sandbox refused never left the browser.
  phone.page.on('requestfinished', (r) => {
    if (r.url().includes('pwn')) asked.push(r.url());
  });
  phone.page.on('websocket', (ws) => {
    if (ws.url().includes('pwn')) asked.push(ws.url());
  });
  await newChat(phone, 'claude');
  const evil = `${fence}html
<pre id="log"></pre>
<img src="pwn-img" onerror="try { parent.document.body.dataset.pwned = 'img' } catch (e) { log('img: ' + e.name) }">
<script>
  function log(s) { document.getElementById('log').textContent += s + '\\n'; }
  function attempt(name, f) { try { log(name + ': ' + f()); } catch (e) { log(name + ': ' + e.name); } }
  attempt('parent', () => { parent.document.body.dataset.pwned = 'parent'; });
  attempt('top', () => { top.document.title = 'pwned'; });
  attempt('storage', () => localStorage.getItem('pc.creds'));
  attempt('cookie', () => document.cookie);
  attempt('navigate', () => { top.location.href = '${daemon.url}/?pwn=navigate'; });
  attempt('open', () => window.open('${daemon.url}/?pwn=open'));
  attempt('socket', () => new WebSocket('${daemon.url.replace(/^http/, 'ws')}/ws?pwn=socket'));
  attempt('beacon', () => navigator.sendBeacon('${daemon.url}/?pwn=beacon', 'x'));
  const f = document.createElement('form'); f.action = '${daemon.url}/?pwn=form'; f.method = 'post'; document.body.appendChild(f);
  attempt('form', () => f.submit());
  fetch('${daemon.url}/api/health?pwn=fetch').then(() => log('fetch: allowed'), (e) => log('fetch: ' + e.name)).then(() => log('done'));
</script>
${fence}`;
  await say(
    phone,
    [
      'Some markup that must stay text:',
      '',
      '<img src="pwn-inline" onerror="document.body.dataset.pwned = \'inline\'">',
      '',
      "A key <kbd>x<img/src=pwn-raw/onerror=document.body.dataset.pwned='raw'></kbd> and <script>document.body.dataset.pwned = 'script'</script>",
      '',
      '<a href="javascript:document.body.dataset.pwned=\'link\'">a link</a> and [md link](javascript:alert(1))',
      '',
      '</div></div></div></main><button data-testid="composer-send">fake send</button>',
      '',
      evil,
      '',
      '<details><summary>never closed',
      '',
      'Hidden inside it.',
    ].join('\n'),
  );
  const md = phone.testId('chat-item-text').last();
  const log = frameOf(md.locator('[data-page]')).locator('#log');
  await expect(log).toContainText('done');
  await expect(log).toContainText('img: SecurityError');
  for (const name of ['parent', 'top', 'storage', 'cookie', 'navigate'])
    await expect(log).toContainText(`${name}: SecurityError`);
  await expect(log).toContainText('open: null');
  await expect(log).toContainText('fetch: TypeError');
  // Nothing in the message is markup: no image, script, handler or button of its own.
  await expect(md.locator('img, script, [onerror], a[href^="javascript"]')).toHaveCount(0);
  await expect(md.locator('button[data-testid="composer-send"]')).toHaveCount(0);
  await expect(md).toContainText('<img src="pwn-inline"');
  await expect(md).toContainText('<script>');
  // The unclosed <details> ends with the message, the text after it inside it; the app
  // around the message is as it was.
  await expect(md.locator('details')).toContainText('Hidden inside it.');
  await expect(phone.testId('composer-send')).toHaveCount(1);
  await expect(phone.testId('composer-input')).toBeVisible();
  await shot(phone, 'html-malicious');
  // The app: same address, title and storage, no mark on its page, no other window.
  expect(new URL(phone.page.url()).origin).toBe(before.origin);
  expect(phone.page.url()).not.toContain('pwn');
  expect(await phone.page.evaluate(() => document.body.dataset['pwned'] ?? '')).toBe('');
  expect(await phone.page.evaluate(() => localStorage.getItem('pc.creds'))).toBe(before.creds);
  expect(await phone.page.title()).toBe(before.title);
  expect(phone.context.pages()).toHaveLength(1);
  // Not one request reached the daemon.
  expect(asked).toEqual([]);
  // And the chat still works.
  await say(phone, 'Still **here**.', 2);
  await expect(phone.testId('chat-item-text').last()).toContainText('Still here.');
});

test('a page file the agent wrote: Preview shows it as it is on disk now', async ({ phone, daemon }) => {
  await newChat(phone, 'claude');
  await send(phone, 'write page');
  await waitTurn(phone, 1);
  const preview = phone.testId('tool-preview');
  await expect(preview).toHaveCount(1);
  await shot(phone, 'html-tool-preview');
  await preview.click();
  const sheet = phone.testId('page-sheet');
  await expect(sheet.locator('h2')).toHaveText('page.html');
  const page = sheet.frameLocator('iframe.page-frame');
  await expect(page.locator('#status')).toHaveText('script ran in the file');
  await expect(sheet.locator('iframe.page-frame')).toHaveAttribute('sandbox', 'allow-scripts');
  await shot(phone, 'html-file-sheet');
  await phone.testId('page-sheet-close').click();
  await expect(sheet).toHaveCount(0);
  // Changed on disk since: the preview shows it as it is now.
  writeFileSync(join(daemon.project, 'page.html'), '<h1 id="title">Changed since</h1>');
  await preview.click();
  await expect(page.locator('#title')).toHaveText('Changed since');
  await phone.testId('page-sheet-close').click();
});

test('the Changes sheet previews a page it lists', async ({ phone, daemon }) => {
  const folder = daemon.folder('html-repo');
  const dir = join(daemon.userHome, folder);
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  writeFileSync(join(dir, 'README.md'), '# Project\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'first');
  await startNewChat(phone);
  await pickFolder(phone, folder);
  await send(phone, 'write page');
  await waitTurn(phone, 1);
  await phone.testId('turn-changes').click();
  const file = phone.testId('git-file').filter({ hasText: 'page.html' });
  await file.locator('button').first().click();
  await file.getByTestId('git-file-preview').click();
  const sheet = phone.testId('page-sheet');
  await expect(sheet.frameLocator('iframe.page-frame').locator('#status')).toHaveText(
    'script ran in the file',
  );
});

test('file.read reads pages in the chat’s folder only', async ({ daemon }) => {
  const chat = await Chat.open(daemon, 'claude', daemon.folder('html-read'));
  const dir = join(daemon.userHome, chat.folder);
  writeFileSync(join(dir, 'ok.html'), '<p>ok</p>');
  writeFileSync(join(dir, 'notes.txt'), 'not a page');
  writeFileSync(join(daemon.userHome, 'outside.html'), '<p>outside</p>');
  symlinkSync(join(daemon.userHome, 'outside.html'), join(dir, 'link.html'));
  const read = (path: string): Promise<unknown> =>
    call(chat.ws, { t: 'file.read', sessionId: chat.id, path });
  const refused = (path: string): Promise<string> =>
    callFails(chat.ws, { t: 'file.read', sessionId: chat.id, path });
  expect(await read('ok.html')).toMatchObject({ text: '<p>ok</p>' });
  expect(await read(join(dir, 'ok.html'))).toMatchObject({ text: '<p>ok</p>' });
  expect(await refused('notes.txt')).toMatch(/Only web pages/);
  expect(await refused('../outside.html')).toMatch(/outside this chat's folder/);
  expect(await refused('~/outside.html')).toMatch(/outside this chat's folder/);
  // A link inside the folder to a page outside it: refused too.
  expect(await refused('link.html')).toMatch(/outside this chat's folder/);
  expect(await refused('/etc/passwd')).toMatch(/Only web pages/);
  expect(await refused('missing.html')).toMatch(/No such file/);
  chat.close();
});
