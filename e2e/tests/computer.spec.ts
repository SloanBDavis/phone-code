/**
 * What this phone can use on this computer, with one harness not installed:
 * the harness picker and "This computer" say what is missing and what to run.
 * (Plain http is covered in webkit.spec.ts, which serves on the LAN address.)
 * And one installed while the daemon runs: `host.info` finds it without a restart.
 */
import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { REPO } from '../lib/daemon.ts';
import { expect, test } from '../lib/fixtures.ts';
import { record } from '../lib/json.ts';
import { openComputer, shot } from '../lib/ui.ts';
import { WsClient } from '../lib/ws.ts';

test.use({ daemonOptions: { env: { WANDR_CODEX_BIN: '/nonexistent/codex' } } });

test('an unavailable harness is dimmed with what to run on the computer', async ({ phone }) => {
  await phone.testId('composer-harness').click();
  const menu = phone.testId('harness-menu');
  const codex = menu.getByTestId('harness-codex');
  await expect(codex).toHaveClass(/dim/);
  await expect(codex).toContainText('npm i -g @openai/codex');
  // Ready ones come first.
  await expect(menu.getByRole('menuitem').first()).toHaveAttribute('data-testid', 'harness-claude');
  await shot(phone, 'harness-unavailable');
  await codex.click();
  const dialog = phone.testId('setup-dialog');
  await expect(dialog).toContainText('npm i -g @openai/codex');
  await phone.testId('setup-dialog-confirm').click();
  await expect(dialog).toBeHidden();
  // Still on a harness that works.
  await expect(phone.testId('composer-harness')).toHaveAttribute('data-harness', 'claude');

  await openComputer(phone);
  const agent = phone.page.locator('[data-testid="settings-agent"][data-agent="codex"]');
  await expect(agent).toContainText('Not set up');
  await expect(agent.getByTestId('setup-hint')).toContainText('npm i -g @openai/codex');
});

/** Whether a HostInfo says Codex can be used. */
function codexAvailable(host: unknown): unknown {
  const catalog: unknown = record(host)['agentCatalog'];
  const agents = Array.isArray(catalog) ? catalog.map(record) : [];
  return agents.find((a) => a['id'] === 'codex')?.['available'];
}

test('a harness installed while wandr runs shows up when a client asks again', async ({ daemon }) => {
  const codex = join(daemon.root, 'codex');
  const { ready } = await daemon.relaunch({ env: { WANDR_CODEX_BIN: codex } });
  await ready;
  const ws = await WsClient.connect(daemon, await daemon.pairToken());
  let calls = 0;
  const asked = async (): Promise<unknown> =>
    codexAvailable((await ws.rpc({ t: 'host.info', id: `host-${(calls += 1)}` }))['data']);
  expect(await asked()).toBe(false);

  symlinkSync(join(REPO, 'e2e/fakes/fake-codex.mjs'), codex);
  // The daemon looks again at most every ten seconds.
  await expect.poll(asked, { timeout: 30_000 }).toBe(true);
  ws.close();
  // From then on that is what a phone gets when it connects.
  const next = await WsClient.connect(daemon, await daemon.pairToken());
  expect(codexAvailable(next.frames.find((f) => f.t === 'ready')?.['host'])).toBe(true);
  next.close();
});
