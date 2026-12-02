/**
 * Keeps a proxied app inside its prefix. The app is served at `/p/<port>/`,
 * but it was written for `/`: its pages say `/assets/app.js`, its scripts
 * call `fetch('/api')`, its server redirects to `/login` or to
 * `http://localhost:5173/`. Three things put those under the prefix:
 *
 * - HTML: root-absolute `src`, `href`, `action` (and the like) are rewritten,
 *   and a small script goes first in the page that does the same for `fetch`,
 *   `XMLHttpRequest`, `WebSocket`, `EventSource` and `history`. It is a file
 *   of the preview's own (`/p/<port>/__wandr/preview.js`), not inline, so a
 *   page whose policy allows only its own scripts still runs it.
 * - Headers: `Location`, `Link` and `Set-Cookie` paths.
 * - What neither reaches (a module importing `/src/main.ts`, a stylesheet's
 *   `url(/font.woff)`) arrives at the daemon outside the prefix, with the
 *   page that asked in `Referer`; proxy.ts sends it back under the prefix.
 */
import { COOKIE_NAME, withoutCookie } from './auth.ts';

/** The path a port's preview is served under, without the trailing slash. */
export const prefixOf = (port: number): string => `/p/${port}`;

/** Where the preview script is served inside a port's prefix (the app's own file there is out of reach). */
export const SCRIPT_PATH = '/__wandr/preview.js';

/**
 * What an app's `__Host-` cookies are called on the previews' origin. Browsers
 * keep a `__Host-` cookie only with `Path=/`, and the app's path is its
 * prefix; under another name the browser keeps it, and the app gets it back
 * under its own (upstreamCookie).
 */
const HOST_ALIAS = '__wandr-Host-';
const HOST_PREFIX = /^__Host-/i;

const LOOPBACK = /^(?:localhost|127\.0\.0\.1|\[::1\])$/i;

function underPrefix(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

/**
 * A URL the app or its server wrote, as the browser must load it: a
 * root-absolute path, or an absolute URL to the server itself (any loopback
 * port, which has its own prefix), moves under the prefix. Relative URLs
 * already resolve inside it, and other sites are left alone.
 */
export function rewriteUrl(value: string, port: number): string {
  const lead = /^\s*/.exec(value)?.[0] ?? '';
  const v = value.slice(lead.length);
  const prefix = prefixOf(port);
  if (/^\/(?![/\\])/.test(v)) return underPrefix(v, prefix) ? value : `${lead}${prefix}${v}`;
  // An absolute URL, or a scheme-relative one (`//localhost:5173/x`, the page's scheme).
  const m = /^(https?:|wss?:)?[/\\]{2}([^/\\?#]+)(.*)$/i.exec(v);
  if (m === null) return value;
  let host: URL;
  try {
    host = new URL(`http://${m[2] ?? ''}`);
  } catch {
    return value;
  }
  if (!LOOPBACK.test(host.hostname) || host.username !== '' || host.password !== '') return value;
  const secure = /^(?:https|wss):/i.test(m[1] ?? '');
  const p = host.port === '' ? (secure ? 443 : 80) : Number(host.port);
  const rest = m[3] ?? '';
  const path = rest.startsWith('/') ? rest : `/${rest}`;
  return `${lead}${prefixOf(p)}${path}`;
}

/** `srcset`: each candidate's URL, keeping its width or density. */
export function rewriteSrcset(value: string, port: number): string {
  return value
    .split(',')
    .map((candidate) => {
      const m = /^(\s*)(\S+)(.*)$/s.exec(candidate);
      return m === null ? candidate : `${m[1] ?? ''}${rewriteUrl(m[2] ?? '', port)}${m[3] ?? ''}`;
    })
    .join(',');
}

/** A `Link` header: every `<url>` in it. */
export function rewriteLink(value: string, port: number): string {
  return value.replaceAll(/<([^>]*)>/g, (_all, url: string) => `<${rewriteUrl(url, port)}>`);
}

/**
 * An upstream `Set-Cookie`, for the app's own prefix: its Path moves under it
 * and Domain goes (the browser would refuse `localhost` anyway). A cookie
 * named like the preview's own is dropped; a `__Host-` one is renamed
 * (HOST_ALIAS).
 */
export function rewriteSetCookie(value: string, port: number): string | undefined {
  const [first = '', ...attrs] = value.split(';');
  const name = first.slice(0, Math.max(0, first.indexOf('='))).trim();
  if (name === COOKIE_NAME) return undefined;
  const pair = HOST_PREFIX.test(name) ? `${HOST_ALIAS}${first.trimStart().slice('__Host-'.length)}` : first;
  const prefix = prefixOf(port);
  const kept = attrs.flatMap((attr) => {
    const eq = attr.indexOf('=');
    const key = (eq < 0 ? attr : attr.slice(0, eq)).trim().toLowerCase();
    if (key === 'domain') return [];
    if (key === 'path') {
      // A path, not a URL: `//x` is a path too.
      const path = attr.slice(eq + 1).trim();
      if (!path.startsWith('/')) return [` Path=${prefix}/`];
      return [` Path=${underPrefix(path, prefix) ? path : `${prefix}${path}`}`];
    }
    return [attr];
  });
  return [pair, ...kept].join(';');
}

/**
 * The Cookie header the app's server gets: without the preview's cookie, and
 * with its `__Host-` cookies under their own names again.
 */
export function upstreamCookie(header: string | null): string | undefined {
  const rest = withoutCookie(header, COOKIE_NAME);
  if (rest === undefined) return undefined;
  return rest
    .split('; ')
    .map((c) => (c.startsWith(HOST_ALIAS) ? `__Host-${c.slice(HOST_ALIAS.length)}` : c))
    .join('; ');
}

/** The policies in a Content-Security-Policy value (several headers arrive joined with commas). */
const policies = (value: string): string[][] =>
  value.split(',').map((policy) =>
    policy
      .split(';')
      .map((d) => d.trim())
      .filter((d) => d !== ''),
  );

/**
 * An upstream Content-Security-Policy without `frame-ancestors`, in each of
 * its policies: the app is shown in a frame of wandr's own page, and the
 * proxy adds a policy naming who may frame it.
 */
export function withoutFrameAncestors(value: string): string | undefined {
  const kept = policies(value)
    .map((directives) => directives.filter((d) => !/^frame-ancestors(?:\s|$)/i.test(d)).join('; '))
    .filter((policy) => policy !== '');
  return kept.length === 0 ? undefined : kept.join(', ');
}

/**
 * A nonce the page's policy accepts for scripts, to give the preview script:
 * with nonces (and 'strict-dynamic') a policy may not allow it by its address.
 */
export function scriptNonce(value: string): string | undefined {
  for (const directives of policies(value)) {
    const byName = new Map(directives.map((d) => [d.split(/\s+/)[0]?.toLowerCase() ?? '', d]));
    const rule = byName.get('script-src-elem') ?? byName.get('script-src') ?? byName.get('default-src');
    const nonce = /'nonce-([A-Za-z0-9+/_=-]+)'/.exec(rule ?? '')?.[1];
    if (nonce !== undefined) return nonce;
  }
  return undefined;
}

const URL_ATTRS = ['src', 'href', 'action', 'formaction', 'poster', 'data', 'background', 'manifest'];
const SRCSET_ATTRS = ['srcset', 'imagesrcset'];

/**
 * The script that goes first in every page: root-absolute URLs given to
 * fetch, XMLHttpRequest, WebSocket, EventSource, sendBeacon, history and
 * service worker registration move under the prefix, as rewriteUrl does.
 * It also tells wandr's page framing it where the app is now (the frame is
 * another origin, whose address that page cannot read). Plain JavaScript,
 * idempotent.
 */
export function previewScript(port: number): string {
  const prefix = JSON.stringify(prefixOf(port));
  return `(()=>{if(window.__wandrPreview)return;window.__wandrPreview=1;
const P=${prefix},H=location.host,L=/^(?:localhost|127\\.0\\.0\\.1|\\[::1\\])$/i;
const under=(p)=>p===P||p.startsWith(P+'/');
const fix=(u)=>{if(u instanceof URL)u=u.href;if(typeof u!=='string')return u;
if(/^\\/(?![\\/\\\\])/.test(u))return under(u)?u:P+u;
let x;try{x=new URL(u,location.href)}catch{return u}
if(!/^(?:https?|wss?):$/.test(x.protocol))return u;
if(x.host===H){if(under(x.pathname))return u;x.pathname=P+x.pathname;return x.href}
if(!L.test(x.hostname))return u;
const ws=x.protocol.startsWith('ws'),port=x.port||(x.protocol==='https:'||x.protocol==='wss:'?'443':'80');
return (ws?(location.protocol==='https:'?'wss:':'ws:'):location.protocol)+'//'+H+'/p/'+port+x.pathname+x.search+x.hash};
const F=window.fetch;window.fetch=function(i,o){if(i instanceof Request){const u=fix(i.url);if(u!==i.url)i=new Request(u,i)}else i=fix(i);return F.call(this,i,o)};
const O=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(m,u,...r){return O.call(this,m,fix(u),...r)};
const wrap=(C)=>C&&new Proxy(C,{construct(t,a){if(a.length)a[0]=fix(a[0]);return Reflect.construct(t,a)}});
window.WebSocket=wrap(window.WebSocket);if(window.EventSource)window.EventSource=wrap(window.EventSource);
if(navigator.sendBeacon){const B=navigator.sendBeacon.bind(navigator);navigator.sendBeacon=(u,d)=>B(fix(u),d)}
const S=navigator.serviceWorker;if(S&&S.register){const G=S.register.bind(S);S.register=(u,o)=>G(fix(u),o&&o.scope!=null?{...o,scope:fix(o.scope)}:o)}
const tell=()=>{try{if(window.parent!==window)window.parent.postMessage({wandrPreview:location.pathname+location.search+location.hash},'*')}catch{}};
for(const k of['pushState','replaceState']){const h=history[k];history[k]=function(s,t,u){const r=u===undefined||u===null?h.call(this,s,t):h.call(this,s,t,fix(u));tell();return r}}
if(window.addEventListener){addEventListener('load',tell);addEventListener('popstate',tell);addEventListener('hashchange',tell)}
})();`;
}

/**
 * Rewrites a page's root-absolute URLs into the prefix, and with `inject`
 * (a page loaded as a document, not a fragment fetched by a script) puts the
 * preview script first: at the start of <html> or <head>, else before the
 * first element. `nonce`: one the page's policy wants on its scripts.
 */
export function rewriteHtml(res: Response, port: number, inject: boolean, nonce?: string): Response {
  let injected = !inject;
  const tag = `<script src="${prefixOf(port)}${SCRIPT_PATH}"${nonce === undefined ? '' : ` nonce="${nonce}"`}></script>`;
  return new HTMLRewriter()
    .on('*', {
      element(el) {
        if (!injected) {
          injected = true;
          if (el.tagName === 'html' || el.tagName === 'head') el.prepend(tag, { html: true });
          else el.before(tag, { html: true });
        }
        for (const name of URL_ATTRS) {
          const v = el.getAttribute(name);
          if (v !== null) {
            const next = rewriteUrl(v, port);
            if (next !== v) el.setAttribute(name, next);
          }
        }
        for (const name of SRCSET_ATTRS) {
          const v = el.getAttribute(name);
          if (v !== null) el.setAttribute(name, rewriteSrcset(v, port));
        }
      },
    })
    .transform(res);
}
