/**
 * The harness kit of mod API 1: a mod's `wandr.harness({...})` as an
 * AgentAdapter. This file is the only place the kit meets the core's agent
 * contract (agents/types.ts): when that contract changes, this file changes
 * and the kit, which mods are written against, does not.
 *
 * A turn: `send` starts it (the chat is running), and it ends when the
 * harness's `send` settles or it calls `emit.done()`; the kit then closes
 * what is still open and adds the turn's end. Questions and approvals the
 * turn still waits on are cancelled when it is stopped or ends.
 */
import type {
  Harness,
  HarnessAttachment,
  HarnessEmitter,
  HarnessSession,
  McpServer as ModMcpServer,
  PermissionAsk,
  Question,
  ToolCall,
  ToolHandle,
} from '@wandr/mod-api';
import type { ChatItem, ModelOption, PermissionDecision, ToolDetail, ToolStatus } from '@wandr/protocol';
import type {
  AgentAdapter,
  AgentAttachment,
  AgentEvents,
  AgentSession,
  AgentStartOptions,
} from '../../agents/types.ts';
import { randomId } from '../../util/files.ts';
import { isRecord } from '../../util/guards.ts';
import type { ModRegistrar } from '../types.ts';

/** A tool's output is cut to this many characters. */
const MAX_OUTPUT = 32_000;
/** After a stop, how long the harness's `send` may take to return before the turn is ended for it. */
const STOP_GRACE_MS = 3000;
/** How long `dispose` and `interrupt` may take. */
const CALL_LIMIT_MS = 5000;

const describe = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * What a mod passed, looked at as what it may really be: mods are JavaScript too, and
 * their arguments are checked, not trusted to match the types.
 */
const rec = (v: unknown): Record<string, unknown> => (isRecord(v) ? v : {});
const strOf = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
/** Text a mod passed: a string, a number or a boolean as one, else nothing. */
const textOf = (v: unknown): string =>
  typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '';
const listOf = (v: unknown): unknown[] => (Array.isArray(v) ? (v as unknown[]) : []);

type QuestionItem = Extract<ChatItem, { kind: 'question' }>['questions'][number];

/** One question a mod asked, checked. */
function questionOf(q: Record<string, unknown>): QuestionItem {
  const out: QuestionItem = {
    question: textOf(q['question']),
    options: listOf(q['options'])
      .filter(isRecord)
      .map((o) => {
        const option: QuestionItem['options'][number] = { label: textOf(o['label']) };
        const description = strOf(o['description']);
        if (description !== undefined) option.description = description;
        return option;
      }),
  };
  const header = strOf(q['header']);
  if (header !== undefined) out.header = header;
  if (q['multiSelect'] === true) out.multiSelect = true;
  return out;
}

/** Runs `fn` with a time limit; its failure (or lateness) is reported, never thrown. */
async function bounded(fn: () => unknown, onError: (err: unknown) => void): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(fn),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('it took too long')), CALL_LIMIT_MS);
      }),
    ]);
  } catch (err) {
    onError(err);
  } finally {
    clearTimeout(timer);
  }
}

function detailOf(name: string, input: unknown): ToolDetail | undefined {
  if (!isRecord(input)) return undefined;
  if (name === 'Bash' && typeof input['command'] === 'string')
    return { type: 'command', command: input['command'] };
  if ((name === 'Read' || name === 'Write' || name === 'Edit') && typeof input['path'] === 'string')
    return { type: 'file', path: input['path'] };
  return undefined;
}

function clip(output: string | undefined): { output?: string; outputTruncated?: boolean } {
  if (output === undefined) return {};
  const text = output;
  return text.length > MAX_OUTPUT
    ? { output: text.slice(0, MAX_OUTPUT), outputTruncated: true }
    : { output: text };
}

interface Turn {
  started: number;
  ended: boolean;
  interrupted: boolean;
}

type Ask =
  | {
      kind: 'permission';
      item: Extract<ChatItem, { kind: 'permission' }>;
      resolve(v: 'allow' | 'deny'): void;
    }
  | {
      kind: 'question';
      item: Extract<ChatItem, { kind: 'question' }>;
      resolve(v: Record<string, string> | undefined): void;
    };

class KitSession implements AgentSession {
  private session: HarnessSession | undefined;
  private turn: Turn | undefined;
  private text: { id: string; text: string } | undefined;
  private thinking: { id: string; text: string } | undefined;
  private readonly asks = new Map<string, Ask>();
  private disposed = false;

  constructor(
    private readonly def: Harness,
    private readonly opts: AgentStartOptions,
    private readonly events: AgentEvents,
    private readonly mod: ModRegistrar,
  ) {}

  async start(): Promise<void> {
    const tools: ModMcpServer[] = (this.opts.mcpServers ?? []).map((s) => ({
      name: s.name,
      command: s.command,
      args: [...s.args],
      env: { ...s.env },
    }));
    const model = this.opts.model ?? this.def.models?.find((m) => m.default === true)?.id;
    const session = await this.def.start({
      cwd: this.opts.cwd,
      ...(model === undefined ? {} : { model }),
      ...(this.opts.resumeId === undefined ? {} : { resumeId: this.opts.resumeId }),
      tools,
      emit: this.emitter(),
    });
    if (typeof rec(session)['send'] !== 'function')
      throw new Error(`${this.def.name}'s start() returned no session with a send()`);
    this.session = session;
    if (this.opts.resumeId !== undefined) this.events.nativeSessionId(this.opts.resumeId);
    this.events.meta({
      ...(model === undefined ? {} : { model }),
      permissionMode: 'default',
      permissionModes: ['default'],
    });
  }

  private live(): boolean {
    return !this.disposed;
  }

  private busy(): boolean {
    return this.turn !== undefined && !this.turn.ended;
  }

  // ------------------------------------------------------------- emitting

  private closeText(): void {
    const t = this.text;
    if (t === undefined) return;
    this.text = undefined;
    this.events.upsert({ id: t.id, ts: Date.now(), kind: 'text', text: t.text, streaming: false });
  }

  private closeThinking(): void {
    const t = this.thinking;
    if (t === undefined) return;
    this.thinking = undefined;
    this.events.upsert({ id: t.id, ts: Date.now(), kind: 'thinking', text: t.text, streaming: false });
  }

  private emitter(): HarnessEmitter {
    return {
      text: (chunk) => {
        if (!this.live()) return;
        const piece = textOf(chunk);
        if (piece === '') return;
        this.closeThinking();
        if (this.text === undefined) {
          this.text = { id: `kt_${randomId()}`, text: '' };
          this.events.upsert({ id: this.text.id, ts: Date.now(), kind: 'text', text: '', streaming: true });
        }
        this.text.text += piece;
        this.events.delta(this.text.id, piece);
      },
      thinking: (chunk) => {
        if (!this.live()) return;
        const piece = textOf(chunk);
        if (piece === '') return;
        this.closeText();
        if (this.thinking === undefined) {
          this.thinking = { id: `kk_${randomId()}`, text: '' };
          this.events.upsert({
            id: this.thinking.id,
            ts: Date.now(),
            kind: 'thinking',
            text: '',
            streaming: true,
          });
        }
        this.thinking.text += piece;
        this.events.delta(this.thinking.id, piece);
      },
      tool: (call) => this.tool(call),
      permission: (request) => this.permission(request),
      question: (questions) => this.question(questions),
      sessionId: (id) => {
        const native = textOf(id);
        if (this.live() && native !== '') this.events.nativeSessionId(native);
      },
      error: (message) => {
        if (!this.live()) return;
        this.closeText();
        this.closeThinking();
        this.events.upsert({
          id: `kn_${randomId()}`,
          ts: Date.now(),
          kind: 'notice',
          level: 'error',
          text: textOf(message) || 'The harness failed.',
        });
      },
      done: (error) => {
        if (this.turn !== undefined)
          this.end(this.turn, error === undefined ? undefined : textOf(error) || 'The turn failed.');
      },
    };
  }

  private tool(raw: ToolCall): ToolHandle {
    const call = rec(raw);
    const name = strOf(call['name']) || 'Tool';
    const input = call['input'];
    const detail = detailOf(name, input);
    let item: Extract<ChatItem, { kind: 'tool' }> = {
      id: `kc_${randomId()}`,
      ts: Date.now(),
      kind: 'tool',
      name,
      title: strOf(call['title']) ?? (detail?.type === 'command' ? detail.command : name),
      status: 'running',
      ...(input === undefined ? {} : { input }),
      ...(detail === undefined ? {} : { detail }),
    };
    let open = this.live();
    if (open) {
      this.closeText();
      this.closeThinking();
      this.events.upsert(item);
    }
    return {
      update: (change) => {
        if (!open || !this.live()) return;
        const progress = rec(change);
        const title = strOf(progress['title']);
        item = Object.assign({}, item, title === undefined ? {} : { title }, clip(strOf(progress['output'])));
        this.events.upsert(item);
      },
      finish: (end) => {
        if (!open || !this.live()) return;
        open = false;
        const result = rec(end);
        const status: ToolStatus =
          result['status'] === 'error' ? 'error' : result['status'] === 'denied' ? 'denied' : 'done';
        item = Object.assign({}, item, { status }, clip(strOf(result['output'])));
        this.events.upsert(item);
      },
    };
  }

  private permission(raw: PermissionAsk): Promise<'allow' | 'deny'> {
    if (!this.live()) return Promise.resolve('deny');
    this.closeText();
    this.closeThinking();
    const request = rec(raw);
    const tool = strOf(request['tool']) || 'Tool';
    const input = request['input'];
    const detail = detailOf(tool, input);
    const item: Extract<ChatItem, { kind: 'permission' }> = {
      id: `kp_${randomId()}`,
      ts: Date.now(),
      kind: 'permission',
      toolName: tool,
      title: strOf(request['title']) ?? tool,
      ...(input === undefined ? {} : { input }),
      ...(detail === undefined ? {} : { detail }),
      status: 'pending',
      canDenyWithMessage: false,
    };
    return new Promise((resolve) => {
      this.asks.set(item.id, { kind: 'permission', item, resolve });
      this.events.upsert(item);
      this.events.status('waiting');
    });
  }

  private question(raw: readonly Question[]): Promise<Record<string, string> | undefined> {
    const questions: unknown = raw;
    if (!this.live() || !Array.isArray(questions)) return Promise.resolve(undefined);
    this.closeText();
    this.closeThinking();
    const item: Extract<ChatItem, { kind: 'question' }> = {
      id: `kq_${randomId()}`,
      ts: Date.now(),
      kind: 'question',
      questions: listOf(questions).filter(isRecord).map(questionOf),
      status: 'pending',
    };
    return new Promise((resolve) => {
      this.asks.set(item.id, { kind: 'question', item, resolve });
      this.events.upsert(item);
      this.events.status('waiting');
    });
  }

  /** After an answer: running again, unless something else still waits for the user. */
  private afterAnswer(): void {
    if (this.asks.size > 0) return;
    this.events.status(this.busy() ? 'running' : 'idle');
  }

  /** Cancels what still waits for the user. */
  private cancelAsks(): void {
    for (const ask of this.asks.values()) {
      if (ask.kind === 'permission') {
        this.events.upsert({ ...ask.item, ts: Date.now(), status: 'cancelled' });
        ask.resolve('deny');
      } else {
        this.events.upsert({ ...ask.item, ts: Date.now(), status: 'cancelled' });
        ask.resolve(undefined);
      }
    }
    this.asks.clear();
  }

  private end(turn: Turn, error?: string): void {
    if (turn.ended) return;
    turn.ended = true;
    this.cancelAsks();
    this.closeText();
    this.closeThinking();
    if (!this.live()) return;
    const outcome = error !== undefined ? 'error' : turn.interrupted ? 'interrupted' : 'completed';
    this.events.upsert({
      id: `kd_${randomId()}`,
      ts: Date.now(),
      kind: 'turn',
      outcome,
      durationMs: Date.now() - turn.started,
      ...(error === undefined ? {} : { error }),
    });
    this.events.status('idle');
  }

  // ----------------------------------------------------------- the session

  send(text: string, attachments?: AgentAttachment[]): Promise<void> {
    const session = this.session;
    if (session === undefined || this.disposed) return Promise.reject(new Error('it has stopped'));
    const turn: Turn = { started: Date.now(), ended: false, interrupted: false };
    this.turn = turn;
    this.events.status('running');
    const files = (attachments ?? []).map((a) => {
      const file: HarnessAttachment = { mediaType: a.mediaType, data: a.data };
      if (a.name !== undefined) file.name = a.name;
      if (a.path !== undefined) file.path = a.path;
      return file;
    });
    // The turn runs on its own: `send` only hands the message over.
    void Promise.resolve()
      .then(() => session.send(text, files.length > 0 ? files : undefined))
      .then(
        () => this.end(turn),
        (err: unknown) => this.end(turn, describe(err)),
      );
    return Promise.resolve();
  }

  async interrupt(): Promise<void> {
    const turn = this.turn;
    if (turn === undefined || turn.ended) return;
    turn.interrupted = true;
    this.cancelAsks();
    const session = this.session;
    if (session !== undefined)
      await bounded(
        () => session.interrupt(),
        (err) => this.mod.fault(`${this.def.name}: interrupt`, err),
      );
    // A harness whose send does not return when stopped: the turn ends anyway.
    setTimeout(() => this.end(turn), STOP_GRACE_MS);
  }

  resolvePermission(itemId: string, decision: PermissionDecision): void {
    const ask = this.asks.get(itemId);
    if (ask?.kind !== 'permission') return;
    this.asks.delete(itemId);
    const allow = decision !== 'deny';
    this.events.upsert({ ...ask.item, ts: Date.now(), status: allow ? 'allowed' : 'denied' });
    ask.resolve(allow ? 'allow' : 'deny');
    this.afterAnswer();
  }

  answerQuestion(itemId: string, answers: Record<string, string>): void {
    const ask = this.asks.get(itemId);
    if (ask?.kind !== 'question') return;
    this.asks.delete(itemId);
    this.events.upsert({ ...ask.item, ts: Date.now(), status: 'answered', answers });
    ask.resolve({ ...answers });
    this.afterAnswer();
  }

  setPermissionMode(): Promise<void> {
    this.events.meta({ permissionMode: 'default' });
    return Promise.resolve();
  }

  async setModel(model: string): Promise<void> {
    const session = this.session;
    if (session?.setModel !== undefined)
      await bounded(
        () => session.setModel?.(model),
        (err) => this.mod.fault(`${this.def.name}: setModel`, err),
      );
    this.events.meta({ model });
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelAsks();
    const session = this.session;
    if (session !== undefined)
      await bounded(
        () => session.dispose(),
        (err) => this.mod.fault(`${this.def.name}: dispose`, err),
      );
  }
}

/** Checks a harness definition and makes it an adapter. Throws with what is wrong. */
export function kitAdapter(def: Harness, mod: ModRegistrar): AgentAdapter {
  const raw: unknown = def;
  if (!isRecord(raw)) throw new Error('harness(): give it an object');
  const id = strOf(raw['id']) ?? '';
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id))
    throw new Error('harness(): "id" must be lowercase letters, digits, ".", "_" or "-"');
  const name = strOf(raw['name'])?.trim() ?? '';
  if (name === '') throw new Error('harness(): "name" is missing');
  if (typeof raw['start'] !== 'function') throw new Error('harness(): "start" must be a function');
  const models: ModelOption[] = (Array.isArray(raw['models']) ? (raw['models'] as unknown[]) : [])
    .map(rec)
    .flatMap((m) => {
      const mid = strOf(m['id']);
      if (mid === undefined) return [];
      const mname = strOf(m['name']);
      const description = strOf(m['description']);
      return [
        {
          id: mid,
          ...(mname === undefined ? {} : { name: mname }),
          ...(description === undefined ? {} : { description }),
          ...(m['default'] === true ? { isDefault: true } : {}),
        },
      ];
    });
  const shortName = strOf(raw['shortName']);
  const monogram = strOf(raw['monogram']);
  const hasDetect = typeof raw['detect'] === 'function';
  return {
    kind: id,
    name: name.slice(0, 60),
    ...(shortName === undefined ? {} : { shortName: shortName.slice(0, 30) }),
    ...(monogram !== undefined && /^\S{1,2}$/u.test(monogram) ? { monogram } : {}),
    source: 'mod',
    async detect() {
      const known = models.length > 0 ? { models: models.map((m) => m.id), modelOptions: models } : {};
      if (!hasDetect || def.detect === undefined)
        return { available: true, permissionModes: ['default'], ...known };
      try {
        const s: unknown = await def.detect();
        if (!isRecord(s)) return { available: true, permissionModes: ['default'], ...known };
        return {
          available: s['available'] !== false,
          ...(typeof s['version'] === 'string' ? { version: s['version'] } : {}),
          ...(typeof s['setupHint'] === 'string' ? { setupHint: s['setupHint'] } : {}),
          permissionModes: ['default'],
          ...known,
        };
      } catch (err) {
        mod.fault(`${name}: detect`, err);
        return { available: false, setupHint: `${mod.name} failed to check it: ${describe(err)}` };
      }
    },
    async start(opts, events) {
      const session = new KitSession(def, opts, events, mod);
      try {
        await session.start();
      } catch (err) {
        await session.dispose();
        mod.fault(`${name}: start`, err);
        throw err;
      }
      return session;
    },
    listResumable: () => Promise.resolve([]),
  };
}
