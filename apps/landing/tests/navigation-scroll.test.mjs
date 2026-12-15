import { test } from 'node:test';
import assert from 'node:assert/strict';
import { navigationScroll } from '../pwa/navigation-scroll.mjs';
const geometry = position => ({ position, viewport: 500, content: 1500 });
test('native accumulated thresholds, direction reversal and top reset', () => {
  let state = navigationScroll(null, geometry(20), false);
  for (const position of [25, 30, 35]) state = navigationScroll(state, geometry(position), true);
  assert.equal(state.compact, false);
  state = navigationScroll(state, geometry(36), true); assert.equal(state.compact, true);
  state = navigationScroll(state, geometry(31), true); assert.equal(state.compact, true);
  state = navigationScroll(state, geometry(34), true);
  state = navigationScroll(state, geometry(26), true); assert.equal(state.compact, true);
  state = navigationScroll(state, geometry(24), true); assert.equal(state.compact, false);
  state = navigationScroll(state, geometry(50), true); assert.equal(state.compact, true);
  state = navigationScroll(state, geometry(4), true); assert.equal(state.compact, false);
});
test('layout changes, inactive shifts, and rubberband overshoot do not toggle navigation', () => {
  let state = navigationScroll(null, geometry(1000), false);
  state = navigationScroll(state, geometry(1200), true); assert.equal(state.compact, false);
  state = navigationScroll(state, geometry(1000), true); assert.equal(state.compact, false);
  state = navigationScroll(state, { ...geometry(900), viewport: 512 }, true); assert.equal(state.compact, false);
  state = navigationScroll(state, { ...geometry(1000), content: 1700 }, true); assert.equal(state.compact, false);
  state = navigationScroll(state, geometry(20), false); assert.equal(state.compact, false);
});
