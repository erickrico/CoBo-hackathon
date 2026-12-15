// UI decisions only. Every write is still authorized by the authenticated server.
export function merchantErrorText(error) {
  const known = {
    INVALID_CREDENTIALS: 'El correo o la contraseña no coinciden.',
    UNAUTHENTICATED: 'Tu sesión venció. Vuelve a iniciar sesión.',
    UNAVAILABLE: 'Este servicio no está disponible. Intenta de nuevo más tarde.',
    PAYMENTS_DISABLED: 'Los cobros todavía no están habilitados para tu cuenta.',
    PROVIDER_REJECTED: 'Pey no pudo registrar la cuenta. Revisa el estado y las opciones para corregir los datos.',
    ACTIVATION_UNAVAILABLE: 'La activación bancaria no está disponible para tu cuenta. Consulta su estado o continúa con tus productos.',
    PAYMENTS_UNAVAILABLE: 'Los cobros todavía no están habilitados para tu cuenta.',
    PEY_UNAVAILABLE: 'La conexión con tu cuenta Pey todavía no está disponible.',
    VALIDATION_FAILED: 'Revisa los datos e intenta de nuevo.',
    BANK_ACCOUNT_LOCKED: 'Esta cuenta no se puede registrar de nuevo. Consulta su estado.',
  };
  const code = /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code || '') ? error.code : '';
  const copy = known[code] || (error.ambiguous
    ? 'No pudimos confirmar el resultado de la solicitud. Consulta su estado antes de volver a intentarlo.'
    : code === 'TRANSPORT_ERROR' || error instanceof TypeError || error.name === 'TimeoutError'
      ? 'No se pudo conectar. Revisa tu conexión e intenta de nuevo.'
      : 'No pudimos completar la solicitud. Consulta el estado e intenta de nuevo.');
  return code ? `${copy} Código: ${code}.` : copy;
}

export function initialStep(snapshot, saved) {
  if (!snapshot?.merchant || snapshot.activation?.state === 'needs_profile') return 'profile';
  return ['pey', 'store', 'import'].includes(saved) ? saved : 'caja';
}
export function canCharge(snapshot) {
  return snapshot?.activation?.paymentsEnabled === true &&
    snapshot?.activation?.state === 'active' &&
    snapshot?.capabilities?.paymentMode === 'live' &&
    snapshot?.capabilities?.providerEnvironment === 'production';
}
export function checkedCharge(request, total) {
  if (!Number.isSafeInteger(total) || total < 1 || total > 9999999) throw Error('Revisa el monto del cobro.');
  if (request.kind === 'quick' && request.amountCents !== total) throw Error('El monto cambió.');
  if (request.kind === 'itemized' && (!request.items?.length || request.items.some(i => !i.productId || !Number.isSafeInteger(i.quantity) || i.quantity < 1))) throw Error('Revisa los productos.');
  if (!['quick', 'itemized'].includes(request.kind)) throw Error('Tipo de cobro inválido.');
  return { ...request, idempotencyKey: crypto.randomUUID() };
}
export function importState(result) {
  const shop = result?.shopify;
  if (shop?.state === 'needs_attention' || shop?.errorCode) return 'error';
  if (shop?.state === 'connected' && shop.verifiedBinding === true && shop.lastSyncedAt) return 'ready';
  return 'waiting';
}
export const ownerKey = (owner, kind) => `cobo.merchant.${encodeURIComponent(owner)}.${kind}.v1`;
export function readOwned(owner, kind) {
  try { return JSON.parse(sessionStorage.getItem(ownerKey(owner, kind)) || 'null'); } catch { return null; }
}
export function writeOwned(owner, kind, value) {
  if (value == null) sessionStorage.removeItem(ownerKey(owner, kind));
  else sessionStorage.setItem(ownerKey(owner, kind), JSON.stringify(value));
}
export function activationCopy(snapshot) {
  const state = snapshot?.activation?.state;
  if (canCharge(snapshot)) return 'Tu cuenta está lista para cobrar.';
  if (state === 'submission_unknown') return 'Tu solicitud está por confirmar. Consulta el estado antes de volver a intentarlo.';
  if (state === 'pending' || state === 'processing') return 'Tu solicitud está en revisión. Puedes preparar tus productos mientras tanto.';
  if (state === 'error') return 'No pudimos completar la activación. Revisa el estado de tu cuenta en Ajustes.';
  return 'Puedes preparar tu caja. Los cobros se habilitarán cuando tu cuenta esté activa y autorizada.';
}

export function catalogProducts(products) {
  return products.filter(p => !p.hidden && !p.archived).map(p => ({ ...p,
    photoUrl: p.external?.photoUrl || null,
    title: p.external?.productTitle || p.name,
    variant: p.external?.variantTitle || '',
    // Group only the caller's returned records; never join products from a trial catalog.
    group: p.external?.source === 'shopify' && p.external.productId ? `shopify:${p.external.shopDomain}:${p.external.productId}` : p.id,
  }));
}

export async function allPages(read, field, options) {
  const all = []; let offset = 0;
  for (;;) {
    const result = await read({ limit: 100, offset }, options);
    if (!Array.isArray(result[field])) throw Error('No pudimos leer tu catálogo.');
    all.push(...result[field]);
    if (!result.hasMore) return all;
    if (!Number.isSafeInteger(result.nextOffset) || result.nextOffset <= offset) throw Error('No pudimos leer todo tu catálogo.');
    offset = result.nextOffset;
  }
}

export async function submitOwnedCharge(api, owner, request, options = {}) {
  const session = await api.getSession(options);
  if (!session?.authenticated || session.user?.id !== owner) throw Error('Tu sesión cambió. Vuelve a abrir tu cuenta antes de cobrar.');
  const previous = readOwned(owner, 'pending');
  if (previous && JSON.stringify(previous) !== JSON.stringify(request)) throw Error('Retoma el cobro original antes de crear otro.');
  writeOwned(owner, 'pending', request);
  try {
    const result = await api.createSale(request, options);
    if (!result?.sale?.id) throw Error('No pudimos confirmar el cobro. Retoma la solicitud original.');
    writeOwned(owner, 'pending', null);
    return result;
  } catch (e) {
    // These client preflight errors are known to precede the write. They cannot resolve an earlier uncertain request.
    if (!previous && ['PAYMENTS_UNAVAILABLE', 'INVALID_REQUEST'].includes(e.code) && !e.ambiguous) writeOwned(owner, 'pending', null);
    throw e;
  }
}
