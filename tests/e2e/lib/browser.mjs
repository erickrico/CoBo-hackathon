import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '../../..');
export const DEFAULT_WEB_DIR = path.resolve(REPO_ROOT, 'apps/web');

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.ttf': 'font/ttf',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
});

export function resolvePlaywrightCorePath() {
  if (process.env.PLAYWRIGHT_CORE_PATH) {
    const p = path.resolve(process.env.PLAYWRIGHT_CORE_PATH);
    if (!fs.existsSync(p)) {
      throw new Error(`PLAYWRIGHT_CORE_PATH does not exist: ${p}`);
    }
    return p;
  }

  try {
    const resolved = import.meta.resolve('playwright-core');
    const fsPath = resolved.startsWith('file://') ? fileURLToPath(resolved) : resolved;
    if (fs.existsSync(fsPath)) return fsPath;
  } catch {
    // fallback below
  }

  const candidates = [
    path.resolve(process.execPath, '../../lib/node_modules/agent-browser/node_modules/playwright-core/index.mjs'),
    path.resolve(process.execPath, '../../lib/node_modules/playwright-core/index.mjs'),
  ];

  try {
    const npmGlobal = execFileSync('npm', ['root', '-g'], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
    if (npmGlobal) {
      candidates.push(
        path.join(npmGlobal, 'agent-browser/node_modules/playwright-core/index.mjs'),
        path.join(npmGlobal, 'playwright-core/index.mjs')
      );
    }
  } catch {
    // ignore npm root failure
  }

  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }

  throw new Error(
    `Could not locate playwright-core. Checked PLAYWRIGHT_CORE_PATH and:\n  - ${candidates.join('\n  - ')}`
  );
}

function findHeadlessShellInDir(dir) {
  const rels = [
    'chrome-headless-shell-mac-arm64/chrome-headless-shell',
    'chrome-headless-shell-mac-x64/chrome-headless-shell',
    'chrome-headless-shell-linux64/chrome-headless-shell',
    'chrome-mac/chrome-headless-shell',
  ];
  for (const rel of rels) {
    const full = path.join(dir, rel);
    if (fs.existsSync(full)) return full;
  }
  return null;
}

function findChromeForTestingInDir(dir) {
  const rels = [
    'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    'chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    'chrome-linux64/chrome',
    'chrome-linux/chrome',
  ];
  for (const rel of rels) {
    const full = path.join(dir, rel);
    if (fs.existsSync(full)) return full;
  }
  return null;
}

export function resolveChromiumExecutable(playwrightCorePathOrDir) {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    const p = path.resolve(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH);
    if (!fs.existsSync(p)) {
      throw new Error(`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH does not exist: ${p}`);
    }
    return p;
  }

  const coreDir = playwrightCorePathOrDir
    ? fs.statSync(playwrightCorePathOrDir).isDirectory()
      ? playwrightCorePathOrDir
      : path.dirname(playwrightCorePathOrDir)
    : path.dirname(resolvePlaywrightCorePath());

  const cacheRoots = [
    path.join(os.homedir(), 'Library/Caches/ms-playwright'),
    path.join(os.homedir(), '.cache/ms-playwright'),
  ].filter((d) => fs.existsSync(d));

  // 1. Prefer exact revision from playwright-core/browsers.json
  const browsersJsonPath = path.join(coreDir, 'browsers.json');
  if (fs.existsSync(browsersJsonPath)) {
    try {
      const data = JSON.parse(fs.readFileSync(browsersJsonPath, 'utf8'));
      const browsers = Array.isArray(data.browsers) ? data.browsers : [];
      const shellEntry = browsers.find((b) => b.name === 'chromium-headless-shell') || browsers.find((b) => b.name === 'chromium');
      if (shellEntry?.revision) {
        for (const root of cacheRoots) {
          const exactShell = findHeadlessShellInDir(path.join(root, `chromium_headless_shell-${shellEntry.revision}`));
          if (exactShell) return exactShell;
          const exactChrome = findChromeForTestingInDir(path.join(root, `chromium-${shellEntry.revision}`));
          if (exactChrome) return exactChrome;
        }
      }
    } catch {
      // ignore malformed browsers.json
    }
  }

  // 2. Scan ms-playwright cache descending by revision
  for (const root of cacheRoots) {
    const entries = fs.readdirSync(root);
    const shells = entries
      .map((name) => ({ name, m: /^chromium_headless_shell-(\d+)$/.exec(name) }))
      .filter((x) => x.m)
      .sort((a, b) => Number(b.m[1]) - Number(a.m[1]));
    for (const { name } of shells) {
      const bin = findHeadlessShellInDir(path.join(root, name));
      if (bin) return bin;
    }

    const chromes = entries
      .map((name) => ({ name, m: /^chromium-(\d+)$/.exec(name) }))
      .filter((x) => x.m)
      .sort((a, b) => Number(b.m[1]) - Number(a.m[1]));
    for (const { name } of chromes) {
      const bin = findChromeForTestingInDir(path.join(root, name));
      if (bin) return bin;
    }
  }

  // 3. System Chrome fallbacks
  const systemPaths = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/chromium',
    '/usr/bin/google-chrome',
  ];
  for (const sysPath of systemPaths) {
    if (fs.existsSync(sysPath)) return sysPath;
  }

  throw new Error('Could not find Chromium or Chrome executable for Playwright.');
}

function isBffProxiedPath(pathname) {
  return (
    pathname.startsWith('/api/') ||
    pathname.startsWith('/auth/') ||
    pathname === '/confirm' ||
    pathname.startsWith('/confirm/') ||
    pathname === '/reset' ||
    pathname.startsWith('/reset/') ||
    pathname === '/email-change' ||
    pathname.startsWith('/email-change/') ||
    pathname.startsWith('/.well-known/')
  );
}

export async function startWebProxyServer({
  bffUrl,
  webDir = DEFAULT_WEB_DIR,
  port = 0,
} = {}) {
  if (!bffUrl) throw new Error('startWebProxyServer requires bffUrl');
  const resolvedWebDir = path.resolve(webDir);
  const bffTarget = new URL(bffUrl);
  const bffOrigin = bffTarget.origin;

  let proxyOrigin = '';
  const server = http.createServer((req, res) => {
    const parsedUrl = new URL(req.url, 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;

    if (isBffProxiedPath(pathname)) {
      // Preserve Host, Origin, Cookie, Sec-Fetch-Site, Content-Type
      const proxyReq = http.request(
        {
          hostname: bffTarget.hostname,
          port: Number(bffTarget.port) || 80,
          path: req.url,
          method: req.method,
          headers: req.headers,
        },
        (proxyRes) => {
          const outHeaders = { ...proxyRes.headers };
          if (typeof outHeaders.location === 'string' && outHeaders.location.startsWith(bffOrigin)) {
            outHeaders.location = proxyOrigin + outHeaders.location.slice(bffOrigin.length);
          }
          res.writeHead(proxyRes.statusCode || 502, outHeaders);
          proxyRes.pipe(res);
        }
      );
      proxyReq.on('error', (err) => {
        if (!res.headersSent) {
          res.writeHead(502, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'TRANSPORT_ERROR', message: err.message } }));
        }
      });
      req.pipe(proxyReq);
      return;
    }

    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    let decodedPath;
    try {
      decodedPath = decodeURIComponent(pathname);
    } catch {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }

    const rel = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
    const resolvedFile = path.resolve(resolvedWebDir, rel);
    if (resolvedFile !== resolvedWebDir && !resolvedFile.startsWith(resolvedWebDir + path.sep)) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    let finalPath = resolvedFile;
    if (fs.existsSync(finalPath) && fs.statSync(finalPath).isDirectory()) {
      finalPath = path.join(finalPath, 'index.html');
    }
    if (!fs.existsSync(finalPath) || !fs.statSync(finalPath).isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    const ext = path.extname(finalPath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const data = fs.readFileSync(finalPath);
    res.writeHead(200, {
      'content-type': contentType,
      'content-length': data.length,
      'cache-control': 'no-store',
    });
    if (method === 'HEAD') {
      res.end();
    } else {
      res.end(data);
    }
  });

  await new Promise((resolve, reject) => {
    server.listen(port, '127.0.0.1', () => resolve());
    server.on('error', reject);
  });
  const boundPort = server.address().port;
  proxyOrigin = `http://127.0.0.1:${boundPort}`;

  return {
    url: proxyOrigin,
    port: boundPort,
    async stop() {
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

export async function resolveDashboardUrl(bffUrl, webProxyUrl, { url = null } = {}) {
  if (url) return url;
  if (process.env.COBO_E2E_DASHBOARD_URL) return process.env.COBO_E2E_DASHBOARD_URL;

  const cleanBff = bffUrl.replace(/\/+$/, '');
  for (const candidatePath of ['/dashboard', '/app']) {
    try {
      const res = await fetch(`${cleanBff}${candidatePath}`, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(2000),
      });
      if (res.status === 200) {
        const text = await res.text();
        if (text.includes('id="navigation"') || text.includes('id="main"') || text.includes('CoBo')) {
          return `${cleanBff}${candidatePath}`;
        }
      }
    } catch {
      // fallback to webProxyUrl
    }
  }
  return `${webProxyUrl.replace(/\/+$/, '')}/`;
}

export async function launchBrowser({ executablePath = null } = {}) {
  const corePath = resolvePlaywrightCorePath();
  const exePath = executablePath || resolveChromiumExecutable(corePath);
  const pwModule = await import(pathToFileURL(corePath).href);
  const chromium = pwModule.chromium || pwModule.default?.chromium;
  if (!chromium) {
    throw new Error(`playwright-core at ${corePath} did not export chromium`);
  }

  const browser = await chromium.launch({
    headless: true,
    executablePath: exePath,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });

  async function openPage(
    url,
    {
      viewport = { width: 1440, height: 900 },
      waitUntil = 'networkidle',
      attachListeners = true,
      contextOptions = {},
    } = {}
  ) {
    const context = await browser.newContext({ viewport, ...contextOptions });
    const consoleErrors = [];
    const pageErrors = [];
    let page;

    try {
      page = await context.newPage();

      if (attachListeners) {
        page.on('console', (msg) => {
          if (msg.type() === 'error') {
            consoleErrors.push(msg.text());
          }
        });
        page.on('pageerror', (err) => {
          pageErrors.push(err?.message || String(err));
        });
      }

      await page.goto(url, { waitUntil });
    } catch (err) {
      try {
        await context.close();
      } catch {
        // preserve original navigation/setup error
      }
      throw err;
    }

    return {
      context,
      page,
      consoleErrors,
      pageErrors,
      assertNoRuntimeErrors() {
        if (consoleErrors.length > 0 || pageErrors.length > 0) {
          throw new Error(
            `Browser runtime errors detected:\nconsoleErrors=${JSON.stringify(consoleErrors)}\npageErrors=${JSON.stringify(pageErrors)}`
          );
        }
      },
      async close() {
        await context.close();
      },
    };
  }

  return {
    browser,
    corePath,
    executablePath: exePath,
    newContext: (opts) => browser.newContext(opts),
    openPage,
    async close() {
      await browser.close();
    },
  };
}
