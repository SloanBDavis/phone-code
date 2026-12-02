/**
 * A dev server's app, full screen: a frame of the daemon's preview proxy at
 * `<preview origin>/p/<port>/` (an origin of its own, so the app cannot read
 * this one's storage), with its address, reload, open in the browser, and
 * close. Loaded when a preview is first opened (strip.tsx).
 *
 * The frame gets in with a single-use ticket that the daemon trades for a
 * SameSite=Strict cookie scoped to that port's path; reload mints a new one,
 * so a preview works again after the daemon restarted. Such a cookie works in
 * a frame only when the previews' origin is on this page's site (the same
 * host on another port); otherwise the preview opens in the browser.
 */
import type { JSX } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import '../../styles/preview.css';
import { client } from '../../lib/client';
import { isRecord } from '../../lib/guards';
import { isDemo } from '../../lib/state';
import { copyText, haptic, soon } from '../../lib/util';
import { GlassButton, GlassSurface } from '../../ui/glass';
import { Icon, Spinner } from '../../ui/icons';
import { openMenu, toast } from '../../ui/overlay';

/** The app's address inside its prefix (`/about?x=1`), or undefined when it is elsewhere. */
function inside(where: string, prefix: string): string | undefined {
  const u = new URL(where, 'http://x');
  const p = u.pathname;
  const rest = p === prefix ? '/' : p.startsWith(`${prefix}/`) ? p.slice(prefix.length) : undefined;
  return rest === undefined ? undefined : `${rest}${u.search}${u.hash}`;
}

/**
 * Whether a preview at `url` can be shown in a frame here: its cookie is
 * SameSite=Strict, sent in a frame only on this page's site (same host name,
 * any port). The demo's page is a data: URL.
 */
function framable(url: string): boolean {
  const u = new URL(url, location.href);
  return u.protocol === 'data:' || u.hostname === location.hostname;
}

export default function PreviewLayer({
  port,
  path,
  close,
  closing,
}: {
  port: number;
  path?: string;
  close: () => void;
  closing: boolean;
}): JSX.Element {
  const prefix = `/p/${port}`;
  const [src, setSrc] = useState<string | null>(null);
  /** The preview is on another site: it opens in the browser instead. */
  const [outside, setOutside] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [here, setHere] = useState(path ?? '/');
  const [entered, setEntered] = useState(false);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const hereRef = useRef(here);
  const closeRef = useRef(close);
  useLayoutEffect(() => {
    hereRef.current = here;
    closeRef.current = close;
  });

  useLayoutEffect(() => soon(() => setEntered(true)), []);

  /** A fresh ticket for `at`, and the frame loads it. */
  const load = async (at: string): Promise<void> => {
    setError(null);
    setLoading(true);
    try {
      const ticket = await client.rpc({ t: 'preview.open', port, path: at });
      if (framable(ticket.url)) setSrc(ticket.url);
      else {
        setOutside(true);
        setLoading(false);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The preview could not be opened.');
      setLoading(false);
    }
  };
  const loadRef = useRef(load);
  useLayoutEffect(() => {
    loadRef.current = load;
  });

  useEffect(() => {
    void loadRef.current(path ?? '/');
  }, [path]);

  // The address follows the app as it moves around: its page says where it is (the
  // preview script, preview/rewrite.ts in the daemon), since this page cannot read it.
  useEffect(() => {
    const onMessage = (e: MessageEvent): void => {
      const frame = frameRef.current;
      if (frame === null || e.source !== frame.contentWindow) return;
      const data: unknown = e.data;
      if (!isRecord(data) || typeof data['wandrPreview'] !== 'string') return;
      const at = inside(data['wandrPreview'], prefix);
      if (at !== undefined) setHere(at);
    };
    addEventListener('message', onMessage);
    return () => removeEventListener('message', onMessage);
  }, [prefix]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      closeRef.current();
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, []);

  /** In a tab of the phone's browser, with a ticket of its own: that browser gets its own cookie. */
  const openOutside = async (): Promise<void> => {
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
      const ticket = await client.rpc({ t: 'preview.open', port, path: hereRef.current });
      tab.opener = null;
      tab.location.href = new URL(ticket.url, location.href).href;
    } catch (err) {
      tab.close();
      toast(err instanceof Error ? err.message : 'The preview could not be opened', 'warn');
    }
  };

  const more = (anchor: Element): void =>
    openMenu(
      anchor,
      [
        {
          items: [
            {
              label: 'Open in browser',
              icon: 'share',
              onSelect: () => void openOutside(),
              testid: 'preview-open-browser',
            },
            {
              label: 'Copy address',
              icon: 'copy',
              hint: `http://localhost:${port}${hereRef.current}`,
              onSelect: () =>
                void copyText(`http://localhost:${port}${hereRef.current}`).then(
                  (ok) => ok && toast('Copied', 'check'),
                ),
              testid: 'preview-copy',
            },
          ],
        },
      ],
      { testid: 'preview-menu' },
    );

  return (
    <dialog
      open
      class={`preview-layer ${closing ? 'out' : entered ? 'in' : 'pre'}`}
      aria-modal="true"
      aria-label={`Preview of localhost:${port}`}
      data-testid="preview-layer"
      data-port={port}
    >
      <div class="preview-bar">
        <GlassButton icon="close" label="Close" onClick={close} testid="preview-close" />
        <GlassSurface class="preview-address-box">
          {loading ? <Spinner size={13} /> : <Icon name="globe" size={14} stroke={2.2} />}
          <span class="preview-address" data-testid="preview-address">
            localhost:{port}
            {here}
          </span>
        </GlassSurface>
        <GlassButton
          icon="refresh"
          label="Reload"
          onClick={() => {
            haptic('light');
            void load(hereRef.current);
          }}
          testid="preview-reload"
        />
        <GlassButton
          icon="ellipsis"
          label="More"
          onClick={(e) => more(e.currentTarget)}
          testid="preview-more"
        />
      </div>
      <div class="preview-body">
        {outside ? (
          <div class="preview-error" data-testid="preview-outside">
            <Icon name="share" size={28} />
            <p>This preview is on another address than wandr, so it opens in your browser.</p>
            <button
              type="button"
              class="btn btn-primary"
              data-testid="preview-outside-open"
              onClick={() => void openOutside()}
            >
              Open in browser
            </button>
          </div>
        ) : error !== null ? (
          <div class="preview-error" role="alert" data-testid="preview-error">
            <Icon name="warn" size={28} />
            <p>{error}</p>
            <button type="button" class="btn btn-secondary" onClick={() => void load(hereRef.current)}>
              Try again
            </button>
          </div>
        ) : (
          src !== null && (
            <iframe
              key={src}
              ref={frameRef}
              src={src}
              class="preview-frame"
              title={`localhost:${port}`}
              data-testid="preview-frame"
              allow="clipboard-write; fullscreen"
              // Without allow-top-navigation it cannot take this page away. allow-same-origin
              // keeps its own origin (the previews', not this page's), and its cookie with it.
              // oxlint-disable-next-line react/iframe-missing-sandbox -- the frame is another origin: scripts and same-origin together reach nothing of this page
              sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads allow-pointer-lock"
              onLoad={() => setLoading(false)}
            />
          )
        )}
      </div>
    </dialog>
  );
}
