import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isAccelerator } from '../src/core/accel';

test('accepts modifier plus key hotkeys', () => {
  for (const k of ['Control+Alt+`', 'CmdOrCtrl+Shift+Space', 'Super+F12', 'Alt+Q']) assert.ok(isAccelerator(k), k);
});

test('rejects keys without a modifier, junk and very long input', () => {
  for (const k of ['', '`', 'Control+', 'Control+Alt', 'Ctrl+a b', 'rm -rf /', 'Control+' + 'x'.repeat(60)]) {
    assert.equal(isAccelerator(k), false, k);
  }
});
