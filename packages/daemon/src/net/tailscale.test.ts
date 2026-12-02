import { describe, expect, test } from 'bun:test';
import { servePortUse } from './tailscale.ts';

/** A `tailscale serve status --json` config serving `target` on `host:port`. */
const site = (port: number, target: string, path = '/'): Record<string, unknown> => ({
  TCP: { [String(port)]: { HTTPS: true } },
  Web: { [`box.tail.ts.net:${port}`]: { Handlers: { [path]: { Proxy: target } } } },
});

describe('servePortUse: who holds https port 8443', () => {
  test('nothing served, or only the app on 443: free', () => {
    expect(servePortUse({}, 8443, 7778)).toEqual({ kind: 'free' });
    expect(servePortUse({ Foreground: { s1: site(443, 'http://127.0.0.1:7777') } }, 8443, 7778)).toEqual({
      kind: 'free',
    });
    // An older CLI without `serve status --json`: nothing known, serve as before.
    expect(servePortUse(undefined, 8443, 7778)).toEqual({ kind: 'free' });
  });

  test('already the proxy to the preview listener (a leftover, or a serve of our own): reused', () => {
    expect(servePortUse(site(8443, 'http://127.0.0.1:7778'), 8443, 7778)).toEqual({ kind: 'ours' });
    expect(servePortUse({ Foreground: { s2: site(8443, 'http://localhost:7778/') } }, 8443, 7778)).toEqual({
      kind: 'ours',
    });
  });

  test("the user's own config, or a leftover pointing elsewhere: taken, and said what it is", () => {
    expect(servePortUse(site(8443, 'http://127.0.0.1:3000'), 8443, 7778)).toEqual({
      kind: 'taken',
      what: 'http://127.0.0.1:3000',
    });
    // The preview port, but more than wandr would serve.
    const more = site(8443, 'http://127.0.0.1:7778');
    const web = more['Web'];
    if (typeof web === 'object' && web !== null)
      Reflect.set(web, 'box.tail.ts.net:8443', {
        Handlers: { '/': { Proxy: 'http://127.0.0.1:7778' }, '/api': { Proxy: 'http://127.0.0.1:9000' } },
      });
    expect(servePortUse(more, 8443, 7778)).toEqual({
      kind: 'taken',
      what: 'http://127.0.0.1:7778, /api -> http://127.0.0.1:9000',
    });
    expect(servePortUse({ TCP: { '8443': { TCPForward: '127.0.0.1:22' } } }, 8443, 7778)).toEqual({
      kind: 'taken',
      what: 'a TCP forward to 127.0.0.1:22',
    });
    expect(
      servePortUse(
        { Web: { 'box.tail.ts.net:8443': { Handlers: { '/': { Path: '/srv/www' } } } } },
        8443,
        7778,
      ),
    ).toEqual({ kind: 'taken', what: 'something on /' });
  });
});
