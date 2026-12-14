/**
 * BFF HTTP client & CSV parser for apps/web.
 * Talks exclusively to same-origin /api/auth/*, /api/rpc/*, and /api/photos/*.
 */

export async function bffSession() {
  try {
    const res = await fetch('/api/auth/session', { method: 'GET', credentials: 'same-origin' });
    if (res.status === 404) return { available: false, authenticated: false };
    const data = await res.json().catch(() => null);
    if (!res.ok || !data) return { available: true, authenticated: false };
    return { available: true, authenticated: Boolean(data.authenticated), user: data.user || null };
  } catch {
    return { available: false, authenticated: false };
  }
}

export async function bffSignIn(email, password) {
  const res = await fetch('/api/auth/signin', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || 'No se pudo iniciar sesión');
  return data;
}

export async function bffSignUp(email, password) {
  const res = await fetch('/api/auth/signup', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || 'No se pudo crear la cuenta');
  return data;
}

export async function bffLogout() {
  await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => null);
}

export async function bffRpc(functionName, payload = {}) {
  const res = await fetch(`/api/rpc/${encodeURIComponent(functionName)}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ payload }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const detail = data?.error;
    const err = new Error(detail?.message || data?.message || (typeof detail === 'string' ? detail : `Error en ${functionName}`));
    err.code = detail?.code || data?.code;
    err.status = res.status;
    err.details = detail?.details ?? data?.details;
    throw err;
  }
  return data;
}

export async function bffUploadProductPhoto(productId, file) {
  const prep = await bffRpc('product-photo-prepare', {
    productId,
    contentType: file.type,
    sizeBytes: file.size,
  });
  const form = new FormData();
  form.append('path', prep.upload.path);
  form.append('file', file);
  const uploadRes = await fetch('/api/photos/upload', {
    method: 'POST',
    credentials: 'same-origin',
    body: form,
  });
  const uploadData = await uploadRes.json().catch(() => ({}));
  if (!uploadRes.ok) throw new Error(uploadData.message || 'No se pudo subir la foto');
  return bffRpc('product-photo-attach', { productId, path: prep.upload.path });
}

export function parseProductsCsv(text) {
  const lines = String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.length) return [];
  const splitRow = (line) => {
    const out = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') { cur += '"'; i += 1; }
        else inQuotes = !inQuotes;
      } else if (ch === ',' && !inQuotes) {
        out.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    out.push(cur.trim());
    return out;
  };
  const header = splitRow(lines[0]).map((h) => h.toLowerCase().replace(/\s+/g, ''));
  const hasHeader = header.includes('name') || header.includes('nombre');
  const start = hasHeader ? 1 : 0;
  const idx = (names, fallback) => {
    if (!hasHeader) return fallback;
    for (const n of names) {
      const i = header.indexOf(n);
      if (i !== -1) return i;
    }
    return -1;
  };
  const iName = idx(['name', 'nombre'], 0);
  const iPrice = idx(['pricemxn', 'precio', 'price'], 1);
  const iTrack = idx(['trackstock', 'controlarstock'], 2);
  const iStock = idx(['stockquantity', 'stock', 'existencias'], 3);
  const iQuick = idx(['quickaccess', 'favorito'], 4);

  const items = [];
  for (let r = start; r < lines.length; r += 1) {
    const cols = splitRow(lines[r]);
    const name = cols[iName] ?? '';
    const rawPrice = Number(String(cols[iPrice] ?? '').replace(/[^0-9.]/g, ''));
    const priceCents = Number.isFinite(rawPrice) ? Math.round(rawPrice * 100) : 0;
    const rawTrack = String(cols[iTrack] ?? '').toLowerCase();
    const trackStock = ['true', '1', 'si', 'sí', 'yes'].includes(rawTrack);
    const rawStock = cols[iStock];
    const stockQuantity = trackStock ? Math.trunc(Number(rawStock || 0)) : undefined;
    const rawQuick = String(cols[iQuick] ?? '').toLowerCase();
    const quickAccess = ['true', '1', 'si', 'sí', 'yes'].includes(rawQuick);
    items.push({
      name,
      priceCents,
      trackStock,
      ...(trackStock ? { stockQuantity } : {}),
      quickAccess,
    });
  }
  return items;
}
