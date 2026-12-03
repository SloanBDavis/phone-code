import type { BrowserFraming, SessionInfo } from '@wandr/protocol';
import type { ProcessRoot } from '../agents/types.ts';
import { UserError } from '../util/errors.ts';
import type { LiveSession, PersistedSession, SessionHost } from './types.ts';

/** What a browser is named after: its host (with the port), e.g. "localhost:5173". */
function titleOf(url: URL): string {
  return url.host || url.href;
}

/** What the sidebar shows under it: the address without its scheme. */
function previewOf(url: URL): string {
  return url.href
    .replace(/^https?:\/\//, '')
    .replace(/\/$/, '')
    .slice(0, 140);
}

/** An http or https address, without credentials: anything else is refused. */
export function webUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UserError('That is not a web address.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new UserError('Only http and https addresses open in a browser.');
  url.username = '';
  url.password = '';
  return url;
}

/**
 * A browser: a web page kept as a session, so it is listed, tiled and opened
 * again like a chat or a terminal. Only its address lives here; the app shows
 * the page. It runs nothing, so it has no transcript and nothing to stop.
 */
export class BrowserSession implements LiveSession {
  readonly info: SessionInfo;

  private constructor(
    private readonly host: SessionHost,
    info: SessionInfo,
    private titleLocked: boolean,
  ) {
    this.info = info;
  }

  /** A browser at `raw`, or a blank one (no address yet: the app asks for one). */
  static create(
    id: string,
    raw: string | undefined,
    cwd: string,
    title: string | undefined,
    host: SessionHost,
  ): BrowserSession {
    const url = raw === undefined ? undefined : webUrl(raw);
    const now = Date.now();
    const info: SessionInfo = {
      id,
      kind: 'browser',
      title: title ?? (url === undefined ? 'Browser' : titleOf(url)),
      cwd,
      createdAt: now,
      updatedAt: now,
      status: 'idle',
      ...(url === undefined ? {} : { url: url.href, preview: previewOf(url) }),
    };
    return new BrowserSession(host, info, title !== undefined);
  }

  static restore(rec: PersistedSession, host: SessionHost): BrowserSession {
    return new BrowserSession(host, { ...rec.info, status: 'idle' }, rec.titleLocked);
  }

  /**
   * Moves to `raw` (typed, or where the page went): kept, and named after it unless
   * renamed: after the page's own title when the app knows it, else its host. The same
   * address without a title changes nothing (the title it has stays).
   */
  go(raw: string, pageTitle?: string): void {
    const url = webUrl(raw);
    const named = pageTitle?.replace(/\s+/g, ' ').trim().slice(0, 200) ?? '';
    const moved = url.href !== this.info.url;
    const title = this.titleLocked || (!moved && named === '') ? this.info.title : named || titleOf(url);
    if (!moved && title === this.info.title) return;
    this.info.url = url.href;
    this.info.preview = previewOf(url);
    if (moved) this.info.updatedAt = Date.now();
    this.info.title = title;
    this.host.changed('structure');
  }

  // A browser has no stream: the app reads its address from the session list.
  subscribe(): Promise<void> {
    return Promise.resolve();
  }

  unsubscribe(): void {
    // Nothing to stop sending.
  }

  hasSubscribers(): boolean {
    return false;
  }

  pids(): ProcessRoot[] {
    return [];
  }

  rename(title: string): void {
    this.info.title = title;
    this.titleLocked = true;
    this.host.changed('structure');
  }

  setArchived(archived: boolean): Promise<void> {
    if (archived) this.info.archived = true;
    else delete this.info.archived;
    this.host.changed('structure');
    return Promise.resolve();
  }

  toRecord(): PersistedSession {
    return { info: this.info, seq: 0, titleLocked: this.titleLocked };
  }

  persist(): Promise<void> {
    return Promise.resolve();
  }

  dispose(): Promise<void> {
    return Promise.resolve();
  }

  removeFiles(): Promise<void> {
    return Promise.resolve();
  }
}

const CHECK_TIMEOUT_MS = 8000;

/** Sources of frame-ancestors that let any page frame it (wandr's own origins cannot be named in advance). */
const ANYONE = new Set(['*', 'https:', 'http:']);

/**
 * Whether response headers forbid framing by another site. A policy's
 * frame-ancestors wins over X-Frame-Options, as in browsers.
 */
export function refusesFrames(headers: Headers): boolean {
  // Several policies arrive joined by commas; each one applies.
  const policies = (headers.get('content-security-policy') ?? '').split(',');
  let ancestors = false;
  for (const policy of policies) {
    for (const directive of policy.split(';')) {
      const [name, ...sources] = directive.trim().toLowerCase().split(/\s+/);
      if (name !== 'frame-ancestors') continue;
      ancestors = true;
      if (!sources.some((x) => ANYONE.has(x))) return true;
    }
  }
  if (ancestors) return false;
  return (headers.get('x-frame-options') ?? '')
    .split(',')
    .map((v) => v.trim().toLowerCase())
    .some((v) => v === 'deny' || v === 'sameorigin');
}

/**
 * Asks a site whether its page may be shown in a frame (`browser.check`): one
 * request as a frame would make it, following redirects. Only the verdict
 * comes back; the body is not read.
 */
export async function framing(raw: string): Promise<BrowserFraming> {
  const url = webUrl(raw);
  let res: Response;
  try {
    res = await fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      headers: {
        accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        'sec-fetch-dest': 'iframe',
        'user-agent': 'Mozilla/5.0 (compatible; wandr)',
      },
    });
  } catch {
    return { frame: 'unreachable', url: url.href };
  }
  void res.body?.cancel().catch(() => undefined);
  const final = res.url === '' ? url.href : res.url;
  return { frame: refusesFrames(res.headers) ? 'refused' : 'ok', url: final };
}
