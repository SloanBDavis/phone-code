/**
 * The wandr mod API, version 1.
 *
 * A mod's daemon code (the `daemon` file of its mod.json) exports a function
 * named `activate`. wandr calls it once when the mod starts, with a `Wandr`
 * object, the whole API:
 *
 *   import type { Wandr } from './wandr-mod-api.ts';
 *   export function activate(wandr: Wandr) {
 *     wandr.command({ name: 'hi', run: () => ({ note: 'Hello from my mod' }) });
 *   }
 *
 * Everything in this file is a promise: a later wandr keeps running a mod
 * written against it, for as long as it supports API 1 (a mod says which
 * versions it works with in mod.json's `api`, a semver range such as `^1`).
 * Anything not described here is not part of the API, however it can be
 * reached. See docs/mods.md.
 *
 * This file has types only, apart from MOD_API_VERSION: import it with
 * `import type`, and read the version from `wandr.api` at run time.
 */

/** The mod API version this wandr implements (semver). Mod authors: use `wandr.api`. */
export const MOD_API_VERSION = '1.0.0';

/** What `activate` gets. Everything it registers is removed when the mod stops. */
export interface Wandr {
  /** The mod API version given to the mod, e.g. "1.0.0". */
  readonly api: string;
  /** wandr's own version, e.g. "0.8.0". For messages: decide what to use by `api`. */
  readonly version: string;
  /** The mod itself: its id, and the folder it is installed in. */
  readonly mod: { readonly id: string; readonly dir: string };
  /**
   * A folder for the mod's own files (settings, caches, history). It is kept
   * when wandr or the mod is updated, and when the mod is removed (unless it
   * is removed with `--purge`). Created before `activate` is called.
   */
  readonly dataDir: string;
  /** Writes to wandr's log, each line marked with the mod's id. */
  readonly log: Logger;

  /** Adds an agent written in the mod's own code (see Harness). */
  harness(definition: Harness): void;
  /**
   * Adds a stdio MCP server to the chats of every agent that takes MCP servers
   * (Claude Code; and the mod's own harnesses, in `HarnessContext.tools`). It
   * reaches agents started after the call: a chat's agent that already runs
   * gets it when it starts again.
   */
  tools(server: McpServer): void;
  /** Called when a message goes to a chat's agent. Not awaited: it cannot hold the turn up. */
  on(event: 'turnStart', handler: (turn: TurnStart) => void | Promise<void>): void;
  /** Called when a chat's agent ends a turn. Not awaited. */
  on(event: 'turnEnd', handler: (turn: TurnEnd) => void | Promise<void>): void;
  /**
   * Asked before the user is asked to approve something an agent wants to do,
   * for every agent. Answer 'allow' or 'deny' to decide it (the chat shows the
   * mod decided it), or undefined to leave it to the user. A policy that throws
   * or takes longer than 5 seconds leaves it to the user. When several mods
   * have policies, the first answer wins, in the order of the mods' ids.
   */
  permissions(policy: PermissionPolicy): void;
  /** Adds a slash command to the message box of every chat. */
  command(command: Command): void;
}

/**
 * What the mod's daemon file exports as `activate`. It may be async; wandr
 * waits for it up to 10 seconds. It may return a function that undoes what it
 * started (timers, servers), called when the mod is switched off or wandr stops.
 */
export type Activate = (wandr: Wandr) => ActivateResult | Promise<ActivateResult>;
export type ActivateResult = void | (() => void | Promise<void>);

export interface Logger {
  info(...message: unknown[]): void;
  warn(...message: unknown[]): void;
  error(...message: unknown[]): void;
}

/** A stdio MCP server, started by the agent for each chat. */
export interface McpServer {
  /** Unique among the chat's servers: [a-zA-Z0-9_-], not "wandr". */
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

// ------------------------------------------------------------- harness kit

/**
 * An agent run in the daemon's process by the mod's code: for agents that do
 * not speak the Agent Client Protocol (those need no code: list them under
 * `harnesses` in mod.json). It shows in the agent picker like any other.
 */
export interface Harness {
  /** Lowercase [a-z0-9._-], at most 64; not the id of another agent on the computer. */
  id: string;
  /** Display name, e.g. "Acme Agent". */
  name: string;
  /** Name where space is short, e.g. "Acme". */
  shortName?: string;
  /** Two letters for its glyph, e.g. "Ac". */
  monogram?: string;
  /** Whether it can run now (installed, signed in). Absent: always. Must be quick. */
  detect?(): HarnessStatus | Promise<HarnessStatus>;
  /** Models to choose from. Absent: no model picker. */
  models?: HarnessModel[];
  /**
   * Starts (or, with `resumeId`, continues) one chat's conversation. wandr
   * keeps the transcript itself: a continued conversation need not be shown
   * again. A throw is shown in the chat.
   */
  start(context: HarnessContext): HarnessSession | Promise<HarnessSession>;
}

export interface HarnessStatus {
  available: boolean;
  version?: string;
  /** Why it cannot run and what to do, in one line ("Run: acme login"). */
  setupHint?: string;
}

export interface HarnessModel {
  id: string;
  name?: string;
  description?: string;
  /** Used when the user picks none. */
  default?: boolean;
}

export interface HarnessContext {
  /** The chat's folder. */
  readonly cwd: string;
  /** The model picked, if any. */
  readonly model?: string;
  /** The id this conversation reported with `emit.sessionId` before (after wandr restarted). */
  readonly resumeId?: string;
  /** MCP servers the chat's agent may use: wandr's own tools, and mods'. */
  readonly tools: readonly McpServer[];
  /** How the harness tells the chat what happens. */
  readonly emit: HarnessEmitter;
}

/** One chat's conversation with the agent. */
export interface HarnessSession {
  /**
   * The user's message: one turn. The turn ends when the returned promise
   * settles (it is a failed turn when it rejects), or earlier with `emit.done`.
   * The next message comes after the turn ends.
   */
  send(text: string, attachments?: readonly HarnessAttachment[]): void | Promise<void>;
  /** Stop the turn now. Questions and approvals still waiting are cancelled. */
  interrupt(): void | Promise<void>;
  /** The user picked another model. */
  setModel?(model: string): void | Promise<void>;
  /** The chat is closed, archived or deleted, or the mod stops: let go of everything. */
  dispose(): void | Promise<void>;
}

/** A file sent with a message. */
export interface HarnessAttachment {
  mediaType: string;
  name?: string;
  /** The bytes, base64. */
  data: string;
  /** Where it is stored on this computer. */
  path?: string;
}

/** What a harness reports while it works. Every method is safe to call at any time. */
export interface HarnessEmitter {
  /** Text of the agent's reply, as it streams. A tool call in between starts a new message. */
  text(chunk: string): void;
  /** The agent's reasoning, as it streams. */
  thinking(chunk: string): void;
  /** A tool call starts. Finish it with the handle. */
  tool(call: ToolCall): ToolHandle;
  /**
   * Asks the user to approve something (mods' permission policies are asked
   * first). Resolves with their answer; 'deny' when the turn is stopped first.
   */
  permission(request: PermissionAsk): Promise<'allow' | 'deny'>;
  /**
   * Asks the user one or more questions. Resolves with the answers, by
   * question text; undefined when the turn is stopped first.
   */
  question(questions: readonly Question[]): Promise<Record<string, string> | undefined>;
  /** The agent's own id for this conversation: `resumeId` when it starts again. */
  sessionId(id: string): void;
  /** An error to show in the chat (the turn goes on). */
  error(message: string): void;
  /** Ends the turn now, failed when `error` is given. */
  done(error?: string): void;
}

export interface ToolCall {
  /**
   * The tool's name. "Bash" (with `input.command`), "Read", "Write" and "Edit"
   * (with `input.path`) are shown as such; any other as it is.
   */
  name: string;
  /** One line about it, e.g. the command or the file. */
  title?: string;
  input?: unknown;
}

export interface ToolHandle {
  /** More of its output so far (replaces what was shown), or a better title. */
  update(progress: { output?: string; title?: string }): void;
  /** It ended: 'done' unless said otherwise. */
  finish(result?: { status?: 'done' | 'error' | 'denied'; output?: string }): void;
}

export interface PermissionAsk {
  /** The tool, e.g. "Bash". */
  tool: string;
  /** What exactly, e.g. the command. */
  title: string;
  input?: unknown;
}

export interface Question {
  question: string;
  /** A short label for it. */
  header?: string;
  options: Array<{ label: string; description?: string }>;
  /** More than one option may be picked. */
  multiSelect?: boolean;
}

// ------------------------------------------------------------------- hooks

/** Every hook's subject: one chat. */
export interface ChatRef {
  chatId: string;
  /** The chat's agent id, e.g. "claude", "gemini", or a mod's harness id. */
  agent: string;
  /** The chat's folder. */
  cwd: string;
}

export interface TurnStart extends ChatRef {
  /** The message, as the agent gets it. */
  text: string;
}

export interface TurnEnd extends ChatRef {
  outcome: 'completed' | 'interrupted' | 'error';
  error?: string;
  /** The agent's last message in the turn, if it wrote one. */
  reply?: string;
  durationMs?: number;
}

export interface PermissionRequest extends ChatRef {
  /** The tool, e.g. "Bash", "Edit". */
  tool: string;
  /** What exactly, as the user would be shown it. */
  title: string;
  /** For a shell command: the command. */
  command?: string;
  /** The tool's input, as the agent sent it. */
  input?: unknown;
}

export type PermissionVerdict = 'allow' | 'deny' | undefined;
export type PermissionPolicy = (request: PermissionRequest) => PermissionVerdict | Promise<PermissionVerdict>;

// ---------------------------------------------------------------- commands

export interface Command {
  /** Typed after the slash: [a-z0-9][a-z0-9:_-]*, at most 64. */
  name: string;
  description?: string;
  /** e.g. "<ticket>". */
  argumentHint?: string;
  /** Runs when a message starting with `/name` is sent, before the agent sees anything. */
  run(context: CommandContext): CommandResult | Promise<CommandResult>;
}

export interface CommandContext extends ChatRef {
  /** What follows the command's name, trimmed. */
  args: string;
}

/**
 * `{ send }`: this text goes to the agent as the message (the chat shows what
 * the user typed). `{ note }`: shown in the chat; the agent gets nothing.
 * Nothing: the agent gets nothing.
 */
export type CommandResult = { send: string } | { note: string } | undefined | void;
