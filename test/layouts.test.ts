import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LAYOUT_PRESETS, PRESET_SLOTS, layout, leaves, move, presetOf, presetTree, screenOrder, swap } from '../src/core/splits';

const items = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `p${i}`, pane: i }));

test('every preset lays out its slots without overlap and covers the tab', () => {
  for (const p of LAYOUT_PRESETS) {
    const t = presetTree(p, items(PRESET_SLOTS[p]));
    const rects = layout(t);
    assert.equal(rects.length, PRESET_SLOTS[p]);
    const area = rects.reduce((s, r) => s + r.rect.w * r.rect.h, 0);
    assert.ok(Math.abs(area - 1) < 1e-9, `${p} covers ${area}`);
    assert.equal(presetOf(t), p);
  }
});

test('grid4 puts panes in reading order and three columns are equal', () => {
  const g = layout(presetTree('grid4', items(4)));
  assert.deepEqual(g.map((r) => [r.rect.x, r.rect.y]), [[0, 0], [0.5, 0], [0, 0.5], [0.5, 0.5]]);
  const c = layout(presetTree('cols3', items(3)));
  for (const r of c) assert.ok(Math.abs(r.rect.w - 1 / 3) < 1e-9);
  assert.throws(() => presetTree('grid4', items(3)));
});

test('screenOrder reads rows top to bottom, then left to right', () => {
  const t = presetTree('main3', items(3));
  assert.deepEqual(screenOrder(t).map((l) => l.id), ['p0', 'p1', 'p2']);
  const g = presetTree('grid4', items(4));
  assert.deepEqual(screenOrder(g).map((l) => l.id), ['p0', 'p1', 'p2', 'p3']);
});

test('swap exchanges two panes and keeps the shape', () => {
  const t = presetTree('grid4', items(4));
  const s = swap(t, 'p0', 'p3');
  assert.deepEqual(leaves(s).map((l) => l.id), ['p3', 'p1', 'p2', 'p0']);
  assert.equal(presetOf(s), 'grid4');
  assert.equal(swap(t, 'p0', 'nope'), t);
});

test('move puts a pane beside another', () => {
  const t = presetTree('cols3', items(3));
  const m = move(t, 'p2', 'p0', 'v', 'after');
  const r = layout(m).find((x) => x.id === 'p2')!.rect;
  assert.equal(r.x, 0);
  assert.equal(r.y, 0.5);
  assert.equal(leaves(m).length, 3);
  assert.equal(move(t, 'p0', 'p0', 'h', 'after'), t);
});
