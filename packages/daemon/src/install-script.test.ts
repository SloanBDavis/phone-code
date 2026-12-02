/**
 * install.sh --beta picks the highest version among the releases GitHub lists
 * (its newest_tag function, in awk). These run that function, taken from the
 * script itself, on lists of tags.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { newest } from './version.ts';

const script = readFileSync(join(import.meta.dir, '../../../install.sh'), 'utf8');
const fn = /^newest_tag\(\) \{\n[\s\S]*?\n\}\n/m.exec(script)?.[0];

function newestTag(tags: string[]): string {
  if (fn === undefined) throw new Error('newest_tag is not in install.sh');
  const r = Bun.spawnSync(['sh', '-c', `${fn}newest_tag`], { stdin: Buffer.from(tags.join('\n')) });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString().trim();
}

describe('install.sh newest_tag', () => {
  test('the highest version, not the first listed', () => {
    // A hotfix of the stable version, published after a beta of the next one.
    expect(newestTag(['v0.6.6', 'v0.7.0-beta.3', 'v0.6.5'])).toBe('v0.7.0-beta.3');
    expect(newestTag(['v0.7.0-beta.2', 'v0.7.0-beta.10', 'v0.7.0-beta.9'])).toBe('v0.7.0-beta.10');
    // A release is above its pre-releases.
    expect(newestTag(['v0.7.0-beta.10', 'v0.7.0', 'v0.7.0-rc.1'])).toBe('v0.7.0');
    // Numbers as numbers.
    expect(newestTag(['v0.9.0', 'v0.10.0', 'v0.8.12'])).toBe('v0.10.0');
  });

  test('skips what is not a version', () => {
    expect(newestTag(['nightly', 'v01.2.3', 'v1.2.3-beta.01', 'v1.2', 'v0.1.0'])).toBe('v0.1.0');
    expect(newestTag(['nightly'])).toBe('');
    expect(newestTag([])).toBe('');
  });

  test('orders like version.ts', () => {
    const tags = [
      'v0.6.5',
      'v0.7.0-alpha',
      'v0.7.0-beta',
      'v0.7.0-beta.2',
      'v0.7.0-beta.10',
      'v0.7.0-beta.10.1',
      'v0.7.0-rc.1',
      'v0.7.0',
      'v0.7.1',
      'v1.0.0',
    ];
    for (let i = 0; i < tags.length; i++) {
      for (let j = 0; j < tags.length; j++) {
        const pair = [tags[i] ?? '', tags[j] ?? ''];
        expect(newestTag(pair)).toBe(`v${newest(pair) ?? ''}`);
      }
    }
  });
});
