'use strict';

const { parentPort } = require('node:worker_threads');
const http2 = require('node:http2');

if (!parentPort) {
  throw new Error('function-worker.cjs must be run inside a worker_thread');
}

const originalFetch = globalThis.fetch.bind(globalThis);

function rewriteUrlAndHeaders(rawUrl) {
  const peyUrl = process.env.E2E_PEY_URL;
  const googleOAuthUrl = process.env.E2E_GOOGLE_OAUTH_URL;
  const googleSheetsUrl = process.env.E2E_GOOGLE_SHEETS_URL;

  if (peyUrl && rawUrl.startsWith('https://api.pey.mx')) {
    return {
      url: peyUrl + rawUrl.slice('https://api.pey.mx'.length),
      extraHeaders: { 'x-e2e-pey-target': 'production' },
    };
  }
  if (peyUrl && rawUrl.startsWith('https://api.dev.pey.mx')) {
    return {
      url: peyUrl + rawUrl.slice('https://api.dev.pey.mx'.length),
      extraHeaders: { 'x-e2e-pey-target': 'sandbox' },
    };
  }
  if (googleOAuthUrl) {
    for (const prefix of [
      'https://oauth2.googleapis.com',
      'https://accounts.google.com',
      'https://www.googleapis.com',
    ]) {
      if (rawUrl.startsWith(prefix)) {
        return {
          url: googleOAuthUrl + rawUrl.slice(prefix.length),
          extraHeaders: null,
        };
      }
    }
  }
  if (googleSheetsUrl && rawUrl.startsWith('https://sheets.googleapis.com')) {
    return {
      url: googleSheetsUrl + rawUrl.slice('https://sheets.googleapis.com'.length),
      extraHeaders: null,
    };
  }
  return { url: rawUrl, extraHeaders: null };
}

globalThis.fetch = function wrappedFetch(input, init) {
  const isReq = typeof Request !== 'undefined' && input instanceof Request;
  const rawUrl = isReq ? input.url : input instanceof URL ? input.toString() : String(input);
  const { url, extraHeaders } = rewriteUrlAndHeaders(rawUrl);

  if (url === rawUrl && !extraHeaders) {
    return originalFetch(input, init);
  }

  if (isReq) {
    const mergedHeaders = new Headers(input.headers);
    if (init && init.headers) {
      new Headers(init.headers).forEach((v, k) => mergedHeaders.set(k, v));
    }
    if (extraHeaders) {
      for (const [k, v] of Object.entries(extraHeaders)) {
        mergedHeaders.set(k, v);
      }
    }
    const nextReq = new Request(url, {
      method: init?.method ?? input.method,
      headers: mergedHeaders,
      body: init?.body !== undefined ? init.body : input.body,
      redirect: init?.redirect ?? input.redirect,
      signal: init?.signal ?? input.signal,
      ...(input.body || init?.body ? { duplex: 'half' } : {}),
    });
    return originalFetch(nextReq);
  }

  const nextInit = init ? { ...init } : {};
  if (extraHeaders) {
    const headers = new Headers(nextInit.headers || undefined);
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
    nextInit.headers = headers;
  }
  return originalFetch(url, nextInit);
};

const originalHttp2Connect = http2.connect.bind(http2);
http2.connect = function wrappedHttp2Connect(authority, options, listener) {
  let target = typeof authority === 'string' ? authority : authority instanceof URL ? authority.toString() : String(authority);
  let nextOptions = options;
  let nextListener = listener;

  if (typeof options === 'function') {
    nextListener = options;
    nextOptions = {};
  }

  const sandboxUrl = process.env.E2E_APNS_SANDBOX_URL;
  const prodUrl = process.env.E2E_APNS_PROD_URL;
  let redirected = false;

  if (sandboxUrl && target.startsWith('https://api.sandbox.push.apple.com')) {
    target = sandboxUrl;
    redirected = true;
  } else if (prodUrl && target.startsWith('https://api.push.apple.com')) {
    target = prodUrl;
    redirected = true;
  }

  if (redirected) {
    nextOptions = { ...(nextOptions || {}), rejectUnauthorized: false };
    return nextListener
      ? originalHttp2Connect(target, nextOptions, nextListener)
      : originalHttp2Connect(target, nextOptions);
  }

  return nextListener
    ? originalHttp2Connect(authority, nextOptions, nextListener)
    : originalHttp2Connect(authority, options);
};

parentPort.on('message', async (msg) => {
  const { id, fnPath, event } = msg;
  try {
    const mod = require(fnPath);
    if (!mod || typeof mod.handler !== 'function') {
      parentPort.postMessage({
        id,
        ok: false,
        error: { message: `Function module ${fnPath} does not export handler()` },
      });
      return;
    }
    const result = await mod.handler(event);
    parentPort.postMessage({ id, ok: true, result });
  } catch (err) {
    parentPort.postMessage({
      id,
      ok: false,
      error: {
        message: err && err.message ? err.message : String(err),
        stack: err && err.stack ? err.stack : null,
        code: err && err.code ? err.code : null,
      },
    });
  }
});
