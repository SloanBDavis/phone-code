import type { HLJSApi } from 'highlight.js';
import type MermaidApi from 'mermaid';
import { Marked, type Tokens } from 'marked';
import { escapeHtml } from '../../lib/ansi';

/**
 * Markdown -> HTML for assistant text (GFM). Loaded lazily with the first
 * chat. Raw HTML in the source is shown as text, never interpreted; links are
 * limited to http(s)/mailto, which open outside the app, and Markdown files on
 * the computer, which open the document the agent wrote there.
 */

const marked = new Marked({ gfm: true, breaks: false });

/** `file:///…/implementation_plan.md` (a `#L1` part dropped) -> its path; else undefined. */
function documentPath(href: string): string | undefined {
  if (!/^file:\/\//i.test(href)) return undefined;
  try {
    const path = decodeURIComponent(new URL(href).pathname);
    return /\.(?:md|markdown)$/i.test(path) ? path : undefined;
  } catch {
    return undefined;
  }
}

marked.use({
  renderer: {
    html({ text }: Tokens.HTML | Tokens.Tag): string {
      return escapeHtml(text);
    },
    text(token: Tokens.Text | Tokens.Escape | Tokens.Tag): string | false {
      // After a `<pre>`, `<code>`, `<kbd>` or `<script>` tag marked hands the text on as
      // raw HTML ("escaped"), for that HTML to be shown as HTML. It is still the agent's
      // text: `<kbd>x<img/src=x/onerror=…>` would otherwise put a working image in the app.
      if ('escaped' in token && token.escaped === true && !('tokens' in token && token.tokens))
        return escapeHtml(token.text);
      return false;
    },
    code({ text, lang }: Tokens.Code): string {
      const language = (lang ?? '').trim().split(/\s+/)[0] ?? '';
      // A Mermaid diagram: its source until it is drawn (renderDiagramsIn), and on demand.
      if (language.toLowerCase() === 'mermaid')
        return `<div class="code-block diagram-block" data-diagram><div class="code-head"><span class="code-lang">diagram</span><span class="code-actions"><button type="button" class="code-copy" data-diagram-source aria-pressed="false" hidden>Source</button><button type="button" class="code-copy" data-copy aria-label="Copy the diagram's source">Copy</button></span></div><div class="diagram-view"></div><pre><code>${escapeHtml(text)}</code></pre></div>`;
      const label = language || 'text';
      return `<div class="code-block"><div class="code-head"><span class="code-lang">${escapeHtml(label)}</span><button type="button" class="code-copy" data-copy aria-label="Copy code">Copy</button></div><pre><code data-lang="${escapeHtml(language)}">${escapeHtml(text)}</code></pre></div>`;
    },
    link({ href, title, tokens }: Tokens.Link): string {
      const inner = this.parser.parseInline(tokens);
      // A Markdown file on the computer (a plan the agent wrote): opens the document, when
      // the chat has it (md.tsx). Other local files stay text.
      const doc = documentPath(href);
      if (doc !== undefined) return `<a href="#" class="doc-link" data-doc="${escapeHtml(doc)}">${inner}</a>`;
      if (!/^(https?:|mailto:)/i.test(href)) return inner;
      const t = title ? ` title="${escapeHtml(title)}"` : '';
      return `<a href="${escapeHtml(href)}"${t} target="_blank" rel="noopener noreferrer">${inner}</a>`;
    },
    image({ href, text }: Tokens.Image): string {
      if (!/^https?:/i.test(href)) return escapeHtml(text);
      return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(text || href)}</a>`;
    },
  },
});

export function renderMarkdown(src: string): string {
  const html = marked.parse(src, { async: false });
  return html.replace(/<table>/g, '<div class="table-wrap"><table>').replace(/<\/table>/g, '</table></div>');
}

// ------------------------------------------------------------ highlighting

type Hljs = HLJSApi;
let hljs: Promise<Hljs> | null = null;

function loadHljs(): Promise<Hljs> {
  hljs ??= (async () => {
    const [core, ts, js, bash, json, py, css, xml, diff, yaml, go, rust, scss, md, sql, swift] =
      await Promise.all([
        import('highlight.js/lib/core'),
        import('highlight.js/lib/languages/typescript'),
        import('highlight.js/lib/languages/javascript'),
        import('highlight.js/lib/languages/bash'),
        import('highlight.js/lib/languages/json'),
        import('highlight.js/lib/languages/python'),
        import('highlight.js/lib/languages/css'),
        import('highlight.js/lib/languages/xml'),
        import('highlight.js/lib/languages/diff'),
        import('highlight.js/lib/languages/yaml'),
        import('highlight.js/lib/languages/go'),
        import('highlight.js/lib/languages/rust'),
        import('highlight.js/lib/languages/scss'),
        import('highlight.js/lib/languages/markdown'),
        import('highlight.js/lib/languages/sql'),
        import('highlight.js/lib/languages/swift'),
      ]);
    const h = core.default;
    const reg = (names: string[], lang: { default: Parameters<Hljs['registerLanguage']>[1] }): void => {
      const [first, ...aliases] = names;
      if (!first) return;
      h.registerLanguage(first, lang.default);
      if (aliases.length) h.registerAliases(aliases, { languageName: first });
    };
    reg(['typescript', 'ts', 'tsx', 'mts'], ts);
    reg(['javascript', 'js', 'jsx', 'mjs', 'cjs'], js);
    reg(['bash', 'sh', 'shell', 'zsh', 'console'], bash);
    reg(['json', 'jsonc'], json);
    reg(['python', 'py'], py);
    reg(['css'], css);
    reg(['xml', 'html', 'svg', 'vue'], xml);
    reg(['diff', 'patch'], diff);
    reg(['yaml', 'yml'], yaml);
    reg(['go', 'golang'], go);
    reg(['rust', 'rs'], rust);
    reg(['scss', 'sass'], scss);
    reg(['markdown', 'md'], md);
    reg(['sql'], sql);
    reg(['swift'], swift);
    return h;
  })();
  return hljs;
}

/** Highlights code blocks inside `root` that have not been highlighted yet. */
export async function highlightIn(root: HTMLElement): Promise<void> {
  const blocks = root.querySelectorAll<HTMLElement>('code[data-lang]:not([data-hl])');
  if (!blocks.length) return;
  const h = await loadHljs();
  for (const el of blocks) {
    if (!el.isConnected) continue;
    const lang = el.dataset.lang ?? '';
    el.dataset.hl = '1';
    if (!lang || !h.getLanguage(lang)) continue;
    el.innerHTML = h.highlight(el.textContent, { language: lang, ignoreIllegals: true }).value;
  }
}

export function highlightCode(code: string, lang: string): Promise<string | null> {
  return loadHljs().then((h) =>
    h.getLanguage(lang) ? h.highlight(code, { language: lang, ignoreIllegals: true }).value : null,
  );
}

// ---------------------------------------------------------------- diagrams

type Mermaid = typeof MermaidApi;
let mermaid: Promise<Mermaid> | null = null;
let mermaidTheme: string | undefined;
let diagramSeq = 0;

/** Mermaid, loaded with the first diagram (it is large: never part of the app shell). */
function loadMermaid(): Promise<Mermaid> {
  mermaid ??= import('mermaid').then((m) => m.default);
  return mermaid;
}

/**
 * Draws the Mermaid diagrams inside `root` that are not drawn yet (or were drawn for the
 * other theme). Agent text is untrusted: Mermaid's strict mode sanitizes labels and
 * allows no scripts or click handlers. A diagram Mermaid cannot read stays as its source.
 */
export async function renderDiagramsIn(root: HTMLElement, theme: 'dark' | 'light'): Promise<void> {
  const blocks = [...root.querySelectorAll<HTMLElement>('[data-diagram]')].filter(
    (b) => b.dataset['drawn'] !== theme && b.dataset['drawn'] !== 'error',
  );
  if (!blocks.length) return;
  const m = await loadMermaid();
  if (mermaidTheme !== theme) {
    m.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      theme: theme === 'dark' ? 'dark' : 'neutral',
      fontFamily: getComputedStyle(root).fontFamily,
    });
    mermaidTheme = theme;
  }
  for (const block of blocks) {
    const source = block.querySelector('pre code')?.textContent ?? '';
    const view = block.querySelector<HTMLElement>('.diagram-view');
    if (!view || !block.isConnected) continue;
    try {
      // oxlint-disable-next-line no-await-in-loop -- Mermaid draws one diagram at a time
      if ((await m.parse(source, { suppressErrors: true })) === false) throw new Error('not a diagram');
      diagramSeq += 1;
      // oxlint-disable-next-line no-await-in-loop -- as above
      const { svg } = await m.render(`diagram-${diagramSeq}`, source);
      view.innerHTML = svg;
      block.dataset['drawn'] = theme;
      block.querySelector<HTMLElement>('[data-diagram-source]')?.removeAttribute('hidden');
    } catch {
      block.dataset['drawn'] = 'error';
      view.textContent = 'This diagram could not be drawn.';
    }
  }
}
