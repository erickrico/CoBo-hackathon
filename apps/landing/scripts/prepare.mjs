import { cpSync, mkdirSync, rmSync } from 'node:fs';
mkdirSync('public', { recursive: true });
rmSync('public/demo', { recursive: true, force: true });
// Remove retired app-simulation scripts from incremental local builds.
for (const name of ['demo.js', 'native-demo.js', 'showcases.js', 'motion.js']) {
  rmSync(`public/assets/${name}`, { force: true });
}
cpSync('assets', 'public/assets', { recursive: true });
cpSync('styles.css', 'public/styles.css');
await import('./prepare-pwa.mjs');
