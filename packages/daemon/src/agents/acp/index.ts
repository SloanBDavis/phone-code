/**
 * Generic Agent Client Protocol (ACP) adapter: the fallback for every harness
 * without a native adapter (Gemini CLI, OpenCode, Qwen Code, goose, … and any
 * agent listed in agents.json, see acp/config.ts).
 *
 * Protocol: ACP v1 (`protocolVersion: 1`), JSON-RPC 2.0 over the agent's
 * stdio, one JSON object per line. Shapes follow the stable schema shipped in
 * @agentclientprotocol/sdk 2.8.0 (schema/v1/schema.json) and the spec repo at
 * v1.20.0; the message flow was checked against Gemini CLI 0.70.0, OpenCode
 * 1.19.6 and Qwen Code 0.28.0 (initialize, auth errors, session/new, modes,
 * models, config options, session/list). The JSON-RPC layer is hand-rolled
 * like the Codex adapter's, so the daemon has no new runtime dependency.
 *
 * Flow: initialize -> session/new | session/load (replays history as
 * session/update) | session/resume -> session/prompt per message (the response
 * ends the turn), session/cancel to stop. The agent asks for approval with
 * session/request_permission and may call back into fs/* and terminal/*
 * (acp/client.ts).
 *
 * Choices:
 * - Permission options: allow -> first allow_once (else allow_always),
 *   allowAlways -> allow_always (offered only when the agent offers one),
 *   deny -> reject_once (else reject_always, else the `cancelled` outcome).
 * - Modes: an agent's own modes (legacy `modes`/session/set_mode, or a config
 *   option with category "mode") are mapped onto PermissionMode only where the
 *   meaning is clear (acp/map.ts mapModes); only the mapped ones are offered on
 *   the phone (SessionInfo.permissionModes).
 * - Models: config option with category "model" (session/set_config_option),
 *   or the never-stabilized `models` field + session/set_model that Gemini CLI
 *   still sends. A model's thinking levels and context window sizes come from its
 *   `_meta` there where the agent gives them (Grok Build, acp/models.ts); a size is
 *   chosen with session/set_model and `_meta.contextWindow`. So is whether a model has a
 *   fast mode, turned on with session/set_model and the model id `<model>[fast=true]`.
 * - Thinking level: the config option with category "thought_level". A full option list
 *   without one (after a switch to a model that has none) takes the level away.
 * - Auth: an `auth_required` (-32000) error becomes a notice telling the user
 *   to log in on the computer. wandr does not call `authenticate` for
 *   browser logins (that would open a browser on an unattended computer); it
 *   does try once an API-key method when an *_API_KEY variable is set.
 * - Reopening a chat's conversation: it is replaced by a new one only when the
 *   agent says it is gone (-32002, resource not found). Any other failure is a
 *   failed start that leaves the chat on its conversation: a new one in its place
 *   would orphan the old one, and the next message tries to reopen it.
 * - A message sent while a turn runs waits in the core's queue until the turn ends,
 *   or until the agent can take a prompt in the middle of it (acceptsMessage): that
 *   prompt goes out at once and ends the turn that runs.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { join as joinPath, resolve as resolvePath } from 'node:path';
import type {
  Attachment,
  ChatItem,
  NoticeItem,
  PermissionDecision,
  PermissionItem,
  ModelOption,
  PermissionMode,
  QuestionItem,
  ImageRef,
  ResumableSession,
  SlashCommand,
  TextItem,
  ThinkingItem,
  ToolItem,
  TurnItem,
  UserItem,
} from '@wandr/protocol';
import { DAEMON_VERSION } from '../../config.ts';
import { log } from '../../log.ts';
import type { AgentAdapter, AgentEvents, AgentSession, AgentStartOptions, ProcessRoot } from '../types.ts';
import { AcpClientSide, RpcError, isClientSideMethod } from './client.ts';
import type { AcpAgentConfig } from './config.ts';
import { rememberOptions, rememberedOptions } from './memory.ts';
import { baseModelId, modelExtras, withFast, type ModelExtras } from './models.ts';
import { elicitContent, elicitFields, elicitQuestions, type ElicitField } from './elicitation.ts';
import {
  PERMISSION_MODE_ORDER,
  DOCUMENT_LIMIT,
  blockText,
  documentTitle,
  manageSubagents,
  mapModes,
  mergeToolCall,
  planTodos,
  rpcErrorText,
  selectValues,
  toolItem,
  toolView,
  type AcpChoice,
  type AcpToolState,
} from './map.ts';
import {
  StatusTracker,
  arr,
  effortOptions,
  errorMessage,
  isRec,
  num,
  oneLine,
  rec,
  safeEvents,
  str,
  type Rec,
  attachmentText,
  truncateOutput,
} from '../shared/common.ts';
import { tailFile } from '../shared/tail.ts';
import { childEnv, pidsOf, runQuick, spawnAgent, type SpawnedAgent } from '../shared/proc.ts';

export const ACP_PROTOCOL_VERSION = 1;
const AUTH_REQUIRED = -32000;
/** ACP's "resource not found": what `session/load` answers for a session the agent no longer has. */
const SESSION_NOT_FOUND = -32002;

/**
 * The agent says it no longer has the conversation: with ACP's code (Antigravity), or in
 * words under a generic one (OpenCode answers -32603 "Session not found"). Anything else
 * (a load that timed out, an error reading it) may work next time.
 */
function conversationGone(e: unknown): boolean {
  return e instanceof AcpRpcError && (e.code === SESSION_NOT_FOUND || /\bnot found\b/i.test(e.message));
}
const REQUEST_CANCELLED = -32800;

/** "500K", "1M": a context size the way people say it. */
function contextLabel(tokens: number): string {
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(1))}M`;
  return `${Math.round(tokens / 1000)}K`;
}
const MAX_MODELS = 100;
const CANCEL_GRACE_MS = 15_000;

type Waiter = { resolve: (v: unknown) => void; reject: (e: Error) => void };

class AcpRpcError extends Error {
  constructor(
    readonly code: number | undefined,
    readonly data: unknown,
    message: string,
  ) {
    super(message);
  }
}

interface Pending {
  rpcId: string | number;
  toolCallId: string;
  options: Rec[];
  item: PermissionItem;
}

/** A session/prompt that is out: its answer ends its turn. */
interface Prompt {
  res: Promise<unknown>;
  rpcId: number;
}

/** One selector (modes or models) and how to change it. */
interface Selector {
  via: 'config' | 'legacy';
  configId?: string;
  choices: AcpChoice[];
  current: string | undefined;
}

/** An object's `_meta` extension field (ACP's reserved key). */
function metaOf(v: unknown): Rec {
  return rec(rec(v)['_meta']);
}

function hasCap(v: unknown): boolean {
  return v !== undefined && v !== null && v !== false;
}

function clientCapabilities(): Rec {
  return {
    fs: { readTextFile: true, writeTextFile: true },
    terminal: true,
    session: { notices: {}, configOptions: {} },
    // Unstable ACP form elicitation (acp/elicitation.ts); Antigravity asks its questions this way.
    elicitation: { form: {} },
    // Cursor's CLI (`cursor-agent acp`, the Grok Build preset's fallback) offers a model's
    // effort and context as options of their own only to a client that says it shows them;
    // otherwise each combination is a model id (zed-industries/zed#57571). Others ignore it.
    _meta: { parameterizedModelPicker: true },
  };
}

function initializeParams(): Rec {
  return {
    protocolVersion: ACP_PROTOCOL_VERSION,
    clientCapabilities: clientCapabilities(),
    clientInfo: { name: 'wandr', title: 'wandr', version: DAEMON_VERSION },
  };
}

function agentEnv(cfg: AcpAgentConfig, extra: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  const drop = Object.keys(process.env).filter((k) => k.startsWith('WANDR_'));
  return childEnv({ ...cfg.env, ...extra }, drop);
}

class AcpSession implements AgentSession {
  private proc: SpawnedAgent | undefined;
  private readonly events: AgentEvents;
  private readonly status: StatusTracker;
  private readonly waiters = new Map<number, Waiter>();
  private nextId = 1;
  private ready: Promise<void> | undefined;
  private disposed = false;
  private noticeSeq = 0;

  private sessionId: string | undefined;
  private agentCaps: Rec = {};
  private authMethods: Rec[] = [];
  private needsAuth = false;
  private client: AcpClientSide | undefined;

  private readonly items = new Map<string, ChatItem>();
  private readonly tools = new Map<string, AcpToolState>();
  private readonly toolImageRefs = new Map<string, { count: number; refs: ImageRef[] }>();
  private readonly toolTs = new Map<string, number>();
  /**
   * Sub-agents started this session, by the toolCallId that started them. Antigravity runs
   * them in the background: the call that starts one completes at once, and the
   * sub-agent's own calls come later with ids `<its conversation id>:<call id>`. The first
   * such prefix that shows up goes to the earliest sub-agent that has none yet. One is at
   * work until the agent speaks again with none of its calls running, or the turn ends.
   */
  private readonly subagents = new Map<string, { prefix?: string; calls: Set<string>; done: boolean }>();
  /**
   * Commands left running in the background, by toolCallId: still open when the agent
   * spoke again (agy's run_command goes on alone after `WaitMsBeforeAsync`). The call stays
   * open until the command ends and carries no output on the way; agy writes it to a log
   * of its own (`<artifact root>/<session>/.system_generated/tasks/task-<n>.log`), which is
   * shown as it grows.
   */
  private readonly backgroundCommands = new Map<string, BackgroundCommand>();
  /** A document's text read from disk (the call that changed it did not carry it), by toolCallId. */
  private readonly docText = new Map<string, string | null>();
  private readonly denied = new Set<string>();
  private readonly terminalTool = new Map<string, string>();
  private readonly pending = new Map<string, Pending>();
  private readonly questions = new Map<
    string,
    { rpcId: string | number; fields: ElicitField[]; item: QuestionItem }
  >();
  private text: { id: string; kind: 'text' | 'thinking'; messageId: string | undefined } | undefined;
  /** The start of an agent message, held back while it may still be the preset's error marker. */
  private held: { text: string; messageId: string | undefined } | undefined;
  /** This turn's error reply (see AcpAgentConfig.errorReplyPrefix); `last` while nothing followed it. */
  private errorReply: { id: string; text: string; messageId: string | undefined; last: boolean } | undefined;
  /** toolCallId -> id of the question card that stands for it (elicitation/create carries the toolCallId). */
  private readonly askTools = new Map<string, string>();
  private itemSeq = 0;
  /** Per-instance prefix: item ids must not collide with a transcript the core restored from disk. */
  private readonly inst = randomUUID().slice(0, 8);

  /** 'history': session/load replays into the transcript; 'drop': replay after a crash restart is ignored. */
  private replay: 'none' | 'history' | 'drop' = 'none';
  private replayUser: { item: UserItem; messageId: string | undefined } | undefined;
  private replayAgentSinceUser = false;

  /** A turn runs, or is about to (see run). */
  private prompting = false;
  /** The prompt sent while a turn was open (see send): its turn begins when that one ends. */
  private next: Prompt | undefined;
  /** The main agent spoke last, with no call of its own open: the turn is waiting on sub-agents. */
  private mainIdle = false;
  private turnSeq = 0;
  private turnStartedAt = 0;
  private cancelRequested = false;
  private cancelTimer: ReturnType<typeof setTimeout> | undefined;
  private promptRpcId: number | undefined;
  private costAtTurnStart: number | undefined;
  private costNow: number | undefined;
  /** Tokens in the context and the model's window, as the agent last reported them. */
  private context: { tokens?: number; window?: number } = {};

  private modes: Selector | undefined;
  private modeMap = new Map<PermissionMode, string>();
  private models: Selector | undefined;
  /** The `thought_level` config option, when the agent has one. */
  private thought: Selector | undefined;
  private wantMode: PermissionMode;
  private wantModel: string | undefined;
  private wantEffort: string | undefined;
  /** Each model's thinking levels and context sizes, from `models.availableModels[]._meta`. */
  private extras = new Map<string, ModelExtras>();
  /** The context size the user wants; it applies to each model that offers it. */
  private wantContext: number | undefined;
  /** The size the agent was last told to keep (it keeps it across model switches). */
  private contextSet: number | undefined;
  /** Fast mode as the user wants it; undefined leaves it to the agent. */
  private wantFast: boolean | undefined;
  /** Fast mode as the agent was last told (it keeps it across model switches). */
  private fastSet: boolean | undefined;
  /**
   * "Bypass permissions" for an agent with no such mode of its own: wandr
   * allows what the agent asks permission for, without showing the question.
   */
  private autoAllow = false;

  constructor(
    private readonly cfg: AcpAgentConfig,
    private readonly opts: AgentStartOptions,
    events: AgentEvents,
    /**
     * Only to learn what the agent offers (see learnOptions): the session is reopened with
     * session/resume, which replays nothing, and wandr's mode and model are not applied,
     * so the agent's conversation is left as it was.
     */
    private readonly learnOnly = false,
  ) {
    this.events = safeEvents(events);
    this.status = new StatusTracker(this.events);
    this.wantMode = opts.permissionMode ?? 'default';
    this.wantModel = opts.model;
    this.wantEffort = opts.effort;
    this.wantContext = opts.contextSize;
    this.wantFast = opts.fast;
  }

  // ------------------------------------------------------------ lifecycle

  async init(): Promise<void> {
    this.ready = this.boot(this.opts.resumeId, 'history');
    try {
      await this.ready;
    } catch {
      // reported through notice + status already
    }
    this.status.emit();
  }

  private async boot(resumeId: string | undefined, replay: 'history' | 'drop'): Promise<void> {
    const env = agentEnv(this.cfg, this.opts.env);
    const proc = spawnAgent(this.cfg.command, this.cfg.args, {
      cwd: this.opts.cwd,
      env,
      onLine: (v) => this.onLine(proc, v),
      onInputLost: () => this.onInputLost(proc),
    });
    this.proc = proc;
    this.status.crashed = false;
    void this.client?.dispose();
    this.client = new AcpClientSide(this.opts.cwd, env, (id, output, exitCode) =>
      this.onTerminal(id, output, exitCode),
    );
    void proc.exited.then((info) => this.onExit(proc, info));
    try {
      const init = rec(await this.call('initialize', initializeParams(), 30_000));
      const version = num(init.protocolVersion);
      if (version !== ACP_PROTOCOL_VERSION) {
        throw new Error(
          `${this.cfg.name} speaks ACP version ${version ?? '?'}; wandr speaks version ${ACP_PROTOCOL_VERSION}`,
        );
      }
      this.agentCaps = rec(init.agentCapabilities);
      this.authMethods = arr(init.authMethods).filter(isRec);
      await this.openSession(resumeId, replay);
    } catch (e) {
      if (this.proc === proc && !this.disposed) {
        this.notice('error', `Could not start ${this.cfg.name}: ${rpcErrorText(e)}`);
        this.status.crashed = true;
        this.status.emit();
        // Nothing to talk to: the next message starts it afresh.
        this.proc = undefined;
        void proc.kill();
      }
      throw e;
    }
  }

  /** session/load | session/resume | session/new, with the auth_required handling. */
  private async openSession(resumeId: string | undefined, replay: 'history' | 'drop'): Promise<void> {
    const base = { cwd: this.opts.cwd, mcpServers: [] };
    const sessionCaps = rec(this.agentCaps.sessionCapabilities);
    const reopen = async (id: string): Promise<Rec | undefined> => {
      if (this.learnOnly) {
        if (!hasCap(sessionCaps.resume)) throw new Error('cannot reopen a session without replaying it');
        return {
          ...rec(await this.call('session/resume', { ...base, sessionId: id }, 30_000)),
          sessionId: id,
        };
      }
      if (this.agentCaps.loadSession === true) {
        this.replay = replay;
        this.replayUser = undefined;
        this.replayAgentSinceUser = false;
        try {
          const res = rec(await this.call('session/load', { ...base, sessionId: id }, 120_000));
          return { ...res, sessionId: id };
        } finally {
          if (this.replay === 'history') this.finishReplay();
          this.replay = 'none';
        }
      }
      if (hasCap(sessionCaps.resume)) {
        const res = rec(await this.call('session/resume', { ...base, sessionId: id }, 60_000));
        return { ...res, sessionId: id };
      }
      return undefined;
    };
    const attempt = async (): Promise<Rec> => {
      if (this.learnOnly) return (await reopen(resumeId ?? '')) ?? {};
      if (resumeId !== undefined) {
        try {
          const res = await reopen(resumeId);
          if (res) return res;
        } catch (e) {
          // A new conversation only when the agent says the earlier one is gone. Any other
          // failure is a failed start: the chat keeps its conversation, and the next message
          // tries to reopen it (a new one would leave the agent with two).
          if (!conversationGone(e)) throw e;
          this.notice(
            'warn',
            `${this.cfg.name} no longer has the earlier conversation, so this is a new one: it does not remember earlier messages.`,
          );
          return rec(await this.call('session/new', base, 60_000));
        }
      }
      if (resumeId !== undefined) {
        this.notice(
          'warn',
          `${this.cfg.name} cannot resume a session, so this is a new conversation: it does not remember earlier messages.`,
        );
      }
      return rec(await this.call('session/new', base, 60_000));
    };
    let res: Rec;
    try {
      res = await attempt();
    } catch (e) {
      if (!(e instanceof AcpRpcError) || e.code !== AUTH_REQUIRED) throw e;
      if (!(await this.tryApiKeyAuth())) {
        this.reportAuth(e);
        return;
      }
      try {
        res = await attempt();
      } catch (e2) {
        if (e2 instanceof AcpRpcError && e2.code === AUTH_REQUIRED) {
          this.reportAuth(e2);
          return;
        }
        throw e2;
      }
    }
    this.needsAuth = false;
    const sid = str(res.sessionId);
    if (!sid) throw new Error('the agent returned no sessionId');
    this.sessionId = sid;
    this.events.nativeSessionId(sid);
    this.applySessionState(res);
    if (!this.learnOnly) await this.applyWanted();
    this.emitMeta();
  }

  /** One `authenticate` attempt with an API-key method, only when such a key is in the environment. */
  private async tryApiKeyAuth(): Promise<boolean> {
    const env = agentEnv(this.cfg, this.opts.env);
    const hasKey = Object.entries(env).some(([k, v]) => k.endsWith('API_KEY') && v !== undefined && v !== '');
    if (!hasKey) return false;
    const method = this.authMethods.find((m) => {
      const type = str(m.type) ?? str(metaOf(m).type);
      return (
        (type === undefined || type === 'agent') &&
        /api[-_ ]?key/i.test(`${str(m.id) ?? ''} ${str(m.name) ?? ''}`)
      );
    });
    const methodId = str(method?.id);
    if (!methodId) return false;
    try {
      await this.call('authenticate', { methodId }, 30_000);
      return true;
    } catch {
      return false;
    }
  }

  private reportAuth(e: AcpRpcError): void {
    this.needsAuth = true;
    const terminal = this.authMethods.find((m) => (str(m.type) ?? str(metaOf(m).type)) === 'terminal');
    const termArgs = arr(terminal?.args ?? metaOf(terminal).args).filter(
      (a): a is string => typeof a === 'string',
    );
    const loginArgs = terminal === undefined ? (this.cfg.loginArgs ?? []) : termArgs;
    const command = [this.cfg.command.split('/').pop() ?? this.cfg.command, ...loginArgs].join(' ');
    const hints = this.authMethods
      .map((m) => str(m.description) ?? str(m.name))
      .filter((s): s is string => !!s)
      .slice(0, 4);
    const reason = rpcErrorText(e);
    this.notice(
      'error',
      `${this.cfg.name} needs you to log in first${reason ? ` (${oneLine(reason, 160)})` : ''}. ` +
        `On your computer, run \`${command}\` in a terminal and sign in, then send your message again.` +
        (hints.length > 0 ? `\nOptions: ${hints.join('; ')}` : ''),
      'auth',
    );
    this.status.crashed = true;
    this.status.emit();
  }

  private onExit(
    proc: SpawnedAgent,
    info: { code: number | null; signal: NodeJS.Signals | null; error?: Error },
  ): void {
    let text: string;
    if (info.error && /ENOENT/.test(info.error.message)) {
      text = `${this.cfg.name} is not installed here (\`${this.cfg.command}\` was not found). Install it, or fix its command in agents.json.`;
    } else {
      const tail = oneLine(proc.stderrTail().trim().split('\n').slice(-3).join(' '), 300);
      text = `${this.cfg.name} exited unexpectedly (${info.signal ?? `code ${info.code ?? '?'}`})${tail ? `: ${tail}` : ''}`;
    }
    this.lost(proc, text);
  }

  /** The agent runs but takes no more input: drop it like a crash, so the next message starts a new one. */
  private onInputLost(proc: SpawnedAgent): void {
    if (this.proc !== proc || this.disposed) return;
    this.lost(
      proc,
      `${this.cfg.name} stopped reading its input, so wandr stopped it. Send your message again to restart it.`,
    );
    void proc.kill();
  }

  /** The process is gone (or unusable): end the turn as an error and wait for the next message. */
  private lost(proc: SpawnedAgent, text: string): void {
    if (this.proc !== proc) return;
    this.proc = undefined;
    for (const w of this.waiters.values()) w.reject(new Error(`${this.cfg.name} exited`));
    this.waiters.clear();
    this.cancelAllPending();
    void this.client?.dispose();
    if (this.disposed) return;
    const wasActive = this.status.turnActive;
    this.finishOpenItems('error');
    this.next = undefined;
    this.clearCancelTimer();
    this.notice('error', text);
    if (wasActive) this.emitTurn('error', text);
    this.status.turnActive = false;
    this.status.crashed = true;
    this.status.emit();
  }

  pids(): ProcessRoot[] {
    return [...pidsOf(this.proc), ...(this.client?.pids() ?? [])];
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.next = undefined;
    this.clearCancelTimer();
    if (this.prompting && this.sessionId) this.notify('session/cancel', { sessionId: this.sessionId });
    this.cancelAllPending();
    this.finishOpenItems('interrupted');
    const proc = this.proc;
    this.proc = undefined;
    const client = this.client;
    this.client = undefined;
    await Promise.all([proc?.kill(), client?.dispose()]);
    for (const w of this.waiters.values()) w.reject(new Error('Session is closed'));
    this.waiters.clear();
    this.status.turnActive = false;
    this.status.crashed = false;
    this.status.exited = true;
    this.status.emit();
  }

  // --------------------------------------------------------------- rpc

  /** `timeoutMs` 0 = no timeout (session/prompt lasts as long as the turn). */
  private call(
    method: string,
    params: unknown,
    timeoutMs = 60_000,
    onId?: (id: number) => void,
  ): Promise<unknown> {
    const id = this.nextId++;
    onId?.(id);
    return new Promise((resolve, reject) => {
      if (!this.proc) {
        reject(new Error(`${this.cfg.name} is not running`));
        return;
      }
      // A failed write is reported through onInputLost / onExit, which reject every waiter.
      this.proc.writeJson({ jsonrpc: '2.0', id, method, params });
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.waiters.delete(id);
              reject(new Error(`${method} timed out`));
            }, timeoutMs)
          : undefined;
      this.waiters.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
    });
  }

  private notify(method: string, params: unknown): void {
    this.proc?.writeJson({ jsonrpc: '2.0', method, params });
  }

  private reply(id: string | number, result: unknown): void {
    this.proc?.writeJson({ jsonrpc: '2.0', id, result });
  }

  private replyError(id: string | number, code: number, message: string): void {
    this.proc?.writeJson({ jsonrpc: '2.0', id, error: { code, message } });
  }

  private onLine(proc: SpawnedAgent, value: unknown): void {
    if (!isRec(value) || proc !== this.proc) return;
    try {
      const method = str(value.method);
      const id = value.id;
      const hasId = typeof id === 'string' || typeof id === 'number';
      if (method && hasId) this.onAgentRequest(id, method, rec(value.params));
      else if (method) this.onNotification(method, rec(value.params));
      else if (typeof id === 'number') {
        const w = this.waiters.get(id);
        if (!w) return;
        this.waiters.delete(id);
        if (isRec(value.error)) {
          const err = value.error;
          w.reject(new AcpRpcError(num(err.code), err.data, rpcErrorText(err) || 'request failed'));
        } else w.resolve(value.result);
      }
    } catch (e) {
      console.error(`[acp:${this.cfg.id}] failed to handle message:`, e);
    }
  }

  // ------------------------------------------------------- notifications

  private onNotification(method: string, p: Rec): void {
    if (method !== 'session/update') return; // e.g. $/cancel_request for requests we answer at once
    if (this.replay === 'drop') return;
    const sid = str(p.sessionId);
    if (sid !== undefined && this.sessionId !== undefined && sid !== this.sessionId && this.replay === 'none')
      return;
    const u = rec(p.update);
    const kind = str(u.sessionUpdate) ?? '';
    if (this.replay === 'history' && kind !== 'user_message_chunk') this.flushReplayUser();
    switch (kind) {
      case 'user_message_chunk':
        if (this.replay === 'history') this.replayUserChunk(u);
        return; // live: the core already shows the user's message
      case 'agent_message_chunk':
      case 'agent_thought_chunk': {
        const img = rec(u.content);
        if (img.type === 'image') {
          if (this.replay === 'history') this.replayAgentSinceUser = true;
          this.agentImage(img);
          return;
        }
        const text = blockText(u.content);
        // Gemini CLI announces a mode switch as a message chunk "[MODE_UPDATE] <modeId>".
        const modeUpdate = /^\[MODE_UPDATE\] (\S+)\s*$/.exec(text);
        if (modeUpdate?.[1] !== undefined) {
          if (this.modes && this.replay === 'none') {
            this.modes.current = modeUpdate[1];
            this.emitMeta();
          }
          return;
        }
        if (this.replay === 'history') this.replayAgentSinceUser = true;
        if (kind === 'agent_message_chunk' && text.trim() !== '') {
          this.finishSubagents(true);
          if (this.replay === 'none') {
            this.mainIdle = true;
            this.markBackgroundCommands();
          }
        }
        this.appendText(kind === 'agent_message_chunk' ? 'text' : 'thinking', text, str(u.messageId));
        return;
      }
      case 'tool_call':
      case 'tool_call_update': {
        if (this.replay === 'history') this.replayAgentSinceUser = true;
        this.onToolUpdate(u);
        return;
      }
      case 'plan': {
        this.closeText();
        const todos = planTodos(u.entries);
        const active = todos.find((t) => t.status === 'in_progress');
        const done = todos.filter((t) => t.status === 'completed').length;
        const id = `plan:${this.inst}:${this.turnSeq}`;
        const prev = this.items.get(id);
        const item: ToolItem = {
          kind: 'tool',
          id,
          ts: prev?.ts ?? Date.now(),
          name: 'Todo',
          title: active ? oneLine(active.text, 60) : `${done}/${todos.length} done`,
          status: 'done',
          input: { entries: u.entries },
          detail: { type: 'todos', todos },
        };
        this.upsertItem(item);
        return;
      }
      case 'current_mode_update': {
        const id = str(u.currentModeId);
        if (id && this.modes) {
          this.modes.current = id;
          this.emitMeta();
        }
        return;
      }
      case 'config_option_update':
        this.applyConfigOptions(u.configOptions);
        this.emitMeta();
        return;
      case 'session_info_update': {
        const title = str(u.title);
        if (title && this.replay === 'none') this.events.meta({ title });
        return;
      }
      case 'usage_update': {
        const cost = rec(u.cost);
        const amount = num(cost.amount);
        if (amount !== undefined && str(cost.currency) === 'USD') this.costNow = amount;
        const used = num(u.used);
        const size = num(u.size);
        if (used !== undefined && used > 0) {
          this.context = { tokens: used, ...(size !== undefined && size > 0 ? { window: size } : {}) };
          // Shown as it changes: a turn can run for long (or, waking itself, for good).
          if (this.replay === 'none' && this.context.window !== undefined)
            this.events.meta({ context: { tokens: used, window: this.context.window } });
        }
        return;
      }
      case 'notice': {
        if (this.replay !== 'none') return;
        const sev = str(u.severity);
        const title = str(u.title) ?? '';
        const desc = str(u.description);
        if (title)
          this.notice(
            sev === 'error' ? 'error' : sev === 'warning' ? 'warn' : 'info',
            desc ? `${title}\n${desc}` : title,
          );
        return;
      }
      case 'available_commands_update': {
        const commands: SlashCommand[] = [];
        for (const c of arr(u.availableCommands).map(rec)) {
          const name = str(c.name)?.replace(/^\//, '');
          if (!name || commands.some((x) => x.name === name)) continue;
          const description = str(c.description);
          const hint = str(rec(c.input).hint);
          commands.push({
            name,
            ...(description ? { description } : {}),
            ...(hint ? { argumentHint: hint } : {}),
          });
        }
        this.events.meta({ commands });
        // Kept for the next new chat, which has no session to ask yet.
        rememberOptions(this.cfg.id, { commands });
        return;
      }
      default:
        return; // compaction, future variants: ignored on purpose
    }
  }

  /** An image the agent sent as message content: shown as its own message. */
  private agentImage(block: Rec): void {
    const data = str(block.data);
    const ref = data ? this.events.image(data) : undefined;
    if (!ref) return;
    this.closeText();
    this.upsertItem({
      kind: 'text',
      id: this.nextItemId('img'),
      ts: Date.now(),
      text: '',
      streaming: false,
      images: [ref],
    });
  }

  /** Images in a tool call's content blocks (stored once per tool call and block count). */
  private toolImages(toolCallId: string, content: Rec[]): ImageRef[] | undefined {
    const blocks = content
      .filter((c) => c.type === 'content' && rec(c.content).type === 'image')
      .map((c) => rec(c.content));
    if (blocks.length === 0) return undefined;
    const cached = this.toolImageRefs.get(toolCallId);
    if (cached?.count === blocks.length) return cached.refs;
    const refs: ImageRef[] = [];
    for (const b of blocks) {
      const data = str(b.data);
      const ref = data ? this.events.image(data) : undefined;
      if (ref && !refs.some((r) => r.id === ref.id)) refs.push(ref);
    }
    this.toolImageRefs.set(toolCallId, { count: blocks.length, refs });
    return refs.length ? refs : undefined;
  }

  private nextItemId(prefix: string): string {
    return `${prefix}:${this.inst}:${this.turnSeq}:${++this.itemSeq}`;
  }

  private upsertItem(item: ChatItem): void {
    this.items.set(item.id, item);
    this.events.upsert(item);
  }

  private appendText(kind: 'text' | 'thinking', delta: string, messageId: string | undefined): void {
    if (!delta) return;
    const same = (a: string | undefined): boolean =>
      a === undefined || messageId === undefined || a === messageId;
    if (this.held) {
      if (kind === 'text' && same(this.held.messageId)) {
        this.held.text += delta;
        this.settleHeld(false);
        return;
      }
      this.settleHeld(true);
    }
    const err = this.errorReply;
    if (err?.last && this.text === undefined) {
      if (kind === 'text' && same(err.messageId)) {
        err.text += delta;
        this.upsertItem({
          kind: 'notice',
          id: err.id,
          ts: Date.now(),
          level: 'error',
          text: err.text.trim(),
        });
        return;
      }
      err.last = false;
    }
    const marker = this.cfg.errorReplyPrefix;
    const continues = this.text !== undefined && this.text.kind === kind && same(this.text.messageId);
    if (kind === 'text' && marker !== undefined && this.replay === 'none' && !continues) {
      // A new agent message: it may be the agent's way of reporting a failure.
      this.closeText();
      this.held = { text: delta, messageId };
      this.settleHeld(false);
      return;
    }
    this.streamText(kind, delta, messageId);
  }

  /**
   * Decide about held-back text: an error notice once it starts with the
   * marker, ordinary text once it cannot (or when `flush`: something else came).
   */
  private settleHeld(flush: boolean): void {
    const held = this.held;
    const marker = this.cfg.errorReplyPrefix;
    if (!held || marker === undefined) return;
    const start = held.text.trimStart();
    if (start.startsWith(marker)) {
      this.held = undefined;
      const id = this.nextItemId('notice');
      this.errorReply = { id, text: held.text, messageId: held.messageId, last: true };
      this.upsertItem({ kind: 'notice', id, ts: Date.now(), level: 'error', text: held.text.trim() });
      return;
    }
    if (!flush && marker.startsWith(start)) return; // still undecided
    this.held = undefined;
    this.streamText('text', held.text, held.messageId);
  }

  private streamText(kind: 'text' | 'thinking', delta: string, messageId: string | undefined): void {
    const cur = this.text;
    if (
      cur &&
      cur.kind === kind &&
      (messageId === undefined || cur.messageId === undefined || cur.messageId === messageId)
    ) {
      const item = this.items.get(cur.id);
      if (item && (item.kind === 'text' || item.kind === 'thinking')) {
        item.text += delta;
        if (cur.messageId === undefined && messageId !== undefined) cur.messageId = messageId;
        this.events.delta(cur.id, delta);
        return;
      }
    }
    this.closeText();
    const id = this.nextItemId(kind);
    const item: TextItem | ThinkingItem = { kind, id, ts: Date.now(), text: delta, streaming: true };
    this.text = { id, kind, messageId };
    this.upsertItem(item);
  }

  private closeText(): void {
    this.settleHeld(true);
    if (this.errorReply) this.errorReply.last = false;
    const cur = this.text;
    this.text = undefined;
    if (!cur) return;
    const item = this.items.get(cur.id);
    if (item && (item.kind === 'text' || item.kind === 'thinking') && item.streaming)
      this.upsertItem({ ...item, streaming: false });
  }

  private onToolUpdate(u: Rec): void {
    const id = str(u.toolCallId);
    if (!id) return;
    this.closeText();
    const state = mergeToolCall(this.tools.get(id), u);
    for (const c of state.content) {
      const term = str(c.terminalId);
      if (c.type === 'terminal' && term) this.terminalTool.set(term, id);
    }
    this.tools.set(id, state);
    // Sub-agents stopped by the agent (manage_subagents kill, kill_all) are over.
    const stops =
      state.status === 'completed' && this.replay === 'none' ? manageSubagents(state)?.stops : undefined;
    if (stops !== undefined)
      for (const [subId, sub] of this.subagents)
        if (!sub.done && (stops === 'all' || (sub.prefix !== undefined && stops.includes(sub.prefix)))) {
          sub.done = true;
          this.renderTool(subId);
        }
    this.renderTool(id);
    if (this.subagentOf(id) === undefined && !this.backgroundCommands.has(id)) this.mainIdle = false;
  }

  /** The agent's own commands still running now that it speaks again went on in the background. */
  private markBackgroundCommands(): void {
    for (const [id, t] of this.tools) {
      if (t.kind !== 'execute' || t.status !== 'in_progress' || this.backgroundCommands.has(id)) continue;
      if (this.subagentOf(id) !== undefined) continue;
      const bg: BackgroundCommand = { size: -1 };
      this.backgroundCommands.set(id, bg);
      this.followCommandLog(id, bg);
      this.renderTool(id);
    }
  }

  private followCommandLog(toolCallId: string, bg: BackgroundCommand): void {
    const sessionId = this.sessionId;
    const roots = this.cfg.artifactRoots ?? [];
    if (sessionId === undefined || roots.length === 0) return;
    const dirs = roots.map((r) => joinPath(resolvePath(r), sessionId, '.system_generated', 'tasks'));
    // Its log was made when it started (a moment's slack for the clocks).
    const since = (this.toolTs.get(toolCallId) ?? Date.now()) - 2000;
    let busy = false;
    const read = async (): Promise<void> => {
      // Over, however it ended (done, stopped with its turn, the session closed): nothing to follow.
      if (this.disposed || !isOpen(this.tools.get(toolCallId))) {
        clearInterval(bg.timer);
        return;
      }
      if (busy) return;
      busy = true;
      try {
        bg.log ??= await this.findCommandLog(dirs, since);
        if (bg.log === undefined) return;
        const text = await tailFile(bg.log, bg.size);
        if (text === undefined || !isOpen(this.tools.get(toolCallId))) return;
        bg.size = text.size;
        const { output, truncated } = truncateOutput(text.tail);
        bg.output = output;
        bg.truncated = truncated || text.cut;
        this.renderTool(toolCallId);
      } catch {
        // Not there yet, or gone: the next read tries again.
      } finally {
        busy = false;
      }
    };
    bg.timer = setInterval(() => void read(), BACKGROUND_POLL_MS);
    void read();
  }

  /** The oldest task log made since `since` that no other background command has. */
  private async findCommandLog(dirs: string[], since: number): Promise<string | undefined> {
    const taken = new Set([...this.backgroundCommands.values()].map((b) => b.log));
    let best: { file: string; at: number } | undefined;
    for (const dir of dirs) {
      let names: string[];
      try {
        // oxlint-disable-next-line no-await-in-loop -- one folder per artifact root, usually one
        names = await readdir(dir);
      } catch {
        continue;
      }
      for (const name of names.filter((n) => /^task-\d+\.log$/.test(n))) {
        const file = joinPath(dir, name);
        if (taken.has(file)) continue;
        // oxlint-disable-next-line no-await-in-loop -- a handful of files
        const st = await stat(file).catch(() => undefined);
        const at = st?.birthtimeMs || st?.mtimeMs;
        if (at !== undefined && at >= since && (best === undefined || at < best.at)) best = { file, at };
      }
    }
    return best?.file;
  }

  private toolItemId(toolCallId: string): string {
    return `tool:${this.inst}:${toolCallId}`;
  }

  private renderTool(toolCallId: string): void {
    const state = this.tools.get(toolCallId);
    if (!state) return;
    let ts = this.toolTs.get(toolCallId);
    if (ts === undefined) {
      ts = Date.now();
      this.toolTs.set(toolCallId, ts);
    }
    const item = toolItem(state, this.toolItemId(toolCallId), this.opts.cwd, ts, {
      denied: this.denied.has(toolCallId),
    });
    const images = this.toolImages(toolCallId, state.content);
    if (images) item.images = images;
    if (item.name === 'Task') {
      let sub = this.subagents.get(toolCallId);
      if (sub === undefined) {
        sub = { calls: new Set(), done: false };
        this.subagents.set(toolCallId, sub);
      }
      // A replayed conversation's sub-agents are long over.
      if (!sub.done && item.status === 'done' && this.replay === 'none') item.status = 'running';
    }
    const parent = this.subagentOf(toolCallId);
    if (parent !== undefined) {
      item.parentId = this.toolItemId(parent);
      // A sub-agent that was over works again (agy's send_message wakes it): running again.
      const sub = this.subagents.get(parent);
      if (sub?.done === true && item.status === 'running' && this.replay === 'none') {
        sub.done = false;
        this.renderTool(parent);
      }
    }
    const bg = this.backgroundCommands.get(toolCallId);
    if (bg !== undefined && item.detail?.type === 'command') {
      item.detail = { ...item.detail, background: true };
      if (item.status === 'running' && item.output === undefined && bg.output) {
        item.output = bg.output;
        if (bg.truncated === true) item.outputTruncated = true;
      }
    }
    if (item.detail?.type === 'document' && item.detail.text === undefined) {
      const d = item.detail;
      const read = this.docText.get(toolCallId);
      if (typeof read === 'string') {
        const long = read.length > DOCUMENT_LIMIT;
        item.title = documentTitle(d.path, read);
        item.detail = {
          ...d,
          title: item.title,
          text: long ? read.slice(0, DOCUMENT_LIMIT) : read,
          ...(long ? { textTruncated: true } : {}),
        };
      } else if (read === undefined && item.status === 'done') this.readDocument(toolCallId, d.path);
    }
    // A process wandr runs for it (a client terminal) can be stopped alone: wandr owns it.
    if (item.status === 'running' && this.ownTerminals(state).length > 0) item.stoppable = true;
    // The question card is this tool call's UI: nest the generic row under it, where it is not shown.
    const ask = this.askTools.get(toolCallId);
    this.upsertItem(ask === undefined ? item : { ...item, parentId: ask });
  }

  /** The terminals wandr runs for a tool call whose process has not exited. */
  private ownTerminals(state: AcpToolState): string[] {
    const client = this.client;
    if (client === undefined) return [];
    return state.content.flatMap((c) => {
      const term = str(c.terminalId);
      return c.type === 'terminal' && term !== undefined && client.running(term) ? [term] : [];
    });
  }

  /** The sub-agent a call belongs to, by its `<conversation id>:` prefix (see `subagents`). */
  private subagentOf(toolCallId: string): string | undefined {
    const at = toolCallId.indexOf(':');
    if (at <= 0) return undefined;
    const prefix = toolCallId.slice(0, at);
    let found: string | undefined;
    for (const [id, sub] of this.subagents) {
      if (sub.prefix === prefix) {
        found = id;
        break;
      }
    }
    if (found === undefined) {
      for (const [id, sub] of this.subagents) {
        if (sub.prefix === undefined && !sub.done) {
          sub.prefix = prefix;
          found = id;
          break;
        }
      }
    }
    if (found !== undefined) this.subagents.get(found)?.calls.add(toolCallId);
    return found;
  }

  /**
   * Sub-agents whose work is over: every one at the end of a turn; when the agent speaks
   * again (`idleOnly`), the ones that did something and have nothing running.
   */
  private finishSubagents(idleOnly: boolean): void {
    for (const [id, sub] of this.subagents) {
      if (sub.done) continue;
      if (idleOnly) {
        if (sub.calls.size === 0) continue;
        const busy = [...sub.calls].some((c) => {
          const st = this.tools.get(c)?.status;
          return st !== 'completed' && st !== 'failed';
        });
        if (busy) continue;
      }
      sub.done = true;
      this.renderTool(id);
    }
  }

  /**
   * The text of a document the agent edited in place (the call carries only the change):
   * read once from its artifact folder, then shown with the tool item.
   */
  private readDocument(toolCallId: string, file: string): void {
    const roots = this.cfg.artifactRoots ?? [];
    const full = resolvePath(file);
    if (!roots.some((r) => full.startsWith(`${resolvePath(r)}/`))) {
      this.docText.set(toolCallId, null);
      return;
    }
    this.docText.set(toolCallId, null);
    void readFile(full, 'utf8').then(
      (text) => {
        if (this.disposed) return undefined;
        this.docText.set(toolCallId, text);
        this.renderTool(toolCallId);
        return undefined;
      },
      () => undefined,
    );
  }

  private onTerminal(terminalId: string, output: string, exitCode: number | null | undefined): void {
    const toolCallId = this.terminalTool.get(terminalId);
    const state = toolCallId ? this.tools.get(toolCallId) : undefined;
    if (!toolCallId || !state) return;
    state.terminalOutput ??= new Map();
    const prev = state.terminalOutput.get(terminalId);
    state.terminalOutput.set(terminalId, {
      output,
      ...(exitCode !== undefined
        ? { exitCode }
        : prev?.exitCode !== undefined
          ? { exitCode: prev.exitCode }
          : {}),
    });
    this.renderTool(toolCallId);
  }

  // -------------------------------------------------------------- replay

  /** Replayed user chunks are buffered until the message is complete, so context preambles can be dropped. */
  private replayUserChunk(u: Rec): void {
    this.closeText();
    const text = blockText(u.content);
    const messageId = str(u.messageId);
    const cur = this.replayUser;
    if (cur && (messageId === undefined || cur.messageId === undefined || cur.messageId === messageId)) {
      cur.item = { ...cur.item, text: cur.item.text + text };
      return;
    }
    this.flushReplayUser();
    if (this.replayAgentSinceUser) this.emitTurn('completed');
    this.replayAgentSinceUser = false;
    this.replayUser = { item: { kind: 'user', id: '', ts: Date.now(), text }, messageId };
  }

  private flushReplayUser(): void {
    const cur = this.replayUser;
    this.replayUser = undefined;
    if (!cur) return;
    // Context the agent injected itself (Gemini CLI: one message wrapped in <session_context>…</session_context>).
    if (/^\s*<([a-z_]+)>[\s\S]*<\/\1>\s*$/.test(cur.item.text)) return;
    if (this.replayAgentSinceUser) this.emitTurn('completed');
    this.replayAgentSinceUser = false;
    this.turnSeq += 1;
    this.upsertItem({ ...cur.item, id: this.nextItemId('user') });
  }

  private finishReplay(): void {
    this.closeText();
    for (const [id, t] of this.tools) {
      if (t.status === 'pending' || t.status === 'in_progress') {
        t.status = 'failed';
        this.renderTool(id);
      }
    }
    this.flushReplayUser();
    if (this.replayAgentSinceUser) this.emitTurn('completed');
    this.replayAgentSinceUser = false;
  }

  // ---------------------------------------------------- agent -> client

  private onAgentRequest(rpcId: string | number, method: string, p: Rec): void {
    if (method === 'session/request_permission') {
      this.onPermissionRequest(rpcId, p);
      return;
    }
    if (method === 'elicitation/create') {
      this.onElicitation(rpcId, p);
      return;
    }
    if (isClientSideMethod(method) && this.client) {
      const client = this.client;
      client.handle(method, p).then(
        (result) => this.reply(rpcId, result),
        (e: unknown) => {
          if (e instanceof RpcError) this.replyError(rpcId, e.code, e.message);
          else this.replyError(rpcId, -32603, errorMessage(e));
        },
      );
      return;
    }
    this.replyError(rpcId, -32601, `wandr does not implement ${method}`);
  }

  private onPermissionRequest(rpcId: string | number, p: Rec): void {
    const tc = rec(p.toolCall);
    const toolCallId = str(tc.toolCallId) ?? `perm-${String(rpcId)}`;
    this.closeText();
    const state = mergeToolCall(this.tools.get(toolCallId), { ...tc, toolCallId });
    const known = this.tools.has(toolCallId);
    this.tools.set(toolCallId, state);
    if (known || state.title) this.renderTool(toolCallId);
    const options = arr(p.options).filter(isRec);
    const view = toolView(state, this.opts.cwd);
    const item: PermissionItem = {
      kind: 'permission',
      id: `perm:${this.inst}:${toolCallId}:${String(rpcId)}`,
      ts: Date.now(),
      toolName: view.name,
      title: view.name === 'Bash' ? `Run ${view.title}` : state.title || view.title,
      ...(state.rawInput !== undefined ? { input: state.rawInput } : {}),
      ...(view.detail ? { detail: view.detail } : {}),
      status: 'pending',
      canAllowAlways: options.some((o) => o.kind === 'allow_always'),
      canDenyWithMessage: false,
    };
    this.pending.set(item.id, { rpcId, toolCallId, options, item });
    if (this.autoAllow) {
      // Bypass permissions: answered at once, and kept in the transcript as allowed.
      this.resolvePermission(item.id, 'allow');
      return;
    }
    this.status.pending.add(item.id);
    this.events.upsert(item);
    this.status.emit();
  }

  private settle(itemId: string, status: PermissionItem['status']): Pending | undefined {
    const p = this.pending.get(itemId);
    if (!p) return undefined;
    this.pending.delete(itemId);
    this.status.pending.delete(itemId);
    p.item = { ...p.item, status };
    this.events.upsert(p.item);
    this.status.emit();
    return p;
  }

  /** A `cancelled` answer to everything the agent still asks: the one answer it expects at any time. */
  private cancelAllPending(): void {
    for (const id of this.pending.keys()) {
      const p = this.settle(id, 'cancelled');
      if (p) this.reply(p.rpcId, { outcome: { outcome: 'cancelled' } });
    }
    for (const id of this.questions.keys()) {
      const q = this.settleQuestion(id, 'cancelled');
      if (q) this.reply(q.rpcId, { action: 'cancel' });
    }
  }

  /** A form elicitation becomes a QuestionItem; URL mode and empty forms are declined. */
  private onElicitation(rpcId: string | number, p: Rec): void {
    const fields = str(p.mode) === 'url' ? undefined : elicitFields(p.requestedSchema);
    if (!fields) {
      this.reply(rpcId, { action: 'decline' });
      return;
    }
    this.closeText();
    const item: QuestionItem = {
      kind: 'question',
      id: `question:${this.inst}:${String(rpcId)}`,
      ts: Date.now(),
      questions: elicitQuestions(fields, str(p.message)),
      status: 'pending',
    };
    this.questions.set(item.id, { rpcId, fields, item });
    this.status.pending.add(item.id);
    this.events.upsert(item);
    // Antigravity also shows the asking tool call ("Run ask_question"); the card replaces it.
    const toolCallId = str(p.toolCallId);
    if (toolCallId !== undefined) {
      this.askTools.set(toolCallId, item.id);
      this.renderTool(toolCallId);
    }
    this.status.emit();
  }

  private settleQuestion(itemId: string, status: QuestionItem['status'], answers?: Record<string, string>) {
    const q = this.questions.get(itemId);
    if (!q) return undefined;
    this.questions.delete(itemId);
    this.status.pending.delete(itemId);
    this.events.upsert({ ...q.item, status, ...(answers ? { answers } : {}) });
    this.status.emit();
    return q;
  }

  resolvePermission(itemId: string, decision: PermissionDecision, _message?: string): void {
    const p = this.pending.get(itemId);
    if (!p) return;
    const pick = (...kinds: string[]): string | undefined => {
      for (const k of kinds) {
        const o = p.options.find((x) => x.kind === k);
        const id = str(o?.optionId);
        if (id) return id;
      }
      return undefined;
    };
    const optionId =
      decision === 'deny'
        ? pick('reject_once', 'reject_always')
        : decision === 'allowAlways'
          ? pick('allow_always', 'allow_once')
          : pick('allow_once', 'allow_always');
    this.settle(itemId, decision === 'deny' ? 'denied' : 'allowed');
    this.reply(
      p.rpcId,
      optionId ? { outcome: { outcome: 'selected', optionId } } : { outcome: { outcome: 'cancelled' } },
    );
    if (decision === 'deny') {
      this.denied.add(p.toolCallId);
      if (this.items.has(this.toolItemId(p.toolCallId))) this.renderTool(p.toolCallId);
    }
  }

  answerQuestion(itemId: string, answers: Record<string, string>): void {
    const q = this.settleQuestion(itemId, 'answered', answers);
    if (q) this.reply(q.rpcId, { action: 'accept', content: elicitContent(q.fields, answers) });
  }

  // ------------------------------------------------------------- turns

  private beginTurn(): void {
    this.turnSeq += 1;
    this.mainIdle = false;
    this.held = undefined;
    this.errorReply = undefined;
    if (this.proc) this.status.crashed = false;
    this.turnStartedAt = Date.now();
    this.costAtTurnStart = this.costNow;
    this.cancelRequested = false;
    this.status.turnActive = true;
    this.status.emit();
  }

  private emitTurn(outcome: TurnItem['outcome'], error?: string, usage?: Rec): void {
    // Ended for the next prompt (see send), the sub-agents carry on into its turn.
    if (this.next === undefined) this.finishSubagents(false);
    const live = this.replay === 'none';
    const cost =
      live && this.costNow !== undefined && this.costAtTurnStart !== undefined
        ? this.costNow - this.costAtTurnStart
        : undefined;
    const input = num(usage?.inputTokens);
    const output = num(usage?.outputTokens);
    this.events.upsert({
      kind: 'turn',
      id: `turn:${this.turnSeq}:${randomUUID().slice(0, 8)}`,
      ts: Date.now(),
      outcome,
      ...(live ? { durationMs: Date.now() - this.turnStartedAt } : {}),
      ...(cost !== undefined && cost > 0 ? { costUsd: cost } : {}),
      ...(input !== undefined && input > 0 ? { inputTokens: input } : {}),
      ...(output !== undefined && output > 0 ? { outputTokens: output } : {}),
      ...(live && this.context.tokens ? { contextTokens: this.context.tokens } : {}),
      ...(live && this.context.tokens && this.context.window ? { contextWindow: this.context.window } : {}),
      ...(error !== undefined ? { error } : {}),
    });
  }

  private finishOpenItems(outcome: 'completed' | 'interrupted' | 'error'): void {
    this.closeText();
    for (const [id, t] of this.tools) {
      if ((t.status === 'pending' || t.status === 'in_progress') && outcome !== 'completed') {
        t.status = 'failed';
        if (t.content.length === 0 && t.rawOutput === undefined)
          t.rawOutput = outcome === 'interrupted' ? 'Interrupted' : 'Failed';
        this.renderTool(id);
      }
    }
  }

  private clearCancelTimer(): void {
    if (this.cancelTimer !== undefined) clearTimeout(this.cancelTimer);
    this.cancelTimer = undefined;
  }

  private buildPrompt(text: string, attachments: Attachment[] | undefined): Rec[] {
    const caps = rec(this.agentCaps.promptCapabilities);
    const blocks: Rec[] = [];
    let droppedImages = 0;
    for (const a of attachments ?? []) {
      if (a.mediaType.startsWith('image/')) {
        if (caps.image === true) blocks.push({ type: 'image', mimeType: a.mediaType, data: a.data });
        else droppedImages++;
        continue;
      }
      blocks.push({ type: 'text', text: attachmentText(a) });
    }
    if (droppedImages > 0)
      this.notice(
        'warn',
        `${this.cfg.name} does not accept images, so ${droppedImages === 1 ? 'the photo was' : 'the photos were'} not sent.`,
      );
    blocks.push({ type: 'text', text });
    return blocks;
  }

  /** Turn after turn until no prompt is out: this message's, then that of each one sent meanwhile (see send). */
  private async run(text: string, attachments: Attachment[] | undefined): Promise<void> {
    this.prompting = true;
    try {
      this.beginTurn();
      let prompt = await this.firstPrompt(text, attachments);
      while (prompt !== undefined && !this.disposed) {
        // oxlint-disable-next-line no-await-in-loop -- turns run one after another
        await this.awaitPrompt(prompt);
        prompt = this.next;
        this.next = undefined;
        if (prompt !== undefined) this.beginTurn();
      }
    } finally {
      this.prompting = false;
      this.status.turnActive = false;
      // Forced: after a failed restart the status is `error` again, but the core shows `running`.
      this.status.emit(true);
    }
  }

  /** Sends a turn's prompt, starting the agent again if it is gone. Undefined: it could not (the turn ended as an error). */
  private async firstPrompt(
    text: string,
    attachments: Attachment[] | undefined,
  ): Promise<Prompt | undefined> {
    if (!this.proc) this.ready = this.boot(this.sessionId ?? this.opts.resumeId, 'drop');
    try {
      await this.ready;
    } catch {
      // A process that died while starting has ended the turn already (see lost).
      if (this.status.turnActive) this.emitTurn('error', `${this.cfg.name} is not running`);
      return undefined;
    }
    if (!this.sessionId && this.proc) {
      // Not logged in earlier: try again now.
      try {
        await this.openSession(this.opts.resumeId, 'drop');
      } catch (e) {
        this.notice('error', `Could not start a ${this.cfg.name} session: ${rpcErrorText(e)}`);
      }
    }
    const sessionId = this.sessionId;
    if (!sessionId) {
      this.emitTurn('error', this.needsAuth ? 'Not logged in' : `${this.cfg.name} has no session`);
      return undefined;
    }
    this.status.crashed = false;
    this.status.emit();
    return this.prompt(sessionId, text, attachments);
  }

  private prompt(sessionId: string, text: string, attachments: Attachment[] | undefined): Prompt {
    let rpcId = 0;
    const res = this.call(
      'session/prompt',
      { sessionId, prompt: this.buildPrompt(text, attachments) },
      0,
      (id) => {
        rpcId = id;
      },
    );
    // Awaited when its turn begins, which may be later (see send).
    res.catch(() => undefined);
    return { res, rpcId };
  }

  /** The rest of a turn: its session/prompt answered, then the turn's end reported. */
  private async awaitPrompt(prompt: Prompt): Promise<void> {
    this.promptRpcId = prompt.rpcId;
    let outcome: TurnItem['outcome'] = 'completed';
    let error: string | undefined;
    let usage: Rec | undefined;
    try {
      const res = rec(await prompt.res);
      usage = rec(res.usage);
      const stop = str(res.stopReason);
      // A turn the next prompt ended (see send) was not stopped, whatever the agent calls it:
      // as an interrupted turn it would pause what still waits in the queue.
      if (this.cancelRequested || (stop === 'cancelled' && this.next === undefined)) outcome = 'interrupted';
      else if (stop === 'refusal') {
        outcome = 'error';
        error = `${this.cfg.name} refused to continue`;
      } else if (stop === 'max_tokens' || stop === 'max_turn_requests') {
        this.notice(
          'warn',
          stop === 'max_tokens' ? 'The reply hit the token limit.' : 'The turn hit the request limit.',
        );
      }
    } catch (e) {
      if (this.cancelRequested || (e instanceof AcpRpcError && e.code === REQUEST_CANCELLED))
        outcome = 'interrupted';
      else if (e instanceof AcpRpcError && e.code === AUTH_REQUIRED) {
        this.reportAuth(e);
        outcome = 'error';
        error = 'Not logged in';
      } else if (!this.proc) {
        return; // crashed: onExit already reported it
      } else {
        outcome = 'error';
        error = rpcErrorText(e);
        this.notice('error', `${this.cfg.name}: ${error}`);
      }
    } finally {
      this.promptRpcId = undefined;
      this.clearCancelTimer();
    }
    // What it still asks ended with the turn, also when the turn ended for the next prompt
    // (see send): an answer given later could land on a step the agent has closed.
    this.cancelAllPending();
    this.settleHeld(true);
    if (outcome === 'completed' && this.errorReply?.last) {
      // The agent reported a failure as its reply (errorReplyPrefix) and ended the turn.
      outcome = 'error';
      const detail = this.errorReply.text.trim().slice(this.cfg.errorReplyPrefix?.length ?? 0);
      error = oneLine(detail.trim(), 300) || undefined;
    }
    this.finishOpenItems(outcome);
    this.emitTurn(outcome, outcome === 'error' ? (error ?? 'Turn failed') : undefined, usage);
    this.cancelRequested = false;
  }

  // ------------------------------------------------------------- actions

  async send(text: string, attachments?: Attachment[]): Promise<void> {
    if (this.disposed) throw new Error('Session is closed');
    if (!this.prompting) {
      this.status.turnActive = true;
      this.status.emit();
      void this.run(text, attachments);
      return Promise.resolve();
    }
    // In the middle of a turn, which the core only does after acceptsMessage(): the prompt
    // goes out now, the agent ends the turn that runs, and this one's begins (see run).
    const sessionId = this.sessionId;
    if (sessionId === undefined || this.next !== undefined) throw new Error(`${this.cfg.name} is busy`);
    this.next = this.prompt(sessionId, text, attachments);
    return Promise.resolve();
  }

  /**
   * A prompt sent while a turn runs ends that turn. An agent that takes one at any time
   * (`promptsAnytime`: Antigravity) gets it between two steps only, not while a tool call
   * of its own is open: its turns have died with "expected pending tool step ... got
   * status DONE" after a prompt sent in the middle of one, most likely because the prompt
   * closed a step whose result or approval was still to come (not reproduced).
   * It does get it while commands or sub-agents it started run in the background: it
   * keeps a turn open for those (waking itself: for good), and a message held until the
   * turn ends would never go out. Any other agent only when it is done with its own part
   * and just waits on such background work. Never while something waits for the user.
   */
  acceptsMessage(): boolean {
    // The agent runs, this turn's own prompt is out, and no other waits for its turn.
    if (!this.proc || this.promptRpcId === undefined || this.next !== undefined) return false;
    if (this.cancelRequested) return false;
    if (this.pending.size > 0 || this.questions.size > 0) return false;
    return this.cfg.promptsAnytime === true ? !this.ownCallOpen() : this.waitsOnBackground();
  }

  /** A tool call of the agent's own is open: not a sub-agent's, not a command left running in the background. */
  private ownCallOpen(): boolean {
    for (const [id, t] of this.tools) {
      if (!isOpen(t) || this.backgroundCommands.has(id)) continue;
      if (![...this.subagents.values()].some((s) => s.calls.has(id))) return true;
    }
    return false;
  }

  /** The agent spoke last, has no call of its own open, and sub-agents or background commands still run. */
  private waitsOnBackground(): boolean {
    if (!this.mainIdle || this.ownCallOpen()) return false;
    return (
      [...this.subagents.values()].some((s) => !s.done) ||
      [...this.backgroundCommands.keys()].some((id) => isOpen(this.tools.get(id)))
    );
  }

  async interrupt(): Promise<void> {
    if (!this.prompting || !this.sessionId || !this.proc) {
      // No prompt is running, but the agent may still ask (e.g. after its turn ended).
      this.cancelAllPending();
      return;
    }
    this.cancelRequested = true;
    this.notify('session/cancel', { sessionId: this.sessionId });
    this.cancelAllPending();
    this.clearCancelTimer();
    const rpcId = this.promptRpcId;
    // An agent that never answers the cancelled prompt must not leave the session stuck.
    this.cancelTimer = setTimeout(() => {
      const w = rpcId === undefined ? undefined : this.waiters.get(rpcId);
      if (w && rpcId !== undefined) {
        this.waiters.delete(rpcId);
        this.notice('warn', `${this.cfg.name} did not confirm the stop; wandr stopped waiting for it.`);
        w.reject(new AcpRpcError(REQUEST_CANCELLED, undefined, 'cancelled'));
      }
    }, CANCEL_GRACE_MS);
    return Promise.resolve();
  }

  /**
   * Stops one tool call's command when wandr runs it (a client terminal): its process group
   * is killed, as terminal/kill does, and the agent sees it exit. ACP v1 has no request to
   * stop one tool call or sub-agent of the agent's own, so nothing else can be stopped alone.
   */
  async stopTask(itemId: string): Promise<void> {
    const prefix = `tool:${this.inst}:`;
    const state = itemId.startsWith(prefix) ? this.tools.get(itemId.slice(prefix.length)) : undefined;
    const terms = state === undefined ? [] : this.ownTerminals(state);
    if (terms.length === 0) throw new Error('not a command wandr runs');
    for (const terminalId of terms) this.client?.killTerminal({ terminalId });
    return Promise.resolve();
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    this.wantMode = mode;
    if (!this.sessionId) {
      this.events.meta({ permissionMode: mode });
      return;
    }
    await this.applyMode(mode, true);
    this.emitMeta();
  }

  async setModel(model: string): Promise<void> {
    this.wantModel = model;
    if (!this.sessionId) {
      this.events.meta({ model });
      return;
    }
    await this.applyModel(model);
    this.emitMeta();
  }

  async setEffort(effort: string): Promise<void> {
    this.wantEffort = effort;
    if (!this.sessionId) {
      this.events.meta({ effort });
      return;
    }
    await this.applyEffort(effort);
    this.emitMeta();
  }

  async setContextSize(size: number): Promise<void> {
    this.wantContext = size;
    if (!this.sessionId) {
      this.events.meta({ contextSize: size });
      return;
    }
    await this.applyContext(true);
    this.emitMeta();
  }

  async setFast(on: boolean): Promise<void> {
    this.wantFast = on;
    if (!this.sessionId) {
      this.events.meta({ fast: on });
      return;
    }
    await this.applyFast(true);
    this.emitMeta();
  }

  // ------------------------------------------------------ modes, models

  private applySessionState(res: Rec): void {
    if (Array.isArray(res.configOptions)) this.applyConfigOptions(res.configOptions);
    if (isRec(res.models)) {
      for (const x of arr(res.models.availableModels).map(rec)) {
        const id = str(x.modelId);
        if (id) this.extras.set(id, modelExtras(x));
      }
    }
    if (!this.modes && isRec(res.modes)) {
      const m = res.modes;
      const choices = arr(m.availableModes)
        .map(rec)
        .map((x): AcpChoice => {
          const c: AcpChoice = { id: str(x.id) ?? '', name: str(x.name) ?? str(x.id) ?? '' };
          const description = str(x.description);
          if (description) c.description = description;
          return c;
        })
        .filter((x) => x.id !== '');
      this.modes = { via: 'legacy', choices, current: str(m.currentModeId) };
      this.modeMap = mapModes(choices, this.modes.current);
    }
    if (!this.models && isRec(res.models)) {
      const m = res.models;
      const choices = arr(m.availableModels)
        .map(rec)
        .map((x) => ({ id: str(x.modelId) ?? '', name: str(x.name) ?? str(x.modelId) ?? '' }))
        .filter((x) => x.id !== '');
      const current = str(m.currentModelId);
      this.models = {
        via: 'legacy',
        choices,
        current: current === undefined ? undefined : baseModelId(current),
      };
    }
  }

  private applyConfigOptions(options: unknown): void {
    // Every answer that carries options carries all of them (ACP: session/new, set_config_option,
    // config_option_update), so a thinking level missing from one is gone: Grok Build drops its
    // reasoning_effort option for a model without efforts (grok-build session_config.rs).
    if (
      Array.isArray(options) &&
      this.thought?.via === 'config' &&
      !arr(options).some((o) => str(rec(o).id) === this.thought?.configId)
    )
      this.thought = undefined;
    for (const o of arr(options).map(rec)) {
      if (str(o.type) !== 'select') continue;
      const configId = str(o.id);
      if (!configId) continue;
      const cat = str(o.category);
      const choices = selectValues(o.options);
      const value = str(o.currentValue);
      // A model with its settings in the id (`grok-4.7[fast=true]`) is that model.
      const current = cat === 'model' && value !== undefined ? baseModelId(value) : value;
      if (
        cat === 'model' &&
        (!this.models || this.models.configId === configId || this.models.via === 'legacy')
      ) {
        this.models = { via: 'config', configId, choices, current };
      } else if (
        cat === 'mode' &&
        (!this.modes || this.modes.configId === configId || this.modes.via === 'legacy')
      ) {
        const initial =
          this.modes?.configId === configId ? (this.modeMap.get('default') ?? current) : current;
        this.modes = { via: 'config', configId, choices, current };
        this.modeMap = mapModes(choices, initial);
      } else if (
        // The spec's category, or an option an agent left uncategorized but named for it
        // ("Thinking", "Reasoning effort", "thought_level").
        (cat === 'thought_level' ||
          (cat === undefined && /think|thought|reason|effort/i.test(`${configId} ${str(o.name) ?? ''}`))) &&
        (!this.thought || this.thought.configId === configId)
      ) {
        this.thought = { via: 'config', configId, choices, current };
      }
    }
  }

  private async applyWanted(): Promise<void> {
    if (this.wantModel !== undefined && this.models && this.wantModel !== this.models.current) {
      if (this.models.choices.some((c) => c.id === this.wantModel)) await this.applyModel(this.wantModel);
    }
    if (this.wantMode !== 'default' || (this.modes && this.modeMap.get('default') !== this.modes.current)) {
      await this.applyMode(this.wantMode, false);
    }
    if (this.wantEffort !== undefined && this.thought && this.wantEffort !== this.thought.current) {
      if (this.thought.choices.some((c) => c.id === this.wantEffort)) await this.applyEffort(this.wantEffort);
    }
    await this.applyContext(false);
    await this.applyFast(false);
  }

  /** The context sizes the current model offers, and the one it runs with. */
  private contextOf(): { sizes: number[]; current: number } | undefined {
    const ex = this.models?.current === undefined ? undefined : this.extras.get(this.models.current);
    if (ex?.contextSizes === undefined || ex.defaultContextSize === undefined) return undefined;
    // What the agent keeps applies to a model that offers it; another runs with its default
    // (grok-build session/acp_session_impl/model_switch.rs).
    const kept = this.contextSet;
    const current = kept !== undefined && ex.contextSizes.includes(kept) ? kept : ex.defaultContextSize;
    return { sizes: ex.contextSizes, current };
  }

  /**
   * Tells the agent the context size wanted, when its model offers it and runs with another.
   * `explicit`: the user just picked it, so a model that cannot take it says so.
   */
  private async applyContext(explicit: boolean): Promise<void> {
    const sessionId = this.sessionId;
    const model = this.models?.current;
    const want = this.wantContext;
    if (!sessionId || model === undefined || want === undefined) return;
    const ctx = this.contextOf();
    if (ctx === undefined || !ctx.sizes.includes(want)) {
      if (explicit) {
        const name = this.models?.choices.find((c) => c.id === model)?.name ?? model;
        this.notice('info', `${this.cfg.name} cannot run ${name} with a ${contextLabel(want)} context.`);
      }
      return;
    }
    if (want === ctx.current) return;
    try {
      await this.call('session/set_model', { sessionId, modelId: model, _meta: { contextWindow: want } });
      this.contextSet = want;
    } catch (e) {
      this.notice('warn', `Could not change ${this.cfg.name}'s context window: ${rpcErrorText(e)}`);
    }
  }

  /** Whether fast mode is on, when the current model has one. */
  private fastOf(): boolean | undefined {
    const ex = this.models?.current === undefined ? undefined : this.extras.get(this.models.current);
    if (ex?.fast === undefined) return undefined;
    // What the agent was told carries over to a model that has a fast mode (the 2.0.9 `/model`
    // guide: a model's plain id keeps the session's settings).
    return this.fastSet ?? ex.fast.on;
  }

  /**
   * Turns fast mode on or off as wanted, when the current model has one.
   * `explicit`: the user just picked it, so a model without one says so.
   */
  private async applyFast(explicit: boolean): Promise<void> {
    const sessionId = this.sessionId;
    const model = this.models?.current;
    const want = this.wantFast;
    if (!sessionId || model === undefined || want === undefined) return;
    const now = this.fastOf();
    if (now === undefined) {
      if (explicit) {
        const name = this.models?.choices.find((c) => c.id === model)?.name ?? model;
        this.notice('info', `${this.cfg.name} has no fast mode for ${name}.`);
      }
      return;
    }
    if (want === now) return;
    try {
      await this.call('session/set_model', { sessionId, modelId: withFast(model, want) });
      this.fastSet = want;
    } catch (e) {
      this.notice(
        'warn',
        `Could not turn ${this.cfg.name}'s fast mode ${want ? 'on' : 'off'}: ${rpcErrorText(e)}`,
      );
    }
  }

  private async applyEffort(effort: string): Promise<void> {
    const sessionId = this.sessionId;
    const thought = this.thought;
    if (!sessionId || !thought?.configId || effort === thought.current) return;
    try {
      const res = rec(
        await this.call('session/set_config_option', {
          sessionId,
          configId: thought.configId,
          value: effort,
        }),
      );
      if (Array.isArray(res.configOptions)) this.applyConfigOptions(res.configOptions);
      else thought.current = effort;
    } catch (e) {
      this.notice('warn', `Could not change ${this.cfg.name}'s thinking level: ${rpcErrorText(e)}`);
    }
  }

  private async applyMode(mode: PermissionMode, explicit: boolean): Promise<void> {
    const sessionId = this.sessionId;
    const modes = this.modes;
    if (!sessionId) return;
    const target = this.modeMap.get(mode);
    // No bypass mode of the agent's own: wandr answers its permission requests,
    // those already waiting included.
    this.autoAllow = mode === 'bypassPermissions' && target === undefined;
    if (this.autoAllow) {
      for (const id of this.pending.keys()) this.resolvePermission(id, 'allow');
      return;
    }
    if (!modes || target === undefined) {
      if (explicit && mode !== 'default')
        this.notice(
          'info',
          `${this.cfg.name} has no mode that matches “${mode}”, so it keeps its current behaviour.`,
        );
      return;
    }
    if (target === modes.current) return;
    try {
      if (modes.via === 'config' && modes.configId) {
        const res = rec(
          await this.call('session/set_config_option', {
            sessionId,
            configId: modes.configId,
            value: target,
          }),
        );
        if (Array.isArray(res.configOptions)) this.applyConfigOptions(res.configOptions);
        else modes.current = target;
      } else {
        await this.call('session/set_mode', { sessionId, modeId: target });
        modes.current = target;
      }
    } catch (e) {
      this.notice('warn', `Could not switch ${this.cfg.name}'s mode: ${rpcErrorText(e)}`);
    }
  }

  private async applyModel(model: string): Promise<void> {
    const sessionId = this.sessionId;
    const models = this.models;
    if (!sessionId || !models) return;
    if (model === models.current) return;
    try {
      if (models.via === 'config' && models.configId) {
        const res = rec(
          await this.call('session/set_config_option', {
            sessionId,
            configId: models.configId,
            value: model,
          }),
        );
        if (Array.isArray(res.configOptions)) this.applyConfigOptions(res.configOptions);
        else models.current = model;
      } else {
        await this.call('session/set_model', { sessionId, modelId: model });
        models.current = model;
      }
    } catch (e) {
      this.notice('warn', `Could not switch ${this.cfg.name} to ${model}: ${rpcErrorText(e)}`);
      return;
    }
    // The level and size wanted, on a model that offers them but would start with others.
    // Grok Build keeps the level across a switch even when the new model does not list it
    // (grok-build agent/handlers/model_switch.rs); its own picker then takes the model's
    // default (slash/commands/model.rs), and so does wandr.
    const thought = this.thought;
    const offered = (id: string | undefined): id is string =>
      id !== undefined && thought?.choices.some((c) => c.id === id) === true;
    const effort = offered(this.wantEffort)
      ? this.wantEffort
      : offered(thought?.current)
        ? undefined
        : this.extras.get(model)?.defaultEffort;
    if (offered(effort)) await this.applyEffort(effort);
    await this.applyContext(false);
    await this.applyFast(false);
  }

  private emitMeta(): void {
    const reverse = new Map([...this.modeMap].map(([pm, id]) => [id, pm]));
    const current = this.modes?.current;
    const permissionMode: PermissionMode | undefined = this.autoAllow
      ? 'bypassPermissions'
      : this.modes
        ? current !== undefined
          ? reverse.get(current)
          : undefined
        : 'default';
    // Bypass is always there: the agent's own mode for it, or wandr allowing what it asks.
    const permissionModes: PermissionMode[] = PERMISSION_MODE_ORDER.filter(
      (m) => m === 'bypassPermissions' || (this.modes ? this.modeMap.has(m) : m === 'default'),
    );
    let modelOptions: ModelOption[] | undefined;
    if (this.models) {
      modelOptions = this.models.choices.slice(0, MAX_MODELS).map((c) => {
        const o: ModelOption = { id: c.id };
        const ex = this.extras.get(c.id);
        if (c.name && c.name !== c.id) o.name = c.name;
        if (c.description) o.description = c.description;
        else if (ex?.description) o.description = ex.description;
        if (ex?.efforts) o.efforts = ex.efforts;
        if (ex?.defaultEffort) o.defaultEffort = ex.defaultEffort;
        if (ex?.contextSizes) o.contextSizes = ex.contextSizes;
        if (ex?.defaultContextSize) o.defaultContextSize = ex.defaultContextSize;
        if (ex?.fast) o.fast = true;
        return o;
      });
      const cur = this.models.current;
      if (cur !== undefined && !modelOptions.some((o) => o.id === cur)) modelOptions.unshift({ id: cur });
    }
    // Levels the agent names itself; well-known ids get wandr's names.
    const efforts = this.thought?.choices.map((c) => {
      const known = effortOptions([{ id: c.id }])[0];
      const name = c.name && c.name !== c.id ? c.name : known?.name;
      return {
        id: c.id,
        ...(name ? { name } : {}),
        ...(c.description ? { description: c.description } : {}),
      };
    });
    // Kept for the next new chat, which has no session to ask yet. The levels are
    // the ones of the model this session runs: they are kept with that model.
    const model = this.models?.current;
    rememberOptions(this.cfg.id, {
      ...(modelOptions !== undefined
        ? {
            modelOptions:
              efforts === undefined
                ? modelOptions
                : modelOptions.map((o) => (o.id === model ? Object.assign({}, o, { efforts }) : o)),
          }
        : {}),
      permissionModes,
    });
    this.events.meta({
      ...(model !== undefined ? { model } : {}),
      ...(permissionMode !== undefined ? { permissionMode } : {}),
      permissionModes,
      ...(modelOptions !== undefined ? { models: modelOptions.map((o) => o.id), modelOptions } : {}),
      // [] and 0 clear what a model switched away from had.
      efforts: efforts ?? [],
      ...(this.thought?.current !== undefined ? { effort: this.thought.current } : {}),
      contextSize: this.contextOf()?.current ?? 0,
      fast: this.fastOf() === true,
    });
  }

  private notice(level: NoticeItem['level'], text: string, key?: string): void {
    const id = key ? `notice:${key}:${this.inst}:${this.turnSeq}` : `notice:${this.inst}:${++this.noticeSeq}`;
    this.events.upsert({ kind: 'notice', id, ts: Date.now(), level, text });
  }
}

// ------------------------------------------------------------ adapter

/** Ask a short-lived agent process for its past sessions (`session/list`), when it can list and resume them. */
async function probeSessions(cfg: AcpAgentConfig, limit: number): Promise<ResumableSession[]> {
  const env = agentEnv(cfg, undefined);
  const waiters = new Map<number, (v: Rec) => void>();
  const proc = spawnAgent(cfg.command, cfg.args, {
    cwd: process.cwd(),
    env,
    onLine: (v) => {
      const m = rec(v);
      const id = m.id;
      if (typeof id === 'number' && m.method === undefined) waiters.get(id)?.(m);
      else if (m.method !== undefined && (typeof id === 'number' || typeof id === 'string'))
        proc.writeJson({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: 'not available while listing' },
        });
    },
  });
  let nextId = 1;
  const call = (method: string, params: unknown): Promise<Rec> =>
    new Promise((resolve) => {
      const id = nextId++;
      waiters.set(id, resolve);
      if (!proc.writeJson({ jsonrpc: '2.0', id, method, params })) resolve({});
    });
  const work = async (): Promise<ResumableSession[]> => {
    const init = rec((await call('initialize', initializeParams())).result);
    const caps = rec(init.agentCapabilities);
    const sc = rec(caps.sessionCapabilities);
    if (num(init.protocolVersion) !== ACP_PROTOCOL_VERSION || !hasCap(sc.list)) return [];
    if (caps.loadSession !== true && !hasCap(sc.resume)) return [];
    const out: ResumableSession[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10 && out.length < limit; page++) {
      // oxlint-disable-next-line no-await-in-loop -- pages are sequential
      const res = rec((await call('session/list', cursor ? { cursor } : {})).result);
      for (const s of arr(res.sessions).map(rec)) {
        const resumeId = str(s.sessionId);
        const cwd = str(s.cwd);
        if (!resumeId || !cwd) continue;
        out.push({
          agent: cfg.id,
          resumeId,
          cwd,
          title: oneLine(str(s.title) ?? 'Untitled session', 120),
          updatedAt: Date.parse(str(s.updatedAt) ?? '') || 0,
        });
      }
      cursor = str(res.nextCursor);
      if (!cursor) break;
    }
    return out;
  };
  const timeout = new Promise<ResumableSession[]>((resolve) => setTimeout(() => resolve([]), 10_000));
  try {
    const list = await Promise.race([work(), timeout, proc.exited.then(() => [])]);
    return list.toSorted((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
  } finally {
    await proc.kill(300);
  }
}

const QUIET: AgentEvents = {
  upsert: () => undefined,
  delta: () => undefined,
  status: () => undefined,
  nativeSessionId: () => undefined,
  meta: () => undefined,
  image: () => undefined,
  imageFile: () => Promise.resolve(undefined),
};

/**
 * What an ACP agent offers (models, thinking levels, modes, slash commands) before the
 * first chat with it from wandr: it names them only inside a session, and a new
 * empty session would be kept in its history. So its newest past session is reopened
 * (session/resume: nothing replayed, nothing changed) in a short-lived process, which
 * remembers them (memory.ts) as any session does, and closed again.
 */
async function learnOptions(cfg: AcpAgentConfig): Promise<void> {
  const latest = (await probeSessions(cfg, 20)).find((s) => existsSync(s.cwd));
  if (latest === undefined) return;
  const session = new AcpSession(cfg, { cwd: latest.cwd, resumeId: latest.resumeId }, QUIET, true);
  try {
    await session.init();
    // The slash commands come in a notification just after the session opens.
    await Bun.sleep(2000);
  } finally {
    await session.dispose();
  }
}

export function createAcpAdapter(cfg: AcpAgentConfig): AgentAdapter {
  let listing: Promise<ResumableSession[]> | undefined;
  let learning: Promise<void> | undefined;
  return {
    kind: cfg.id,
    name: cfg.name,
    ...(cfg.monogram === undefined ? {} : { monogram: cfg.monogram }),
    impl: 'acp',
    source: cfg.source,
    ...(cfg.stopsBackground === true ? { stopsBackground: true } : {}),
    ...(cfg.promptsAnytime === true ? { stepMessages: true } : {}),
    ...(cfg.formerIds === undefined ? {} : { formerIds: cfg.formerIds }),
    ...(cfg.history === undefined ? {} : { history: cfg.history() }),
    ...(cfg.artifactRoots === undefined ? {} : { artifactRoots: () => cfg.artifactRoots ?? [] }),
    async detect() {
      const found = Bun.which(cfg.command);
      if (found === null)
        return {
          available: false,
          setupHint: `Not installed: \`${cfg.command}\` was not found on this computer's PATH.`,
        };
      if (rememberedOptions(cfg.id)?.modelOptions === undefined)
        learning ??= learnOptions(cfg).catch((e: unknown) =>
          log.debug(`learning ${cfg.id}'s options failed`, e),
        );
      if (cfg.versionArgs === null) return { available: true };
      const out = await runQuick(found, cfg.versionArgs, 4000);
      const version = out === undefined ? undefined : /\d+\.\d+(?:\.\d+)?[\w.+-]*/.exec(out)?.[0];
      return { available: true, ...(version ? { version } : {}) };
    },
    async start(opts, events) {
      const session = new AcpSession(cfg, opts, events);
      await session.init();
      return session;
    },
    listResumable(limit?: number): Promise<ResumableSession[]> {
      if (Bun.which(cfg.command) === null) return Promise.resolve([]);
      listing ??= probeSessions(cfg, limit ?? 50)
        .catch(() => [])
        .finally(() => {
          listing = undefined;
        });
      return listing;
    },
  };
}

interface BackgroundCommand {
  /** agy's log of the command, once found. */
  log?: string;
  size: number;
  output?: string;
  truncated?: boolean;
  timer?: ReturnType<typeof setInterval>;
}

const BACKGROUND_POLL_MS = Number(process.env['WANDR_BACKGROUND_POLL_MS']) || 1000;

function isOpen(t: AcpToolState | undefined): boolean {
  return t?.status === 'pending' || t?.status === 'in_progress';
}
