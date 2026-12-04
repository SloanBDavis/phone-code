/**
 * Where mods live in the state folder (`$WANDR_HOME`, default ~/.wandr):
 *
 *   mods/<id>/        a mod, as `wandr mod add` copied it (its folder name is its id)
 *   mod-data/<id>/    each mod's own files (`wandr.dataDir`), kept across updates
 *   mods.json         which mods are switched off: { "disabled": ["<id>", …] }
 *
 * A mod is on unless mods.json says otherwise. The CLI writes these, then asks
 * a running daemon to load them again (`/_control/mods/reload`).
 */
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { readJson, writeFileAtomic } from '../util/files.ts';
import { isRecord } from '../util/guards.ts';
import { MOD_ID } from './manifest.ts';

export const modsDir = (home: string): string => join(home, 'mods');
export const modDir = (home: string, id: string): string => join(modsDir(home), id);
export const modDataDir = (home: string, id: string): string => join(home, 'mod-data', id);
const stateFile = (home: string): string => join(home, 'mods.json');

/** The ids of the mods the user switched off. */
export async function disabledMods(home: string): Promise<Set<string>> {
  const v = await readJson(stateFile(home));
  const list = isRecord(v) && Array.isArray(v['disabled']) ? (v['disabled'] as unknown[]) : [];
  return new Set(list.filter((x): x is string => typeof x === 'string'));
}

/** Switches a mod on or off (for good: until switched again). */
export async function setModEnabled(home: string, id: string, enabled: boolean): Promise<void> {
  const off = await disabledMods(home);
  if (enabled) off.delete(id);
  else off.add(id);
  await writeFileAtomic(stateFile(home), `${JSON.stringify({ disabled: [...off].toSorted() }, null, 2)}\n`);
}

/** The folders in mods/ that can be mods (by name), sorted; dot-folders are the CLI's own. */
export async function installedIds(home: string): Promise<string[]> {
  let names: Array<{ name: string; isDirectory(): boolean; isSymbolicLink(): boolean }>;
  try {
    names = await readdir(modsDir(home), { withFileTypes: true });
  } catch {
    return [];
  }
  return names
    .filter((d) => (d.isDirectory() || d.isSymbolicLink()) && MOD_ID.test(d.name))
    .map((d) => d.name)
    .toSorted();
}
