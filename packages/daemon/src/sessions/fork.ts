/**
 * Side chats (CreateSessionParams.forkOf): how a new chat starts from another
 * one. An agent that can fork its own conversation (AgentAdapter.canFork) is
 * started with `forkFrom`; any other gets the conversation's text with the
 * first message (a seed), built here from wandr's own transcript.
 */
import type { ChatItem } from '@wandr/protocol';

/** Where a side chat starts from, until its first turn. */
export type ForkStart = { from: string } | { seed: string };

/** A ForkStart read back from sessions.json (anything else is dropped). */
export function asForkStart(v: unknown): ForkStart | undefined {
  if (typeof v !== 'object' || v === null) return undefined;
  if ('from' in v && typeof v.from === 'string') return { from: v.from };
  if ('seed' in v && typeof v.seed === 'string') return { seed: v.seed };
  return undefined;
}

/** The seed keeps the latest messages that fit. */
const SEED_MAX_CHARS = 30_000;
const MESSAGE_MAX_CHARS = 4_000;

function clip(text: string): string {
  const t = text.trim();
  return t.length > MESSAGE_MAX_CHARS ? `${t.slice(0, MESSAGE_MAX_CHARS)} […]` : t;
}

/**
 * What was said in a conversation (the user's messages and the agent's
 * answers, not tools or sub-agents), as a preface for the first message of a
 * side chat. Undefined when nothing was said yet.
 */
export function contextSeed(items: readonly ChatItem[]): string | undefined {
  const lines: string[] = [];
  let size = 0;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    let line: string | undefined;
    if (item?.kind === 'user' && item.text.trim() !== '') line = `User: ${clip(item.text)}`;
    else if (item?.kind === 'text' && item.parentId === undefined && item.text.trim() !== '')
      line = `Assistant: ${clip(item.text)}`;
    if (line === undefined) continue;
    if (size + line.length > SEED_MAX_CHARS && lines.length > 0) break;
    lines.push(line);
    size += line.length;
  }
  if (lines.length === 0) return undefined;
  return [
    'This is a side chat, started from another conversation in this folder. That conversation so far:',
    '',
    '<conversation>',
    ...lines.toReversed().flatMap((l) => [l, '']),
    '</conversation>',
    '',
    'It goes on without this chat. With it in mind, answer the message below.',
    '',
    '',
  ].join('\n');
}
