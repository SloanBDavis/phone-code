/**
 * Previews in the demo: the site chat ("Migrate to Vite 6") has its dev
 * server on :5173, and opening it shows a static page made here, not a proxy.
 */
import type { PreviewServer, PreviewTicket } from '@wandr/protocol';

const SITE_SESSION = 'demo-vite';
const SITE_PORT = 5173;

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Acme</title>
<style>
body{margin:0;font:16px/1.5 system-ui,-apple-system,sans-serif;color:#1c1917;background:#fafaf9}
header{display:flex;justify-content:space-between;align-items:center;padding:18px 22px;border-bottom:1px solid #e7e5e4}
header b{font-size:18px;letter-spacing:-.02em}nav a{margin-left:16px;color:#57534e;text-decoration:none;font-size:14px}
main{padding:44px 22px;max-width:560px;margin:0 auto}h1{font-size:34px;line-height:1.1;letter-spacing:-.03em;margin:0 0 12px}
p{color:#57534e;margin:0 0 24px}.cta{display:inline-block;padding:12px 18px;border-radius:12px;background:#4f46e5;color:#fff;text-decoration:none;font-weight:600}
.cards{display:grid;gap:12px;margin-top:36px}.card{padding:16px;border:1px solid #e7e5e4;border-radius:14px;background:#fff}
.card b{display:block;margin-bottom:4px}footer{padding:24px 22px;color:#a8a29e;font-size:13px;text-align:center}
.badge{display:inline-block;margin-bottom:16px;padding:3px 10px;border-radius:99px;background:#eef2ff;color:#4338ca;font-size:13px;font-weight:600}
</style></head><body>
<header><b>Acme</b><nav><a href="#">Docs</a><a href="#">Pricing</a><a href="#">Blog</a></nav></header>
<main><span class="badge">Now on Vite 6</span><h1>Ship invoices your customers actually read.</h1>
<p>Acme turns your billing data into clear, branded invoices, sent on time in every currency.</p>
<a class="cta" href="#">Start free</a>
<div class="cards"><div class="card"><b>Tax done right</b>Rates for 40 countries, updated every month.</div>
<div class="card"><b>PDF and web</b>Every invoice has a page your customer can pay from.</div></div></main>
<footer>This page is part of the wandr demo: a dev server on your computer would show here.</footer>
</body></html>`;

/** The servers the demo's sessions started. */
export function demoServers(sessionId: string | undefined): PreviewServer[] {
  if (sessionId !== undefined && sessionId !== SITE_SESSION) return [];
  return [{ port: SITE_PORT, process: 'node', pid: 48211, sessionId: SITE_SESSION }];
}

/** A preview of the site's dev server, or why there is none. */
export function demoPreview(port: number): PreviewTicket | string {
  if (port !== SITE_PORT) return `Nothing listens on localhost:${port} in the demo. Try ${SITE_PORT}.`;
  return {
    url: `data:text/html;charset=utf-8,${encodeURIComponent(PAGE)}`,
    path: `/p/${port}/`,
    expiresAt: Date.now() + 60_000,
  };
}
