/**
 * A browser panel: a web page as a session of its own (kind `browser`), so it
 * is listed, tiled and opened again like a chat or a terminal. The daemon keeps
 * its address; this screen shows the page.
 *
 * - A server on this computer (`localhost:5173`, or just `5173`) loads through
 *   the daemon's preview proxy, on the previews' own origin and with a ticket
 *   of this device's, so it works from a phone too.
 * - Any other site loads in a frame when it allows that: the daemon asks the
 *   site first (`browser.check`). One that refuses, or that a secure page cannot
 *   show (plain http), gets a card that opens it in the real browser instead of
 *   a blank frame.
 *
 * Back and forward walk the addresses this panel went to (typed, or reported by
 * a local page as it moves). A frame's own history is the page's: going back in
 * it could take this app's page back too.
 */
import type { JSX, TargetedKeyboardEvent } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { PreviewServer, SessionInfo } from '@wandr/protocol';
import '../styles/preview.css';
import '../styles/browser.css';
import { archiveSession, deleteSession, renameSession } from '../lib/actions';
import { client } from '../lib/client';
import { isRecord } from '../lib/guards';
import { conn, host, isDemo, sessionById } from '../lib/state';
import { copyText, haptic, soon } from '../lib/util';
import { usePaneButtons, wide } from '../ui/drawer';
import { GlassButton, GlassSurface } from '../ui/glass';
import { Glyph } from '../ui/glyph';
import { Icon, Spinner } from '../ui/icons';
import { openMenu, toast } from '../ui/overlay';

const LOCAL_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\])$/i;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/** Where an address is shown from: a server on this computer (through the proxy), or the web. */
type Target = { kind: 'local'; port: number; path: string } | { kind: 'web'; url: string };

/**
 * What was typed, as an address: a port (`5173`, `:5173`), a local server
 * (`localhost:3000/x`), or a site (`https://…`, `example.com`). Null when it is
 * none of these.
 */
export function parseAddress(typed: string): string | null {
  const t = typed.trim();
  if (t === '' || /\s/.test(t)) return null;
  const port = /^:?(\d{1,5})(\/\S*)?$/.exec(t);
  if (port) {
    const n = Number(port[1]);
    return n >= 1 && n <= 65535 ? `http://localhost:${n}${port[2] ?? '/'}` : null;
  }
  const schemed = /^[a-z][a-z0-9+.-]*:\/\//i.test(t);
  const bare = t.split(/[/:?#]/)[0] ?? '';
  // A local server or an IP address is plain http; a site is https unless it says otherwise.
  const guess = LOCAL_HOST.test(bare) || IPV4.test(bare) || t.startsWith('[') ? 'http' : 'https';
  let u: URL;
  try {
    u = new URL(schemed ? t : `${guess}://${t}`);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (!LOCAL_HOST.test(u.hostname) && !u.hostname.includes('.')) return null;
  return u.href;
}

function targetOf(url: string): Target {
  const u = new URL(url);
  if (u.protocol === 'http:' && LOCAL_HOST.test(u.hostname))
    return { kind: 'local', port: Number(u.port || 80), path: `${u.pathname}${u.search}${u.hash}` };
  return { kind: 'web', url: u.href };
}

/** The address as the bar shows it: without the scheme, and without a lone trailing slash. */
function shown(url: string): string {
  return url.replace(/^https?:\/\//, '').replace(/^([^/]+)\/$/, '$1');
}

/** The host (with its port) an address is on. */
function siteOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** The app's address inside a preview's prefix (`/about?x=1`), or undefined when it is elsewhere. */
function inside(where: string, prefix: string): string | undefined {
  const u = new URL(where, 'http://x');
  const p = u.pathname;
  const rest = p === prefix ? '/' : p.startsWith(`${prefix}/`) ? p.slice(prefix.length) : undefined;
  return rest === undefined ? undefined : `${rest}${u.search}${u.hash}`;
}

/**
 * A preview frame works only on this page's site (the same host on another
 * port): its cookie is SameSite=Strict. The demo's page is a data: URL.
 */
function framable(url: string): boolean {
  const u = new URL(url, location.href);
  return u.protocol === 'data:' || u.hostname === location.hostname;
}

/** This page is served from this computer itself: its local servers can be opened as they are. */
const onThisComputer = (): boolean => LOCAL_HOST.test(location.hostname);

/** The addresses a panel went to, for back and forward. Kept while the app is open. */
interface Trail {
  list: string[];
  at: number;
}
const trails = new Map<string, Trail>();

function trailOf(id: string, start: string | undefined): Trail {
  return trails.get(id) ?? { list: start === undefined ? [] : [start], at: start === undefined ? -1 : 0 };
}

type View =
  | { state: 'blank' }
  | { state: 'loading' }
  | { state: 'frame'; src: string; local: boolean }
  | { state: 'refused' | 'unreachable' | 'insecure' | 'outside' | 'elsewhere' }
  | { state: 'error'; message: string };

/** A sandboxed frame: scripts run on the page's own origin, which reaches nothing of this one. */
function Frame({
  src,
  title,
  frameRef,
  onLoad,
}: {
  src: string;
  title: string;
  frameRef: { current: HTMLIFrameElement | null };
  onLoad: () => void;
}): JSX.Element {
  return (
    <iframe
      ref={frameRef}
      src={src}
      class="preview-frame"
      title={title}
      data-testid="browser-frame"
      allow="clipboard-write; fullscreen"
      referrerpolicy="strict-origin-when-cross-origin"
      // Without allow-top-navigation it cannot take this page away. allow-same-origin keeps
      // its own origin (never this page's), and its cookies with it.
      // oxlint-disable-next-line react/iframe-missing-sandbox -- the frame is another origin: scripts and same-origin together reach nothing of this page
      sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads allow-pointer-lock"
      onLoad={onLoad}
    />
  );
}

/** A page that is not shown here, said plainly, with the way to see it. */
function Card({
  testid,
  title,
  text,
  children,
}: {
  testid: string;
  title: string;
  text: string;
  children?: JSX.Element | JSX.Element[] | false;
}): JSX.Element {
  return (
    <div class="browser-card" data-testid={testid}>
      <Glyph kind="browser" size={46} />
      <h2>{title}</h2>
      <p>{text}</p>
      <div class="browser-card-actions">{children}</div>
    </div>
  );
}

/** A blank panel: what it can open, and the servers running on this computer now. */
function Blank({ go, machine }: { go: (url: string) => void; machine?: string }): JSX.Element {
  const [servers, setServers] = useState<PreviewServer[]>([]);
  const online = conn.value.status === 'open';
  useEffect(() => {
    if (!online || machine !== undefined) return undefined;
    let alive = true;
    const ask = async (): Promise<void> => {
      try {
        const list = await client.rpc({ t: 'preview.list' });
        if (alive) setServers(list.toSorted((a, b) => a.port - b.port));
      } catch {
        // An older wandr, or the connection went: no suggestions.
      }
    };
    void ask();
    return () => {
      alive = false;
    };
  }, [online, machine]);
  const name = host.value?.name ?? 'your computer';
  return (
    <div class="browser-blank" data-testid="browser-blank">
      <Glyph kind="browser" size={58} />
      <h2>Open a page</h2>
      <p>
        Type a port, like <code class="cmd">5173</code> for a server on {name}, or a web address.
      </p>
      {servers.length > 0 && (
        <div class="quick-picks">
          <div class="quick-group">
            {servers.map((s) => (
              <button
                key={s.port}
                type="button"
                class="quick-pick"
                data-testid="browser-server"
                data-port={s.port}
                onClick={() => go(`http://localhost:${s.port}/`)}
              >
                <span class="browser-server-icon">
                  <Icon name="globe" size={16} stroke={2} />
                </span>
                <span class="quick-pick-label">localhost:{s.port}</span>
                {s.process !== undefined && <span class="quick-pick-hint">{s.process}</span>}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export default function BrowserScreen({
  sessionId,
  top,
}: {
  sessionId: string;
  /** The focused pane: a blank one takes the keyboard for its address. */
  top: boolean;
}): JSX.Element | null {
  const s = sessionById(sessionId);
  const pane = usePaneButtons();
  const [trail, setTrailState] = useState(() => trailOf(sessionId, s?.url));
  const trailRef = useRef(trail);
  const setTrail = (next: Trail): void => {
    trailRef.current = next;
    trails.set(sessionId, next);
    setTrailState(next);
  };
  const [here, setHere] = useState<string | undefined>(trail.list[trail.at]);
  const [view, setView] = useState<View>(here === undefined ? { state: 'blank' } : { state: 'loading' });
  const [typed, setTyped] = useState(here === undefined ? '' : shown(here));
  const [editing, setEditing] = useState(false);
  // A reload of the same page makes a new frame.
  const [nonce, setNonce] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const hereRef = useRef(here);
  const machine = s?.machine?.name;
  // Addresses this panel sent: the session list echoing them back is not a move from elsewhere.
  const sent = useRef(new Set<string>());
  const machineRef = useRef(machine);
  useLayoutEffect(() => {
    hereRef.current = here;
    machineRef.current = machine;
  });

  /** Shows `url`: through the proxy, in a frame when the site allows it, else a card. */
  const show = async (url: string): Promise<void> => {
    setLoaded(false);
    setView({ state: 'loading' });
    const t = targetOf(url);
    const still = (): boolean => hereRef.current === url;
    if (t.kind === 'local') {
      // A browser of a linked computer: its local servers are that computer's, not this one's.
      if (machineRef.current !== undefined) return setView({ state: 'elsewhere' });
      try {
        const ticket = await client.rpc({ t: 'preview.open', port: t.port, path: t.path });
        if (!still()) return;
        setView(
          framable(ticket.url) ? { state: 'frame', src: ticket.url, local: true } : { state: 'outside' },
        );
      } catch (err) {
        if (still())
          setView({
            state: 'error',
            message: err instanceof Error ? err.message : 'It could not be opened.',
          });
      }
      return;
    }
    // A secure page cannot show a plain http one (the browser blocks it as mixed content).
    if (location.protocol === 'https:' && t.url.startsWith('http:')) return setView({ state: 'insecure' });
    try {
      const f = await client.rpc({ t: 'browser.check', url: t.url });
      if (!still()) return;
      setView(f.frame === 'ok' ? { state: 'frame', src: t.url, local: false } : { state: f.frame });
    } catch {
      // An older wandr cannot ask: let the frame try.
      if (still()) setView({ state: 'frame', src: t.url, local: false });
    }
  };
  const showRef = useRef(show);
  useLayoutEffect(() => {
    showRef.current = show;
  });

  /** Moves to `url`: on the trail (`push`), kept by the daemon, and shown unless it already is. */
  const go = (url: string, opts: { push?: boolean; load?: boolean } = {}): void => {
    const { push = true, load = true } = opts;
    if (push) {
      const t = trailRef.current;
      const list = [...t.list.slice(0, t.at + 1), url];
      setTrail({ list, at: list.length - 1 });
    }
    hereRef.current = url;
    setHere(url);
    // Not over what is being typed (a local page moving on meanwhile).
    if (document.activeElement !== inputRef.current) setTyped(shown(url));
    if (load) void showRef.current(url);
    if (url === sessionById(sessionId)?.url) return;
    sent.current.add(url);
    client
      .rpc({ t: 'browser.go', sessionId, url })
      .catch((err: unknown) =>
        toast(err instanceof Error ? err.message : 'The address was not kept', 'warn'),
      );
  };
  const goRef = useRef(go);
  useLayoutEffect(() => {
    goRef.current = go;
  });

  // First shown: the page it was at. A blank one asks for an address (in the focused
  // pane only: focus moves the panes' focus too).
  const topRef = useRef(top);
  useEffect(() => {
    const at = hereRef.current;
    if (at === undefined) {
      if (topRef.current) soon(() => inputRef.current?.focus());
    } else void showRef.current(at);
  }, []);

  // Moved to another address from another device: follow it.
  const kept = s?.url;
  useEffect(() => {
    if (kept === undefined || sent.current.delete(kept) || kept === hereRef.current) return;
    goRef.current(kept);
  }, [kept]);

  // A local page says where it is as it moves (the preview script, preview/rewrite.ts in the daemon).
  useEffect(() => {
    const onMessage = (e: MessageEvent): void => {
      const frame = frameRef.current;
      const at = hereRef.current;
      if (frame === null || at === undefined || e.source !== frame.contentWindow) return;
      const data: unknown = e.data;
      if (!isRecord(data) || typeof data['wandrPreview'] !== 'string') return;
      const t = targetOf(at);
      if (t.kind !== 'local') return;
      const path = inside(data['wandrPreview'], `/p/${t.port}`);
      if (path === undefined) return;
      const next = `http://localhost:${t.port}${path}`;
      if (next !== at) goRef.current(next, { load: false });
    };
    addEventListener('message', onMessage);
    return () => removeEventListener('message', onMessage);
  }, []);

  if (!s) return null;

  const step = (by: 1 | -1): void => {
    const at = trail.at + by;
    const url = trail.list[at];
    if (url === undefined) return;
    haptic('light');
    setTrail({ list: trail.list, at });
    go(url, { push: false });
  };

  const reload = (): void => {
    if (here === undefined) return;
    haptic('light');
    setNonce((n) => n + 1);
    void show(here);
  };

  const submit = (): void => {
    const url = parseAddress(typed);
    if (url === null) {
      toast('Type a port, like 5173, or a web address', 'warn');
      return;
    }
    setEditing(false);
    inputRef.current?.blur();
    go(url);
  };

  const onKey = (e: TargetedKeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submit();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setTyped(here === undefined ? '' : shown(here));
      e.currentTarget.blur();
    }
  };

  /** The page in the real browser: a site as it is, a local server with a ticket of its own. */
  const openOutside = async (): Promise<void> => {
    if (here === undefined) return;
    const t = targetOf(here);
    if (t.kind === 'web' || onThisComputer()) {
      const tab = window.open(here, '_blank', 'noopener,noreferrer');
      // The Mac app hands links to the default browser and answers with no window.
      if (tab === null && !document.documentElement.classList.contains('mac-app'))
        toast('The browser did not open a new tab', 'warn');
      return;
    }
    if (isDemo.value) {
      toast('Opening in the browser is not in the demo', 'info');
      return;
    }
    // Opened in the tap (browsers allow a new tab only then); its address follows the ticket.
    const tab = window.open('about:blank', '_blank');
    if (tab === null) {
      toast('The browser did not open a new tab', 'warn');
      return;
    }
    try {
      const ticket = await client.rpc({ t: 'preview.open', port: t.port, path: t.path });
      tab.opener = null;
      tab.location.href = new URL(ticket.url, location.href).href;
    } catch (err) {
      tab.close();
      toast(err instanceof Error ? err.message : 'It could not be opened', 'warn');
    }
  };

  const more = (anchor: Element, info: SessionInfo): void =>
    openMenu(
      anchor,
      [
        {
          items: [
            ...(here === undefined
              ? []
              : [
                  {
                    label: 'Open in Browser',
                    icon: 'share' as const,
                    onSelect: () => void openOutside(),
                    testid: 'browser-open-browser',
                  },
                  {
                    label: 'Copy Address',
                    icon: 'copy' as const,
                    onSelect: () => void copyText(here).then((ok) => ok && toast('Copied', 'check')),
                    testid: 'browser-copy',
                  },
                ]),
            {
              label: 'Rename',
              icon: 'pencil',
              onSelect: () => void renameSession(info),
              testid: 'menu-rename',
            },
            {
              label: 'Archive',
              icon: 'archive',
              onSelect: () => void archiveSession(info),
              testid: 'menu-archive',
            },
          ],
        },
        {
          items: [
            {
              label: 'Close Browser',
              icon: 'trash',
              destructive: true,
              onSelect: () => void deleteSession(info),
              testid: 'menu-delete',
            },
          ],
        },
      ],
      { testid: 'browser-menu' },
    );

  const site = here === undefined ? '' : siteOf(here);
  const openButton = (primary: boolean): JSX.Element => (
    <button
      type="button"
      class={`btn ${primary ? 'btn-primary' : 'btn-secondary'}`}
      data-testid="browser-open-outside"
      onClick={() => void openOutside()}
    >
      <Icon name="share" size={17} />
      Open in Browser
    </button>
  );
  const retry = (
    <button type="button" class="btn btn-secondary" data-testid="browser-retry" onClick={reload}>
      Try Again
    </button>
  );
  const busy = view.state === 'loading' || (view.state === 'frame' && !loaded);

  return (
    <div
      class="screen browser-screen"
      data-testid="screen-browser"
      data-session-id={sessionId}
      data-state={view.state}
    >
      <div class="browser-bar">
        {pane.left}
        {/* A blank panel has nowhere to go back to: the address gets the room. */}
        {here !== undefined && (
          <GlassSurface class="glass-group browser-steps">
            <button
              type="button"
              aria-label="Back"
              disabled={trail.at <= 0}
              onClick={() => step(-1)}
              data-testid="browser-back"
            >
              <Icon name="back" size={18} stroke={2.4} />
            </button>
            <button
              type="button"
              aria-label="Forward"
              disabled={trail.at >= trail.list.length - 1}
              onClick={() => step(1)}
              data-testid="browser-forward"
            >
              <Icon name="forward" size={18} stroke={2.4} />
            </button>
          </GlassSurface>
        )}
        <GlassSurface class={`browser-address-box ${editing ? 'editing' : ''}`}>
          {busy && (
            <span class="browser-address-lead" aria-hidden="true">
              <Spinner size={13} />
            </span>
          )}
          <input
            ref={inputRef}
            class="browser-address"
            type="text"
            inputMode="url"
            enterKeyHint="go"
            autocomplete="off"
            autocapitalize="off"
            spellcheck={false}
            aria-label="Address"
            placeholder="Port or address"
            value={typed}
            data-testid="browser-address"
            onFocus={(e) => {
              setEditing(true);
              // After the click that focused it, which would put the caret back.
              const el = e.currentTarget;
              soon(() => el.select());
            }}
            onBlur={() => {
              setEditing(false);
              // Left without going anywhere: the address it is at again.
              if (here !== undefined) setTyped(shown(here));
            }}
            onInput={(e) => setTyped(e.currentTarget.value)}
            onKeyDown={onKey}
          />
          {here !== undefined && !editing && (
            <button
              type="button"
              class="browser-reload"
              aria-label="Reload"
              onClick={reload}
              data-testid="browser-reload"
            >
              <Icon name="refresh" size={15} stroke={2.3} />
            </button>
          )}
        </GlassSurface>
        <GlassButton
          icon="ellipsis"
          label="More"
          onClick={(e) => more(e.currentTarget, s)}
          testid="browser-more"
        />
        {wide.value && pane.right}
      </div>
      <div class="browser-body">
        {view.state === 'blank' ? (
          <Blank go={(url) => go(url)} {...(machine === undefined ? {} : { machine })} />
        ) : view.state === 'frame' ? (
          <Frame
            key={`${view.src}#${nonce}`}
            src={view.src}
            title={site}
            frameRef={frameRef}
            onLoad={() => setLoaded(true)}
          />
        ) : view.state === 'refused' ? (
          <Card
            testid="browser-refused"
            title={`${site} doesn’t allow being shown inside wandr`}
            text="The site asks browsers not to show it inside other apps. It opens in your browser instead."
          >
            {openButton(true)}
          </Card>
        ) : view.state === 'unreachable' ? (
          <Card
            testid="browser-unreachable"
            title={`Couldn’t reach ${site}`}
            text="Check the address, or try again in a moment."
          >
            {retry}
            {openButton(false)}
          </Card>
        ) : view.state === 'insecure' ? (
          <Card
            testid="browser-insecure"
            title={`${site} isn’t secure`}
            text="wandr is on a secure connection, so it shows only https sites. This one opens in your browser."
          >
            {openButton(true)}
          </Card>
        ) : view.state === 'outside' ? (
          <Card
            testid="browser-outside"
            title="This server opens in your browser"
            text="Previews are on another address than wandr here, so they cannot be shown inside it."
          >
            {openButton(true)}
          </Card>
        ) : view.state === 'elsewhere' ? (
          <Card
            testid="browser-elsewhere"
            title={`${site} is on ${machine ?? 'another computer'}`}
            text="Its local servers show only in wandr on that computer. Web addresses work here."
          />
        ) : view.state === 'error' ? (
          <Card testid="browser-error" title={`Couldn’t open ${site}`} text={view.message}>
            {retry}
          </Card>
        ) : (
          <div class="center-pad">
            <Spinner size={20} />
          </div>
        )}
      </div>
    </div>
  );
}
