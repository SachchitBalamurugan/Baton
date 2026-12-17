/**
 * A binary split tree for panes inside one tab, Ghostty style.
 *
 * TypeScript port of the ideas in Ghostty's src/datastruct/split_tree.zig (MIT, Copyright (c) 2024
 * Mitchell Hashimoto, Ghostty contributors): splitting a leaf, removing one and collapsing its parent,
 * equalizing by leaf weight, resizing the nearest matching split by a share of the whole tab, and
 * moving focus to the nearest pane in a direction using the spatial layout.
 *
 * Trees are immutable: every function returns a new tree and leaves the input alone.
 * `dir: 'h'` puts `a` left of `b` (a vertical divider), `dir: 'v'` puts `a` above `b`.
 */

export type Dir = 'h' | 'v';
export type Direction = 'left' | 'right' | 'up' | 'down';

export type Node<T> =
  | { kind: 'leaf'; id: string; pane: T }
  | { kind: 'split'; dir: Dir; ratio: number; a: Node<T>; b: Node<T> };

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface LeafRect<T> {
  id: string;
  pane: T;
  rect: Rect;
}

export interface Divider {
  /** Path from the root to the split: a string of 'a' and 'b' steps ('' is the root). */
  path: string;
  dir: Dir;
  /** The whole area the split divides, for turning a mouse position into a ratio. */
  area: Rect;
  /** Where the line between the two children is (zero thick). */
  at: number;
}

export const MIN_RATIO = 0.1;
export const MAX_RATIO = 0.9;

const clampRatio = (r: number) => (Number.isFinite(r) ? Math.min(MAX_RATIO, Math.max(MIN_RATIO, r)) : 0.5);

export function leaf<T>(id: string, pane: T): Node<T> {
  return { kind: 'leaf', id, pane };
}

/** Leaves in reading order (left to right, top to bottom within each split). */
export function leaves<T>(tree: Node<T>): { id: string; pane: T }[] {
  if (tree.kind === 'leaf') return [{ id: tree.id, pane: tree.pane }];
  return [...leaves(tree.a), ...leaves(tree.b)];
}

export function find<T>(tree: Node<T>, id: string): T | undefined {
  return leaves(tree).find((l) => l.id === id)?.pane;
}

/**
 * Split the leaf `leafId` in two along `dir`, putting `newLeaf` on `side` of it
 * ('after' = right or below, 'before' = left or above). The new split starts at 50/50.
 */
export function split<T>(tree: Node<T>, leafId: string, dir: Dir, newLeaf: Node<T>, side: 'before' | 'after' = 'after'): Node<T> {
  if (tree.kind === 'leaf') {
    if (tree.id !== leafId) return tree;
    return side === 'after' ? { kind: 'split', dir, ratio: 0.5, a: tree, b: newLeaf } : { kind: 'split', dir, ratio: 0.5, a: newLeaf, b: tree };
  }
  const a = split(tree.a, leafId, dir, newLeaf, side);
  if (a !== tree.a) return { ...tree, a };
  const b = split(tree.b, leafId, dir, newLeaf, side);
  return b === tree.b ? tree : { ...tree, b };
}

/** Remove a leaf; its sibling takes the parent's place. Returns null when the last leaf goes. */
export function remove<T>(tree: Node<T>, leafId: string): Node<T> | null {
  if (tree.kind === 'leaf') return tree.id === leafId ? null : tree;
  const a = remove(tree.a, leafId);
  if (a !== tree.a) return a ? { ...tree, a } : tree.b;
  const b = remove(tree.b, leafId);
  if (b !== tree.b) return b ? { ...tree, b } : tree.a;
  return tree;
}

/** The subtree that would take a leaf's place if it were removed (its sibling), or null. */
export function sibling<T>(tree: Node<T>, leafId: string): Node<T> | null {
  if (tree.kind === 'leaf') return null;
  if (tree.a.kind === 'leaf' && tree.a.id === leafId) return tree.b;
  if (tree.b.kind === 'leaf' && tree.b.id === leafId) return tree.a;
  return sibling(tree.a, leafId) || sibling(tree.b, leafId);
}

/** Replace a leaf's pane (same id). */
export function replace<T>(tree: Node<T>, leafId: string, pane: T): Node<T> {
  if (tree.kind === 'leaf') return tree.id === leafId ? { ...tree, pane } : tree;
  const a = replace(tree.a, leafId, pane);
  if (a !== tree.a) return { ...tree, a };
  const b = replace(tree.b, leafId, pane);
  return b === tree.b ? tree : { ...tree, b };
}

/**
 * Leaf count along `dir`, like Ghostty's weight(): a split in the same direction adds up its
 * children, anything else counts as one column (or row).
 */
function weight<T>(n: Node<T>, dir: Dir): number {
  if (n.kind === 'leaf') return 1;
  return n.dir === dir ? weight(n.a, dir) + weight(n.b, dir) : 1;
}

/** Make panes in each row and column the same size, weighting each split by its leaf count. */
export function equalize<T>(tree: Node<T>): Node<T> {
  if (tree.kind === 'leaf') return tree;
  const wa = weight(tree.a, tree.dir);
  const wb = weight(tree.b, tree.dir);
  return { ...tree, ratio: wa / (wa + wb), a: equalize(tree.a), b: equalize(tree.b) };
}

/** Lay the tree out in `rect`, returning each leaf's rectangle in reading order. */
export function layout<T>(tree: Node<T>, rect: Rect = { x: 0, y: 0, w: 1, h: 1 }): LeafRect<T>[] {
  const out: LeafRect<T>[] = [];
  walk(tree, rect, '', (n, r) => {
    if (n.kind === 'leaf') out.push({ id: n.id, pane: n.pane, rect: r });
  });
  return out;
}

/** Every divider, for drawing drag handles. */
export function dividers<T>(tree: Node<T>, rect: Rect = { x: 0, y: 0, w: 1, h: 1 }): Divider[] {
  const out: Divider[] = [];
  walk(tree, rect, '', (n, r, path) => {
    if (n.kind === 'split') out.push({ path, dir: n.dir, area: r, at: n.dir === 'h' ? r.x + r.w * n.ratio : r.y + r.h * n.ratio });
  });
  return out;
}

function children(r: Rect, dir: Dir, ratio: number): [Rect, Rect] {
  if (dir === 'h') {
    const w = r.w * ratio;
    return [
      { x: r.x, y: r.y, w, h: r.h },
      { x: r.x + w, y: r.y, w: r.w - w, h: r.h },
    ];
  }
  const h = r.h * ratio;
  return [
    { x: r.x, y: r.y, w: r.w, h },
    { x: r.x, y: r.y + h, w: r.w, h: r.h - h },
  ];
}

function walk<T>(n: Node<T>, r: Rect, path: string, fn: (n: Node<T>, r: Rect, path: string) => void) {
  fn(n, r, path);
  if (n.kind === 'leaf') return;
  const [ra, rb] = children(r, n.dir, n.ratio);
  walk(n.a, ra, path + 'a', fn);
  walk(n.b, rb, path + 'b', fn);
}

/** Set the ratio of the split at `path` (as given by dividers()), clamped. */
export function setRatio<T>(tree: Node<T>, path: string, ratio: number): Node<T> {
  if (tree.kind === 'leaf') return tree;
  if (!path) return { ...tree, ratio: clampRatio(ratio) };
  const step = path[0];
  const rest = path.slice(1);
  if (step === 'a') return { ...tree, a: setRatio(tree.a, rest, ratio) };
  if (step === 'b') return { ...tree, b: setRatio(tree.b, rest, ratio) };
  return tree;
}

/** Path to the nearest ancestor split of `leafId` that runs along `dir`, or null. */
function parentSplit<T>(tree: Node<T>, leafId: string, dir: Dir, path = ''): { path: string; found: boolean } | null {
  if (tree.kind === 'leaf') return tree.id === leafId ? { path: '', found: false } : null;
  for (const side of ['a', 'b'] as const) {
    const r = parentSplit(tree[side], leafId, dir, path + side);
    if (!r) continue;
    if (r.found) return r;
    return tree.dir === dir ? { path, found: true } : { path: '', found: false };
  }
  return null;
}

/**
 * Move the divider of the nearest split along `dir` that holds `leafId` by `delta`, a share of the
 * whole tab (Ghostty's resize_split): 0.05 on an 'h' split moves it right by 5% of the tab's width,
 * whatever the size of that split. Positive is right or down. Ratios stay between 0.1 and 0.9.
 */
export function resize<T>(tree: Node<T>, leafId: string, dir: Dir, delta: number): Node<T> {
  const p = parentSplit(tree, leafId, dir);
  if (!p?.found) return tree;
  const d = dividers(tree).find((x) => x.path === p.path);
  if (!d) return tree;
  const scale = dir === 'h' ? d.area.w : d.area.h;
  if (!scale) return tree;
  let n: Node<T> = tree;
  for (const step of p.path) n = (n as Extract<Node<T>, { kind: 'split' }>)[step as 'a' | 'b'];
  if (n.kind !== 'split') return tree;
  return setRatio(tree, p.path, n.ratio + delta / scale);
}

/**
 * The leaf next to `leafId` in a direction, from the spatial layout. Like Ghostty's nearest(),
 * it only looks at panes wholly on that side; it then prefers panes that line up with this one
 * (overlap across the direction), then the closest edge, then the closest center.
 */
export function nearest<T>(tree: Node<T>, leafId: string, direction: Direction): string | null {
  const all = layout(tree);
  const from = all.find((l) => l.id === leafId);
  if (!from) return null;
  const f = from.rect;
  const eps = 1e-9;
  const horizontal = direction === 'left' || direction === 'right';
  let best: { id: string; score: [number, number, number] } | null = null;
  for (const l of all) {
    if (l.id === leafId) continue;
    const r = l.rect;
    const gap =
      direction === 'left' ? f.x - (r.x + r.w)
      : direction === 'right' ? r.x - (f.x + f.w)
      : direction === 'up' ? f.y - (r.y + r.h)
      : r.y - (f.y + f.h);
    if (gap < -eps) continue;
    const overlap = horizontal
      ? Math.min(f.y + f.h, r.y + r.h) - Math.max(f.y, r.y)
      : Math.min(f.x + f.w, r.x + r.w) - Math.max(f.x, r.x);
    const across = horizontal ? Math.abs(r.y + r.h / 2 - (f.y + f.h / 2)) : Math.abs(r.x + r.w / 2 - (f.x + f.w / 2));
    const score: [number, number, number] = [overlap > eps ? 0 : 1, Math.max(0, gap), across];
    if (!best || lessThan(score, best.score)) best = { id: l.id, score };
  }
  return best?.id ?? null;
}

function lessThan(a: number[], b: number[]): boolean {
  for (let i = 0; i < a.length; i++) {
    if (Math.abs(a[i] - b[i]) > 1e-9) return a[i] < b[i];
  }
  return false;
}

// ---------------------------------------------------------------- saving

/** The saved form: no ids, since panes get new ones when they are rebuilt. */
export type SavedNode<P> = { pane: P } | { dir: Dir; ratio: number; a: SavedNode<P>; b: SavedNode<P> };

export function toSaved<T, P>(tree: Node<T>, save: (pane: T) => P): SavedNode<P> {
  if (tree.kind === 'leaf') return { pane: save(tree.pane) };
  return { dir: tree.dir, ratio: tree.ratio, a: toSaved(tree.a, save), b: toSaved(tree.b, save) };
}

/**
 * Rebuild a tree from untrusted saved data. Leaves that `parse` rejects are dropped and their
 * parent collapses, so one bad pane doesn't lose the rest. Returns null when nothing is left.
 */
export function fromSaved<P, T>(raw: unknown, parse: (pane: unknown) => T | null, newId: () => string, depth = 0): Node<T> | null {
  if (!raw || typeof raw !== 'object' || depth > 16) return null;
  const r = raw as Record<string, unknown>;
  if ('pane' in r) {
    const pane = parse(r.pane);
    return pane == null ? null : leaf(newId(), pane);
  }
  if (r.dir !== 'h' && r.dir !== 'v') return null;
  const a = fromSaved<P, T>(r.a, parse, newId, depth + 1);
  const b = fromSaved<P, T>(r.b, parse, newId, depth + 1);
  if (!a || !b) return a || b;
  return { kind: 'split', dir: r.dir, ratio: clampRatio(typeof r.ratio === 'number' ? r.ratio : 0.5), a, b };
}

/** Map every pane, keeping shape and ids. */
export function mapPanes<T, U>(tree: Node<T>, fn: (pane: T, id: string) => U): Node<U> {
  if (tree.kind === 'leaf') return { kind: 'leaf', id: tree.id, pane: fn(tree.pane, tree.id) };
  return { ...tree, a: mapPanes(tree.a, fn), b: mapPanes(tree.b, fn) };
}

// ---------------------------------------------------------------- layouts (Baton)

/** Ready-made layouts for up to four panes in one tab. */
export type LayoutPreset = 'one' | 'cols2' | 'rows2' | 'main3' | 'cols3' | 'grid4';
export const LAYOUT_PRESETS: LayoutPreset[] = ['one', 'cols2', 'rows2', 'main3', 'cols3', 'grid4'];
export const PRESET_SLOTS: Record<LayoutPreset, number> = { one: 1, cols2: 2, rows2: 2, main3: 3, cols3: 3, grid4: 4 };
export const PRESET_NAMES: Record<LayoutPreset, string> = {
  one: 'One pane',
  cols2: 'Two side by side',
  rows2: 'Two stacked',
  main3: 'One big, two on the right',
  cols3: 'Three columns',
  grid4: 'Four in a grid',
};

const sp = <T>(dir: Dir, a: Node<T>, b: Node<T>, ratio = 0.5): Node<T> => ({ kind: 'split', dir, ratio, a, b });

/**
 * Build a preset's tree from leaves, filled in reading order. Pass exactly PRESET_SLOTS[name] leaves
 * (extra ones are ignored; missing ones throw).
 */
export function presetTree<T>(name: LayoutPreset, items: { id: string; pane: T }[]): Node<T> {
  const need = PRESET_SLOTS[name];
  if (items.length < need) throw new Error(`layout ${name} needs ${need} panes, got ${items.length}`);
  const l = items.slice(0, need).map((i) => leaf(i.id, i.pane));
  switch (name) {
    case 'one':
      return l[0];
    case 'cols2':
      return sp('h', l[0], l[1]);
    case 'rows2':
      return sp('v', l[0], l[1]);
    case 'main3':
      return sp('h', l[0], sp('v', l[1], l[2]));
    case 'cols3':
      return sp('h', l[0], sp('h', l[1], l[2]), 1 / 3);
    case 'grid4':
      // Reading order: top left, top right, bottom left, bottom right.
      return sp('v', sp('h', l[0], l[1]), sp('h', l[2], l[3]));
  }
}

/** Order leaves the way people read a screen: top to bottom, then left to right. */
export function screenOrder<T>(tree: Node<T>): { id: string; pane: T }[] {
  return layout(tree)
    .slice()
    .sort((p, q) => Math.abs(p.rect.y - q.rect.y) > 1e-6 ? p.rect.y - q.rect.y : p.rect.x - q.rect.x)
    .map(({ id, pane }) => ({ id, pane }));
}

/** Swap two leaves (id and pane together), keeping the shape and sizes. */
export function swap<T>(tree: Node<T>, a: string, b: string): Node<T> {
  const la = leaves(tree).find((l) => l.id === a);
  const lb = leaves(tree).find((l) => l.id === b);
  if (!la || !lb || a === b) return tree;
  const go = (n: Node<T>): Node<T> => {
    if (n.kind === 'leaf') return n.id === a ? leaf(lb.id, lb.pane) : n.id === b ? leaf(la.id, la.pane) : n;
    return { ...n, a: go(n.a), b: go(n.b) };
  };
  return go(tree);
}

/** Move leaf `from` next to leaf `to` (on `side` along `dir`). Returns the tree unchanged if either is missing. */
export function move<T>(tree: Node<T>, from: string, to: string, dir: Dir, side: 'before' | 'after'): Node<T> {
  const lf = leaves(tree).find((l) => l.id === from);
  if (!lf || from === to || !leaves(tree).some((l) => l.id === to)) return tree;
  const rest = remove(tree, from);
  if (!rest) return tree;
  return split(rest, to, dir, leaf(lf.id, lf.pane), side);
}

/** Which preset a tree looks like, if any (shape only). */
export function presetOf<T>(tree: Node<T>): LayoutPreset | null {
  const shape = (n: Node<T>): string => (n.kind === 'leaf' ? 'L' : `${n.dir}(${shape(n.a)},${shape(n.b)})`);
  const s = shape(tree);
  const ids = leaves(tree).map((l) => ({ id: l.id, pane: l.pane }));
  for (const p of LAYOUT_PRESETS) if (PRESET_SLOTS[p] === ids.length && shape(presetTree(p, ids)) === s) return p;
  return null;
}
