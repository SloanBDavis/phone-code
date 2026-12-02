/**
 * Release versions and the two update channels.
 *
 * Stable releases are `X.Y.Z`. Beta releases are `X.Y.Z-beta.N`, built from the
 * `beta` branch (see .github/workflows/release.yml) and marked as pre-releases
 * on GitHub. Ordering is Semantic Versioning's: `0.7.0-beta.2` < `0.7.0-beta.10`
 * < `0.7.0`, so a beta of the next version sorts above the stable release it
 * follows and below the stable release it turns into.
 */

/** Which releases a copy of wandr is offered: stable ones only, or betas as well. */
export type Channel = 'stable' | 'beta';

export const isChannel = (v: unknown): v is Channel => v === 'stable' || v === 'beta';

export interface Version {
  core: [number, number, number];
  /** The pre-release identifiers (`beta.3` is `['beta', 3]`); empty for a release. */
  pre: Array<string | number>;
}

const NUM = /^(0|[1-9]\d*)$/;
const IDENT = /^[0-9A-Za-z-]+$/;

/** `1.2.3`, `v1.2.3` or `1.2.3-beta.4`; `undefined` for anything else (build metadata included). */
export function parseVersion(v: string): Version | undefined {
  const m = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?$/.exec(v.trim());
  if (m === null) return undefined;
  const pre: Array<string | number> = [];
  if (m[4] !== undefined) {
    for (const part of m[4].split('.')) {
      if (!IDENT.test(part)) return undefined;
      // A numeric identifier has no leading zeros (Semantic Versioning, item 9).
      if (/^\d+$/.test(part)) {
        if (!NUM.test(part)) return undefined;
        pre.push(Number(part));
      } else {
        pre.push(part);
      }
    }
  }
  return { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre };
}

export const isPrerelease = (v: string): boolean => (parseVersion(v)?.pre.length ?? 0) > 0;

/** Negative, zero or positive as `a` is older than, the same as or newer than `b`. */
export function compareVersions(a: Version, b: Version): number {
  for (let i = 0; i < 3; i++) {
    const d = (a.core[i] ?? 0) - (b.core[i] ?? 0);
    if (d !== 0) return d;
  }
  // A release is newer than any of its pre-releases.
  if (a.pre.length === 0 || b.pre.length === 0) return b.pre.length - a.pre.length;
  for (let i = 0; i < Math.min(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === y || x === undefined || y === undefined) continue;
    // Numbers sort below words; numbers by value, words by ASCII.
    if (typeof x === 'number' && typeof y === 'number') return x - y;
    if (typeof x === 'number') return -1;
    if (typeof y === 'number') return 1;
    return x < y ? -1 : 1;
  }
  return a.pre.length - b.pre.length;
}

export function isNewer(candidate: string, current: string): boolean {
  const a = parseVersion(candidate);
  const b = parseVersion(current);
  return a !== undefined && b !== undefined && compareVersions(a, b) > 0;
}

/**
 * The newest of `tags` that `channel` is offered: a stable channel only takes
 * releases, a beta channel takes both. Tags that are not versions are skipped.
 * Returns the version without its `v`.
 */
export function newestFor(channel: Channel, tags: readonly string[]): string | undefined {
  let best: { text: string; v: Version } | undefined;
  for (const tag of tags) {
    const v = parseVersion(tag);
    if (v === undefined || (channel === 'stable' && v.pre.length > 0)) continue;
    if (best === undefined || compareVersions(v, best.v) > 0)
      best = { text: tag.trim().replace(/^v/, ''), v };
  }
  return best?.text;
}

/** The channel a copy is on when nobody chose one: the one its own version came from. */
export const defaultChannel = (current: string): Channel => (isPrerelease(current) ? 'beta' : 'stable');
