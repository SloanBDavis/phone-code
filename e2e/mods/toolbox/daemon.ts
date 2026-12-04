/**
 * Everything a mod can add besides an agent: a permission policy, turn hooks,
 * slash commands and a tool server for agents.
 */
import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Wandr } from '@wandr/mod-api';

export function activate(wandr: Wandr): () => void {
  const log = join(wandr.dataDir, 'turns.jsonl');
  let ended = 0;

  // Hooks: what each turn was asked, and how it ended, one JSON line each.
  wandr.on('turnStart', (turn) => appendFile(log, `${JSON.stringify({ event: 'turnStart', ...turn })}\n`));
  wandr.on('turnEnd', async (turn) => {
    ended += 1;
    await appendFile(log, `${JSON.stringify({ event: 'turnEnd', ...turn })}\n`);
  });

  // Approves `echo safe` for every agent; anything else is left to the user.
  wandr.permissions((ask) => (ask.command === 'echo safe' ? 'allow' : undefined));

  wandr.command({
    name: 'shout',
    description: 'Send your text in capitals',
    argumentHint: '<text>',
    run: ({ args }) => ({ send: args.toUpperCase() }),
  });
  wandr.command({
    name: 'turns',
    description: 'How many turns ended since wandr started',
    run: () => ({ note: `${ended} turn${ended === 1 ? '' : 's'} ended since wandr started.` }),
  });

  // A tool server for agents that take them (started by the agent, not by wandr).
  wandr.tools({ name: 'notes', command: 'notes-mcp', args: ['--stdio'], env: { NOTES_DIR: wandr.dataDir } });

  wandr.log.info('toolbox is ready');
  return () => wandr.log.info('toolbox stopped');
}
