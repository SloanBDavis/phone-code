import { describe, expect, test } from 'bun:test';
import { PREVIEW_HTTPS_PORT, serveArgs } from '../net/tailscale.ts';
import { previewOriginFor } from './origin.ts';

test('tailscale serve: the app on 443, previews on 8443', () => {
  expect(serveArgs(7777)).toEqual(['serve', 'http://127.0.0.1:7777']);
  expect(serveArgs(7778, PREVIEW_HTTPS_PORT)).toEqual(['serve', '--https=8443', 'http://127.0.0.1:7778']);
});

/** The app's address, as resolvePublicUrl answers it. */
const at = (
  url: string,
  source: 'tailscale' | 'lan' | 'local' | 'explicit' | 'tunnel',
  reach = true,
): { url: string; source: typeof source; phoneReachable: boolean } => ({
  url,
  source,
  phoneReachable: reach,
});

describe('previewOriginFor', () => {
  test('Tailscale: a second serve', () => {
    expect(previewOriginFor(at('https://box.tail.ts.net', 'tailscale'), 7778, undefined)).toBe('tailscale');
  });

  test('LAN and this computer: the same host, the preview port', () => {
    expect(previewOriginFor(at('http://192.168.1.5:7777', 'lan'), 7778, undefined)).toEqual({
      origin: 'http://192.168.1.5:7778',
    });
    expect(previewOriginFor(at('http://localhost:7777', 'local', false), 40001, undefined)).toEqual({
      origin: 'http://localhost:40001',
    });
    // Your own proxy on this computer only (--url http://localhost:…).
    expect(previewOriginFor(at('http://localhost:9000', 'explicit', false), 7778, undefined)).toEqual({
      origin: 'http://localhost:7778',
    });
  });

  test('Your own proxy and a tunnel: only with WANDR_PREVIEW_URL', () => {
    for (const app of [
      at('https://wandr.example.com', 'explicit'),
      at('https://a-b.trycloudflare.com', 'tunnel'),
    ]) {
      const none = previewOriginFor(app, 7778, undefined);
      expect(none).toEqual({ unavailable: expect.stringContaining('WANDR_PREVIEW_URL') });
      expect(previewOriginFor(app, 7778, 'https://previews.example.com/')).toEqual({
        origin: 'https://previews.example.com',
      });
    }
  });

  test('WANDR_PREVIEW_URL must be https (or loopback)', () => {
    expect(
      previewOriginFor(at('https://x.example', 'explicit'), 7778, 'http://previews.example.com'),
    ).toEqual({
      unavailable: expect.stringContaining('https'),
    });
    expect(previewOriginFor(at('https://x.example', 'explicit'), 7778, 'http://localhost:7778')).toEqual({
      origin: 'http://localhost:7778',
    });
  });
});
