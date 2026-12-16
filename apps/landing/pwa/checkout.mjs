const pesos = new Intl.NumberFormat('es-MX', { maximumFractionDigits: 0 });
const fractional = new Intl.NumberFormat('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const money = cents => '$' + (cents % 100 === 0 ? pesos : fractional).format(cents / 100);
export const fullMoney = cents => '$' + fractional.format(cents / 100);
export const folio = sale => 'Venta #' + String(sale.number ?? sale.id.slice(-4)).padStart(3, '0');
export const saleStates = {
  creating: 'Creando cobro', awaiting_payment: 'Pendiente', paid: 'Pagado',
  expired: 'Vencido', cancelled: 'Cancelado', creation_failed: 'Cobro fallido', creation_unknown: 'En revisión',
};
export const dateLabel = date => new Date(date).toLocaleDateString('es-MX', { day: 'numeric', month: 'long' });
export const timeLabel = date => new Date(date).toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

export function amountKey(text, key) {
  if (key === '⌫') return text.slice(0, -1);
  if (key === '.') return text.includes('.') ? text : (text || '0') + '.';
  if (!/^[0-9]$/.test(key)) return text;
  const next = (text === '0' ? '' : text) + key;
  return /^\d{1,7}(?:\.\d{0,2})?$/.test(next) ? next : text;
}
export function amountCents(text) {
  const [units, fraction = ''] = text.split('.');
  return Number(units || 0) * 100 + Number(fraction.padEnd(2, '0'));
}
export const MAX_CENTS = 3000;
export const businessName = 'Tienda de Erick';
export const visitorKey = 'cobo.pwa.visitor.v1';
const pendingKey = 'cobo.pwa.checkout.v1';
export function visitor() {
  let value = localStorage.getItem(visitorKey);
  if (!/^[a-f0-9]{64}$/.test(value || '')) {
    value = Array.from(crypto.getRandomValues(new Uint8Array(32)), x => x.toString(16).padStart(2, '0')).join('');
    localStorage.setItem(visitorKey, value);
  }
  return value;
}

// The AWS entry serves the same files and the same checkout at its own origin.
const checkoutOrigin = 'https://02a6bh02k7.execute-api.us-east-2.amazonaws.com';
export const checkoutOnly = globalThis.location?.origin === checkoutOrigin;
const gateway = globalThis.location?.hostname === 'www.cobo.run' ? checkoutOrigin : '';
async function api(action, fields = {}) {
  const body = action === 'catalog' ? { action } : { action, visitor: visitor(), ...fields };
  const response = await fetch(gateway + '/api/checkout', {
    method: 'POST', credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(30000),
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || result === null) {
    const error = Error(result?.error?.message || 'No se pudo consultar CoBo. Revisa tu conexión.');
    error.status = response.status;
    error.code = result?.error?.code;
    throw error;
  }
  return result;
}
export async function loadCatalog() {
  const data = await api('catalog');
  if (data.mode !== 'production' || data.businessName !== businessName || data.maxCents !== MAX_CENTS ||
      data.currency !== 'MXN' || !Array.isArray(data.products)) throw Error('No pudimos verificar la tienda.');
  return { me: { merchant: { businessName } }, products: data.products.map(p => ({ ...p, trackStock: true })),
    categories: [], refreshing: data.refreshing };
}
export const getSale = async saleId => (await api('status', { saleId })).sale;
export const liveReport = async kind => report(kind, (await api('history')).sales);
function report(kind, entries) {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  if (kind === 'week') start.setDate(start.getDate() - (start.getDay() + 6) % 7);
  const sales = entries.filter(s => kind === 'recent' || Date.parse(s.createdAt) >= start.getTime());
  const total = status => sales.filter(s => s.status === status).reduce((sum, s) => sum + s.totalCents, 0);
  return { sales, summary: { paid: { totalCents: total('paid') }, pending: { totalCents: total('awaiting_payment') } } };
}

export const pendingFor = () => JSON.parse(localStorage.getItem(pendingKey) || 'null');
export async function createConnected(request, retry = false) {
  async function submit() {
    const saved = pendingFor();
    if (saved && (!retry || saved.visitor !== visitor())) throw Error('Retoma el cobro pendiente desde Caja.');
    if (retry && !saved) throw Error('El cobro anterior ya se resolvió. Consulta Ventas.');
    const payload = saved?.payload ?? { ...request, expectedPaymentMode: 'live' };
    if (!Number.isInteger(payload.expectedTotalCents) || payload.expectedTotalCents < 1 || payload.expectedTotalCents > MAX_CENTS)
      throw Error('El cobro debe ser de $0.01 a $30 MXN.');
    const session = saved?.visitor ?? visitor();
    localStorage.setItem(pendingKey, JSON.stringify({ visitor: session, payload }));
    try {
      const { sale } = await api('create', { visitor: session, request: payload });
      if (!sale?.id || sale.demo !== false || sale.totalCents !== payload.expectedTotalCents)
        throw Error('No pudimos verificar el cobro. Consulta la venta original.');
      localStorage.removeItem(pendingKey);
      return sale;
    } catch (error) {
      // Keep the original key on transport failure and any unknown provider outcome.
      const rejected = ['AMOUNT_LIMIT', 'VALIDATION_FAILED', 'PRODUCT_UNAVAILABLE', 'PRICE_CHANGED',
        'PAYMENTS_DISABLED', 'PROFILE_REQUIRED', 'SYNC_PENDING', 'CHECKOUT_LIMIT'];
      if ([400, 409, 429].includes(error.status) && rejected.includes(error.code)) localStorage.removeItem(pendingKey);
      throw error;
    }
  }
  return navigator.locks ? navigator.locks.request(pendingKey, submit) : submit();
}
