/** A chat's transcript file (`<state>/transcripts/<id>.jsonl`): what is written to it, and when. */
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO } from '../lib/daemon.ts';
import { expect, test } from '../lib/fixtures.ts';
import { parse, record } from '../lib/json.ts';
import { list, newChat, turn } from '../lib/protocol.ts';
import { WsClient } from '../lib/ws.ts';

test.use({ daemonOptions: { env: { WANDR_GEMINI_BIN: join(REPO, 'e2e/fakes/fake-acp.mjs') } } });

const lines = (file: string): Array<Record<string, unknown>> =>
  readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => record(parse(l)));

test('a long answer is not rewritten in full every time it grows', async ({ daemon }) => {
  const ws = await WsClient.connect(daemon, await daemon.pairToken());
  const id = await newChat(ws, 'gemini', daemon.project);
  const file = join(daemon.home, 'transcripts', `${id}.jsonl`);
  // About five seconds of streaming.
  await turn(ws, id, 'a long answer please');
  await expect.poll(() => lines(file).some((l) => l['kind'] === 'turn')).toBe(true);
  const answer = lines(file).filter((l) => l['kind'] === 'text');
  // A few states on the way, and the final one.
  expect(answer.length).toBeLessThanOrEqual(4);
  expect(answer.at(-1)).toMatchObject({ streaming: false, text: expect.stringContaining('word100.') });
  ws.close();
});

test('a line torn by a crash costs only itself: what is written next is kept', async ({ daemon }) => {
  const token = await daemon.pairToken();
  const ws = await WsClient.connect(daemon, token);
  const id = await newChat(ws, 'gemini', daemon.project);
  const file = join(daemon.home, 'transcripts', `${id}.jsonl`);
  await turn(ws, id, 'hello');
  await expect.poll(() => existsSync(file) && lines(file).some((l) => l['kind'] === 'turn')).toBe(true);
  await daemon.kill();
  appendFileSync(file, '{"id":"torn","kind":"text","te');
  await daemon.restart();

  const again = await WsClient.connect(daemon, token);
  await turn(again, id, 'second message');
  again.close();
  await daemon.restart();
  const after = await WsClient.connect(daemon, token);
  after.send({ t: 'sub', sessionId: id });
  const snapshot = await after.waitFor((f) => f.t === 'chat.snapshot' && f['sessionId'] === id);
  const said = list(snapshot['items'])
    .filter((i) => i['kind'] === 'user')
    .map((i) => i['text']);
  expect(said).toEqual(['hello', 'second message']);
  after.close();
});
