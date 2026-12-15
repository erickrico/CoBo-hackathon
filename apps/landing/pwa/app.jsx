import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  businessName, createConnected, createDemo, demoKey, demoMerchant, demoProducts, demoReport, demoSales,
  getSale, liveReport, loadCatalog, MAX_CENTS, money, pendingFor, simulateDemo,
} from './checkout.mjs';
import { Catalog, Charge, Glyph, Header, Keypad, Nav, Receipt, Sales, Welcome } from './views.jsx';
import './styles.css';
import { MerchantEntry } from './onboarding.jsx';

const go = route => { location.hash = route; };
const message = error => error instanceof TypeError || error.name === 'TimeoutError'
  ? 'No se pudo conectar. Revisa tu conexión e intenta de nuevo.' : error.message;
const demoCategories = ['Ropa', 'Accesorios'].map(name => ({ id: name, name }));
const titles = { caja: 'Caja', inventario: 'Inventario', rapido: 'Cobro rápido', venta: 'Cobro', recibo: 'Comprobante', ventas: 'Ventas', pendientes: 'Cobros pendientes', perfil: 'Mi cuenta' };

function Confirm({ children, cancel, busy }) {
  const ref = useRef(null);
  useEffect(() => { const node = ref.current; node.showModal(); return () => node.close(); }, []);
  return <dialog ref={ref} className="sheet" aria-labelledby="sheet-heading" onCancel={e => { e.preventDefault(); if (!busy) cancel(); }}>
    <div className="sheet-handle"/>{children}
    <button className="secondary" onClick={cancel} disabled={busy}>Volver</button>
  </dialog>;
}
function Workspace({ space, page, id }) {
  const local = space === 'demo';
  const [model, setModel] = useState(null);
  const [catalogError, setCatalogError] = useState('');
  const [reload, setReload] = useState(0);
  const [cart, setCart] = useState({});
  const [sheet, setSheet] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const [online, setOnline] = useState(navigator.onLine);
  const [sale, setSale] = useState(null);
  const [period, setPeriod] = useState('day');
  const [report, setReport] = useState(null);
  const [waiting, setWaiting] = useState([]);
  const [paymentTick, setPaymentTick] = useState(0);
  const [now, setNow] = useState(Date.now);
  const [pending, setPending] = useState(null);
  const main = useRef(null);
  const open = path => go(space + '/' + path);
  const mode = local ? 'local' : 'production';
  const business = local ? demoMerchant.merchant.businessName : businessName;
  const firstName = local ? demoMerchant.merchant.fullName : 'Erick';
  const receiptPage = page === 'recibo';
  const readingSale = receiptPage || page === 'venta';
  const canCharge = Boolean(model) && (local || online);

  useEffect(() => {
    const network = () => setOnline(navigator.onLine);
    const storage = e => {
      if (local && e.key === demoKey) { setReload(n => n + 1); setPaymentTick(n => n + 1); }
    };
    window.addEventListener('online', network); window.addEventListener('offline', network);
    window.addEventListener('storage', storage);
    return () => { window.removeEventListener('online', network); window.removeEventListener('offline', network); window.removeEventListener('storage', storage); };
  }, [local]);
  useEffect(() => {
    let current = true;
    setCatalogError('');
    (async () => {
      if (local) return { me: demoMerchant, products: demoProducts(demoSales()), categories: demoCategories };
      setPending(pendingFor());
      return loadCatalog();
    })().then(next => { if (current && next) setModel(next); })
      .catch(e => { if (current) { setModel(null); setCatalogError(message(e)); } });
    return () => { current = false; };
  }, [local, reload]);
  useEffect(() => {
    if (!model?.refreshing || local || !online || !['caja', 'inventario'].includes(page)) return;
    const timer = setTimeout(() => { if (!document.hidden) setReload(n => n + 1); }, 4500);
    return () => clearTimeout(timer);
  }, [model, local, online, page]);
  useEffect(() => {
    if (local) return;
    const refresh = () => { if (!document.hidden && !lock.current && ['caja', 'inventario'].includes(page)) setReload(n => n + 1); };
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('online', refresh);
    return () => { document.removeEventListener('visibilitychange', refresh); window.removeEventListener('online', refresh); };
  }, [local, page]);
  useEffect(() => {
    setError(''); setSheet(null);
    if (main.current) { main.current.scrollTop = 0; main.current.focus({ preventScroll: true }); }
    document.title = (titles[page] || 'Caja') + ' · CoBo';
  }, [page, id]);

  useEffect(() => {
    if (!['ventas', 'pendientes', 'caja'].includes(page) || !model) return;
    let current = true;
    setReport(null);
    const scope = page === 'ventas' ? period : 'recent';
    const promise = local ? Promise.resolve().then(() => demoReport(scope)) : liveReport(scope);
    promise.then(result => {
      if (!current) return;
      const active = result.sales.filter(s => s.status === 'awaiting_payment' && Date.parse(s.charge?.expiresAt) > Date.now());
      setWaiting(active); setReport(result);
    }).catch(e => { if (current && page !== 'caja') setError(message(e)); });
    return () => { current = false; };
  }, [page, model, local, period]);

  useEffect(() => {
    if (!readingSale || !id || !model) return;
    let current = true;
    let inFlight = false;
    let finished = false;
    const tick = async () => {
      if (!current || inFlight || document.hidden || finished) return;
      inFlight = true;
      try {
        const next = local ? demoSales().find(s => s.id === id) : await getSale(id);
        if (!next || next.id !== id || next.demo !== local) throw Error('No pudimos verificar esta venta.');
        if (current) {
          setSale(next); setError(''); setNow(Date.now());
          finished = ['paid', 'cancelled', 'creation_failed'].includes(next.status) || next.status === 'expired';
        }
      } catch (e) { if (current) setError(message(e)); }
      finally { inFlight = false; }
    };
    tick();
    const clock = setInterval(() => { if (!document.hidden && !finished) setNow(Date.now()); }, 1000);
    const timer = setInterval(tick, 4000);
    document.addEventListener('visibilitychange', tick);
    window.addEventListener('online', tick);
    return () => { current = false; clearInterval(clock); clearInterval(timer); document.removeEventListener('visibilitychange', tick); window.removeEventListener('online', tick); };
  }, [readingSale, id, model, local, mode, paymentTick]);

  const items = (model?.products || []).filter(p => cart[p.id] > 0);
  const count = items.reduce((n, p) => n + cart[p.id], 0);
  const total = items.reduce((n, p) => n + cart[p.id] * p.priceCents, 0);
  const tooMuch = !local && total > MAX_CENTS;
  const changed = Object.keys(cart).some(key => cart[key] > 0 && !items.some(p => p.id === key && p.stockQuantity >= cart[key]));
  function adjust(productId, change, max) {
    setCart(previous => ({ ...previous, [productId]: Math.max(0, Math.min(max, (previous[productId] || 0) + change)) }));
  }
  function review(request, amount) {
    setError('');
    if (!canCharge) { setError('Los cobros de esta cuenta requieren conexión y activación.'); return; }
    if (pending) { open('caja'); return; }
    if (!local && (amount < 1 || amount > MAX_CENTS)) { setError('Máximo $30 MXN por cobro.'); return; }
    const lines = request.items?.map(({ productId, quantity }) => {
      const product = items.find(p => p.id === productId);
      return { name: product.name, productId, quantity, cents: quantity * product.priceCents };
    });
    setSheet({ request, amount, lines });
  }
  async function task(work) {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError('');
    try { await work(); } catch (e) { setError(message(e)); }
    finally { lock.current = false; setBusy(false); }
  }
  function submit(retry) {
    task(async () => {
      try {
        const request = retry ? null : { ...sheet.request, expectedTotalCents: sheet.amount, idempotencyKey: crypto.randomUUID() };
        const next = local ? createDemo(request) : await createConnected(request, retry);
        setCart({}); setSale(next); setNow(Date.now()); open('venta/' + next.id);
      } catch (e) {
        if (['PRICE_CHANGED', 'PRODUCT_UNAVAILABLE', 'SYNC_PENDING'].includes(e.code)) setReload(n => n + 1);
        throw e;
      } finally {
        setSheet(null);
        if (!local) setPending(pendingFor());
      }
    });
  }
  function leaveCharge() {
    setReload(n => n + 1);
    open('caja');
  }
  function navigate(path) {
    if (path === 'rapido' && pending) { open('caja'); return; }
    open(path);
  }
  const current = sale?.id === id ? sale : null;
  const catalogPage = page === 'caja' || page === 'inventario';
  const rootPage = page === 'caja' || page === 'ventas';
  const merchantHeader = <Header title={titles[page]} mode={mode} initial={firstName?.slice(0, 1)}
    profile={() => open('perfil')} back={rootPage ? null : page === 'venta' ? leaveCharge : () => open(receiptPage ? 'ventas' : 'caja')}
    right={page === 'caja' && <>
      {waiting.length > 0 && <button className="round pending-clock" aria-label="Cobros pendientes" onClick={() => open('pendientes')}><Glyph name="clock" size={22}/></button>}
      <button className="round" aria-label="Inventario" onClick={() => open('inventario')}><Glyph name="box" size={22}/></button>
    </>}/>;

  return <>{merchantHeader}<main className="app-main" ref={main} tabIndex={-1}>
    {!online && <p className="notice" role="status">{local ? 'Sin conexión · demo en este dispositivo' : 'Sin conexión. Vuelve a conectarte para consultar tus cobros.'}</p>}
    {error && <div className="error" role="alert">{error}{(readingSale || page === 'ventas' || page === 'pendientes') && <button className="text-button" onClick={() => readingSale ? setPaymentTick(n => n + 1) : setReload(n => n + 1)}>Reintentar</button>}</div>}
    {catalogError ? <div className="content"><p role="alert">{catalogError}</p><button className="secondary" onClick={() => setReload(n => n + 1)}>Reintentar</button><button className="text-button" onClick={() => go('')}>Volver al inicio</button></div>
    : !model ? <p className="empty" role="status">Abriendo tu caja…</p>
    : catalogPage ? <>
      {pending && <div className="notice"><strong>Cobro pendiente de revisión</strong><p>Retoma la solicitud original para consultar su resultado.</p><button className="secondary" disabled={busy || !online} onClick={() => submit(true)}>Retomar cobro original</button></div>}
      {model.refreshing && <p className="notice" role="status">Actualizando Shopify… Puedes usar Cobro rápido mientras tanto.</p>}
      {changed && <div className="notice" role="alert">Cambió la disponibilidad del carrito.<button className="text-button" onClick={() => setCart({})}>Vaciar carrito</button></div>}
      <Catalog key={page} manage={() => open('inventario')} products={model.products} categories={model.categories} cart={cart} adjust={adjust} firstName={firstName} local={local} business={business} inventory={page === 'inventario'}/>
    </> : page === 'rapido' ? <Keypad local={local} submit={review} disabled={busy || !canCharge || Boolean(pending)}/>
    : page === 'pendientes' ? <div className="content sales" aria-label="Cobros pendientes">
      {!report ? <p className="empty">Consultando cobros…</p> : waiting.length === 0 ? <p className="empty">No tienes cobros pendientes.</p>
      : <ul className="sale-list">{waiting.map(s => <li key={s.id}><button onClick={() => { setSale(null); open('venta/' + s.id); }}>
        <span>{s.items.length ? s.items.map(line => line.name).join(', ') : 'Cobro rápido'}<small>{new Date(s.createdAt).toLocaleTimeString('es-MX', {hour:'2-digit',minute:'2-digit'})}</small></span>
        <strong>{money(s.totalCents)} →</strong></button></li>)}</ul>}</div>
    : page === 'ventas' ? <Sales local={local} report={report} period={period} setPeriod={setPeriod} open={s => { setSale(s.status === 'paid' ? s : null); open((s.status === 'paid' ? 'recibo/' : 'venta/') + s.id); }}/>
    : readingSale ? (!current ? <p className="empty" role="status">Consultando el cobro…</p>
      : receiptPage ? <Receipt sale={current} business={business} mode={mode}/>
      : <Charge sale={current} mode={mode} business={business} now={now} local={local} busy={busy}
        canSimulate={local}
        receipt={() => open('recibo/' + id)} finish={leaveCharge} refresh={() => setPaymentTick(n => n + 1)}
        simulate={() => task(async () => {
          if (local) { setSale(simulateDemo(id)); setReload(n => n + 1); }
        })}/>)
    : <div className="content account"><div className="avatar">{firstName?.slice(0, 1) || 'C'}</div><h1>{business}</h1><p>{local ? 'Cuenta de demostración en este dispositivo.' : 'Shopify · Pagos reales con Pey y CoDi. Máximo $30 MXN por cobro.'}</p>
      <h2>Usar como app</h2><p>En Safari, abre Compartir y elige “Agregar a inicio”. En Android, busca “Instalar aplicación” en el menú del navegador.</p>
      <a className="text-button" href="https://www.cobo.run/privacy">Aviso de privacidad</a>
      <button className="secondary" disabled={busy} onClick={() => go('')}>{local ? 'Salir de la demo' : 'Salir de la caja'}</button></div>}
  </main>
  {model && page === 'caja' && count > 0 ? <div className="cart-footer">
    {tooMuch && <p className="limit" role="alert">Máximo $30 MXN por cobro. Quita algún producto.</p>}
    <button className="primary cart-button" disabled={!canCharge || busy || Boolean(pending) || tooMuch || changed || model.refreshing} onClick={() => review({ kind: 'itemized', items: items.map(p => ({ productId: p.id, quantity: cart[p.id] })) }, total)}>
      <span>Cobrar · {count} {count === 1 ? 'producto' : 'productos'}</span><span>{money(total)} →</span></button>
    <button className="secondary" onClick={() => setCart({})}>Cancelar compra</button></div> : model && rootPage ? <Nav page={page} open={navigate}/> : null}
  {sheet && <Confirm cancel={() => setSheet(null)} busy={busy}>
    <h2 id="sheet-heading">Revisar cobro</h2><span className="review-total">{money(sheet.amount)} <small>MXN</small></span>
      {sheet.lines && <ul className="review-lines">{sheet.lines.map(line => <li key={line.productId}><span>{line.quantity} × {line.name}</span><span>{money(line.cents)}</span></li>)}</ul>}
      <p>{mode === 'production' ? 'Pago real por CoDi a ' + business + '. Confirma el destinatario en tu banco antes de pagar.' : 'Este cobro es de prueba. No mueve dinero.'}</p>
      <button className="primary" disabled={busy || !canCharge} onClick={() => submit(false)}>{busy ? 'Creando código…' : 'Generar QR'}</button>
  </Confirm>}</>;
}
function App() {
  const [route, setRoute] = useState(location.hash.slice(1));
  useEffect(() => {
    const update = () => setRoute(location.hash.slice(1));
    window.addEventListener('hashchange', update);
    return () => window.removeEventListener('hashchange', update);
  }, []);
  const [space, screen, id] = route.split('/');
  const page = Object.hasOwn(titles, screen) ? screen : 'caja';
  return <div className="device">{space === 'demo' || space === 'tienda'
    ? <Workspace key={space} space={space} page={page} id={id}/>
    : <MerchantEntry screen={space === 'merchant' ? screen : undefined} id={space === 'merchant' ? id : undefined}/>}</div>;
}
createRoot(document.getElementById('root')).render(<App/>);
if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('./sw.js').catch(() => {});
