/**
 * Web pages the agent writes (an ```html block, an .html file it made), shown as pages.
 *
 * Agent text is untrusted. A page runs in a sandboxed frame with an origin of its own
 * (`sandbox="allow-scripts"`, never `allow-same-origin`): its scripts run, but it cannot
 * read the app's storage, cookies or token, reach into the app's page, open windows,
 * submit forms or move the app elsewhere. A policy inside its document forbids every
 * connection (fetch, WebSocket, beacons), frames and workers; it may load images, styles,
 * fonts and scripts over https, as the same page opened in a browser would.
 */

/** What a page may load. `connect-src 'none'`: no fetch, no WebSocket, not to the daemon either. */
const POLICY = [
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval' https:",
  "style-src 'unsafe-inline' https:",
  'img-src https: data: blob:',
  'font-src https: data:',
  'media-src https: data: blob:',
  "connect-src 'none'",
  "form-action 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
].join('; ');

/**
 * Runs in the page, before its own code: tells the app how tall the page is, and hands it
 * the links the page's reader follows (they open outside the app, as links in the chat
 * do). The page could send the same messages itself; the app checks and bounds them.
 */
const HELPER = `(function () {
  var last = -1;
  function size() {
    var root = document.documentElement;
    var h = Math.ceil(Math.max(root.getBoundingClientRect().height, document.body ? document.body.scrollHeight : 0));
    if (h === last) return;
    last = h;
    parent.postMessage({ wandrPage: 'height', height: h }, '*');
  }
  new ResizeObserver(size).observe(document.documentElement);
  addEventListener('load', size);
  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!a || (a.getAttribute('href') || '').charAt(0) === '#') return;
    e.preventDefault();
    parent.postMessage({ wandrPage: 'open', href: a.href }, '*');
  }, true);
})();`;

export type PageLang = 'html' | 'svg';

/** An ```html, ```htm or ```svg block's language, as a page; else undefined. */
export function pageLang(lang: string): PageLang | undefined {
  const l = lang.toLowerCase();
  if (l === 'html' || l === 'htm' || l === 'xhtml') return 'html';
  if (l === 'svg') return 'svg';
  return undefined;
}

/** The page's document: the policy and the helper first, so they hold before any of its own markup. */
function pageDocument(source: string, lang: PageLang): string {
  const head = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${POLICY}"><meta name="viewport" content="width=device-width, initial-scale=1"><script>${HELPER}</script>`;
  // A drawing alone: centered, at most as wide as the frame.
  if (lang === 'svg')
    return `${head}<style>html,body{margin:0}body{display:flex;justify-content:center;padding:12px;box-sizing:border-box}body>svg{max-width:100%;height:auto}</style>${source}`;
  // The page's own doctype after ours is ignored, so it keeps its standards mode.
  return head + source;
}

/** Height bounds of a page in the chat: past the most, it scrolls inside its frame. */
const MIN_HEIGHT = 24;
const START_HEIGHT = 120;
const maxHeight = (): number => Math.max(240, Math.min(560, Math.round(window.innerHeight * 0.7)));

/**
 * A frame showing `source` as a page. `fill`: as tall as its container (a sheet);
 * else as tall as the page, within bounds.
 */
export function pageFrame(source: string, lang: PageLang, { fill = false } = {}): HTMLIFrameElement {
  listen();
  const frame = document.createElement('iframe');
  // Scripts, nothing more: no same origin, no top navigation, no popups, forms or modals.
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.setAttribute('referrerpolicy', 'no-referrer');
  frame.setAttribute('title', 'Page preview');
  frame.setAttribute('data-page-frame', fill ? 'fill' : 'auto');
  frame.className = 'page-frame';
  if (!fill) frame.style.height = `${START_HEIGHT}px`;
  frame.srcdoc = pageDocument(source, lang);
  return frame;
}

let listening = false;

/** One listener for every page: a message counts only from a page frame's own window. */
function listen(): void {
  if (listening) return;
  listening = true;
  window.addEventListener('message', (e: MessageEvent<unknown>) => {
    // Pages have no origin of their own to name ("null"); the window is what identifies one.
    if (e.origin !== 'null' || e.source === null) return;
    const frame = [...document.querySelectorAll<HTMLIFrameElement>('iframe[data-page-frame]')].find(
      (f) => f.contentWindow === e.source,
    );
    const data = e.data;
    if (!frame || typeof data !== 'object' || data === null || !('wandrPage' in data)) return;
    if (data.wandrPage === 'height' && 'height' in data && frame.dataset['pageFrame'] === 'auto') {
      const h = Number(data.height);
      if (!Number.isFinite(h)) return;
      frame.style.height = `${Math.round(Math.min(maxHeight(), Math.max(MIN_HEIGHT, h)))}px`;
      frame.dataset['sized'] = '1';
    }
    if (data.wandrPage === 'open' && 'href' in data && typeof data.href === 'string') openLink(data.href);
  });
}

/** A link followed in a page: http(s) and mail open outside the app, like links in the chat; nothing else does. */
function openLink(href: string): void {
  // Only on a tap in the page (a tap in a frame activates the app too): a page's script
  // cannot open sites by itself. (Safari before 16.4 cannot tell: there the browser's own
  // popup blocker decides.)
  if ('userActivation' in navigator && !navigator.userActivation.isActive) return;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:' && url.protocol !== 'mailto:') return;
  window.open(url.href, '_blank', 'noopener,noreferrer');
}
