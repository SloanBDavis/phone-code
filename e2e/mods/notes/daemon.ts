/** Notes, kept in the mod's data folder: what its pane (web.tsx) shows and adds to. */
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Wandr } from '@wandr/mod-api';

export interface Note {
  text: string;
  at: number;
}

function isNote(x: unknown): x is Note {
  return typeof x === 'object' && x !== null && 'text' in x && typeof x.text === 'string' && 'at' in x;
}

export function activate(wandr: Wandr): void {
  const file = join(wandr.dataDir, 'notes.json');
  const load = async (): Promise<Note[]> => {
    const kept: unknown = JSON.parse(await readFile(file, 'utf8').catch(() => '[]'));
    return Array.isArray(kept) ? kept.filter(isNote) : [];
  };

  wandr.rpc('list', () => load());
  wandr.rpc('add', async (args: { text?: unknown }) => {
    const text = typeof args.text === 'string' ? args.text.trim() : '';
    if (text === '') throw new Error('A note needs some text');
    const notes = [...(await load()), { text, at: Date.now() }];
    await writeFile(file, JSON.stringify(notes));
    return notes;
  });
  wandr.rpc('clear', async () => {
    await writeFile(file, '[]');
    return [];
  });
}
