import { networkInterfaces } from 'node:os';
import type { ConnectionInfo } from '@wandr/protocol';
import { describeError, log } from '../log.ts';
import { detectTailscale, startTailscaleServe } from './tailscale.ts';
import { isLoopbackUrl } from './transport.ts';
import { startQuickTunnel, type Tunnel } from './tunnel.ts';

export type UrlSource = 'explicit' | 'tunnel' | 'tailscale' | 'lan' | 'local';

export interface PublicUrl {
  url: string;
  source: UrlSource;
  /** A phone can open it (it is not a loopback URL). */
  phoneReachable: boolean;
  /** https, or loopback http. */
  secure: boolean;
  /** Helper process (tunnel / tailscale serve) to stop on exit. */
  helper?: Tunnel;
}

const VIRTUAL_IFACE = /^(?:docker|br-|veth|virbr|vmnet|utun|tun|tap|lo|awdl|llw|bridge|zt|tailscale)/;

function privateRank(ip: string): number {
  if (ip.startsWith('192.168.')) return 0;
  if (ip.startsWith('10.')) return 1;
  if (/^172\.(?:1[6-9]|2\d|3[01])\./.test(ip)) return 2;
  if (ip.startsWith('100.')) return 4; // CGNAT / Tailscale without the CLI
  return 3;
}

/** Best LAN IPv4 address, preferring physical interfaces and private ranges. */
export function detectLanAddress(): string | undefined {
  const candidates: Array<{ ip: string; rank: number }> = [];
  for (const [name, addrs] of Object.entries(networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family !== 'IPv4' || a.internal || a.address.startsWith('169.254.')) continue;
      candidates.push({ ip: a.address, rank: privateRank(a.address) + (VIRTUAL_IFACE.test(name) ? 10 : 0) });
    }
  }
  candidates.sort((a, b) => a.rank - b.rank);
  return candidates[0]?.ip;
}

function formatHost(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

export interface ResolveOptions {
  /** --url, already validated as https or loopback http. */
  explicit?: string;
  /** --tunnel: Cloudflare quick tunnel. */
  tunnel: boolean;
  /** --insecure: advertise plain http on the network. */
  insecure: boolean;
  /** Try tailscale serve when nothing else was asked for. A public tunnel is never automatic. */
  auto: boolean;
  bindHost: string;
  port: number;
  /** How long `tailscale status` may take. Startup must not wait on it; a later try can. */
  statusTimeoutMs?: number;
}

/** What the last failed helper said: one that fails the same way on every retry says it once. */
let lastFailure: string | undefined;

async function tryHelper(
  name: string,
  start: () => Promise<Tunnel | undefined>,
): Promise<Tunnel | undefined> {
  try {
    const helper = await start();
    if (helper !== undefined) lastFailure = undefined;
    return helper;
  } catch (err) {
    const failure = `${name} failed: ${describeError(err)}`;
    if (failure !== lastFailure) log.warn(failure);
    lastFailure = failure;
    return undefined;
  }
}

/**
 * explicit --url > --tunnel > --insecure LAN URL > auto (tailscale serve,
 * private to the user's own devices) > loopback only. A public tunnel is
 * opt-in only. Never yields plain http beyond loopback
 * unless `insecure`.
 */
export async function resolvePublicUrl(opts: ResolveOptions): Promise<PublicUrl> {
  const local: PublicUrl = {
    url: `http://localhost:${opts.port}`,
    source: 'local',
    phoneReachable: false,
    secure: true,
  };
  if (opts.explicit !== undefined) {
    const url = opts.explicit.replace(/\/+$/, '');
    return { url, source: 'explicit', phoneReachable: !isLoopbackUrl(url), secure: true };
  }
  if (opts.tunnel) {
    const helper = await tryHelper('cloudflared tunnel', () => startQuickTunnel(opts.port));
    if (helper !== undefined)
      return { url: helper.url, source: 'tunnel', phoneReachable: true, secure: true, helper };
  }
  if (opts.insecure) {
    const specific = opts.bindHost !== '0.0.0.0' && opts.bindHost !== '::' ? opts.bindHost : undefined;
    const host = specific ?? (await detectTailscale()) ?? detectLanAddress();
    if (host === undefined) return local;
    const url = `http://${formatHost(host)}:${opts.port}`;
    return { url, source: 'lan', phoneReachable: !isLoopbackUrl(url), secure: isLoopbackUrl(url) };
  }
  if (opts.auto) {
    const ts = await tryHelper('tailscale serve', () => startTailscaleServe(opts.port, opts.statusTimeoutMs));
    if (ts !== undefined)
      return { url: ts.url, source: 'tailscale', phoneReachable: true, secure: true, helper: ts };
  }
  return local;
}

const RETRY_MIN_MS = 2000;
const RETRY_MAX_MS = 60_000;

/**
 * Keeps the https proxy the daemon asked for (tailscale serve, cloudflared) for as
 * long as the daemon runs: starts it again when it exits, and keeps trying while
 * there is none (Tailscale slow to answer at startup, not running or not signed in
 * yet), waiting longer after each try. `onChange` gets the new answer whenever the
 * URL changed. With --url, --insecure or --local no proxy was asked for, and none is
 * ever started.
 */
export function keepPublicUrl(
  opts: ResolveOptions,
  first: PublicUrl,
  onChange: (next: PublicUrl) => void,
): { stop(): void } {
  let current = first;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = async (): Promise<void> => {
    let delay = RETRY_MIN_MS;
    for (;;) {
      const { helper, url } = current;
      if (helper !== undefined) {
        const since = Date.now();
        // oxlint-disable-next-line no-await-in-loop -- one step after the other, for as long as the daemon runs
        await helper.exited;
        if (stopped) return;
        log.warn(`${helper.name} exited: ${url} does not work until it is back`);
        // One that had been up for a while is started again quickly; one that keeps dying is not.
        if (Date.now() - since > RETRY_MAX_MS) delay = RETRY_MIN_MS;
      }
      // oxlint-disable-next-line no-await-in-loop -- see above
      await new Promise((resolve) => {
        timer = setTimeout(resolve, delay);
      });
      delay = Math.min(delay * 2, RETRY_MAX_MS);
      // oxlint-disable-next-line no-await-in-loop -- see above
      const next = await resolvePublicUrl({ ...opts, statusTimeoutMs: 10_000 });
      if (stopped) {
        next.helper?.stop();
        return;
      }
      if (next.helper !== undefined) log.info(`${next.helper.name} is running: ${next.url}`);
      const changed = next.url !== current.url;
      current = next;
      if (changed) onChange(next);
    }
  };
  if (opts.explicit === undefined && (opts.tunnel || (opts.auto && !opts.insecure))) void run();
  return {
    stop() {
      stopped = true;
      clearTimeout(timer);
      current.helper?.stop();
    },
  };
}

/** HostInfo.connection for a resolved URL. */
export function connectionInfo(u: Pick<PublicUrl, 'source' | 'secure' | 'phoneReachable'>): ConnectionInfo {
  const mode: ConnectionInfo['mode'] =
    u.source === 'explicit'
      ? u.phoneReachable
        ? 'url'
        : 'local'
      : u.source === 'local'
        ? 'local'
        : u.source;
  return { mode, secure: u.secure };
}
