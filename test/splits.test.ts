import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  dividers,
  equalize,
  fromSaved,
  layout,
  leaf,
  leaves,
  nearest,
  remove,
  resize,
  setRatio,
  sibling,
  split,
  toSaved,
  type Node,
} from '../src/core/splits';

const L = (id: string) => leaf(id, id);
const ids = (t: Node<string> | null) => (t ? leaves(t).map((l) => l.id) : []);
const close = (a: number, b: number, msg?: string) => assert.ok(Math.abs(a - b) < 1e-9, `${msg || ''} ${a} != ${b}`);

/** A | (B over C): the shape of the "split" smoke scene. */
function threePanes(): Node<string> {
  let t: Node<string> = L('A');
  t = split(t, 'A', 'h', L('B'));
  t = split(t, 'B', 'v', L('C'));
  return t;
}

test('split puts the new leaf after or before, at 50/50', () => {
  const t = split(L('A'), 'A', 'h', L('B'));
  assert.equal(t.kind, 'split');
  assert.deepEqual(ids(t), ['A', 'B']);
  if (t.kind === 'split') {
    assert.equal(t.dir, 'h');
    assert.equal(t.ratio, 0.5);
  }
  assert.deepEqual(ids(split(L('A'), 'A', 'v', L('B'), 'before')), ['B', 'A']);
  // Unknown leaf: same tree back.
  const same = threePanes();
  assert.equal(split(same, 'nope', 'h', L('X')), same);
  assert.deepEqual(ids(threePanes()), ['A', 'B', 'C']);
});

test('remove collapses the parent and returns null for the last leaf', () => {
  const t = threePanes();
  const noB = remove(t, 'B')!;
  assert.deepEqual(ids(noB), ['A', 'C']);
  assert.equal(noB.kind, 'split');
  if (noB.kind === 'split') {
    assert.equal(noB.dir, 'h');
    assert.equal(noB.b.kind, 'leaf');
  }
  const noA = remove(t, 'A')!;
  assert.equal(noA.kind, 'split');
  if (noA.kind === 'split') assert.equal(noA.dir, 'v');
  assert.equal(remove(L('A'), 'A'), null);
  assert.equal(remove(t, 'zzz'), t);
  // The sibling is what takes the removed leaf's space.
  assert.deepEqual(ids(sibling(t, 'C')), ['B']);
  assert.deepEqual(ids(sibling(t, 'A')), ['B', 'C']);
  assert.equal(sibling(L('A'), 'A'), null);
});

test('layout gives each leaf its rectangle', () => {
  const r = layout(threePanes(), { x: 0, y: 0, w: 100, h: 60 });
  const by = Object.fromEntries(r.map((l) => [l.id, l.rect]));
  assert.deepEqual(by.A, { x: 0, y: 0, w: 50, h: 60 });
  assert.deepEqual(by.B, { x: 50, y: 0, w: 50, h: 30 });
  assert.deepEqual(by.C, { x: 50, y: 30, w: 50, h: 30 });
  assert.deepEqual(layout(L('A')), [{ id: 'A', pane: 'A', rect: { x: 0, y: 0, w: 1, h: 1 } }]);
});

test('dividers and setRatio move a divider, clamped to 0.1..0.9', () => {
  const t = threePanes();
  const d = dividers(t, { x: 0, y: 0, w: 100, h: 60 });
  assert.equal(d.length, 2);
  assert.deepEqual(d.map((x) => [x.path, x.dir, x.at]), [
    ['', 'h', 50],
    ['b', 'v', 30],
  ]);
  const moved = setRatio(t, 'b', 0.25);
  const c = layout(moved, { x: 0, y: 0, w: 100, h: 100 }).find((l) => l.id === 'C')!;
  assert.equal(c.rect.y, 25);
  const clampedLow = setRatio(t, '', 0);
  const clampedHigh = setRatio(t, '', 5);
  if (clampedLow.kind === 'split' && clampedHigh.kind === 'split') {
    assert.equal(clampedLow.ratio, 0.1);
    assert.equal(clampedHigh.ratio, 0.9);
  } else assert.fail('expected splits');
});

test('resize moves the nearest matching split by a share of the whole tab', () => {
  const t = threePanes();
  // C's nearest vertical split is the B/C one, which is the full height: +0.1 moves it 10%.
  const down = resize(t, 'C', 'v', 0.1);
  close(layout(down).find((l) => l.id === 'C')!.rect.y, 0.6);
  // Horizontal from C goes up to the root split.
  const right = resize(t, 'C', 'h', -0.2);
  close(layout(right).find((l) => l.id === 'A')!.rect.w, 0.3);
  // A has no vertical split above it: nothing changes.
  assert.equal(resize(t, 'A', 'v', 0.1), t);
  // Delta is relative to the whole tab: the B/C split covers half the width, so an 'h' split
  // inside it moves twice as far in its own ratio.
  const four = split(t, 'C', 'h', L('D'));
  const moved = resize(four, 'D', 'h', 0.1);
  const d = layout(moved).find((l) => l.id === 'D')!;
  close(d.rect.x, 0.85, 'D x');
  // Clamped.
  const far = resize(t, 'A', 'h', 5);
  if (far.kind === 'split') assert.equal(far.ratio, 0.9);
});

test('equalize weights ratios by leaf count along the split direction', () => {
  // A | B | C built as A | (B | C): equal thirds need ratio 1/3 at the root.
  let t: Node<string> = split(L('A'), 'A', 'h', L('B'));
  t = split(t, 'B', 'h', L('C'));
  t = setRatio(setRatio(t, '', 0.8), 'b', 0.2);
  const e = equalize(t);
  const w = layout(e).map((l) => l.rect.w);
  for (const x of w) close(x, 1 / 3);
  // A | (B over C): the stacked pair counts as one column, so 50/50.
  const e2 = equalize(setRatio(threePanes(), '', 0.7));
  if (e2.kind === 'split') close(e2.ratio, 0.5);
  assert.equal(equalize(L('A')).kind, 'leaf');
});

test('nearest finds the pane in a direction from the layout', () => {
  const t = threePanes();
  assert.equal(nearest(t, 'A', 'right'), 'B'); // B and C tie; the first in reading order wins
  assert.equal(nearest(t, 'B', 'down'), 'C');
  assert.equal(nearest(t, 'C', 'up'), 'B');
  assert.equal(nearest(t, 'C', 'left'), 'A');
  assert.equal(nearest(t, 'B', 'left'), 'A');
  assert.equal(nearest(t, 'A', 'left'), null);
  assert.equal(nearest(t, 'A', 'up'), null);
  assert.equal(nearest(t, 'C', 'right'), null);
  assert.equal(nearest(t, 'missing', 'left'), null);
  // A 2x2 grid: from the bottom left, right goes to the bottom right, not the top right.
  let g: Node<string> = split(L('TL'), 'TL', 'h', L('TR'));
  g = split(g, 'TL', 'v', L('BL'));
  g = split(g, 'TR', 'v', L('BR'));
  assert.equal(nearest(g, 'BL', 'right'), 'BR');
  assert.equal(nearest(g, 'TR', 'down'), 'BR');
  assert.equal(nearest(g, 'BR', 'up'), 'TR');
});

test('saved trees round trip and drop bad panes', () => {
  const t = threePanes();
  const saved = toSaved(t, (p) => ({ name: p }));
  assert.deepEqual(saved, {
    dir: 'h',
    ratio: 0.5,
    a: { pane: { name: 'A' } },
    b: { dir: 'v', ratio: 0.5, a: { pane: { name: 'B' } }, b: { pane: { name: 'C' } } },
  });
  let n = 0;
  const parse = (p: unknown) => (p && typeof p === 'object' && typeof (p as { name?: unknown }).name === 'string' && (p as { name: string }).name !== 'B' ? (p as { name: string }).name : null);
  const back = fromSaved(JSON.parse(JSON.stringify(saved)), parse, () => `n${n++}`)!;
  assert.deepEqual(leaves(back).map((l) => l.pane), ['A', 'C']);
  assert.equal(back.kind, 'split');
  assert.equal(fromSaved(null, parse, () => 'x'), null);
  assert.equal(fromSaved({ dir: 'x', a: {}, b: {} }, parse, () => 'x'), null);
  const bad = fromSaved({ dir: 'h', ratio: 'wide', a: { pane: { name: 'A' } }, b: { pane: { name: 'Z' } } }, parse, () => `m${n++}`);
  assert.ok(bad && bad.kind === 'split' && bad.ratio === 0.5);
});

test('cleanSavedTab loads old single tabs and split tabs, dropping bad or missing panes', async () => {
  const { cleanSavedTab } = await import('../src/core/settings');
  // An old state.json tab: no split.
  const old = cleanSavedTab({ kind: 'claude', cwd: '/w', sessionId: 'abc-1', args: ['--model', 'opus', 7] });
  assert.deepEqual(old, { kind: 'claude', cwd: '/w', sessionId: 'abc-1', title: undefined, args: ['--model', 'opus'] });
  assert.equal(cleanSavedTab({ kind: 'vim', cwd: '/w' }), null);
  assert.equal(cleanSavedTab(null), null);

  const split = {
    kind: 'codex',
    cwd: '/b',
    sessionId: 's2',
    focus: 1,
    split: {
      dir: 'h',
      ratio: 0.4,
      a: { pane: { kind: 'claude', cwd: '/a', sessionId: 's1' } },
      b: { dir: 'v', ratio: 0.5, a: { pane: { kind: 'codex', cwd: '/b', sessionId: 's2' } }, b: { pane: { kind: 'shell', cwd: '/gone' } } },
    },
  };
  const all = cleanSavedTab(split)!;
  assert.equal(all.focus, 1);
  assert.equal(all.kind, 'codex');
  assert.ok(all.split && 'dir' in all.split && all.split.ratio === 0.4);

  // A pane whose folder is gone drops out and its split collapses.
  const kept = cleanSavedTab(split, { keepPane: (p) => p.cwd !== '/gone' })!;
  assert.deepEqual(kept.split, {
    dir: 'h',
    ratio: 0.4,
    a: { pane: { kind: 'claude', cwd: '/a', sessionId: 's1', title: undefined, args: undefined } },
    b: { pane: { kind: 'codex', cwd: '/b', sessionId: 's2', title: undefined, args: undefined } },
  });
  // Only one pane left: a plain single tab again.
  const one = cleanSavedTab(split, { keepPane: (p) => p.cwd === '/a' })!;
  assert.equal(one.split, undefined);
  assert.equal(one.cwd, '/a');
  // Focus out of range is clamped.
  assert.equal(cleanSavedTab({ ...split, focus: 99 })!.focus, 2);
  // A bad session id is dropped rather than passed to the agent.
  assert.equal(cleanSavedTab({ kind: 'codex', cwd: '/x', sessionId: '$(rm -rf /)' })!.sessionId, undefined);
});
