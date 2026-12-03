# Security

wandr gives a phone remote control of a computer: a login shell as your user, and coding agents that can read, write and run anything you can. This document says what protects that access, what does not, and how to report a problem.

## Reporting a vulnerability

Please report privately through GitHub: on the repository's **Security** tab, choose **Report a vulnerability**. If that is not available, open an issue that says you have a security report and asks for a private contact, without any details. You should get an answer within a week. Fixes for confirmed issues go into the next release with credit, unless you prefer otherwise.

Only the latest release is supported.

## What is protected, and how

### Transport

- The daemon binds `127.0.0.1` by default. It reaches the phone only through an HTTPS proxy in front of that port: `tailscale serve` (automatic when available), a Cloudflare quick tunnel (`--tunnel`, opt-in), or your own proxy (`--url`).
- `/api/*` and `/ws` refuse any request that is not either a direct loopback connection or a loopback proxy reporting that the client used HTTPS (`X-Forwarded-Proto`, `Forwarded` or `CF-Visitor`). Proxy headers are believed only from a loopback peer.
- `--url` must be `https://` (or `http://localhost`). Binding to a non-loopback `--host` requires `--insecure`.
- `--insecure` turns those checks off and serves plain HTTP on the network. It prints a warning every time. Anyone who can see that traffic can read the pairing code, the device token and the whole session, and take it over.
- `/api/*`, `/ws` and `/_control/*` answer only requests whose `Host` is loopback, an IP address, the advertised URL's host, or a host of `WANDR_ALLOWED_ORIGINS` (421 otherwise). This stops DNS rebinding: a web page that points its own name at `127.0.0.1` cannot talk to the daemon as same-origin.
- `POST /api/*` with an `Origin` header from a foreign site is refused (403), so a web page cannot post a pairing attempt to the daemon (CSRF), spend a code or burn the rate limit.
- Responses carry `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY` and `frame-ancestors 'none'`; HSTS is added when the request came through an HTTPS proxy.

### Pairing

- Every pairing code has two forms, generated with a CSPRNG and rejection sampling: the **link** form in the QR code and pairing URL (26 characters, about 128 bits) and the **typed** form printed under it (10 characters from a 31-character alphabet, about 49 bits). Redeeming either one spends both.
- Codes are single use and expire after 5 minutes. At most 16 are active; older ones are dropped. Codes are compared in constant time.
- Failed attempts with the typed form are rate limited: 8 per minute per client and 40 per minute overall. Behind a local proxy (tunnel, `tailscale serve`, nginx) the client is the address the proxy reports (`CF-Connecting-IP`, the last `X-Forwarded-For` entry, or the Tailscale login), believed only from a loopback peer. The link form is never rate limited: it cannot be guessed at any rate, so nobody can lock out a QR scan or a handoff. What remains: someone who can reach `/api/pair` can keep the typed form blocked (40 wrong codes a minute from many addresses); scan the QR instead.
- The pairing URL puts the code in the fragment (`#/pair?c=`), which is not sent to the server or in a Referer.
- The QR code contains the URL and the code. Anyone who sees it while it is valid can pair instead of you. Only one device can come out of it; if the attacker is first, your phone shows "invalid or expired", so check `wandr devices` if that happens.
- Home Screen handoff codes (for iOS, see the README) are minted only by an already paired device, are link-form only, and follow the same rules. While the install coach is open, Safari keeps a fresh one in the page URL (`?h=`) and the manifest, so it is in that browser's history; anyone who reads it within 5 minutes can pair a device. Such a device is a child of the one that minted the code, so revoking that one removes it.

### Devices

- A successful pairing returns a random 256-bit token. The daemon keeps only its SHA-256 hash, in `devices.json`.
- Every WebSocket must authenticate with `hello` and the token within 5 seconds; frames before that are limited to 4 KB. Browser WebSockets must come from the app's own origin, the advertised URL, a loopback origin, or one listed in `WANDR_ALLOWED_ORIGINS`.
- `wandr revoke <id>` (or "Unpair" on the phone) invalidates a token and closes its connections. It also revokes every device paired through that device's handoff codes, transitively (its Home Screen app, and anything a thief with its token paired), and drops their unredeemed codes. `wandr devices` shows the lineage (`via <id>`).

### Local control

- `wandr pair`, `devices` and `revoke` talk to the running daemon through `/_control/*`. That endpoint accepts only direct loopback connections without proxy headers, carrying a random secret from `control.json` in the state directory.

### Data at rest

- State lives in `~/.wandr` (or `$WANDR_HOME`): paired devices, the session list, chat transcripts, terminal scrollback, Web Push keys and the control secret. The daemon sets the directory to mode 0700 every time it starts and writes its files with 0600; the Mac app's `daemon.log` there (the daemon's output, pairing links included) is set to 0600 as well. Nothing is encrypted at rest.

### Your repositories

For a chat in a git repository, wandr snapshots the working tree when each turn starts and ends, so it can show what the turn changed. A snapshot is a commit made from a temporary copy of the index: your index, branches, stash and HEAD never change. The commits are kept alive by refs under `refs/wandr/checkpoints/<chat>/` in that repository (`git for-each-ref refs/wandr` lists them) and are removed when you delete the chat; a chat keeps its last 100 turns. They hold what was in your files, as any commit does, but they are never pushed unless you push them yourself (`git push --mirror` would; `git log --all` shows them). Reading the repository never takes git's lock files, so it does not get in the way of the agent's own git.

### Linked computers

Linking another computer (`wandr link`) pairs this computer with it as a device, with the same kind of token a phone gets, stored in `~/.wandr/links.json` (0600). Anything paired with this computer can then use the linked one through it, with the same power as over its own terminal: a phone paired here is, in effect, paired there too. Unlink a computer (`wandr unlink`, or Settings) to sign this one out of it; revoking this computer's device on the other one does the same from that side. Unlinking needs the other computer to be reachable: when it is not, it is forgotten here all the same, but its token there keeps working, and `wandr unlink` (or the app) says so and names the device to revoke there (`wandr revoke <id>` on that computer). Linking the same computer again signs out the old token. Links must be `https://`, except to this same computer (`http://localhost`), so the token never crosses the network in the clear; a link that leads back to this computer, or to one already linked under another URL, is refused (each wandr reports a random instance id at `/api/health` for that).

Agents get wandr's tools (`wandr mcp`), with which they can start chats here and on linked computers. Those chats run with the permission mode of the chat that started them, and anything they want to run needs your approval in the same way. A delegated chat can delegate in turn, at most two levels down from a chat you started, and a chat has at most six delegated chats at work at a time (both counted per computer); the tools reach the daemon through the local control endpoint (the token in `control.json`), so only processes running as you can use them. `WANDR_NO_AGENT_TOOLS=1` leaves them out.

### Previews

A dev server that a chat or terminal started can be opened on the phone through the daemon's preview proxy (only `127.0.0.1` and `::1`, never the daemon's own ports, and only a server of yours, or root's: on a computer shared with other people, theirs are refused). The proxy connects only to an address one of your own listeners on that port holds (when another user's server holds `127.0.0.1` and yours `[::1]`, it goes to `[::1]`; when theirs holds the address your wildcard would use, it refuses), and it checks again on every request (from a read of the listening sockets a couple of seconds old at most), so a port that changes hands while the cookie lasts is refused too. On macOS, `lsof` may not show other users' sockets to you, so this check sees only yours there.

- **An origin of their own.** Previews are served by a second listener of the daemon (the app's port + 1 when free), never by the app's: with Tailscale a second `tailscale serve` on `https://<machine>.<tailnet>.ts.net:8443` (wandr never changes a serve config it did not add: one already on 8443 is used if it points at the preview listener, and otherwise previews stay off and say why; stopping wandr removes only its own), with `--insecure` or on this computer the same host on that port. A previewed page therefore cannot read what the app keeps in the browser (the device token is not reachable from it), cannot script the app's page, and has no app, API or socket of wandr's to talk to: that listener serves only the proxy, and the app's origin answers `/p/` with 404. Behind your own proxy (`--url`) or a tunnel there is no second address unless you give one with `WANDR_PREVIEW_URL`; until then previews are off.
- **Tickets and cookies.** A frame cannot send the device token, so the app asks over its socket for a ticket (256 random bits, one use, one port, one minute) and loads the preview with it once; the preview listener answers with a redirect that drops the ticket from the address and sets a cookie: HttpOnly, SameSite=Strict, Secure over https, scoped to `Path=/p/<port>/`, valid for 8 hours. The cookie names the device and the port and is signed with a key that exists only in the daemon's memory, so a restart ends every preview. Every request, WebSocket included, needs it and is checked against the paired devices: revoking a device stops its previews and closes their sockets and event streams. The preview listener has the same transport checks as `/api`, and answers only its own host name (DNS rebinding).
- **What a previewed page can do.** It can use the proxy for its own port, with its cookie. Previews of different ports share the previews' origin, so one previewed app can reach another's pages and storage (not its cookie, which is HttpOnly and scoped to that port's path); they are your own servers. The app's server never sees wandr's cookie, and what it sends back cannot reach beyond its prefix: its cookies are moved under it (a `__Host-` cookie, which browsers keep only with `Path=/`, is stored as `__wandr-Host-` and given back to the app under its own name), and `Strict-Transport-Security`, `Clear-Site-Data` and `Service-Worker-Allowed` are dropped. Only wandr's own pages may frame it (`frame-ancestors`, removed from each of the app's policies and set by wandr), and the frame may not navigate wandr's page. The script that keeps the app inside its prefix is a file on the previews' origin (`/p/<port>/__wandr/preview.js`), not inline, so the app's policy is not loosened for it; it carries the page's nonce when the policy asks for one.

### Pages and HTML from the agent

What an agent writes is untrusted: a prompt injection can put anything in it.

- **Its text.** Markdown is rendered with raw HTML shown as text, except a short list of harmless tags (`details`, `summary`, `kbd`, `sub`, `sup`, `br`, `mark`, `ins`, `del`, `s`, `u`, `b`, `i`, `em`, `strong`, `small`, `code`, `samp`, `var`, `abbr`). Each tag is parsed by the browser in an inert template and written again from what was parsed: its name and only `title` (on `abbr`) or `open` (on `details`), never a handler, style or link. Tags are balanced by the app, so one left open ends with its paragraph (or, for `details`, with the message), and a closing tag with nothing to close is dropped. Links stay limited to http(s) and mail; images are links, never loaded.
- **Pages** (an `html or `svg block, or a page file the agent wrote, opened with Preview) run in a frame sandboxed with `allow-scripts` only: an origin of its own, so it cannot read the app's storage, cookies or device token or touch the app's page, and it cannot navigate the app, open windows, submit forms or show dialogs. A policy at the top of its document refuses every connection (fetch, XHR, WebSocket, beacons), frames, workers, plugins and `<base>`. It may load images, styles, fonts, media and scripts over https, as the page would in a browser: opening it can tell those sites your address. The app reads only two messages from a page's frame, each checked to come from that frame: its height (kept within bounds) and a link the reader tapped (http(s) or mail, opened outside the app, only while the tap counts as a user action).
- **Page files.** `file.read` reads only `.html`, `.htm` and `.svg` files inside the chat's folder or its repository (links resolved first), up to 2 MB, for a paired device.

### What is proven

`formal/tamarin/Wandr.spthy` is a Dolev-Yao model of pairing, handoff, `hello`, unpair/revoke and the control endpoint, proved with Tamarin for each deployment mode (see `formal/README.md`). Assuming TLS works (the phone checks the certificate), codes, tokens and the control secret are unguessable, the browser is honest (origin-scoped storage, no XSS) and `control.json` is private, it proves: a device token stays secret; a socket is authorized only for a device your phone paired, and a captured `hello` authorizes nothing else; a code yields at most one device; a handoff code binds the new device to the one that minted it; after a revocation neither the device nor anything paired through it is accepted; only your CLI can use `/_control`, whatever a network attacker or a web page does. These hold for Tailscale, a trusted tunnel operator, your own proxy and loopback, with a confidential QR. The model also shows what fails: with a seen QR or a leaked handoff URL and a reachable endpoint, the attacker can win the race for that one code; with `--insecure` or a tunnel operator that is the attacker, everything is lost. Availability (the rate limit) and in-flight requests are outside the symbolic model.

## Limits: what wandr does not protect against

- **A paired phone is a shell.** Anyone who can open the app on your unlocked phone has your computer, as your user. The token sits in the app's local storage; there is no second factor and no per-session lock.
- **Agents act with your permissions.** wandr passes your approvals through, but "Bypass permissions" and "Always allow" mean the agent runs commands without asking. Neither wandr nor the agents sandbox your machine (Codex's own sandbox modes aside).
- **A token is a shell.** Revocation stops wandr access, but whatever a thief did with the shell (it could read `control.json`, or add its own SSH key) is not undone.
- **`--tunnel` is public.** The `*.trycloudflare.com` URL is reachable by anyone who learns it, and Cloudflare terminates TLS, so Cloudflare can read the traffic. The token still protects the app, but you are trusting Cloudflare and the strength of the pairing code and its rate limit.
- **Tailscale trusts your tailnet.** Every device on it can reach the pairing screen (not the app, without a token). Tailscale HTTPS certificates are publicly logged, so the machine and tailnet names appear in Certificate Transparency logs.
- **Your own proxy (`--url`)** is as safe as you configure it.
- **Notifications** go through the push service of the phone's browser vendor (Apple, Google, Mozilla). Payloads are encrypted end to end (RFC 8291), but the service sees when notifications are sent.
- **The daemon and the browser are not hardened against a compromised computer or phone.** Malware running as you on either side gets what you have.
- The Tailscale and Cloudflare integrations follow those tools' documentation; the Tailscale path has not been tested against a real tailnet yet.
