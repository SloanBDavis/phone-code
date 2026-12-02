/**
 * Linked computers (machines/hub.ts), with two daemons: the one the phone
 * talks to (the hub) links the other from its pairing link. The other's chats
 * are listed on the hub as `<machine>~<id>`, a chat starts there from the hub,
 * and everything about it (subscribing, sending, approvals, images) goes
 * through the hub as if it were local.
 */
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { Chat } from '../lib/chat.ts';
import { Daemon, REPO } from '../lib/daemon.ts';
import { expect, test } from '../lib/fixtures.ts';
import { record } from '../lib/json.ts';
import { call, list, newChat as newChatOver } from '../lib/protocol.ts';
import { closeSidebar, currentId, newChat, openComputer, send, waitTurn } from '../lib/ui.ts';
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
  const remoteId = await newChatOver(ws, 'claude', folder, { machine: id });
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

test('in the app: link a computer from Settings, its chats in the sidebar, a chat started there', async ({
  phone,
}) => {
  const box = await otherComputer();
  const there = await Chat.open(box, 'claude', 'ui-there');
  expect(await there.turn('hello')).toBe('completed');
  const { pairUrl } = await box.newPairCode();

  await openComputer(phone);
  await phone.testId('machine-link').click();
  await phone.testId('link-dialog').locator('input').fill(pairUrl);
  await phone.testId('link-dialog').getByRole('button', { name: 'Link' }).click();
  await expect(phone.testId('machine-row')).toHaveCount(1);
  await expect(phone.testId('machine-status')).toHaveText('Connected');
  await phone.testId('computer-close').click();
  await expect(phone.testId('computer-sheet')).toHaveCount(0);
  await closeSidebar(phone);

  // Its chat, in the sidebar, with the computer's name.
  const row = phone.page.locator(`[data-testid="session-row"][data-session-id$="~${there.id}"]`);
  await expect(row).toHaveCount(1);
  await expect(row.getByTestId('session-machine')).toHaveText(/.+/);

  // A new chat there: pick the computer in the folder sheet (its home folder), send.
  await newChat(phone, 'claude', {});
  await phone.testId('composer-folder').click();
  const picker = phone.testId('folder-picker');
  await picker.locator('[data-testid="folder-machine"]:not([data-machine=""])').click();
  await expect(picker.locator('.crumb')).toHaveText('~');
  await picker.getByTestId('folder-choose').click();
  await expect(phone.testId('composer-folder')).toHaveAttribute('data-machine', /.+/);
  await send(phone, 'hello from the hub');
  await expect(phone.testId('chat-machine')).toBeVisible();
  const id = await currentId(phone);
  expect(id).toContain('~');
  await waitTurn(phone, 1);
});

/** `wandr mcp` for chat `chat` of `d`: wandr's tools for agents, spoken to as an agent would. */
function mcp(d: Daemon, chat: string) {
  const proc = spawn('bun', [join(REPO, 'packages/daemon/src/cli.ts'), 'mcp'], {
    env: { ...process.env, WANDR_HOME: d.home, WANDR_CHAT: chat },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const answers = new Map<number, Record<string, unknown>>();
  let buf = '';
  proc.stdout.on('data', (chunk: Buffer) => {
    buf += chunk.toString();
    for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
      const msg = record(JSON.parse(buf.slice(0, nl)));
      buf = buf.slice(nl + 1);
      answers.set(Number(msg['id']), msg);
    }
  });
  let next = 0;
  const ask = async (
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> => {
    next += 1;
    const id = next;
    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    await expect.poll(() => answers.has(id), { timeout: 100_000 }).toBe(true);
    return record(answers.get(id));
  };
  /** A tool's text answer. */
  const tool = async (name: string, args: Record<string, unknown>): Promise<string> => {
    const r = record((await ask('tools/call', { name, arguments: args }))['result']);
    return list(r['content'])
      .map((c) => String(c['text']))
      .join('\n');
  };
  return { ask, tool, close: () => proc.kill() };
}

test('an agent delegates through wandr mcp: to a chat here, and to one on a linked computer', async ({
  daemon,
}) => {
  const box = await otherComputer();
  const ws = await WsClient.connect(daemon, await daemon.pairToken());
  const { pairUrl } = await box.newPairCode();
  const linked = record(await call(ws, { t: 'machines.link', url: pairUrl }));

  const caller = await Chat.open(daemon, 'claude', 'delegator');
  const tools = mcp(daemon, caller.id);
  const init = record((await tools.ask('initialize', { protocolVersion: '2025-06-18' }))['result']);
  expect(record(init['serverInfo'])['name']).toBe('wandr');
  const names = list(record((await tools.ask('tools/list'))['result'])['tools']).map((t) => t['name']);
  expect(names).toEqual(['computers', 'delegate', 'wait']);
  expect(await tools.tool('computers', {})).toContain(`${String(linked['id'])}: ${String(linked['name'])}`);

  // Here: a chat of its own in the caller's folder, which answers.
  const started = await tools.tool('delegate', { task: 'hello' });
  const chat = /chat (\S+)\./.exec(started)?.[1] ?? '';
  expect(chat).not.toBe('');
  await expect.poll(() => listedIds(ws)).toContain(chat);
  const done = await tools.tool('wait', { chat, seconds: 60 });
  expect(done).toMatch(/^done\n\n.*fake Claude/s);

  // On the linked computer: through the hub, and its answer comes back.
  const far = await tools.tool('delegate', { task: 'hello', computer: String(linked['name']) });
  const farChat = /chat (\S+)\./.exec(far)?.[1] ?? '';
  expect(farChat.startsWith(`${String(linked['id'])}~`)).toBe(true);
  expect(await tools.tool('wait', { chat: farChat, seconds: 60 })).toMatch(/^done/);

  // Nonsense is said plainly.
  expect(await tools.tool('delegate', { task: 'x', computer: 'nowhere' })).toContain(
    'No linked computer "nowhere"',
  );
  tools.close();
  await call(ws, { t: 'machines.unlink', machine: String(linked['id']) });
  ws.close();
});

const listedIds = (ws: WsClient): unknown[] =>
  list(ws.frames.findLast((f) => f.t === 'sessions')?.['sessions']).map((s) => s['id']);
