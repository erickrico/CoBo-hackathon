import { createHash } from 'node:crypto';

export const privateHeaders = {
  'Cache-Control': 'no-store, max-age=0',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'X-Robots-Tag': 'noindex, nofollow, noarchive',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

const css = `@font-face{font-family:Inter;src:url('/assets/fonts/Inter-Regular.ttf')}*{box-sizing:border-box}body{margin:0;color:#111;background:#fff;font-family:Inter,system-ui,sans-serif;line-height:1.6}header{border-bottom:1px solid #e5e5e5;padding:22px max(24px,calc((100vw - 1160px)/2))}.brand{font-size:29px;letter-spacing:-.08em;text-decoration:none;color:#111}main{max-width:520px;margin:clamp(48px,12vh,120px) auto;padding:0 24px}small{color:#575757}h1{font-size:clamp(30px,6vw,40px);font-weight:500;line-height:1.2;letter-spacing:-.04em;margin:16px 0}p{color:#575757;margin:20px 0}button{font:inherit;background:#111;color:white;border:0;border-radius:10px;padding:14px 24px;min-height:48px;width:100%;cursor:pointer}button:disabled{opacity:.55;cursor:default}a:focus-visible,button:focus-visible{outline:3px solid #666;outline-offset:4px}.note{font-size:14px;border-top:1px solid #e5e5e5;padding-top:24px;margin-top:32px}label{display:block;margin:16px 0 6px}input{font:inherit;width:100%;box-sizing:border-box;padding:12px;border:1px solid #aaa;border-radius:8px;margin-bottom:12px}h2{font-size:22px;font-weight:500}[hidden]{display:none}`;

// Runs before any assets load. URL values never enter HTML, storage, or telemetry.
export const confirmationScript = `(() => {
  const query = new URLSearchParams(location.search);
  const fragment = new URLSearchParams(location.hash.slice(1));
  let values = query.getAll('token');
  // The email template puts Volcano's complete generated URL in the fragment.
  // Parse it only as a token envelope: never fetch it or navigate to its host.
  const wrapped = fragment.getAll('confirmation_url');
  if (wrapped.length) {
    values = [];
    if (wrapped.length === 1 && !location.search && wrapped[0].length <= 4096) {
      try {
        const source = new URL(wrapped[0]);
        if (['https:', 'http:'].includes(source.protocol) && !source.username && !source.password && !source.hash) {
          values = source.searchParams.getAll('token');
        }
      } catch { /* Invalid links stay inert. */ }
    }
  } else if (location.hash) {
    values = [];
  }
  let token = values.length === 1 && /^[a-f0-9]{64}$/i.test(values[0]) ? values[0] : null;
  history.replaceState(null, '', '/confirm');
  addEventListener('DOMContentLoaded', () => {
    const resendForm = document.getElementById('resend-form');
    const resendButton = document.getElementById('resend-button');
    const resendStatus = document.getElementById('resend-status');
    let resendBusy = false;
    resendForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (resendBusy) return;
      const email = document.getElementById('email').value.trim();
      if (!email || !resendForm.reportValidity()) return;
      resendBusy = true; resendButton.disabled = true;
      resendButton.textContent = 'Solicitando…';
      resendStatus.textContent = 'Estamos procesando tu solicitud…';
      try {
        const response = await fetch('/confirm/resend', {
          method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email }),
          signal: AbortSignal.timeout(15000)
        });
        const result = await response.json();
        resendStatus.textContent = response.ok && result.accepted === true
          ? 'Si hay una cuenta pendiente de confirmar, recibirás un enlace. Revisa también spam y abre solo el correo más reciente. Después vuelve a CoBo e inicia sesión con tu contraseña.'
          : result.error === 'rate_limited'
            ? 'Hay demasiados intentos. Espera unos minutos antes de volver a solicitarlo.'
            : 'No pudimos procesar la solicitud. Revisa tu conexión e inténtalo más tarde.';
      } catch {
        resendStatus.textContent = 'No pudimos comprobar el resultado. Revisa tu correo y tu conexión antes de volver a intentar.';
      } finally {
        resendButton.textContent = 'Espera 60 segundos';
        setTimeout(() => { resendBusy = false; resendButton.disabled = false; resendButton.textContent = 'Solicitar enlace'; }, 60000);
      }
    });
    const button = document.getElementById('confirm');
    const status = document.getElementById('status');
    const title = document.getElementById('title');
    if (!token) {
      title.textContent = 'Necesitas un enlace válido';
      status.textContent = 'Abre el enlace más reciente de tu correo. Si venció, solicita otro desde CoBo.';
      return;
    }
    button.hidden = false;
    status.textContent = 'Confirma tu correo para continuar en CoBo. Este paso no inicia sesión.';
    let busy = false;
    button.addEventListener('click', async () => {
      if (busy || !token) return;
      busy = true;
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
      button.textContent = 'Confirmando…';
      status.textContent = 'Estamos verificando tu enlace…';
      try {
        const response = await fetch('/confirm', {
          method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }),
          signal: AbortSignal.timeout(15000)
        });
        const result = await response.json();
        if (response.ok && result.confirmed === true) {
          token = null;
          title.textContent = 'Correo confirmado';
          status.textContent = 'Vuelve a CoBo e inicia sesión con tu correo.';
          button.hidden = true;
        } else if (result.error === 'invalid_link') {
          token = null;
          title.textContent = 'El enlace ya no es válido';
          status.textContent = 'Puede haber vencido o ya haberse usado. Intenta iniciar sesión en CoBo; si tu correo sigue sin confirmar, solicita otro enlace desde la app.';
          button.hidden = true;
        } else {
          status.textContent = result.error === 'rate_limited'
            ? 'Hay demasiados intentos. Espera un momento antes de volver a intentar.'
            : 'No pudimos confirmar tu correo ahora. Inténtalo de nuevo más tarde.';
        }
      } catch {
        status.textContent = 'No pudimos comprobar el resultado. Revisa tu conexión e intenta de nuevo. Si ya se confirmó, podrás iniciar sesión en CoBo.';
      } finally {
        busy = false;
        button.disabled = false;
        button.removeAttribute('aria-busy');
        button.textContent = 'Confirmar correo';
      }
    });
    addEventListener('pagehide', () => { token = null; });
    addEventListener('pageshow', (event) => { if (event.persisted) location.reload(); });
  });
})();`;
export const callbackScript = `history.replaceState(null, '', '/auth/callback');`;
const hash = (value) => `'sha256-${createHash('sha256').update(value).digest('base64')}'`;

// iOS catches this HTTPS callback inside its active ASWebAuthenticationSession.
// Direct browser visits are an inert fallback, never evidence of a connected shop.
export function shopifyCallbackPage() {
  return storeCallbackPage('Shopify', '/shopify/callback');
}

export function woocommerceCallbackPage() {
  return storeCallbackPage('WooCommerce', '/woocommerce/callback', '<p><a href="/app/index.html#merchant/store" rel="noreferrer">Revisar mi tienda en CoBo</a></p>');
}

function storeCallbackPage(provider, path, webLink = '') {
  const script = `history.replaceState(null, '', '${path}');`;
  return new Response(`<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>Vuelve a CoBo</title><script>${script}</script><style>${css}</style></head><body><header><span class="brand">CoBo</span></header><main><small>Conexión con ${provider}</small><h1>Vuelve a CoBo</h1><p>Cierra esta ventana y vuelve a la app para revisar el estado de tu tienda.</p>${webLink}<p class="note">Si no iniciaste la conexión desde CoBo, abre Ajustes → Tienda en línea → ${provider}. Esta página no confirma que la tienda esté conectada.</p></main></body></html>`, {
    headers: {
      ...privateHeaders,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': `default-src 'none'; script-src ${hash(script)}; style-src ${hash(css)}; font-src 'self'; connect-src 'none'; img-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
    },
  });
}

export function authPage(kind) {
  const confirm = kind === 'confirm';
  const script = confirm ? confirmationScript : callbackScript;
  const title = confirm ? 'Confirma tu correo' : 'Continúa desde CoBo';
  const status = confirm ? 'Preparando tu enlace…' : 'Cierra esta ventana y vuelve a CoBo. Inicia el acceso con Google desde la app. Si ya usabas CoBo con contraseña, elige «Continuar con correo».';
  return new Response(`<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><meta name="robots" content="noindex,nofollow"><title>${title} · CoBo</title><script>${script}</script><style>${css}</style></head><body><header><a class="brand" href="/" rel="noreferrer">CoBo</a></header><main><small>Tu cuenta CoBo</small><h1 id="title">${title}</h1><p id="status" role="status" aria-live="polite">${status}</p>${confirm ? '<button id="confirm" type="button" hidden>Confirmar correo</button><noscript><p>Activa JavaScript y vuelve a abrir el enlace para confirmar tu correo. El enlace no se consume al abrir esta página.</p></noscript>' : ''}<p class="note">${confirm ? '¿No puedes iniciar sesión porque falta confirmar tu correo? Solicita un enlace aquí, sin iniciar sesión.' : 'No se ha iniciado una sesión en este navegador.'}</p>${confirm ? '<section aria-labelledby="resend-title"><h2 id="resend-title">Solicita un enlace</h2><form id="resend-form"><label for="email">Correo electrónico de tu cuenta</label><input id="email" type="email" autocomplete="email" maxlength="254" required><button id="resend-button" type="submit">Solicitar enlace</button></form><p id="resend-status" role="status" aria-live="polite"></p></section>' : ''}</main></body></html>`, {
    headers: {
      ...privateHeaders,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': `default-src 'none'; script-src ${hash(script)}; style-src ${hash(css)}; font-src 'self'; connect-src ${confirm ? "'self'" : "'none'"}; img-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
    },
  });
}

// Password reset landing (/reset). The CoBo password_reset email template carries Volcano's complete
// generated ResetURL inside the fragment (`#reset_url=`), exactly like the confirmation envelope, so the
// token never reaches an HTTP server in a query. Loading the page never consumes the token: only an
// explicit submit with a valid new password does. No session is created here.
export const resetScript = `(() => {
  const query = new URLSearchParams(location.search);
  const fragment = new URLSearchParams(location.hash.slice(1));
  let values = query.getAll('token');
  const wrapped = fragment.getAll('reset_url');
  if (wrapped.length) {
    values = [];
    if (wrapped.length === 1 && !location.search && wrapped[0].length <= 4096) {
      try {
        const source = new URL(wrapped[0]);
        if (['https:', 'http:'].includes(source.protocol) && !source.username && !source.password && !source.hash) {
          values = source.searchParams.getAll('token');
        }
      } catch { /* Invalid links stay inert. */ }
    }
  } else if (location.hash) {
    values = [];
  }
  let token = values.length === 1 && /^[a-f0-9]{64}$/i.test(values[0]) ? values[0] : null;
  history.replaceState(null, '', '/reset');
  addEventListener('DOMContentLoaded', () => {
    const form = document.getElementById('reset-form');
    const password = document.getElementById('password');
    const repeat = document.getElementById('password-repeat');
    const button = document.getElementById('reset-button');
    const fieldError = document.getElementById('field-error');
    const status = document.getElementById('status');
    const title = document.getElementById('title');
    const finish = (heading, text) => {
      token = null; password.value = ''; repeat.value = '';
      title.textContent = heading; status.textContent = text; form.hidden = true;
    };
    if (!token) {
      finish('Necesitas un enlace válido', 'Abre el enlace más reciente de tu correo. Si venció, pide otro desde CoBo en «¿Olvidaste tu contraseña?».');
      return;
    }
    form.hidden = false;
    status.textContent = 'Elige una contraseña nueva para tu cuenta CoBo.';
    const problems = {
      short_password: 'Usa al menos 15 caracteres.',
      long_password: 'Usa como máximo 128 caracteres.',
      compromised_password: 'Esta contraseña apareció en una filtración. Elige otra.',
      reused_password: 'Ya usaste esta contraseña. Elige otra.',
      weak_password: 'Esta contraseña no cumple los requisitos. Elige otra.',
    };
    let busy = false;
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (busy || !token) return;
      const length = [...password.value.normalize('NFC')].length;
      fieldError.textContent = length < 15 ? problems.short_password
        : length > 128 ? problems.long_password
        : password.value !== repeat.value ? 'Las contraseñas no coinciden.' : '';
      if (fieldError.textContent) return;
      busy = true;
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
      button.textContent = 'Guardando…';
      status.textContent = 'Estamos guardando tu contraseña…';
      try {
        const response = await fetch('/reset', {
          method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token, password: password.value }),
          signal: AbortSignal.timeout(15000)
        });
        const result = await response.json();
        if (response.ok && result.reset === true) {
          finish('Contraseña actualizada', 'Vuelve a CoBo e inicia sesión con tu contraseña nueva. Cerramos las sesiones abiertas de tu cuenta.');
        } else if (result.error === 'invalid_link') {
          finish('El enlace ya no es válido', 'Puede haber vencido o ya haberse usado. Pide otro desde CoBo en «¿Olvidaste tu contraseña?».');
        } else if (problems[result.error]) {
          fieldError.textContent = problems[result.error];
          status.textContent = 'Elige una contraseña nueva para tu cuenta CoBo.';
        } else {
          status.textContent = result.error === 'rate_limited'
            ? 'Hay demasiados intentos. Espera unos minutos antes de volver a intentar.'
            : result.error === 'disabled'
              ? 'La recuperación de contraseña no está disponible ahora. Inténtalo más tarde.'
              : 'No pudimos guardar tu contraseña ahora. Inténtalo de nuevo más tarde.';
        }
      } catch {
        status.textContent = 'No pudimos comprobar el resultado. Intenta iniciar sesión en CoBo con tu contraseña nueva; si no funciona, vuelve a intentarlo aquí.';
      } finally {
        busy = false;
        button.disabled = false;
        button.removeAttribute('aria-busy');
        button.textContent = 'Guardar contraseña';
      }
    });
    addEventListener('pagehide', () => { token = null; password.value = ''; repeat.value = ''; });
    addEventListener('pageshow', (event) => { if (event.persisted) location.reload(); });
  });
})();`;

export function resetPage() {
  const script = resetScript;
  const resetCss = `${css}.field-error{color:#b3261e;font-size:14px;margin:0 0 12px;min-height:0}`;
  return new Response(`<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><meta name="robots" content="noindex,nofollow"><title>Crea una contraseña nueva · CoBo</title><script>${script}</script><style>${resetCss}</style></head><body><header><a class="brand" href="/" rel="noreferrer">CoBo</a></header><main><small>Tu cuenta CoBo</small><h1 id="title">Crea una contraseña nueva</h1><p id="status" role="status" aria-live="polite">Preparando tu enlace…</p><form id="reset-form" hidden><label for="password">Contraseña nueva</label><input id="password" type="password" autocomplete="new-password" minlength="15" maxlength="512" required aria-describedby="password-hint field-error"><small id="password-hint">Usa al menos 15 caracteres.</small><label for="password-repeat">Repite la contraseña</label><input id="password-repeat" type="password" autocomplete="new-password" maxlength="512" required><p id="field-error" class="field-error" role="alert"></p><button id="reset-button" type="submit">Guardar contraseña</button></form><noscript><p>Activa JavaScript y vuelve a abrir el enlace. El enlace no se consume al abrir esta página.</p></noscript><p class="note">Este paso no inicia sesión. Después vuelve a CoBo y entra con tu correo.</p></main></body></html>`, {
    headers: {
      ...privateHeaders,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': `default-src 'none'; script-src ${hash(script)}; style-src ${hash(resetCss)}; font-src 'self'; connect-src 'self'; img-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
    },
  });
}
