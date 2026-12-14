// Optional judge preview: package the existing local dashboard, never backend credentials.
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export function prepareDemo(destination = resolve(here, '../public/demo')) {
  const source = resolve(here, '../../web');
  mkdirSync(destination, { recursive: true });
  for (const name of ['app.js', 'model.js', 'icons.js', 'styles.css', 'fonts']) {
    cpSync(join(source, name), join(destination, name), { recursive: true });
  }
  const html = readFileSync(join(source, 'index.html'), 'utf8')
    .replace('<body>', '<body>\n  <p role="note" style="margin:0;padding:12px 24px;border-bottom:1px solid #ddd;font:13px Inter,sans-serif">Vista de prueba · datos de ejemplo · sin pagos reales. Los cambios se reinician al recargar.</p>');
  writeFileSync(join(destination, 'index.html'), html);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) prepareDemo();
