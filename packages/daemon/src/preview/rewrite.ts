/**
 * Keeps a proxied app inside its prefix. The app is served at `/p/<port>/`,
 * but it was written for `/`: its pages say `/assets/app.js`, its scripts
 * call `fetch('/api')`, its server redirects to `/login` or to
 * `http://localhost:5173/`. Three things put those under the prefix:
 *
 * - HTML: root-absolute `src`, `href`, `action` (and the like) are rewritten,
 *   and a small script goes first in the page that does the same for `fetch`,
 *   `XMLHttpRequest`, `WebSocket`, `EventSource` and `history`.
 * - Headers: `Location`, `Link` and `Set-Cookie` paths.
 * - What neither reaches (a module importing `/src/main.ts`, a stylesheet's
 *   `url(/font.woff)`) arrives at the daemon outside the prefix, with the
 *   page that asked in `Referer`; proxy.ts sends it back under the prefix.
 */
import { COOKIE_NAME } from './auth.ts';

/** The path a port's preview is served under, without the trailing slash. */
export const prefixOf = (port: number): string => `/p/${port}`;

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
  if (v.startsWith('/') && !v.startsWith('//') && !v.startsWith('/\\'))
    return underPrefix(v, prefix) ? value : `${lead}${prefix}${v}`;
  const m = /^(?:https?:|wss?:)\/\/([^/?#]+)(.*)$/i.exec(v);
  if (m === null) return value;
  let host: URL;
  try {
    host = new URL(`http://${m[1] ?? ''}`);
  } catch {
    return value;
  }
  if (!LOOPBACK.test(host.hostname) || host.username !== '' || host.password !== '') return value;
  const secure = /^(?:https|wss):/i.test(v);
  const p = host.port === '' ? (secure ? 443 : 80) : Number(host.port);
  const rest = m[2] ?? '';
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
 * named like the preview's own is dropped.
 */
export function rewriteSetCookie(value: string, port: number): string | undefined {
  const [pair = '', ...attrs] = value.split(';');
  if (pair.slice(0, Math.max(0, pair.indexOf('='))).trim() === COOKIE_NAME) return undefined;
  const kept = attrs.flatMap((attr) => {
    const eq = attr.indexOf('=');
    const name = (eq < 0 ? attr : attr.slice(0, eq)).trim().toLowerCase();
    if (name === 'domain') return [];
    if (name === 'path') {
      const path = attr.slice(eq + 1).trim();
      return [` Path=${path.startsWith('/') ? rewriteUrl(path, port) : `${prefixOf(port)}/`}`];
    }
    return [attr];
  });
  return [pair, ...kept].join(';');
}

/**
 * An upstream Content-Security-Policy without `frame-ancestors`: the app is
 * shown in a frame of wandr's own page. The proxy sets its own (`'self'`).
 */
export function withoutFrameAncestors(value: string): string | undefined {
  const kept = value
    .split(';')
    .map((d) => d.trim())
    .filter((d) => d !== '' && !/^frame-ancestors(?:\s|$)/i.test(d));
  return kept.length === 0 ? undefined : kept.join('; ');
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
 * first element.
 */
export function rewriteHtml(res: Response, port: number, inject: boolean): Response {
  let injected = !inject;
  const tag = `<script>${previewScript(port)}</script>`;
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
