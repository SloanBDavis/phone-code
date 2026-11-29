/**
 * wandr was called phone-code before 0.6.0, with its state in ~/.phonecode.
 * The first run moves it to ~/.wandr (packages/daemon/src/legacy.ts), so paired
 * phones carry on; never while the old daemon still runs from it.
 *
 * Each case copies the running daemon's state into a HOME of its own as
 * `.phonecode`, and runs the CLI there without WANDR_HOME.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Daemon } from '../lib/daemon.ts';
import { expect, test } from '../lib/fixtures.ts';

function oldHome(daemon: Daemon): { home: string; old: string } {
  const home = mkdtempSync(join(daemon.root, 'rename-'));
  const old = join(home, '.phonecode');
  cpSync(daemon.home, old, { recursive: true });
  return { home, old };
}

test('the first run moves ~/.phonecode to ~/.wandr, devices and all', async ({ daemon }) => {
  await daemon.pairDevice();
  const [device] = await daemon.devices();
  // Stopping writes devices.json out.
  await daemon.restart();
  const { home, old } = oldHome(daemon);
  // No old daemon running from it.
  rmSync(join(old, 'control.json'), { force: true });

  const r = await daemon.cliWith({ HOME: home, WANDR_HOME: '' }, 'devices');
  expect(r.code, r.out).toBe(0);
  expect(r.out).toContain('moved from ~/.phonecode to ~/.wandr');
  expect(r.out).toContain(device?.id ?? 'no device');
  expect(existsSync(old)).toBe(false);
  expect(existsSync(join(home, '.wandr', 'devices.json'))).toBe(true);

  // Only once.
  const again = await daemon.cliWith({ HOME: home, WANDR_HOME: '' }, 'devices');
  expect(again.out).not.toContain('~/.phonecode');
});

test('a phone-code still running from ~/.phonecode is not moved from under it', async ({ daemon }) => {
  // The copied control.json names the fixture's daemon: a live pid, as the old daemon's would be.
  const { home, old } = oldHome(daemon);

  const r = await daemon.cliWith({ HOME: home, WANDR_HOME: '' }, 'devices');
  expect(r.code, r.out).toBe(1);
  expect(r.out).toMatch(/still running \(pid \d+\)/);
  expect(existsSync(old)).toBe(true);
  expect(existsSync(join(home, '.wandr'))).toBe(false);
});

test("the Mac app's case: WANDR_HOME is ~/.wandr, already made, with only its log in it", async ({
  daemon,
}) => {
  await daemon.pairDevice();
  const [device] = await daemon.devices();
  await daemon.restart();
  const { home, old } = oldHome(daemon);
  rmSync(join(old, 'control.json'), { force: true });
  const to = join(home, '.wandr');
  mkdirSync(join(to, 'transcripts'), { recursive: true });
  writeFileSync(join(to, 'daemon.log'), 'the app has this open\n');
  writeFileSync(join(to, 'sessions.json'), JSON.stringify({ v: 1, sessions: [] }));

  const r = await daemon.cliWith({ HOME: home, WANDR_HOME: to }, 'devices');
  expect(r.code, r.out).toBe(0);
  expect(r.out).toContain('moved from ~/.phonecode to ~/.wandr');
  expect(r.out).toContain(device?.id ?? 'no device');
  expect(existsSync(old)).toBe(false);
  expect(readFileSync(join(to, 'daemon.log'), 'utf8')).toBe('the app has this open\n');
});

test('a ~/.wandr that already has chats is left alone, and so is ~/.phonecode', async ({ daemon }) => {
  const { home, old } = oldHome(daemon);
  rmSync(join(old, 'control.json'), { force: true });
  const to = join(home, '.wandr');
  mkdirSync(join(to, 'transcripts'), { recursive: true });
  writeFileSync(join(to, 'transcripts', 'mine.jsonl'), '{}\n');

  const r = await daemon.cliWith({ HOME: home, WANDR_HOME: '' }, 'devices');
  expect(r.code, r.out).toBe(0);
  expect(r.out).not.toContain('moved');
  expect(existsSync(old)).toBe(true);
  expect(existsSync(join(to, 'transcripts', 'mine.jsonl'))).toBe(true);
});

test('WANDR_HOME somewhere else: ~/.phonecode is not touched', async ({ daemon }) => {
  const { home, old } = oldHome(daemon);
  rmSync(join(old, 'control.json'), { force: true });
  const r = await daemon.cliWith({ HOME: home, WANDR_HOME: join(home, 'elsewhere') }, 'devices');
  expect(r.code, r.out).toBe(0);
  expect(existsSync(old)).toBe(true);
  expect(existsSync(join(home, '.wandr'))).toBe(false);
});
