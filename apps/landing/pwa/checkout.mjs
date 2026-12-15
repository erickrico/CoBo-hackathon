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

const sampleProducts = [
  ['shirt', 'Playera básica', 12000, 'Ropa', 12],
  ['bag', 'Tote de lona', 6500, 'Accesorios', 8],
  ['hat', 'Gorra negra', 9000, 'Accesorios', 4],
  ['jacket', 'Chamarra denim', 25000, 'Ropa', 2],
  ['mug', 'Taza de cerámica', 8500, 'Accesorios', 6],
  ['sock', 'Calcetines', 4500, 'Ropa', 5],
];
export const demoMerchant = {
  merchant: { fullName: 'Rico', businessName: 'Bazar Luna' },
};
export const demoKey = 'cobo.pwa.demo.v1';
export function demoSales() {
  const sales = JSON.parse(localStorage.getItem(demoKey) || '[]');
  return sales.map(sale => sale.status === 'awaiting_payment' && Date.parse(sale.charge.expiresAt) <= Date.now()
    ? { ...sale, status: 'expired' } : sale);
}
export function demoProducts(sales) {
  return sampleProducts.map(([id, name, priceCents, categoryId, stock], index) => {
    const sold = sales.filter(s => s.status === 'paid').flatMap(s => s.items)
      .filter(item => item.productId === id).reduce((n, item) => n + item.quantity, 0);
    return { id, name, priceCents, categoryId, icon: id, quickAccess: index < 4, trackStock: true, stockQuantity: Math.max(0, stock - sold) };
  });
}
export function createDemo(request) {
  const sales = demoSales();
  const prior = sales.find(s => s.id === request.idempotencyKey);
  if (prior) return prior;
  const catalog = demoProducts(sales);
  const items = (request.items || []).map(({ productId, quantity }) => {
    const p = catalog.find(p => p.id === productId);
    if (!p || quantity > p.stockQuantity) throw Error('Revisa las existencias del carrito.');
    return { productId, name: p.name, quantity, unitPriceCents: p.priceCents, lineTotalCents: p.priceCents * quantity };
  });
  const sale = {
    id: request.idempotencyKey, number: (sales[0]?.number ?? 0) + 1,
    kind: request.kind, concept: request.concept, items, demo: true, createdAt: new Date().toISOString(),
    totalCents: request.amountCents ?? items.reduce((sum, item) => sum + item.lineTotalCents, 0),
    status: 'awaiting_payment',
    charge: { qrString: 'DEMO-NOT-PAYABLE:' + request.idempotencyKey, expiresAt: new Date(Date.now() + 600000).toISOString() },
  };
  localStorage.setItem(demoKey, JSON.stringify([sale, ...sales]));
  return sale;
}
export function simulateDemo(id) {
  const sales = demoSales();
  const sale = sales.find(s => s.id === id);
  if (!sale || sale.status !== 'awaiting_payment') throw Error('Este cobro ya no está pendiente.');
  sale.status = 'paid';
  sale.paidAt = new Date().toISOString();
  localStorage.setItem(demoKey, JSON.stringify(sales));
  return sale;
}

// The AWS entry serves the same files and the same checkout at its own origin.
const gateway = globalThis.location?.hostname === 'www.cobo.run' ? 'https://02a6bh02k7.execute-api.us-east-2.amazonaws.com' : '';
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
export const demoReport = kind => report(kind, demoSales());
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
