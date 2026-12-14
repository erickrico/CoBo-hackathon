import { privateHeaders } from './auth-pages.mjs';

const reply = (body, status) => Response.json(body, { status, headers: privateHeaders });

export async function confirmEmailChange(request, { anonKey = process.env.COBO_AUTH_ANON_KEY, fetcher = fetch } = {}) {
  if (request.headers.get('origin') !== new URL(request.url).origin ||
      !['same-origin', null].includes(request.headers.get('sec-fetch-site'))) {
    return reply({ error: 'forbidden' }, 403);
  }
  if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
    return reply({ error: 'invalid_request' }, 415);
  }
  let body;
  try {
    const reader = request.body?.getReader();
    if (!reader) return reply({ error: 'invalid_link' }, 400);
    const chunks = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 1024) {
        await reader.cancel();
        return reply({ error: 'invalid_request' }, 413);
      }
      chunks.push(value);
    }
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return reply({ error: 'invalid_link' }, 400);
  }
  if (!body || typeof body.token !== 'string' || !/^[a-f0-9]{64}$/i.test(body.token) || Object.keys(body).length !== 1) {
    return reply({ error: 'invalid_link' }, 400);
  }
  if (!anonKey || anonKey.startsWith('sk-')) return reply({ error: 'unavailable' }, 503);
  try {
    const response = await fetcher('https://api.volcano.dev/auth/confirm-email-change', {
      method: 'POST', redirect: 'error', cache: 'no-store',
      headers: { Authorization: `Bearer ${anonKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: body.token }), signal: AbortSignal.timeout(10000),
    });
    const result = await response.json().catch(() => null);
    if (response.ok && (result?.confirmed === true || /confirmed|updated/i.test(String(result?.message || '')))) {
      return reply({ confirmed: true }, 200);
    }
    if (response.status === 401 || response.status === 400) return reply({ error: 'invalid_link' }, 400);
    if (response.status === 429) return reply({ error: 'rate_limited' }, 429);
    return reply({ error: 'unavailable' }, 502);
  } catch {
    return reply({ error: 'unavailable' }, 502);
  }
}

export function emailChangePage() {
  return new Response(
    `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><meta name="robots" content="noindex,nofollow"><title>Confirma tu nuevo correo · CoBo</title></head><body><main><h1>Confirma tu nuevo correo</h1><p id="status" role="status" aria-live="polite">Pulsa confirmar para completar el cambio de correo.</p><button id="confirm-email-change" type="button">Confirmar cambio</button></main><script>(()=>{const b=document.getElementById('confirm-email-change');const s=document.getElementById('status');const h=new URLSearchParams(location.hash.slice(1));const t=h.get('token')||'';history.replaceState(null,'','/confirm-email-change');b.onclick=async()=>{b.disabled=true;try{const r=await fetch('/confirm-email-change',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token:t})});const d=await r.json();s.textContent=r.ok&&d.confirmed?'Correo actualizado':'Enlace inválido o expirado';}catch{s.textContent='No pudimos comprobar el resultado';}};})();</script></body></html>`,
    { status: 200, headers: { ...privateHeaders, 'Content-Type': 'text/html; charset=utf-8' } },
  );
}
