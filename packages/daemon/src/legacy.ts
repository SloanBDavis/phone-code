/**
 * wandr was called phone-code before 0.6.0, with its state in `~/.phonecode`.
 * The first wandr to run moves what is in it to `~/.wandr`, so paired phones,
 * chats and notifications carry on.
 *
 * The Mac app sets WANDR_HOME to `~/.wandr` and creates that folder (its
 * daemon.log is in it) before its wandr starts, and 0.6.0 started from a
 * fresh `~/.wandr` that way. So the move also happens into a `~/.wandr` that
 * holds no chats yet, replacing what is there; never into one with chats,
 * never into a WANDR_HOME elsewhere, and never while a daemon runs from
 * either folder.
 */
import { existsSync } from 'node:fs';
import { readdir, readFile, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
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

/** A state folder without a single chat: no transcripts, no saved sessions. */
async function holdsNoChats(dir: string): Promise<boolean> {
  const transcripts = await readdir(join(dir, 'transcripts')).catch(() => []);
  if (transcripts.length > 0) return false;
  let sessions: unknown;
  try {
    sessions = JSON.parse(await readFile(join(dir, 'sessions.json'), 'utf8'));
  } catch {
    return true;
  }
  const list = isRecord(sessions) ? sessions['sessions'] : sessions;
  return Array.isArray(list) ? list.length === 0 : isRecord(list) && Object.keys(list).length === 0;
}

export async function moveLegacyHome(home = homedir()): Promise<LegacyMove> {
  const from = join(home, '.phonecode');
  const to = join(home, '.wandr');
  const fromEnv = process.env['WANDR_HOME'];
  if (fromEnv !== undefined && fromEnv !== '' && resolve(fromEnv) !== to) return 'none';
  if (!existsSync(from)) return 'none';
  const oldDaemon = await livePid(from);
  if (oldDaemon !== undefined) return { running: oldDaemon };
  if (!existsSync(to)) {
    await rename(from, to);
  } else {
    if ((await livePid(to)) !== undefined || !(await holdsNoChats(to))) return 'none';
    // Entry by entry, so a daemon.log the Mac app already has open stays where it is.
    const names = (await readdir(from)).filter((n) => n !== 'daemon.log' && n !== 'control.json');
    await Promise.all(
      names.map(async (name) => {
        await rm(join(to, name), { recursive: true, force: true });
        await rename(join(from, name), join(to, name));
      }),
    );
    await rm(from, { recursive: true, force: true });
  }
  // The search index of wandr's own transcripts was named after the old name; it is rebuilt.
  await rm(join(to, 'index', 'phonecode.jsonl'), { force: true });
  return 'moved';
}
