import { describe, expect, test } from 'bun:test';
import {
  previewScript,
  rewriteHtml,
  rewriteLink,
  rewriteSetCookie,
  rewriteSrcset,
  rewriteUrl,
  scriptNonce,
  upstreamCookie,
  withoutFrameAncestors,
} from './rewrite.ts';

describe('rewriteUrl', () => {
  test('root-absolute paths move under the prefix, once', () => {
    expect(rewriteUrl('/assets/app.js', 5173)).toBe('/p/5173/assets/app.js');
    expect(rewriteUrl('/', 5173)).toBe('/p/5173/');
    expect(rewriteUrl('/api?x=1#y', 5173)).toBe('/p/5173/api?x=1#y');
    expect(rewriteUrl('/p/5173/already', 5173)).toBe('/p/5173/already');
    expect(rewriteUrl('/p/5173', 5173)).toBe('/p/5173');
    // Only this port's prefix counts as already done.
    expect(rewriteUrl('/p/51730/x', 5173)).toBe('/p/5173/p/51730/x');
    expect(rewriteUrl('  /x', 3000)).toBe('  /p/3000/x');
  });

  test('relative URLs, other sites and other schemes are left alone', () => {
    for (const u of [
      'app.js',
      './app.js',
      '../x',
      '?q=1',
      '#top',
      '//cdn.example.com/x.js',
      '/\\evil.example',
      'https://example.com/x',
      'mailto:a@b.c',
      'data:image/png;base64,AAAA',
      'javascript:void 0',
      '',
    ])
      expect(rewriteUrl(u, 5173)).toBe(u);
  });

  test('absolute URLs to the server itself (any loopback port) get that port’s prefix', () => {
    expect(rewriteUrl('http://localhost:5173/login', 5173)).toBe('/p/5173/login');
    expect(rewriteUrl('http://127.0.0.1:5173', 5173)).toBe('/p/5173/');
    expect(rewriteUrl('ws://[::1]:5173/hmr?t=1', 5173)).toBe('/p/5173/hmr?t=1');
    expect(rewriteUrl('http://localhost:8000/api', 5173)).toBe('/p/8000/api');
    expect(rewriteUrl('http://localhost/x', 5173)).toBe('/p/80/x');
    expect(rewriteUrl('http://user:pw@localhost:5173/x', 5173)).toBe('http://user:pw@localhost:5173/x');
    expect(rewriteUrl('http://localhost.example.com:5173/x', 5173)).toBe(
      'http://localhost.example.com:5173/x',
    );
  });

  test('scheme-relative URLs to the server itself too', () => {
    expect(rewriteUrl('//localhost:5173/@vite/client', 5173)).toBe('/p/5173/@vite/client');
    expect(rewriteUrl('//127.0.0.1:5173', 5173)).toBe('/p/5173/');
    expect(rewriteUrl('/\\localhost:5173/x', 5173)).toBe('/p/5173/x');
    expect(rewriteUrl('//cdn.example.com/x.js', 5173)).toBe('//cdn.example.com/x.js');
  });
});

test('rewriteSrcset keeps each descriptor', () => {
  expect(rewriteSrcset('/a.png 1x, /b.png 2x,c.png 3x', 3000)).toBe(
    '/p/3000/a.png 1x, /p/3000/b.png 2x,c.png 3x',
  );
});

test('rewriteLink rewrites every target', () => {
  expect(rewriteLink('</a.css>; rel=preload; as=style, <https://x.y/z>; rel=preconnect', 3000)).toBe(
    '</p/3000/a.css>; rel=preload; as=style, <https://x.y/z>; rel=preconnect',
  );
});

describe('rewriteSetCookie', () => {
  test('Path moves under the prefix and Domain goes', () => {
    expect(rewriteSetCookie('sid=abc; Path=/; Domain=localhost; HttpOnly', 3000)).toBe(
      'sid=abc; Path=/p/3000/; HttpOnly',
    );
    expect(rewriteSetCookie('a=b; path=/api', 3000)).toBe('a=b; Path=/p/3000/api');
    expect(rewriteSetCookie('a=b; Max-Age=10', 3000)).toBe('a=b; Max-Age=10');
  });

  test("the app cannot set or replace the preview's own cookie", () => {
    expect(rewriteSetCookie('wandr_preview=forged; Path=/', 3000)).toBeUndefined();
  });

  test('a Path is a path, not a URL', () => {
    expect(rewriteSetCookie('a=1; Path=//x', 3000)).toBe('a=1; Path=/p/3000//x');
    expect(rewriteSetCookie('a=1; Path=/p/3000/in', 3000)).toBe('a=1; Path=/p/3000/in');
    expect(rewriteSetCookie('a=1; Path=x', 3000)).toBe('a=1; Path=/p/3000/');
  });

  test('__Host- cookies, which need Path=/, are kept under another name and given back under theirs', () => {
    const set = rewriteSetCookie('__Host-sid=1; Path=/; Secure; HttpOnly', 3000);
    expect(set).toBe('__wandr-Host-sid=1; Path=/p/3000/; Secure; HttpOnly');
    expect(set?.startsWith('__Host-')).toBe(false);
    expect(upstreamCookie('wandr_preview=v; __wandr-Host-sid=1; theme=dark')).toBe(
      '__Host-sid=1; theme=dark',
    );
    expect(upstreamCookie('wandr_preview=v')).toBeUndefined();
    expect(upstreamCookie(null)).toBeUndefined();
  });
});

describe('withoutFrameAncestors', () => {
  test('drops only that directive', () => {
    expect(withoutFrameAncestors("default-src 'self'; frame-ancestors 'none'; img-src *")).toBe(
      "default-src 'self'; img-src *",
    );
    expect(withoutFrameAncestors("frame-ancestors 'none'")).toBeUndefined();
  });

  test('in every policy, when two headers arrive joined with a comma', () => {
    const h = new Headers();
    h.append('content-security-policy', "default-src 'self'");
    h.append('content-security-policy', "frame-ancestors 'none'; img-src *");
    h.append('content-security-policy', "frame-ancestors 'self'");
    expect(withoutFrameAncestors(h.get('content-security-policy') ?? '')).toBe(
      "default-src 'self', img-src *",
    );
  });
});

test('scriptNonce finds the nonce a page policy wants on scripts', () => {
  expect(scriptNonce("script-src 'nonce-abc+/=' 'strict-dynamic'; object-src 'none'")).toBe('abc+/=');
  expect(scriptNonce("img-src *, default-src 'nonce-d1'")).toBe('d1');
  expect(scriptNonce("script-src 'self'; style-src 'nonce-s'")).toBeUndefined();
  // Never anything that could leave the attribute.
  expect(scriptNonce(`script-src 'nonce-a"><b'`)).toBeUndefined();
});

async function html(source: string, inject = true): Promise<string> {
  const res = new Response(source, { headers: { 'content-type': 'text/html' } });
  return rewriteHtml(res, 5173, inject).text();
}

describe('rewriteHtml', () => {
  test('root-absolute attributes move under the prefix; others stay', async () => {
    const out = await html(
      '<!doctype html><html><head><link rel="stylesheet" href="/style.css"><script type="module" src="/src/main.ts"></script></head>' +
        '<body><a href="/about">a</a><a href="rel">r</a><img src="/logo.png" srcset="/logo@2x.png 2x">' +
        '<form action="/login"><button formaction="/other"></button></form><a href="https://example.com/">x</a></body></html>',
    );
    expect(out).toContain('href="/p/5173/style.css"');
    expect(out).toContain('src="/p/5173/src/main.ts"');
    expect(out).toContain('href="/p/5173/about"');
    expect(out).toContain('href="rel"');
    expect(out).toContain('src="/p/5173/logo.png"');
    expect(out).toContain('srcset="/p/5173/logo@2x.png 2x"');
    expect(out).toContain('action="/p/5173/login"');
    expect(out).toContain('formaction="/p/5173/other"');
    expect(out).toContain('href="https://example.com/"');
  });

  const TAG = '<script src="/p/5173/__wandr/preview.js"></script>';

  test('the preview script goes first: inside <html>, before anything of the page', async () => {
    const out = await html('<!doctype html><html><head><script src="/a.js"></script></head></html>');
    expect(out.indexOf(TAG)).toBeGreaterThan(out.indexOf('<html>'));
    expect(out.indexOf(TAG)).toBeLessThan(out.indexOf('<head>'));
    expect(out.split(TAG).length).toBe(2);
    // A file of the preview's own, not inline: a policy of script-src 'self' allows it.
    expect(out).not.toContain('__wandrPreview');
  });

  test('a page without <html> or <head> still gets it before its first element', async () => {
    const out = await html('<title>t</title><script src="/a.js"></script>');
    expect(out.startsWith(TAG)).toBe(true);
  });

  test('with the nonce the page policy wants', async () => {
    const res = new Response('<html><head></head></html>', { headers: { 'content-type': 'text/html' } });
    expect(await rewriteHtml(res, 5173, true, 'n0nce').text()).toContain(
      '<script src="/p/5173/__wandr/preview.js" nonce="n0nce"></script>',
    );
  });

  test('scheme-relative URLs to the dev server move under the prefix', async () => {
    const out = await html('<script type="module" src="//localhost:5173/@vite/client"></script>');
    expect(out).toContain('src="/p/5173/@vite/client"');
  });

  test('bytes in another encoding pass through as they are', async () => {
    const page = new Uint8Array([
      ...new TextEncoder().encode('<meta charset="iso-8859-1"><a href="/x">caf'),
      0xe9,
      ...new TextEncoder().encode('</a>'),
    ]);
    const res = new Response(page, { headers: { 'content-type': 'text/html' } });
    const out = new Uint8Array(await rewriteHtml(res, 5173, false).arrayBuffer());
    expect(Buffer.from(out).toString('latin1')).toBe(
      '<meta charset="iso-8859-1"><a href="/p/5173/x">café</a>',
    );
  });

  test('a fragment fetched by a script is rewritten without the script', async () => {
    const out = await html('<div><a href="/x">x</a></div>', false);
    expect(out).toBe('<div><a href="/p/5173/x">x</a></div>');
  });
});

const SCRIPT_PARAMS = ['window', 'location', 'history', 'navigator', 'XMLHttpRequest'];

/** Runs the preview script with these stand-ins for the page's globals. */
function runScript(args: unknown[]): void {
  const script: unknown = Reflect.construct(Function, [...SCRIPT_PARAMS, previewScript(5173)]);
  if (typeof script !== 'function') throw new Error('no script');
  Reflect.apply(script, undefined, args);
}

const call = (f: unknown, self: unknown, ...args: unknown[]): unknown =>
  typeof f === 'function' ? Reflect.apply(f, self, args) : undefined;

/** A fake page at `href`, with the script run in it; `seen` is what its APIs were given. */
function fakePage(href: string): {
  seen: unknown[];
  win: Record<string, unknown>;
  xhr: { open(m: string, u: unknown): void };
  history: Record<string, unknown>;
  navigator: { serviceWorker: { register: (u: unknown, o?: unknown) => unknown } };
} {
  const seen: unknown[] = [];
  const FakeSocket = function (url: unknown): void {
    seen.push(url);
  };
  class FakeXhr {
    open(_m: string, url: unknown): void {
      seen.push(url);
    }
  }
  const history: Record<string, unknown> = {
    pushState: (_s: unknown, _t: string, u?: unknown) => seen.push(u),
    replaceState: (_s: unknown, _t: string, u?: unknown) => seen.push(u),
  };
  const win: Record<string, unknown> = { fetch: (u: unknown) => seen.push(u), WebSocket: FakeSocket };
  const navigator = { serviceWorker: { register: (u: unknown, o?: unknown) => seen.push([u, o]) } };
  runScript([win, new URL(href), history, navigator, FakeXhr]);
  return { seen, win, xhr: new FakeXhr(), history, navigator };
}

describe('previewScript', () => {
  test('fetch, XMLHttpRequest, WebSocket, history and service workers get the prefix', () => {
    const { seen, win, xhr, history, navigator } = fakePage('https://box.example.ts.net/p/5173/page');
    call(win['fetch'], win, '/api/items');
    call(win['fetch'], win, 'relative');
    call(win['fetch'], win, 'http://localhost:5173/x');
    call(win['fetch'], win, 'https://other.example/y');
    call(win['fetch'], win, '//127.0.0.1:5173/z');
    xhr.open('GET', '/xhr');
    const Ws = win['WebSocket'];
    if (typeof Ws === 'function') {
      Reflect.construct(Ws, ['wss://box.example.ts.net/?token=t']);
      Reflect.construct(Ws, ['ws://localhost:5173/']);
    }
    call(history['pushState'], history, null, '', '/about');
    call(history['replaceState'], history, null, '', '/p/5173/kept');
    navigator.serviceWorker.register('/sw.js', { scope: '/' });
    expect(seen).toEqual([
      '/p/5173/api/items',
      'relative',
      'https://box.example.ts.net/p/5173/x',
      'https://other.example/y',
      'https://box.example.ts.net/p/5173/z',
      '/p/5173/xhr',
      'wss://box.example.ts.net/p/5173/?token=t',
      'wss://box.example.ts.net/p/5173/',
      '/p/5173/about',
      '/p/5173/kept',
      ['/p/5173/sw.js', { scope: '/p/5173/' }],
    ]);
  });

  test('running it twice patches once', () => {
    const { seen, win } = fakePage('http://127.0.0.1:7777/p/5173/');
    runScript([win, new URL('http://127.0.0.1:7777/p/5173/'), {}, {}, { prototype: {} }]);
    call(win['fetch'], win, '/x');
    expect(seen).toEqual(['/p/5173/x']);
  });
});
