/**
 * Delegation: an agent in a chat hands a task to another chat, on this
 * computer or a linked one, and later gets its answer (`wandr mcp` gives
 * agents the tools; they reach this through the control endpoint).
 *
 * The delegated chat is an ordinary chat, listed with the others, so the user
 * sees it work and answers what it asks; its title says it was delegated.
 */
import type { AgentId, ChatItem, SessionInfo } from '@wandr/protocol';
import { ChatSession } from '../sessions/chat.ts';
import type { SessionManager } from '../sessions/manager.ts';
import { UserError } from '../util/errors.ts';
import { isRecord } from '../util/guards.ts';
import { splitId, type Hub } from './hub.ts';

export type DelegateState = 'running' | 'needs-you' | 'done' | 'failed';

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
    const machine = this.machineOf(req.machine);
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

  /** How a delegated chat is doing; waits up to `seconds` for it to finish. */
  async wait(chat: string, seconds: number): Promise<DelegateResult> {
    const deadline = Date.now() + Math.min(Math.max(seconds, 0), 90) * 1000;
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- one look after another, until it is done or time is up
      const r = await this.look(chat);
      if (r.state !== 'running' || Date.now() >= deadline) return r;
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
    const info = this.hub.sessions().find((s) => s.id === chat);
    if (info === undefined)
      return { chat, state: 'failed', error: 'The chat is gone, or its computer is not connected.' };
    // Running there: no need to read its transcript yet.
    if (info.status === 'running') return { chat, state: 'running' };
    return this.result(chat, info.status, await this.hub.snapshot(remote.machine, remote.id));
  }

  private result(chat: string, status: SessionInfo['status'], items: readonly ChatItem[]): DelegateResult {
    const item = this.started.get(chat) ?? '';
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
    return { chat, state: status === 'waiting' ? 'needs-you' : 'running' };
  }
}
