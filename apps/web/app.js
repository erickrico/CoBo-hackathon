import { icon } from './icons.js';
import {
  bffLogout, bffRpc, bffSession, bffSignIn, bffSignUp, bffUploadProductPhoto, parseProductsCsv
} from './api.js';
import {
  dateInPeriod, dateLabel, initialData, lineTotal, money, parseCents,
  saleConcept, saleNumber, searchMatches, stockState, timeLabel
} from './model.js';

const sections = { caja: 'Caja', productos: 'Productos', ventas: 'Ventas', ajustes: 'Ajustes' };
const data = initialData();
const state = {
  mode: 'loading', // 'loading' | 'local' | 'auth' | 'bff'
  bffReady: false,
  loadError: null,
  user: null,
  me: null,
  summary: null,
  sheets: { connected: false, spreadsheetUrl: null, spreadsheetTitle: null, lastSyncedAt: null, conflicts: [] },
  productQuery: '',
  stockFilter: 'Todas',
  salePeriod: 1,
  saleFilter: 'Todos',
  selectedSale: 24,
  cart: new Map(),
  cartQuery: '',
  activeChargeSale: null,
  csvImport: null,
};

const navigation = document.querySelector('#navigation');
const main = document.querySelector('#main');
const dialog = document.querySelector('#dialog');
const feedback = document.querySelector('#feedback');
let toastTimer;
let dialogTrigger;
let pollTimer = null;

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[character]));
}

function currentSection() {
  const key = location.hash.slice(1);
  return Object.hasOwn(sections, key) ? key : 'caja';
}

function go(section) {
  if (currentSection() !== section) location.hash = section;
  else render();
}

function toast(message) {
  clearTimeout(toastTimer);
  feedback.textContent = message;
  toastTimer = setTimeout(() => { feedback.textContent = ''; }, 4500);
}

function pill(text, name = '', className = '') {
  return `<span class="pill ${className}">${name ? icon(name, 15) : ''}${text}</span>`;
}

function button(label, action, { name, kind = '', id, disabled = false } = {}) {
  return `<button type="button" class="button ${kind}" data-action="${action}"${id === undefined ? '' : ` data-id="${escapeHtml(id)}"`}${disabled ? ' disabled' : ''}>${name ? icon(name, 17) : ''}${label}</button>`;
}

function iconButton(name, action, label, id, disabled = false) {
  return `<button type="button" class="icon-button" data-action="${action}" aria-label="${escapeHtml(label)}"${id === undefined ? '' : ` data-id="${escapeHtml(id)}"`}${disabled ? ' disabled' : ''}>${icon(name, 18)}</button>`;
}

function status(text) {
  const warm = ['Pendiente', 'En revisión', 'Pocas piezas', 'Por cobrar'].includes(text);
  const mark = text === 'Pagada' || text === 'Activa' ? 'check' : text === 'En revisión' ? 'clock' : undefined;
  return pill(text, mark, 'status' + (warm ? ' warm' : ''));
}

function caption(title, subtitle, actions = '') {
  return `<header class="page-header">
    <div><h1>${title}</h1><p>${subtitle}</p></div>
    <div class="actions">${actions}</div>
  </header>`;
}

function searchField(id, placeholder, value) {
  return `<label class="search" for="${id}">${icon('search', 18)}<span class="sr-only">${placeholder}</span>
      <input id="${id}" type="search" placeholder="${placeholder}" value="${escapeHtml(value)}" autocomplete="off">
    </label>`;
}

function filter(id, label, options, value) {
  return `<label class="select" for="${id}"><span class="sr-only">${label}</span>
    <select id="${id}">${options.map(([key, text]) =>
      `<option value="${key}"${String(value) === String(key) ? ' selected' : ''}>${text}</option>`
    ).join('')}</select>${icon('down', 16)}
  </label>`;
}

function tile(itemOrName) {
  if (itemOrName && typeof itemOrName === 'object' && itemOrName.photoPath && state.mode === 'bff') {
    return `<img class="photo-thumb" src="/api/photos/${encodeURI(itemOrName.photoPath)}" alt="" width="36" height="36">`;
  }
  const name = typeof itemOrName === 'string' ? itemOrName : (itemOrName?.icon || 'productos');
  return `<span class="tile">${icon(name, 21)}</span>`;
}

function empty(message) {
  return `<p class="empty">${message}</p>`;
}

function mapSaleStatus(s) {
  if (s === 'paid') return 'Pagada';
  if (s === 'awaiting_payment' || s === 'creating') return 'Pendiente';
  if (s === 'expired') return 'No pagada';
  if (s === 'creation_unknown') return 'En revisión';
  return s || 'Pendiente';
}

function normalizeBffProduct(p) {
  return {
    id: p.id,
    name: p.name,
    icon: p.icon || 'bag',
    photoPath: p.photoPath || null,
    price: p.priceCents,
    trackStock: Boolean(p.trackStock),
    stock: p.trackStock ? (p.stockQuantity ?? 0) : null,
    quickAccess: Boolean(p.quickAccess),
    categoryId: p.categoryId || null,
  };
}

function normalizeBffSale(s) {
  return {
    id: s.id,
    number: s.number,
    date: new Date(s.createdAt),
    state: mapSaleStatus(s.status),
    rawStatus: s.status,
    total: s.totalCents,
    tipCents: s.tipCents || 0,
    concept: s.concept || (s.items?.length ? saleConcept(s.items.map(i => ({ name: i.name, quantity: i.quantity }))) : 'Cobro rápido'),
    lines: (s.items || []).map(i => ({ name: i.name, quantity: i.quantity, price: i.unitPriceCents })),
    charge: s.charge || null,
  };
}

function todayDateIso() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

async function enterBff(user) {
  state.user = user;
  state.mode = 'bff';
  state.bffReady = false;
  state.loadError = null;
  state.me = null;
  state.summary = null;
  data.products = [];
  data.sales = [];
  state.cart.clear();
  state.selectedSale = null;
  render();
  try {
    await refreshBffData();
    state.bffReady = true;
  } catch (error) {
    state.loadError = error.message;
  }
  render();
}

async function refreshBffData() {
  if (state.mode !== 'bff') return;
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Mexico_City';
  const period = state.salePeriod === 1
    ? { kind: 'day', date: todayDateIso(), timeZone: tz }
    : { kind: 'week', date: todayDateIso(), timeZone: tz };
  const [meRes, prodRes, salesRes] = await Promise.all([
    bffRpc('merchant-me', {}),
    bffRpc('products-list', { limit: 500 }),
    bffRpc('sales-report', { period, includeSummary: true, limit: 50 }),
  ]);
  state.me = meRes;
  data.products = (prodRes.products || []).map(normalizeBffProduct);
  data.sales = (salesRes.sales || []).map(normalizeBffSale);
  state.summary = salesRes.summary || null;
  if (!data.sales.some(s => String(s.id) === String(state.selectedSale))) {
    state.selectedSale = data.sales[0]?.id ?? null;
  }
}

function saleTable(sales, selected = null) {
  if (!sales.length) return empty('No hay ventas para este filtro.');
  return `<table class="table sales-table">
    <thead><tr><th scope="col">Venta</th><th scope="col">Hora</th><th scope="col">Concepto</th><th scope="col">Estado</th><th scope="col" class="number">Total</th></tr></thead>
    <tbody>${sales.map(sale => `
      <tr class="${String(sale.id) === String(selected) ? 'selected' : ''}">
        <td><button class="table-link" type="button" data-action="sale" data-id="${escapeHtml(sale.id)}" aria-label="Ver venta ${saleNumber(sale.number ?? sale.id)}"${String(sale.id) === String(selected) ? ' aria-current="true"' : ''}>${saleNumber(sale.number ?? sale.id)}</button></td>
        <td class="muted">${timeLabel.format(sale.date)}</td>
        <td>${escapeHtml(sale.concept)}</td>
        <td>${status(sale.state)}</td>
        <td class="number amount">${money(sale.total)}</td>
      </tr>`).join('')}</tbody>
  </table>`;
}

function sum(sales) {
  return sales.reduce((total, sale) => total + sale.total, 0);
}

function modeBadge() {
  if (state.mode !== 'bff') return pill('Datos de prueba', 'lock');
  const pm = state.me?.capabilities?.paymentMode || 'demo';
  const label = pm === 'live' ? 'Modo en vivo' : pm === 'demo' ? 'Modo demo' : 'Sin activar';
  return pill(label, pm === 'live' ? 'check' : 'lock');
}

function caja() {
  const isBff = state.mode === 'bff';
  const business = isBff ? (state.me?.merchant?.businessName || 'Mi negocio') : 'Bazar Luna';
  const today = isBff ? data.sales : data.sales.filter(sale => dateInPeriod(sale.date, 1));
  const paidTotal = isBff && state.summary ? state.summary.paid.totalCents : sum(today.filter(s => s.state === 'Pagada'));
  const paidCount = isBff && state.summary ? state.summary.paid.count : today.filter(s => s.state === 'Pagada').length;
  const pendingTotal = isBff && state.summary ? state.summary.pending.totalCents : sum(today.filter(s => s.state === 'Pendiente'));
  const pendingCount = isBff && state.summary ? state.summary.pending.count : today.filter(s => s.state === 'Pendiente').length;
  const low = isBff && state.summary
    ? (state.summary.lowStockCount || 0) + (state.summary.outOfStockCount || 0)
    : data.products.filter(item => item.trackStock !== false && item.stock <= 2).length;
  const date = new Intl.DateTimeFormat('es-MX', { day: 'numeric', month: 'long' }).format(new Date());
  const canDemo = isBff && Boolean(state.me?.capabilities?.demoControls);
  return caption('Caja', `${escapeHtml(business)} · Hoy, ${date}`, modeBadge()) + `
    <section class="summary" aria-label="Resumen de hoy">
      <div><span>Ventas pagadas</span><strong>${money(paidTotal)}</strong><small>${paidCount} ${isBff ? 'ventas' : 'ventas de prueba'} · MXN</small></div>
      <div><span>Por cobrar</span><strong>${money(pendingTotal)}</strong><small>${pendingCount} ${pendingCount === 1 ? 'cobro pendiente' : 'cobros pendientes'}</small></div>
      <div><span>Productos</span><strong>${data.products.length}</strong><small>${low ? low + ' para revisar' : 'Existencias al día'}</small></div>
    </section>
    <div class="actions cash-actions">
      ${button('Nueva venta', 'cart', { name: 'plus', kind: 'primary' })}
      ${button('Cobro rápido', 'quick', { name: 'bolt', kind: 'outline' })}
      ${canDemo ? button('Simular pago demo', 'demo-pay-latest', { name: 'check', kind: 'outline' }) : ''}
      <small class="muted">${isBff && state.me?.capabilities?.paymentMode === 'live' ? 'Cobros CoDi reales conectados.' : 'Las ventas se simulan sin mover dinero.'}</small>
    </div>
    <section class="section" aria-labelledby="recent-title">
      <div class="section-header"><h2 id="recent-title">Últimas ventas</h2><a href="#ventas" class="button outline">Ver ventas</a></div>
      ${saleTable(today.slice(0, 4))}
    </section>
    ${low ? `<section class="notice">
      <div class="notice-content">${tile('productos')}<div><h3>Revisa tus existencias</h3>
      <p>${low === 1 ? 'Un producto necesita revisión.' : low + ' productos tienen pocas piezas o están agotados.'}</p></div></div>
      ${button('Ver productos', 'stock-alerts')}
    </section>` : ''}
  `;
}

function filteredProducts() {
  return data.products.filter(item => searchMatches(item.name, state.productQuery) &&
    (state.stockFilter === 'Todas' ||
      (state.stockFilter === 'Revisar'
        ? (item.trackStock !== false && item.stock != null && item.stock <= 2)
        : stockState(item.stock, item.trackStock !== false) === state.stockFilter)));
}

function productTable() {
  const products = filteredProducts();
  if (!products.length) return empty('No encontramos productos con esos filtros.');
  return `<table class="table product-table">
    <thead><tr><th scope="col">Producto</th><th scope="col" class="number">Precio</th><th scope="col" class="number">Existencias</th><th scope="col">Estado</th><th scope="col" class="number">Acciones</th></tr></thead>
    <tbody>${products.map(item => `
      <tr>
        <td><div class="product-name">${tile(item)}<div>
          <strong>${escapeHtml(item.name)}</strong>
          <div class="mobile-stock-status">${status(stockState(item.stock, item.trackStock !== false))}</div>
        </div></div></td>
        <td class="number amount">${money(item.price)}</td>
        <td class="number"><span class="sr-only">Existencias: </span>${item.trackStock === false ? '—' : item.stock}</td>
        <td>${status(stockState(item.stock, item.trackStock !== false))}</td>
        <td class="number">${button('Editar', 'edit', { id: item.id, kind: 'outline compact' })}</td>
      </tr>`).join('')}</tbody>
  </table>
  <p class="table-footer">${products.length} ${products.length === 1 ? 'producto' : 'productos'} · Precios en MXN</p>`;
}

function productos() {
  const choices = [
    ['Todas', 'Todas las existencias'], ['Revisar', 'Para revisar'],
    ['Disponible', 'Disponibles'], ['Pocas piezas', 'Pocas piezas'], ['Agotado', 'Agotados']
  ];
  const headerActions = `
    ${state.mode === 'bff' ? button('Importar CSV', 'open-csv', { kind: 'outline' }) : ''}
    ${button('Agregar producto', 'add', { name: 'plus', kind: 'primary' })}
  `;
  return caption('Productos', 'Administra tu catálogo y revisa cuántas piezas te quedan.', headerActions) + `
    <div class="toolbar">
      ${searchField('product-query', 'Buscar por nombre', state.productQuery)}
      ${filter('stock-filter', 'Filtrar por existencias', choices, state.stockFilter)}
    </div>
    <section id="product-results" aria-label="Catálogo">${productTable()}</section>`;
}

function saleDetail(sale) {
  if (!sale) return '';
  const num = sale.number ?? sale.id;
  return `<aside class="panel sale-detail" id="sale-detail" aria-labelledby="sale-detail-title">
    <div class="section-header">
      <div><h2 id="sale-detail-title" tabindex="-1">Venta ${saleNumber(num)}</h2>
      <p>${dateLabel.format(sale.date)} · ${timeLabel.format(sale.date)}</p></div>
      ${status(sale.state)}
    </div>
    <div class="total-box"><span>${state.mode === 'bff' ? 'Total' : 'Total de prueba'}</span><strong>${money(sale.total)}</strong></div>
    <h3>${sale.lines.length ? 'Productos de la venta' : 'Concepto'}</h3>
    ${sale.lines.length ? sale.lines.map(line => `<div class="detail-row">
      <div><strong>${escapeHtml(line.name)}</strong><p>${line.quantity} ${line.quantity === 1 ? 'pieza' : 'piezas'}</p></div>
      <strong class="amount">${money(line.price * line.quantity)}</strong>
    </div>`).join('') : `<div class="detail-row"><strong>${escapeHtml(sale.concept || 'Cobro rápido')}</strong></div>`}
    ${sale.state === 'Pendiente' && sale.charge?.qrString ? button('Ver QR de cobro', 'show-qr', { id: sale.id, kind: 'primary' }) : ''}
    <p class="detail-note">${icon('lock', 15)}${state.mode === 'bff' && state.me?.capabilities?.paymentMode === 'live' ? 'Operación registrada en CoBo.' : 'Venta de prueba, sin movimiento de dinero.'}</p>
  </aside>`;
}

function ventas() {
  const sales = data.sales.filter(sale =>
    (state.mode === 'bff' || dateInPeriod(sale.date, state.salePeriod)) &&
    (state.saleFilter === 'Todos' || sale.state === state.saleFilter));
  const selected = sales.find(sale => String(sale.id) === String(state.selectedSale)) ?? sales[0];
  return caption('Ventas', 'Consulta los cobros y los productos de cada venta.', modeBadge()) + `
    <div class="split-layout">
      <section class="section" aria-labelledby="history-title">
        <div class="section-header wrap"><h2 id="history-title">Historial</h2>
          <div class="actions">
            ${filter('sale-period', 'Periodo', [[1, 'Hoy'], [7, 'Últimos 7 días']], state.salePeriod)}
            ${filter('sale-filter', 'Estado', [['Todos', 'Todos los estados'], ['Pagada', 'Pagadas'], ['Pendiente', 'Pendientes'], ['No pagada', 'No pagadas']], state.saleFilter)}
          </div>
        </div>
        ${saleTable(sales, selected?.id)}
        <p class="table-footer">${sales.length} ${sales.length === 1 ? 'venta' : 'ventas'} · Importes en MXN</p>
      </section>
      ${saleDetail(selected)}
    </div>`;
}

function ajustes() {
  if (state.mode !== 'bff') {
    return caption('Ajustes', 'Revisa el estado de tus cobros y los datos del negocio.') + `
      <div class="split-layout settings-layout">
        <section class="panel" aria-labelledby="activation-title">
          <div class="section-header">
            <div class="notice-content">${tile('clock')}<h2 id="activation-title">Activación de cobros</h2></div>
            ${status('En revisión')}
          </div>
          <div>
            <h3 class="large">Recibimos tu solicitud</h3>
            <p>Puedes preparar tu catálogo mientras revisamos la cuenta. Podrás cobrar cuando tu cuenta esté activa.</p>
          </div>
          <div class="total-box bank">
            <div class="section-header"><span>${icon('bank', 19)}Cuenta para recibir</span><strong>•••• 7899</strong></div>
            <p>${icon('lock', 15)}Cobros deshabilitados durante la revisión.</p>
          </div>
          <div class="section-header wrap">
            <a href="#productos" class="button primary">Preparar productos</a>
            ${button('Actualizar estado', 'refresh', { kind: 'outline' })}
          </div>
          <small class="muted">Estado de ejemplo. La activación real se gestiona fuera del prototipo.</small>
        </section>
        <section class="business" aria-labelledby="business-title">
          <h2 id="business-title">Mi negocio</h2>
          <div class="detail-row"><div><strong>Nombre del negocio</strong><p>Bazar Luna</p></div>${icon('productos', 19)}</div>
          <div class="detail-row"><div><strong>Teléfono de acceso</strong><p>+52 ••• ••• 0193</p></div>${icon('lock', 19)}</div>
        </section>
      </div>`;
  }

  const m = state.me?.merchant;
  const b = state.me?.bankAccount;
  const act = state.me?.activation?.state || 'needs_profile';
  const actLabel = act === 'active' ? 'Activa' : act === 'pending_bank' ? 'En revisión' : 'Pendiente';
  return caption('Ajustes', 'Gestiona tu cuenta, CLABE de cobro y sincronización con Google Sheets.', button('Cerrar sesión', 'logout', { kind: 'outline' })) + `
    <div class="split-layout settings-layout">
      <section class="panel" aria-labelledby="activation-title">
        <div class="section-header">
          <div class="notice-content">${tile(act === 'active' ? 'check' : 'clock')}<h2 id="activation-title">Activación de cobros</h2></div>
          ${status(actLabel)}
        </div>
        <div class="total-box bank">
          <div class="section-header"><span>${icon('bank', 19)}Cuenta para recibir</span><strong>${b?.clabeLast4 ? '•••• ' + escapeHtml(b.clabeLast4) : 'Sin cuenta'}</strong></div>
          <p>${icon('lock', 15)}Estado bancario: ${escapeHtml(b?.status || 'No registrada')}</p>
        </div>
        <form id="bank-form" class="form">
          <label>Titular de la cuenta<input name="holderName" required value="${escapeHtml(b?.holderName || m?.fullName || '')}"></label>
          <div class="form-row">
            <label>Tipo<select name="entity"><option value="INDIVIDUAL">Persona física</option><option value="COMPANY">Empresa</option></select></label>
            <label>CLABE (18 dígitos)<input name="clabe" required minlength="18" maxlength="18" pattern="\\d{18}" placeholder="012180015826225713"></label>
          </div>
          <div class="actions wrap">
            <button type="submit" class="button primary">Guardar CLABE</button>
            ${button('Actualizar estado', 'refresh', { kind: 'outline' })}
          </div>
        </form>
      </section>
      <section class="business" aria-labelledby="business-title">
        <h2 id="business-title">Mi negocio</h2>
        <form id="profile-form" class="form">
          <label>Nombre completo<input name="fullName" required value="${escapeHtml(m?.fullName || '')}"></label>
          <label>Nombre del negocio<input name="businessName" required value="${escapeHtml(m?.businessName || '')}"></label>
          <label>Teléfono (+52...)<input name="phoneE164" value="${escapeHtml(m?.phoneE164 || '')}" placeholder="+525512345678"></label>
          <button type="submit" class="button outline">Guardar perfil</button>
        </form>
        <hr>
        <h3>Google Sheets</h3>
        ${state.sheets.connected
          ? `<p>Conectado a <strong>${escapeHtml(state.sheets.spreadsheetTitle || 'Hoja de CoBo')}</strong>${state.sheets.lastSyncedAt ? ' · Última sync: ' + escapeHtml(state.sheets.lastSyncedAt) : ''}</p>
             <div class="actions wrap">
               ${button('Sincronizar ahora', 'sheets-sync', { kind: 'primary' })}
               ${button('Desconectar', 'sheets-disconnect', { kind: 'outline' })}
             </div>
             ${state.sheets.conflicts?.length ? `<div class="csv-preview"><strong>Conflictos (${state.sheets.conflicts.length})</strong>${state.sheets.conflicts.map(c => `
               <div class="detail-row">
                 <div><strong>${escapeHtml(c.name)}</strong><p>CoBo: ${money(c.cobo.priceCents)} vs Sheet: ${money(c.sheet.priceCents)}</p></div>
                 <div class="actions">
                   ${button('Usar CoBo', 'sheets-resolve-cobo', { id: c.productId, kind: 'outline compact' })}
                   ${button('Usar Sheet', 'sheets-resolve-sheet', { id: c.productId, kind: 'outline compact' })}
                 </div>
               </div>`).join('')}</div>` : ''}`
          : `<p>Exporta tus ventas y sincroniza tu catálogo con Google Sheets.</p>
             ${button('Conectar Google Sheets', 'sheets-connect-open', { kind: 'outline' })}`}
        <hr>
        <h3>Cuenta</h3>
        <p class="muted">Sesión: ${escapeHtml(state.user?.email || m?.email || '')}</p>
        ${button('Eliminar cuenta', 'account-delete-open', { kind: 'outline danger' })}
      </section>
    </div>`;
}

function renderAuthScreen() {
  navigation.innerHTML = '';
  main.innerHTML = `
    <section class="panel auth-card" aria-labelledby="auth-title">
      <h1 id="auth-title">Inicia sesión en CoBo</h1>
      <p>Accede a tu caja, catálogo y ventas reales o demo.</p>
      <form id="signin-form" class="form">
        <label>Correo electrónico<input name="email" type="email" required autocomplete="email"></label>
        <label>Contraseña<input name="password" type="password" required minlength="8" autocomplete="current-password"></label>
        <div class="actions wrap">
          <button type="submit" class="button primary">Iniciar sesión</button>
          <a href="/auth/oauth/google/authorize" class="button outline">Continuar con Google</a>
        </div>
      </form>
      <hr>
      <form id="signup-form" class="form">
        <h3>¿Nuevo en CoBo?</h3>
        <label>Correo electrónico<input name="email" type="email" required></label>
        <label>Contraseña (mínimo 15 caracteres)<input name="password" type="password" required minlength="15"></label>
        <button type="submit" class="button outline">Crear cuenta</button>
      </form>
      <hr>
      ${button('Explorar prototipo local', 'use-local', { kind: 'outline' })}
    </section>
  `;
  document.title = 'Iniciar sesión · CoBo';
}

const screens = { caja, productos, ventas, ajustes };

function render() {
  if (state.mode === 'loading' || (state.mode === 'bff' && !state.bffReady)) {
    navigation.innerHTML = '';
    main.innerHTML = state.loadError
      ? `<section role="alert"><h1>No pudimos cargar tu negocio</h1><p>${escapeHtml(state.loadError)}</p>${button('Reintentar', 'retry-load')}${button('Cerrar sesión', 'logout')}</section>`
      : '<p role="status">Cargando tu negocio…</p>';
    return;
  }
  if (state.mode === 'auth') {
    renderAuthScreen();
    return;
  }
  const section = currentSection();
  const profileName = state.mode === 'bff' ? (state.me?.merchant?.businessName || 'Mi negocio') : 'Bazar Luna';
  const profileEl = document.querySelector('.profile strong');
  if (profileEl) profileEl.textContent = profileName;
  navigation.innerHTML = Object.entries(sections).map(([key, title]) =>
    `<a href="#${key}"${key === section ? ' aria-current="page"' : ''}>${icon(key, 19)}<span>${title}</span></a>`
  ).join('');
  main.innerHTML = screens[section]();
  document.title = sections[section] + ' · CoBo';
}

function openDialog(context, markup, wide = false) {
  if (!dialog.open) dialogTrigger = document.activeElement;
  dialog.dataset.context = context;
  dialog.classList.toggle('wide', wide);
  dialog.innerHTML = markup;
  if (!dialog.open) dialog.showModal();
  dialog.querySelector('[data-focus]')?.focus();
}

function dialogHeader(title, subtitle) {
  return `<header class="section-header dialog-header">
    <div><h2 id="dialog-title">${title}</h2><p>${subtitle}</p></div>
    ${iconButton('close', 'close', 'Cerrar')}
  </header>`;
}

function maxQty(item) {
  return item.trackStock === false || item.stock == null ? 99 : Math.max(0, item.stock);
}

function cartLines() {
  return data.products.flatMap(item => {
    const quantity = Math.min(maxQty(item), state.cart.get(item.id) ?? 0);
    return quantity ? [{ ...item, quantity }] : [];
  });
}

function cartProducts() {
  const products = data.products.filter(item => searchMatches(item.name, state.cartQuery));
  if (!products.length) return empty('No encontramos productos con ese nombre.');
  return products.map(item => `
    <div class="cart-row">
      <div class="product-name">${tile(item)}<div><strong>${escapeHtml(item.name)}</strong>
        <p>${money(item.price)} · ${item.trackStock === false ? 'Disponible' : (item.stock ? item.stock + ' disponibles' : 'Agotado')}</p></div></div>
      ${iconButton('plus', 'cart-add', 'Agregar ' + item.name, item.id, (state.cart.get(item.id) ?? 0) >= maxQty(item))}
    </div>`).join('');
}

function cartSummary() {
  const lines = cartLines();
  const label = state.mode === 'bff' ? 'Cobrar con CoDi' : 'Simular pago';
  return `<h3>Venta actual</h3>
    ${lines.length ? lines.map(item => `
      <div class="cart-row">
        <div><strong>${escapeHtml(item.name)}</strong><p>${money(item.price * item.quantity)}</p></div>
        <div class="stepper">
          ${iconButton('minus', 'cart-remove', 'Quitar ' + item.name, item.id)}
          <span aria-label="Cantidad">${item.quantity}</span>
          ${iconButton('plus', 'cart-add', 'Agregar ' + item.name, item.id, item.quantity >= maxQty(item))}
        </div>
      </div>`).join('') : empty('Agrega un producto para empezar.')}
    <div class="total-box"><span>${state.mode === 'bff' ? 'Total' : 'Total de prueba'}</span><strong>${money(lineTotal(lines))}</strong></div>
    ${button(label, 'cart-confirm', { name: 'check', kind: 'primary', disabled: !lines.length })}
  `;
}

function showCart() {
  openDialog('cart', dialogHeader(state.mode === 'bff' ? 'Nueva venta' : 'Nueva venta de prueba', 'Elige productos para cobrar.') + `
    <div class="checkout">
      <section aria-label="Productos para la venta">
        ${searchField('cart-query', 'Buscar producto', state.cartQuery)}
        <div id="cart-products">${cartProducts()}</div>
      </section>
      <section id="cart-summary" class="panel" aria-label="Venta actual">${cartSummary()}</section>
    </div>`, true);
  dialog.querySelector('#cart-query').focus();
}

function changeCart(rawId, change, trigger) {
  const item = data.products.find(product => String(product.id) === String(rawId));
  if (!item) return;
  const quantity = Math.max(0, Math.min(maxQty(item), (state.cart.get(item.id) ?? 0) + change));
  if (quantity) state.cart.set(item.id, quantity);
  else state.cart.delete(item.id);
  const area = trigger.closest('#cart-summary, #cart-products');
  const action = trigger.dataset.action;
  dialog.querySelector('#cart-products').innerHTML = cartProducts();
  dialog.querySelector('#cart-summary').innerHTML = cartSummary();
  const replacement = area.querySelector(`[data-action="${action}"][data-id="${item.id}"]:not(:disabled)`);
  (replacement ?? dialog.querySelector('#cart-query')).focus();
}

function showQuickCharge() {
  openDialog('quick', dialogHeader(state.mode === 'bff' ? 'Cobro rápido' : 'Cobro rápido de prueba', 'Ingresa un importe para cobrar.') + `
    <form id="quick-form" class="form">
      <label>Importe en MXN<input name="amount" data-focus required inputmode="decimal" placeholder="0.00" maxlength="8" aria-describedby="quick-help"></label>
      <label>Concepto (opcional)<input name="concept" maxlength="80" placeholder="Cobro rápido"></label>
      <p id="quick-help">${state.mode === 'bff' ? 'Se generará un cobro CoDi.' : 'No se genera un QR ni se mueve dinero.'}</p>
      <button type="submit" class="button primary">${icon('check', 17)}${state.mode === 'bff' ? 'Generar QR CoDi' : 'Simular pago'}</button>
    </form>`);
}

function showProduct(rawId) {
  const item = data.products.find(product => String(product.id) === String(rawId));
  const name = item ? 'Editar producto' : 'Agregar producto';
  openDialog('product', dialogHeader(name, state.mode === 'bff' ? 'Cambios guardados en tu catálogo.' : 'Los cambios se guardan durante esta sesión de prueba.') + `
    <form id="product-form" class="form" data-id="${escapeHtml(item?.id ?? '')}">
      <label>Nombre<input name="name" data-focus required maxlength="55" value="${escapeHtml(item?.name ?? '')}"></label>
      <div class="form-row">
        <label>Precio en MXN<input name="price" required inputmode="decimal" maxlength="8" value="${item ? (item.price / 100).toFixed(2) : ''}"></label>
        <label>Existencias<input name="stock" required type="number" inputmode="numeric" min="0" max="9999" step="1" value="${item?.stock ?? 0}"></label>
      </div>
      ${state.mode === 'bff' ? `<label>Foto (JPEG/PNG/HEIC, máx 5 MB)<input name="photo" type="file" accept="image/jpeg,image/png,image/heic"></label>` : ''}
      <div class="actions wrap">
        <button type="submit" class="button primary">${icon('check', 17)}Guardar producto</button>
        ${item && state.mode === 'bff' ? button('Archivar', 'archive-product', { id: item.id, kind: 'outline danger' }) : ''}
      </div>
    </form>`);
}

function showQrModal(sale) {
  clearInterval(pollTimer);
  state.activeChargeSale = sale;
  const canDemo = Boolean(state.me?.capabilities?.demoControls);
  openDialog('qr', dialogHeader(`Cobro ${saleNumber(sale.number ?? sale.id)}`, 'Escanea con CoDi para pagar.') + `
    <div class="qr-box">
      <div class="total-box"><span>Total</span><strong>${money(sale.total)}</strong></div>
      <p>Estado: ${status(sale.state)}</p>
      ${sale.charge?.qrString ? `<pre class="qr-code">${escapeHtml(sale.charge.qrString)}</pre>` : '<p class="muted">QR pendiente</p>'}
      <div class="actions wrap">
        ${canDemo && sale.state === 'Pendiente' ? button('Simular pago', 'demo-pay-sale', { id: sale.id, kind: 'primary' }) : ''}
        ${button('Cerrar', 'close', { kind: 'outline' })}
      </div>
    </div>`);
  if (state.mode === 'bff' && sale.state === 'Pendiente') {
    pollTimer = setInterval(async () => {
      try {
        const res = await bffRpc('sales-get', { id: sale.id });
        const fresh = normalizeBffSale(res.sale);
        if (fresh.state !== 'Pendiente') {
          clearInterval(pollTimer);
          pollTimer = null;
          await refreshBffData();
          showQrModal(fresh);
          render();
        }
      } catch {}
    }, 3000);
  }
}

function showCsvDialog() {
  state.csvImport = null;
  openDialog('csv', dialogHeader('Importar productos (CSV)', 'Sube o pega un CSV con columnas: name, priceMxn, trackStock, stockQuantity, quickAccess') + `
    <form id="csv-form" class="form">
      <label>Archivo CSV<input id="csv-file" type="file" accept=".csv,text/csv"></label>
      <label>O pega aquí el CSV<textarea name="csvText" rows="5" placeholder="name,priceMxn,trackStock,stockQuantity,quickAccess&#10;Taco al pastor,25.00,true,40,true"></textarea></label>
      <div id="csv-preview-area"></div>
      <div class="actions wrap">
        <button type="submit" class="button outline">Previsualizar</button>
        ${button('Aplicar importación', 'csv-apply', { kind: 'primary', disabled: true })}
      </div>
    </form>`, true);
}

function recordSale(lines, total) {
  const sale = {
    id: (data.sales[0]?.id || 0) + 1, date: new Date(), state: 'Pagada',
    total, concept: lines.length ? saleConcept(lines) : 'Cobro rápido',
    lines: lines.map(({ name, quantity, price }) => ({ name, quantity, price }))
  };
  data.sales.unshift(sale);
  state.selectedSale = sale.id;
  dialog.close();
  render();
  main.querySelector('[data-action="sale"]')?.focus();
  toast('Venta ' + saleNumber(sale.id) + ' guardada como prueba.');
}

function focusFilter(input) {
  const { id } = input;
  render();
  document.getElementById(id).focus();
}

navigation.addEventListener('click', event => {
  const link = event.target.closest('a');
  if (link?.hash === location.hash) {
    event.preventDefault();
    main.focus();
  }
});

document.querySelector('.skip').addEventListener('click', event => {
  event.preventDefault();
  main.focus();
});

window.addEventListener('hashchange', () => {
  render();
  window.scrollTo(0, 0);
  main.focus({ preventScroll: true });
});

document.addEventListener('click', async event => {
  const trigger = event.target.closest('[data-action]');
  if (!trigger) return;
  const rawId = trigger.dataset.id;
  const id = /^\d+$/.test(String(rawId)) ? Number(rawId) : rawId;
  switch (trigger.dataset.action) {
    case 'retry-load':
      await enterBff(state.user);
      break;
    case 'use-local':
      Object.assign(data, initialData());
      state.mode = 'local';
      render();
      break;
    case 'logout':
      await bffLogout();
      state.mode = 'auth';
      render();
      break;
    case 'cart': showCart(); break;
    case 'quick': showQuickCharge(); break;
    case 'add': showProduct(); break;
    case 'edit': showProduct(rawId); break;
    case 'open-csv': showCsvDialog(); break;
    case 'close':
      clearInterval(pollTimer);
      pollTimer = null;
      dialog.close();
      break;
    case 'cart-add': changeCart(rawId, 1, trigger); break;
    case 'cart-remove': changeCart(rawId, -1, trigger); break;
    case 'cart-confirm': {
      const lines = cartLines();
      if (!lines.length) break;
      if (state.mode === 'bff') {
        try {
          const res = await bffRpc('sales-create', {
            idempotencyKey: crypto.randomUUID(),
            kind: 'itemized',
            items: lines.map(l => ({ productId: l.id, quantity: l.quantity })),
          });
          state.cart.clear();
          state.cartQuery = '';
          const created = normalizeBffSale(res.sale);
          await refreshBffData();
          render();
          showQrModal(created);
        } catch (e) { toast(e.message); }
        break;
      }
      for (const { id: productId, quantity } of lines) {
        const prod = data.products.find(item => item.id === productId);
        if (prod && prod.trackStock !== false) prod.stock -= quantity;
      }
      state.cart.clear();
      state.cartQuery = '';
      recordSale(lines, lineTotal(lines));
      break;
    }
    case 'show-qr': {
      const s = data.sales.find(x => String(x.id) === String(rawId));
      if (s) showQrModal(s);
      break;
    }
    case 'demo-pay-sale':
    case 'demo-pay-latest': {
      const target = rawId
        ? data.sales.find(s => String(s.id) === String(rawId))
        : data.sales.find(s => s.state === 'Pendiente');
      if (!target) { toast('No hay cobros pendientes.'); break; }
      try {
        await bffRpc('demo-controls', { action: 'pay_sale', saleId: target.id });
        await refreshBffData();
        render();
        if (dialog.open && state.activeChargeSale) {
          const fresh = data.sales.find(s => String(s.id) === String(target.id));
          if (fresh) showQrModal(fresh);
        }
        toast('Pago demo simulado.');
      } catch (e) { toast(e.message); }
      break;
    }
    case 'archive-product': {
      try {
        await bffRpc('products-archive', { id: rawId, archived: true });
        await refreshBffData();
        dialog.close();
        render();
        toast('Producto archivado.');
      } catch (e) { toast(e.message); }
      break;
    }
    case 'csv-apply': {
      if (!state.csvImport) break;
      try {
        const res = await bffRpc('products-import', {
          mode: 'apply',
          idempotencyKey: state.csvImport.idempotencyKey,
          items: state.csvImport.items,
        });
        await refreshBffData();
        dialog.close();
        render();
        toast(`Importación completa: ${res.toCreate} creados, ${res.toUpdate} actualizados.`);
      } catch (e) { toast(e.message); }
      break;
    }
    case 'sale': {
      state.selectedSale = id;
      if (currentSection() === 'caja') {
        state.salePeriod = 1;
        state.saleFilter = 'Todos';
        go('ventas');
      } else {
        render();
        document.querySelector('#sale-detail-title')?.focus();
      }
      break;
    }
    case 'stock-alerts':
      state.stockFilter = 'Revisar';
      state.productQuery = '';
      go('productos');
      break;
    case 'refresh':
      if (state.mode === 'bff') {
        try {
          await refreshBffData();
          render();
          toast('Estado actualizado.');
        } catch (e) { toast(e.message); }
      } else {
        toast('Estado de ejemplo: la cuenta sigue en revisión.');
      }
      break;
    case 'sheets-connect-open':
      openDialog('sheets', dialogHeader('Conectar Google Sheets', 'Pega el código OAuth o refreshToken para vincular tu hoja.') + `
        <form id="sheets-form" class="form">
          <label>Refresh Token / Code<input name="refreshToken" data-focus required placeholder="1//..."></label>
          <label>Título de hoja<input name="spreadsheetTitle" value="CoBo — Catálogo y Ventas"></label>
          <button type="submit" class="button primary">Conectar</button>
        </form>`);
      break;
    case 'sheets-sync':
    case 'sheets-resolve-cobo':
    case 'sheets-resolve-sheet': {
      try {
        const resolutions = {};
        if (trigger.dataset.action === 'sheets-resolve-cobo') resolutions[rawId] = 'use_cobo';
        if (trigger.dataset.action === 'sheets-resolve-sheet') resolutions[rawId] = 'use_sheet';
        const res = await bffRpc('sheets-sync', { resolutions });
        state.sheets = { ...state.sheets, ...res, connected: true };
        await refreshBffData();
        render();
        toast(`Sincronizado (${res.ventasExported} ventas, ${res.productosUpdated} productos).`);
      } catch (e) { toast(e.message); }
      break;
    }
    case 'sheets-disconnect':
      try {
        await bffRpc('sheets-disconnect', {});
        state.sheets = { connected: false, spreadsheetUrl: null, spreadsheetTitle: null, lastSyncedAt: null, conflicts: [] };
        render();
        toast('Google Sheets desconectado.');
      } catch (e) { toast(e.message); }
      break;
    case 'account-delete-open':
      openDialog('delete-account', dialogHeader('Eliminar cuenta', 'Se eliminarán tus fotos y dispositivos. Tus registros contables se conservan.') + `
        <div class="actions wrap">
          ${button('Confirmar eliminación', 'account-delete-confirm', { kind: 'primary danger' })}
          ${button('Cancelar', 'close', { kind: 'outline' })}
        </div>`);
      break;
    case 'account-delete-confirm':
      try {
        await bffRpc('account-delete', { confirm: true });
        await bffLogout();
        dialog.close();
        state.mode = 'auth';
        render();
        toast('Cuenta eliminada.');
      } catch (e) { toast(e.message); }
      break;
  }
});

document.addEventListener('input', event => {
  const input = event.target;
  if (input instanceof HTMLInputElement && input.validity.customError) input.setCustomValidity('');
  if (input.id === 'product-query') {
    state.productQuery = input.value;
    document.querySelector('#product-results').innerHTML = productTable();
  }
  if (input.id === 'cart-query') {
    state.cartQuery = input.value;
    dialog.querySelector('#cart-products').innerHTML = cartProducts();
  }
});

document.addEventListener('change', async event => {
  const input = event.target;
  if (input.id === 'stock-filter') {
    state.stockFilter = input.value;
    document.querySelector('#product-results').innerHTML = productTable();
  }
  if (input.id === 'sale-period') {
    state.salePeriod = Number(input.value);
    if (state.mode === 'bff') await refreshBffData().catch(() => null);
    focusFilter(input);
  }
  if (input.id === 'sale-filter') {
    state.saleFilter = input.value;
    focusFilter(input);
  }
  if (input.id === 'csv-file' && input.files?.[0]) {
    const text = await input.files[0].text();
    const ta = dialog.querySelector('textarea[name="csvText"]');
    if (ta) ta.value = text;
  }
});

document.addEventListener('submit', async event => {
  const form = event.target;
  if (form.id === 'signin-form') {
    event.preventDefault();
    try {
      await bffSignIn(form.elements.email.value, form.elements.password.value);
      const sess = await bffSession();
      await enterBff(sess.user);
      if (state.bffReady) toast('Sesión iniciada.');
    } catch (e) { toast(e.message); }
    return;
  }
  if (form.id === 'signup-form') {
    event.preventDefault();
    try {
      await bffSignUp(form.elements.email.value, form.elements.password.value);
      toast('Cuenta creada. Revisa tu correo para confirmarla.');
    } catch (e) { toast(e.message); }
    return;
  }
  if (form.id === 'profile-form') {
    event.preventDefault();
    try {
      await bffRpc('merchant-profile-upsert', {
        fullName: form.elements.fullName.value.trim(),
        businessName: form.elements.businessName.value.trim(),
        ...(form.elements.phoneE164.value.trim() ? { phoneE164: form.elements.phoneE164.value.trim() } : {}),
      });
      await refreshBffData();
      render();
      toast('Perfil actualizado.');
    } catch (e) { toast(e.message); }
    return;
  }
  if (form.id === 'bank-form') {
    event.preventDefault();
    try {
      await bffRpc('bank-account-submit', {
        idempotencyKey: crypto.randomUUID(),
        holderName: form.elements.holderName.value.trim(),
        entity: form.elements.entity.value,
        clabe: form.elements.clabe.value.trim(),
        alias: state.me?.merchant?.businessName || 'CoBo',
      });
      await refreshBffData();
      render();
      toast('CLABE enviada a revisión.');
    } catch (e) { toast(e.message); }
  }
});

dialog.addEventListener('close', () => {
  clearInterval(pollTimer);
  pollTimer = null;
  if (dialogTrigger?.isConnected) dialogTrigger.focus();
});

dialog.addEventListener('submit', async event => {
  const form = event.target;
  event.preventDefault();
  if (form.id === 'csv-form') {
    const items = parseProductsCsv(form.elements.csvText.value);
    if (!items.length) { toast('El CSV está vacío.'); return; }
    try {
      const idempotencyKey = crypto.randomUUID();
      const preview = await bffRpc('products-import', { mode: 'dry_run', idempotencyKey, items });
      state.csvImport = { idempotencyKey, items, preview };
      dialog.querySelector('#csv-preview-area').innerHTML = `<div class="csv-preview">
        <p>Crear: <strong>${preview.toCreate}</strong> · Actualizar: <strong>${preview.toUpdate}</strong> · Errores: <strong>${preview.errors.length}</strong></p>
        ${preview.errors.map(er => `<p class="muted">Fila ${er.row + 1} (${escapeHtml(er.field)}): ${escapeHtml(er.message)}</p>`).join('')}
      </div>`;
      const applyBtn = dialog.querySelector('[data-action="csv-apply"]');
      if (applyBtn) applyBtn.disabled = preview.errors.length > 0;
    } catch (e) { toast(e.message); }
    return;
  }
  if (form.id === 'sheets-form') {
    try {
      const res = await bffRpc('sheets-connect', {
        refreshToken: form.elements.refreshToken.value.trim(),
        spreadsheetTitle: form.elements.spreadsheetTitle.value.trim(),
      });
      state.sheets = { ...state.sheets, ...res, connected: true };
      dialog.close();
      render();
      toast('Google Sheets conectado.');
    } catch (e) { toast(e.message); }
    return;
  }

  const input = form.elements.namedItem(form.id === 'quick-form' ? 'amount' : 'price');
  const price = parseCents(input.value);
  if (price === null) {
    input.setCustomValidity('Ingresa un importe mayor a cero, con hasta dos decimales.');
    input.reportValidity();
    return;
  }
  if (form.id === 'quick-form') {
    if (state.mode === 'bff') {
      try {
        const concept = form.elements.concept?.value.trim() || 'Cobro rápido';
        const res = await bffRpc('sales-create', {
          idempotencyKey: crypto.randomUUID(),
          kind: 'quick',
          amountCents: price,
          concept,
        });
        const created = normalizeBffSale(res.sale);
        await refreshBffData();
        render();
        showQrModal(created);
      } catch (e) { toast(e.message); }
      return;
    }
    recordSale([], price);
    return;
  }

  const nameInput = form.elements.namedItem('name');
  const name = nameInput.value.trim();
  if (!name) {
    nameInput.setCustomValidity('Escribe el nombre del producto.');
    nameInput.reportValidity();
    return;
  }
  const stock = form.elements.namedItem('stock').valueAsNumber;
  if (state.mode === 'bff') {
    try {
      const payload = {
        ...(form.dataset.id ? { id: form.dataset.id } : {}),
        name,
        priceCents: price,
        trackStock: true,
        stockQuantity: stock,
      };
      const upserted = await bffRpc('products-upsert', payload);
      const photoFile = form.elements.photo?.files?.[0];
      if (photoFile && upserted.product?.id) {
        await bffUploadProductPhoto(upserted.product.id, photoFile);
      }
      await refreshBffData();
      dialog.close();
      render();
      toast(form.dataset.id ? 'Producto actualizado.' : 'Producto agregado.');
    } catch (e) { toast(e.message); }
    return;
  }

  const existing = data.products.find(item => item.id === Number(form.dataset.id));
  if (existing) {
    Object.assign(existing, { name, price, stock });
    if ((state.cart.get(existing.id) ?? 0) > stock) state.cart.set(existing.id, stock);
  } else {
    const id = (data.products[data.products.length - 1]?.id || 0) + 1;
    data.products.push({ id, name, price, stock, icon: 'productos' });
    state.productQuery = '';
    state.stockFilter = 'Todas';
  }
  dialog.close();
  render();
  main.querySelector('[data-action="add"]')?.focus();
  toast(existing ? 'Producto actualizado.' : 'Producto agregado.');
});

async function bootstrap() {
  render();
  const sess = await bffSession();
  if (!sess.available) {
    state.mode = 'local';
    render();
    return;
  }
  if (sess.authenticated) {
    await enterBff(sess.user);
  } else {
    state.mode = 'auth';
  }
  render();
}

bootstrap();
