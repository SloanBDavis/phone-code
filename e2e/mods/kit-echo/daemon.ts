/**
 * An agent made with the harness kit (`wandr.harness`), no ACP and no process
 * of its own: it answers in-process. What it does, by what the message says:
 *
 *   "what came before"  what the user said earlier (kept in its data folder: survives restarts)
 *   "tool"              thinks, runs a tool call (start, output, finish), then answers
 *   "permission"        asks to run a command first ("safe" in it: `echo safe`, else `rm -rf build`)
 *   "question"          asks which color, and says which was picked
 *   "tools please"      names the tool servers (MCP) it was given
 *   "weather <city>"    calls a tool named Weather (a mod draws it: e2e/mods/weather)
 *   "long"              a long answer, word by word (to be stopped)
 *   "fail"              fails the turn
 *   anything else       "You said: …"
 */
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { HarnessContext, HarnessSession, Wandr } from '@wandr/mod-api';

/** What the Weather tool says, by city. */
const WEATHER: Record<string, { temp: number; high: number; low: number; sky: string }> = {
  Lisbon: { temp: 21, high: 24, low: 16, sky: 'Clear' },
  Oslo: { temp: 3, high: 5, low: -1, sky: 'Snow' },
  Atlantis: { temp: 12, high: 13, low: 11, sky: 'Underwater' },
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function activate(wandr: Wandr): void {
  wandr.harness({
    id: 'kit',
    name: 'Kit Echo',
    monogram: 'Ki',
    models: [
      { id: 'echo-1', name: 'Echo 1', default: true },
      { id: 'echo-2', name: 'Echo 2', description: 'The same, louder' },
    ],
    detect: () => ({ available: true, version: '1.2.0' }),
    start: (context) => startSession(wandr, context),
  });
}

async function startSession(wandr: Wandr, ctx: HarnessContext): Promise<HarnessSession> {
  const id = ctx.resumeId ?? `kit-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const file = join(wandr.dataDir, `${id}.json`);
  const kept: unknown =
    ctx.resumeId === undefined ? [] : JSON.parse(await readFile(file, 'utf8').catch(() => '[]'));
  const said = Array.isArray(kept) ? kept.map(String) : [];
  ctx.emit.sessionId(id);
  let model = ctx.model ?? 'echo-1';
  let stopped = false;

  const say = async (text: string): Promise<void> => {
    for (const word of text.split(/(?<= )/)) {
      if (stopped) return;
      ctx.emit.text(model === 'echo-2' ? word.toUpperCase() : word);
      await sleep(15);
    }
  };

  const answer = async (text: string): Promise<void> => {
    if (/what came before/i.test(text)) {
      await say(`Before this you said: ${said.map((s) => `"${s}"`).join(', ')}`);
    } else if (/^weather /i.test(text)) {
      const city = text.slice('weather '.length).trim();
      const tool = ctx.emit.tool({ name: 'Weather', title: city, input: { city, units: 'celsius' } });
      await sleep(80);
      const known = WEATHER[city];
      if (known === undefined) tool.finish({ output: 'No such place', status: 'error' });
      else tool.finish({ output: JSON.stringify(known) });
      await say(
        known === undefined ? `I could not find ${city}.` : `It is ${known.temp} degrees in ${city}.`,
      );
    } else if (/tools please/i.test(text)) {
      await say(`My tools: ${ctx.tools.map((t) => `${t.name} (${t.command})`).join(', ')}`);
    } else if (/tool/i.test(text)) {
      ctx.emit.thinking('Looking at the files first.');
      const tool = ctx.emit.tool({ name: 'Bash', title: 'ls src', input: { command: 'ls src' } });
      await sleep(60);
      tool.update({ output: 'index.ts\n' });
      await sleep(60);
      tool.finish({ output: 'index.ts\nmain.ts\n' });
      await say('There are two files in src.');
    } else if (/permission/i.test(text)) {
      const command = /safe/i.test(text) ? 'echo safe' : 'rm -rf build';
      const decision = await ctx.emit.permission({ tool: 'Bash', title: command, input: { command } });
      if (decision === 'allow') {
        const tool = ctx.emit.tool({ name: 'Bash', input: { command } });
        tool.finish({ output: command === 'echo safe' ? 'safe\n' : '' });
      }
      await say(decision === 'allow' ? `Ran ${command}.` : `Did not run ${command}.`);
    } else if (/question/i.test(text)) {
      const answers = await ctx.emit.question([
        {
          question: 'Which color?',
          header: 'Color',
          options: [{ label: 'Red' }, { label: 'Blue', description: 'Like the sky' }],
        },
      ]);
      await say(answers === undefined ? 'No answer.' : `You picked ${answers['Which color?'] ?? 'nothing'}.`);
    } else if (/long/i.test(text)) {
      await say(Array.from({ length: 400 }, (_, i) => `word${i} `).join(''));
    } else if (/fail/i.test(text)) {
      throw new Error('the kit harness failed on purpose');
    } else {
      await say(`You said: ${text}`);
    }
  };

  return {
    async send(text) {
      stopped = false;
      await answer(text);
      said.push(text);
      await writeFile(file, JSON.stringify(said));
    },
    interrupt() {
      stopped = true;
    },
    setModel(next) {
      model = next;
    },
    dispose() {
      stopped = true;
    },
  };
}
