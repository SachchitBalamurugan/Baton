import test from 'node:test';
import assert from 'node:assert/strict';
import { GHOST_PERIOD, ghostFrame } from '../src/core/ghost3d';

test('ghost frames have the requested size and loop', () => {
  const a = ghostFrame(0, { cols: 50, rows: 24 });
  assert.equal(a.body.length, 24);
  assert.equal(a.ring.length, 24);
  for (const l of [...a.body, ...a.ring]) assert.equal(l.length, 50);
  assert.deepEqual(ghostFrame(GHOST_PERIOD), ghostFrame(0));
});

test('the face shows at the start and turns away halfway through', () => {
  // Eye holes are blank cells inside the body; the back has none above the hem.
  const holes = (t: number) => {
    const f = ghostFrame(t);
    let n = 0;
    for (const line of f.body.slice(8, 20)) {
      const inner = line.trim();
      n += (inner.match(/ /g) || []).length;
    }
    return n;
  };
  assert.ok(holes(0) > 10, 'face visible at t=0');
  assert.equal(holes(GHOST_PERIOD / 2), 0);
});

test('ring never draws over the ghost', () => {
  const f = ghostFrame(1.3);
  f.body.forEach((line, r) => {
    for (let c = 0; c < line.length; c++) if (line[c] !== ' ') assert.equal(f.ring[r][c], ' ');
  });
});
