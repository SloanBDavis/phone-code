import type { SlashCommand } from '@wandr/protocol';

/** The mods' commands first; an agent's command of the same name is shadowed (wandr runs the mod's). */
export function withModCommands(mods: SlashCommand[], own: SlashCommand[]): SlashCommand[] {
  if (mods.length === 0) return own;
  const taken = new Set(mods.map((c) => c.name));
  return [...mods, ...own.filter((c) => !taken.has(c.name))];
}
