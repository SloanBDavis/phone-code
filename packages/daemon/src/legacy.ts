/**
 * wandr was called phone-code before 0.6.0, with its state in `~/.phonecode`.
 * The first wandr to run moves that folder to `~/.wandr`, so paired phones,
 * chats and notifications carry on. Not when WANDR_HOME is set, and not while
 * the old daemon still runs from it.
 */
import { existsSync } from 'node:fs';
import { readFile, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isRecord } from './util/guards.ts';

export type LegacyMove = 'none' | 'moved' | { running: number };

async function livePid(dir: string): Promise<number | undefined> {
  let pid: unknown;
  try {
    const parsed: unknown = JSON.parse(await readFile(join(dir, 'control.json'), 'utf8'));
    pid = isRecord(parsed) ? parsed['pid'] : undefined;
  } catch {
    return undefined;
  }
  if (typeof pid !== 'number' || pid === process.pid) return undefined;
  try {
    process.kill(pid, 0);
    return pid;
  } catch (err) {
    return isRecord(err) && err['code'] === 'EPERM' ? pid : undefined;
  }
}

export async function moveLegacyHome(home = homedir()): Promise<LegacyMove> {
  const fromEnv = process.env['WANDR_HOME'];
  if (fromEnv !== undefined && fromEnv !== '') return 'none';
  const from = join(home, '.phonecode');
  const to = join(home, '.wandr');
  if (existsSync(to) || !existsSync(from)) return 'none';
  const running = await livePid(from);
  if (running !== undefined) return { running };
  await rename(from, to);
  // The search index of wandr's own transcripts was named after the old name; it is rebuilt.
  await rm(join(to, 'index', 'phonecode.jsonl'), { force: true });
  return 'moved';
}
