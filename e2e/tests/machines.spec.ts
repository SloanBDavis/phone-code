/**
 * Linked computers (machines/hub.ts), with two daemons: the one the phone
 * talks to (the hub) links the other from its pairing link. The other's chats
 * are listed on the hub as `<machine>~<id>`, a chat starts there from the hub,
 * and everything about it (subscribing, sending, approvals, images) goes
 * through the hub as if it were local.
 */
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Chat } from '../lib/chat.ts';
import { Daemon, REPO } from '../lib/daemon.ts';
import { expect, test } from '../lib/fixtures.ts';
import { isRecord, record } from '../lib/json.ts';
import { call, callFails, item, list, newChat as newChatOver } from '../lib/protocol.ts';
import {
  closeSidebar,
  currentId,
  newChat,
  openComputer,
  pickHarness,
  send,
  startNewChat,
  waitTurn,
} from '../lib/ui.ts';
import { tokenWorks, WsClient } from '../lib/ws.ts';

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

  // What can be resumed there names its chats as they are listed here.
  const resumable = list(await call(ws, { t: 'history.list', agent: 'claude', machine: id }));
  expect(resumable.map((r) => r['sessionId'])).toContain(`${id}~${there.id}`);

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
  // Plain http only to this same computer: anywhere else the token would cross the network in the clear.
  for (const url of ['http://192.168.1.20:7777/#/pair?c=X', 'http://box.local/#/pair?c=X']) {
    expect(await callFails(ws, { t: 'machines.link', url })).toContain('only an https link');
  }
  expect(await callFails(ws, { t: 'machines.link', url: 'ftp://box.example/#/pair?c=X' })).toContain(
    'Only http(s)',
  );
  expect(await callFails(ws, { t: 'machines.link', url: 'https://box.example/#/pair' })).toContain(
    'no pairing code',
  );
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
  // The computer's name starts its subtitle.
  await expect(row.locator('.sb-sub').getByTestId('session-machine')).toHaveText(/.+/);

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
  // Its computer says whether its folder is a repository (it is not): no Changes, and no
  // previews, which are of this computer's servers.
  await phone.testId('chat-title').click();
  await expect(phone.testId('menu-rename')).toBeVisible();
  await expect(phone.testId('menu-changes')).toHaveCount(0);
  await expect(phone.testId('menu-preview-port')).toHaveCount(0);
  await phone.page.keyboard.press('Escape');

  // A terminal there offers no previews either.
  await startNewChat(phone);
  await expect(phone.testId('composer-folder')).toHaveAttribute('data-machine', /.+/);
  await pickHarness(phone, 'terminal');
  await expect(phone.testId('screen-terminal')).toBeVisible();
  await phone.testId('term-title').click();
  await expect(phone.page.getByRole('menuitem', { name: 'Rename' })).toBeVisible();
  await expect(phone.testId('menu-preview-port')).toHaveCount(0);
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
  // The client's protocol version when wandr speaks it, else wandr's newest.
  const version = async (asked: string): Promise<unknown> =>
    record((await tools.ask('initialize', { protocolVersion: asked }))['result'])['protocolVersion'];
  expect(init['protocolVersion']).toBe('2025-06-18');
  expect(await version('2024-11-05')).toBe('2024-11-05');
  expect(await version('2025-03-26')).toBe('2025-03-26');
  expect(await version('2099-01-01')).toBe('2025-06-18');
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

/** Links `to` from `ws`'s daemon; its machine id there. */
async function linkFrom(ws: WsClient, to: Daemon): Promise<string> {
  const { pairUrl } = await to.newPairCode();
  return String(record(await call(ws, { t: 'machines.link', url: pairUrl }))['id']);
}

/** The links a daemon keeps (links.json). */
function linksOf(d: Daemon): Array<Record<string, unknown>> {
  return list(record(JSON.parse(readFileSync(join(d.home, 'links.json'), 'utf8')))['links']);
}

const sessionFrames = (ws: WsClient): number => ws.frames.filter((f) => f.t === 'sessions').length;

/** The same address by its other loopback name (localhost and 127.0.0.1). */
const otherName = (url: string): string =>
  url.includes('//localhost')
    ? url.replace('//localhost', '//127.0.0.1')
    : url.replace('//127.0.0.1', '//localhost');

test('two computers linked both ways do not echo their lists; a link back to itself is refused', async ({
  daemon,
}) => {
  const box = await otherComputer();
  const ws = await WsClient.connect(daemon, await daemon.pairToken());
  const back = await WsClient.connect(box, await box.pairToken());
  const there = await linkFrom(ws, box);
  const here = await linkFrom(back, daemon);
  await expect
    .poll(async () => list(record(await call(back, { t: 'host.info' }))['machines']).map((m) => m['online']))
    .toEqual([true]);
  await new Promise((r) => setTimeout(r, 500));
  const before = sessionFrames(ws);
  await new Promise((r) => setTimeout(r, 2000));
  // Idle: nothing changed, so (next to) nothing is sent; it used to be tens of thousands a second.
  expect(sessionFrames(ws) - before).toBeLessThan(5);
  // Each lists the other's own chats, not its own back through the other.
  const chat = await Chat.open(box, 'claude', 'both-ways');
  await expect.poll(() => listedIds(ws)).toContain(`${there}~${chat.id}`);
  expect(listedIds(back)).not.toContain(`${here}~${there}~${chat.id}`);
  chat.close();

  // The same daemon under another name (127.0.0.1 for localhost): known by its instance id.
  const { pairUrl } = await daemon.newPairCode();
  const self = otherName(pairUrl);
  expect(self).not.toBe(pairUrl);
  expect(await callFails(ws, { t: 'machines.link', url: self })).toContain('That is this computer');
  // The other computer under another name: already linked.
  const { pairUrl: again } = await box.newPairCode();
  expect(await callFails(ws, { t: 'machines.link', url: otherName(again) })).toContain('already linked');

  await call(back, { t: 'machines.unlink', machine: here });
  await call(ws, { t: 'machines.unlink', machine: there });
  ws.close();
  back.close();
});

test('linking again signs out the old token; unlinking an offline computer says how to revoke it there', async ({
  daemon,
}) => {
  const box = await otherComputer();
  const ws = await WsClient.connect(daemon, await daemon.pairToken());
  const id = await linkFrom(ws, box);
  const first = String(linksOf(daemon).find((l) => l['id'] === id)?.['token']);
  expect(await linkFrom(ws, box)).toBe(id);
  const second = String(linksOf(daemon).find((l) => l['id'] === id)?.['token']);
  expect(second).not.toBe(first);
  expect(await tokenWorks(box, first)).toBe(false);
  expect(await tokenWorks(box, second)).toBe(true);
  expect((await box.devices()).filter((d) => d.name.startsWith('wandr on'))).toHaveLength(1);

  // Unlinked while it is off: forgotten here, and the CLI says plainly that it is still signed in there.
  await box.stop();
  try {
    const out = await daemon.cli('unlink', id);
    expect(out.code).toBe(1);
    expect(out.out).toContain('could not be signed out');
    expect(out.out).toMatch(/wandr revoke \S+/);
    expect(linksOf(daemon).some((l) => l['id'] === id)).toBe(false);
  } finally {
    await box.restart();
  }
  expect(await tokenWorks(box, second)).toBe(true);
  // Reachable: signed out there.
  const again = await linkFrom(ws, box);
  const token = String(linksOf(daemon).find((l) => l['id'] === again)?.['token']);
  expect(record(await call(ws, { t: 'machines.unlink', machine: again }))).toEqual({ signedOut: true });
  expect(await tokenWorks(box, token)).toBe(false);
  ws.close();
});

test('a computer that stops accepting this one is not asked again until it is linked again', async ({
  daemon,
}) => {
  const box = await otherComputer();
  const ws = await WsClient.connect(daemon, await daemon.pairToken());
  const id = await linkFrom(ws, box);
  const machine = async (): Promise<Record<string, unknown>> =>
    list(record(await call(ws, { t: 'host.info' }))['machines']).find((m) => m['id'] === id) ?? {};
  await expect.poll(async () => (await machine())['online']).toBe(true);

  // Revoked there: the socket closes with 4401, which says the token will never work again.
  const device = String(linksOf(daemon).find((l) => l['id'] === id)?.['deviceId']);
  expect((await box.cli('revoke', device)).code).toBe(0);
  await expect
    .poll(async () => (await machine())['error'])
    .toBe('no longer accepting this computer: link it again');
  expect((await machine())['online']).toBe(false);
  expect(daemon.output).toContain('no longer accepts this computer; not retrying until it is linked again');

  // Linked again: the same computer, connected.
  expect(await linkFrom(ws, box)).toBe(id);
  await expect.poll(async () => (await machine())['online']).toBe(true);
  await call(ws, { t: 'machines.unlink', machine: id });
  ws.close();
});

test("subscriptions to a linked computer's chats outlive a local delete and the computer's restart", async ({
  daemon,
}) => {
  const box = await otherComputer();
  const ws = await WsClient.connect(daemon, await daemon.pairToken());
  const id = await linkFrom(ws, box);
  const params = { kind: 'terminal', cwd: box.project, machine: id };
  const term = String(record(await call(ws, { t: 'session.create', params }))['id']);
  ws.send({ t: 'sub', sessionId: term });
  await ws.waitFor((f) => f.t === 'term.snapshot' && f['sessionId'] === term);
  // A local session deleted: the subscription there stays.
  const local = record(
    await call(ws, { t: 'session.create', params: { kind: 'terminal', cwd: daemon.project } }),
  );
  await call(ws, { t: 'session.delete', sessionId: String(local['id']) });
  const from = ws.frames.length;
  await box.restart();
  // Back: subscribed again, with a fresh snapshot.
  await ws.until(
    () => ws.frames.slice(from).some((f) => f.t === 'term.snapshot' && f['sessionId'] === term),
    30_000,
  );
  await call(ws, { t: 'machines.unlink', machine: id });
  ws.close();
});

test("a side chat of a linked computer's chat starts there", async ({ daemon }) => {
  const box = await otherComputer();
  const ws = await WsClient.connect(daemon, await daemon.pairToken());
  const id = await linkFrom(ws, box);
  const there = await Chat.open(box, 'claude', 'side-there');
  expect(await there.turn('hello')).toBe('completed');
  const parent = `${id}~${there.id}`;
  const side = record(await call(ws, { t: 'session.create', params: { kind: 'agent', forkOf: parent } }));
  expect(String(side['id']).startsWith(`${id}~`)).toBe(true);
  expect(side['parentId']).toBe(parent);
  there.close();
  await call(ws, { t: 'machines.unlink', machine: id });
  ws.close();
});

test("one background task of a linked computer's chat stops alone, through the hub", async ({ daemon }) => {
  const box = await otherComputer();
  const ws = await WsClient.connect(daemon, await daemon.pairToken());
  const id = await linkFrom(ws, box);
  const remoteId = await newChatOver(ws, 'claude', box.folder('stop-there'), { machine: id });
  ws.send({ t: 'sub', sessionId: remoteId });
  await ws.waitFor((f) => f.t === 'chat.snapshot' && f['sessionId'] === remoteId);
  await call(ws, { t: 'chat.send', sessionId: remoteId, text: 'helpers at work' });
  /** The latest state of the tool call whose input has this description. */
  const tool = (description: string): Record<string, unknown> | undefined =>
    ws.frames
      .filter((f) => f.t === 'chat.item' && f['sessionId'] === remoteId)
      .map(item)
      .findLast(
        (i) => i['kind'] === 'tool' && isRecord(i['input']) && i['input']['description'] === description,
      );
  await ws.until(() => tool('Watch the logs')?.['stoppable'] === true, 15_000);
  await ws.until(() => tool('Watch the sources')?.['stoppable'] === true, 15_000);

  expect(await callFails(ws, { t: 'chat.stopTask', sessionId: remoteId, itemId: 'nothing-here' })).toContain(
    'It is not running.',
  );
  const agent = String(tool('Watch the logs')?.['id']);
  await call(ws, { t: 'chat.stopTask', sessionId: remoteId, itemId: agent });
  await ws.until(() => tool('Watch the logs')?.['status'] === 'done', 15_000);
  // The command was not touched.
  expect(tool('Watch the sources')?.['status']).toBe('running');
  await call(ws, {
    t: 'chat.stopTask',
    sessionId: remoteId,
    itemId: String(tool('Watch the sources')?.['id']),
  });
  await ws.until(() => tool('Watch the sources')?.['status'] === 'done', 15_000);
  await call(ws, { t: 'machines.unlink', machine: id });
  ws.close();
});

/** Delegates with `tools`; the new chat's id. */
async function delegated(tools: ReturnType<typeof mcp>, args: Record<string, unknown>): Promise<string> {
  const r = await tools.tool('delegate', args);
  const chat = /chat (\S+)\./.exec(r)?.[1];
  if (chat === undefined) throw new Error(r);
  return chat;
}

test('delegated chats: failures end, waiting for the user waits, depth and fan-out are bounded', async ({
  daemon,
}) => {
  test.setTimeout(120_000);
  const caller = await Chat.open(daemon, 'claude', 'delegate-limits');
  const tools = mcp(daemon, caller.id);

  // An agent that cannot start: failed, not running for ever.
  const broken = daemon.folder('cannot-start');
  writeFileSync(join(daemon.userHome, broken, 'fail-start'), '');
  const dead = await delegated(tools, { task: 'hello', folder: join(daemon.userHome, broken) });
  expect(await tools.tool('wait', { chat: dead, seconds: 30 })).toMatch(/^failed/);

  // Waiting for an approval: wait waits its time, then says so.
  const asks = await delegated(tools, { task: 'run tests' });
  const t0 = Date.now();
  expect(await tools.tool('wait', { chat: asks, seconds: 3 })).toMatch(/^needs-you/);
  expect(Date.now() - t0).toBeGreaterThanOrEqual(2500);
  // Seconds out of range are clamped, not an error.
  expect(await tools.tool('wait', { chat: asks, seconds: -5 })).toMatch(/^needs-you/);

  // Two levels down, and no further.
  const child = await delegated(tools, { task: 'hello' });
  const childTools = mcp(daemon, child);
  const grandchild = await delegated(childTools, { task: 'hello' });
  const grandTools = mcp(daemon, grandchild);
  expect(await grandTools.tool('delegate', { task: 'hello' })).toContain('cannot delegate further');
  childTools.close();
  grandTools.close();

  // At most six at work at a time for one chat.
  const fan = await Chat.open(daemon, 'claude', 'delegate-fan');
  const fanTools = mcp(daemon, fan.id);
  for (let i = 0; i < 6; i++) {
    // oxlint-disable-next-line no-await-in-loop -- one after another, as an agent would
    await delegated(fanTools, { task: 'long' });
  }
  expect(await fanTools.tool('delegate', { task: 'long' })).toContain('still at work');
  fanTools.close();
  tools.close();
  caller.close();
  fan.close();
});

test("a delegated chat on a computer that went offline is 'offline', not running for ever", async ({
  daemon,
}) => {
  test.setTimeout(90_000);
  const box = await otherComputer();
  const ws = await WsClient.connect(daemon, await daemon.pairToken());
  const id = await linkFrom(ws, box);
  const caller = await Chat.open(daemon, 'claude', 'delegate-offline');
  const tools = mcp(daemon, caller.id);
  const chat = await delegated(tools, { task: 'long', computer: id });
  expect(chat.startsWith(`${id}~`)).toBe(true);
  await box.stop();
  try {
    expect(await tools.tool('wait', { chat, seconds: 2 })).toMatch(/^offline/);
  } finally {
    await box.restart();
  }
  tools.close();
  caller.close();
  await call(ws, { t: 'machines.unlink', machine: id });
  ws.close();
});
