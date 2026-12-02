#!/usr/bin/env bun
/**
 * Writes a beta's version into packages/daemon/package.json before a release
 * build, so every binary (and the Mac app, through apple/scripts/package-mac.sh)
 * reports it:
 *
 *   bun scripts/stamp-version.ts 0.7.0-beta.3
 *
 * Only a pre-release of the version already there is written (0.7.0 →
 * 0.7.0-beta.3); the same version is left as it is; anything else fails, so a
 * stable tag that does not match package.json still stops the release.
 * Used by .github/workflows/release.yml; the change is never committed.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const want = process.argv[2]?.trim().replace(/^v/, '') ?? '';
const file = join(import.meta.dir, '..', 'packages', 'daemon', 'package.json');
const text = await readFile(file, 'utf8');
const pkg: unknown = JSON.parse(text);
const have = typeof pkg === 'object' && pkg !== null && 'version' in pkg ? String(pkg.version) : '';

if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(want)) {
  console.error(`stamp-version: "${want}" is not a version`);
  process.exit(1);
}
if (want === have) {
  console.log(`stamp-version: ${have} already`);
  process.exit(0);
}
if (!want.startsWith(`${have}-`)) {
  console.error(
    `stamp-version: ${want} is not ${have} or a pre-release of it (packages/daemon/package.json)`,
  );
  process.exit(1);
}
// Only the version line changes: the file keeps its formatting.
const next = text.replace(/("version":\s*")[^"]*(")/, `$1${want}$2`);
await writeFile(file, next);
console.log(`stamp-version: ${have} -> ${want}`);
