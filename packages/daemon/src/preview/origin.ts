/**
 * Where previews are served: an origin of their own, never the app's. A page
 * on the app's origin could read the device token from the app's storage, and
 * a previewed app runs whatever scripts it loads. The daemon gives previews a
 * second listener; how a phone reaches it follows how it reaches the app:
 *
 * - Tailscale: a second `tailscale serve`, on https port 8443 of the same name
 *   (one already there is used if it points at the preview listener, and
 *   otherwise left alone: previews then say why they are off).
 * - --insecure (plain http on the LAN) and this computer only: the same host,
 *   the preview listener's port.
 * - --url (your own proxy) and --tunnel: only with WANDR_PREVIEW_URL, the
 *   https address of a second proxy to the preview port.
 */
import type { PreviewInfo } from '@wandr/protocol';
import { log } from '../log.ts';
import { PREVIEW_HTTPS_PORT, type PreviewServe, startPreviewServe } from '../net/tailscale.ts';
import { isSecureUrl } from '../net/transport.ts';
import type { Tunnel } from '../net/tunnel.ts';
import type { PublicUrl } from '../net/url.ts';

const RETRY_MIN_MS = 5000;
const RETRY_MAX_MS = 60_000;
/** Attempts in a row that may fail before previews stay off (until the app's address changes). */
const MAX_FAILURES = 4;
/** A serve that stayed up this long was working: its exit starts the count again. */
const STABLE_MS = 60_000;

/**
 * Where previews go for the app's address `app`, with the preview listener on
 * `port`: the answer, or 'tailscale' when a second `tailscale serve` is needed.
 */
export function previewOriginFor(
  app: Pick<PublicUrl, 'url' | 'source' | 'phoneReachable'>,
  port: number,
  env: string | undefined,
): PreviewInfo | 'tailscale' {
  if (env !== undefined && env.trim() !== '') {
    const url = env.trim().replace(/\/+$/, '');
    return isSecureUrl(url)
      ? { origin: new URL(url).origin }
      : { unavailable: 'WANDR_PREVIEW_URL must be an https address (or http on this computer).' };
  }
  if (app.source === 'tailscale') return 'tailscale';
  if (app.source === 'lan' || app.source === 'local' || !app.phoneReachable) {
    const u = new URL(app.url);
    u.port = String(port);
    return { origin: u.origin };
  }
  return {
    unavailable: `Previews need an address of their own, and ${app.source === 'tunnel' ? 'the tunnel' : 'your proxy'} has one only for the app. Set WANDR_PREVIEW_URL to the https address of a second proxy to localhost:${port} and start wandr again.`,
  };
}

/** The previews' origin as the app's address comes and goes (with the second serve it needs). */
export class PreviewOrigin {
  info: PreviewInfo = { unavailable: 'Previews are starting.' };
  private generation = 0;
  private helper: Tunnel | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly port: number,
    private readonly changed: (info: PreviewInfo) => void,
    private readonly env = process.env['WANDR_PREVIEW_URL'],
  ) {}

  /** The app's address is known, or changed: where previews go now. */
  follow(app: Pick<PublicUrl, 'url' | 'source' | 'phoneReachable'>): void {
    this.stopHelper();
    const gen = ++this.generation;
    const next = previewOriginFor(app, this.port, this.env);
    if (next !== 'tailscale') {
      this.set(next);
      return;
    }
    this.set({ unavailable: 'Previews are starting (tailscale serve).' });
    void this.serve(gen, RETRY_MIN_MS, 0);
  }

  /** A second `tailscale serve`, kept up (and started again) for as long as this generation lasts. */
  private async serve(gen: number, delay: number, failures: number): Promise<void> {
    let outcome: PreviewServe | undefined;
    let error = 'Tailscale is not running, or HTTPS is off for the tailnet';
    try {
      outcome = await startPreviewServe(this.port);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    if (gen !== this.generation) {
      if (outcome?.kind === 'serving') outcome.tunnel.stop();
      return;
    }
    if (outcome?.kind === 'taken') {
      log.warn(outcome.why);
      this.set({ unavailable: outcome.why });
      return;
    }
    if (outcome?.kind === 'reused') {
      log.info(`previews use the tailscale serve already on ${outcome.url}`);
      this.set({ origin: outcome.url });
      return;
    }
    if (outcome === undefined) {
      this.retry(gen, delay, failures + 1, error);
      return;
    }
    const helper = outcome.tunnel;
    const started = Date.now();
    this.helper = helper;
    this.set({ origin: helper.url });
    await helper.exited;
    if (gen !== this.generation) return;
    this.helper = undefined;
    const stable = Date.now() - started >= STABLE_MS;
    this.retry(gen, RETRY_MIN_MS, stable ? 1 : failures + 1, `tailscale serve for ${helper.url} exited`);
  }

  /** Tries again in `delay`, unless `failures` attempts in a row failed: then previews stay off, saying why. */
  private retry(gen: number, delay: number, failures: number, why: string): void {
    const prefix = `Previews could not get their address (tailscale serve on ${PREVIEW_HTTPS_PORT})`;
    if (failures >= MAX_FAILURES) {
      log.warn(`${prefix}, ${failures} times; previews are off until wandr's address changes: ${why}`);
      this.set({ unavailable: `${prefix}: ${why}. Restart wandr to try again.` });
      return;
    }
    if (failures === 1) log.warn(`${prefix}; trying again: ${why}`);
    this.set({ unavailable: `${prefix}; wandr is trying again.` });
    this.timer = setTimeout(() => void this.serve(gen, Math.min(delay * 2, RETRY_MAX_MS), failures), delay);
  }

  private set(info: PreviewInfo): void {
    this.info = info;
    this.changed(info);
  }

  private stopHelper(): void {
    clearTimeout(this.timer);
    this.helper?.stop();
    this.helper = undefined;
  }

  stop(): void {
    this.generation++;
    this.stopHelper();
  }
}
