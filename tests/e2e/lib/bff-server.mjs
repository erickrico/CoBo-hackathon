import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '../../..');
export const DEFAULT_LANDING_DIR = path.resolve(REPO_ROOT, 'apps/landing');

const inProcessBuilds = new Map();

function maxMtimeMs(targetPath) {
  if (!fs.existsSync(targetPath)) return 0;
  const stat = fs.statSync(targetPath);
  if (!stat.isDirectory()) return stat.mtimeMs;
  let max = stat.mtimeMs;
  for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.next') continue;
    const childMax = maxMtimeMs(path.join(targetPath, entry.name));
    if (childMax > max) max = childMax;
  }
  return max;
}

export function isLandingBuildStale(landingDir = DEFAULT_LANDING_DIR) {
  const buildIdPath = path.join(landingDir, '.next', 'BUILD_ID');
  const manifestPath = path.join(landingDir, '.next', 'app-path-routes-manifest.json');
  const publicStylesPath = path.join(landingDir, 'public', 'styles.css');
  if (!fs.existsSync(buildIdPath) || !fs.existsSync(manifestPath) || !fs.existsSync(publicStylesPath)) {
    return true;
  }
  const buildMtime = fs.statSync(buildIdPath).mtimeMs;
  const watched = ['app', 'lib', 'email', 'assets', 'scripts', 'next.config.mjs', 'package.json', 'index.html', 'styles.css'];
  for (const item of watched) {
    if (maxMtimeMs(path.join(landingDir, item)) > buildMtime) {
      return true;
    }
  }
  return false;
}

function getLandingLockPaths(landingDir) {
  const resolved = path.resolve(landingDir);
  let canonical = resolved;
  try {
    canonical = fs.realpathSync(resolved);
  } catch {
    // directory may not exist yet; use resolved path
  }
  const hash = crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 16);
  const lockDir = path.join(os.tmpdir(), `cobo-e2e-next-build-${hash}.lock`);
  return {
    canonical,
    lockDir,
    metaPath: path.join(lockDir, 'owner.json'),
  };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function tryBreakStaleLock(lockDir, metaPath, { staleMs = 180_000, missingMetaGraceMs = 5_000 } = {}) {
  let dirStat;
  try {
    dirStat = fs.statSync(lockDir);
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    throw err;
  }

  let isStale = false;
  let metaRaw = null;
  try {
    metaRaw = fs.readFileSync(metaPath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      if (Date.now() - dirStat.mtimeMs > missingMetaGraceMs) {
        isStale = true;
      }
    } else {
      throw err;
    }
  }

  if (metaRaw !== null) {
    try {
      const meta = JSON.parse(metaRaw);
      const pidAlive = isPidAlive(meta?.pid);
      const ageMs = typeof meta?.createdAt === 'number' ? Date.now() - meta.createdAt : Date.now() - dirStat.mtimeMs;
      if (!pidAlive || ageMs > staleMs) {
        isStale = true;
      }
    } catch {
      if (Date.now() - dirStat.mtimeMs > missingMetaGraceMs) {
        isStale = true;
      }
    }
  }

  if (!isStale) return false;

  const tomb = `${lockDir}.stale-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.renameSync(lockDir, tomb);
  } catch (err) {
    if (err?.code === 'ENOENT') return true;
    return false;
  }
  try {
    fs.rmSync(tomb, { recursive: true, force: true });
  } catch {
    // best-effort cleanup
  }
  return true;
}

async function acquireBuildLock(landingDir, { timeoutMs = 180_000, staleMs = 180_000, pollMs = 100 } = {}) {
  const { lockDir, metaPath } = getLandingLockPaths(landingDir);
  const deadline = Date.now() + timeoutMs;

  while (true) {
    const token = crypto.randomBytes(8).toString('hex');
    try {
      fs.mkdirSync(lockDir, { mode: 0o755 });
      const meta = {
        pid: process.pid,
        token,
        landingDir: path.resolve(landingDir),
        createdAt: Date.now(),
      };
      fs.writeFileSync(metaPath, JSON.stringify(meta), 'utf8');

      let released = false;
      const releaseSync = () => {
        if (released) return;
        released = true;
        try {
          const current = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
          if (current?.pid === process.pid && current?.token === token) {
            fs.rmSync(lockDir, { recursive: true, force: true });
          }
        } catch {
          // already removed or broken; never remove another owner's lock
        }
      };

      process.once('exit', releaseSync);
      return () => {
        process.off('exit', releaseSync);
        releaseSync();
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
    }

    const broke = tryBreakStaleLock(lockDir, metaPath, { staleMs });
    if (broke) continue;

    if (Date.now() >= deadline) {
      let ownerInfo = '';
      try {
        ownerInfo = ` (holder: ${fs.readFileSync(metaPath, 'utf8')})`;
      } catch {
        // ignore
      }
      throw new Error(`Timed out after ${timeoutMs}ms waiting for Next.js build lock at ${lockDir}${ownerInfo}`);
    }

    await sleep(pollMs);
  }
}

function runChildProcess(cmd, args, { cwd, env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      if (stdout.length > 65536) stdout = stdout.slice(-65536);
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 65536) stderr = stderr.slice(-65536);
    });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }
      const err = new Error(
        `Command failed (${signal ? `signal ${signal}` : `exit ${code}`}): ${cmd} ${args.join(' ')}\n${stderr || stdout}`.trim()
      );
      err.code = code;
      err.signal = signal;
      err.stdout = stdout;
      err.stderr = stderr;
      reject(err);
    });
  });
}

export async function ensureLandingBuilt(landingDir = DEFAULT_LANDING_DIR) {
  if (process.env.COBO_E2E_SKIP_BUILD === '1') return false;

  const { canonical, lockDir } = getLandingLockPaths(landingDir);
  const existing = inProcessBuilds.get(canonical);
  if (existing) return existing;

  const buildPromise = (async () => {
    // Fast path: only skip lock if build is fresh AND no E2E build lock is currently active
    if (!isLandingBuildStale(landingDir) && !fs.existsSync(lockDir)) {
      return false;
    }

    const release = await acquireBuildLock(landingDir);
    try {
      // Re-check inside lock: a preceding process may have finished building while we waited
      if (!isLandingBuildStale(landingDir)) {
        return false;
      }

      const env = {
        PATH: process.env.PATH || '',
        HOME: process.env.HOME || '',
        TMPDIR: process.env.TMPDIR || '',
        NODE_ENV: 'production',
        NEXT_TELEMETRY_DISABLED: '1',
      };
      const nextBin = path.join(landingDir, 'node_modules', '.bin', 'next');
      const retryDeadline = Date.now() + 120_000;

      while (true) {
        await runChildProcess(process.execPath, [path.join(landingDir, 'scripts', 'prepare.mjs')], {
          cwd: landingDir,
          env,
        });
        try {
          await runChildProcess(nextBin, ['build'], {
            cwd: landingDir,
            env,
          });
          return true;
        } catch (err) {
          const combined = `${err?.stderr || ''}\n${err?.stdout || ''}\n${err?.message || ''}`;
          const isExternalNextLock = /Another next build process is already running/i.test(combined);
          if (isExternalNextLock && Date.now() < retryDeadline) {
            await sleep(500);
            if (!isLandingBuildStale(landingDir)) {
              return false;
            }
            continue;
          }
          throw err;
        }
      }
    } finally {
      release();
    }
  })();

  inProcessBuilds.set(canonical, buildPromise);
  try {
    return await buildPromise;
  } finally {
    if (inProcessBuilds.get(canonical) === buildPromise) {
      inProcessBuilds.delete(canonical);
    }
  }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function startBffServer({
  volcanoApiUrl,
  anonKey,
  landingDir = DEFAULT_LANDING_DIR,
  port = 0,
  mode = process.env.COBO_E2E_BFF_MODE || 'start',
  autoBuild = true,
  extraEnv = {},
} = {}) {
  if (!volcanoApiUrl) throw new Error('startBffServer requires volcanoApiUrl');
  if (!anonKey) throw new Error('startBffServer requires anonKey');

  if (mode === 'start' && autoBuild) {
    await ensureLandingBuilt(landingDir);
  } else if (mode === 'dev' && !fs.existsSync(path.join(landingDir, 'public'))) {
    execFileSync(process.execPath, [path.join(landingDir, 'scripts', 'prepare.mjs')], {
      cwd: landingDir,
      stdio: 'pipe',
    });
  }

  const chosenPort = port || (await getFreePort());
  const nextBin = path.join(landingDir, 'node_modules', '.bin', 'next');
  if (!fs.existsSync(nextBin)) {
    throw new Error(`Next.js binary not found at ${nextBin}`);
  }

  const childEnv = {
    PATH: process.env.PATH || '',
    HOME: process.env.HOME || '',
    TMPDIR: process.env.TMPDIR || '',
    TZ: process.env.TZ || 'UTC',
    NODE_ENV: mode === 'dev' ? 'development' : 'production',
    NEXT_TELEMETRY_DISABLED: '1',
    HOSTNAME: '0.0.0.0',
    PORT: String(chosenPort),
    VOLCANO_API_URL: volcanoApiUrl,
    COBO_AUTH_ANON_KEY: anonKey,
    ...extraEnv,
  };

  const child = spawn(nextBin, [mode, '-H', '0.0.0.0', '-p', String(chosenPort)], {
    cwd: landingDir,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdoutBuf = '';
  let stderrBuf = '';
  child.stdout?.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    if (stdoutBuf.length > 16384) stdoutBuf = stdoutBuf.slice(-16384);
  });
  child.stderr?.on('data', (chunk) => {
    stderrBuf += chunk.toString('utf8');
    if (stderrBuf.length > 16384) stderrBuf = stderrBuf.slice(-16384);
  });

  let exited = false;
  let exitCode = null;
  child.on('exit', (code) => {
    exited = true;
    exitCode = code;
  });

  const url = `http://127.0.0.1:${chosenPort}`;
  const deadline = Date.now() + 30000;
  let ready = false;
  while (Date.now() < deadline) {
    if (exited) {
      throw new Error(
        `apps/landing (${mode}) exited prematurely with code ${exitCode}.\nSTDOUT:\n${stdoutBuf}\nSTDERR:\n${stderrBuf}`
      );
    }
    try {
      const res = await fetch(`${url}/`, { redirect: 'manual', signal: AbortSignal.timeout(1500) });
      if (res.status >= 200 && res.status < 500) {
        ready = true;
        break;
      }
    } catch {
      // keep polling
    }
    await sleep(100);
  }

  if (!ready) {
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
    throw new Error(`Timed out waiting for apps/landing at ${url}\nSTDOUT:\n${stdoutBuf}\nSTDERR:\n${stderrBuf}`);
  }

  let stopped = false;
  async function stop() {
    if (stopped || exited) return;
    stopped = true;
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        resolve();
      }, 5000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        child.kill('SIGTERM');
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  }

  return {
    url,
    port: chosenPort,
    pid: child.pid,
    mode,
    stop,
  };
}

export function createCookieJar() {
  const map = new Map();

  function applySetCookie(headerValue) {
    if (typeof headerValue !== 'string' || !headerValue.trim()) return;
    const parts = headerValue.split(';').map((p) => p.trim());
    const first = parts[0];
    const eq = first.indexOf('=');
    if (eq <= 0) return;
    const name = first.slice(0, eq).trim();
    const val = first.slice(eq + 1).trim();

    let expired = false;
    for (const attr of parts.slice(1)) {
      const aEq = attr.indexOf('=');
      const aName = (aEq < 0 ? attr : attr.slice(0, aEq)).trim().toLowerCase();
      const aVal = aEq < 0 ? '' : attr.slice(aEq + 1).trim();
      if (aName === 'max-age') {
        const n = Number(aVal);
        if (Number.isFinite(n) && n <= 0) expired = true;
      } else if (aName === 'expires') {
        const t = Date.parse(aVal);
        if (Number.isFinite(t) && t <= Date.now()) expired = true;
      }
    }

    if (expired || val === '') {
      map.delete(name);
    } else {
      map.set(name, val);
    }
  }

  function applyHeaders(headers) {
    if (!headers) return;
    if (typeof headers.getSetCookie === 'function') {
      for (const sc of headers.getSetCookie()) applySetCookie(sc);
      return;
    }
    const raw = headers['set-cookie'];
    if (Array.isArray(raw)) {
      for (const sc of raw) applySetCookie(sc);
    } else if (typeof raw === 'string') {
      applySetCookie(raw);
    }
  }

  return {
    get(name) {
      return map.get(name);
    },
    set(name, value) {
      map.set(name, value);
    },
    delete(name) {
      map.delete(name);
    },
    clear() {
      map.clear();
    },
    entries() {
      return [...map.entries()];
    },
    toHeader() {
      if (map.size === 0) return '';
      return [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    },
    applySetCookie,
    applyHeaders,
  };
}

export async function bffFetch(
  baseUrl,
  reqPath,
  {
    method = 'GET',
    jar = null,
    json = undefined,
    body = undefined,
    headers = {},
    sameOrigin = true,
    redirect = 'manual',
    originOverride = null,
  } = {}
) {
  const upperMethod = method.toUpperCase();
  const baseOrigin = new URL(baseUrl).origin;
  const url = reqPath.startsWith('http://') || reqPath.startsWith('https://')
    ? reqPath
    : `${baseOrigin}${reqPath.startsWith('/') ? '' : '/'}${reqPath}`;

  const outHeaders = new Headers(headers);
  if (jar) {
    const cookieHeader = jar.toHeader();
    if (cookieHeader && !outHeaders.has('cookie')) {
      outHeaders.set('cookie', cookieHeader);
    }
  }

  if (sameOrigin && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(upperMethod)) {
    if (!outHeaders.has('origin')) outHeaders.set('origin', originOverride || baseOrigin);
    if (!outHeaders.has('sec-fetch-site')) outHeaders.set('sec-fetch-site', 'same-origin');
  }

  let finalBody = body;
  if (json !== undefined) {
    finalBody = JSON.stringify(json);
    if (!outHeaders.has('content-type')) {
      outHeaders.set('content-type', 'application/json');
    }
  }

  const response = await fetch(url, {
    method: upperMethod,
    headers: outHeaders,
    body: upperMethod === 'GET' || upperMethod === 'HEAD' ? undefined : finalBody,
    redirect,
  });

  if (jar) {
    jar.applyHeaders(response.headers);
  }

  const contentType = String(response.headers.get('content-type') || '').toLowerCase();
  let bodyText = '';
  let bodyBuffer = null;
  if (contentType.startsWith('image/') || contentType === 'application/octet-stream') {
    bodyBuffer = Buffer.from(await response.arrayBuffer());
  } else {
    bodyText = await response.text();
  }

  let parsedJson = null;
  if (bodyText && (contentType.includes('application/json') || bodyText.trim().startsWith('{') || bodyText.trim().startsWith('['))) {
    try {
      parsedJson = JSON.parse(bodyText);
    } catch {
      parsedJson = null;
    }
  }

  return {
    status: response.status,
    headers: response.headers,
    bodyText,
    bodyBuffer,
    json: parsedJson,
    response,
  };
}
