/**
 * Dev servers a chat or terminal started: chips ("Preview :5173") that open the
 * preview, a full-screen layer with the app (layer.tsx, loaded when first
 * opened: the first screen stays small). In a chat they join the running strip
 * when something runs (RunningStrip), else they have a strip of their own.
 */
import type { JSX } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import type { PreviewServer } from '@wandr/protocol';
import { client } from '../../lib/client';
import { conn } from '../../lib/state';
import { haptic } from '../../lib/util';
import { GlassSurface } from '../../ui/glass';
import { Icon } from '../../ui/icons';
import { lazy } from '../../ui/lazy';
import { alertDialog, openLayer, toast } from '../../ui/overlay';

const Layer = lazy(() => import('./layer'));

/** How often an open chat or terminal asks for its servers (the daemon caches a scan for a few seconds). */
const POLL_MS = 5000;

/** Opens `http://localhost:<port><path>` full screen. */
export function openPreview(port: number, path?: string): void {
  haptic('light');
  void Layer.preload();
  openLayer((close, closing) => <Layer port={port} path={path} close={close} closing={closing} />);
}

/** Asks for a port number (or "localhost:3000") and opens it. */
export async function askPreviewPort(): Promise<void> {
  const typed = await alertDialog({
    title: 'Preview a port',
    message: 'A server running on your computer, e.g. 5173 for localhost:5173.',
    confirm: 'Open',
    cancel: 'Cancel',
    input: { placeholder: '5173' },
    testid: 'preview-port-dialog',
  });
  if (typed === null) return;
  const m = /^\s*(?:https?:\/\/)?(?:(?:localhost|127\.0\.0\.1|\[::1\]):)?(\d{1,5})(\/\S*)?\s*$/i.exec(typed);
  const port = Number(m?.[1]);
  if (!(port >= 1 && port <= 65535)) {
    toast('That is not a port number', 'warn');
    return;
  }
  openPreview(port, m?.[2]);
}

/** The servers a session's processes listen on, asked for while it is on screen (none for undefined). */
export function useServers(sessionId: string | undefined): PreviewServer[] {
  const [servers, setServers] = useState<PreviewServer[]>([]);
  const online = conn.value.status === 'open';
  useEffect(() => {
    setServers([]);
    if (sessionId === undefined || !online) return undefined;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async (): Promise<void> => {
      if (document.visibilityState === 'visible') {
        try {
          const next = await client.rpc({ t: 'preview.list', sessionId });
          if (alive) setServers((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
        } catch {
          // An older wandr, or the connection went: try again later.
        }
      }
      if (alive) timer = setTimeout(() => void tick(), POLL_MS);
    };
    void tick();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [sessionId, online]);
  return servers;
}

/** One chip per server, each opening its preview. */
export function PreviewChips({ servers }: { servers: PreviewServer[] }): JSX.Element {
  return (
    <>
      {servers.map((s) => (
        <button
          key={s.port}
          type="button"
          class="preview-chip"
          data-testid="preview-chip"
          data-port={s.port}
          aria-label={`Preview localhost:${s.port}`}
          onClick={() => openPreview(s.port)}
        >
          <Icon name="globe" size={12} stroke={2.2} />
          <span>Preview :{s.port}</span>
        </button>
      ))}
    </>
  );
}

/** A session's servers on a strip of their own; nothing when there are none. */
export function PreviewStrip({ servers }: { servers: PreviewServer[] }): JSX.Element | null {
  if (servers.length === 0) return null;
  return (
    <GlassSurface class="preview-strip" data-testid="preview-strip" aria-label="Servers to preview">
      <PreviewChips servers={servers} />
    </GlassSurface>
  );
}
