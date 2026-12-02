/**
 * Tailscale integration. `tailscale serve <target>` (Tailscale >= 1.52) runs
 * in the foreground, proxies https://<machine>.<tailnet>.ts.net (port 443,
 * real certificate) to the target, and removes that config when the process
 * is interrupted. UNVERIFIED here: no Tailscale CLI was available while this
 * was written; the command shape follows Tailscale's `serve` documentation.
 */
import { existsSync } from 'node:fs';
import { isRecord, parseJson } from '../util/guards.ts';
import { waitForUrl, type Tunnel } from './tunnel.ts';

const MAC_TAILSCALE = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';

/** The macOS app's bundled CLI (WANDR_TAILSCALE_APP overrides it, for tests on any OS). */
export function macAppCli(): string | undefined {
  const override = process.env['WANDR_TAILSCALE_APP'];
  if (override !== undefined && override !== '') return existsSync(override) ? override : undefined;
  return process.platform === 'darwin' && existsSync(MAC_TAILSCALE) ? MAC_TAILSCALE : undefined;
}

export function tailscaleBin(): string | undefined {
  return Bun.which('tailscale') ?? macAppCli();
}

/** Why the last `tailscale serve` did not give us a URL (shown by `wandr setup`). */
export let lastServeError: string | undefined;

interface TailscaleInfo {
  bin: string;
  /** HTTPS certificate domain, set only when the tailnet has HTTPS enabled. */
  certDomain: string | undefined;
  /** MagicDNS name or 100.x address. */
  address: string | undefined;
}

/**
 * Runs the Tailscale CLI and returns what it printed, when it exits 0. The
 * whole call is raced against a hard deadline and the child is SIGKILLed:
 * the macOS app binary can ignore SIGTERM or keep its stdout open, and
 * startup must never wait on it.
 */
async function cli(bin: string, args: string[], timeoutMs: number): Promise<string | undefined> {
  let proc: Bun.Subprocess<'ignore', 'pipe', 'ignore'> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      proc?.kill('SIGKILL');
      resolve(undefined);
    }, timeoutMs);
  });
  const query = async (): Promise<string | undefined> => {
    proc = Bun.spawn([bin, ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' });
    const text = await new Response(proc.stdout).text();
    return (await proc.exited) === 0 ? text : undefined;
  };
  try {
    return await Promise.race([query(), deadline]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** The Tailscale CLI's status (`tailscale status --json`). */
async function status(timeoutMs = 1500): Promise<TailscaleInfo | undefined> {
  const bin = tailscaleBin();
  if (bin === undefined) return undefined;
  const text = await cli(bin, ['status', '--json'], timeoutMs);
  return text === undefined ? undefined : parseStatus(bin, text);
}

function parseStatus(bin: string, text: string): TailscaleInfo | undefined {
  const st = parseJson(text);
  if (!isRecord(st) || st['BackendState'] !== 'Running') return undefined;
  const self = isRecord(st['Self']) ? st['Self'] : {};
  const tailnet = isRecord(st['CurrentTailnet']) ? st['CurrentTailnet'] : {};
  const certs: unknown = st['CertDomains'];
  const certDomain = Array.isArray(certs) ? certs.find((d): d is string => typeof d === 'string') : undefined;
  const dns = typeof self['DNSName'] === 'string' ? self['DNSName'].replace(/\.$/, '') : '';
  const ips: unknown = self['TailscaleIPs'];
  const ip = Array.isArray(ips)
    ? ips.find((v): v is string => typeof v === 'string' && v.startsWith('100.'))
    : undefined;
  return { bin, certDomain, address: tailnet['MagicDNSEnabled'] === true && dns !== '' ? dns : ip };
}

/** MagicDNS name (or 100.x address) of this machine, if Tailscale is up. */
export async function detectTailscale(): Promise<string | undefined> {
  return (await status())?.address;
}

/**
 * The https port previews are served on, beside the app's 443: their own origin
 * on the same machine name. `tailscale serve` takes only 443, 8443 and 10000.
 */
export const PREVIEW_HTTPS_PORT = 8443;

/** `tailscale serve` arguments: the local port, on 443 or on another https port. */
export function serveArgs(port: number, httpsPort?: number): string[] {
  return ['serve', ...(httpsPort === undefined ? [] : [`--https=${httpsPort}`]), `http://127.0.0.1:${port}`];
}

/**
 * Serve the local port at https://<machine>.<tailnet>.ts.net via `tailscale serve`
 * (with `httpsPort`, at https://<machine>.<tailnet>.ts.net:<httpsPort>).
 * `statusTimeoutMs`: how long `tailscale status` may take to answer.
 */
export async function startTailscaleServe(
  port: number,
  statusTimeoutMs?: number,
  timeoutMs = 15_000,
  httpsPort?: number,
): Promise<Tunnel | undefined> {
  const info = await status(statusTimeoutMs);
  if (info?.certDomain === undefined) return undefined; // not running, or HTTPS not enabled for the tailnet
  return serve(info, info.certDomain, port, timeoutMs, httpsPort);
}

async function serve(
  info: TailscaleInfo,
  certDomain: string,
  port: number,
  timeoutMs: number,
  httpsPort: number | undefined,
): Promise<Tunnel> {
  // What `wandr setup` explains is the app's own serve, not the previews'.
  const record = (error: string | undefined): void => {
    if (httpsPort === undefined) lastServeError = error;
  };
  const proc = Bun.spawn([info.bin, ...serveArgs(port, httpsPort)], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const domain = certDomain.replaceAll('.', '\\.');
  // Foreground serve removes its config on interrupt, like pressing Ctrl+C. When
  // Serve is not enabled for the tailnet it prints a login.tailscale.com link and waits.
  let tunnel;
  try {
    tunnel = await waitForUrl(
      'tailscale serve',
      proc,
      new RegExp(`https://${domain}|https://login\\.tailscale\\.com/f/serve\\S*`),
      timeoutMs,
      'SIGINT',
    );
  } catch (err) {
    record(err instanceof Error ? err.message : String(err));
    throw err;
  }
  if (tunnel.url.startsWith('https://login.tailscale.com/')) {
    tunnel.stop();
    const why = `Serve is not enabled on your tailnet. Enable it here: ${tunnel.url}`;
    record(why);
    throw new Error(why);
  }
  record(undefined);
  return { ...tunnel, url: `https://${certDomain}${httpsPort === undefined ? '' : `:${httpsPort}`}` };
}

/** Who holds an https port of `tailscale serve`, from `tailscale serve status --json`. */
export type ServePortUse = { kind: 'free' } | { kind: 'ours' } | { kind: 'taken'; what: string };

/**
 * Whether `httpsPort` is already served (by the user's own config, a
 * background serve, or another foreground one) and whether that is the proxy
 * to `localPort` that wandr would set up. The status is a ServeConfig: `TCP`
 * by port, `Web` by `host:port` with a handler per path, and `Foreground`
 * with the same per foreground `tailscale serve`.
 */
export function servePortUse(st: unknown, httpsPort: number, localPort: number): ServePortUse {
  const configs = isRecord(st)
    ? [st, ...(isRecord(st['Foreground']) ? Object.values(st['Foreground']).filter(isRecord) : [])]
    : [];
  const targets: string[] = [];
  let found = false;
  for (const config of configs) {
    const tcp = isRecord(config['TCP']) ? config['TCP'][String(httpsPort)] : undefined;
    if (isRecord(tcp)) {
      found = true;
      if (typeof tcp['TCPForward'] === 'string') targets.push(`a TCP forward to ${tcp['TCPForward']}`);
    }
    const web = isRecord(config['Web']) ? config['Web'] : {};
    for (const [hostPort, site] of Object.entries(web)) {
      if (!hostPort.endsWith(`:${httpsPort}`)) continue;
      found = true;
      const handlers = isRecord(site) && isRecord(site['Handlers']) ? site['Handlers'] : {};
      for (const [path, h] of Object.entries(handlers)) {
        const proxy = isRecord(h) && typeof h['Proxy'] === 'string' ? h['Proxy'] : undefined;
        targets.push(
          proxy === undefined ? `something on ${path}` : path === '/' ? proxy : `${path} -> ${proxy}`,
        );
      }
    }
  }
  if (!found) return { kind: 'free' };
  const ours = new RegExp(`^http://(?:127\\.0\\.0\\.1|localhost):${localPort}/?$`);
  if (targets.length > 0 && targets.every((t) => ours.test(t))) return { kind: 'ours' };
  return { kind: 'taken', what: targets.length === 0 ? 'another config' : [...new Set(targets)].join(', ') };
}

/** How previews got their address on this machine's https port 8443. */
export type PreviewServe =
  /** wandr started `tailscale serve` for them; stopping it removes only that. */
  | { kind: 'serving'; tunnel: Tunnel }
  /** The port already proxies to the preview listener (a serve wandr did not start): used, never removed. */
  | { kind: 'reused'; url: string }
  /** Someone else's serve config holds the port: left alone. */
  | { kind: 'taken'; why: string };

/**
 * Serve the preview listener on https port 8443, unless that port is already
 * served: then it is used when it already points at the preview listener,
 * and otherwise left alone. Undefined when Tailscale is not ready.
 */
export async function startPreviewServe(
  port: number,
  statusTimeoutMs = 10_000,
  timeoutMs = 15_000,
): Promise<PreviewServe | undefined> {
  const info = await status(statusTimeoutMs);
  if (info?.certDomain === undefined) return undefined;
  const url = `https://${info.certDomain}:${PREVIEW_HTTPS_PORT}`;
  // An older CLI without `serve status --json` says nothing: then serve as before.
  const text = await cli(info.bin, ['serve', 'status', '--json'], statusTimeoutMs);
  const use = servePortUse(text === undefined ? undefined : parseJson(text), PREVIEW_HTTPS_PORT, port);
  if (use.kind === 'ours') return { kind: 'reused', url };
  if (use.kind === 'taken') {
    return {
      kind: 'taken',
      why: `Previews need https port ${PREVIEW_HTTPS_PORT} of this machine, and your tailscale serve config already uses it (${use.what}). Remove that (tailscale serve --https=${PREVIEW_HTTPS_PORT} off) and start wandr again.`,
    };
  }
  return { kind: 'serving', tunnel: await serve(info, info.certDomain, port, timeoutMs, PREVIEW_HTTPS_PORT) };
}
