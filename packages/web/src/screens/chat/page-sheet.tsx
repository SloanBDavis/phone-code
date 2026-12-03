/**
 * A web page full screen, in a sheet: a page from the chat (an ```html block's Open), or
 * a page file the agent wrote, read from the computer as it is now (`file.read`). The
 * same sandboxed frame as in the chat (page.ts). Loaded when first opened.
 */
import type { JSX } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { client } from '../../lib/client';
import { GlassButton } from '../../ui/glass';
import { Spinner } from '../../ui/icons';
import { openSheet } from '../../ui/overlay';
import { pageFrame, pageLang, type PageLang } from './page';

interface Page {
  lang: PageLang;
  source: string;
}

function PageSheet({
  title,
  load,
  close,
}: {
  title: string;
  load: () => Promise<Page>;
  close: () => void;
}): JSX.Element {
  const [page, setPage] = useState<Page | null>(null);
  const [error, setError] = useState<string | null>(null);
  const view = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let live = true;
    load()
      .then((p) => live && setPage(p))
      .catch((err: unknown) => live && setError(err instanceof Error ? err.message : 'Could not open it'));
    return () => {
      live = false;
    };
  }, [load]);

  useEffect(() => {
    if (page && view.current) view.current.replaceChildren(pageFrame(page.source, page.lang, { fill: true }));
  }, [page]);

  return (
    <>
      <div class="sheet-head">
        <span class="glass-btn ghost" aria-hidden="true" />
        <h2 class="page-sheet-title">{title}</h2>
        <GlassButton icon="close" label="Close" iconSize={18} onClick={close} testid="page-sheet-close" />
      </div>
      {error !== null ? (
        <p class="page-sheet-note" role="alert" data-testid="page-sheet-error">
          {error}
        </p>
      ) : page === null ? (
        <div class="page-sheet-note">
          <Spinner size={18} />
        </div>
      ) : (
        <div class="page-sheet-view" ref={view} data-testid="page-sheet-view" />
      )}
    </>
  );
}

/** Opens a page full screen; `load` gives its source. */
export function openPage(title: string, load: () => Promise<Page>): void {
  openSheet((close) => <PageSheet title={title} load={load} close={close} />, {
    testid: 'page-sheet',
    label: title,
    large: true,
  });
}

/** A page file the agent wrote, as it is on the computer now. */
export function openPageFile(sessionId: string, path: string): void {
  const name = path.slice(path.lastIndexOf('/') + 1);
  openPage(name, async () => {
    const file = await client.rpc({ t: 'file.read', sessionId, path });
    return { lang: pageLang(name.slice(name.lastIndexOf('.') + 1)) ?? 'html', source: file.text };
  });
}
