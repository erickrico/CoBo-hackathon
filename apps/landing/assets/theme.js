// Resolve before first paint. Storage is optional in private browsing.
(() => {
  let choice = 'system';
  try { choice = localStorage.getItem('cobo-theme') || 'system'; } catch {}
  if (!['system', 'light', 'dark'].includes(choice)) choice = 'system';
  const system = matchMedia('(prefers-color-scheme: dark)');
  window.coboTheme = { choice, apply(value) {
    this.choice = value;
    const theme = value === 'system' ? (system.matches ? 'dark' : 'light') : value;
    document.documentElement.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]').content = theme === 'dark' ? '#0c0c0d' : '#ffffff';
    document.querySelectorAll('.theme-image').forEach(img => { img.src = img.dataset[theme]; });
    window.dispatchEvent(new Event('cobo-theme'));
  }};
  coboTheme.apply(choice);
  system.addEventListener('change', () => { if (coboTheme.choice === 'system') coboTheme.apply('system'); });
})();
