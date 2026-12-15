import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../pwa/', import.meta.url));
const dest = fileURLToPath(new URL('../public/app/', import.meta.url));
await mkdir(dest, { recursive: true });
const bundle = await build({
  entryPoints: [join(source, 'app.jsx')], outdir: dest, bundle: true, minify: true,
  format: 'esm', jsx: 'automatic', target: ['safari16.4', 'chrome100'], metafile: true,
  entryNames: '[name]-[hash]', assetNames: 'assets/[name]-[hash]',
  loader: { '.svg': 'file', '.ttf': 'file' }, define: { 'process.env.NODE_ENV': '"production"' },
});
const entries = Object.keys(bundle.metafile.outputs);
const script = basename(entries.find(name => name.endsWith('.js')));
const style = basename(entries.find(name => name.endsWith('.css')));
const html = (await readFile(join(source, 'index.html'), 'utf8'))
  .replace('__SCRIPT__', script).replace('__STYLE__', style);
await writeFile(join(dest, 'index.html'), html);
const staticFiles = ['manifest.webmanifest', 'icon-180.png', 'icon-192.png', 'icon-512.png'];
for (const name of staticFiles) await copyFile(join(source, name), join(dest, name));
const files = ['index.html', ...staticFiles, ...entries.map(name => relative(dest, name))].sort();
const revision = createHash('sha256');
for (const name of files) revision.update(name).update(await readFile(join(dest, name)));
const worker = await readFile(join(source, 'sw.js'), 'utf8');
revision.update(worker);
await writeFile(join(dest, 'sw.js'), worker
  .replace('__REVISION__', revision.digest('hex').slice(0, 16))
  .replace('__PUBLIC_FILES__', JSON.stringify(files.map(name => './' + name))));
