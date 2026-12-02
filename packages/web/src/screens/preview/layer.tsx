/**
 * A dev server's app, full screen: a frame of the daemon's proxy at
 * `/p/<port>/` (same origin as this app), with its address, reload, open in
 * the browser, and close. Loaded when a preview is first opened (strip.tsx).
 *
 * The frame gets in with a single-use ticket that the daemon trades for a
 * cookie scoped to that port's path; reload mints a new one, so a preview
 * works again after the daemon restarted.
 */
import type { JSX } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import '../../styles/preview.css';
import { client } from '../../lib/client';
import { isDemo } from '../../lib/state';
import { copyText, haptic, soon } from '../../lib/util';
import { GlassButton, GlassSurface } from '../../ui/glass';
import { Icon, Spinner } from '../../ui/icons';
import { openMenu, toast } from '../../ui/overlay';

/** How often the address follows the app (links, and history changes that fire no event here). */
const FOLLOW_MS = 400;

/** Where the frame is, inside the app (`/about?x=1`), or undefined when it cannot be read. */
function framePath(frame: HTMLIFrameElement | null, prefix: string): string | undefined {
  try {
    const loc = frame?.contentWindow?.location;
    if (!loc || loc.href === 'about:blank') return undefined;
    const p = loc.pathname;
    const inside = p === prefix ? '/' : p.startsWith(`${prefix}/`) ? p.slice(prefix.length) : undefined;
    return inside === undefined ? undefined : `${inside}${loc.search}${loc.hash}`;
  } catch {
    // Another origin: a site the app linked to, or the demo's page.
    return undefined;
  }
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
      setSrc(ticket.url);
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

  // The address follows the app as it moves around.
  useEffect(() => {
    const timer = setInterval(() => {
      const at = framePath(frameRef.current, prefix);
      if (at !== undefined && at !== hereRef.current) setHere(at);
    }, FOLLOW_MS);
    return () => clearInterval(timer);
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
        {error !== null ? (
          <div class="preview-error" role="alert" data-testid="preview-error">
            <Icon name="warn" size={28} />
            <p>{error}</p>
            <button type="button" class="btn btn-secondary" onClick={() => void load(hereRef.current)}>
              Try again
            </button>
          </div>
        ) : (
          src !== null && (
            // oxlint-disable-next-line react/iframe-missing-sandbox -- the app needs scripts and its own origin (its cookie, its modules), and a sandbox allowing both contains nothing: SECURITY.md, "Previews"
            <iframe
              key={src}
              ref={frameRef}
              src={src}
              class="preview-frame"
              title={`localhost:${port}`}
              data-testid="preview-frame"
              allow="clipboard-write; fullscreen"
              onLoad={() => {
                setLoading(false);
                const at = framePath(frameRef.current, prefix);
                if (at !== undefined) setHere(at);
              }}
            />
          )
        )}
      </div>
    </dialog>
  );
}
