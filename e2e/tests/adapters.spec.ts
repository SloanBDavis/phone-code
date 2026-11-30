/**
 * Protocol-level tests for the agent adapters, where the items themselves are what
 * matters: a chat that was archived before its first message, a diff whose lines look
 * like file headers, a message sent in the middle of a turn, and what archiving in the
 * middle of a turn leaves behind. Driven over a raw websocket against the scripted fakes.
 */
import { expect, test } from '../lib/fixtures.ts';
import type { Daemon } from '../lib/daemon.ts';
import { record } from '../lib/json.ts';
import { call, item, lastText, newChat, turn } from '../lib/protocol.ts';
import { WsClient } from '../lib/ws.ts';

async function connect(daemon: Daemon): Promise<WsClient> {
  return WsClient.connect(daemon, await daemon.pairToken());
}

/** Subscribes to a new chat with `agent` in its own folder. */
async function openChat(ws: WsClient, daemon: Daemon, agent: string, folder: string): Promise<string> {
  const id = await newChat(ws, agent, daemon.folder(folder));
  ws.send({ t: 'sub', sessionId: id });
  await ws.waitFor((f) => f.t === 'chat.snapshot' && f['sessionId'] === id);
  return id;
}

/** The first item of `sessionId` matching `pred`. */
async function waitItem(
  ws: WsClient,
  sessionId: string,
  pred: (i: Record<string, unknown>) => boolean,
): Promise<Record<string, unknown>> {
  return item(await ws.waitFor((f) => f.t === 'chat.item' && f['sessionId'] === sessionId && pred(item(f))));
}

for (const [agent, answer] of [
  ['claude', 'fake Claude'],
  ['codex', 'fake Codex'],
] as const) {
  test(`${agent}: a chat archived before its first message still takes one`, async ({ daemon }) => {
    const ws = await connect(daemon);
    // The agent has saved nothing for it yet (it does with the first message): there is nothing to resume.
    const id = await newChat(ws, agent, daemon.folder(`unsent-${agent}`));
    await call(ws, { t: 'session.archive', sessionId: id, archived: true });
    const items = await turn(ws, id, 'hello there');
    expect(lastText(items)).toContain(answer);
    expect(items.find((i) => i['kind'] === 'turn')).toMatchObject({ outcome: 'completed' });
    expect(items.filter((i) => i['kind'] === 'notice')).toEqual([]);
    ws.close();
  });
}

test('codex: a removed `-- comment` line stays in the diff and is counted', async ({ daemon }) => {
  const ws = await connect(daemon);
  const id = await openChat(ws, daemon, 'codex', 'sql');
  await call(ws, { t: 'chat.send', sessionId: id, text: 'tidy the sql comment' });
  const card = await waitItem(ws, id, (i) => i['kind'] === 'permission');
  // In a diff the removed comment reads like a file header ("--- drop the old index").
  expect(record(card['detail'])).toMatchObject({
    type: 'diff',
    path: 'query.sql',
    patch:
      '--- a/query.sql\n+++ b/query.sql\n@@ -1,2 +1,2 @@\n--- drop the old index\n+-- keep the new index\n DROP INDEX by_name;\n',
    added: 1,
    removed: 1,
  });
  ws.send({ t: 'chat.permission', sessionId: id, itemId: card['id'], decision: 'allow' });
  await waitItem(ws, id, (i) => i['kind'] === 'turn');
  ws.close();
});

test('codex: a message it refuses in the middle of a turn leaves that turn running', async ({ daemon }) => {
  const ws = await connect(daemon);
  const id = await openChat(ws, daemon, 'codex', 'mid-turn');
  await call(ws, { t: 'chat.send', sessionId: id, text: 'tell me something long' });
  await ws.waitFor((f) => f.t === 'chat.delta' && f['sessionId'] === id);
  await call(ws, { t: 'chat.send', sessionId: id, text: 'and one more thing' });
  // The first turn to end is the long answer, to its last word: not the refused message's.
  const first = await waitItem(ws, id, (i) => i['kind'] === 'turn');
  expect(first).toMatchObject({ outcome: 'completed' });
  const answer = ws.frames
    .filter((f) => f.t === 'chat.delta' && f['sessionId'] === id)
    .map((f) => String(f['text']))
    .join('');
  expect(answer).toContain('word100.');
  ws.close();
});

test('pi: archiving in the middle of a turn settles the open question and the streaming answer', async ({
  daemon,
}) => {
  const ws = await connect(daemon);
  const asking = await openChat(ws, daemon, 'pi', 'pi-asking');
  await call(ws, { t: 'chat.send', sessionId: asking, text: 'ask me something' });
  const question = await waitItem(ws, asking, (i) => i['kind'] === 'question' && i['status'] === 'pending');
  await call(ws, { t: 'session.archive', sessionId: asking, archived: true });
  await waitItem(ws, asking, (i) => i['id'] === question['id'] && i['status'] === 'cancelled');

  const writing = await openChat(ws, daemon, 'pi', 'pi-writing');
  await call(ws, { t: 'chat.send', sessionId: writing, text: 'give me a long answer' });
  const text = await waitItem(ws, writing, (i) => i['kind'] === 'text' && i['streaming'] === true);
  await ws.waitFor((f) => f.t === 'chat.delta' && f['sessionId'] === writing);
  await call(ws, { t: 'session.archive', sessionId: writing, archived: true });
  await waitItem(ws, writing, (i) => i['id'] === text['id'] && i['streaming'] === false);
  ws.close();
});
