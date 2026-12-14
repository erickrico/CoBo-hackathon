// Presentation navigation only. Every amount and SVG is static HTML.
(() => {
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let animation;
  function reveal(scene) {
    animation?.cancel();
    if (!reduced.matches && scene?.animate) {
      animation = scene.animate([{opacity: .3}, {opacity: 1}], {duration: 350, easing: 'ease-out'});
    }
  }
  function select(buttons, scenes, value, buttonKey, sceneKey) {
    buttons.forEach(b => b.setAttribute('aria-pressed', String(b.dataset[buttonKey] === value)));
    scenes.forEach(scene => { scene.hidden = scene.dataset[sceneKey] !== value; if (!scene.hidden) reveal(scene); });
  }
  const story = document.querySelector('#happy-path');
  const steps = [...story.querySelectorAll('[data-story-step]')];
  const frames = [...story.querySelectorAll('[data-story-scene]')];
  const pause = document.querySelector('#story-pause');
  let step = 0, elapsed = 0, previous = performance.now(), paused = reduced.matches, visible = false;
  const syncPause = () => { pause.hidden = reduced.matches || step === 2; pause.textContent = paused ? 'Continuar recorrido' : 'Pausar recorrido'; };
  function showStep(next) {
    step = next; elapsed = 0;
    select(steps, frames, String(step), 'storyStep', 'storyScene');
    syncPause();
  }
  steps.forEach(button => button.addEventListener('click', () => { paused = true; showStep(Number(button.dataset.storyStep)); }));
  pause.addEventListener('click', () => { paused = !paused; syncPause(); });
  if ('IntersectionObserver' in window) new IntersectionObserver(entries => { visible = entries[0].isIntersecting; }, {threshold: .25}).observe(story);
  else visible = true;
  setInterval(() => {
    const now = performance.now(), delta = Math.min(now - previous, 250); previous = now;
    if (step === 2 || paused || reduced.matches || document.hidden || !visible || story.matches(':hover') || story.contains(document.activeElement)) return;
    elapsed += delta;
    if (elapsed >= 5500) showStep(step + 1);
  }, 200);
  reduced.addEventListener('change', () => { animation?.cancel(); paused = true; syncPause(); });
  document.addEventListener('visibilitychange', () => { if(document.hidden) animation?.cancel(); });
  syncPause();
  const featureButtons = [...document.querySelectorAll('[data-feature]')];
  const featureScenes = [...document.querySelectorAll('[data-feature-scene]')];
  featureButtons.forEach(button => button.addEventListener('click', () => select(featureButtons, featureScenes, button.dataset.feature, 'feature', 'featureScene')));
  const salesButtons = [...document.querySelectorAll('[data-sales-view]')];
  const salesScenes = [...document.querySelectorAll('[data-sales-scene]')];
  salesButtons.forEach(button => button.addEventListener('click', () => select(salesButtons, salesScenes, button.dataset.salesView, 'salesView', 'salesScene')));
  document.querySelectorAll('[data-device]').forEach(button => button.addEventListener('click', () => {
    document.querySelectorAll('[data-device]').forEach(b => b.setAttribute('aria-pressed', String(b === button)));
    document.querySelector('#mobile-showcase').hidden = button.dataset.device !== 'mobile';
    document.querySelector('#desktop-showcase').hidden = button.dataset.device !== 'desktop';
  }));
})();
