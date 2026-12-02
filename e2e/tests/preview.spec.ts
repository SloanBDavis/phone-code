/**
 * Previews: a dev server started in a session is found for that session, and
 * the daemon's proxy at /p/<port>/ serves it to the paired phone only, with
 * root-absolute URLs, modules and its WebSocket working inside the prefix.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { expect, test, type Phone } from '../lib/fixtures.ts';
import type { Daemon } from '../lib/daemon.ts';
import { record, str } from '../lib/json.ts';
import { call, callFails, list } from '../lib/protocol.ts';
import { openChat, openTerminal, shot, startChat, waitTurn } from '../lib/ui.ts';
import { WsClient } from '../lib/ws.ts';

/** A tiny dev server: a page with root-absolute assets, a module graph, an API and a WebSocket. */
const SERVER = `
const page = \`<!doctype html><html><head><title>Fixture app</title>
<link rel="stylesheet" href="/style.css"><script type="module" src="/main.js"></script></head>
<body><h1 id="title">Preview works</h1><img id="logo" src="/logo.svg" alt=""><a id="about" href="/about">About</a></body></html>\`;
const server = Bun.serve({
  port: Number(process.env.PORT),
  hostname: '127.0.0.1',
  fetch(req, srv) {
    const url = new URL(req.url);
    if (url.pathname === '/hmr' && srv.upgrade(req)) return undefined;
    const reply = (body, type) => new Response(body, { headers: { 'content-type': type } });
    switch (url.pathname) {
      case '/': return reply(page, 'text/html');
      case '/about': return reply('<!doctype html><h1 id="title">About page</h1>', 'text/html');
      case '/main.js': return reply("import { msg } from '/lib.js';" +
        "document.getElementById('title').dataset.module = msg;" +
        "fetch('/api/hello').then((r) => r.text()).then((t) => { document.body.dataset.api = t; });" +
        "const ws = new WebSocket('ws://' + location.host + '/hmr');" +
        "ws.onopen = () => ws.send('ping'); ws.onmessage = (e) => { document.body.dataset.ws = e.data; };" +
        // What it can reach of wandr's page and storage: nothing (its own origin).
        "document.body.dataset.creds = String(localStorage.getItem('pc.creds'));" +
        "try { document.body.dataset.parent = typeof parent.document.title; } catch { document.body.dataset.parent = 'blocked'; }",
        'text/javascript');
      case '/lib.js': return reply("export const msg = 'module loaded';", 'text/javascript');
      case '/api/hello': return reply('hello from the api ' + (req.headers.get('cookie') ?? 'no cookies'), 'text/plain');
      case '/style.css': return reply('h1 { color: rgb(1, 2, 3); }', 'text/css');
      case '/logo.svg': return reply('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>', 'image/svg+xml');
      case '/go': return new Response(null, { status: 302, headers: { location: '/about', 'set-cookie': 'sid=1; Path=/; Domain=localhost' } });
      case '/packed': return new Response(Bun.gzipSync('<a id="x" href="/x">x</a>'), { headers: { 'content-type': 'text/html', 'content-encoding': 'gzip' } });
      case '/headers': return new Response('framable', { headers: { 'x-frame-options': 'DENY', 'content-security-policy': "frame-ancestors 'none'; img-src *" } });
      case '/host-cookie': return new Response('set', { headers: { 'set-cookie': '__Host-sid=h1; Path=/; Secure; HttpOnly' } });
      case '/nonce': return new Response('<html><head></head></html>', { headers: { 'content-type': 'text/html', 'content-security-policy': "script-src 'nonce-r4nd' 'strict-dynamic'" } });
      // A page in Latin-1 that says so itself: its bytes must pass through as they are.
      case '/latin1': return new Response(new Uint8Array([...new TextEncoder().encode('<meta charset="iso-8859-1"><a href="/x">caf'), 0xe9, ...new TextEncoder().encode('</a>')]), { headers: { 'content-type': 'text/html' } });
      // 40 MB of zeros, packed into a few kB.
      case '/bomb': return new Response(Bun.gzipSync(new Uint8Array(40 * 1024 * 1024)), { headers: { 'content-type': 'text/html', 'content-encoding': 'gzip' } });
      // A page whose policy allows only its own scripts, sent as two headers (one says no framing),
      // with its client on a scheme-relative address and a socket on a root-absolute one.
      case '/strict': return new Response(
        '<!doctype html><html><head><script type="module" src="//localhost:' + server.port + '/strict.js"></script></head>' +
        '<body><h1 id="title">Strict page</h1></body></html>',
        { headers: [['content-type', 'text/html'], ['content-security-policy', "script-src 'self'"], ['content-security-policy', "frame-ancestors 'none'"]] });
      case '/strict.js': return reply("document.getElementById('title').dataset.module = 'strict loaded';" +
        "const sock = new WebSocket('ws://' + location.host + '/hmr');" +
        "sock.onopen = () => sock.send('strict'); sock.onmessage = (e) => { document.body.dataset.ws = e.data; };",
        'text/javascript');
      default: return new Response('not found', { status: 404 });
    }
  },
  websocket: {
    message(ws, m) { ws.send('echo:' + m); },
  },
});
console.log('fixture listening on ' + server.port);
`;

function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const srv = createServer();
    srv.once('error', fail);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
      srv.close(() => ok(port));
    });
  });
}

/** A WebSocket that sends `cookie`, as a browser would (Node's takes headers; the DOM types do not say so). */
function socketWithCookie(url: string, cookie: string): WebSocket {
  const ws: unknown = Reflect.construct(WebSocket, [url, { headers: { cookie } }]);
  if (!(ws instanceof WebSocket)) throw new Error('no WebSocket');
  return ws;
}

/** Writes the fixture server into HOME/<folder> and returns the command that starts it on `port`. */
function fixture(daemon: Daemon, folder: string, port: number): string {
  writeFileSync(join(daemon.userHome, daemon.folder(folder), 'server.mjs'), SERVER);
  return `PORT=${port} bun server.mjs`;
}

/** The servers `preview.list` reports for a session, once `port` is among them. */
async function waitListed(ws: WsClient, sessionId: string, port: number): Promise<Record<string, unknown>> {
  let found: Record<string, unknown> | undefined;
  await expect
    .poll(
      async () => {
        found = list(await call(ws, { t: 'preview.list', sessionId })).find((s) => s['port'] === port);
        return found !== undefined;
      },
      { timeout: 15_000 },
    )
    .toBe(true);
  return record(found);
}

/** The previews' origin, as the daemon said in `ready`. */
function previewOrigin(ws: WsClient): string {
  const ready = ws.frames.find((f) => f.t === 'ready');
  return str(record(record(ready?.['host'])['preview']), 'origin');
}

/** Spends a ticket like the app's frame does; the cookie it sets (name=value). */
async function cookieFor(ws: WsClient, port: number): Promise<string> {
  const ticket = record(await call(ws, { t: 'preview.open', port }));
  const url = str(ticket, 'url');
  const res = await fetch(url, { redirect: 'manual' });
  expect(res.status).toBe(302);
  const landed = new URL(url);
  landed.searchParams.delete('wandr_preview');
  expect(new URL(res.headers.get('location') ?? '', url).href).toBe(landed.href);
  const set = res.headers.get('set-cookie') ?? '';
  expect(set).toContain(`Path=/p/${port}/`);
  expect(set).toContain('HttpOnly');
  expect(set).toContain('SameSite=Strict');
  return set.split(';')[0] ?? '';
}

test.describe('protocol and proxy', () => {
  test('a server started in a terminal is found for it, and served under /p/<port>/', async ({ daemon }) => {
    const token = await daemon.pairToken();
    const ws = await WsClient.connect(daemon, token);
    const port = await freePort();
    const cwd = join(daemon.userHome, 'preview-proto');
    const command = fixture(daemon, 'preview-proto', port);
    const term = record(await call(ws, { t: 'session.create', params: { kind: 'terminal', cwd, command } }));
    const sessionId = str(term, 'id');
    const server = await waitListed(ws, sessionId, port);
    expect(server['sessionId']).toBe(sessionId);
    expect(server['process']).toBe('bun');
    expect(typeof server['pid']).toBe('number');
    // All sessions' servers, too; another session has none.
    expect(list(await call(ws, { t: 'preview.list' })).some((s) => s['port'] === port)).toBe(true);
    const other = record(
      await call(ws, { t: 'session.create', params: { kind: 'terminal', cwd, command: 'sleep 30' } }),
    );
    expect(await call(ws, { t: 'preview.list', sessionId: str(other, 'id') })).toEqual([]);

    // Previews have an origin of their own: the same host, another port. The app's has no /p/.
    const origin = previewOrigin(ws);
    expect(new URL(origin).hostname).toBe(new URL(daemon.url).hostname);
    expect(new URL(origin).port).not.toBe(String(daemon.port));
    expect((await fetch(`${daemon.url}/p/${port}/`)).status).toBe(404);
    // Nor is anything of the app's on the previews' origin.
    expect((await fetch(`${origin}/`)).status).toBe(404);
    expect((await fetch(`${origin}/api/health`)).status).toBe(404);
    expect(await callFails(ws, { t: 'preview.open', port: Number(new URL(origin).port) })).toContain(
      'wandr itself',
    );

    // Not the daemon itself, not a port nobody listens on.
    expect(await callFails(ws, { t: 'preview.open', port: daemon.port })).toContain('wandr itself');
    expect(await callFails(ws, { t: 'preview.open', port: await freePort() })).toContain('Nothing listens');

    // Without the cookie: refused, as a page for a frame and as text for a script.
    const bare = await fetch(`${origin}/p/${port}/`, { headers: { 'sec-fetch-dest': 'iframe' } });
    expect(bare.status).toBe(401);
    expect(await bare.text()).toContain('Open this preview from wandr');
    expect((await fetch(`${origin}/p/${port}/style.css`)).status).toBe(401);
    // A made-up or reused ticket opens nothing.
    expect((await fetch(`${origin}/p/${port}/?wandr_preview=nope`, { redirect: 'manual' })).status).toBe(401);
    const ticket = record(await call(ws, { t: 'preview.open', port, path: '/about?x=1' }));
    expect(str(ticket, 'url').startsWith(`${origin}/p/${port}/about?x=1&wandr_preview=`)).toBe(true);
    expect((await fetch(str(ticket, 'url'), { redirect: 'manual' })).status).toBe(302);
    expect((await fetch(str(ticket, 'url'), { redirect: 'manual' })).status).toBe(401);

    const cookie = await cookieFor(ws, port);
    const get = (path: string, headers: Record<string, string> = {}): Promise<Response> =>
      fetch(`${origin}${path}`, { headers: { cookie, ...headers }, redirect: 'manual' });

    // The page: root-absolute URLs moved under the prefix, the preview script first.
    const pageRes = await get(`/p/${port}/`, { 'sec-fetch-dest': 'iframe' });
    expect(pageRes.status).toBe(200);
    const html = await pageRes.text();
    expect(html).toContain(`href="/p/${port}/style.css"`);
    expect(html).toContain(`src="/p/${port}/main.js"`);
    expect(html).toContain(`href="/p/${port}/about"`);
    // The preview script is a file of its own (a policy of script-src 'self' allows it).
    expect(html).toContain(`<script src="/p/${port}/__wandr/preview.js"></script>`);
    expect(await (await get(`/p/${port}/__wandr/preview.js`)).text()).toContain('__wandrPreview');
    // Only wandr's own pages may frame it.
    expect(pageRes.headers.get('content-security-policy')).toBe(
      `frame-ancestors ${daemon.url} http://127.0.0.1:${daemon.port}`,
    );
    expect(pageRes.headers.get('x-frame-options')).toBeNull();

    // Assets and the API, with the app's own cookies passed on and wandr's kept back.
    expect(await (await get(`/p/${port}/style.css`)).text()).toContain('rgb(1, 2, 3)');
    expect(await (await get(`/p/${port}/api/hello`, { cookie: `${cookie}; theme=dark` })).text()).toBe(
      'hello from the api theme=dark',
    );
    // A module's root-absolute import arrives outside the prefix: sent back into it.
    const lib = await fetch(`${origin}/lib.js`, {
      headers: { referer: `${origin}/p/${port}/main.js` },
      redirect: 'manual',
    });
    expect(lib.status).toBe(307);
    expect(lib.headers.get('location')).toBe(`/p/${port}/lib.js`);
    // Redirects and cookies from the app stay inside the prefix; its framing rules give way.
    const go = await get(`/p/${port}/go`);
    expect(go.status).toBe(302);
    expect(go.headers.get('location')).toBe(`/p/${port}/about`);
    expect(go.headers.get('set-cookie')).toBe(`sid=1; Path=/p/${port}/`);
    const framed = await get(`/p/${port}/headers`);
    expect(framed.headers.get('x-frame-options')).toBeNull();
    expect(framed.headers.get('content-security-policy')).toBe(
      `img-src *, frame-ancestors ${daemon.url} http://127.0.0.1:${daemon.port}`,
    );
    // A page that comes compressed whatever was asked is unpacked to be rewritten.
    const packed = await get(`/p/${port}/packed`);
    expect(packed.headers.get('content-encoding')).toBeNull();
    expect(await packed.text()).toBe(`<a id="x" href="/p/${port}/x">x</a>`);
    // Another port's cookie does not open this one.
    expect((await fetch(`${origin}/p/${port + 1}/`, { headers: { cookie } })).status).toBe(401);
    // Each of the app's policies loses its frame-ancestors, when it sends two headers too.
    const strict = await get(`/p/${port}/strict`);
    expect(strict.headers.get('content-security-policy')).toBe(
      `script-src 'self', frame-ancestors ${daemon.url} http://127.0.0.1:${daemon.port}`,
    );
    expect(await strict.text()).toContain(`src="/p/${port}/strict.js"`);
    // A __Host- cookie needs Path=/: it is kept under another name, and the app gets it back under its own.
    const hostCookie = (await get(`/p/${port}/host-cookie`)).headers.get('set-cookie') ?? '';
    expect(hostCookie).toBe(`__wandr-Host-sid=h1; Path=/p/${port}/; Secure; HttpOnly`);
    expect(
      await (
        await get(`/p/${port}/api/hello`, { cookie: `${cookie}; ${hostCookie.split(';')[0] ?? ''}` })
      ).text(),
    ).toBe('hello from the api __Host-sid=h1');
    // A policy that wants a nonce on scripts gets it on the preview script.
    expect(await (await get(`/p/${port}/nonce`, { 'sec-fetch-dest': 'iframe' })).text()).toContain(
      `<script src="/p/${port}/__wandr/preview.js" nonce="r4nd"></script>`,
    );
    // The Content-Type is left as the app sent it (no charset added): the page says its own,
    // and its bytes pass through as they are, rewritten links and all.
    const latin1 = await get(`/p/${port}/latin1`);
    expect(latin1.headers.get('content-type')).toBe('text/html');
    expect(Buffer.from(await latin1.arrayBuffer()).toString('latin1')).toBe(
      `<meta charset="iso-8859-1"><a href="/p/${port}/x">café</a>`,
    );
    // A page that unpacks past the limit is refused, not unpacked.
    const bomb = await get(`/p/${port}/bomb`);
    expect(bomb.status).toBe(502);
    expect(await bomb.text()).toContain('too large to rewrite');

    // The cookie names the device and the port, expires and is signed: edited, it opens nothing.
    const [cookieName = '', value = ''] = cookie.split('=');
    const [device, cookiePort, expires, mac = ''] = value.split('.');
    for (const forged of [
      `${device}x.${cookiePort}.${expires}.${mac}`,
      `${device}.${cookiePort}.${Number(expires) + 999_999}.${mac}`,
      `${device}.${cookiePort}.${expires}.${mac.startsWith('A') ? 'B' : 'A'}${mac.slice(1)}`,
      `${device}.${cookiePort}.${expires}`,
      '',
    ]) {
      const res = await fetch(`${origin}/p/${port}/`, { headers: { cookie: `${cookieName}=${forged}` } });
      expect(res.status, forged).toBe(401);
    }
    // Moved to another port, with that port in it, it does not open that one either.
    const moved = `${cookieName}=${device}.${port + 1}.${expires}.${mac}`;
    expect((await fetch(`${origin}/p/${port + 1}/`, { headers: { cookie: moved } })).status).toBe(401);
    // A ticket tried on another port is spent there, and opens nothing.
    const spent = str(record(await call(ws, { t: 'preview.open', port })), 'url');
    expect(
      (await fetch(spent.replace(`/p/${port}/`, `/p/${port + 1}/`), { redirect: 'manual' })).status,
    ).toBe(401);
    expect((await fetch(spent, { redirect: 'manual' })).status).toBe(401);
    ws.close();
  });

  test('a WebSocket passes through, and revoking the device ends its previews', async ({ daemon }) => {
    const { deviceId, token } = await daemon.pairDevice();
    const ws = await WsClient.connect(daemon, token);
    const port = await freePort();
    const cwd = join(daemon.userHome, 'preview-ws');
    const command = fixture(daemon, 'preview-ws', port);
    const term = record(await call(ws, { t: 'session.create', params: { kind: 'terminal', cwd, command } }));
    await waitListed(ws, str(term, 'id'), port);
    const cookie = await cookieFor(ws, port);
    const origin = previewOrigin(ws);
    const wsUrl = `${origin.replace(/^http/, 'ws')}/p/${port}/hmr`;

    // Without the cookie, no socket.
    const refused = new WebSocket(wsUrl);
    const refusedClosed = await new Promise<boolean>((resolve) => {
      refused.addEventListener('open', () => resolve(false));
      refused.addEventListener('error', () => resolve(true));
    });
    expect(refusedClosed).toBe(true);

    const sock = socketWithCookie(wsUrl, cookie);
    const received: string[] = [];
    let closed = false;
    sock.addEventListener('message', (e) => received.push(String(e.data)));
    sock.addEventListener('close', () => (closed = true));
    await new Promise<void>((resolve, reject) => {
      sock.addEventListener('open', () => resolve());
      sock.addEventListener('error', () => reject(new Error('preview socket refused')));
    });
    sock.send('hi');
    await expect.poll(() => received).toEqual(['echo:hi']);

    // Unpaired: the socket closes and the cookie stops working.
    await daemon.cli('revoke', deviceId);
    await expect.poll(() => closed).toBe(true);
    expect((await fetch(`${origin}/p/${port}/`, { headers: { cookie } })).status).toBe(401);
  });
});

/**
 * How to run a command as another user of this computer (nobody): as root, by
 * uid; otherwise through sudo, when it asks for no password (as on CI runners).
 */
function asAnotherUser(): { prefix: string[]; uid?: number } | undefined {
  if (process.platform !== 'linux') return undefined;
  if (process.getuid?.() === 0) return { prefix: [], uid: 65534 };
  return spawnSync('sudo', ['-n', '-u', 'nobody', 'true']).status === 0
    ? { prefix: ['sudo', '-n', '-u', 'nobody'] }
    : undefined;
}

/** Starts `cmd`, which prints `ready` once it listens. */
async function started(cmd: string[], uid?: number): Promise<ChildProcess> {
  const [bin = '', ...args] = cmd;
  const proc = spawn(bin, args, {
    stdio: ['ignore', 'pipe', 'inherit'],
    ...(uid === undefined ? {} : { uid, gid: uid }),
  });
  await new Promise<void>((ok, fail) => {
    proc.stdout.on('data', (c: Buffer) => {
      if (c.toString().includes('ready')) ok();
    });
    proc.once('exit', (code) => fail(new Error(`${bin} exited with ${code}`)));
  });
  return proc;
}

async function stopped(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = new Promise((ok) => proc.once('exit', ok));
  proc.kill();
  await exited;
}

/** A server that answers `theirs` on 127.0.0.1:<port>, in Python: run as nobody, it cannot read the test's files. */
const THEIR_SERVER = `
import http.server, sys
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'theirs')
    def log_message(self, *args):
        pass
s = http.server.HTTPServer(('127.0.0.1', int(sys.argv[1])), H)
print('ready', flush=True)
s.serve_forever()
`;

test('a server of another user on the same port is never reached, and once it is theirs alone it is refused', async ({
  daemon,
}) => {
  const other = asAnotherUser();
  test.skip(
    other === undefined,
    'needs Linux, and root or sudo without a password, to run a server as another user',
  );
  if (other === undefined) return;
  const port = await freePort();
  // Theirs on 127.0.0.1, ours on 127.0.0.2 (loopback too): the same port.
  const theirs = await started([...other.prefix, 'python3', '-c', THEIR_SERVER, String(port)], other.uid);
  const mine = await started([
    'bun',
    '-e',
    `Bun.serve({ hostname: '127.0.0.2', port: ${port}, fetch: () => new Response('mine') }); console.log('ready');`,
  ]).catch(async (err: unknown) => {
    await stopped(theirs);
    throw err;
  });
  try {
    const ws = await WsClient.connect(daemon, await daemon.pairToken());
    const cookie = await cookieFor(ws, port);
    const get = (): Promise<Response> => fetch(`${previewOrigin(ws)}/p/${port}/`, { headers: { cookie } });
    expect(await (await get()).text()).toBe('mine');

    // Checked on every request: ours stops, theirs is all that is left on the port.
    await stopped(mine);
    await expect.poll(async () => (await get()).status).toBe(403);
    expect(await (await get()).text()).toContain(
      'Another user of this computer runs the server on this port',
    );
    expect(await callFails(ws, { t: 'preview.open', port })).toContain('belongs to another user');
    await stopped(theirs);
    await expect.poll(async () => (await get()).status).toBe(502);
    ws.close();
  } finally {
    await Promise.all([stopped(mine), stopped(theirs)]);
  }
});

/** Opens the preview from its chip and waits for the fixture page in the frame. */
async function openFromChip(phone: Phone, port: number): Promise<void> {
  const chip = phone.page.locator(`[data-testid="preview-chip"][data-port="${port}"]`);
  await expect(chip).toBeVisible({ timeout: 15_000 });
  await expect(chip).toHaveText(`Preview :${port}`);
  await chip.click();
  await expect(phone.testId('preview-layer')).toBeVisible();
}

test('a terminal offers its dev server, and the preview shows the app', async ({ phone, daemon }) => {
  const port = await freePort();
  const command = fixture(daemon, 'preview-ui', port);
  await openTerminal(phone, { folder: 'preview-ui' });
  await phone.testId('terminal').click();
  await phone.page.keyboard.type(command);
  await phone.page.keyboard.press('Enter');
  await expect(phone.testId('preview-chip')).toBeVisible({ timeout: 15_000 });
  await shot(phone, 'preview-terminal');
  await openFromChip(phone, port);

  const app = phone.page.frameLocator('[data-testid="preview-frame"]');
  await expect(app.locator('#title')).toHaveText('Preview works');
  // Its module graph (a root-absolute import), its API and its WebSocket all work through the proxy.
  await expect(app.locator('#title')).toHaveAttribute('data-module', 'module loaded');
  await expect(app.locator('body')).toHaveAttribute('data-api', /^hello from the api/);
  await expect(app.locator('body')).toHaveAttribute('data-ws', 'echo:ping');
  await expect(app.locator('#title')).toHaveCSS('color', 'rgb(1, 2, 3)');
  await expect(phone.testId('preview-address')).toHaveText(`localhost:${port}/`);
  // The app's page has its device token; the previewed page, on its own origin, cannot see it.
  expect(await phone.page.evaluate(() => localStorage.getItem('pc.creds'))).not.toBeNull();
  await expect(app.locator('body')).toHaveAttribute('data-creds', 'null');
  await expect(app.locator('body')).toHaveAttribute('data-parent', 'blocked');
  await shot(phone, 'preview');

  // A link inside the app: the address follows.
  await app.locator('#about').click();
  await expect(app.locator('#title')).toHaveText('About page');
  await expect(phone.testId('preview-address')).toHaveText(`localhost:${port}/about`);
  await phone.testId('preview-reload').click();
  await expect(app.locator('#title')).toHaveText('About page');

  await phone.testId('preview-close').click();
  await expect(phone.testId('preview-layer')).toBeHidden();
});

test('a chat offers the dev server its agent started, and not the agent’s own ports', async ({
  phone,
  daemon,
}) => {
  const port = await freePort();
  const own = await freePort();
  fixture(daemon, 'preview-chat', port);
  const sessionId = await startChat(phone, 'claude', `serve the app on ${port}, listen myself on ${own}`, {
    folder: 'preview-chat',
  });
  await waitTurn(phone, 1);
  const token = await daemon.pairToken();
  const ws = await WsClient.connect(daemon, token);
  const server = await waitListed(ws, sessionId, port);
  expect(server['sessionId']).toBe(sessionId);
  // The agent's own listener is up (it answers), yet only the server it started is offered.
  expect(await (await fetch(`http://127.0.0.1:${own}/`)).text()).toBe('agent');
  expect(list(await call(ws, { t: 'preview.list', sessionId })).map((s) => s['port'])).toEqual([port]);
  ws.close();
  await openFromChip(phone, port);
  const app = phone.page.frameLocator('[data-testid="preview-frame"]');
  await expect(app.locator('#title')).toHaveAttribute('data-module', 'module loaded');
});

test('a port typed by number opens too', async ({ phone, daemon }) => {
  const token = await daemon.pairToken();
  const ws = await WsClient.connect(daemon, token);
  const port = await freePort();
  const cwd = join(daemon.userHome, 'preview-typed');
  const command = fixture(daemon, 'preview-typed', port);
  const term = record(await call(ws, { t: 'session.create', params: { kind: 'terminal', cwd, command } }));
  await waitListed(ws, str(term, 'id'), port);
  ws.close();

  await openTerminal(phone, { folder: 'preview-typed' });
  await phone.testId('term-title').click();
  await phone.testId('menu-preview-port').click();
  await phone.testId('preview-port-dialog-input').fill(`localhost:${port}`);
  await phone.testId('preview-port-dialog-confirm').click();
  await expect(phone.testId('preview-layer')).toBeVisible();
  const app = phone.page.frameLocator('[data-testid="preview-frame"]');
  await expect(app.locator('#title')).toHaveText('Preview works');
});

test('a page whose policy allows only its own scripts still runs the preview script', async ({
  phone,
  daemon,
}) => {
  const token = await daemon.pairToken();
  const ws = await WsClient.connect(daemon, token);
  const port = await freePort();
  const cwd = join(daemon.userHome, 'preview-strict');
  const command = fixture(daemon, 'preview-strict', port);
  const term = record(await call(ws, { t: 'session.create', params: { kind: 'terminal', cwd, command } }));
  await waitListed(ws, str(term, 'id'), port);
  ws.close();

  await openTerminal(phone, { folder: 'preview-strict' });
  await phone.testId('term-title').click();
  await phone.testId('menu-preview-port').click();
  await phone.testId('preview-port-dialog-input').fill(`localhost:${port}/strict`);
  await phone.testId('preview-port-dialog-confirm').click();
  const app = phone.page.frameLocator('[data-testid="preview-frame"]');
  // Framed despite its frame-ancestors 'none'; its client found on a scheme-relative address.
  await expect(app.locator('#title')).toHaveAttribute('data-module', 'strict loaded');
  // Its socket to a root-absolute address works only through the preview script.
  await expect(app.locator('body')).toHaveAttribute('data-ws', 'echo:strict');
  await expect(phone.testId('preview-address')).toHaveText(`localhost:${port}/strict`);
});

test('the demo previews the site chat’s dev server', async ({ newPhone }) => {
  const phone = await newPhone();
  await phone.page.goto('/?demo=1');
  await expect(phone.testId('screen-chat')).toHaveAttribute('data-draft', 'true');
  await openChat(phone, 'demo-vite');
  // Its dev server runs in the background: its preview chip is on the running strip, not on a strip of its own.
  await expect(phone.testId('running-strip').getByTestId('preview-chip')).toBeVisible();
  await expect(phone.testId('preview-strip')).toHaveCount(0);
  // With a chip showing, the menu does not offer to type a port.
  await phone.testId('chat-title').click();
  await expect(phone.testId('menu-changes')).toBeVisible();
  await expect(phone.testId('menu-preview-port')).toHaveCount(0);
  await phone.page.keyboard.press('Escape');
  await openFromChip(phone, 5173);
  const app = phone.page.frameLocator('[data-testid="preview-frame"]');
  await expect(app.locator('h1')).toContainText('invoices');
  await shot(phone, 'demo-preview');
  await phone.testId('preview-close').click();

  // Another port, from a chat without a server: the demo says what it has.
  await openChat(phone, 'demo-auth');
  await phone.testId('chat-title').click();
  await phone.testId('menu-preview-port').click();
  await phone.testId('preview-port-dialog-input').fill('3000');
  await phone.testId('preview-port-dialog-confirm').click();
  await expect(phone.testId('preview-error')).toContainText('Try 5173');
});
