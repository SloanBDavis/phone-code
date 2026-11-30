/**
 * Antigravity for real (see antigravity-real.spec.ts for how, and what it costs): a
 * message sent in the middle of a step. Skipped unless WANDR_REAL_AGY=1:
 *
 *   WANDR_REAL_AGY=1 bunx playwright test tests/antigravity-real-queue.spec.ts
 */
import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '../lib/fixtures.ts';
import { record } from '../lib/json.ts';
import { call, item, newChat } from '../lib/protocol.ts';
import { WsClient } from '../lib/ws.ts';

const REAL = process.env['WANDR_REAL_AGY'] === '1';
const AGY = [join(homedir(), '.local/bin/agy'), '/opt/homebrew/bin/agy', '/usr/local/bin/agy'].find(
  existsSync,
);
const WRAPPER = join(tmpdir(), 'wandr-real-agy.sh');
if (REAL && AGY) {
  writeFileSync(WRAPPER, `#!/bin/sh\nHOME=${JSON.stringify(homedir())} exec ${JSON.stringify(AGY)} "$@"\n`);
  chmodSync(WRAPPER, 0o755);
}

test.skip(!REAL || !AGY, 'set WANDR_REAL_AGY=1 with agy installed and signed in');
test.use({ daemonOptions: { env: { WANDR_ANTIGRAVITY_BIN: WRAPPER } } });
test.setTimeout(300_000);

test('a message sent while a command runs waits in the queue, goes out, and nothing fails', async ({
  daemon,
}) => {
  const ws = await WsClient.connect(daemon, await daemon.pairToken());
  const id = await newChat(ws, 'antigravity', daemon.project, { permissionMode: 'bypassPermissions' });
  ws.send({ t: 'sub', sessionId: id });
  await ws.waitFor((f) => f.t === 'chat.snapshot' && f['sessionId'] === id);
  const items = (): Array<Record<string, unknown>> => {
    const latest = new Map<string, Record<string, unknown>>();
    for (const f of ws.frames) if (f.t === 'chat.item') latest.set(String(item(f)['id']), item(f));
    return [...latest.values()];
  };
  const send = async (text: string): Promise<string> =>
    String(record(await call(ws, { t: 'chat.send', sessionId: id, text }))['itemId']);

  await send(
    'Run the shell command `sleep 25 && echo done-sleeping`, wait for it to finish, then tell me in one line what it printed.',
  );
  // The command runs: a tool call of its own is open.
  await ws.waitFor(
    (f) => f.t === 'chat.item' && item(f)['kind'] === 'tool' && item(f)['status'] === 'running',
    120_000,
  );
  const b = await send('One more thing: what is the capital of France? Answer in one word.');
  await ws.waitFor((f) => f.t === 'sessions' && JSON.stringify(f['sessions']).includes(b));

  // It goes out between two steps, and both turns end well.
  await ws.waitFor((f) => f.t === 'chat.item' && item(f)['id'] === b, 180_000);
  await expect
    .poll(() => items().filter((i) => i['kind'] === 'turn').length, { timeout: 240_000 })
    .toBeGreaterThanOrEqual(2);
  expect(items().filter((i) => i['kind'] === 'turn' && i['outcome'] === 'error')).toEqual([]);
  expect(JSON.stringify(items())).not.toContain('agent executor error');
  expect(JSON.stringify(items().filter((i) => i['kind'] === 'text'))).toContain('Paris');
  ws.close();
});
