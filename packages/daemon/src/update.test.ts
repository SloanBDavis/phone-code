import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadState } from './update.ts';

const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

function home(): string {
  const h = mkdtempSync(join(tmpdir(), 'wandr-update-'));
  homes.push(h);
  return h;
}

const saved = (h: string): unknown => JSON.parse(readFileSync(join(h, 'update.json'), 'utf8'));

test('a beta saves its channel, so the stable version it updates to stays on beta', async () => {
  const h = home();
  expect((await loadState(h, '0.7.0-beta.3')).channel).toBe('beta');
  expect(saved(h)).toMatchObject({ channel: 'beta' });
  // Updated to the stable release: still on beta.
  expect((await loadState(h, '0.7.0')).channel).toBe('beta');
});

test('a stable version saves nothing, and a channel someone chose is kept', async () => {
  const h = home();
  expect((await loadState(h, '0.6.5')).channel).toBeUndefined();
  expect(() => saved(h)).toThrow();
  writeFileSync(join(h, 'update.json'), JSON.stringify({ channel: 'stable' }));
  expect((await loadState(h, '0.7.0-beta.3')).channel).toBe('stable');
});
