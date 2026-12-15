// Native thresholds; callers supply root geometry and explicit user-scroll intent.
export function navigationScroll(previous, next, active) {
  const position = Math.min(Math.max(0, next.content - next.viewport), Math.max(0, next.position));
  const state = { ...next, position, movement: previous?.movement || 0, compact: previous?.compact || false };
  if (!previous || !active || next.content !== previous.content || next.viewport !== previous.viewport) return { ...state, movement: 0 };
  if (position <= 4) return { ...state, movement: 0, compact: false };
  const delta = position - previous.position;
  if (delta * state.movement < 0) state.movement = 0;
  state.movement += delta;
  if (state.movement >= 16) return { ...state, movement: 0, compact: true };
  if (state.movement <= -10) return { ...state, movement: 0, compact: false };
  return state;
}

export function observeNavigationScroll(root, onChange, win = window) {
  const doc = win.document;
  let until = 0, touch = null, previous;
  const geometry = () => ({ position: root.scrollTop, viewport: root.clientHeight, content: root.scrollHeight });
  const reset = () => { until = 0; previous = navigationScroll(previous, geometry(), false); };
  const rootGesture = target => {
    for (let node = target instanceof win.Element ? target : null; node && node !== root; node = node.parentElement) {
      const style = win.getComputedStyle(node);
      if (/(auto|scroll)/.test(style.overflowY) && node.scrollHeight > node.clientHeight) return false;
    }
    return true;
  };
  const reconcile = () => { const next = geometry(); if (next.content !== previous.content || next.viewport !== previous.viewport) previous = navigationScroll(previous, next, false); };
  const wheel = e => { reconcile(); if (rootGesture(e.target) && Math.abs(e.deltaY) > Math.abs(e.deltaX)) until = Date.now() + 350; else reset(); };
  const start = e => { reconcile(); const point = e.touches[0]; touch = rootGesture(e.target) ? { x: point.clientX, y: point.clientY } : null; };
  const move = e => {
    if (!touch) return;
    const point = e.touches[0];
    if (Math.abs(point.clientY - touch.y) > Math.abs(point.clientX - touch.x)) until = Date.now() + 800;
    else reset();
  };
  const key = e => { if (['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End', ' '].includes(e.key) && (e.target === root || e.target === doc.body)) until = Date.now() + 500; };
  const scroll = e => {
    if (e.target !== root) return;
    const active = Date.now() < until;
    previous = navigationScroll(previous, geometry(), active);
    onChange(previous.compact);
    if (active) until = Date.now() + 350;
  };
  reset();
  const events = [[root, 'wheel', wheel], [root, 'touchstart', start], [root, 'touchmove', move], [win, 'keydown', key], [root, 'scroll', scroll], [win, 'resize', reset], [root, 'scrollend', reset]];
  events.forEach(([target, name, handler]) => target.addEventListener(name, handler, { passive: true }));
  const resize = new win.ResizeObserver(reset);
  const observeContent = () => { resize.disconnect(); resize.observe(root); for (const child of root.children) resize.observe(child); reset(); };
  observeContent();
  const mutations = new win.MutationObserver(observeContent); mutations.observe(root, { childList: true });
  return () => { resize.disconnect(); mutations.disconnect(); events.forEach(([target, name, handler]) => target.removeEventListener(name, handler)); };
}
