/* Homepage presentation only: no app, account, or payment behavior. */
const EASE = 'cubic-bezier(.22,1,.36,1)';
const instances = new WeakMap();

/** Latest intent wins even when an earlier image decode finishes last. */
export function createSelectionController({ values, initial, prepare, commit, error = () => {} }) {
  let current = initial, generation = 0, disposed = false;
  return {
    get value() { return current; },
    async select(value) {
      if (disposed || !values.includes(value)) return false;
      const request = ++generation;
      if (value === current) return false; // Also cancels any pending alternate.
      try { await prepare(value); }
      catch (cause) { if (!disposed && request === generation) error(value, cause); return false; }
      if (disposed || request !== generation) return false;
      const previous = current;
      current = value;
      commit(value, previous);
      return true;
    },
    destroy() { disposed = true; generation++; },
  };
}

export function nextTabIndex(key, index, count) {
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  if (key === 'ArrowRight') return (index + 1) % count;
  if (key === 'ArrowLeft') return (index + count - 1) % count;
  return null;
}

export function shaderMode({ reduced, fine, hidden, visible, lost, elapsed }) {
  if (lost) return 'fallback';
  if (reduced || !fine) return 'reduced';
  if (hidden || !visible) return 'paused';
  return elapsed >= 6 ? 'settled' : 'running';
}

/** Footer card shader timeline: baseline drift, eased hover boost, then an idle settle. */
export const FOOTER_SHADER = Object.freeze({ base: 1, boost: 3.5, tau: .45, idle: 10, epsilon: .01 });
/** Frame-rate independent ease toward a target speed; never jumps and never overshoots. */
export function easeSpeed(current, target, dt, tau = FOOTER_SHADER.tau) {
  if (!Number.isFinite(current)) current = 0;
  if (!Number.isFinite(target)) return current;
  if (!Number.isFinite(dt) || dt <= 0) return current;
  const next = current + (target - current) * (1 - Math.exp(-dt / Math.max(.001, tau)));
  return Math.abs(target - next) < FOOTER_SHADER.epsilon ? target : next;
}
/** Desired speed: boosted while engaged, baseline after exit, still once idle long enough. */
export function footerShaderTarget({ engaged, idle }) {
  if (engaged) return FOOTER_SHADER.boost;
  return idle < FOOTER_SHADER.idle ? FOOTER_SHADER.base : 0;
}
export function footerShaderMode({ reduced, hidden, visible, lost, engaged, idle, speed }) {
  if (lost) return 'fallback';
  if (reduced) return 'reduced';
  if (hidden || !visible) return 'paused';
  if (!engaged && idle >= FOOTER_SHADER.idle && speed === 0) return 'settled';
  return engaged ? 'boosted' : 'running';
}

const floatingInstances = new WeakMap();
/** Additive effects preserve base poses and the separate screen entrances. */
export function initHeroFloat(stage, { win, doc, reduced, fine,
  selector = ':scope > img.capture, :scope > .logo, :scope > .hero-codi', strength = 1,
  pointerArea = stage,
}) {
  if (floatingInstances.has(stage)) return floatingInstances.get(stage);
  const layers = [...stage.querySelectorAll(selector)]
    .map(node => ({ node, x: 0, y: 0, vx: 0, vy: 0, dx: 0, dy: 0, effect: null }));
  if (!layers.length || !layers.every(layer => layer.node.animate)) return () => {};
  const cleanups = [];
  const listen = (target, type, fn) => {
    target.addEventListener(type, fn, { passive: true });
    cleanups.push(() => target.removeEventListener(type, fn));
  };
  let visible = false, frame = 0, last = null, elapsed = 0, pointer = null;
  const allowed = () => visible && !stage.closest('[hidden]') && !doc.hidden && !reduced.matches;
  function stop(reset = false) {
    win.cancelAnimationFrame(frame); frame = 0; last = null; pointer = null;
    stage.dataset.coboFloat = reduced.matches ? 'reduced' : 'paused';
    if (reset) elapsed = 0;
    if (reset) layers.forEach(layer => {
      layer.effect?.cancel(); layer.effect = null;
      layer.x = layer.y = layer.vx = layer.vy = layer.dx = layer.dy = 0;
    });
  }
  function tick(now) {
    frame = 0;
    if (!allowed()) { stop(reduced.matches); return; }
    const dt = last === null ? 0 : Math.min((now - last) / 1000, 1 / 30);
    last = now; elapsed += dt;
    // Read before writing, subtracting our own offset to avoid force feedback.
    const centers = pointer ? layers.map(layer => {
      const rect = layer.node.getBoundingClientRect();
      return { x: rect.left + rect.width / 2 - layer.dx, y: rect.top + rect.height / 2 - layer.dy };
    }) : [];
    layers.forEach((layer, index) => {
      let tx = 0, ty = 0;
      if (pointer) {
        const dx = centers[index].x - pointer.x, dy = centers[index].y - pointer.y;
        const distance = Math.hypot(dx, dy);
        const force = 12 * strength * Math.max(0, 1 - distance / 360);
        tx = dx / Math.max(distance, 1) * force;
        ty = dy / Math.max(distance, 1) * force;
      }
      // Damped spring, capped step and displacement keep rapid pointer changes bounded.
      for (const axis of ['x', 'y']) {
        const velocity = axis === 'x' ? 'vx' : 'vy', target = axis === 'x' ? tx : ty;
        layer[velocity] += ((target - layer[axis]) * 65 - layer[velocity] * 17) * dt;
        layer[axis] = Math.max(-14 * strength, Math.min(14 * strength, layer[axis] + layer[velocity] * dt));
      }
      const phase = index * 1.37, speed = .62 + index * .055;
      const ramp = Math.min(1, elapsed / 1.2);
      layer.dx = Math.sin(elapsed * speed + phase) * (index < 2 ? 3 : 4) * strength * ramp + layer.x;
      layer.dy = Math.sin(elapsed * (speed * .83) + phase + .7) * (index < 2 ? 5 : 7) * strength * ramp + layer.y;
      const pose = { translate: `${layer.dx.toFixed(3)}px ${layer.dy.toFixed(3)}px` };
      if (!layer.effect) {
        layer.effect = layer.node.animate([pose, pose], { duration: 1, fill: 'both', composite: 'add' });
        layer.effect.pause(); layer.effect.currentTime = 0;
      } else layer.effect.effect.setKeyframes([pose, pose]);
    });
    frame = win.requestAnimationFrame(tick);
  }
  function sync() {
    if (!allowed()) { stop(reduced.matches); return; }
    stage.dataset.coboFloat = 'running';
    if (!frame) frame = win.requestAnimationFrame(tick);
  }
  listen(pointerArea, 'pointermove', event => {
    if (!allowed() || !fine.matches || event.pointerType === 'touch') { pointer = null; return; }
    pointer = { x: event.clientX, y: event.clientY };
  });
  listen(pointerArea, 'pointerleave', () => { pointer = null; });
  listen(pointerArea, 'pointercancel', () => { pointer = null; });
  listen(win, 'blur', () => { pointer = null; });
  listen(fine, 'change', () => { pointer = null; });
  listen(reduced, 'change', sync);
  listen(doc, 'visibilitychange', sync);
  // Tab state is delivered synchronously, before IntersectionObserver catches up.
  const group = stage.closest('[data-cobo-tabs]');
  if (group) listen(group, 'cobo:statechange', () => {
    const rect = stage.getBoundingClientRect();
    visible = rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < win.innerHeight;
    pointer = null; sync();
  });
  if (win.IntersectionObserver) {
    const observer = new win.IntersectionObserver(([entry]) => { visible = entry.isIntersecting; sync(); });
    observer.observe(stage); cleanups.push(() => observer.disconnect());
  } else {
    const check = () => {
      const rect = stage.getBoundingClientRect();
      visible = rect.bottom > 0 && rect.top < win.innerHeight; sync();
    };
    listen(win, 'scroll', check); listen(win, 'resize', check); check();
  }
  const destroy = () => {
    stop(true); cleanups.forEach(cleanup => cleanup());
    floatingInstances.delete(stage); delete stage.dataset.coboFloat;
  };
  floatingInstances.set(stage, destroy);
  return destroy;
}

async function decodePanel(panel) {
  await Promise.all([...panel.querySelectorAll('img')].map(async image => {
    // Hidden panels may contain lazy images; a requested panel must actually load.
    image.loading = 'eager';
    if (image.decode) await image.decode();
    else if (!image.complete) await new Promise((resolve, reject) => {
      image.addEventListener('load', resolve, { once: true });
      image.addEventListener('error', reject, { once: true });
    });
    if (!image.naturalWidth) throw new Error('Capture unavailable');
  }));
}

export function initWebsite(root) {
  if (!root) return () => {};
  if (instances.has(root)) return instances.get(root);
  const win = root.ownerDocument.defaultView, doc = root.ownerDocument;
  const reduced = win.matchMedia('(prefers-reduced-motion: reduce)');
  const fine = win.matchMedia('(hover: hover) and (pointer: fine)');
  const cleanups = [], animations = new Set();
  let dead = false;
  function listen(target, type, fn, options) {
    target.addEventListener(type, fn, options);
    cleanups.push(() => target.removeEventListener(type, fn, options));
  }
  root.querySelectorAll('[data-fee-calculator]').forEach(calculator => {
    const slider = calculator.querySelector('input[type="range"]');
    const format = value => new Intl.NumberFormat('es-MX', { maximumFractionDigits: 0 }).format(value);
    const money = value => new Intl.NumberFormat('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value);
    const slots = ['sales', 'bbva', 'point'].map(key => {
      const node = calculator.querySelector('[data-fee-' + key + ']');
      node.classList.add('fee-number');
      const current = doc.createElement('span'); current.className = 'fee-digit';
      current.setAttribute('aria-hidden', 'true');
      node.replaceChildren(current);
      return { node, current };
    });
    let displayed = Number(slider.value), target = displayed, busy = false, frame = 0, generation = 0;
    let running = [];
    const values = sales => ['$' + format(sales), '−$' + money(Math.round(sales * 2.15) / 100), '−$' + money(Math.round(sales * 3.5) / 100)];
    function paint(sales, direction = 0) {
      const labels = values(sales);
      slots.forEach(({ node, current }, index) => {
        const old = current.textContent;
        current.textContent = labels[index];
        node.setAttribute('aria-label', labels[index]);
        if (!direction || old === labels[index]) return;
        const ghost = doc.createElement('span'); ghost.className = 'fee-digit fee-digit-out';
        ghost.textContent = old; ghost.setAttribute('aria-hidden', 'true'); node.append(ghost);
        const options = { duration: 150, easing: EASE };
        running.push(current.animate([
          { transform: `translateY(${direction * 65}%)`, opacity: 0 },
          { transform: 'translateY(0)', opacity: 1 },
        ], options), ghost.animate([
          { transform: 'translateY(0)', opacity: 1 },
          { transform: `translateY(${-direction * 65}%)`, opacity: 0 },
        ], { ...options, fill: 'forwards' }));
      });
    }
    function clearMotion() {
      running.forEach(animation => animation.cancel()); running = [];
      slots.forEach(({ node }) => node.querySelectorAll('.fee-digit-out').forEach(ghost => ghost.remove()));
    }
    function flush() {
      frame = 0;
      if (dead || busy || target === displayed) return;
      const direction = Math.sign(target - displayed), version = ++generation;
      const motion = !reduced.matches && !doc.hidden && typeof slots[0].current.animate === 'function';
      paint(target, motion ? direction : 0); displayed = target;
      if (!running.length) return;
      busy = true;
      Promise.allSettled(running.map(animation => animation.finished)).then(() => {
        if (dead || version !== generation) return;
        clearMotion(); busy = false;
        if (target !== displayed) frame = win.requestAnimationFrame(flush);
      });
    }
    function settleNumbers() {
      generation++; win.cancelAnimationFrame(frame); frame = 0;
      clearMotion(); busy = false; displayed = target; paint(target);
    }
    function update() {
      const sales = Number(slider.value); target = sales;
      slider.setAttribute('aria-valuetext', format(sales) + ' pesos al mes');
      slider.style.setProperty('--fee-progress', ((sales - 1000) / 99000 * 100) + '%');
      // Finish the current tiny transition, then render only the newest slider value.
      // Restarting an animation on every pointer event makes the numbers flicker.
      if (!busy && !frame) frame = win.requestAnimationFrame(flush);
    }
    slider.disabled = false;
    listen(slider, 'input', update);
    listen(reduced, 'change', settleNumbers);
    listen(doc, 'visibilitychange', settleNumbers);
    cleanups.push(settleNumbers);
    paint(displayed);
    update();
  });
  function animate(node, frames, options) {
    if (reduced.matches || doc.hidden || !node.animate) return null;
    const animation = node.animate(frames, { duration: 180, easing: EASE, ...options });
    animations.add(animation);
    animation.finished.then(() => animations.delete(animation), () => animations.delete(animation));
    return animation;
  }
  function settle() { animations.forEach(a => a.cancel()); animations.clear(); }
  listen(reduced, 'change', settle);
  listen(doc, 'visibilitychange', () => { if (doc.hidden) settle(); });

  root.querySelectorAll('[data-cobo-tabs]').forEach(group => {
    const buttons = [...group.querySelectorAll('[data-cobo-tab]')];
    const panels = [...group.querySelectorAll('[data-cobo-panel]')];
    const list = group.querySelector('[data-cobo-segments]');
    if (!buttons.length || !list || buttons.some(b => !panels.some(p => p.dataset.coboPanel === b.dataset.coboTab))) return;
    const values = buttons.map(b => b.dataset.coboTab);
    const initial = values.includes(group.dataset.coboActive) ? group.dataset.coboActive : values[0];
    let thumb = group.querySelector('[data-cobo-thumb]');
    if (!thumb) {
      thumb = doc.createElement('span'); thumb.dataset.coboThumb = ''; thumb.setAttribute('aria-hidden', 'true');
      list.prepend(thumb); cleanups.push(() => thumb.remove());
    }
    const status = doc.createElement('p');
    status.className = 'cobo-motion-status'; status.setAttribute('role', 'status');
    group.append(status); cleanups.push(() => status.remove());
    let panelAnimation, thumbAnimation, thumbRect;
    function positionThumb(value, moving = false) {
      const button = buttons.find(b => b.dataset.coboTab === value);
      if (!button || !list.getBoundingClientRect().width) return;
      const outer = list.getBoundingClientRect(), inner = button.getBoundingClientRect();
      const next = { x: inner.left - outer.left - list.clientLeft, y: inner.top - outer.top - list.clientTop, width: inner.width, height: inner.height };
      thumbAnimation?.cancel();
      Object.assign(thumb.style, { left: `${next.x}px`, top: `${next.y}px`, width: `${next.width}px`, height: `${next.height}px` });
      if (moving && thumbRect) {
        thumbAnimation = animate(thumb, [
          { transform: `translate(${thumbRect.x - next.x}px,${thumbRect.y - next.y}px) scaleX(${thumbRect.width / next.width})` },
          { transform: 'translate(0,0) scaleX(1)' },
        ], { duration: 320, easing: 'cubic-bezier(.2,.85,.2,1.04)' });
      }
      thumbRect = next;
    }
    function render(value, previous) {
      panelAnimation?.cancel();
      group.dataset.coboActive = value;
      group.removeAttribute('aria-busy'); status.textContent = '';
      buttons.forEach(button => {
        const selected = button.dataset.coboTab === value;
        button.setAttribute('aria-selected', String(selected));
        button.tabIndex = selected ? 0 : -1;
      });
      panels.forEach(panel => {
        const selected = panel.dataset.coboPanel === value;
        panel.hidden = !selected; panel.inert = !selected;
        // Screens remain opaque; their dedicated additive entrances provide depth.
        const copy = panel.querySelector('.copy');
        if (selected && previous !== undefined && copy) panelAnimation = animate(copy, [{ opacity: 0 }, { opacity: 1 }]);
        if (selected && previous !== undefined && group.dataset.coboTabs === 'cases') {
          panelAnimation = animate(panel.querySelector('img'), [{ opacity: .5, translate: '8px 0' }, { opacity: 1, translate: '0 0' }], { duration: 280 });
        }
      });
      positionThumb(value, previous !== undefined);
      if (previous !== undefined) group.dispatchEvent(new win.CustomEvent('cobo:statechange', {
        bubbles: true, detail: { group: group.dataset.coboTabs, previous, value },
      }));
    }
    const controller = createSelectionController({ values, initial,
      prepare: value => decodePanel(panels.find(p => p.dataset.coboPanel === value)),
      commit: render,
      error: () => {
        group.removeAttribute('aria-busy');
        status.textContent = 'No se pudo cargar la captura. Selecciona la opción para reintentar.';
      },
    });
    function select(value) {
      if (value !== controller.value) group.setAttribute('aria-busy', 'true');
      else { group.removeAttribute('aria-busy'); status.textContent = ''; }
      return controller.select(value);
    }
    buttons.forEach((button, index) => {
      listen(button, 'click', () => { void select(button.dataset.coboTab); });
      listen(button, 'keydown', event => {
        const next = nextTabIndex(event.key, index, buttons.length);
        if (next === null) return; // Native buttons already handle Enter/Space.
        event.preventDefault(); buttons[next].focus(); void select(buttons[next].dataset.coboTab);
      });
    });
    list.hidden = false;
    group.dataset.coboEnhanced = 'true';
    render(initial);
    if (win.ResizeObserver) {
      const resize = new win.ResizeObserver(() => positionThumb(controller.value));
      resize.observe(list); cleanups.push(() => resize.disconnect());
    }
    doc.fonts?.ready.then(() => { if (!dead) positionThumb(controller.value); });
    // Warm only a nearby group's alternate captures, not the entire page at boot.
    if (win.IntersectionObserver) {
      const preload = new win.IntersectionObserver(entries => {
        if (!entries.some(entry => entry.isIntersecting)) return;
        preload.disconnect(); panels.forEach(panel => { void decodePanel(panel).catch(() => {}); });
      }, { rootMargin: '300px' });
      preload.observe(group); cleanups.push(() => preload.disconnect());
    }
    cleanups.push(() => { controller.destroy(); panelAnimation?.cancel(); thumbAnimation?.cancel(); });
  });

  const reveal = node => {
    if (node.dataset.coboRevealed) return;
    node.dataset.coboRevealed = 'true';
    const kind = node.dataset.coboReveal;
    const distance = kind === 'hero' ? 18 : kind === 'footer' ? 8 : 10;
    const delay = Math.min(160, Math.max(0, Number(node.dataset.coboOrder) || 0) * 80);
    const targets = kind === 'footer' ? node.querySelectorAll('#footer-cta-title, [data-cobo-download]') : [node];
    targets.forEach((target, index) => animate(target, target.querySelector('[data-cobo-screen]')
      ? [{ translate: `0 ${distance}px` }, { translate: '0 0' }]
      : [{ opacity: .25, translate: `0 ${distance}px` }, { opacity: 1, translate: '0 0' }], {
      duration: kind === 'hero' ? 700 : 600, delay: kind === 'footer' ? delay + index * 90 : delay,
    }));
  };
  if (win.IntersectionObserver) {
    const observer = new win.IntersectionObserver(entries => entries.forEach(entry => {
      if (entry.isIntersecting) { reveal(entry.target); observer.unobserve(entry.target); }
    }), { threshold: .08 });
    root.querySelectorAll('[data-cobo-reveal], [data-cobo-stage]').forEach(node => observer.observe(node));
    cleanups.push(() => observer.disconnect());
  }

  // Presentation choreography never changes a capture's pixels or app state.
  const scenes = [...root.querySelectorAll('[data-cobo-showcase]')];
  root.querySelectorAll('[data-cobo-screen]').forEach(screen => {
    if (!screen.closest('[data-cobo-showcase]') && !scenes.includes(screen.parentElement)) scenes.push(screen.parentElement);
  });
  scenes.forEach(scene => {
    let seen = false, visible = false;
    const running = new Set();
    const sweep = doc.createElement('span');
    sweep.className = 'cobo-presentation-sweep'; sweep.setAttribute('aria-hidden', 'true');
    scene.append(sweep);
    const cues = [...scene.querySelectorAll('[data-cobo-journey-step] .import-label')].map(label => {
      const cue = doc.createElement('span'); cue.className = 'cobo-step-cue'; cue.setAttribute('aria-hidden', 'true');
      label.append(cue); return cue;
    });
    function stop() { running.forEach(animation => animation.cancel()); running.clear(); }
    function play() {
      stop();
      if (reduced.matches || doc.hidden || scene.closest('[hidden]')) return;
      const mobile = win.innerWidth < 700;
      const run = (node, frames, options) => {
        const animation = animate(node, frames, options);
        if (!animation) return;
        running.add(animation);
        animation.finished.then(() => running.delete(animation), () => running.delete(animation));
      };
      scene.querySelectorAll('[data-cobo-screen]').forEach((screen, index) => {
        const order = Math.min(2, Math.max(0, Number(screen.dataset.coboScreenOrder ?? index) || 0));
        run(screen, [
          { translate: `0 ${mobile ? 14 : 20}px`, rotate: mobile ? '0deg' : `${order % 2 ? 1 : -1}deg` },
          { translate: '0 0', rotate: '0deg' },
        ], { duration: 620, delay: order * 100, composite: 'add' });
      });
      run(sweep, [{ opacity: 0, scale: '.72 1' }, { opacity: .7, offset: .35 }, { opacity: 0, scale: '1.06 1' }], { duration: 1000 });
      cues.forEach((cue, index) => run(cue, [
        { scale: '0 1', opacity: 0 }, { scale: '1 1', opacity: 1, offset: .4 }, { scale: '1 1', opacity: 0 },
      ], { duration: 900, delay: index * 260 }));
    }
    if (win.IntersectionObserver) {
      const observer = new win.IntersectionObserver(entries => entries.forEach(entry => {
        visible = entry.isIntersecting;
        if (!visible) stop();
        else if (!seen && !doc.hidden) { seen = true; play(); }
      }), { threshold: .15 });
      observer.observe(scene); cleanups.push(() => observer.disconnect());
    }
    const group = scene.closest('[data-cobo-tabs]');
    if (group) listen(group, 'cobo:statechange', () => {
      if (scene.closest('[hidden]')) stop();
      else if (visible || scene.getBoundingClientRect().top < win.innerHeight && scene.getBoundingClientRect().bottom > 0) {
        seen = true; play();
      }
    });
    listen(reduced, 'change', stop);
    // A tab can become visible and leave the viewport between observer deliveries.
    listen(doc, 'scroll', () => {
      if (!running.size) return;
      const bounds = scene.getBoundingClientRect();
      if (bounds.bottom <= 0 || bounds.top >= win.innerHeight) stop();
    }, { passive: true, capture: true });
    listen(doc, 'visibilitychange', () => { if (doc.hidden) stop(); });
    cleanups.push(() => { stop(); sweep.remove(); cues.forEach(cue => cue.remove()); });
  });

  // Native details owns open/closed state. Fragment links only request opening.
  function openFAQFragment() {
    let id;
    try { id = decodeURIComponent(win.location.hash.slice(1)); } catch { return; }
    const target = id ? doc.getElementById(id) : null;
    const details = target?.closest('details[data-cobo-faq]');
    if (details && root.contains(details)) details.open = true;
  }
  listen(win, 'hashchange', openFAQFragment);
  listen(root, 'click', event => {
    const anchor = event.target.closest?.('a[href^="#"]');
    if (anchor && anchor.hash === win.location.hash) openFAQFragment();
  });
  openFAQFragment();

  // The answer's decoration never delays native disclosure.
  root.querySelectorAll('details[data-cobo-faq]').forEach(details => {
    let animation;
    listen(details, 'toggle', () => {
      animation?.cancel();
      const answer = details.querySelector('[data-cobo-answer]');
      if (details.open && answer) animation = animate(answer, [{ opacity: .4, translate: '0 -4px' }, { opacity: 1, translate: '0 0' }]);
    });
  });
  root.querySelectorAll('.hero-stage').forEach(stage => cleanups.push(initHeroFloat(stage, { win, doc, reduced, fine })));
  // One controller per panel: inactive sales/provider captures never keep a loop alive.
  root.querySelectorAll('[data-cobo-showcase="charge"], [data-cobo-showcase="provider"], [data-cobo-showcase="sales"] [data-cobo-panel]').forEach(stage => {
    cleanups.push(initHeroFloat(stage, {
      win, doc, reduced, fine, selector: 'img.capture[data-cobo-screen]', strength: .45,
      pointerArea: stage.closest('section') || stage,
    }));
  });
  // Each canvas gets its own renderer; the footer card's runs its own timeline, never the hero's.
  root.querySelectorAll('[data-cobo-shader]').forEach(canvas => cleanups.push(canvas.matches('[data-cobo-footer-shader]')
    ? initFooterShader(canvas, { win, doc, reduced })
    : initShader(canvas, { win, doc, reduced, fine })));
  root.dataset.coboMotion = 'ready';
  const destroy = () => { dead = true; settle(); cleanups.reverse().forEach(fn => fn()); instances.delete(root); delete root.dataset.coboMotion; };
  instances.set(root, destroy);
  return destroy;
}

// Shader implementation below retains the native-derived Paper Dithering math.
/*
 * Native Metal → GLSL specialization of Paper Shaders 0.0.82 Dithering.
 * Copyright 2026 Paper. Apache-2.0; assets/licenses/PaperShaders-*.
 * Two simplex octaves, Bayer 4×4, 2 CSS px cells, .38 scale, .95 speed.
 */
export function createShaderRenderer(canvas, win) {
  let gl;
  try { gl = canvas.getContext('webgl2', { alpha: true, antialias: false, powerPreference: 'low-power' }); } catch {}
  if (!gl) return null;
  const vertex = `#version 300 es
    in vec2 position;
    void main(){gl_Position=vec4(position,0.,1.);}`;
  const fragment = `#version 300 es
    precision highp float;
    uniform vec2 size;
    uniform float dpr, seconds, dark;
    uniform vec2 pointer;
    uniform float influence, edgeFade;
    out vec4 outColor;
    vec3 mod289(vec3 x){return x-floor(x/289.)*289.;}
    vec3 permute(vec3 x){return mod289(((x*34.)+1.)*x);}
    float simplex(vec2 v){
      const vec4 C=vec4(.211324865405187,.366025403784439,-.577350269189626,.024390243902439);
      vec2 i=floor(v+dot(v,C.yy));
      vec2 x0=v-i+dot(i,C.xx);
      vec2 i1=x0.x>x0.y?vec2(1,0):vec2(0,1);
      vec4 x12=x0.xyxy+C.xxzz; x12.xy-=i1;
      i=i-floor(i/289.)*289.;
      vec3 p=permute(permute(i.y+vec3(0,i1.y,1))+i.x+vec3(0,i1.x,1));
      vec3 m=max(.5-vec3(dot(x0,x0),dot(x12.xy,x12.xy),dot(x12.zw,x12.zw)),0.);
      m*=m;m*=m;
      vec3 x=2.*fract(p*C.www)-1.;
      vec3 h=abs(x)-.5;
      vec3 a0=x-floor(x+.5);
      m*=1.79284291400159-.85373472095314*(a0*a0+h*h);
      vec3 g;g.x=a0.x*x0.x+h.x*x0.y;g.yz=a0.yz*x12.xz+h.yz*x12.yw;
      return 130.*dot(m,g);
    }
    void main(){
      vec2 position=vec2(gl_FragCoord.x/dpr,size.y-gl_FragCoord.y/dpr);
      vec2 point=vec2(size.x-position.x,position.y);
      vec2 grid=(point-.5*size)/2.;
      vec2 snapped=(floor(grid)+.5)*2.;
      vec2 uv=(snapped/.38+.5)*.001;
      float t=.5*seconds*.95;
      float noise=.5*simplex(uv-vec2(0,.3*t))+.5*simplex(2.*uv+vec2(0,.32*t));
      float shape=smoothstep(.3,.9,.5+.5*noise);
      // Change the local shape, never the snapped dot grid or the welcome fade.
      float lens=1.-smoothstep(0.,160.,distance(position,pointer));
      shape=clamp(shape+.35*lens*influence,0.,1.);
      const int bayer[16]=int[16](0,8,2,10,12,4,14,6,3,11,1,9,15,7,13,5);
      ivec2 cell=ivec2(floor(fract(grid/4.)*4.));
      float threshold=float(bayer[cell.y*4+cell.x])/16.-.5;
      float dots=step(.5,shape+threshold);
      float fade=edgeFade<.5?1.:1.-clamp((position.y/size.y-65./482.)/((65.+422.*.7956)/482.-65./482.),0.,1.);
      vec3 color=mix(vec3(1.-dark),vec3(0,178./255.,1),dots);
      outColor=vec4(color*fade,fade);
    }`;
  function compile(type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source); gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      gl.deleteShader(shader); throw new Error('Shader unavailable');
    }
    return shader;
  }
  let program;
  try {
    program = gl.createProgram();
    gl.attachShader(program, compile(gl.VERTEX_SHADER, vertex));
    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, fragment));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('Shader unavailable');
  } catch {
    if (program) { gl.getAttachedShaders(program)?.forEach(shader => gl.deleteShader(shader)); gl.deleteProgram(program); }
    return null;
  }
  gl.useProgram(program);
  const buffer = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1,1,-1,-1,1,-1,1,1,-1,1,1]), gl.STATIC_DRAW);
  const position = gl.getAttribLocation(program, 'position');
  gl.enableVertexAttribArray(position); gl.vertexAttribPointer(position,2,gl.FLOAT,false,0,0);
  const uniforms = Object.fromEntries(['size','dpr','seconds','dark','pointer','influence','edgeFade'].map(key => [key,gl.getUniformLocation(program,key)]));

  let destroyed = false;
  return {
    /** Draws one frame; false when the canvas has no box (e.g. display:none). */
    draw({ seconds = 0, pointer = { x: -1000, y: -1000 }, influence = 0, edgeFade = 1, dark = true } = {}) {
      if (destroyed || gl.isContextLost()) return false;
      const { width, height } = canvas.getBoundingClientRect();
      if (!width || !height) return false;
      const dpr = Math.min(win.devicePixelRatio || 1, 1.5);
      const w = Math.round(width*dpr), h = Math.round(height*dpr);
      if (canvas.width !== w || canvas.height !== h) { canvas.width=w; canvas.height=h; gl.viewport(0,0,w,h); }
      gl.uniform2f(uniforms.size,width,height); gl.uniform1f(uniforms.dpr,dpr);
      gl.uniform1f(uniforms.seconds,seconds); gl.uniform1f(uniforms.dark,dark ? 1 : 0);
      gl.uniform2f(uniforms.pointer,pointer.x,pointer.y); gl.uniform1f(uniforms.influence,influence);
      gl.uniform1f(uniforms.edgeFade,edgeFade);
      gl.drawArrays(gl.TRIANGLES,0,6);
      canvas.dataset.renderer='webgl2';
      return true;
    },
    destroy(lost = false) {
      if (destroyed) return; destroyed = true;
      if (lost || gl.isContextLost()) return;
      gl.deleteBuffer(buffer); gl.getAttachedShaders(program)?.forEach(shader=>gl.deleteShader(shader)); gl.deleteProgram(program);
    },
  };
}

function initShader(canvas, { win, doc, reduced, fine }) {
  const renderer = createShaderRenderer(canvas, win);
  if (!renderer) { canvas.dataset.renderer = 'fallback'; canvas.dataset.motion = 'fallback'; return () => {}; }
  const cleanup = [];
  const on = (target, name, fn) => { target.addEventListener(name, fn); cleanup.push(() => target.removeEventListener(name, fn)); };
  let elapsed = 0, previous = null, frame = 0, visible = false, lost = false, dead = false;
  let lastDraw = 0;
  const pointer = { x: -1000, y: -1000, strength: 0 };
  function draw() {
    if (lost || dead) return;
    const still = reduced.matches || !fine.matches;
    renderer.draw({ seconds: still ? 0 : elapsed, pointer, influence: still ? 0 : pointer.strength });
  }
  function mode() { return shaderMode({ reduced: reduced.matches, fine: fine.matches, hidden: doc.hidden, visible, lost, elapsed }); }
  function tick(now) {
    frame = 0;
    if (mode() !== 'running') { sync(); return; }
    if (previous !== null) elapsed = Math.min(6, elapsed + Math.min((now-previous)/1000, .1));
    previous=now;
    if (now-lastDraw >= 1000/30 || elapsed >= 6) { draw(); lastDraw=now; }
    if (elapsed < 6) frame=win.requestAnimationFrame(tick);
    else { canvas.dataset.motion='settled'; pointer.strength=0; draw(); }
  }
  function sync() {
    win.cancelAnimationFrame(frame); frame=0; previous=null;
    const state=mode(); canvas.dataset.motion=state;
    if (state !== 'running') pointer.strength=0;
    if (state !== 'paused') draw();
    if (state === 'running') frame=win.requestAnimationFrame(tick);
  }
  if (win.IntersectionObserver) {
    const observer = new win.IntersectionObserver(([entry]) => { visible=entry.isIntersecting; sync(); });
    observer.observe(canvas); cleanup.push(() => observer.disconnect());
  } else visible=true;
  if (win.ResizeObserver) {
    const resize = new win.ResizeObserver(() => { if (!doc.hidden && visible) draw(); });
    resize.observe(canvas); cleanup.push(() => resize.disconnect());
  }
  on(reduced,'change',sync); on(fine,'change',sync); on(doc,'visibilitychange',sync);
  on(canvas,'webglcontextlost',event => { event.preventDefault(); lost=true; sync(); canvas.dataset.renderer='fallback'; });
  // Context restoration retains the static artwork; no reload loop or GPU retry storm.
  const hero = canvas.closest('[data-cobo-hero]') || canvas.parentElement;
  on(hero,'pointermove',event => {
    if (mode() !== 'running' || event.pointerType === 'touch') return;
    const rect=canvas.getBoundingClientRect();
    pointer.x=event.clientX-rect.left; pointer.y=event.clientY-rect.top; pointer.strength=.12;
  });
  on(hero,'pointerleave',() => { pointer.strength=0; if (visible && !doc.hidden) draw(); });
  sync();
  return () => {
    dead=true; win.cancelAnimationFrame(frame); cleanup.forEach(fn=>fn()); renderer.destroy(lost);
  };
}

/**
 * Footer card: the same dithering renderer clipped to the card. Its timeline drifts at a
 * baseline, eases up on hover/keyboard focus and back down on exit; `seconds` only ever
 * accumulates, so speed changes never jump or reset the pattern. Settles after idling.
 */
function initFooterShader(canvas, { win, doc, reduced }) {
  const card = canvas.closest('[data-cobo-footer]') || canvas.parentElement;
  const renderer = createShaderRenderer(canvas, win);
  const cleanup = [];
  const on = (target, name, fn) => { target.addEventListener(name, fn); cleanup.push(() => target.removeEventListener(name, fn)); };
  function publish(state) {
    canvas.dataset.motion = state;
    canvas.dataset.speed = speed.toFixed(2);
    canvas.dataset.time = seconds.toFixed(3);
    card.dataset.coboShaderBoost = String(state === 'boosted');
  }
  let seconds = 0, speed = FOOTER_SHADER.base, idle = 0, previous = null, frame = 0, lastDraw = 0;
  let visible = !win.IntersectionObserver, lost = !renderer, dead = false, hovered = false, focused = false;
  const engaged = () => hovered || focused;
  const mode = () => footerShaderMode({ reduced: reduced.matches, hidden: doc.hidden, visible, lost, engaged: engaged(), idle, speed });
  function draw() { if (!lost && !dead) renderer.draw({ seconds, edgeFade: 0 }); }
  function tick(now) {
    frame = 0;
    if (dead) return;
    const dt = previous === null ? 0 : Math.min((now - previous) / 1000, .1);
    previous = now;
    if (!engaged()) idle += dt;
    speed = easeSpeed(speed, footerShaderTarget({ engaged: engaged(), idle }), dt);
    seconds += dt * speed;
    const state = mode();
    if (state === 'boosted' || state === 'running') {
      if (now - lastDraw >= 1000/30) { draw(); lastDraw = now; publish(state); }
      frame = win.requestAnimationFrame(tick);
    } else sync();
  }
  function sync() {
    if (dead) return;
    win.cancelAnimationFrame(frame); frame = 0; previous = null;
    const state = mode();
    if (state === 'fallback') { canvas.dataset.renderer = 'fallback'; publish(state); return; }
    // Reduced motion keeps one static frame at whatever moment the timeline reached.
    if (state === 'reduced') speed = 0;
    if (state !== 'paused') draw();
    publish(state);
    if (state === 'boosted' || state === 'running') frame = win.requestAnimationFrame(tick);
  }
  function engage(kind, value) {
    if (kind === 'hover') hovered = value; else focused = value;
    if (engaged()) idle = 0;
    else if (!value) idle = 0; // A fresh exit returns to baseline before any idle settle.
    if (reduced.matches && speed !== 0) speed = 0;
    if (!frame) sync();
  }
  if (win.IntersectionObserver) {
    const observer = new win.IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      if (!visible) { hovered = false; focused = false; }
      sync();
    });
    observer.observe(canvas); cleanup.push(() => observer.disconnect());
  }
  if (win.ResizeObserver) {
    const resize = new win.ResizeObserver(() => { if (!doc.hidden && visible) draw(); });
    resize.observe(canvas); cleanup.push(() => resize.disconnect());
  }
  // Touch never boosts, so a tap can't leave the card stuck in a hover state.
  on(card, 'pointerenter', event => { if (event.pointerType !== 'touch') engage('hover', true); });
  on(card, 'pointerleave', event => { if (event.pointerType !== 'touch') engage('hover', false); });
  on(card, 'focusin', event => {
    const keyboard = event.target.matches?.(':focus-visible') ?? true;
    if (keyboard) engage('focus', true);
  });
  on(card, 'focusout', event => { if (!card.contains(event.relatedTarget)) engage('focus', false); });
  on(win, 'blur', () => { hovered = false; focused = false; idle = 0; sync(); });
  on(reduced, 'change', () => { if (!reduced.matches && speed === 0) speed = FOOTER_SHADER.base; idle = 0; sync(); });
  on(doc, 'visibilitychange', sync);
  on(canvas, 'webglcontextlost', event => { event.preventDefault(); lost = true; sync(); });
  sync();
  return () => {
    dead = true; win.cancelAnimationFrame(frame); cleanup.forEach(fn => fn()); renderer?.destroy(lost);
    delete card.dataset.coboShaderBoost;
    ['speed', 'time'].forEach(key => delete canvas.dataset[key]);
  };
}

if (typeof document !== 'undefined') {
  const boot = () => document.querySelectorAll('[data-cobo-website]').forEach(root => initWebsite(root));
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
}
