/**
 * Updates: `wandr update`, and the question at startup when a newer
 * release is out.
 *
 * Two channels (version.ts): stable, the default, and beta. On stable the
 * latest version is read from where GitHub sends `/releases/latest`
 * (…/releases/tag/vX.Y.Z), which never names a pre-release. On beta it is the
 * newest of the recent releases GitHub's API lists, betas included. Either is
 * asked at most once every 12 hours (cached in the state directory, with the
 * channel). Installing is install.sh, the same script a first install runs,
 * pointed at the folder this executable is in: it downloads, checks the
 * checksum and swaps the file in one rename.
 */
import { dirname, join, sep } from 'node:path';
import { realpathSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { DAEMON_VERSION, envFlag } from './config.ts';
import { liveDaemonPid } from './control-client.ts';
import { readJson, writeFileAtomic } from './util/files.ts';
import { isRecord } from './util/guards.ts';
import {
  defaultChannel,
  isChannel,
  isNewer,
  isPrerelease,
  newestFor,
  parseVersion,
  type Channel,
} from './version.ts';

const REPO = 'SloanBDavis/wandr';
const LATEST_URL = `https://github.com/${REPO}/releases/latest`;
/** Newest first; drafts are not listed to anyone without push access. */
const RELEASES_URL = `https://api.github.com/repos/${REPO}/releases?per_page=30`;
const SCRIPT_URL = `https://raw.githubusercontent.com/${REPO}/main/install.sh`;
const CHECK_EVERY_MS = 12 * 60 * 60_000;
const CHECK_TIMEOUT_MS = 2500;

/** The latest stable release's version, without the `v`. */
async function latestStable(timeoutMs: number): Promise<string | undefined> {
  try {
    const res = await fetch(process.env['WANDR_LATEST_URL'] || LATEST_URL, {
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const tag = /\/releases\/tag\/v?([^/?#]+)/.exec(res.headers.get('location') ?? '')?.[1];
    return tag !== undefined && parseVersion(tag)?.pre.length === 0 ? tag : undefined;
  } catch {
    return undefined;
  }
}

/** The newest release, beta or stable, among the recent ones; without the `v`. */
async function latestBeta(timeoutMs: number): Promise<string | undefined> {
  try {
    const res = await fetch(process.env['WANDR_RELEASES_URL'] || RELEASES_URL, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'wandr-updater' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return undefined;
    const list: unknown = await res.json();
    if (!Array.isArray(list)) return undefined;
    const tags = list.flatMap((r) =>
      isRecord(r) && r['draft'] !== true && typeof r['tag_name'] === 'string' ? [r['tag_name']] : [],
    );
    return newestFor('beta', tags);
  } catch {
    return undefined;
  }
}

/** The newest version `channel` is offered, without the `v`. */
export function latestVersion(channel: Channel, timeoutMs = CHECK_TIMEOUT_MS): Promise<string | undefined> {
  return channel === 'beta' ? latestBeta(timeoutMs) : latestStable(timeoutMs);
}

/** How this wandr got here, which decides how it is updated. */
export type InstallKind =
  | { kind: 'standalone'; path: string }
  | { kind: 'app'; path: string }
  | { kind: 'npm' }
  | { kind: 'source' };

export function installKind(): InstallKind {
  if (!Bun.isStandaloneExecutable) return { kind: 'source' };
  let path = process.execPath;
  try {
    path = realpathSync(path);
  } catch {
    // Keep the path as given.
  }
  if (path.includes(`.app${sep}Contents${sep}`)) return { kind: 'app', path };
  if (path.split(sep).includes('node_modules')) return { kind: 'npm' };
  return { kind: 'standalone', path };
}

const HOW: Record<Exclude<InstallKind['kind'], 'standalone'>, string> = {
  app: "This wandr is the Mac app's own: update the app (Wandr > Check for Updates) and the command updates with it.",
  npm: 'This wandr was installed with npm: run `npm install -g wandr@latest`.',
  source: 'This wandr runs from source: `git pull` updates it.',
};

async function installScript(): Promise<string> {
  const local = process.env['WANDR_INSTALL_SCRIPT'];
  if (local) return Bun.file(local).text();
  const res = await fetch(SCRIPT_URL, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`could not download the installer (${res.status})`);
  return res.text();
}

/** Downloads `version` over the executable at `path`. */
async function install(path: string, version: string): Promise<boolean> {
  const script = await installScript();
  const proc = Bun.spawn(['sh', '-s', '--', '--cli'], {
    stdin: new Blob([script]),
    stdout: 'inherit',
    stderr: 'inherit',
    env: {
      ...process.env,
      WANDR_INSTALL: dirname(path),
      WANDR_VERSION: `v${version}`,
      WANDR_QUIET: '1',
    },
  });
  return (await proc.exited) === 0;
}

interface UpdateState {
  /** The channel chosen with `wandr update --beta` / `--stable`; absent: defaultChannel. */
  channel?: Channel;
  checkedAt?: number;
  /** What the last check found, and on which channel: a switch makes it stale. */
  latest?: string;
  checkedChannel?: Channel;
  /** A version the user said no to: mentioned in one line from then on, not asked again. */
  declined?: string;
}

const stateFile = (home: string): string => join(home, 'update.json');

async function readState(home: string): Promise<UpdateState> {
  const saved = await readJson(stateFile(home));
  const rec = isRecord(saved) ? saved : {};
  return {
    ...(isChannel(rec['channel']) ? { channel: rec['channel'] } : {}),
    ...(typeof rec['checkedAt'] === 'number' ? { checkedAt: rec['checkedAt'] } : {}),
    ...(typeof rec['latest'] === 'string' ? { latest: rec['latest'] } : {}),
    ...(isChannel(rec['checkedChannel']) ? { checkedChannel: rec['checkedChannel'] } : {}),
    ...(typeof rec['declined'] === 'string' ? { declined: rec['declined'] } : {}),
  };
}

const writeState = (home: string, state: UpdateState): Promise<void> =>
  writeFileAtomic(stateFile(home), JSON.stringify(state)).catch(() => undefined);

/** The channel this copy follows: the one chosen, else the one its own version came from. */
const channelOf = (state: UpdateState): Channel => state.channel ?? defaultChannel(DAEMON_VERSION);

/** `wandr update [--beta | --stable]`: 0 when up to date or updated. */
export async function updateCommand(home: string, choose?: Channel): Promise<number> {
  const how = installKind();
  const state = await readState(home);
  if (choose !== undefined && choose !== channelOf(state)) {
    state.channel = choose;
    delete state.declined;
    await writeState(home, state);
    process.stdout.write(
      choose === 'beta'
        ? 'Switched to beta versions: you get each new beta, and each stable version too.\n'
        : 'Switched to stable versions only.\n',
    );
  }
  const channel = channelOf(state);
  const latest = await latestVersion(channel, 15_000);
  if (latest === undefined) {
    process.stderr.write('Could not find the latest version (is github.com reachable?).\n');
    return 1;
  }
  state.latest = latest;
  state.checkedChannel = channel;
  state.checkedAt = Date.now();
  await writeState(home, state);
  if (!isNewer(latest, DAEMON_VERSION)) {
    process.stdout.write(
      channel === 'stable' && isPrerelease(DAEMON_VERSION)
        ? `This is beta ${DAEMON_VERSION}, newer than the latest stable version (${latest}). ` +
            'The next stable version is offered when it is out.\n'
        : `wandr ${DAEMON_VERSION} is the latest ${channel === 'beta' ? 'beta' : 'version'}.\n`,
    );
    return 0;
  }
  process.stdout.write(`wandr ${latest} is available (this is ${DAEMON_VERSION}).\n`);
  if (how.kind !== 'standalone') {
    process.stdout.write(`${HOW[how.kind]}\n`);
    return 1;
  }
  try {
    if (!(await install(how.path, latest))) return 1;
  } catch (err) {
    process.stderr.write(`Update failed: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
  if ((await liveDaemonPid(home)) !== undefined) {
    process.stdout.write('wandr is running: stop it (Ctrl+C) and start it again to use the new version.\n');
  }
  return 0;
}

async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await new Promise<string>((resolve) => {
      rl.question(question, resolve);
      // Nobody at the terminal (a start nobody watches): a minute without an answer is a no.
      setTimeout(() => resolve('n'), 60_000).unref();
    });
  } finally {
    rl.close();
  }
}

/**
 * At startup, at a terminal: when a newer release is out, offer it. Returns
 * true when it was installed (the caller then starts the new executable).
 * Never in the way: no question without a terminal, in scripts, or when the
 * check cannot reach GitHub quickly.
 */
export async function offerUpdate(home: string): Promise<boolean> {
  if (envFlag('WANDR_NO_UPDATE_CHECK') || envFlag('WANDR_JSON') || envFlag('CI')) return false;
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  const how = installKind();
  if (how.kind !== 'standalone') return false;

  const state = await readState(home);
  const channel = channelOf(state);
  const stale = state.checkedChannel !== channel || Date.now() - (state.checkedAt ?? 0) > CHECK_EVERY_MS;
  if (stale) {
    const latest = await latestVersion(channel);
    // An unreachable GitHub is tried again next time, not for another 12 hours.
    if (latest === undefined) return false;
    state.latest = latest;
    state.checkedChannel = channel;
    state.checkedAt = Date.now();
    await writeState(home, state);
  }
  const latest = state.latest;
  if (latest === undefined || !isNewer(latest, DAEMON_VERSION)) return false;
  if (state.declined === latest) {
    process.stdout.write(`wandr ${latest} is available: run \`wandr update\`.\n\n`);
    return false;
  }
  const answer = (await ask(`wandr ${latest} is available (this is ${DAEMON_VERSION}). Update now? [Y/n] `))
    .trim()
    .toLowerCase();
  if (answer !== '' && answer !== 'y' && answer !== 'yes') {
    state.declined = latest;
    await writeState(home, state);
    process.stdout.write('Not now. Later: `wandr update`.\n\n');
    return false;
  }
  try {
    if (await install(how.path, latest)) return true;
  } catch (err) {
    process.stderr.write(`Update failed: ${err instanceof Error ? err.message : String(err)}\n`);
  }
  process.stdout.write('Starting the version you have.\n\n');
  return false;
}

/** Runs the freshly installed executable in place of this one; resolves with its exit code. */
export async function restart(argv: string[]): Promise<number> {
  const how = installKind();
  const path = how.kind === 'standalone' ? how.path : process.execPath;
  const proc = Bun.spawn([path, ...argv], {
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
    env: { ...process.env, WANDR_NO_UPDATE_CHECK: '1' },
  });
  // Ctrl+C at the terminal reaches both processes: the new one shuts down and this
  // one waits for it. A signal sent to this process alone is passed on.
  process.on('SIGINT', () => {});
  for (const s of ['SIGTERM', 'SIGHUP'] as const) process.on(s, () => proc.kill(s));
  return proc.exited;
}
