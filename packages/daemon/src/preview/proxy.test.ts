import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { gzipSync } from 'node:zlib';
import { PreviewAuth } from './auth.ts';
import { type Listener, targetFor } from './ports.ts';
import { PreviewProxy } from './proxy.ts';

const ME = process.getuid?.() ?? 1000;
const OTHER = ME + 1;
const ORIGIN = 'http://localhost:7778';
const ANCESTORS = 'http://localhost:7777';

/** Two servers on one port: another user's on 127.0.0.1, this user's on 127.0.0.2. */
let theirs: Bun.Server<undefined>;
let mine: Bun.Server<undefined>;
let port = 0;

const html = (body: string, headers: Array<[string, string]> = []): Response =>
  new Response(body, { headers: [['content-type', 'text/html'], ...headers] });

function app(name: string): (req: Request) => Response {
  return (req) => {
    const url = new URL(req.url);
    switch (url.pathname) {
      case '/csp':
        return html('<html><head></head></html>', [
          ['content-security-policy', "script-src 'self'"],
          ['content-security-policy', "frame-ancestors 'none'"],
        ]);
      case '/nonce':
        return html('<html><head></head></html>', [
          ['content-security-policy', "script-src 'nonce-r4nd' 'strict-dynamic'"],
        ]);
      case '/latin1':
        return html('<meta charset="iso-8859-1"><p>café</p>');
      case '/bomb':
        return new Response(gzipSync(Buffer.alloc(40 * 1024 * 1024)), {
          headers: { 'content-type': 'text/html', 'content-encoding': 'gzip' },
        });
      case '/login':
        return new Response('ok', { headers: { 'set-cookie': '__Host-sid=s3; Path=/; Secure; HttpOnly' } });
      case '/me':
        return new Response(req.headers.get('cookie') ?? 'none');
      default:
        return new Response(name);
    }
  };
}

beforeAll(() => {
  theirs = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app('theirs') });
  port = theirs.port ?? 0;
  mine = Bun.serve({ hostname: '127.0.0.2', port, fetch: app('mine') });
});

afterAll(async () => {
  await theirs.stop(true);
  await mine.stop(true);
});

/** A proxy whose view of the listening sockets the test sets. */
function setup(listeners: Listener[]): {
  proxy: PreviewProxy;
  get: (path: string, cookie?: string) => Promise<Response>;
} {
  const auth = new PreviewAuth(() => true);
  const ports = { target: (p: number) => Promise.resolve(targetFor(listeners, p, ME)) };
  const proxy = new PreviewProxy(
    auth,
    ports,
    () => [7777, 7778],
    () => ORIGIN,
    () => ANCESTORS,
  );
  const cookie = `wandr_preview=${auth.cookieValue('dev1', port)}`;
  const get = async (path: string, extra?: string): Promise<Response> => {
    const url = new URL(`${ORIGIN}/p/${port}${path}`);
    const req = new Request(url, {
      headers: {
        host: url.host,
        cookie: extra === undefined ? cookie : `${cookie}; ${extra}`,
        'sec-fetch-dest': 'iframe',
      },
    });
    const res = await proxy.handle(
      req,
      url,
      '127.0.0.1',
      () => false,
      () => undefined,
    );
    if (res === undefined) throw new Error('no response');
    return res;
  };
  return { proxy, get };
}

const both = (): Listener[] => [
  { port, address: '127.0.0.1', uid: OTHER },
  { port, address: '127.0.0.2', uid: ME },
];

describe('which server the proxy reaches', () => {
  test("this user's, where it listens, never another user's on the same port", async () => {
    const { get } = setup(both());
    expect(await (await get('/')).text()).toBe('mine');
  });

  test('checked on every request: a port that changed hands is refused', async () => {
    const listeners = both();
    const { get } = setup(listeners);
    expect((await get('/')).status).toBe(200);
    // Our server stops; the other user's is all that is left.
    listeners.splice(1, 1);
    const res = await get('/');
    expect(res.status).toBe(403);
    expect(await res.text()).toContain('not yours');
    listeners.splice(0, 1);
    expect((await get('/')).status).toBe(502);
  });
});

/** A request through a proxy that sees only this user's server (its port is known once it listens). */
const get = (path: string, cookie?: string): Promise<Response> =>
  setup([{ port, address: '127.0.0.2', uid: ME }]).get(path, cookie);

describe('pages', () => {
  test("each upstream policy loses frame-ancestors; the preview script is a file 'self' allows", async () => {
    const res = await get('/csp');
    expect(res.headers.get('content-security-policy')).toBe(
      `script-src 'self', frame-ancestors ${ANCESTORS}`,
    );
    const body = await res.text();
    expect(body).toContain(`<script src="/p/${port}/__wandr/preview.js"></script>`);
    expect(body).not.toContain('<script>');
    const script = await get('/__wandr/preview.js');
    expect(script.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(await script.text()).toContain('__wandrPreview');
  });

  test('a policy with a nonce gets it on the preview script', async () => {
    expect(await (await get('/nonce')).text()).toContain(
      `<script src="/p/${port}/__wandr/preview.js" nonce="r4nd"></script>`,
    );
  });

  test('the Content-Type is left as it was: the page says its charset', async () => {
    const res = await get('/latin1');
    expect(res.headers.get('content-type')).toBe('text/html');
  });

  test('a page that unpacks past the limit is refused, not unpacked', async () => {
    const res = await get('/bomb');
    expect(res.status).toBe(502);
    expect(await res.text()).toContain('too large to rewrite');
  });

  test('a __Host- cookie survives under another name and reaches the app under its own', async () => {
    const set = (await get('/login')).headers.get('set-cookie') ?? '';
    expect(set).toBe(`__wandr-Host-sid=s3; Path=/p/${port}/; Secure; HttpOnly`);
    expect(await (await get('/me', set.split(';')[0])).text()).toBe('__Host-sid=s3');
  });
});
