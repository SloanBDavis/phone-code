/**
 * The preview proxy: `/p/<port>/...` on the previews' origin (server.ts) is
 * `http://localhost:<port>/...` on this computer, for any method, with
 * streamed bodies and WebSocket upgrades (dev servers reload pages over one).
 *
 * - Only loopback, never the daemon's own port, and only an address a server
 *   of this user's holds, checked again on every request (ports.ts).
 * - Every request needs the preview cookie (auth.ts); the ticket that sets it
 *   is spent with a redirect that takes it out of the address.
 * - Responses may be framed by wandr's page: X-Frame-Options and CSP
 *   frame-ancestors from the app are replaced by `frame-ancestors` naming
 *   wandr's own origins.
 *   Headers that would reach beyond the prefix are dropped (HSTS,
 *   Clear-Site-Data, Service-Worker-Allowed) or moved into it (rewrite.ts).
 * - Pages are rewritten (rewrite.ts); every other body streams through as it
 *   comes. A server that does not answer within a minute gets a 504.
 */
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';
import type { ServerWebSocket } from 'bun';
import { log } from '../log.ts';
import { arrivedOverHttps } from '../net/transport.ts';
import { COOKIE_NAME, cookieFrom, type PreviewAuth, TICKET_PARAM } from './auth.ts';
import type { PortTarget } from './ports.ts';
import {
  prefixOf,
  previewScript,
  rewriteHtml,
  rewriteLink,
  rewriteSetCookie,
  rewriteUrl,
  SCRIPT_PATH,
  scriptNonce,
  upstreamCookie,
  withoutFrameAncestors,
} from './rewrite.ts';

const HEADERS_TIMEOUT_MS = 60_000;
const WS_OPEN_TIMEOUT_MS = 10_000;
/** A compressed page is unpacked whole (pages are asked for uncompressed; few servers insist). */
const MAX_PACKED_HTML = 8 * 1024 * 1024;
/** What it may unpack to: past this it is not rewritten but refused, so a small bomb cannot fill memory. */
const MAX_UNPACKED_HTML = 32 * 1024 * 1024;
/** Bytes a preview socket may have waiting in either direction before it is closed. */
const WS_BUFFER_LIMIT = 16 * 1024 * 1024;

/** Hop-by-hop headers, and what a proxy in front of the daemon added. Never passed on. */
const DROP_REQUEST = new Set([
  'connection',
  'keep-alive',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'cookie',
  'origin',
  'referer',
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-port',
  'x-real-ip',
  'cf-connecting-ip',
  'cf-visitor',
  'cf-ray',
  'cf-ipcountry',
  'cdn-loop',
  'tailscale-user-login',
  'tailscale-user-name',
  'tailscale-user-profile-pic',
  'tailscale-headers-info',
]);

/** Response headers that would reach beyond the preview, or break framing it. */
const DROP_RESPONSE = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'trailer',
  'upgrade',
  'x-frame-options',
  'strict-transport-security',
  'clear-site-data',
  'service-worker-allowed',
  'alt-svc',
  'referrer-policy',
  'content-security-policy',
  'content-security-policy-report-only',
  'set-cookie',
  'location',
  'link',
]);

/** One proxied WebSocket: the phone's side (`client`, once open) and the server's. */
export interface PreviewSocket {
  upstream: WebSocket;
  /** What the server sent before the phone's side was open. */
  early: Array<string | ArrayBuffer>;
  client?: ServerWebSocket<{ preview?: PreviewSocket }>;
  closed: boolean;
}

type Upgrader = (req: Request, socket: PreviewSocket, protocol: string | null) => boolean;

/** `/p/<port>` or `/p/<port>/...`: the port and the path the app sees. */
export function matchPreview(path: string): { port: number; rest: string } | undefined {
  const m = /^\/p\/(\d{1,5})(\/.*)?$/.exec(path);
  const port = Number(m?.[1]);
  if (m === null || !(port >= 1 && port <= 65535)) return undefined;
  return { port, rest: m[2] ?? '' };
}

const esc = (s: string): string => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

/** A small page for a refused or failed preview, framable by wandr's own pages (`ancestors`). */
function page(ancestors: string, status: number, title: string, text: string): Response {
  const body = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${esc(title)}</title><body style="font:16px/1.45 system-ui,sans-serif;margin:0;padding:32px 24px;color:#3f3f46;background:#fafafa">
<h1 style="font-size:19px;margin:0 0 8px;color:#18181b">${esc(title)}</h1><p style="margin:0">${esc(text)}</p></body>`;
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; frame-ancestors ${ancestors}`,
    },
  });
}

/** The preview script (rewrite.ts), a file of the preview's own so a policy allowing 'self' allows it. */
function script(port: number): Response {
  return new Response(previewScript(port), {
    headers: {
      'Content-Type': 'text/javascript; charset=utf-8',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

/** A request the browser makes to show a page (a frame, a tab), not one a script makes. */
function isDocument(req: Request): boolean {
  const dest = req.headers.get('sec-fetch-dest');
  if (dest !== null) return dest === 'document' || dest === 'iframe' || dest === 'frame';
  return req.method === 'GET' && (req.headers.get('accept') ?? '').includes('text/html');
}

function refuse(ancestors: string, req: Request, status: number, title: string, text: string): Response {
  if (isDocument(req)) return page(ancestors, status, title, text);
  return new Response(text, {
    status,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

/** WebSocket close codes a server may send on (1005, 1006 and 1015 only ever describe a close). */
function sendableCode(code: number): number {
  return code === 1000 ||
    (code >= 1001 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) ||
    (code >= 3000 && code <= 4999)
    ? code
    : 1000;
}

export class PreviewProxy {
  /** Long-lived things open for each device (sockets, event streams): closed when it is revoked. */
  private readonly live = new Map<string, Set<() => void>>();

  constructor(
    readonly auth: PreviewAuth,
    /** Where a port is reached, if a server of this user's holds it (PortScanner). */
    private readonly ports: { target(port: number): Promise<PortTarget> },
    private readonly selfPorts: () => readonly number[],
    /** The previews' origin (its scheme says whether cookies are Secure). */
    private readonly previewOrigin: () => string | undefined,
    /** Who may frame a preview: wandr's own origins (`frame-ancestors` sources). */
    private readonly frameAncestors: () => string,
  ) {}

  /** The device was revoked: end its previews' sockets and streams. */
  closeDevice(deviceId: string): void {
    const set = this.live.get(deviceId);
    this.live.delete(deviceId);
    for (const close of set ?? []) close();
  }

  private track(deviceId: string, close: () => void): () => void {
    let set = this.live.get(deviceId);
    if (set === undefined) {
      set = new Set();
      this.live.set(deviceId, set);
    }
    set.add(close);
    return () => {
      set.delete(close);
      if (set.size === 0 && this.live.get(deviceId) === set) this.live.delete(deviceId);
    };
  }

  /**
   * This origin as the browser sees it (Host was checked before: server.ts). The
   * previews' origin when the request is for its host: a proxy in front (tailscale
   * serve on 8443) may not pass the port or the scheme on.
   */
  private origin(req: Request, ip: string): string {
    const host = req.headers.get('host') ?? 'localhost';
    const known = this.previewOrigin();
    if (known !== undefined && new URL(known).hostname === new URL(`http://${host}`).hostname) return known;
    const https = arrivedOverHttps(req, ip, known);
    return `${https ? 'https' : 'http'}://${host}`;
  }

  /**
   * A request from a preview page that left its prefix (a module importing
   * `/src/main.ts`, a font in a stylesheet, `location.href = '/about'`): the
   * page that asked is in Referer, under `/p/<port>/`, so send it there.
   * Only previews live on this origin, so nothing else is taken for one.
   */
  fallback(req: Request, url: URL, ip: string): Response | undefined {
    const referer = req.headers.get('referer');
    if (referer === null || url.pathname.startsWith('/p/')) return undefined;
    let from: URL;
    try {
      from = new URL(referer);
    } catch {
      return undefined;
    }
    if (from.origin !== this.origin(req, ip)) return undefined;
    const m = matchPreview(from.pathname);
    if (m === undefined || this.selfPorts().includes(m.port)) return undefined;
    return new Response(null, {
      status: 307,
      headers: {
        Location: `${prefixOf(m.port)}${url.pathname}${url.search}`,
        'Cache-Control': 'no-store',
      },
    });
  }

  /** `/p/<port>/...`. Undefined when the request became a WebSocket. */
  async handle(
    req: Request,
    url: URL,
    ip: string,
    upgrade: Upgrader,
    noTimeout: () => void,
  ): Promise<Response | undefined> {
    const m = matchPreview(url.pathname);
    if (m === undefined || this.selfPorts().includes(m.port))
      return refuse(this.frameAncestors(), req, 404, 'Not a preview', 'There is no preview at this address.');
    const { port } = m;
    // The cookie is for /p/<port>/: without the slash the browser would not send it.
    if (m.rest === '')
      return new Response(null, { status: 308, headers: { Location: `${prefixOf(port)}/${url.search}` } });

    const ticket = url.searchParams.get(TICKET_PARAM);
    if (ticket !== null) return this.redeem(req, url, ip, port, ticket);

    const deviceId = this.auth.verify(cookieFrom(req.headers.get('cookie'), COOKIE_NAME) ?? '', port);
    if (deviceId === undefined) {
      return refuse(
        this.frameAncestors(),
        req,
        401,
        'Open this preview from wandr',
        'This address works only in the wandr app on a paired device. Open the preview again from the chat or terminal that started the server.',
      );
    }
    if (m.rest === SCRIPT_PATH) return script(port);
    // Checked on every request, not only when the ticket was given: the server may
    // have stopped since, and another user's taken the port.
    const where = await this.ports.target(port);
    if ('refusal' in where) {
      return where.refusal === 'foreign'
        ? refuse(
            this.frameAncestors(),
            req,
            403,
            `localhost:${port} is not yours`,
            'Another user of this computer runs the server on this port. Only your own servers can be previewed.',
          )
        : refuse(
            this.frameAncestors(),
            req,
            502,
            `Nothing answers on localhost:${port}`,
            'The server may have stopped, or still be starting. Reload in a moment.',
          );
    }
    // A dev server can take a while to compile a page, and event streams stay open: the
    // daemon's idle timeout is not for them (forward() has its own for the answer to start).
    noTimeout();
    const target = `${where.host}:${port}${m.rest}${url.search}`;
    if (req.headers.get('upgrade')?.toLowerCase() === 'websocket')
      return this.socket(req, ip, port, deviceId, target, upgrade);
    return this.forward(req, ip, port, deviceId, target);
  }

  /** Spends a ticket: the cookie, and the same address without the ticket. */
  private redeem(req: Request, url: URL, ip: string, port: number, ticket: string): Response {
    const deviceId =
      req.method === 'GET' || req.method === 'HEAD' ? this.auth.redeem(ticket, port) : undefined;
    if (deviceId === undefined) {
      return refuse(
        this.frameAncestors(),
        req,
        401,
        'This preview link has expired',
        'Preview links work once, for a minute. Open the preview again from wandr.',
      );
    }
    const clean = new URL(url);
    clean.searchParams.delete(TICKET_PARAM);
    const secure = this.origin(req, ip).startsWith('https:');
    return new Response(null, {
      status: 302,
      headers: {
        Location: `${clean.pathname}${clean.search}`,
        'Set-Cookie': this.auth.setCookie(deviceId, port, secure),
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
      },
    });
  }

  /** The request as the app's server should see it: from its own address, without wandr's cookie. */
  private upstreamHeaders(req: Request, ip: string, port: number, document: boolean): Headers {
    const out = new Headers();
    for (const [k, v] of req.headers) if (!DROP_REQUEST.has(k)) out.set(k, v);
    const self = `http://localhost:${port}`;
    out.set('host', `localhost:${port}`);
    const cookie = upstreamCookie(req.headers.get('cookie'));
    if (cookie !== undefined) out.set('cookie', cookie);
    // Its own pages asked: say so in its terms, so dev servers that check where requests come from agree.
    const origin = this.origin(req, ip);
    const sent = req.headers.get('origin');
    if (sent !== null) out.set('origin', sent === origin ? self : sent);
    const referer = req.headers.get('referer');
    if (referer?.startsWith(`${origin}${prefixOf(port)}/`) === true)
      out.set('referer', `${self}${referer.slice(origin.length + prefixOf(port).length)}`);
    // Pages are rewritten: ask for them uncompressed.
    if (document) out.set('accept-encoding', 'identity');
    return out;
  }

  private async forward(
    req: Request,
    ip: string,
    port: number,
    deviceId: string,
    target: string,
  ): Promise<Response> {
    const document = isDocument(req);
    const aborter = new AbortController();
    const onClientGone = (): void => aborter.abort();
    req.signal.addEventListener('abort', onClientGone, { once: true });
    const timer = setTimeout(() => aborter.abort(), HEADERS_TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetch(`http://${target}`, {
        method: req.method,
        headers: this.upstreamHeaders(req, ip, port, document),
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : req.body,
        redirect: 'manual',
        decompress: false,
        signal: aborter.signal,
      });
    } catch (err) {
      req.signal.removeEventListener('abort', onClientGone);
      if (aborter.signal.aborted && !req.signal.aborted)
        return refuse(
          this.frameAncestors(),
          req,
          504,
          `localhost:${port} did not answer`,
          'The server took longer than a minute.',
        );
      log.debug(`preview of :${port} failed`, err);
      return refuse(
        this.frameAncestors(),
        req,
        502,
        `Nothing answers on localhost:${port}`,
        'The server may have stopped, or still be starting. Reload in a moment.',
      );
    } finally {
      clearTimeout(timer);
    }
    const headers = this.responseHeaders(res, port);
    const type = res.headers.get('content-type') ?? '';
    const empty = req.method === 'HEAD' || res.status === 204 || res.status === 304 || res.body === null;
    // Pages are rewritten byte for byte, in whatever encoding they are: their Content-Type stays.
    if (!empty && /^text\/html\b/i.test(type)) return this.page(res, headers, port, document);
    if (/^text\/event-stream\b/i.test(type) && res.body !== null) {
      // Open for as long as the app listens: revoking the device ends it.
      const untrack = this.track(deviceId, () => aborter.abort());
      return new Response(endsWith(res.body, untrack), { status: res.status, headers });
    }
    return new Response(empty ? null : res.body, { status: res.status, statusText: res.statusText, headers });
  }

  private responseHeaders(res: Response, port: number): Headers {
    const out = new Headers();
    for (const [k, v] of res.headers) if (!DROP_RESPONSE.has(k)) out.append(k, v);
    const location = res.headers.get('location');
    if (location !== null) out.set('location', rewriteUrl(location, port));
    const link = res.headers.get('link');
    if (link !== null) out.set('link', rewriteLink(link, port));
    for (const c of res.headers.getSetCookie()) {
      const next = rewriteSetCookie(c, port);
      if (next !== undefined) out.append('set-cookie', next);
    }
    for (const name of ['content-security-policy', 'content-security-policy-report-only']) {
      const csp = res.headers.get(name);
      const kept = csp === null ? undefined : withoutFrameAncestors(csp);
      if (kept !== undefined) out.set(name, kept);
    }
    out.append('content-security-policy', `frame-ancestors ${this.frameAncestors()}`);
    // Same-origin requests carry the page they came from (fallback() needs it); others get nothing.
    out.set('referrer-policy', 'same-origin');
    return out;
  }

  private async page(res: Response, headers: Headers, port: number, document: boolean): Promise<Response> {
    // A policy with nonces (or 'strict-dynamic') would block the preview script without its nonce.
    const nonce = scriptNonce(headers.get('content-security-policy') ?? '');
    const encoding = (res.headers.get('content-encoding') ?? '').trim().toLowerCase();
    headers.delete('content-length');
    headers.delete('content-encoding');
    let body: BodyInit | null = res.body;
    if (encoding !== '' && encoding !== 'identity') {
      const packed = await boundedBytes(res, MAX_PACKED_HTML);
      const unpacked = packed === undefined ? undefined : unpack(packed, encoding);
      if (unpacked === undefined)
        return page(
          this.frameAncestors(),
          502,
          'This page could not be shown',
          `The server sent it as ${encoding}: unreadable, or too large to rewrite (over 8 MB packed or 32 MB unpacked).`,
        );
      body = unpacked;
    }
    return rewriteHtml(
      new Response(body, { status: res.status, statusText: res.statusText, headers }),
      port,
      document,
      nonce,
    );
  }

  /** A WebSocket through the proxy: the server's side opens first, so its subprotocol can be answered. */
  private async socket(
    req: Request,
    ip: string,
    port: number,
    deviceId: string,
    target: string,
    upgrade: Upgrader,
  ): Promise<Response | undefined> {
    // Cross-site pages never have the cookie (SameSite=Strict); check where the page is anyway.
    const origin = req.headers.get('origin');
    if (origin !== null && origin !== this.origin(req, ip))
      return new Response('Forbidden origin', { status: 403 });
    const protocols = (req.headers.get('sec-websocket-protocol') ?? '')
      .split(',')
      .map((p) => p.trim())
      .filter((p) => p !== '');
    const headers: Record<string, string> = { origin: `http://localhost:${port}` };
    const cookie = upstreamCookie(req.headers.get('cookie'));
    if (cookie !== undefined) headers['cookie'] = cookie;
    const ua = req.headers.get('user-agent');
    if (ua !== null) headers['user-agent'] = ua;
    const upstream = connect(`ws://${target}`, { headers, protocols, perMessageDeflate: false });
    upstream.binaryType = 'arraybuffer';
    const opened = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), WS_OPEN_TIMEOUT_MS);
      const done = (ok: boolean): void => {
        clearTimeout(timer);
        resolve(ok);
      };
      upstream.addEventListener('open', () => done(true), { once: true });
      upstream.addEventListener('error', () => done(false), { once: true });
      upstream.addEventListener('close', () => done(false), { once: true });
    });
    if (!opened || req.signal.aborted) {
      upstream.close();
      return new Response(`Nothing answers on localhost:${port}`, { status: 502 });
    }
    const sock: PreviewSocket = { upstream, early: [], closed: false };
    const untrack = this.track(deviceId, () => {
      sock.client?.close(4401, 'revoked');
      upstream.close(1000);
    });
    upstream.addEventListener('message', (e: MessageEvent<string | ArrayBuffer>) => {
      const c = sock.client;
      if (c === undefined) {
        sock.early.push(e.data);
        return;
      }
      c.send(e.data);
      if (c.getBufferedAmount() > WS_BUFFER_LIMIT) c.close(1009, 'too much buffered');
    });
    upstream.addEventListener('close', (e) => {
      untrack();
      if (sock.closed) return;
      sock.closed = true;
      sock.client?.close(sendableCode(e.code), e.reason.slice(0, 120));
    });
    if (!upgrade(req, sock, upstream.protocol === '' ? null : upstream.protocol)) {
      untrack();
      upstream.close();
      return new Response('Expected a websocket', { status: 426 });
    }
    return undefined;
  }

  // ------------------------------------------------- the phone's side of a socket

  opened(ws: ServerWebSocket<{ preview?: PreviewSocket }>): void {
    const sock = ws.data.preview;
    if (sock === undefined) return;
    if (sock.closed) {
      ws.close(1000);
      return;
    }
    sock.client = ws;
    for (const m of sock.early.splice(0)) ws.send(m);
  }

  message(ws: ServerWebSocket<{ preview?: PreviewSocket }>, message: string | Buffer): void {
    const sock = ws.data.preview;
    if (sock === undefined || sock.upstream.readyState !== WebSocket.OPEN) return;
    sock.upstream.send(typeof message === 'string' ? message : new Uint8Array(message));
    if (sock.upstream.bufferedAmount > WS_BUFFER_LIMIT) ws.close(1009, 'too much buffered');
  }

  closed(ws: ServerWebSocket<{ preview?: PreviewSocket }>, code: number, reason: string): void {
    const sock = ws.data.preview;
    if (sock === undefined || sock.closed) return;
    sock.closed = true;
    sock.upstream.close(sendableCode(code), reason.slice(0, 120));
  }
}

/**
 * Bun's WebSocket client with its options (headers). The global's type, merged
 * with Node's, only knows the browser's `(url, protocols)` form.
 */
function connect(url: string, options: Bun.WebSocketOptions): WebSocket {
  const ws: unknown = Reflect.construct(WebSocket, [url, options]);
  if (!(ws instanceof WebSocket)) throw new Error('WebSocket did not construct');
  return ws;
}

/** `body`, calling `done` once it ends, fails or is cancelled. */
function endsWith(body: ReadableStream<Uint8Array>, done: () => void): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done: end } = await reader.read();
        if (end) {
          done();
          controller.close();
        } else controller.enqueue(value);
      } catch (err) {
        done();
        controller.error(err);
      }
    },
    async cancel(reason) {
      done();
      await reader.cancel(reason);
    },
  });
}

/** The whole body, or undefined past `max` bytes. */
async function boundedBytes(res: Response, max: number): Promise<Buffer | undefined> {
  const declared = Number(res.headers.get('content-length') ?? '0');
  if (declared > max || res.body === null) return undefined;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.byteLength;
    if (size > max) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** The page unpacked, or undefined when it is unreadable or unpacks past MAX_UNPACKED_HTML. */
function unpack(bytes: Buffer, encoding: string): Uint8Array<ArrayBuffer> | undefined {
  const limit = { maxOutputLength: MAX_UNPACKED_HTML };
  try {
    if (encoding === 'gzip' || encoding === 'x-gzip') return gunzipSync(bytes, limit);
    if (encoding === 'deflate') return inflateSync(bytes, limit);
    if (encoding === 'br') return brotliDecompressSync(bytes, limit);
  } catch {
    return undefined;
  }
  return undefined;
}
