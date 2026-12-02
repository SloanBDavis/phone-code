/**
 * `wandr setup` against a scripted fake `tailscale` (e2e/fakes/fake-tailscale.mjs)
 * playing each state, plus a daemon that reaches phones through `tailscale serve`
 * and gets it back by itself when Tailscale was slow to answer or serve died.
 * The real Tailscale CLI is not exercised here.
 */
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '../lib/fixtures.ts';
import { REPO, type Daemon } from '../lib/daemon.ts';
import { parse, record } from '../lib/json.ts';
import { WsClient } from '../lib/ws.ts';

const FAKE = join(REPO, 'e2e/fakes/fake-tailscale.mjs');
/** `bun`, which runs the CLI and the fakes. */
const BUN =
  (process.env['PATH'] ?? '')
    .split(':')
    .map((d) => join(d, 'bun'))
    .find((p) => p !== 'bun' && existsSync(p)) ?? 'bun';

/**
 * A PATH with `bun`, the base system tools, and (optionally) a fake
 * `tailscale`. Nothing else: a real `tailscale` in /usr/local/bin or beside
 * `bun` (a developer's Mac) must not stand in for the fake or for its absence.
 */
function pathFor(daemon: Daemon, withTailscale: boolean): string {
  const bin = join(daemon.root, withTailscale ? 'ts-bin' : 'no-ts-bin');
  mkdirSync(bin, { recursive: true });
  const link = (from: string, name: string): void => {
    if (!existsSync(join(bin, name))) symlinkSync(from, join(bin, name));
  };
  link(BUN, 'bun');
  if (withTailscale) link(FAKE, 'tailscale');
  return [bin, '/usr/bin', '/bin'].join(':');
}

/**
 * The hints name each platform's own way to install and start Tailscale; these
 * are the ones for the platform the suite runs on (Linux in CI, macOS for a
 * developer's run before a push).
 */
const MAC = process.platform === 'darwin';
const HINT = MAC
  ? { daemonDown: /Open the Tailscale app.*Connect/, install: 'tailscale.com/download/mac' }
  : { daemonDown: /systemctl enable --now tailscaled/, install: 'tailscale.com/install.sh' };

/**
 * Runs `wandr setup`. A Mac running the suite may have the real Tailscale
 * app installed: an app path that does not exist keeps it out unless a case
 * names one.
 */
async function setup(daemon: Daemon, env: Record<string, string>): Promise<Record<string, unknown>> {
  const noApp = join(daemon.root, 'no-such-app');
  const r = await daemon.cliWith({ WANDR_JSON: '1', WANDR_TAILSCALE_APP: noApp, ...env }, 'setup');
  const line = r.out.split('\n').find((l) => l.startsWith('{'));
  expect(line, r.out).toBeDefined();
  const d = record(parse(line ?? '{}'));
  expect(r.code, r.out).toBe(d['state'] === 'ready' ? 0 : 1);
  return d;
}

test('setup diagnoses each Tailscale state with one next step', async ({ daemon }) => {
  const withTs = pathFor(daemon, true);
  const cases: Array<[string, string, RegExp]> = [
    ['ready', 'ready', /wandr/],
    ['stopped', 'stopped', /tailscale up|Connect/],
    ['needs-login', 'logged-out', /sign in/],
    ['starting', 'starting', /Wait/],
    ['no-daemon', 'daemon-down', HINT.daemonDown],
    ['no-magicdns', 'no-magicdns', /login\.tailscale\.com\/admin\/dns.*MagicDNS/],
    ['no-https', 'no-https', /login\.tailscale\.com\/admin\/dns.*Enable HTTPS/],
  ];
  for (const [fake, state, next] of cases) {
    const d = await setup(daemon, { PATH: withTs, FAKE_TAILSCALE_STATE: fake });
    expect(d['state'], fake).toBe(state);
    expect(String(d['next']), fake).toMatch(next);
  }
  expect(await setup(daemon, { PATH: withTs })).toMatchObject({ domain: 'box.tail-e2e.ts.net' });

  // Not installed at all.
  const none = await setup(daemon, { PATH: pathFor(daemon, false) });
  expect(none['state']).toBe('not-installed');
  expect(String(none['next'])).toContain(HINT.install);

  // Only the macOS app's bundled CLI (not on PATH): used from there, with a note on how to enable it.
  const app = await setup(daemon, { PATH: pathFor(daemon, false), WANDR_TAILSCALE_APP: FAKE });
  expect(app['state']).toBe('ready');
  expect(String(app['cliNote'])).toContain('not on your PATH');

  // A CLI that never answers is its own state, reported after the deadline.
  const started = Date.now();
  const hung = await setup(daemon, { PATH: withTs, FAKE_TAILSCALE_STATE: 'hang' });
  expect(hung['state']).toBe('no-answer');
  expect(String(hung['summary'])).toContain('did not answer');
  expect(Date.now() - started).toBeLessThan(10_000);

  // Plain text for people: the state, the step and the routes without Tailscale.
  const text = await daemon.cliWith(
    {
      PATH: withTs,
      FAKE_TAILSCALE_STATE: 'no-https',
      WANDR_JSON: '0',
      WANDR_TAILSCALE_APP: join(daemon.root, 'no-such-app'),
    },
    'setup',
  );
  expect(text.code).toBe(1);
  expect(text.out).toContain('HTTPS certificates are not enabled');
  expect(text.out).toContain('wandr --insecure');
  expect(text.out).toContain('anyone else on that network can read');
  expect(text.out).toContain('wandr --tunnel');
  expect(text.out).toContain('wandr --url https://your.host');
});

test('with Tailscale ready the daemon serves through tailscale serve', async ({ daemon }) => {
  const { ready } = await daemon.relaunch({ local: false, env: { PATH: pathFor(daemon, true) } });
  await ready;
  expect(daemon.url).toBe('https://box.tail-e2e.ts.net');
  // The daemon itself still answers on loopback; the advertised connection is Tailscale.
  daemon.url = `http://127.0.0.1:${daemon.port}`;
  const ws = await WsClient.connect(daemon, await daemon.pairToken());
  expect(record(ws.frames.find((f) => f.t === 'ready')?.['host'])['connection']).toEqual({
    mode: 'tailscale',
    secure: true,
  });
  // Previews get an origin of their own: a second serve, on https port 8443 of the same name.
  await expect
    .poll(async () => record((await ws.rpc({ t: 'host.info', id: `h${Date.now()}` }))['data'])['preview'])
    .toEqual({ origin: 'https://box.tail-e2e.ts.net:8443' });
  ws.close();
});

test("previews leave the user's own tailscale serve config on https port 8443 alone, and say so", async ({
  daemon,
}) => {
  const theirs = {
    TCP: { '8443': { HTTPS: true } },
    Web: { 'box.tail-e2e.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } } },
  };
  const { ready } = await daemon.relaunch({
    local: false,
    env: { PATH: pathFor(daemon, true), FAKE_TAILSCALE_SERVE_STATUS: JSON.stringify(theirs) },
  });
  await ready;
  daemon.url = `http://127.0.0.1:${daemon.port}`;
  const ws = await WsClient.connect(daemon, await daemon.pairToken());
  await expect
    .poll(async () => record((await ws.rpc({ t: 'host.info', id: `h${Date.now()}` }))['data'])['preview'])
    .toEqual({
      unavailable: expect.stringContaining(
        'your tailscale serve config already uses it (http://127.0.0.1:3000). Remove that (tailscale serve --https=8443 off)',
      ),
    });
  ws.close();
});

test('behind a proxy of your own, previews need an origin of their own: WANDR_PREVIEW_URL, over https', async ({
  daemon,
}) => {
  /** The previews' origin, or why there is none, with the app behind https://wandr.example.com and WANDR_PREVIEW_URL set to `previews`. */
  const previewsWith = async (previews?: string): Promise<unknown> => {
    const { ready } = await daemon.relaunch({
      args: ['--url', 'https://wandr.example.com'],
      env: previews === undefined ? {} : { WANDR_PREVIEW_URL: previews },
    });
    await ready;
    daemon.url = `http://127.0.0.1:${daemon.port}`;
    const ws = await WsClient.connect(daemon, await daemon.pairToken());
    const info = record((await ws.rpc({ t: 'host.info', id: `h${Date.now()}` }))['data'])['preview'];
    ws.close();
    return info;
  };
  // Never the app's own origin, where a previewed page could read the device's token.
  expect(await previewsWith()).toEqual({ unavailable: expect.stringContaining('WANDR_PREVIEW_URL') });
  expect(await previewsWith('http://previews.example.com')).toEqual({
    unavailable: expect.stringContaining('https'),
  });
  expect(await previewsWith('https://previews.example.com/')).toEqual({
    origin: 'https://previews.example.com',
  });
});

test('Tailscale that answers late, and a serve that dies, heal without a restart', async ({ daemon }) => {
  const stateFile = join(daemon.root, 'tailscale-state');
  const servePid = (): number => Number(readFileSync(`${stateFile}.serve-pid`, 'utf8'));
  const pairUrl = async (): Promise<string> => (await daemon.newPairCode()).pairUrl;
  const TAILNET = 'https://box.tail-e2e.ts.net/#/pair';

  // `tailscale status` hangs while the daemon starts: this computer only, for now.
  writeFileSync(stateFile, 'hang');
  const { ready } = await daemon.relaunch({
    local: false,
    env: { PATH: pathFor(daemon, true), FAKE_TAILSCALE_STATE_FILE: stateFile },
  });
  await ready;
  expect(daemon.url).toBe(`http://localhost:${daemon.port}`);
  expect(await pairUrl()).toContain(daemon.url);

  // Tailscale answers again: the daemon starts serve, and what names the address follows.
  writeFileSync(stateFile, 'ready');
  await expect.poll(pairUrl, { timeout: 20_000 }).toContain(TAILNET);
  const ws = await WsClient.connect(daemon, await daemon.pairToken());
  const info = await ws.rpc({ t: 'host.info', id: 'h1' });
  expect(record(info['data'])['connection']).toEqual({ mode: 'tailscale', secure: true });
  ws.close();

  // serve dies: it is started again, on the same address.
  const first = servePid();
  process.kill(first, 'SIGKILL');
  await expect.poll(servePid, { timeout: 20_000 }).not.toBe(first);
  expect(await pairUrl()).toContain(TAILNET);
  expect(daemon.output).toContain('tailscale serve exited');
});
