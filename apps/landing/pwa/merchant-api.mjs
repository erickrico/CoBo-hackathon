import { bankRegistrationAllowed, bankRequest } from './bank-state.mjs';
/** Authenticated merchant API. No public-store fallback, tokens or persistent state. */
export class MerchantApiError extends Error {
  constructor(code, message, { status = 0, retryable = false, details = null, ambiguous = false } = {}) {
    super(message);
    this.name = 'MerchantApiError';
    Object.assign(this, { code, status, retryable, details, ambiguous });
  }
}

export function createMerchantApi({ fetcher = (...args) => fetch(...args) } = {}) {
  async function request(path, payload, { signal } = {}, mutation = false) {
    let response;
    try {
      response = await fetcher(path, {
        method: payload === undefined ? 'GET' : 'POST',
        credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal,
        ...(payload === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }),
      });
    } catch (cause) {
      if (cause?.name === 'AbortError' && !mutation) throw cause;
      throw new MerchantApiError('TRANSPORT_ERROR', 'No pudimos confirmar la respuesta. Intenta de nuevo.', {
        retryable: true, ambiguous: mutation,
      });
    }
    const data = await response.json().catch(() => null);
    if (!response.ok || !data || typeof data !== 'object' || Array.isArray(data) || data.error) {
      throw new MerchantApiError(data?.error?.code || 'TRANSPORT_ERROR', data?.error?.message || 'No pudimos confirmar la respuesta.', {
        status: response.status, retryable: Boolean(data?.error?.retryable) || response.status >= 500,
        details: data?.error?.details ?? null, ambiguous: mutation && (response.status >= 500 || response.ok),
      });
    }
    return data;
  }
  const rpc = (name, payload = {}, options, mutation = false) => request(`/api/merchant/rpc/${name}`, { payload }, options, mutation);
  const storeRead = (name, { storeId, ...options } = {}) => rpc(name,
    { multiStore: true, ...(storeId ? { storeId } : {}) }, options, name.endsWith('-refresh'));
  const api = {
    googleSignInUrl: () => '/api/merchant/auth/oauth/google?returnTo=merchant',
    getSession: options => request('/api/merchant/auth/session', undefined, options),
    signIn: (credentials, options) => request('/api/merchant/auth/signin', credentials, options),
    signUp: (credentials, options) => request('/api/merchant/auth/signup', credentials, options),
    logout: options => request('/api/merchant/auth/logout', {}, options),
    getMerchant: options => rpc('merchant-me', {}, options),
    saveProfile: (profile, options) => rpc('merchant-profile-upsert', profile, options),
    updateSettings: (settings, options) => rpc('merchant-settings-update', settings, options),
    getShopifyStatus: options => storeRead('shopify-status', options),
    connectShopify: (shop, options) => rpc('shopify-connect', { shopDomain: shop.shopDomain, multiStore: true }, options, true),
    importShopify: options => storeRead('shopify-refresh', options),
    disconnectShopify: options => rpc('shopify-disconnect', {}, options, true),
    getWooCommerceStatus: options => storeRead('woocommerce-status', options),
    connectWooCommerce: ({ storeUrl }, options) => rpc('woocommerce-connect', { storeUrl, multiStore: true }, options, true),
    importWooCommerce: options => storeRead('woocommerce-refresh', options),
    listProducts: (query = {}, options) => rpc('products-list', query, options),
    saveProduct: (product, options) => rpc('products-upsert', product, options),
    archiveProduct: (product, options) => rpc('products-archive', product, options),
    listCategories: (query = {}, options) => rpc('categories-list', query, options),
    listSales: (query = {}, options) => rpc('sales-list', query, options),
    salesReport: (query = {}, options) => rpc('sales-report', query, options),
    getSale: (sale, options) => rpc('sales-get', sale, options),
    cancelSale: (sale, options) => rpc('sales-cancel', sale, options, true),
    shareSale: (sale, options) => rpc('sales-share', sale, options),
    pendingSales: (query = {}, options) => rpc('sales-pending', query, options),
    async submitBankAccount(payload, options) {
      let request;
      try {
        request = bankRequest(payload, payload?.idempotencyKey);
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(request.idempotencyKey || '')) {
          throw new MerchantApiError('INVALID_REQUEST', 'La solicitud requiere una clave de intento única.');
        }
        const me = await api.getMerchant(options);
        if (!bankRegistrationAllowed(me)) throw new MerchantApiError('ACTIVATION_UNAVAILABLE', 'La activación bancaria no está disponible para tu cuenta. Consulta su estado o continúa con tus productos.');
      } catch (error) { error.beforeMutation = true; throw error; }
      return rpc('bank-account-submit', { ...request, expectedPaymentMode: 'live' }, options, true);
    },
    async connectPey({ apiKey }, options) {
      const me = await api.getMerchant(options);
      if (me.capabilities?.paymentMode !== 'live' || me.capabilities?.merchantPeyAvailable !== true) {
        throw new MerchantApiError('PEY_UNAVAILABLE', 'La conexión con tu cuenta Pey aún no está disponible.');
      }
      return rpc('pey-account-connect', { apiKey, expectedPaymentMode: 'live', ownershipConfirmed: true }, options, true);
    },
    async createSale(payload, options) {
      if (typeof payload?.idempotencyKey !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(payload.idempotencyKey)) {
        throw new MerchantApiError('INVALID_REQUEST', 'El cobro requiere una clave de intento única.');
      }
      const me = await api.getMerchant(options);
      if (me.activation?.paymentsEnabled !== true || me.capabilities?.paymentMode !== 'live' ||
          me.capabilities?.providerEnvironment !== 'production') {
        throw new MerchantApiError('PAYMENTS_UNAVAILABLE', 'Activa tu cuenta para cobrar con dinero real.');
      }
      const result = await rpc('sales-create', { ...payload, expectedPaymentMode: 'live' }, options, true);
      if (!result.sale || result.sale.demo !== false) {
        throw new MerchantApiError('ENVIRONMENT_MISMATCH', 'No pudimos verificar el entorno del cobro.', { ambiguous: true });
      }
      return result;
    },
  };
  return Object.freeze(api);
}

export const merchantApi = createMerchantApi();
