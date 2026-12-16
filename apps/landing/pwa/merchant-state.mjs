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
    COMMERCE_PROVIDER_ALREADY_BOUND: 'Este negocio ya tiene otra tienda vinculada. Revisa la conexión en Ajustes.',
    WOOCOMMERCE_STORE_ALREADY_BOUND: 'Esta tienda ya está vinculada. Revisa la cuenta con la que entraste.',
    WOOCOMMERCE_CART_UNSUPPORTED: 'Separa los artículos manuales de los productos de WooCommerce y quita la propina.',
    MULTISTORE_CART_UNSUPPORTED: 'Combina productos de tiendas conectadas sin propina ni artículos manuales.',
    STOCK_CHANGED: 'Las existencias cambiaron. Actualiza la tienda antes de cobrar.',
    PRICE_CHANGED: 'El precio cambió. Actualiza la tienda antes de cobrar.',
    WOOCOMMERCE_UNCONFIGURED: 'WooCommerce no está disponible en este momento.',
    WOOCOMMERCE_INVALID_URL: 'Pega la dirección HTTPS de la instalación de WooCommerce.',
    WOOCOMMERCE_INVALID_AUTH: 'No pudimos verificar el enlace de autorización de WooCommerce.',
    WOOCOMMERCE_UNAVAILABLE: 'No pudimos consultar WooCommerce. Revisa la dirección y el estado de tu tienda.',
    PRODUCT_UNAVAILABLE: 'Actualiza el catálogo de tu tienda y revisa las existencias antes de cobrar.',
    STORE_NOT_ALLOWED: 'Usa el dominio público de tu tienda con HTTPS.',
    INVALID_STORE_URL: 'Revisa que la dirección de la tienda sea pública y use HTTPS.',
    REST_BLOCKED: 'Revisa los permisos de la API REST de WooCommerce y la dirección de tu tienda.',
    CURRENCY_NOT_MXN: 'La tienda debe usar pesos mexicanos (MXN).',
  };
  const code = typeof error.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/i.test(error.code || '') ? error.code.toUpperCase() : '';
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
  return { ...request, ...(request.kind === 'itemized' ? { expectedTotalCents: total } : {}), idempotencyKey: crypto.randomUUID() };
}
// OAuth expects one store hostname. Never forward a pasted URL's path, query or fragment.
export function normalizeShopifyDomain(input) {
  const match = /^(?:https?:\/\/)?([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com)(?:[/?#][^\s\\]*)?$/i.exec(input.trim());
  return match?.[1].toLowerCase() ?? null;
}
export function importState(result, provider = 'shopify', previousSync = null) {
  const shop = result?.[provider];
  if (shop?.state === 'needs_attention' || shop?.errorCode) return 'error';
  if (shop?.state !== 'connected' || shop.verifiedBinding !== true || shop.configured === false ||
      (shop.commerce?.activeProvider && shop.commerce.activeProvider !== provider)) return 'waiting';
  if (provider === 'woocommerce' && (!shop.storeUrl || shop.currency !== 'MXN')) return 'error';
  const updated = Date.parse(shop.lastSyncedAt);
  return Number.isFinite(updated) && (!previousSync || updated > Date.parse(previousSync)) ? 'ready' : 'waiting';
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

function wooPhoto(external) {
  try {
    const image = new URL(external.photoUrl);
    if (image.protocol === 'https:' && !image.username && !image.password && image.origin === new URL(external.storeUrl).origin) return image.href;
  } catch { /* Missing or invalid photos use the product icon. */ }
  return null;
}

export function catalogProducts(products) {
  return products.filter(p => !p.hidden && !p.archived && !(p.external?.source === 'woocommerce' && p.external.eligible === false)).map(p => {
    const ext = p.external;
    const woo = ext?.source === 'woocommerce';
    const store = woo ? ext.storeUrl : ext?.source === 'shopify' ? ext.shopDomain : null;
    return { ...p,
      storeLabel: store?.replace(/^https:\/\//, '') || '',
      photoUrl: woo ? wooPhoto(ext) : ext?.photoUrl || null,
      title: ext?.productTitle || p.name,
      variant: ext?.variantTitle || '',
      group: store && ext.productId ? `${ext.source}:${store}:${ext.productId}` : p.id,
      ...(woo ? { trackStock: true, stockQuantity: ext.available === true ? p.stockQuantity ?? 0 : 0 } : {}),
    };
  });
}

export function storeBreakdown(items, cart) {
  const parts = new Map();
  for (const item of items) {
    const ext = item.external;
    const address = ext?.storeUrl || ext?.shopDomain;
    if (!address || !cart[item.id]) continue;
    const key = ext.source + ':' + address;
    const part = parts.get(key) || { key, address: address.replace(/^https:\/\//, ''), totalCents: 0 };
    part.totalCents += item.priceCents * cart[item.id];
    parts.set(key, part);
  }
  return [...parts.values()];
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
    // These checks precede the sale write. They cannot resolve an earlier uncertain request.
    const beforeWrite = ['PAYMENTS_UNAVAILABLE', 'INVALID_REQUEST', 'MULTISTORE_CART_UNSUPPORTED',
      'WOOCOMMERCE_CART_UNSUPPORTED', 'PRODUCT_UNAVAILABLE', 'PRICE_CHANGED', 'STOCK_CHANGED', 'PRODUCT_INELIGIBLE'];
    if (!previous && beforeWrite.includes(e.code?.toUpperCase?.()) && !e.ambiguous) writeOwned(owner, 'pending', null);
    throw e;
  }
}
