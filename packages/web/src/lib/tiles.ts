import { signal } from '@preact/signals';
import { isRecord, isString } from './guards';

/**
 * Where the main area's panes sit when there are several (tiles): a split
 * tree, as the user made it. A leaf is a pane; a split cuts its part of the
 * area in two, side by side (`x`: `a` on the left) or stacked (`y`: `a` on
 * top), at `at` (0..1 of its part). The line of every split can be dragged:
 * where it was left is kept with the tree.
 */
export type Tree<T> = { leaf: T } | Split<T>;

export interface Split<T> {
  split: 'x' | 'y';
  at: number;
  a: Tree<T>;
  b: Tree<T>;
}

/** A part of the area, as fractions of it. */
export interface Tile {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A line between tiles that can be dragged: one per split. */
export interface Divider {
  /** Which split it moves: the way down the tree to it (`a`/`b` per step, '' the top one). */
  path: string;
  /** `v`: a vertical line (moves left and right). `h`: a horizontal one. */
  dir: 'v' | 'h';
  /** The part of the area its split cuts. */
  box: Tile;
  /** Where it is, 0..1 across (v) or down (h) its split's part. */
  at: number;
}

/** An edge of a pane, where a chat dropped there splits it; `center` takes its place. */
export type Side = 'left' | 'right' | 'top' | 'bottom';
export type Zone = Side | 'center';

/** No tile is dragged narrower or shorter than this. */
const MIN_W = 300;
const MIN_H = 220;
/** How near an edge (a fraction of the pane) a dragged chat splits the pane instead of replacing it. */
const EDGE = 0.3;

/** The main area's size in points, as it was last laid out. */
export const area = signal({ w: 0, h: 0 });

export const isSplit = <T>(t: Tree<T>): t is Split<T> => 'split' in t;

export function leaves<T>(t: Tree<T>): T[] {
  return isSplit(t) ? [...leaves(t.a), ...leaves(t.b)] : [t.leaf];
}

export function mapLeaves<T, U>(t: Tree<T>, f: (v: T) => U): Tree<U> {
  return isSplit(t) ? { ...t, a: mapLeaves(t.a, f), b: mapLeaves(t.b, f) } : { leaf: f(t.leaf) };
}

/** The tree with the leaf `match` picks split at `side`, `add` taking that half. */
export function splitLeaf<T>(t: Tree<T>, match: (v: T) => boolean, side: Side, add: T): Tree<T> {
  if (isSplit(t)) return { ...t, a: splitLeaf(t.a, match, side, add), b: splitLeaf(t.b, match, side, add) };
  if (!match(t.leaf)) return t;
  const first = side === 'left' || side === 'top';
  return {
    split: side === 'left' || side === 'right' ? 'x' : 'y',
    at: 0.5,
    a: first ? { leaf: add } : t,
    b: first ? t : { leaf: add },
  };
}

/**
 * The tree without the leaf `match` picks: its split goes, the other side takes its room.
 * `heir` is the leaf nearest to where it was.
 */
export function removeLeaf<T>(t: Tree<T>, match: (v: T) => boolean): { tree: Tree<T> | null; heir?: T } {
  if (!isSplit(t)) return { tree: match(t.leaf) ? null : t };
  const a = removeLeaf(t.a, match);
  if (a.tree === null) return { tree: t.b, heir: leaves(t.b)[0] };
  const b = removeLeaf(t.b, match);
  if (b.tree === null) return { tree: a.tree, heir: leaves(a.tree).at(-1) };
  return { tree: { ...t, a: a.tree, b: b.tree }, heir: a.heir ?? b.heir };
}

function nodeAt<T>(t: Tree<T>, path: string): Tree<T> | undefined {
  let n: Tree<T> | undefined = t;
  for (const step of path) n = n && isSplit(n) ? (step === 'a' ? n.a : n.b) : undefined;
  return n;
}

function withAt<T>(t: Tree<T>, path: string, at: number): Tree<T> {
  if (!isSplit(t)) return t;
  if (path === '') return { ...t, at };
  const rest = path.slice(1);
  return path[0] === 'a' ? { ...t, a: withAt(t.a, rest, at) } : { ...t, b: withAt(t.b, rest, at) };
}

/** Every leaf's tile (in the order of `leaves`) and every split's line. */
export function layoutOf<T>(t: Tree<T>): { tiles: Tile[]; dividers: Divider[] } {
  const tiles: Tile[] = [];
  const dividers: Divider[] = [];
  const walk = (n: Tree<T>, box: Tile, path: string): void => {
    if (!isSplit(n)) {
      tiles.push(box);
      return;
    }
    dividers.push({ path, dir: n.split === 'x' ? 'v' : 'h', box, at: n.at });
    if (n.split === 'x') {
      walk(n.a, { ...box, w: box.w * n.at }, `${path}a`);
      walk(n.b, { ...box, x: box.x + box.w * n.at, w: box.w * (1 - n.at) }, `${path}b`);
    } else {
      walk(n.a, { ...box, h: box.h * n.at }, `${path}a`);
      walk(n.b, { ...box, y: box.y + box.h * n.at, h: box.h * (1 - n.at) }, `${path}b`);
    }
  };
  walk(t, { x: 0, y: 0, w: 1, h: 1 }, '');
  return { tiles, dividers };
}

/** The least room a part of the tree takes across (`x`) or down (`y`), in points. */
function least<T>(t: Tree<T>, axis: 'x' | 'y'): number {
  if (!isSplit(t)) return axis === 'x' ? MIN_W : MIN_H;
  const a = least(t.a, axis);
  const b = least(t.b, axis);
  return t.split === axis ? a + b : Math.max(a, b);
}

/** How many tiles a part of the tree has in a line across (`x`) or down (`y`). */
function count<T>(t: Tree<T>, axis: 'x' | 'y'): number {
  if (!isSplit(t)) return 1;
  const a = count(t.a, axis);
  const b = count(t.b, axis);
  return t.split === axis ? a + b : Math.max(a, b);
}

/**
 * The split at `path` moved to `at` (0..1 of its part, which is `size` points long that
 * way), within what the tiles on either side need.
 */
export function moveSplit<T>(t: Tree<T>, path: string, at: number, size: number): Tree<T> {
  const n = nodeAt(t, path);
  if (!n || !isSplit(n)) return t;
  const px = Math.max(1, size);
  const lo = Math.min(0.45, least(n.a, n.split) / px);
  const hi = Math.max(0.55, 1 - least(n.b, n.split) / px);
  return withAt(t, path, Math.min(hi, Math.max(lo, at)));
}

/** The split at `path` evened out: every tile in its line as wide (or tall) as the others. */
export function evenSplit<T>(t: Tree<T>, path: string): Tree<T> {
  const n = nodeAt(t, path);
  if (!n || !isSplit(n)) return t;
  const a = count(n.a, n.split);
  return withAt(t, path, a / (a + count(n.b, n.split)));
}

/** Where a chat dragged over a pane lands, by where in the pane it is (0..1 across and down). */
export function zoneAt(x: number, y: number): Zone {
  const near: [Side, number][] = [
    ['left', x],
    ['right', 1 - x],
    ['top', y],
    ['bottom', 1 - y],
  ];
  const [side, d] = near.reduce((m, e) => (e[1] < m[1] ? e : m));
  return d < EDGE ? side : 'center';
}

/** The half of a tile at `side`; all of it for `center`. */
export function part(t: Tile, zone: Zone): Tile {
  const halves: Record<Zone, Tile> = {
    left: { ...t, w: t.w / 2 },
    right: { ...t, x: t.x + t.w / 2, w: t.w / 2 },
    top: { ...t, h: t.h / 2 },
    bottom: { ...t, y: t.y + t.h / 2, h: t.h / 2 },
    center: t,
  };
  return halves[zone];
}

/**
 * Where a new pane goes beside a tile: on its right, unless the two would be too narrow
 * and stacked ones would not be too short; then below it.
 */
export function besideSide(t: Tile, size: { w: number; h: number } = area.peek()): Side {
  const w = t.w * size.w;
  const h = t.h * size.h;
  return w / 2 < MIN_W && h / 2 >= MIN_H ? 'bottom' : 'right';
}

/** Two, three or four tiles as they used to be laid out: the tree for them. */
export function gridOf<T>(
  items: T[],
  s: { col: number; row: number; a: number; b: number },
  threeInARow: boolean,
): Tree<T> | null {
  const [p, q, r, u] = items.map((leaf) => ({ leaf }));
  if (!p) return null;
  if (!q) return p;
  if (!r) return { split: 'x', at: s.col, a: p, b: q };
  if (!u && threeInARow)
    return { split: 'x', at: s.a, a: p, b: { split: 'x', at: (s.b - s.a) / (1 - s.a), a: q, b: r } };
  if (!u) return { split: 'x', at: s.col, a: p, b: { split: 'y', at: s.row, a: q, b: r } };
  return {
    split: 'y',
    at: s.row,
    a: { split: 'x', at: s.col, a: p, b: q },
    b: { split: 'x', at: s.col, a: r, b: u },
  };
}

/** A tree as kept in storage: each leaf its route's address, a split as it is. */
export type SavedTree = string | { split: 'x' | 'y'; at: number; a: SavedTree; b: SavedTree };

export function toSaved<T>(t: Tree<T>, f: (v: T) => string): SavedTree {
  return isSplit(t) ? { split: t.split, at: t.at, a: toSaved(t.a, f), b: toSaved(t.b, f) } : f(t.leaf);
}

const frac = (v: unknown): number => (typeof v === 'number' && v > 0.05 && v < 0.95 ? v : 0.5);

/** A tree from storage, or null when it is not one (or has more than `max` leaves). */
export function fromSaved<T>(v: unknown, f: (s: string) => T | null, max: number): Tree<T> | null {
  const read = (n: unknown, depth: number): Tree<T> | null => {
    if (isString(n)) {
      const leaf = f(n);
      return leaf === null ? null : { leaf };
    }
    if (!isRecord(n) || depth >= max || (n['split'] !== 'x' && n['split'] !== 'y')) return null;
    const a = read(n['a'], depth + 1);
    const b = read(n['b'], depth + 1);
    if (!a || !b) return a ?? b;
    return { split: n['split'], at: frac(n['at']), a, b };
  };
  const t = read(v, 0);
  return t && leaves(t).length <= max ? t : null;
}
