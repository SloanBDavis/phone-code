import type { SessionInfo } from '@wandr/protocol';
import { alertDialog, toast } from '../ui/overlay';
import { client } from './client';
import { closeSession, openFromList } from './nav';
import { chatOf, dropChat, host, sessions } from './state';
import { copyText, haptic } from './util';

/** Session-level actions shared by the list (swipe) and the chat title menu. */

export async function renameSession(s: SessionInfo): Promise<void> {
  const title = await alertDialog({
    title: 'Rename chat',
    confirm: 'Save',
    input: { value: s.title, placeholder: 'Title' },
    testid: 'rename-dialog',
  });
  if (!title || title === s.title) return;
  try {
    await client.rpc({ t: 'session.rename', sessionId: s.id, title });
  } catch (e) {
    toast(e instanceof Error ? e.message : 'Rename failed', 'warn');
  }
}

export async function deleteSession(s: SessionInfo): Promise<void> {
  const ok = await alertDialog({
    title: `Delete “${s.title}”?`,
    message:
      s.kind === 'terminal'
        ? 'The shell and anything running in it will be stopped.'
        : s.kind === 'browser' || s.kind === 'pane'
          ? 'Only the panel goes: nothing runs in it.'
          : s.worktree === undefined
            ? 'The agent process on your computer will be stopped.'
            : // Files git ignores (.env, local databases, build output) are not changes: they go.
              'The agent process on your computer will be stopped. Its worktree is removed unless it has changes not committed, and files git ignores in it go with it. Its branch stays.',
    confirm: 'Delete',
    destructive: true,
    testid: 'delete-dialog',
  });
  if (!ok) return;
  haptic('warning');
  // Its side chats go with it (the daemon deletes them too).
  const side = sideChatsOf(s.id);
  for (const c of [s, ...side]) closeSession(c.id);
  try {
    const res = await client.rpc({ t: 'session.delete', sessionId: s.id });
    for (const c of [s, ...side]) dropChat(c.id);
    // The work in it is not lost: what was not committed stays where it was.
    if (res?.worktreeKept) toast('Kept its worktree: it has changes not committed', 'branch');
  } catch (e) {
    toast(e instanceof Error ? e.message : 'Delete failed', 'warn');
  }
}

/** A chat's side chats, and theirs. */
function sideChatsOf(id: string): SessionInfo[] {
  const direct = sessions.peek().filter((x) => x.parentId === id);
  return [...direct, ...direct.flatMap((c) => sideChatsOf(c.id))];
}

/** Local view of the archived flag until the daemon's session list agrees (instant, undoable). */
function setArchivedLocally(id: string, archived: boolean): void {
  sessions.value = sessions.value.map((x) => (x.id === id ? { ...x, archived } : x));
}

/**
 * Archive: the chat leaves the sidebar on every device (the daemon keeps it,
 * and "All chats" still finds it). Instant, with Undo in the toast. When it
 * fails the row comes back and says why (a daemon from before archiving does
 * not know the message).
 */
export async function archiveSession(s: SessionInfo, archived = true): Promise<void> {
  haptic(archived ? 'medium' : 'light');
  setArchivedLocally(s.id, archived);
  if (archived) {
    closeSession(s.id);
    // Its side chats are archived with it (by the daemon; they stay so after an Undo).
    for (const c of sideChatsOf(s.id)) closeSession(c.id);
    toast('Archived', 'check', {
      action: { label: 'Undo', run: () => void archiveSession(s, false), testid: 'toast-undo' },
    });
  }
  try {
    await client.rpc({ t: 'session.archive', sessionId: s.id, archived });
  } catch (e) {
    setArchivedLocally(s.id, !archived);
    const why = e instanceof Error ? e.message : 'Archive failed';
    toast(why === 'unknown message type' ? 'Archiving needs a newer wandr on your computer' : why, 'warn');
  }
}

/**
 * Open a chat from the sidebar or "All chats" (it joins the sidebar again if it was
 * archived). `canTile`: the screen is wide enough for tiles, so they are put away or brought back.
 */
export function openSession(id: string, canTile = false): void {
  const s = sessions.value.find((x) => x.id === id);
  if (s?.archived) void archiveSession(s, false);
  openFromList(id, canTile);
}

export function lastResponse(sessionId: string): string | null {
  const c = chatOf(sessionId);
  const ids = c.ids.value;
  for (let i = ids.length - 1; i >= 0; i--) {
    const id = ids[i];
    const item = id ? c.items.get(id)?.value : undefined;
    if (item?.kind === 'text' && item.text.trim()) return item.text;
  }
  return null;
}

export async function copyLastResponse(sessionId: string): Promise<void> {
  const text = lastResponse(sessionId);
  if (!text) {
    toast('Nothing to copy yet', 'info');
    return;
  }
  if (await copyText(text)) toast('Copied', 'check');
}

/**
 * Follow Cursor's desktop app (or stop): the host adds or removes its hook in
 * Cursor's hooks.json and answers with the new status, which this host's info
 * takes on. Throws what the host said when it could not.
 */
export async function setCursorConnected(on: boolean): Promise<void> {
  const cursor = await client.rpc({ t: on ? 'cursor.connect' : 'cursor.disconnect' });
  const h = host.peek();
  if (h) host.value = { ...h, cursor };
}
