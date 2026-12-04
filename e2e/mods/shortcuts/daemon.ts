/**
 * The computer's half of Shortcuts (web.tsx draws the rest): functions its web
 * code calls with `wandr.call`, one of which always fails.
 */
import type { Wandr } from '@wandr/mod-api';

export interface Stats {
  pings: number;
  /** Pings say nothing back (a setting in Settings). */
  quiet: boolean;
}

export function activate(wandr: Wandr): void {
  const stats: Stats = { pings: 0, quiet: false };

  wandr.rpc('ping', (args: { title?: string }, caller) => {
    stats.pings += 1;
    const from = caller.local ? 'this computer' : 'a phone';
    return { text: `Pong from the computer, for “${args.title ?? 'a chat'}” (asked from ${from})`, stats };
  });
  wandr.rpc('stats', () => stats);
  wandr.rpc('quiet', (args: { quiet?: unknown }) => {
    stats.quiet = args.quiet === true;
    return stats;
  });
  wandr.rpc('fail', () => {
    throw new Error('the computer said no');
  });
}
