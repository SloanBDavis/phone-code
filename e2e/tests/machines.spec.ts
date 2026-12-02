/**
 * Linked computers (machines/hub.ts), with two daemons: the one the phone
 * talks to (the hub) links the other from its pairing link. The other's chats
 * are listed on the hub as `<machine>~<id>`, a chat starts there from the hub,
 * and everything about it (subscribing, sending, approvals, images) goes
 * through the hub as if it were local.
 */
import { join } from 'node:path';
import { Chat } from '../lib/chat.ts';
import { Daemon, REPO } from '../lib/daemon.ts';
import { expect, test } from '../lib/fixtures.ts';
import { record } from '../lib/json.ts';
import { call, list, newChat } from '../lib/protocol.ts';
import { WsClient } from '../lib/ws.ts';

const ACP = join(REPO, 'e2e/fakes/fake-acp.mjs');
test.use({ daemonOptions: { env: { WANDR_GEMINI_BIN: ACP } } });

let other: Daemon | undefined;
test.afterAll(async () => {
  await other?.dispose();
});

/** The second computer, started once for this file. */
async function otherComputer(): Promise<Daemon> {
  other ??= await Daemon.start({ env: { WANDR_GEMINI_BIN: ACP } });
  return other;
}

test('link a computer, see its chats, start one there and talk to it through the hub', async ({ daemon }) => {
  const box = await otherComputer();
  // A chat that already runs on the other computer.
  const there = await Chat.open(box, 'claude', 'already-there');
  expect(await there.turn('hello')).toBe('completed');

  const ws = await WsClient.connect(daemon, await daemon.pairToken());
  const { pairUrl } = await box.newPairCode();
  const machine = record(await call(ws, { t: 'machines.link', url: pairUrl }));
  expect(machine).toMatchObject({ url: new URL(pairUrl).origin });
  const id = String(machine['id']);
  await expect
    .poll(async () => record(await call(ws, { t: 'host.info' }))['machines'])
    .toEqual([expect.objectContaining({ id, online: true })]);

  // Its chat is in the hub's list, marked with the computer.
  const listed = (): Array<Record<string, unknown>> => {
    return list(ws.frames.findLast((f) => f.t === 'sessions')?.['sessions']);
  };
  await expect.poll(() => listed().map((s) => s['id'])).toContain(`${id}~${there.id}`);
  expect(listed().find((s) => s['id'] === `${id}~${there.id}`)?.['machine']).toEqual({
    id,
    name: machine['name'],
  });

  // A chat started there from the hub: it runs on the other computer.
  const folder = box.folder('from-the-hub');
  const remoteId = await newChat(ws, 'claude', folder, { machine: id });
  expect(remoteId.startsWith(`${id}~`)).toBe(true);
  const ownId = remoteId.slice(id.length + 1);
  const direct = await WsClient.connect(box, await box.pairToken());
  const directList = (): unknown[] =>
    list(direct.frames.findLast((f) => f.t === 'sessions')?.['sessions']).map((s) => s['id']);
  await expect.poll(directList).toContain(ownId);

  // Subscribe and talk through the hub.
  ws.send({ t: 'sub', sessionId: remoteId });
  await ws.waitFor((f) => f.t === 'chat.snapshot' && f['sessionId'] === remoteId);
  const sent = record(await call(ws, { t: 'chat.send', sessionId: remoteId, text: 'hello' }));
  expect(typeof sent['itemId']).toBe('string');
  await ws.until(() =>
    ws.frames.some(
      (f) => f.t === 'chat.item' && f['sessionId'] === remoteId && record(f['item'])['kind'] === 'turn',
    ),
  );

  // Its folder listing, through the hub.
  const fs = record(await call(ws, { t: 'fs.list', path: folder, machine: id }));
  expect(String(fs['path'])).toBe(join(box.userHome, folder));

  // Unlinked: its chats leave the list.
  await call(ws, { t: 'machines.unlink', machine: id });
  await expect.poll(() => listed().some((s) => String(s['id']).startsWith(`${id}~`))).toBe(false);
  ws.close();
  direct.close();
});

test('a bad link is refused with a reason', async ({ daemon }) => {
  const ws = await WsClient.connect(daemon, await daemon.pairToken());
  const err = await call(ws, { t: 'machines.link', url: 'not a link' }).catch((e: unknown) => e);
  expect(String(err)).toContain('That is not a link');
  const box = await otherComputer();
  const wrong = await call(ws, { t: 'machines.link', url: `${box.url}/#/pair?c=WRONGCODE1` }).catch(
    (e: unknown) => e,
  );
  expect(String(wrong)).toContain('invalid or expired code');
  ws.close();
});
