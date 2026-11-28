/**
 * Pi's own session files: listed for "All chats" and reopening, and replayed when a
 * chat is reopened. pi 1.1.0 (docs/session-format.md):
 *
 *   ~/.pi/agent/sessions/--<cwd, / as ->--/<timestamp>_<session id>.jsonl
 *     {"type":"session","version":3,"id":…,"timestamp":…,"cwd":…}     the header
 *     {"type":"message","id":…,"parentId":…,"message":{role, content, …}}
 *     {"type":"session_info","name":…}  {"type":"compaction",…}  …
 *
 * Entries form a tree (branches, /tree): the conversation is the path from the last
 * entry back to the root. PI_CODING_AGENT_DIR and PI_CODING_AGENT_SESSION_DIR move
 * the folders, as for pi itself. Only read, never written.
 */
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type { ChatItem, ImageRef, ResumableSession, ToolItem } from '@phone-code/protocol';
import { capText, eachJsonLine, type Conversation, type FileStat } from '../../history/index-file.ts';
import { statAll, subdirs } from '../../history/sources.ts';
import type { HarnessHistory } from '../types.ts';
import { arr, isRec, mapPool, oneLine, rec, str, type Rec } from '../shared/common.ts';
import { finishTool, resultImages, toolView, userText } from './map.ts';

/** Where pi keeps its sessions. */
export function piSessionsDir(env: NodeJS.ProcessEnv = process.env): string {
  const own = env['PI_CODING_AGENT_SESSION_DIR'];
  if (own) return own;
  const agent = env['PI_CODING_AGENT_DIR'] || path.join(homedir(), '.pi', 'agent');
  return path.join(agent, 'sessions');
}

/** Every session file, with size and mtime. */
async function sessionFiles(env?: NodeJS.ProcessEnv): Promise<FileStat[]> {
  const dirs = await subdirs(piSessionsDir(env));
  const files = await mapPool(dirs, 16, async (dir) => {
    try {
      return (await readdir(dir)).filter((n) => n.endsWith('.jsonl')).map((n) => path.join(dir, n));
    } catch {
      return [];
    }
  });
  return (await statAll(files.flat())).filter((f) => f.size > 0);
}

/** The id at the end of `<timestamp>_<id>.jsonl`. */
function idOfFile(file: string): string {
  const base = path.basename(file, '.jsonl');
  const at = base.indexOf('_');
  return at < 0 ? base : base.slice(at + 1);
}

/** The session file of `id`, if this computer has it. */
export async function findPiSession(id: string, env?: NodeJS.ProcessEnv): Promise<string | undefined> {
  return (await sessionFiles(env)).find((f) => idOfFile(f.path) === id)?.path;
}

interface ParsedSession {
  id: string;
  cwd: string;
  /** The conversation: the entries from the root to the last one. */
  chain: Rec[];
  name?: string;
}

/** A session file: its header, and the branch it ends on. */
function parseSession(text: string, file: string): ParsedSession | undefined {
  let header: Rec | undefined;
  const byId = new Map<string, Rec>();
  let last: Rec | undefined;
  let name: string | undefined;
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    let e: unknown;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRec(e)) continue;
    if (e.type === 'session') {
      header = e;
      continue;
    }
    if (e.type === 'session_info') name = str(e.name) || undefined;
    const id = str(e.id);
    if (id === undefined) continue;
    byId.set(id, e);
    last = e;
  }
  if (!header) return undefined;
  const chain: Rec[] = [];
  const seen = new Set<string>();
  for (let cur = last; cur !== undefined;) {
    const id = str(cur.id) ?? '';
    if (seen.has(id)) break;
    seen.add(id);
    chain.push(cur);
    const parent = str(cur.parentId);
    cur = parent === undefined ? undefined : byId.get(parent);
  }
  chain.reverse();
  return {
    id: str(header.id) ?? idOfFile(file),
    cwd: str(header.cwd) ?? homedir(),
    chain,
    ...(name ? { name } : {}),
  };
}

const messageOf = (e: Rec): Rec | undefined => (e.type === 'message' ? rec(e.message) : undefined);

/** The user's requests and the agent's answers, for titles and search. */
function conversationText(s: ParsedSession): { first?: string; pieces: string[]; count: number } {
  const pieces: string[] = [];
  let first: string | undefined;
  let count = 0;
  for (const e of s.chain) {
    const m = messageOf(e);
    if (m?.role === 'user') {
      const t = userText(m).trim();
      if (t === '') continue;
      first ??= t;
      pieces.push(t);
      count++;
    } else if (m?.role === 'assistant') {
      const t = arr(m.content)
        .map(rec)
        .filter((b) => b.type === 'text')
        .map((b) => str(b.text) ?? '')
        .join('\n')
        .trim();
      if (t !== '') pieces.push(t);
      count++;
    }
  }
  return { ...(first ? { first } : {}), pieces, count };
}

async function readSession(file: string): Promise<ParsedSession | undefined> {
  try {
    return parseSession(await readFile(file, 'utf8'), file);
  } catch {
    return undefined;
  }
}

/** Past pi sessions, newest first. */
export async function listPiResumable(limit = 50, env?: NodeJS.ProcessEnv): Promise<ResumableSession[]> {
  const files = (await sessionFiles(env)).toSorted((a, b) => b.mtime - a.mtime);
  const out: ResumableSession[] = [];
  for (let i = 0; i < files.length && out.length < limit; i += 16) {
    // oxlint-disable-next-line no-await-in-loop -- newest first, in small batches, until there are enough
    const batch = await mapPool(files.slice(i, i + 16), 8, async (f) => {
      const s = await readSession(f.path);
      if (!s) return undefined;
      const t = conversationText(s);
      if (t.first === undefined) return undefined;
      const r: ResumableSession = {
        agent: 'pi',
        resumeId: s.id,
        cwd: s.cwd,
        title: oneLine(s.name ?? t.first, 100),
        updatedAt: Math.round(f.mtime),
        messageCount: t.count,
      };
      return r;
    });
    for (const r of batch) if (r && out.length < limit) out.push(r);
  }
  return out;
}

/** "All chats" text search over pi's sessions. */
export function piHistory(env?: NodeJS.ProcessEnv): HarnessHistory {
  return {
    list: () => sessionFiles(env),
    async extract(f: FileStat): Promise<Conversation | undefined> {
      // Whole lines only: a very long one (an image) is skipped, the rest is read.
      const lines: string[] = [];
      await eachJsonLine(f.path, (_e, raw) => {
        lines.push(raw);
      });
      const s = parseSession(lines.join('\n'), f.path);
      if (!s) return undefined;
      const t = conversationText(s);
      if (t.first === undefined) return undefined;
      return {
        resumeId: s.id,
        cwd: s.cwd,
        title: oneLine(s.name ?? t.first, 100),
        messageCount: t.count,
        updatedAt: f.mtime,
        text: capText(t.pieces),
      };
    },
  };
}

/**
 * A past session as ChatItems, for a reopened chat: each request, what the agent
 * said and thought, its tool calls with their results, and a turn line after each.
 */
export async function loadPiTranscript(
  file: string,
  cwd: string,
  image?: (data: string) => ImageRef | undefined,
  maxItems = 2000,
): Promise<ChatItem[]> {
  const s = await readSession(file);
  if (!s) return [];
  const items: ChatItem[] = [];
  const tools = new Map<string, { item: ToolItem; name: string }>();
  let open: { ts: number; outcome: 'completed' | 'interrupted' | 'error'; error?: string } | undefined;
  const endTurn = (ts: number): void => {
    if (!open) return;
    items.push({
      kind: 'turn',
      id: `turn:h:${items.length}`,
      ts,
      outcome: open.outcome,
      ...(open.error ? { error: open.error } : {}),
    });
    open = undefined;
  };
  for (const e of s.chain) {
    const m = messageOf(e);
    const ts = typeof m?.timestamp === 'number' ? m.timestamp : Date.parse(str(e.timestamp) ?? '') || 0;
    const id = str(e.id) ?? String(items.length);
    if (e.type === 'compaction') {
      items.push({ kind: 'notice', id: `n:${id}`, ts, level: 'info', text: 'Conversation compacted' });
      continue;
    }
    if (!m) continue;
    if (m.role === 'user') {
      const text = userText(m).trim();
      if (text === '') continue;
      endTurn(ts);
      items.push({ kind: 'user', id: `u:${id}`, ts, text });
      open = { ts, outcome: 'completed' };
    } else if (m.role === 'assistant') {
      arr(m.content)
        .map(rec)
        .forEach((b, i) => {
          if (b.type === 'text' && (str(b.text) ?? '').trim() !== '')
            items.push({ kind: 'text', id: `t:${id}:${i}`, ts, text: str(b.text) ?? '', streaming: false });
          else if (b.type === 'thinking' && (str(b.thinking) ?? '').trim() !== '')
            items.push({
              kind: 'thinking',
              id: `th:${id}:${i}`,
              ts,
              text: str(b.thinking) ?? '',
              streaming: false,
            });
          else if (b.type === 'toolCall') {
            const callId = str(b.id) ?? `${id}:${i}`;
            const name = str(b.name) ?? 'tool';
            const args = rec(b.arguments);
            const v = toolView(name, args, cwd);
            const item: ToolItem = {
              kind: 'tool',
              id: `tool:${callId}`,
              ts,
              ...v,
              status: 'running',
              input: args,
            };
            tools.set(callId, { item, name });
            items.push(item);
          }
        });
      if (open && m.stopReason === 'error') {
        open.outcome = 'error';
        const err = str(m.errorMessage);
        if (err) open.error = oneLine(err, 300);
      } else if (open && m.stopReason === 'aborted') open.outcome = 'interrupted';
    } else if (m.role === 'toolResult') {
      const t = tools.get(str(m.toolCallId) ?? '');
      if (!t) continue;
      const done = finishTool(t.item, t.name, m, m.isError === true);
      if (image) {
        const refs = resultImages(m)
          .map((im) => image(im.data))
          .filter((r): r is ImageRef => r !== undefined);
        if (refs.length) done.images = refs;
      }
      const at = items.indexOf(t.item);
      if (at >= 0) items[at] = done;
      t.item = done;
    } else if (m.role === 'bashExecution') {
      const command = str(m.command) ?? '';
      const exitCode = typeof m.exitCode === 'number' ? m.exitCode : undefined;
      items.push({
        kind: 'tool',
        id: `tool:bash:${id}`,
        ts,
        name: 'Bash',
        title: oneLine(command, 80),
        status: exitCode === 0 ? 'done' : 'error',
        detail: { type: 'command', command, ...(exitCode === undefined ? {} : { exitCode }) },
        output: str(m.output) ?? '',
      });
    }
  }
  endTurn(Date.now());
  // Calls of the old run that never got a result will not get one now.
  for (const it of items) if (it.kind === 'tool' && it.status === 'running') it.status = 'error';
  return items.length > maxItems ? items.slice(items.length - maxItems) : items;
}
