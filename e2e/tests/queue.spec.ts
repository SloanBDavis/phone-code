/**
 * The message queue (SessionInfo.queued), driven over the websocket: a message
 * sent while the agent cannot take one waits there, goes out when it can, and is
 * held after a turn that was stopped or failed. The agents are the scripted ACP
 * fake: as Gemini CLI (one prompt at a time) and as Antigravity (a prompt at any
 * time, but not in the middle of a step).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO } from '../lib/daemon.ts';
import { expect, test } from '../lib/fixtures.ts';
import { record } from '../lib/json.ts';
import { call, item, lastText, list, newChat, waitSession } from '../lib/protocol.ts';
import { WsClient } from '../lib/ws.ts';
import type { Daemon } from '../lib/daemon.ts';

const FAKE = join(REPO, 'e2e/fakes/fake-acp.mjs');
test.use({ daemonOptions: { env: { WANDR_GEMINI_BIN: FAKE, WANDR_ANTIGRAVITY_BIN: FAKE } } });

const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

type Item = Record<string, unknown>;

/** A subscribed chat with `agent`, and what a test asks of it. */
async function open(daemon: Daemon, agent: string, token?: string, sessionId?: string) {
  const ws = await WsClient.connect(daemon, token ?? (await daemon.pairToken()));
  const id = sessionId ?? (await newChat(ws, agent, daemon.project));
  ws.send({ t: 'sub', sessionId: id });
  await ws.waitFor((f) => f.t === 'chat.snapshot' && f['sessionId'] === id);
  /** The chat's items in the order they first came, each in its latest state. */
  const items = (): Item[] => {
    const latest = new Map<string, Item>();
    for (const f of ws.frames) {
      if (f.t === 'chat.snapshot' && f['sessionId'] === id)
        for (const it of list(f['items'])) latest.set(String(it['id']), it);
      if (f.t === 'chat.item' && f['sessionId'] === id) latest.set(String(item(f)['id']), item(f));
    }
    return [...latest.values()];
  };
  return {
    ws,
    id,
    items,
    send: async (text: string, extra: Record<string, unknown> = {}): Promise<string> =>
      String(record(await call(ws, { t: 'chat.send', sessionId: id, text, ...extra }))['itemId']),
    /** Waits until the session list shows exactly these messages queued. */
    queued: (ids: string[]) =>
      waitSession(ws, id, (s) => {
        const q = Array.isArray(s['queued']) ? s['queued'].map((m) => String(record(m)['id'])) : [];
        return q.join() === ids.join();
      }),
    /** Waits for `n` ended turns; their outcomes. */
    turns: async (n: number): Promise<unknown[]> => {
      await expect
        .poll(() => items().filter((i) => i['kind'] === 'turn').length, { timeout: 20_000 })
        .toBe(n);
      return items()
        .filter((i) => i['kind'] === 'turn')
        .map((i) => i['outcome']);
    },
    /** Waits until the agent is in the middle of a turn. */
    streaming: () => expect.poll(() => items().some((i) => i['kind'] === 'text')).toBe(true),
    kinds: (): string[] =>
      items()
        .filter((i) => i['kind'] === 'user' || i['kind'] === 'turn')
        .map((i) => (i['kind'] === 'user' ? String(i['text']) : `(${String(i['outcome'])})`)),
  };
}

test('a message sent during a turn waits in the queue and goes out when the turn ends', async ({
  daemon,
}) => {
  const chat = await open(daemon, 'gemini');
  await chat.send('a long answer please');
  await chat.streaming();

  const b = await chat.send('taken back', { key: 'k1' });
  // The same key again (a retry after a lost answer): the same message, not a second one.
  expect(await chat.send('taken back', { key: 'k1' })).toBe(b);
  const c = await chat.send('second');
  const info = await chat.queued([b, c]);
  expect(info['queued']).toEqual([
    { id: b, text: 'taken back' },
    { id: c, text: 'second' },
  ]);
  // Not in the transcript while it waits.
  expect(chat.kinds()).toEqual(['a long answer please']);

  chat.ws.send({ t: 'chat.unqueue', sessionId: chat.id, itemId: b });
  await chat.queued([c]);

  // It goes out by itself, and sits where its turn starts.
  expect(await chat.turns(2)).toEqual(['completed', 'completed']);
  await chat.queued([]);
  expect(chat.kinds()).toEqual(['a long answer please', '(completed)', 'second', '(completed)']);
  expect(chat.items().find((i) => i['id'] === c)).toMatchObject({ kind: 'user', text: 'second' });
  expect(lastText(chat.items())).toBe('You said: second');
  chat.ws.close();
});

test('after Stop the queue waits: for "send now", or for the next message', async ({ daemon }) => {
  const chat = await open(daemon, 'gemini');
  await chat.send('a long answer please');
  await chat.streaming();
  const b = await chat.send('first while busy');
  await chat.queued([b]);
  chat.ws.send({ t: 'chat.interrupt', sessionId: chat.id });
  expect(await chat.turns(1)).toEqual(['interrupted']);
  // One press was enough: nothing starts again.
  await new Promise((r) => setTimeout(r, 1000));
  const held = await chat.queued([b]);
  expect(held['status']).toBe('idle');
  expect(chat.kinds()).toEqual(['a long answer please', '(interrupted)']);

  chat.ws.send({ t: 'chat.sendQueued', sessionId: chat.id });
  expect(await chat.turns(2)).toEqual(['interrupted', 'completed']);
  await chat.queued([]);

  // Stopped again with a message waiting: the next message lets it go, and follows it.
  await chat.send('another long answer');
  await expect.poll(() => chat.items().filter((i) => i['kind'] === 'text').length).toBe(3);
  const c = await chat.send('second while busy');
  await chat.queued([c]);
  chat.ws.send({ t: 'chat.interrupt', sessionId: chat.id });
  await chat.turns(3);
  await chat.send('and a third');
  expect(await chat.turns(5)).toEqual(['interrupted', 'completed', 'interrupted', 'completed', 'completed']);
  expect(chat.kinds().slice(-4)).toEqual(['second while busy', '(completed)', 'and a third', '(completed)']);
  chat.ws.close();
});

test('a message sent right after Stop goes out once the turn has stopped', async ({ daemon }) => {
  const chat = await open(daemon, 'gemini');
  await chat.send('a long answer please');
  await chat.streaming();
  chat.ws.send({ t: 'chat.interrupt', sessionId: chat.id });
  await chat.send('do this instead');
  expect(await chat.turns(2)).toEqual(['interrupted', 'completed']);
  expect(lastText(chat.items())).toBe('You said: do this instead');
  chat.ws.close();
});

test('after a turn that failed the queue waits too', async ({ daemon }) => {
  const chat = await open(daemon, 'gemini');
  await chat.send('crash now');
  const b = await chat.send('are you back?');
  expect(await chat.turns(1)).toEqual(['error']);
  await new Promise((r) => setTimeout(r, 500));
  await chat.queued([b]);
  chat.ws.send({ t: 'chat.sendQueued', sessionId: chat.id });
  expect(await chat.turns(2)).toEqual(['error', 'completed']);
  expect(lastText(chat.items())).toBe('You said: are you back?');
  chat.ws.close();
});

test('the queue survives a restart of the daemon, attachments included, and waits', async ({ daemon }) => {
  const token = await daemon.pairToken();
  const before = await open(daemon, 'gemini', token);
  await before.send('a long answer please');
  await before.streaming();
  const b = await before.send('look at these', {
    attachments: [
      { mediaType: 'image/png', name: 'dot.png', data: PNG },
      { mediaType: 'text/plain', name: 'notes.txt', data: Buffer.from('walrus').toString('base64') },
    ],
  });
  await before.queued([b]);
  before.ws.close();
  await daemon.restart();

  const chat = await open(daemon, 'gemini', token, before.id);
  const info = await chat.queued([b]);
  expect(info['status']).toBe('idle');
  expect(list(info['queued'])[0]).toMatchObject({
    text: 'look at these',
    images: [{ mediaType: 'image/png', name: 'dot.png' }],
    files: [{ mediaType: 'text/plain', name: 'notes.txt' }],
  });
  await new Promise((r) => setTimeout(r, 500));
  expect(chat.items().some((i) => i['id'] === b)).toBe(false);

  chat.ws.send({ t: 'chat.sendQueued', sessionId: chat.id });
  await expect
    .poll(() => lastText(chat.items()), { timeout: 20_000 })
    .toContain('[with 1 image(s): image/png]');
  expect(lastText(chat.items())).toContain('walrus');
  expect(chat.items().find((i) => i['id'] === b)).toMatchObject({
    kind: 'user',
    images: [{ name: 'dot.png' }],
    attachments: [{ mediaType: 'text/plain', name: 'notes.txt' }],
  });
  chat.ws.close();
});

// The fake's turns die with "expected pending tool step ... got status DONE" when a prompt
// reaches it in the middle of a step: what Antigravity's are believed to have died of.
test('Antigravity: a message sent in the middle of a step waits, and goes out between two steps', async ({
  daemon,
}) => {
  const chat = await open(daemon, 'antigravity');
  await chat.send('keep checking the board');
  // Its wait has just begun: a tool call of its own is open.
  await chat.ws.waitFor(
    (f) => f.t === 'chat.item' && item(f)['kind'] === 'tool' && item(f)['status'] === 'running',
  );
  const b = await chat.send('are you there');
  await chat.ws.waitFor((f) => f.t === 'sessions' && JSON.stringify(f['sessions']).includes(b));

  // The wait ends, the message goes out and ends the turn; its own turn answers it.
  expect(await chat.turns(2)).toEqual(['completed', 'completed']);
  expect(chat.kinds()).toEqual(['keep checking the board', 'are you there', '(completed)', '(completed)']);
  expect(lastText(chat.items())).toBe('You said: are you there');
  const notices = chat.items().filter((i) => i['kind'] === 'notice');
  expect(notices).toEqual([]);
  expect(JSON.stringify(chat.items())).not.toContain('Done checking.');
  chat.ws.close();
});

test('Antigravity: a turn the next message ended is not a stop, even when the agent calls it cancelled', async ({
  daemon,
}) => {
  mkdirSync(join(daemon.root, 'fake-acp'), { recursive: true });
  writeFileSync(join(daemon.root, 'fake-acp', 'cancel-on-handover'), '');
  const chat = await open(daemon, 'antigravity');
  await chat.send('keep checking the board');
  await chat.ws.waitFor(
    (f) => f.t === 'chat.item' && item(f)['kind'] === 'tool' && item(f)['status'] === 'running',
  );
  // Two wait: the first ends the turn, the second must not be left paused by it.
  const b = await chat.send('are you there');
  const c = await chat.send('and now?');
  await chat.queued([b, c]);
  expect(await chat.turns(3)).toEqual(['completed', 'completed', 'completed']);
  expect(lastText(chat.items())).toBe('You said: and now?');
  await chat.queued([]);
  chat.ws.close();
});
