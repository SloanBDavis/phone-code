import { describe, expect, test } from 'bun:test';
import { defaultChannel, isNewer, isPrerelease, newestFor, parseVersion } from './version.ts';

describe('parseVersion', () => {
  test('releases and betas', () => {
    expect(parseVersion('0.6.5')).toEqual({ core: [0, 6, 5], pre: [] });
    expect(parseVersion('v0.7.0-beta.3')).toEqual({ core: [0, 7, 0], pre: ['beta', 3] });
  });
  test('anything else', () => {
    for (const v of ['', '1.2', '1.2.3.4', '01.2.3', '1.2.3-', '1.2.3-beta.01', '1.2.3+build', 'latest']) {
      expect(parseVersion(v)).toBeUndefined();
    }
  });
});

describe('isNewer', () => {
  const ordered = [
    '0.6.5',
    '0.7.0-alpha',
    '0.7.0-beta',
    '0.7.0-beta.2',
    '0.7.0-beta.10',
    '0.7.0-beta.10.1',
    '0.7.0-rc.1',
    '0.7.0',
    '0.7.1',
    '1.0.0',
  ];
  test('Semantic Versioning order', () => {
    ordered.forEach((a, i) => {
      ordered.forEach((b, j) => expect(isNewer(a, b)).toBe(i > j));
    });
  });
  test('never for something that is not a version', () => {
    expect(isNewer('latest', '0.6.5')).toBe(false);
    expect(isNewer('0.7.0', 'dev')).toBe(false);
  });
});

describe('newestFor', () => {
  const tags = ['v0.6.4', 'v0.7.0-beta.2', 'v0.6.5', 'v0.7.0-beta.10', 'nightly', 'v0.7.0-beta.9'];
  test('stable skips betas', () => {
    expect(newestFor('stable', tags)).toBe('0.6.5');
  });
  test('beta takes the newest of both', () => {
    expect(newestFor('beta', tags)).toBe('0.7.0-beta.10');
    expect(newestFor('beta', [...tags, 'v0.7.0'])).toBe('0.7.0');
  });
  test('nothing to offer', () => {
    expect(newestFor('stable', ['v0.7.0-beta.1'])).toBeUndefined();
    expect(newestFor('beta', [])).toBeUndefined();
  });
});

test('a beta build stays on beta unless told otherwise', () => {
  expect(defaultChannel('0.7.0-beta.4')).toBe('beta');
  expect(defaultChannel('0.6.5')).toBe('stable');
  expect(isPrerelease('0.7.0-beta.4')).toBe(true);
});
