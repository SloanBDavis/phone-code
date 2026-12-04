import { rememberedOptions } from './agents/acp/memory.ts';
import { cursorStatus } from './cursor/hooks.ts';
import { execFileSync } from 'node:child_process';
import { homedir, hostname, userInfo } from 'node:os';
import type {
  AgentId,
  AgentInfo,
  AgentKind,
  ConnectionInfo,
  HostInfo,
  ModInfo,
  PreviewInfo,
  SlashCommand,
} from '@wandr/protocol';
import { agentDisplayName, listAdapters, type AdapterRegistry, type AgentAdapter } from './agents/types.ts';
import { DAEMON_VERSION } from './config.ts';
import { log } from './log.ts';
import { withModCommands } from './mods/commands.ts';

export function userShell(): string {
  const shell = process.env['SHELL'];
  if (shell !== undefined && shell !== '') return shell;
  try {
    const fromPasswd = userInfo().shell;
    if (fromPasswd !== null && fromPasswd !== '') return fromPasswd;
  } catch {
    // no passwd entry
  }
  return '/bin/sh';
}

/**
 * The computer's name as people know it. On macOS that is the Computer Name
 * from System Settings ("Sloan's MacBook Pro"); `os.hostname()` there is
 * whatever the network handed out, often a router-made "Mac.lan".
 */
function computerName(): string {
  if (process.platform === 'darwin') {
    try {
      const name = execFileSync('/usr/sbin/scutil', ['--get', 'ComputerName'], {
        encoding: 'utf8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (name !== '') return name;
    } catch {
      // no Computer Name set: fall back to the hostname
    }
  }
  return hostname().replace(/\.(?:local|lan|home|localdomain)$/i, '');
}

function userName(): string {
  const fromEnv = process.env['USER'] ?? process.env['LOGNAME'];
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
  try {
    const info = userInfo();
    // Bun reports "unknown" when there is no passwd entry.
    if (info.username !== '' && info.username !== 'unknown') return info.username;
    return info.uid === 0 ? 'root' : `uid ${info.uid}`;
  } catch {
    return 'user';
  }
}

type AgentAvailability = HostInfo['agents'][number];

const DETECT_TIMEOUT_MS = 5000;
/** `host.info` looks for the agents again at most this often. */
const REDETECT_EVERY_MS = 10_000;

type Detected = Awaited<ReturnType<AgentAdapter['detect']>>;

async function detectAdapter(adapter: AgentAdapter): Promise<Detected> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<Detected>((resolve) => {
    timer = setTimeout(() => resolve({ available: false }), DETECT_TIMEOUT_MS);
  });
  try {
    return await Promise.race([adapter.detect(), timeout]);
  } catch (err) {
    log.warn(`detecting ${adapter.kind} failed`, err);
    return { available: false };
  } finally {
    clearTimeout(timer);
  }
}

/** Every adapter, detected: native first, then ACP agents (all listed, available or not). */
async function detectAll(adapters: AdapterRegistry): Promise<AgentInfo[]> {
  // Agents whose chats start elsewhere (Cursor's app) are not offered for new chats.
  const list = listAdapters(adapters).filter((a) => a.external !== true);
  const found = await Promise.all(list.map((a) => detectAdapter(a)));
  return list.map((a, i) => {
    const d = found[i] ?? { available: false };
    const impl = a.impl ?? 'native';
    const info: AgentInfo = {
      id: a.kind,
      name: agentDisplayName(adapters, a.kind),
      impl,
      available: d.available,
    };
    if (a.shortName !== undefined) info.shortName = a.shortName;
    if (a.monogram !== undefined) info.monogram = a.monogram;
    if (d.version !== undefined) info.version = d.version;
    if (d.models !== undefined) info.models = d.models;
    if (d.modelOptions !== undefined) info.modelOptions = d.modelOptions;
    if (d.permissionModes !== undefined) info.permissionModes = d.permissionModes;
    if (d.commands !== undefined) info.commands = d.commands;
    if (d.setupHint !== undefined) info.setupHint = d.setupHint;
    if (impl === 'acp' || a.source === 'mod') info.source = a.source ?? 'builtin';
    if (a.stopsBackground === true) info.stopsBackground = true;
    if (a.stepMessages === true) info.stepMessages = true;
    return info;
  });
}

/** Ids older clients know in `HostInfo.agents` (see AgentKind). */
function isLegacyKind(id: string): id is AgentKind {
  return id === 'claude' || id === 'codex';
}

/**
 * Host description for `ready`. Agent detection runs in the background when the
 * daemon starts, and again when a client asks (`host.info`).
 */
export class HostInfoProvider {
  private readonly base: Omit<HostInfo, 'agents'>;
  /** The latest finished detection (the first one while it still runs). */
  private catalog: Promise<AgentInfo[]>;
  private detectedAt = Date.now();
  private redetecting: Promise<void> | undefined;
  private connection: ConnectionInfo | undefined;
  private preview: PreviewInfo | undefined;
  /** The mods, and the slash commands they add to every agent (set by the daemon). */
  mods: { list(): ModInfo[]; commands(): SlashCommand[] } | undefined;

  constructor(private readonly adapters: AdapterRegistry) {
    this.base = {
      name: computerName(),
      platform: process.platform,
      user: userName(),
      home: homedir(),
      daemonVersion: DAEMON_VERSION,
      shell: userShell(),
    };
    this.catalog = detectAll(adapters);
  }

  get short(): Pick<HostInfo, 'name' | 'platform' | 'user'> {
    return { name: this.base.name, platform: this.base.platform, user: this.base.user };
  }

  /** How phones reach this daemon (set when the public URL is known, and when it changes). */
  setConnection(c: ConnectionInfo): void {
    this.connection = c;
  }

  /** Where previews are served, or why they cannot be (preview/origin.ts). */
  setPreview(p: PreviewInfo): void {
    this.preview = p;
  }

  /** Slash commands an agent offers before a session exists (an ACP agent's: from its last session). */
  async commandsFor(agent: AgentId): Promise<SlashCommand[] | undefined> {
    const a = (await this.catalog).find((x) => x.id === agent);
    return a?.commands ?? (a?.impl === 'acp' ? rememberedOptions(a.id)?.commands : undefined);
  }

  /** Looks for the agents again now: a mod added or took away a harness. */
  async redetect(): Promise<void> {
    this.detectedAt = Date.now();
    const next = detectAll(this.adapters);
    const done = next.then(() => {
      this.catalog = next;
      return undefined;
    });
    this.redetecting = done;
    await done;
  }

  /**
   * `full()`, after looking for the agents again: one installed or signed in to since
   * the last look shows up without a restart. Callers within REDETECT_EVERY_MS share a look.
   */
  async refreshed(): Promise<HostInfo> {
    if (Date.now() - this.detectedAt >= REDETECT_EVERY_MS) {
      this.detectedAt = Date.now();
      const next = detectAll(this.adapters);
      this.redetecting = next.then(() => {
        this.catalog = next;
        return undefined;
      });
    }
    await this.redetecting;
    return this.full();
  }

  async full(): Promise<HostInfo> {
    // An ACP agent names its models, modes and commands only inside a session: until
    // it does again, a new chat offers what its last session said.
    const catalog = (await this.catalog).map((a) => {
      const kept = a.impl === 'acp' ? rememberedOptions(a.id) : undefined;
      if (kept === undefined) return a;
      const info: AgentInfo = Object.assign({}, a);
      if (info.modelOptions === undefined && kept.modelOptions !== undefined) {
        info.modelOptions = kept.modelOptions;
        info.models = kept.modelOptions.map((m) => m.id);
      }
      if (info.permissionModes === undefined && kept.permissionModes !== undefined)
        info.permissionModes = kept.permissionModes;
      if (info.commands === undefined && kept.commands !== undefined) info.commands = kept.commands;
      return info;
    });
    // The mods' commands work with every agent, in a new chat too.
    const modCommands = this.mods?.commands() ?? [];
    if (modCommands.length > 0)
      for (const [i, a] of catalog.entries())
        catalog[i] = { ...a, commands: withModCommands(modCommands, a.commands ?? []) };
    // `agents` keeps its old shape (native kinds only) for older clients.
    const agents: AgentAvailability[] = catalog.flatMap((a) =>
      a.impl === 'native' && isLegacyKind(a.id)
        ? [
            {
              kind: a.id,
              available: a.available,
              ...(a.version === undefined ? {} : { version: a.version }),
              ...(a.models === undefined ? {} : { models: a.models }),
            },
          ]
        : [],
    );
    return {
      ...this.base,
      agents,
      agentCatalog: catalog,
      cursor: await cursorStatus(),
      ...(this.connection === undefined ? {} : { connection: this.connection }),
      ...(this.preview === undefined ? {} : { preview: this.preview }),
      ...(this.mods === undefined ? {} : { mods: this.mods.list() }),
    };
  }
}
