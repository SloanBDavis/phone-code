/**
 * The previews' own listener. It serves the preview proxy and nothing else:
 * no app, no API, no socket of wandr's. Bound like the app's listener
 * (loopback unless --insecure or --host), on the app's port + 1 when that is
 * free, else on any free port.
 */
import { hostAllowed } from '../http/server.ts';
import { log } from '../log.ts';
import { arrivedOverHttps, transportRefusal } from '../net/transport.ts';
import type { PreviewProxy, PreviewSocket } from './proxy.ts';

export interface PreviewWsData {
  preview?: PreviewSocket;
}

export interface PreviewServerOptions {
  hostname: string;
  /** Tried first; any free port when it is taken. */
  port: number;
  proxy: PreviewProxy;
  /** Plain http from the network is allowed (--insecure). */
  insecure: boolean;
  /** The previews' origin: its host is the one this listener answers to. */
  origin: () => string | undefined;
}

const HSTS = 'max-age=31536000';

function text(status: number, body: string): Response {
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' },
  });
}

export function startPreviewServer(opts: PreviewServerOptions): Bun.Server<PreviewWsData> {
  const originHost = (): string | undefined => {
    const o = opts.origin();
    return o === undefined ? undefined : new URL(o).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  };

  const route = async (
    req: Request,
    server: Bun.Server<PreviewWsData>,
    url: URL,
    ip: string,
  ): Promise<Response | undefined> => {
    // DNS rebinding: only the previews' own host (or loopback, an IP address).
    if (!hostAllowed(req.headers.get('host'), originHost())) return text(421, 'Unknown host.');
    if (!opts.insecure) {
      const refusal = transportRefusal(req, ip);
      if (refusal !== undefined) return text(403, refusal);
    }
    const path = url.pathname;
    if (path === '/p' || path.startsWith('/p/')) {
      return opts.proxy.handle(
        req,
        url,
        ip,
        (r, socket, protocol) =>
          server.upgrade(r, {
            data: { preview: socket },
            ...(protocol === null ? {} : { headers: { 'Sec-WebSocket-Protocol': protocol } }),
          }),
        () => server.timeout(req, 0),
      );
    }
    // A preview page's request that left its prefix goes back into it.
    return opts.proxy.fallback(req, url, ip) ?? text(404, 'Not found.');
  };

  const options: Bun.Serve.Options<PreviewWsData> = {
    hostname: opts.hostname,
    port: opts.port,
    async fetch(req, server) {
      const url = new URL(req.url);
      const ip = server.requestIP(req)?.address ?? 'unknown';
      const res = await route(req, server, url, ip);
      if (res !== undefined && arrivedOverHttps(req, ip, opts.origin()))
        res.headers.set('Strict-Transport-Security', HSTS);
      return res;
    },
    error(err) {
      log.error('preview handler failed', err);
      return text(500, 'Internal error');
    },
    websocket: {
      maxPayloadLength: 32 * 1024 * 1024,
      backpressureLimit: 32 * 1024 * 1024,
      closeOnBackpressureLimit: false,
      idleTimeout: 120,
      sendPings: true,
      open: (ws) => opts.proxy.opened(ws),
      message: (ws, message) => opts.proxy.message(ws, message),
      close: (ws, code, reason) => opts.proxy.closed(ws, code, reason),
    },
  };
  try {
    return Bun.serve<PreviewWsData>(options);
  } catch (err) {
    const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
    if (code !== 'EADDRINUSE') throw err;
    return Bun.serve<PreviewWsData>({ ...options, port: 0 });
  }
}
