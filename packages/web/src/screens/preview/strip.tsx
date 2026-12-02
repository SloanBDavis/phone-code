/**
 * Dev servers a chat or terminal started: a strip of chips ("localhost:5173 ·
 * node") that open the preview, a full-screen layer with the app (layer.tsx,
 * loaded when first opened: the first screen stays small).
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

/** The servers a session's processes listen on, asked for while it is on screen. */
function useServers(sessionId: string | undefined): PreviewServer[] {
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

/** The servers of a session, each a chip that opens its preview; nothing when there are none. */
export function PreviewStrip({ sessionId }: { sessionId: string | undefined }): JSX.Element | null {
  const servers = useServers(sessionId);
  if (servers.length === 0) return null;
  return (
    <GlassSurface class="preview-strip" data-testid="preview-strip" aria-label="Servers to preview">
      <Icon name="globe" size={14} stroke={2.2} />
      {servers.map((s) => (
        <button
          key={s.port}
          type="button"
          class="preview-chip"
          data-testid="preview-chip"
          data-port={s.port}
          aria-label={`Preview localhost:${s.port}${s.process ? `, ${s.process}` : ''}`}
          onClick={() => openPreview(s.port)}
        >
          <span class="preview-chip-host">localhost:{s.port}</span>
          {s.process && <span class="preview-chip-proc">{s.process}</span>}
        </button>
      ))}
    </GlassSurface>
  );
}
