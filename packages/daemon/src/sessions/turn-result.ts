/**
 * How the turn a message started is doing, read from the chat's items and
 * status: for a chat that delegated a task (machines/delegate.ts) and for a
 * question asked in a hidden chat (ChatSession.ask).
 */
import type { ChatItem, SessionInfo } from '@wandr/protocol';

export type TurnResult =
  | { state: 'running' }
  | { state: 'needs-you' }
  | { state: 'done'; answer: string }
  | { state: 'failed'; error: string };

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

/** How the turn `itemId` started is doing, from the chat's items and its status. */
export function turnResult(
  itemId: string,
  status: SessionInfo['status'],
  items: readonly ChatItem[],
): TurnResult {
  const ended = turnAfter(items, itemId);
  if (ended !== undefined) {
    if (ended.outcome === 'completed') return { state: 'done', answer: ended.answer };
    return {
      state: 'failed',
      error: ended.error ?? (ended.outcome === 'interrupted' ? 'It was stopped.' : 'It failed.'),
    };
  }
  if (status === 'waiting') return { state: 'needs-you' };
  // Its agent did not start, or stopped, before the turn ended: it will not end now.
  if (status === 'error') return { state: 'failed', error: 'Its agent stopped with an error.' };
  if (status === 'exited') return { state: 'failed', error: 'Its agent exited.' };
  return { state: 'running' };
}
