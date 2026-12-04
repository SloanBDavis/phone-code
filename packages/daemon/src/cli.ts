#!/usr/bin/env bun
/**
 * wandr CLI.
 *
 *   wandr [--port 7777] [--url https://…] [--tunnel] [--local] [--insecure [--host addr]] [--no-qr]
 *   wandr pair | devices | revoke <id>
 *
 * Security: the daemon refuses unencrypted transport by default. It binds
 * 127.0.0.1 and only advertises an https URL (tailscale serve, an opt-in
 * cloudflared quick tunnel, or --url) or a loopback one. Plain http to the network
 * requires --insecure, because anyone on the network could read the token
 * and the terminal.
 */
import { parseArgs } from 'node:util';
import { DeviceStore } from './auth/devices.ts';
import { banner, bold, dim, pairingBlock, secureUrlHelp, urlChange } from './banner.ts';
import { DAEMON_VERSION, DEFAULT_PORT, envFlag, stateDir, statePaths } from './config.ts';
import { ControlClient, liveDaemonPid } from './control-client.ts';
import { startDaemon, type DaemonOptions } from './daemon.ts';
import { moveLegacyHome } from './legacy.ts';
import { log } from './log.ts';
import { isLoopbackHost, isLoopbackUrl, isSecureUrl } from './net/transport.ts';
import { runSetup, setupHelp } from './setup.ts';
import { offerUpdate, restart, updateCommand } from './update.ts';

const HELP = `${bold('wandr')} ${dim(`v${DAEMON_VERSION}`)}: your terminal, Claude Code and Codex on your phone

Usage
  wandr [options]        start the daemon and show a pairing QR code
  wandr setup            check what your phone needs to reach this computer (Tailscale or not)
  wandr pair             show a fresh pairing QR code (daemon must be running)
  wandr devices          list paired devices
  wandr revoke <id>      revoke a paired device (id or unique prefix)
  wandr link <link>      link another computer running wandr (its \`wandr pair\` link):
                             its chats show here, and chats can start there
  wandr machines         list linked computers
  wandr unlink <id>      forget a linked computer
  wandr cursor connect   follow your Cursor app chats on your phone and reply when a turn ends
  wandr cursor disconnect
                             remove wandr's hooks from Cursor (keeps your other hooks)
  wandr mod …            add, list, switch and remove mods (\`wandr mod help\`)
  wandr update           install the latest version (wandr also offers it at startup)
  wandr update --beta    switch to beta versions (new features first) and install the latest
  wandr update --stable  switch back to stable versions only

Options
  --port <n>     port to listen on (default ${DEFAULT_PORT}, moves up if busy)
  --url <url>    public https URL of your own reverse proxy to this port
  --tunnel       expose on a PUBLIC Cloudflare quick tunnel URL (needs cloudflared)
  --local        this computer only: no tailscale serve auto-setup
  --insecure     serve plain http to your network (anyone on it can read your
                 token and terminal); binds 0.0.0.0 unless --host is given
  --host <addr>  bind address (default 127.0.0.1; others need --insecure)
  --no-qr        do not print the QR code

  With no --url/--tunnel, wandr uses \`tailscale serve\` (Tailscale with
  HTTPS enabled, private to your own devices), else it only listens on this
  computer and explains how to get an https URL. A public tunnel is never
  started unless you pass --tunnel.
  -v, --version  print the version
  -h, --help     show this help

Environment
  WANDR_HOME        state directory (default ~/.wandr)
  WANDR_PORT        port when --port is not given (default 7777)
  WANDR_ECHO_AGENT  1 = use a built-in fake agent (development)
  WANDR_LOG         debug | info | warn | error
  WANDR_NO_UPDATE_CHECK
                        1 = do not look for a newer version at startup
`;

function fmtTime(ms: number): string {
  return new Date(ms).toLocaleString();
}

async function pairCommand(home: string, noQr: boolean): Promise<number> {
  const client = await ControlClient.connect(home);
  if (client === undefined) {
    process.stderr.write('wandr is not running. Start it with `wandr`.\n');
    return 1;
  }
  const pair = await client.pair();
  if (isLoopbackUrl(pair.pairUrl)) {
    // A QR code for a loopback URL is useless on a phone.
    const port = Number(new URL(pair.pairUrl).port);
    process.stdout.write(`\n${secureUrlHelp(port)}\n\n  On this computer you can open ${pair.pairUrl}\n\n`);
    return 0;
  }
  process.stdout.write(`\n${await pairingBlock(pair, !noQr)}\n\n`);
  return 0;
}

async function devicesCommand(home: string): Promise<number> {
  const client = await ControlClient.connect(home);
  const list =
    client === undefined ? (await DeviceStore.load(statePaths(home).devices)).list() : await client.devices();
  if (list.length === 0) {
    process.stdout.write('No paired devices.\n');
    return 0;
  }
  for (const d of list) {
    const push = d.push > 0 ? dim(' · push') : '';
    const via = d.parent === undefined ? '' : dim(` · via ${d.parent}`);
    process.stdout.write(
      `${bold(d.id)}  ${d.name}  ${dim(`paired ${fmtTime(d.createdAt)} · last seen ${fmtTime(d.lastSeenAt)}`)}${via}${push}\n`,
    );
  }
  return 0;
}

/** `wandr machines | link <pairing link> | unlink <id>`: computers linked to this one (machines/hub.ts). */
async function machinesCommand(
  home: string,
  action: 'list' | 'link' | 'unlink',
  arg?: string,
): Promise<number> {
  const client = await ControlClient.connect(home);
  if (client === undefined) {
    process.stderr.write('wandr is not running: start it first (run `wandr`).\n');
    return 1;
  }
  try {
    if (action === 'link') {
      if (arg === undefined || arg === '') {
        process.stderr.write(
          'Usage: wandr link <pairing link>\nOn the other computer, run `wandr pair` and copy the link it shows.\n',
        );
        return 1;
      }
      const m = await client.link(arg);
      process.stdout.write(
        `Linked ${bold(m.name)} (${m.url}). Its chats are listed with this computer's, and new chats can start there.\n`,
      );
      return 0;
    }
    if (action === 'unlink') {
      if (arg === undefined || arg === '') {
        process.stderr.write('Usage: wandr unlink <id>  (see `wandr machines`)\n');
        return 1;
      }
      const r = await client.unlink(arg);
      if (r.warning !== undefined) {
        // Forgotten here, but its token still works there: say so, and how to end it.
        process.stderr.write(`${r.warning}\n`);
        return 1;
      }
      process.stdout.write('Unlinked, and signed out of it.\n');
      return 0;
    }
    const list = await client.machines();
    if (list.length === 0) {
      process.stdout.write('No computers linked. Link one with `wandr link <pairing link>`.\n');
      return 0;
    }
    for (const m of list) {
      const state = m.online ? 'online' : `offline${m.error === undefined ? '' : `: ${m.error}`}`;
      process.stdout.write(`${bold(m.id)}  ${m.name}  ${dim(`${m.url} · ${state}`)}\n`);
    }
    return 0;
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

async function revokeCommand(home: string, id: string | undefined): Promise<number> {
  if (id === undefined || id === '') {
    process.stderr.write('Usage: wandr revoke <device id>\n');
    return 1;
  }
  const client = await ControlClient.connect(home);
  let revoked: Array<{ id: string; name: string }>;
  if (client === undefined) {
    // Editing devices.json under a running daemon would be silently undone by it.
    const pid = await liveDaemonPid(home);
    if (pid !== undefined) {
      process.stderr.write(`The daemon (pid ${pid}) is not answering yet; try again in a moment.\n`);
      return 1;
    }
    const store = await DeviceStore.load(statePaths(home).devices);
    revoked = store.revoke(id);
    await store.flush();
  } else {
    const r = await client.revoke(id);
    revoked = r === null ? [] : [r.revoked, ...r.also];
  }
  const [target, ...also] = revoked;
  if (target === undefined) {
    process.stderr.write(`No device matches "${id}" (run \`wandr devices\`).\n`);
    return 1;
  }
  process.stdout.write(`Revoked ${target.name} (${target.id}).\n`);
  // Devices paired through its handoff codes (e.g. its Home Screen app) go with it.
  for (const d of also) process.stdout.write(`Also revoked ${d.name} (${d.id}), paired through it.\n`);
  return 0;
}

async function loadAdapters(): Promise<DaemonOptions['adapters']> {
  if (envFlag('WANDR_ECHO_AGENT')) {
    const { createEchoAdapters } = await import('./dev/echo-agent.ts');
    return createEchoAdapters();
  }
  const { createAdapters } = await import('./agents/index.ts');
  return createAdapters();
}

/** An error with where it came from, for the log. */
function withStack(err: unknown): unknown {
  return err instanceof Error ? (err.stack ?? err) : err;
}

async function serve(values: Record<string, string | boolean | undefined>): Promise<number> {
  // --port, else WANDR_PORT (the Mac app sets it when it runs its own wandr elsewhere).
  const portRaw = typeof values['port'] === 'string' ? values['port'] : process.env['WANDR_PORT'];
  const portArg = portRaw !== undefined && portRaw !== '' ? Number(portRaw) : undefined;
  if (portArg !== undefined && (!Number.isInteger(portArg) || portArg < 1 || portArg > 65535)) {
    process.stderr.write('--port must be a number between 1 and 65535\n');
    return 1;
  }
  const insecure = values['insecure'] === true;
  const url = typeof values['url'] === 'string' ? values['url'] : undefined;
  if (url !== undefined && !/^https?:\/\/[^/\s]+/.test(url)) {
    process.stderr.write('--url must be an http(s) URL\n');
    return 1;
  }
  if (url !== undefined && !insecure && !isSecureUrl(url)) {
    process.stderr.write(
      '--url must be https:// (or http://localhost). Plain http would let anyone on the network\n' +
        'read your pairing code, device token and terminal. Put an HTTPS proxy in front, or pass --insecure.\n',
    );
    return 1;
  }
  const host = typeof values['host'] === 'string' ? values['host'] : undefined;
  if (host !== undefined && !insecure && !isLoopbackHost(host)) {
    process.stderr.write(
      `--host ${host} would serve plain http to the network, where anyone could read your token and\n` +
        'terminal. wandr listens on 127.0.0.1 and reaches your phone through https instead.\n' +
        'Pass --insecure as well if you really want this.\n',
    );
    return 1;
  }
  const daemon = await startDaemon({
    adapters: await loadAdapters(),
    ...(portArg === undefined ? {} : { port: portArg }),
    ...(host === undefined ? {} : { hostname: host }),
    ...(url === undefined ? {} : { publicUrl: url }),
    tunnel: values['tunnel'] === true,
    insecure,
    autoTunnel: values['local'] !== true,
  });
  const json = envFlag('WANDR_JSON');
  const showQr = values['no-qr'] !== true;
  const interactive = process.stdin.isTTY && !json;
  if (json) {
    const ready = {
      url: daemon.url,
      port: daemon.port,
      pairCode: daemon.pair.code,
      pairUrl: daemon.pair.pairUrl,
    };
    process.stdout.write(`WANDR_READY ${JSON.stringify(ready)}\n`);
  } else {
    const help = daemon.phoneReachable || daemon.insecure ? undefined : await setupHelp(daemon.port);
    process.stdout.write(await banner(daemon, showQr, interactive, help));
    daemon.onUrlChange = () => void urlChange(daemon, showQr).then((text) => process.stdout.write(text));
  }

  if (interactive) {
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', () => {
      if (!daemon.phoneReachable) return;
      void pairingBlock(daemon.newPairCode(), showQr).then((block) => process.stdout.write(`\n${block}\n\n`));
    });
  }

  return new Promise<number>((resolve) => {
    let stopping = false;
    /** Save everything and exit with `code`; asked a second time, exit at once. */
    const shutdown = (code: number): void => {
      if (stopping) {
        resolve(1);
        return;
      }
      stopping = true;
      process.stdin.pause();
      daemon.stop().then(
        () => resolve(code),
        (err: unknown) => {
          log.error('shutdown failed', err);
          resolve(1);
        },
      );
    };
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => shutdown(0));
    // Bun exits on either of these, with nothing saved. A rejection nobody handled is
    // one operation gone wrong: log it and carry on. After an exception anything may be
    // half done: shut down the way a signal does, and exit non-zero.
    process.on('unhandledRejection', (err) => log.error('unhandled rejection:', withStack(err)));
    process.on('uncaughtException', (err) => {
      log.error('uncaught exception:', withStack(err));
      if (!stopping) shutdown(1);
    });
  });
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        port: { type: 'string', short: 'p' },
        host: { type: 'string' },
        url: { type: 'string' },
        tunnel: { type: 'boolean' },
        insecure: { type: 'boolean' },
        local: { type: 'boolean' },
        'no-qr': { type: 'boolean' },
        beta: { type: 'boolean' },
        stable: { type: 'boolean' },
        yes: { type: 'boolean', short: 'y' },
        purge: { type: 'boolean' },
        link: { type: 'boolean' },
        version: { type: 'boolean', short: 'v' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n\n${HELP}`);
    return 1;
  }
  const { values, positionals } = parsed;
  if (values.help === true && positionals[0] !== 'mod' && positionals[0] !== 'mods') {
    process.stdout.write(HELP);
    return 0;
  }
  if (values.version === true) {
    process.stdout.write(`${DAEMON_VERSION}\n`);
    return 0;
  }
  const legacy = await moveLegacyHome();
  if (legacy === 'moved') {
    process.stderr.write(
      'wandr was called phone-code: its devices and chats moved from ~/.phonecode to ~/.wandr.\n',
    );
  } else if (legacy !== 'none') {
    process.stderr.write(
      `phone-code (wandr's old name) is still running (pid ${legacy.running}). Stop it, then start wandr again: ` +
        'it moves your devices and chats from ~/.phonecode to ~/.wandr.\n',
    );
    return 1;
  }
  const home = stateDir();
  const [command, arg, arg2] = positionals;
  switch (command) {
    case undefined:
    case 'start':
      // A newer release, at a terminal: offer it, and carry on as the new version.
      if (await offerUpdate(home)) return restart(argv);
      return serve(values);
    case 'update':
      if (values.beta === true && values.stable === true) {
        process.stderr.write('Choose one: --beta or --stable.\n');
        return 1;
      }
      return updateCommand(
        home,
        values.beta === true ? 'beta' : values.stable === true ? 'stable' : undefined,
      );
    case 'pair':
      return pairCommand(home, values['no-qr'] === true);
    case 'cursor':
      return cursorCommand(arg);
    case 'devices':
      return devicesCommand(home);
    case 'setup': {
      const r = await runSetup({ json: envFlag('WANDR_JSON') });
      return r === 'start' ? serve(values) : r;
    }
    case 'revoke':
      return revokeCommand(home, arg);
    case 'machines':
      return machinesCommand(home, 'list');
    case 'mcp': {
      // Started by the daemon for an agent (machines/mcp.ts), not by people.
      const chat = process.env['WANDR_CHAT'];
      if (chat === undefined) {
        process.stderr.write('wandr mcp is started by wandr for its agents.\n');
        return 1;
      }
      const { runMcp } = await import('./machines/mcp.ts');
      return runMcp(home, chat);
    }
    case 'mod':
    case 'mods': {
      if (values.help === true) {
        const { MOD_HELP } = await import('./mods/cli.ts');
        process.stdout.write(MOD_HELP);
        return 0;
      }
      const { modCommand } = await import('./mods/cli.ts');
      return modCommand(home, arg, arg2, {
        yes: values.yes === true,
        purge: values.purge === true,
        link: values.link === true,
      });
    }
    case 'link':
      return machinesCommand(home, 'link', arg);
    case 'unlink':
      return machinesCommand(home, 'unlink', arg);
    default:
      process.stderr.write(`Unknown command "${command}".\n\n${HELP}`);
      return 1;
  }
}

async function cursorCommand(action: string | undefined): Promise<number> {
  const { connectCursor, cursorDir, cursorStatus, disconnectCursor } = await import('./cursor/hooks.ts');
  try {
    if (action === 'connect') {
      await connectCursor();
      process.stdout.write(
        `Connected. wandr's hooks are in ${cursorDir()}/hooks.json (your other hooks are kept).\n` +
          'Your Cursor app chats now show up on your phone while wandr runs; reply there when Cursor finishes a turn.\n',
      );
      return 0;
    }
    if (action === 'disconnect') {
      await disconnectCursor();
      process.stdout.write("Disconnected: wandr's hooks are removed from Cursor.\n");
      return 0;
    }
    const s = await cursorStatus();
    process.stdout.write(
      `Cursor: ${s.installed ? 'installed' : 'not found'}; wandr hooks: ${s.connected ? 'connected' : 'not connected'}\n` +
        (s.connected ? '' : 'Connect with: wandr cursor connect\n'),
    );
    return 0;
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}

/** Run the CLI and exit with its status. */
export function run(): void {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      log.error('fatal:', err);
      process.exit(1);
    },
  );
}

if (import.meta.main) run();
