import { signal } from '@preact/signals';
import type { Attachment, SessionInfo } from '@wandr/protocol';
import { toast } from '../ui/overlay';
import { lastResponse } from './actions';
import { isCursorChat } from './agents';
import { client } from './client';
import type { PaletteCommand } from './commands';
import { openChat, openSide } from './nav';
import { rememberCreated, sessionById } from './state';

/**
 * Side chats (`CreateSessionParams.forkOf`): a fork of a chat, shown beside
 * it, for a question on the side while the chat goes on. It knows the chat as
 * it was when it started; nothing in it reaches the chat unless sent there
 * with "Send to main".
 */

/** A chat a side chat can start from: an agent's chat that wandr runs. */
export function canSideChat(s: SessionInfo | undefined): s is SessionInfo {
  return s !== undefined && s.kind === 'agent' && !isCursorChat(s);
}

/** `/btw`, which wandr runs itself (the composer lists it with the agent's commands). */
export const BTW: PaletteCommand = {
  name: 'btw',
  description: 'Ask on the side, in a chat beside this one',
  argumentHint: '<question>',
  source: 'wandr',
};

/** The question of a `/btw` message, or null when the message is not one. */
export function btwQuestion(text: string): string | null {
  const m = /^\/btw(?:\s+([\s\S]*))?$/.exec(text.trim());
  return m ? (m[1] ?? '').trim() : null;
}

/** Start a side chat of `parent` beside it, and ask `text` there (if any). */
export async function startSideChat(
  parent: SessionInfo,
  text = '',
  attachments: Attachment[] = [],
): Promise<void> {
  try {
    const s = await client.rpc({ t: 'session.create', params: { kind: 'agent', forkOf: parent.id } });
    rememberCreated({ ...s, createdAt: Date.now() });
    openSide(s.id, parent.id);
    if (text !== '' || attachments.length > 0) void client.sendChat(s.id, text, attachments);
  } catch (e) {
    toast(e instanceof Error ? e.message : 'Could not start a side chat', 'warn');
  }
}

/** Text waiting to be added to a chat's message box (taken by its composer). */
export const composerInsert = signal<{ sessionId: string; text: string } | null>(null);

/** The side chat's last answer, into its parent's message box (not sent), and over to the parent. */
export function sendToMain(side: SessionInfo): void {
  const parentId = side.parentId;
  if (parentId === undefined) return;
  const answer = lastResponse(side.id);
  if (!answer) {
    toast('No answer to send yet', 'info');
    return;
  }
  if (!sessionById(parentId)) {
    toast('That chat is not here any more', 'warn');
    return;
  }
  composerInsert.value = { sessionId: parentId, text: `From a side chat:\n\n${answer}` };
  openChat(parentId);
}
