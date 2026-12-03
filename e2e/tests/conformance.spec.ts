/**
 * What every agent adapter owes the core (packages/daemon/src/agents/types.ts), as
 * tests: the same scenarios, run once per harness against its scripted fake, over the
 * websocket. A new harness gets a row in the table and has to pass them all.
 *
 * Cursor's app is not here: its chats start outside wandr, so it cannot be handed
 * these scripts (cursor.spec.ts covers it). What only one agent does stays in that
 * agent's own spec file.
 */
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Chat, type Item } from '../lib/chat.ts';
import { REPO, type Daemon } from '../lib/daemon.ts';
import { expect, test } from '../lib/fixtures.ts';

const ACP = join(REPO, 'e2e/fakes/fake-acp.mjs');
test.use({
  daemonOptions: { env: { WANDR_GEMINI_BIN: ACP, WANDR_ANTIGRAVITY_BIN: ACP, WANDR_GROK_BIN: ACP } },
});

/** What to say to a fake for each scenario (e2e/fakes/README.md, "Every fake"). */
const SAY = {
  /** A short answer, streamed. */
  plain: 'hello',
  /** A command, which it asks about first when it has approvals. */
  command: 'run tests',
  /** A turn long enough to act in the middle of. */
  long: 'something long',
  /** Its process exits in the middle of the turn. */
  crash: 'crash now',
  /** It lists what the user said earlier in the conversation. */
  recall: 'what came before',
  /** It names the thinking level it runs at. */
  level: 'what is your thinking level',
};

interface Harness {
  /** The agent id its chats are created with. */
  agent: string;
  say: typeof SAY;
  /** What is open in the middle of its long turn. */
  busy: Item;
  /** Does it ask before it runs a command? */
  approvals: boolean;
  /**
   * A message sent while a turn runs:
   *   'after the turn'  waits in `SessionInfo.queued` until the turn completes
   *   'between steps'   waits there while a step of the turn is open, and goes out before the turn ends
   *   'at once'         never waits: the agent takes it, and answers it after the turn
   */
  midTurn: 'after the turn' | 'between steps' | 'at once';
  /** A model to switch to. */
  model: string;
  /** A thinking level to switch to. Absent: it has none. */
  effort?: string;
  /** Scenarios it does not pass yet, by test title, each with the reason. */
  fixme?: Record<string, string>;
}

const WRITING: Item = { kind: 'text', streaming: true };

const HARNESSES: Harness[] = [
  {
    agent: 'claude',
    say: SAY,
    busy: WRITING,
    approvals: true,
    // The CLI takes a message at any time and queues it itself.
    midTurn: 'at once',
    model: 'opus',
    effort: 'low',
  },
  {
    agent: 'codex',
    say: SAY,
    busy: WRITING,
    approvals: true,
    midTurn: 'after the turn',
    model: 'gpt-fake-mini',
    effort: 'high',
  },
  {
    agent: 'pi',
    say: SAY,
    busy: WRITING,
    // Pi runs its tools without asking.
    approvals: false,
    midTurn: 'after the turn',
    model: 'openrouter/fake/mini',
    effort: 'high',
  },
  {
    // Any ACP agent: the Gemini CLI preset.
    agent: 'gemini',
    say: SAY,
    busy: WRITING,
    approvals: true,
    midTurn: 'after the turn',
    model: 'fake-flash',
    effort: 'deep',
  },
  {
    // ACP too, but it takes a prompt during a turn, between two of its steps: its long turn has many.
    agent: 'antigravity',
    say: { ...SAY, long: 'keep checking the board' },
    busy: { kind: 'tool', status: 'running' },
    approvals: true,
    midTurn: 'between steps',
    model: 'fake-flash',
    effort: 'deep',
  },
  {
    // ACP, played as Grok Build: its models and their levels come from the CLI, per model.
    agent: 'grok',
    say: SAY,
    busy: WRITING,
    approvals: true,
    midTurn: 'after the turn',
    model: 'grok-4.5',
    effort: 'low',
  },
];

/** Starts the harness's long turn and waits until the agent is in the middle of it. */
async function midTurn(chat: Chat, h: Harness): Promise<void> {
  await chat.send(h.say.long);
  await chat.item(h.busy);
}

/** Has the agent ask about its command; the approval card. */
async function asked(chat: Chat, h: Harness): Promise<Item> {
  await chat.send(h.say.command);
  const card = await chat.item({ kind: 'permission', status: 'pending' });
  await chat.status('waiting');
  return card;
}

/** A chat in a folder where the agent cannot start, and the file that keeps it from starting. */
async function brokenChat(daemon: Daemon, h: Harness): Promise<{ chat: Chat; breaker: string }> {
  const folder = daemon.folder(`broken-${h.agent}`);
  const breaker = join(daemon.userHome, folder, 'fail-start');
  writeFileSync(breaker, '');
  return { chat: await Chat.open(daemon, h.agent, folder), breaker };
}

for (const h of HARNESSES) {
  const { plain, command, long, crash, recall, level } = h.say;

  test.describe(h.agent, () => {
    // oxlint-disable-next-line no-empty-pattern -- Playwright requires the destructuring form
    test.beforeEach(({}, info) => {
      const reason = h.fixme?.[info.title];
      test.fixme(reason !== undefined, reason);
    });

    test('a plain turn', async ({ daemon }) => {
      const chat = await Chat.open(daemon, h.agent);
      const sent = await chat.send(plain);
      expect(await chat.turns(1)).toEqual(['completed']);
      await chat.settled('idle');
      expect(chat.story()).toEqual([plain, '(completed)']);
      expect(chat.of('user')).toMatchObject([{ id: sent, text: plain }]);
      // The answer came in pieces.
      expect(chat.lastText()).not.toBe('');
      expect(chat.deltas()).toBeGreaterThan(1);
      expect(chat.statuses()).toEqual(['idle', 'running', 'idle']);
      chat.close();
    });

    if (h.approvals) {
      test('an approval, allowed', async ({ daemon }) => {
        const chat = await Chat.open(daemon, h.agent);
        const card = await asked(chat, h);
        chat.tell('chat.permission', { itemId: card['id'], decision: 'allow' });
        expect(await chat.turns(1)).toEqual(['completed']);
        await chat.settled('idle');
        expect(chat.of('permission')).toMatchObject([{ id: card['id'], status: 'allowed' }]);
        expect(chat.of('tool')).toMatchObject([{ status: 'done' }]);
        expect(chat.statuses()).toEqual(['idle', 'running', 'waiting', 'running', 'idle']);
        chat.close();
      });

      test('an approval, denied', async ({ daemon }) => {
        const chat = await Chat.open(daemon, h.agent);
        const card = await asked(chat, h);
        chat.tell('chat.permission', { itemId: card['id'], decision: 'deny' });
        expect(await chat.turns(1)).toEqual(['completed']);
        await chat.settled('idle');
        expect(chat.of('permission')).toMatchObject([{ id: card['id'], status: 'denied' }]);
        expect(chat.of('tool')).toMatchObject([{ status: 'denied' }]);
        expect(chat.statuses()).toEqual(['idle', 'running', 'waiting', 'running', 'idle']);
        chat.close();
      });

      test('Stop while an approval is asked', async ({ daemon }) => {
        const chat = await Chat.open(daemon, h.agent);
        const card = await asked(chat, h);
        chat.tell('chat.interrupt');
        expect(await chat.turns(1)).toEqual(['interrupted']);
        await chat.settled('idle');
        expect(chat.of('permission')).toMatchObject([{ id: card['id'], status: 'cancelled' }]);
        expect(chat.statuses()).toEqual(['idle', 'running', 'waiting', 'idle']);
        chat.close();
      });

      test('archiving while an approval is asked', async ({ daemon }) => {
        const chat = await Chat.open(daemon, h.agent);
        const card = await asked(chat, h);
        await chat.archive();
        await chat.settled('idle');
        expect(chat.of('permission')).toMatchObject([{ id: card['id'], status: 'cancelled' }]);
        chat.close();
      });
    } else {
      test('no approvals: it runs the command without asking', async ({ daemon }) => {
        const chat = await Chat.open(daemon, h.agent);
        await chat.send(command);
        expect(await chat.turns(1)).toEqual(['completed']);
        await chat.settled('idle');
        expect(chat.of('permission')).toEqual([]);
        expect(chat.of('tool').length).toBeGreaterThan(0);
        expect(chat.statuses()).toEqual(['idle', 'running', 'idle']);
        chat.close();
      });
    }

    test('Stop in the middle of a turn', async ({ daemon }) => {
      const chat = await Chat.open(daemon, h.agent);
      await midTurn(chat, h);
      chat.tell('chat.interrupt');
      expect(await chat.turns(1)).toEqual(['interrupted']);
      await chat.settled('idle');
      expect(chat.story()).toEqual([long, '(interrupted)']);
      expect(chat.statuses()).toEqual(['idle', 'running', 'idle']);
      chat.close();
    });

    if (h.midTurn === 'at once') {
      test('a message sent mid-turn is taken at once, and answered after the turn', async ({ daemon }) => {
        const chat = await Chat.open(daemon, h.agent);
        await midTurn(chat, h);
        const second = await chat.send('and then this');
        // In the transcript while the first turn still runs: it never waits in the queue.
        await chat.item({ id: second, kind: 'user' });
        expect(chat.story()).toEqual([long, 'and then this']);
        expect(chat.info()['queued']).toBeUndefined();

        expect(await chat.turns(2)).toEqual(['completed', 'completed']);
        await chat.settled('idle');
        expect(chat.lastText()).toBe('You said: and then this');
        chat.close();
      });

      test('Stop stops the turn that runs: a message already taken is answered next', async ({ daemon }) => {
        const chat = await Chat.open(daemon, h.agent);
        await midTurn(chat, h);
        await chat.send('and then this');
        chat.tell('chat.interrupt');
        expect(await chat.turns(2)).toEqual(['interrupted', 'completed']);
        await chat.settled('idle');
        expect(chat.lastText()).toBe('You said: and then this');
        chat.close();
      });
    } else {
      test('a message sent mid-turn waits in the queue, where it can be taken back', async ({ daemon }) => {
        const chat = await Chat.open(daemon, h.agent);
        await midTurn(chat, h);
        const first = await chat.send('taken back');
        const second = await chat.send('and then this');
        await chat.queued([first, second]);
        // Not in the transcript while it waits.
        expect(chat.story()).toEqual([long]);
        chat.tell('chat.unqueue', { itemId: first });
        await chat.queued([second]);

        // It goes out by itself: when the turn has completed, or (between steps) in time to end it.
        expect(await chat.turns(2)).toEqual(['completed', 'completed']);
        await chat.settled('idle');
        expect(chat.story()).toEqual(
          h.midTurn === 'between steps'
            ? [long, 'and then this', '(completed)', '(completed)']
            : [long, '(completed)', 'and then this', '(completed)'],
        );
        expect(chat.lastText()).toBe('You said: and then this');
        chat.close();
      });

      test('after Stop the queue waits, and chat.sendQueued lets it go', async ({ daemon }) => {
        const chat = await Chat.open(daemon, h.agent);
        await midTurn(chat, h);
        const waiting = await chat.send('and then this');
        await chat.queued([waiting]);
        chat.tell('chat.interrupt');
        expect(await chat.turns(1)).toEqual(['interrupted']);
        await chat.status('idle');
        // Stop means stop: nothing starts by itself.
        await new Promise((r) => setTimeout(r, 1000));
        expect(chat.story()).toEqual([long, '(interrupted)']);
        await chat.queued([waiting]);

        chat.tell('chat.sendQueued');
        expect(await chat.turns(2)).toEqual(['interrupted', 'completed']);
        await chat.settled('idle');
        expect(chat.lastText()).toBe('You said: and then this');
        chat.close();
      });
    }

    test('chat.send repeated with the same key sends once', async ({ daemon }) => {
      const chat = await Chat.open(daemon, h.agent);
      const sent = await chat.send(plain, { key: 'k1' });
      expect(await chat.send(plain, { key: 'k1' })).toBe(sent);
      expect(await chat.turns(1)).toEqual(['completed']);
      await chat.settled('idle');
      expect(chat.story()).toEqual([plain, '(completed)']);
      chat.close();
    });

    test('the agent dies mid-turn: an error, and the next message brings it back', async ({ daemon }) => {
      const chat = await Chat.open(daemon, h.agent);
      await chat.turn(plain);
      await chat.settled('idle');
      expect(await chat.turn(crash)).toBe('error');
      await chat.settled('error');
      expect(chat.of('notice')).toMatchObject([{ level: 'error' }]);

      // In the same conversation: the agent knows what was said before.
      expect(await chat.turn(recall)).toBe('completed');
      await chat.settled('idle');
      expect(chat.lastText()).toContain(`"${plain}"`);
      expect(chat.statuses()).toEqual(['idle', 'running', 'idle', 'running', 'error', 'running', 'idle']);
      chat.close();
    });

    test('an agent that cannot start says why, and the next message tries again', async ({ daemon }) => {
      const { chat, breaker } = await brokenChat(daemon, h);
      // It is started with the chat, and again with the message.
      expect(await chat.turn(plain)).toBe('error');
      await chat.settled('error');
      // What it printed before it exited.
      expect(chat.of('notice')[0]).toMatchObject({
        level: 'error',
        text: expect.stringContaining('cannot start (scripted)'),
      });

      rmSync(breaker);
      expect(await chat.turn(plain)).toBe('completed');
      await chat.settled('idle');
      // One end for each message.
      expect(chat.story()).toEqual([plain, '(error)', plain, '(completed)']);
      chat.close();
    });

    test('a restart of the daemon: the transcript is intact and the conversation goes on', async ({
      daemon,
    }) => {
      const before = await Chat.open(daemon, h.agent);
      await before.turn(plain);
      const firstTurn = before.items();
      await midTurn(before, h);
      await daemon.restart();

      // Nothing runs any more, and nothing was lost.
      const chat = await before.reopen(daemon);
      await chat.settled('idle');
      expect(chat.items().slice(0, firstTurn.length)).toEqual(firstTurn);
      expect(chat.of('user').map((u) => u['text'])).toEqual([plain, long]);

      expect(await chat.turn(recall)).toBe('completed');
      await chat.settled('idle');
      expect(chat.lastText()).toContain(`"${plain}"`);
      chat.close();
    });

    test('a chat never messaged survives a restart of the daemon, and then works', async ({ daemon }) => {
      const before = await Chat.open(daemon, h.agent);
      await daemon.restart();
      const chat = await before.reopen(daemon);
      expect(await chat.turn(plain)).toBe('completed');
      await chat.settled('idle');
      expect(chat.of('notice')).toEqual([]);
      chat.close();
    });

    test('archiving mid-turn stops the agent; a message brings the chat back', async ({ daemon }) => {
      const chat = await Chat.open(daemon, h.agent);
      await chat.turn(plain);
      await midTurn(chat, h);
      expect(daemon.agentsIn(chat.folder)).toHaveLength(1);
      await chat.archive();
      await chat.settled('idle');
      expect(chat.info()['archived']).toBe(true);
      expect(daemon.agentsIn(chat.folder)).toEqual([]);

      expect(await chat.turn(recall)).toBe('completed');
      await chat.settled('idle');
      expect(chat.info()['archived']).toBeUndefined();
      expect(chat.lastText()).toContain(`"${plain}"`);
      chat.close();
    });

    test('a thinking level and a model: the session follows', async ({ daemon }) => {
      const chat = await Chat.open(daemon, h.agent);
      if (h.effort !== undefined) {
        chat.tell('chat.setEffort', { effort: h.effort });
        expect(await chat.turn(level)).toBe('completed');
        expect(chat.lastText()).toContain(`Thinking level: **${h.effort}**`);
        expect(chat.info()['effort']).toBe(h.effort);
      }
      chat.tell('chat.setModel', { model: h.model });
      expect(await chat.turn(plain)).toBe('completed');
      await chat.settled('idle');
      expect(chat.info()['model']).toBe(h.model);
      chat.close();
    });
  });
}
