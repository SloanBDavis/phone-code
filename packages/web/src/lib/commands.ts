import { effect, signal, type Signal } from '@preact/signals';
import type { SlashCommand } from '@wandr/protocol';
import { client } from './client';
import { host } from './state';

/**
 * Slash commands a session accepts (`session.commands`), fetched when the
 * chat opens and again when the composer is focused or the palette opens
 * (every 30 s at most; every 2 s while the agent has reported none yet). A daemon
 * without the call leaves the agent's built-in list (`AgentInfo.commands`).
 */
interface Entry {
  list: Signal<SlashCommand[] | null>;
  at: number;
}

const cache = new Map<string, Entry>();

// The mods changed (their commands are every chat's): each list is asked for again when next shown.
effect(() => {
  void host.value?.mods;
  for (const e of cache.values()) e.at = 0;
});

export function sessionCommands(sessionId: string, refresh = false): Signal<SlashCommand[] | null> {
  let e = cache.get(sessionId);
  if (!e) {
    e = { list: signal(null), at: 0 };
    cache.set(sessionId, e);
  }
  const entry = e;
  const stale = Date.now() - entry.at > (entry.list.peek()?.length ? 30_000 : 2_000);
  // Agents can report their list only after starting: an empty one is asked again soon.
  if (entry.at === 0 || (refresh && stale)) {
    entry.at = Date.now();
    client.rpc({ t: 'session.commands', sessionId }).then(
      (r) => {
        entry.list.value = Array.isArray(r) ? r : [];
        return r;
      },
      () => undefined,
    );
  }
  return entry.list;
}

/** A command in the palette: the agent's, or one wandr runs itself (`source: 'wandr'`, e.g. /btw). */
export type PaletteCommand = Omit<SlashCommand, 'source'> & { source?: SlashCommand['source'] | 'wandr' };

const ORDER: Array<NonNullable<PaletteCommand['source']> | 'other'> = [
  'wandr',
  'mod',
  'project',
  'user',
  'plugin',
  'mcp',
  'builtin',
  'other',
];

export const SOURCE_LABEL: Record<(typeof ORDER)[number], string> = {
  wandr: 'wandr',
  mod: 'Mods',
  project: 'This project',
  user: 'Yours',
  plugin: 'Plugins',
  mcp: 'MCP servers',
  builtin: 'Built in',
  other: 'Commands',
};

/** Commands matching what was typed after the slash, grouped by where they come from. */
export function groupCommands(
  list: PaletteCommand[],
  typed: string,
): Array<{ source: (typeof ORDER)[number]; items: PaletteCommand[] }> {
  const q = typed.toLowerCase();
  const hits = list
    .filter((c) => !q || c.name.toLowerCase().includes(q))
    .toSorted((a, b) => {
      // Prefix matches first, then alphabetical.
      const pa = a.name.toLowerCase().startsWith(q) ? 0 : 1;
      const pb = b.name.toLowerCase().startsWith(q) ? 0 : 1;
      return pa - pb || a.name.localeCompare(b.name);
    });
  return ORDER.map((source) => ({
    source,
    items: hits.filter((c) => (c.source ?? 'other') === source),
  })).filter((g) => g.items.length > 0);
}
