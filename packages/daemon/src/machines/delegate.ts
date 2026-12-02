/**
 * Delegation: an agent in a chat hands a task to another chat, on this
 * computer or a linked one, and later gets its answer (`wandr mcp` gives
 * agents the tools; they reach this through the control endpoint).
 *
 * The delegated chat is an ordinary chat, listed with the others, so the user
 * sees it work and answers what it asks; its title says it was delegated.
 */
import type { AgentId, ChatItem, SessionInfo } from '@wandr/protocol';
import { waitSeconds } from '../control-client.ts';
import { ChatSession } from '../sessions/chat.ts';
import type { SessionManager } from '../sessions/manager.ts';
import { UserError } from '../util/errors.ts';
import { isRecord } from '../util/guards.ts';
import { splitId, type Hub } from './hub.ts';

/** `offline`: it runs on a linked computer that is not connected now. */
export type DelegateState = 'running' | 'needs-you' | 'offline' | 'done' | 'failed';

/** Delegated chats get the tools too: a chain of them stops this many levels down. */
const MAX_DEPTH = 2;
/** At most this many delegated chats of one chat at work at a time. */
const MAX_RUNNING = 6;
/** A chat on a linked computer is listed as running a moment after it was started. */
const LIST_LAG_MS = 5000;

export interface DelegateResult {
  chat: string;
  state: DelegateState;
  /** The delegated chat's answer, once done. */
  answer?: string;
  error?: string;
}

/**
 * How the turn that `itemId` started ended, if it has: the first turn item
 * after it, and the agent's last message before that.
 */
export function turnAfter(
  items: readonly ChatItem[],
  itemId: string,
): { outcome: 'completed' | 'interrupted' | 'error'; answer: string; error?: string } | undefined {
  const at = items.findIndex((i) => i.id === itemId);
  if (at < 0) return undefined;
  const end = items.findIndex((i, n) => n > at && i.kind === 'turn');
  const turn = items[end];
  if (turn?.kind !== 'turn') return undefined;
  const answer = items
    .slice(at + 1, end)
    .findLast((i) => i.kind === 'text' && i.parentId === undefined && i.text.trim() !== '');
  return {
    outcome: turn.outcome,
    answer: answer?.kind === 'text' ? answer.text.trim() : '',
    ...(turn.error === undefined ? {} : { error: turn.error }),
  };
}

const title = (task: string): string => {
  const line = task.trim().split('\n')[0] ?? 'Task';
  return `↗ ${line.length > 60 ? `${line.slice(0, 59)}…` : line}`;
};

export class Delegation {
  /** The message that started each delegated chat's task, by chat id. */
  private readonly started = new Map<string, string>();
  /** How many delegations down each delegated chat is (1: started by a chat the user started). */
  private readonly depth = new Map<string, number>();
  /** The chats each chat delegated to, and when. */
  private readonly children = new Map<string, Map<string, number>>();
  /** Chats each chat is starting now (counted as at work). */
  private readonly opening = new Map<string, number>();
  /** The last answer about a chat on a linked computer, by what its listing said then: read again only once that changes. */
  private readonly seen = new Map<string, { as: string; result: DelegateResult }>();

  constructor(
    private readonly manager: SessionManager,
    private readonly hub: Hub,
    private readonly hostName: string,
  ) {}

  /** This computer and the linked ones, for an agent choosing where to delegate. */
  machines(): Array<{ id: string; name: string; online: boolean; here: boolean }> {
    return [
      { id: 'here', name: this.hostName, online: true, here: true },
      ...this.hub.machines().map((m) => ({ id: m.id, name: m.name, online: m.online, here: false })),
    ];
  }

  /**
   * A linked computer by id or name; undefined for this one ("here", nothing,
   * or this computer's name when no linked computer has it too: ids first,
   * since two computers can share a name).
   */
  private machineOf(name: string | undefined): string | undefined {
    if (name === undefined || name === '' || name === 'here') return undefined;
    const linked = this.hub.machines();
    const m = linked.find((x) => x.id === name) ?? linked.find((x) => x.name === name);
    if (m === undefined) {
      if (name === this.hostName) return undefined;
      throw new UserError(
        `No linked computer "${name}". These are: ${this.machines()
          .map((x) => x.name)
          .join(', ')}.`,
      );
    }
    if (!m.online) throw new UserError(`${m.name} is not connected now.`);
    return m.id;
  }

  /** Starts a chat for `task` and sends it; resolves once it was sent. */
  async start(req: {
    from: string;
    task: string;
    machine?: string;
    cwd?: string;
    agent?: AgentId;
  }): Promise<{ chat: string }> {
    const caller = this.manager.get(req.from);
    if (!(caller instanceof ChatSession)) throw new UserError('The chat that delegates is not here.');
    if (req.task.trim() === '') throw new UserError('Say what the task is.');
    const depth = (this.depth.get(req.from) ?? 0) + 1;
    if (depth > MAX_DEPTH)
      throw new UserError(
        `This chat was itself delegated ${MAX_DEPTH} levels down: it cannot delegate further. Do the task here.`,
      );
    if (this.working(req.from) >= MAX_RUNNING)
      throw new UserError(
        `${MAX_RUNNING} chats this one delegated to are still at work: wait for one to finish first.`,
      );
    const machine = this.machineOf(req.machine);
    this.opening.set(req.from, (this.opening.get(req.from) ?? 0) + 1);
    let chat: string;
    try {
      ({ chat } = await this.open(req, caller, machine));
    } finally {
      this.opening.set(req.from, (this.opening.get(req.from) ?? 1) - 1);
    }
    this.depth.set(chat, depth);
    const kids = this.children.get(req.from) ?? new Map<string, number>();
    kids.set(chat, Date.now());
    this.children.set(req.from, kids);
    return { chat };
  }

  /** How many of the chats `from` delegated to are still at work. */
  private working(from: string): number {
    let n = this.opening.get(from) ?? 0;
    const listed = new Map(this.hub.sessions().map((s) => [s.id, s.status]));
    for (const [chat, at] of this.children.get(from) ?? []) {
      const here = splitId(chat) === undefined;
      const status = here ? this.manager.get(chat)?.info.status : listed.get(chat);
      if (status === 'running' || status === 'waiting' || (!here && Date.now() - at < LIST_LAG_MS)) n += 1;
    }
    return n;
  }

  private async open(
    req: { task: string; cwd?: string; agent?: AgentId },
    caller: ChatSession,
    machine: string | undefined,
  ): Promise<{ chat: string }> {
    const agent = req.agent ?? caller.info.agent;
    const params = {
      kind: 'agent' as const,
      ...(agent === undefined ? {} : { agent }),
      // On this computer, by default where the delegating chat works; elsewhere its home.
      ...(req.cwd !== undefined ? { cwd: req.cwd } : machine === undefined ? { cwd: caller.info.cwd } : {}),
      title: title(req.task),
      ...(caller.info.permissionMode === undefined ? {} : { permissionMode: caller.info.permissionMode }),
    };
    if (machine === undefined) {
      const info = await this.manager.create(params);
      const chat = this.manager.get(info.id);
      if (!(chat instanceof ChatSession)) throw new UserError('Could not start the chat.');
      this.started.set(info.id, await chat.send(req.task, undefined));
      return { chat: info.id };
    }
    const info = await this.hub.call(machine, { t: 'session.create', id: '', params });
    const id = isRecord(info) && typeof info['id'] === 'string' ? info['id'] : '';
    if (id === '') throw new UserError('That computer did not start the chat.');
    const own = splitId(id)?.id ?? id;
    const sent = await this.hub.call(machine, { t: 'chat.send', id: '', sessionId: own, text: req.task });
    const itemId = isRecord(sent) && typeof sent['itemId'] === 'string' ? sent['itemId'] : '';
    this.started.set(id, itemId);
    return { chat: id };
  }

  /**
   * How a delegated chat is doing; waits up to `seconds` for it to finish.
   * Waiting for the user, or for its computer to come back, is not finishing:
   * that is the answer only once the time is up, so an agent does not ask in
   * a tight loop.
   */
  async wait(chat: string, seconds: number): Promise<DelegateResult> {
    const deadline = Date.now() + waitSeconds(seconds) * 1000;
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- one look after another, until it is done or time is up
      const r = await this.look(chat);
      if (r.state === 'done' || r.state === 'failed' || Date.now() >= deadline) return r;
      // oxlint-disable-next-line no-await-in-loop -- see above
      await Bun.sleep(1000);
    }
  }

  private async look(chat: string): Promise<DelegateResult> {
    const item = this.started.get(chat);
    if (item === undefined)
      throw new UserError('That chat was not delegated from here (or wandr restarted since).');
    const remote = splitId(chat);
    if (remote === undefined) {
      const s = this.manager.get(chat);
      if (!(s instanceof ChatSession)) return { chat, state: 'failed', error: 'The chat was deleted.' };
      return this.result(chat, s.info.status, await s.transcript());
    }
    if (this.hub.machines().some((m) => m.id === remote.machine) && !this.hub.online(remote.machine))
      return { chat, state: 'offline' };
    const info = this.hub.sessions().find((s) => s.id === chat);
    if (info === undefined)
      return { chat, state: 'failed', error: 'The chat is gone, or its computer is no longer linked.' };
    // Running there: no need to read its transcript yet.
    if (info.status === 'running') return { chat, state: 'running' };
    const as = `${info.status} ${info.updatedAt}`;
    const seen = this.seen.get(chat);
    if (seen?.as === as) return seen.result;
    const result = this.result(chat, info.status, await this.hub.snapshot(remote.machine, remote.id));
    this.seen.set(chat, { as, result });
    return result;
  }

  private result(chat: string, status: SessionInfo['status'], items: readonly ChatItem[]): DelegateResult {
    return delegateResult(chat, this.started.get(chat) ?? '', status, items);
  }
}

/** How a delegated chat is doing: from the turn its task started (`item`) and its status. */
export function delegateResult(
  chat: string,
  item: string,
  status: SessionInfo['status'],
  items: readonly ChatItem[],
): DelegateResult {
  const ended = turnAfter(items, item);
  if (ended !== undefined) {
    return ended.outcome === 'completed'
      ? { chat, state: 'done', answer: ended.answer }
      : {
          chat,
          state: 'failed',
          error: ended.error ?? (ended.outcome === 'interrupted' ? 'It was stopped.' : 'It failed.'),
        };
  }
  if (status === 'waiting') return { chat, state: 'needs-you' };
  // Its agent did not start, or stopped, before the turn ended: it will not end now.
  if (status === 'error') return { chat, state: 'failed', error: 'Its agent stopped with an error.' };
  if (status === 'exited') return { chat, state: 'failed', error: 'Its agent exited.' };
  return { chat, state: 'running' };
}
