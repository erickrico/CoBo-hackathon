import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareDemo } from '../scripts/prepare-demo.mjs';

test('judge preview packages existing relative modules, styles and fonts without credentials', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cobo-preview-'));
  try {
    prepareDemo(dir);
    const html = readFileSync(join(dir, 'index.html'), 'utf8');
    assert.match(html, /datos de ejemplo · sin pagos reales/);
    for (const file of ['app.js', 'model.js', 'icons.js', 'styles.css', 'fonts']) {
      assert.ok(existsSync(join(dir, file)), file);
    }
    assert.match(html, /src="\.\/app.js"/);
    assert.match(html, /href="\.\/styles.css"/);
    assert.doesNotMatch(readFileSync(join(dir, 'app.js'), 'utf8'), /fetch\(|XMLHttpRequest|iframe/i);
    assert.ok(!existsSync(join(dir, '.env')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
