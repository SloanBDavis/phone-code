/**
 * `wandr mod …`: installing, listing, switching and removing mods. Only here,
 * on the computer: a mod runs as you, so nothing over the network (a phone,
 * a linked computer) can add or remove one.
 *
 * The CLI changes the files (store.ts), then asks a running wandr to load the
 * mods again (`/_control/mods/reload`): changes take effect right away.
 */
import type { ModInfo } from '@wandr/protocol';
import { spawn } from 'node:child_process';
import { cp, mkdir, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { bold, dim, green, red, yellow } from '../banner.ts';
import { ControlClient } from '../control-client.ts';
import { randomId } from '../util/files.ts';
import { API_V1, apiFor, SUPPORTED_API } from './api.ts';
import { isManifest, MANIFEST, MOD_ID, readManifest, type ModManifest } from './manifest.ts';
import { disabledMods, installedIds, modDataDir, modDir, modsDir, setModEnabled } from './store.ts';

const MODS_DOCS = 'https://github.com/SloanBDavis/wandr/blob/main/docs/mods.md';

export const MOD_HELP = `${bold('wandr mod')}: mods add agents, slash commands, tools, panes and themes to wandr

Usage
  wandr mod list                 the installed mods, and what each adds
  wandr mod add <folder | git URL>
                                 install a mod (a copy of the folder, or a clone of the repository)
  wandr mod add --link <folder>  install a folder you are working on, as it is (a link, not a copy)
  wandr mod enable <id>          switch a mod on
  wandr mod disable <id>         switch a mod off
  wandr mod remove <id>          uninstall a mod (its saved data stays unless --purge)
  wandr mod new <id>             make a new mod to start from, installed and switched on

Options
  -y, --yes      do not ask before adding
  --purge        with remove: also delete what the mod saved
  --link         with add: link the folder instead of copying it

  Mods are folders in ~/.wandr/mods. A mod runs as you, with all your access:
  add only mods you trust. See ${MODS_DOCS}
`;

export interface ModFlags {
  yes: boolean;
  purge: boolean;
  link: boolean;
}

const out = (s: string): void => {
  process.stdout.write(s);
};
const fail = (s: string): number => {
  process.stderr.write(`${s}\n`);
  return 1;
};

/** A git URL (cloned), as opposed to a folder (copied). */
function isGitUrl(s: string): boolean {
  return /^(?:https?|ssh|git|file):\/\//.test(s) || /^[\w.-]+@[\w.-]+:/.test(s);
}

function run(cmd: string, args: string[]): Promise<{ code: number; stderr: string }> {
  return new Promise((done) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (b: Buffer) => {
      stderr += b.toString();
    });
    child.on('error', (err) => done({ code: 127, stderr: err.message }));
    child.on('close', (code) => done({ code: code ?? 1, stderr }));
  });
}

async function ask(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise<string>((done) => {
    rl.question(question, done);
  });
  rl.close();
  return /^y(?:es)?$/i.test(answer.trim());
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

/** What a manifest adds, one line each, for `add` and `list`. */
function manifestLines(m: ModManifest): string[] {
  const lines: string[] = [];
  for (const h of m.harnesses)
    lines.push(`agent ${bold(h.name)} (${h.id}): runs ${[h.command, ...(h.args ?? [])].join(' ')}`);
  if (m.daemon !== undefined)
    lines.push(
      `code (${m.daemon}): runs inside wandr, as you; it can add agents, slash commands, tools for agents, hooks and permission rules`,
    );
  if (m.web !== undefined)
    lines.push(
      `web code (${m.web}): runs in the app on every device that opens it, your phone too; it can add buttons, panes and its own views of tool calls`,
    );
  if (m.theme !== undefined) lines.push(`theme (${m.theme}): restyles the app on every device`);
  return lines;
}

/** What a running mod adds, for `list`. */
function infoLines(m: ModInfo): string[] {
  const lines: string[] = [];
  const a = m.adds;
  if (a.harnesses.length > 0) lines.push(`agents: ${a.harnesses.map((h) => h.name).join(', ')}`);
  if (a.commands.length > 0) lines.push(`commands: ${a.commands.map((c) => `/${c}`).join(' ')}`);
  if (a.tools.length > 0) lines.push(`tools: ${a.tools.join(', ')}`);
  if (a.hooks.length > 0) lines.push(`hooks: ${a.hooks.join(', ')}`);
  if (a.web === true) lines.push('web code: drawn in the app');
  if ((a.rpc ?? []).length > 0) lines.push(`functions for its web code: ${(a.rpc ?? []).join(', ')}`);
  if (a.theme) lines.push('theme');
  return lines;
}

function stateOf(m: ModInfo, live: boolean): string {
  if (m.state === 'running') return green('on');
  if (m.state === 'failed') return red('failed');
  // wandr not running: on means it loads when wandr starts.
  return m.enabled && !live ? 'on' : dim('off');
}

/** Has a running wandr load the mods again; undefined when wandr is not running. */
async function reload(home: string, retry?: string): Promise<ModInfo[] | undefined> {
  const client = await ControlClient.connect(home);
  return client === undefined ? undefined : client.reloadMods(retry);
}

/** After a change: how the mod is now in the running wandr, or that it loads at the next start. */
function report(id: string, mods: ModInfo[] | undefined, verb: string): void {
  if (mods === undefined) {
    out(`${verb}. wandr is not running: it takes effect when wandr starts.\n`);
    return;
  }
  const m = mods.find((x) => x.id === id);
  if (m === undefined || m.state !== 'failed') {
    out(`${verb}.${m?.restart === true ? ' Its code changed: restart wandr to run the new code.' : ''}\n`);
    return;
  }
  out(`${verb}, but it could not be loaded: ${m.error ?? 'unknown error'}\n`);
}

async function list(home: string): Promise<number> {
  const client = await ControlClient.connect(home);
  let mods = client === undefined ? undefined : await client.mods().catch(() => undefined);
  if (mods === undefined) {
    // wandr is not running: what is on disk.
    const off = await disabledMods(home);
    mods = [];
    for (const id of await installedIds(home)) {
      // oxlint-disable-next-line no-await-in-loop -- a few small files, in order
      const m = await readManifest(modDir(home, id));
      const info: ModInfo = {
        id,
        name: m.name ?? id,
        version: m.version ?? '',
        enabled: !off.has(id),
        state: isManifest(m) ? 'off' : 'failed',
        adds: {
          harnesses: isManifest(m) ? m.harnesses.map((h) => ({ id: h.id, name: h.name })) : [],
          commands: [],
          tools: [],
          hooks: [],
          theme: isManifest(m) && m.theme !== undefined,
          code: isManifest(m) && m.daemon !== undefined,
          web: isManifest(m) && m.web !== undefined,
        },
      };
      if (!isManifest(m)) info.error = `mod.json: ${m.error}`;
      if (m.description !== undefined) info.description = m.description;
      mods.push(info);
    }
  }
  if (mods.length === 0) {
    out(`No mods installed. Add one with: wandr mod add <folder | git URL>\n`);
    return 0;
  }
  for (const m of mods) {
    out(
      `${bold(m.id)}  ${m.name}${m.version === '' ? '' : ` ${dim(m.version)}`}  ${stateOf(m, client !== undefined)}\n`,
    );
    if (m.description !== undefined) out(`  ${dim(m.description)}\n`);
    for (const line of infoLines(m)) out(`  ${line}\n`);
    if (m.error !== undefined) out(`  ${red(m.error)}\n`);
    if (m.errors !== undefined)
      out(`  ${yellow(`${m.errors} error${m.errors === 1 ? '' : 's'}`)}: ${m.lastError ?? ''}\n`);
    if (m.restart === true) out(`  ${yellow('its code changed: restart wandr to run the new code')}\n`);
  }
  if (client === undefined) out(dim('\nwandr is not running: mods load when it starts.\n'));
  return 0;
}

async function add(home: string, from: string | undefined, flags: ModFlags): Promise<number> {
  if (from === undefined || from === '') return fail('Usage: wandr mod add <folder | git URL>');
  const root = modsDir(home);
  await mkdir(root, { recursive: true, mode: 0o700 });
  // Fetched next to where it goes (a dot-folder: never taken for a mod), checked, then moved in.
  const incoming = join(root, `.incoming-${randomId(8)}`);
  const git = isGitUrl(from);
  try {
    if (git) {
      if (flags.link) return fail('--link takes a folder, not a git URL.');
      out(dim(`Cloning ${from}…\n`));
      const r = await run('git', ['clone', '--quiet', '--depth', '1', from, incoming]);
      if (r.code !== 0)
        return fail(`Could not clone ${from}: ${r.stderr.trim() || `git exited with ${r.code}`}`);
    } else {
      const dir = resolve(from);
      if (
        !(await stat(dir).then(
          (s) => s.isDirectory(),
          () => false,
        ))
      )
        return fail(`${from} is not a folder (or a git URL).`);
      if (flags.link) await symlink(dir, incoming, 'dir');
      else
        await cp(dir, incoming, {
          recursive: true,
          filter: (path) => basename(path) !== '.git' && basename(path) !== 'node_modules',
        });
    }
    const m = await readManifest(incoming);
    if (!isManifest(m)) return fail(`This is not a mod wandr can load: ${MANIFEST}: ${m.error}`);
    if (apiFor(m.api) === undefined)
      return fail(
        `${m.name} needs mod API ${m.api}, and this wandr has ${SUPPORTED_API}. Update wandr (wandr update), or use a version of the mod made for this one.`,
      );
    const target = modDir(home, m.id);
    const replacing = await readManifest(target).then((x) => (isManifest(x) ? x : undefined));
    const there = await exists(target);

    out(`\n${bold(m.name)} ${dim(m.version)} ${dim(`(${m.id})`)}\n`);
    if (m.description !== undefined) out(`${m.description}\n`);
    out('\nIt adds:\n');
    for (const line of manifestLines(m)) out(`  • ${line}\n`);
    if (there)
      out(
        `\nIt replaces the installed ${replacing === undefined ? m.id : `${replacing.name} ${replacing.version}`} (what it saved is kept).\n`,
      );
    if (m.daemon !== undefined || m.harnesses.length > 0 || m.web !== undefined)
      out(yellow('\nA mod runs as you, with your files and accounts: add only mods you trust.\n'));
    if (!flags.yes) {
      if (!process.stdin.isTTY) return fail('\nAdd --yes to add it without being asked.');
      if (!(await ask(`\nAdd ${m.name}? [y/N] `))) {
        out('Not added.\n');
        return 1;
      }
    }
    if (there) {
      const old = join(root, `.removed-${randomId(8)}`);
      await rename(target, old);
      await rm(old, { recursive: true, force: true });
    }
    await rename(incoming, target);
    await setModEnabled(home, m.id, true);
    report(m.id, await reload(home, m.id), `${there ? 'Updated' : 'Added'} ${m.name}`);
    return 0;
  } finally {
    await rm(incoming, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function installed(home: string, id: string | undefined, usage: string): Promise<string | undefined> {
  if (id === undefined || id === '') {
    fail(usage);
    return undefined;
  }
  if (!(await installedIds(home)).includes(id)) {
    fail(`There is no mod "${id}". See: wandr mod list`);
    return undefined;
  }
  return id;
}

async function enable(home: string, arg: string | undefined, on: boolean): Promise<number> {
  const id = await installed(home, arg, `Usage: wandr mod ${on ? 'enable' : 'disable'} <id>`);
  if (id === undefined) return 1;
  await setModEnabled(home, id, on);
  report(id, await reload(home, on ? id : undefined), `${id} is ${on ? 'on' : 'off'}`);
  return 0;
}

async function remove(home: string, arg: string | undefined, flags: ModFlags): Promise<number> {
  const id = await installed(home, arg, 'Usage: wandr mod remove <id> [--purge]');
  if (id === undefined) return 1;
  const target = modDir(home, id);
  // Out of the way first (a dot-folder), so a reload no longer finds it.
  const old = join(modsDir(home), `.removed-${randomId(8)}`);
  await rename(target, old);
  await setModEnabled(home, id, true);
  const mods = await reload(home);
  await rm(old, { recursive: true, force: true });
  const data = modDataDir(home, id);
  if (flags.purge) await rm(data, { recursive: true, force: true });
  out(`Removed ${id}.`);
  if (!flags.purge && (await exists(data)) && (await readdir(data)).length > 0)
    out(` What it saved is kept in ${data} (remove it with --purge).`);
  out(mods === undefined ? '\n' : ' wandr has stopped it.\n');
  return 0;
}

/** The types of the mod API, from @wandr/mod-api: written next to a new mod's code. */
async function apiTypes(): Promise<string> {
  const text: unknown = await import('@wandr/mod-api', { with: { type: 'text' } });
  const source = typeof text === 'object' && text !== null && 'default' in text ? text.default : undefined;
  if (typeof source !== 'string') throw new Error('the mod API types are missing from this build');
  return `// The wandr mod API, version ${API_V1}: what \`activate\` gets.\n// Written by \`wandr mod new\`. Your code imports only its types, so it is not loaded.\n\n${source}`;
}

const titleOf = (id: string): string =>
  id
    .split(/[._-]+/)
    .filter((w) => w !== '')
    .map((w) => w[0]?.toUpperCase() + w.slice(1))
    .join(' ');

function scaffoldCode(command: string, id: string): string {
  return `import type { Wandr } from './wandr-mod-api.ts';

/**
 * wandr calls this when it loads the mod. Whatever it adds is taken away again
 * when the mod is switched off; the function it returns (if any) runs then too.
 */
export function activate(wandr: Wandr) {
  wandr.log.info(\`\${wandr.mod.id} is running in wandr \${wandr.version}\`);

  // A slash command for every agent: type /${command} in a chat.
  wandr.command({
    name: '${command}',
    description: 'Ask the agent to say hello',
    argumentHint: '[name]',
    run({ args }) {
      // { send: '…' } sends text to the agent; { note: '…' } only shows it in the chat.
      if (args === '') return { send: 'Say hello, in one short sentence.' };
      return { send: \`Say hello to \${args}, in one short sentence.\` };
    },
  });

  let turns = 0;
  wandr.on('turnEnd', (turn) => {
    turns += 1;
    wandr.log.info(\`turn \${turns} ended in \${turn.chatId}: \${turn.outcome}\`);
  });

  // A function for the web code (web.tsx): wandr.call('hello', …) there runs this here, on the computer.
  wandr.rpc('hello', (args: { title?: string }) => {
    const chat = args.title ?? 'a new chat';
    return \`Hello from ${id} on the computer, in “\${chat}”. It has seen \${turns} turn\${turns === 1 ? '' : 's'} end.\`;
  });

  return () => wandr.log.info('stopped');
}
`;
}

function scaffoldWeb(name: string): string {
  return `import type { WandrWeb } from './wandr-mod-api.ts';

/**
 * wandr calls this in the app, on every device that opens it: the Mac app, a
 * browser, your phone. What it adds goes away when the mod is switched off.
 */
export function activate(wandr: WandrWeb) {
  const { ui } = wandr;

  // A button in the header of every chat. It asks this mod's daemon code (daemon.ts).
  wandr.slot('chat.actions', ({ chat }) => (
    <ui.HeaderButton
      icon="bolt"
      label="${name}"
      onClick={() =>
        wandr.call<string>('hello', { title: chat.title }).then(
          (reply) => ui.toast(reply, 'check'),
          (err: unknown) => ui.toast(err instanceof Error ? err.message : String(err), 'warn'),
        )
      }
    />
  ));
}
`;
}

async function scaffold(home: string, arg: string | undefined): Promise<number> {
  if (arg === undefined || arg === '') return fail('Usage: wandr mod new <id>');
  if (!MOD_ID.test(arg))
    return fail('A mod id is lowercase letters, digits, ".", "_" or "-" (64 at most), e.g. my-mod.');
  const target = modDir(home, arg);
  if (await exists(target)) return fail(`There is a mod "${arg}" already: ${target}`);
  await mkdir(target, { recursive: true });
  const command = arg.replaceAll(/[^a-z0-9_-]/g, '-');
  const manifest = {
    id: arg,
    name: titleOf(arg) || arg,
    version: '0.1.0',
    description: 'A new wandr mod.',
    api: '^1.1',
    daemon: 'daemon.ts',
    web: 'web.tsx',
  };
  const tsconfig = {
    compilerOptions: {
      target: 'ESNext',
      module: 'ESNext',
      moduleResolution: 'bundler',
      lib: ['ESNext', 'DOM', 'DOM.Iterable'],
      // JSX in web.tsx makes the app's elements; its types are in wandr-mod-api.ts.
      jsx: 'react-jsx',
      jsxImportSource: '@wandr/mod-api',
      paths: { '@wandr/mod-api/jsx-runtime': ['./wandr-mod-api.ts'] },
      allowImportingTsExtensions: true,
      verbatimModuleSyntax: true,
      strict: true,
      noEmit: true,
      skipLibCheck: true,
    },
  };
  await Promise.all([
    writeFile(join(target, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`),
    writeFile(join(target, 'daemon.ts'), scaffoldCode(command, arg)),
    writeFile(join(target, 'web.tsx'), scaffoldWeb(manifest.name)),
    writeFile(join(target, 'wandr-mod-api.ts'), await apiTypes()),
    writeFile(join(target, 'tsconfig.json'), `${JSON.stringify(tsconfig, null, 2)}\n`),
  ]);
  out(`Made ${bold(manifest.name)} in ${target}\n`);
  out(`  ${MANIFEST}            what it is and what it adds\n`);
  out(`  daemon.ts           its code on the computer: adds /${command}\n`);
  out(`  web.tsx             its code in the app: a button in every chat's header\n`);
  out(`  wandr-mod-api.ts    the API's types, for your editor\n`);
  await setModEnabled(home, arg, true);
  report(arg, await reload(home, arg), '\nIt is installed and on');
  out(
    dim(
      `After changing its code, run \`wandr mod enable ${arg}\`: new web code runs at once, new daemon code once wandr restarts. Docs: ${MODS_DOCS}\n`,
    ),
  );
  return 0;
}

export async function modCommand(
  home: string,
  action: string | undefined,
  arg: string | undefined,
  flags: ModFlags,
): Promise<number> {
  switch (action) {
    case undefined:
    case 'list':
    case 'ls':
      return list(home);
    case 'add':
    case 'install':
      return add(home, arg, flags);
    case 'enable':
      return enable(home, arg, true);
    case 'disable':
      return enable(home, arg, false);
    case 'remove':
    case 'rm':
    case 'uninstall':
      return remove(home, arg, flags);
    case 'new':
      return scaffold(home, arg);
    case 'help':
      out(MOD_HELP);
      return 0;
    default:
      return fail(`Unknown: wandr mod ${action}\n\n${MOD_HELP}`);
  }
}
