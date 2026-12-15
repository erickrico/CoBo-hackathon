import { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import glyphs from './glyphs.svg';
import { createShaderRenderer } from '../assets/website-motion.js';
import { amountCents, amountKey, dateLabel, folio, fullMoney, MAX_CENTS, money, saleStates, timeLabel } from './checkout.mjs';

const aliases = { tshirt48: 'shirt', tote48: 'bag', hat48: 'hat', jacket48: 'jacket', cap: 'hat' };
const art = new Set(['shirt', 'bag', 'hat', 'jacket', 'sock', 'mug', 'key', 'pants', 'taco', 'drink', 'bread', 'cutlery', 'box']);
const modeLabels = { local: 'Demo', demo: 'Demo', sandbox: 'Sandbox', production: 'En vivo', unconfigured: 'Sin activar' };
export function Glyph({ name, size = 24 }) {
  return <svg aria-hidden="true" width={size} height={size} className="glyph"><use href={glyphs + '#' + name} /></svg>;
}
export function Header({ title, back, profile, initial, right, mode }) {
  return <header className="app-header">
    {back ? <button className="round" aria-label="Volver" onClick={back}><Glyph name="back" /></button>
      : <button className="round initial" aria-label="Mi cuenta" onClick={profile}>{initial || 'C'}</button>}
    <div className="header-title">{back ? <strong>{title}</strong> : <span role="heading" aria-level="1" aria-label={'CoBo · ' + title} className="wordmark">CoBo</span>}</div>
    <div className="head-end">{right}{mode === 'local' && !right && <small className="mode local">Demo</small>}</div>
  </header>;
}
export function Nav({ page, open }) {
  return <nav className="tabs" aria-label="Navegación principal">
    <button aria-current={page === 'caja' ? 'page' : undefined} onClick={() => open('caja')}><Glyph name="caja" />Caja</button>
    <button className="fast-tab" onClick={() => open('rapido')}><span><Glyph name="bolt" size={28}/></span>Cobro rápido</button>
    <button aria-current={page === 'ventas' ? 'page' : undefined} onClick={() => open('ventas')}><Glyph name="ventas"/>Ventas</button>
  </nav>;
}
/**
 * Native CoBoDitheringBackdrop parity: the shared Paper simplex/4x4 shader at <=30 fps while visible.
 * Accumulated time (no phase jump after backgrounding); a still frame with Reduce Motion, a hidden tab
 * or an off-screen canvas. `edgeFade` 1 is the welcome fade; 0 leaves fading to CSS.
 */
function useDithering(canvas, edgeFade = 1) {
  useEffect(() => {
    const node = canvas.current;
    const renderer = node && createShaderRenderer(node, window);
    if (!renderer) return;
    const scheme = matchMedia('(prefers-color-scheme: dark)');
    const reduced = matchMedia('(prefers-reduced-motion: reduce)');
    let seconds = 0, previous = null, lastDraw = 0, frame = 0, visible = true;
    const draw = () => renderer.draw({ seconds, edgeFade, dark: scheme.matches });
    const running = () => visible && !document.hidden && !reduced.matches;
    function tick(now) {
      frame = 0;
      if (!running()) return;
      if (previous !== null) seconds += Math.min((now - previous) / 1000, .1);
      previous = now;
      if (now - lastDraw >= 1000 / 30) { draw(); lastDraw = now; }
      frame = requestAnimationFrame(tick);
    }
    function sync() {
      cancelAnimationFrame(frame); frame = 0; previous = null;
      draw();
      if (running()) frame = requestAnimationFrame(tick);
    }
    const resize = new ResizeObserver(draw);
    resize.observe(node);
    const seen = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; sync(); });
    seen.observe(node);
    scheme.addEventListener('change', draw); reduced.addEventListener('change', sync);
    document.addEventListener('visibilitychange', sync);
    sync();
    return () => {
      cancelAnimationFrame(frame); resize.disconnect(); seen.disconnect();
      scheme.removeEventListener('change', draw); reduced.removeEventListener('change', sync);
      document.removeEventListener('visibilitychange', sync); renderer.destroy();
    };
  }, [canvas, edgeFade]);
}
function Dithering({ className, edgeFade }) {
  const canvas = useRef(null);
  useDithering(canvas, edgeFade);
  return <div className={className} aria-hidden="true"><canvas ref={canvas}/></div>;
}
/** Native PaidCheck: the stroke draws in once (0.12 s, 0.7 s), then the seal settles. */
function PaidSeal() {
  return <span className="paid-seal"><svg viewBox="-10 -10 157 126" aria-hidden="true">
    <path d="M0 53 L48 106 L137 0" pathLength="1"/></svg></span>;
}
export function Welcome({ demo, account }) {
  return <main className="welcome">
    <Dithering className="welcome-art" edgeFade={1}/>
    <div className="intro"><span className="wordmark">CoBo</span><h1>Tu negocio,<br/>listo para cobrar.</h1><p>Tus productos y cobros, en un solo lugar.</p></div>
    <div className="welcome-actions"><button className="primary" onClick={account}><Glyph name="caja" size={21}/>Abrir Tienda de Erick</button>
      <small>Shopify · Cobros reales con Pey de hasta $30 MXN.</small>
      <button className="secondary" onClick={demo}>Probar sin dinero real</button></div>
  </main>;
}
function ProductArt({ product, local }) {
  const [failed, setFailed] = useState(false);
  const name = aliases[product.icon] || product.icon;
  if (!local && !failed && product.photoUrl?.startsWith('https://cdn.shopify.com/')) {
    const photo = new URL(product.photoUrl);
    photo.searchParams.set('width', '420');
    return <img alt="" src={photo.href} loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailed(true)}/>;
  }
  return <Glyph name={art.has(name) ? name : 'box'} size={48}/>;
}
function Stepper({ name, qty, max, change, min = 0 }) {
  return <div className="stepper">
    {qty > 0 && <><button aria-label={'Quitar ' + name} disabled={qty <= min} onClick={() => change(-1)}>−</button>
      <span aria-label={qty + ' en el cobro'}>{qty}</span></>}
    <button className="plus" aria-label={'Sumar ' + name} disabled={qty >= max} onClick={() => change(1)}>+</button>
  </div>;
}

function Variants({ variants, cart, adjust, close }) {
  const ref = useRef(null);
  const [picked, pick] = useState(null);
  const [qty, setQty] = useState(1);
  const selected = variants.find(v => v.id === picked);
  const first = selected || variants[0];
  const available = p => p.stockQuantity - (cart[p.id] || 0);
  useEffect(() => { const node = ref.current; node.showModal(); return () => node.close(); }, []);
  return <dialog ref={ref} className="sheet variants" aria-labelledby="variant-title" onCancel={close}>
    <div className="sheet-handle"/>
    <div className="variant-head"><ProductArt product={first} key={first.id}/>
      <div><h2 id="variant-title">{first.title}</h2><p>{money(first.priceCents)}</p></div></div>
    <p>Elige una variante</p>
    <div className="variant-options">{variants.map(p => <button key={p.id} disabled={available(p) <= 0}
      aria-pressed={p.id === picked} onClick={() => { pick(p.id); setQty(1); }}>{p.variant || p.name}</button>)}</div>
    {variants.filter(p => cart[p.id]).map(p => <div className="variant-line" key={p.id}>
      <span>{p.variant} · {cart[p.id]} en el carrito</span><button onClick={() => adjust(p.id, -1, p.stockQuantity)}>Quitar uno</button></div>)}
    {selected && <><Stepper name={selected.name} qty={qty} min={1} max={available(selected)} change={delta => setQty(n => n + delta)}/>
      <button className="primary" disabled={qty > available(selected)} onClick={() => { adjust(selected.id, qty, selected.stockQuantity); close(); }}>Agregar · {money(selected.priceCents * qty)}</button></>}
    <button className="secondary" onClick={close}>Listo</button>
  </dialog>;
}
export function Catalog({ products, categories, firstName, local, cart, adjust, inventory, business, manage }) {
  const [query, setQuery] = useState('');
  const favoriteKey = 'cobo.pwa.quick.' + (local ? 'demo' : 'shopify');
  const [favorites, setFavorites] = useState(() => {
    try { return JSON.parse(localStorage.getItem(favoriteKey)) || products.filter(p => p.quickAccess).map(p => p.group || p.id); }
    catch { return []; }
  });
  function toggle(group) {
    const list = favorites.includes(group) ? favorites.filter(id => id !== group) : [...favorites, group];
    localStorage.setItem(favoriteKey, JSON.stringify(list));
    setFavorites(list);
  }
  const [filter, setFilter] = useState(inventory || !favorites.length ? 'all' : 'quick');
  const [picking, setPicking] = useState(null);
  const options = [['quick', 'Acceso rápido'], ['all', 'Todas'], ...categories.map(c => [c.id, c.name])];
  const norm = text => text.normalize('NFD').replace(/\p{M}/gu, '').toLocaleLowerCase('es-MX');
  const groups = new Map();
  for (const product of products) {
    const key = product.group || product.id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(product);
  }
  const search = norm(query.trim());
  const visible = [...groups].filter(([group, variants]) => search
    ? variants.some(p => norm([p.name, p.size, p.color].filter(Boolean).join(' ')).includes(search))
    : filter === 'all' || (filter === 'quick' ? favorites.includes(group) : variants[0].categoryId === filter));
  return <div className="content catalog">
    <h1>{inventory ? 'Productos' : 'Hola, ' + firstName}</h1>
    {inventory ? <p className="store-note">Elige los productos de acceso rápido para este dispositivo.</p>
      : local ? <p className="store-note">Demo · Pagos simulados</p>
      : <p className="store-note">{business} · Shopify · Máximo $30 MXN</p>}
    <div className="filters"><label className="search"><Glyph name="search" size={19}/><input aria-label="Buscar productos" type="search" placeholder="Buscar productos" value={query} onChange={e => setQuery(e.target.value)}/></label>
      {search ? <small className="search-note">Resultados en todas las categorías</small> : !inventory && <div className="chips" aria-label="Categorías">{options.map(([id, label]) => <button key={id} aria-pressed={filter === id} onClick={() => setFilter(id)}><Glyph name={id === 'quick' ? 'bolt' : 'box'} size={18}/>{label}</button>)}</div>}
    </div>
    <div className={inventory ? 'inventory-list' : 'product-grid'}>{visible.map(([group, variants]) => {
      const p = variants[0];
      const multiple = variants.length > 1;
      const qty = variants.reduce((sum, v) => sum + (cart[v.id] || 0), 0);
      const max = p.trackStock ? Math.min(p.stockQuantity ?? 0, 999) : 999;
      const name = multiple ? p.title : p.name;
      if (inventory) return <button key={group} className="inventory-row" aria-pressed={favorites.includes(group)} onClick={() => toggle(group)}>
        <span><ProductArt product={p} local={local}/></span><strong>{name}</strong><span>{money(p.priceCents)}</span><Glyph name={favorites.includes(group) ? 'check' : 'bolt'} size={22}/></button>;
      const add = () => multiple ? setPicking(group) : adjust(p.id, 1, max);
      return <article className="product" key={group}>
        <div className={'tile' + (qty ? ' selected' : '')}>
          <button className="art" aria-label={(multiple ? 'Elegir variante de ' : 'Agregar ') + name} disabled={!multiple && qty >= max} onClick={add}>
            <ProductArt product={p} local={local}/></button>
          {multiple ? <button className="variant-count" aria-label={'Revisar variantes de ' + name} onClick={add}>{qty || '+'}</button>
            : <Stepper name={name} qty={qty} max={max} change={changes => adjust(p.id, changes, max)}/>}
        </div>
        <div className="product-meta"><span>{name}</span><span>{money(p.priceCents)}</span></div>
        {multiple && <small>{variants.length} variantes</small>}
      </article>;
    })}</div>
    {!visible.length && (search ? <p className="empty">Sin resultados para esta búsqueda.</p>
      : filter === 'quick' ? <button className="text-button" onClick={manage}>Elegir productos de acceso rápido</button>
      : <p className="empty">Aún no hay productos en esta vista.</p>)}
    {picking && groups.has(picking) && <Variants variants={groups.get(picking)} cart={cart} adjust={adjust} close={() => setPicking(null)}/>}
  </div>;
}
export function Keypad({ submit, disabled, local }) {
  const [entry, setEntry] = useState('');
  const [concept, setConcept] = useState('');
  const press = key => setEntry(previous => amountKey(previous, key));
  useEffect(() => {
    function keydown(e) {
      if (e.target instanceof HTMLInputElement || e.metaKey || e.ctrlKey || e.altKey) return;
      const key = e.key === 'Backspace' ? '⌫' : e.key === ',' ? '.' : e.key;
      if (/^[0-9.⌫]$/.test(key)) { e.preventDefault(); press(key); }
    }
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  }, []);
  const cents = amountCents(entry);
  const [whole, fraction] = entry.split('.');
  return <div className="content quick">
    {local ? <input aria-label="Concepto (opcional)" className="concept" placeholder="Concepto (opcional)" maxLength={40} value={concept} onChange={e => setConcept(e.target.value)}/> : <div className="quick-destination"><span>Tienda de Erick</span><span className={cents > MAX_CENTS ? "limit" : ""}>Máximo $30 MXN</span></div>}
    <div className="keypad-group"><div className="entered"><output aria-label="Monto">{money(Number(whole || 0) * 100)}{fraction !== undefined ? '.' + fraction : ''}</output><small>MXN</small></div>
      <div className="keys">{['1','2','3','4','5','6','7','8','9','.','0','⌫'].map(key => <button key={key} aria-label={key === '⌫' ? 'Borrar dígito' : key} onClick={() => press(key)}>{key}</button>)}</div>
      <button className="primary" disabled={disabled || !cents || (!local && cents > MAX_CENTS)} onClick={() => submit({ kind: 'quick', amountCents: cents, ...(concept.trim() ? { concept: concept.trim() } : {}) }, cents)}>Crear código <Glyph name="qr" size={20}/></button>
    </div></div>;
}
function QR({ value }) {
  const canvas = useRef(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    QRCode.toCanvas(canvas.current, value, { scale: 8, margin: 4, errorCorrectionLevel: 'M' }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [value]);
  return <><div className="qr-panel" hidden={failed}><canvas ref={canvas} className="qr" role="img" aria-label="Código QR del cobro"/></div>{failed && <p role="alert">No se pudo dibujar el código QR.</p>}</>;
}
export function Charge({ sale, business, mode, local, canSimulate, now, simulate, receipt, finish, refresh, busy }) {
  const paid = sale.status === 'paid';
  const expiry = Date.parse(sale.charge?.expiresAt);
  const remaining = Math.max(0, Math.ceil((expiry - now) / 1000));
  const payable = sale.status === 'awaiting_payment' && remaining > 0 && Boolean(sale.charge?.qrString);
  const demo = mode === 'local' || mode === 'demo';
  return <div className={paid ? "content charge settled" : "content charge"}>
    {payable && <Dithering className="charge-art" edgeFade={0}/>}
    <strong className="merchant-name">{business}</strong><h1 className="charge-total">{fullMoney(sale.totalCents)}</h1>{paid && <small>MXN</small>}
    {paid ? <div className="paid"><PaidSeal/><h2>Pago recibido</h2><p>{demo ? 'Pago simulado (demo)' : mode === 'sandbox' ? 'Pago de prueba (sandbox)' : 'Pago confirmado'}</p></div>
      : payable ? <>
        <QR key={sale.id} value={sale.charge.qrString}/>
        <p className="qr-note">{demo ? 'QR de muestra · sin dinero real' : mode === 'sandbox' ? 'Sandbox · sin dinero real' : 'Escanea con CoDi en tu app bancaria · Pey'}</p>

        {canSimulate && <button className="text-button demo-action" disabled={busy} onClick={simulate}>Simular pago (demo)</button>}
      </> : <div className="unavailable"><Glyph name="clock" size={44}/><h2>{sale.status === 'awaiting_payment' ? (remaining === 0 ? 'Código vencido' : 'Código no disponible') : saleStates[sale.status] || 'En revisión'}</h2>
        <p>Consulta el estado de esta venta antes de volver a cobrar.</p>{!local && <button className="secondary" onClick={refresh} disabled={busy}>Consultar estado</button>}</div>}
    <div className="charge-actions">{paid && <button className="text-button" onClick={receipt}>Ver comprobante</button>}
      <button className="primary" onClick={finish}>{paid ? 'Nuevo cobro' : payable ? 'Seguir cobrando' : 'Volver a Caja'}</button>
      {payable && <small>Queda guardado en Cobros pendientes.</small>}</div>
  </div>;
}
export function Receipt({ sale, business, mode }) {
  return <div className="content receipt"><div className="receipt-head"><Glyph name="ventas" size={35}/><h1>{folio(sale)}</h1><p>{business} · {dateLabel(sale.createdAt)}</p><small>{timeLabel(sale.createdAt)} · {modeLabels[mode]}</small></div>
    <dl>{sale.items?.length ? sale.items.map(item => <div key={item.productId}><dt>{item.quantity} × {item.name}</dt><dd>{money(item.lineTotalCents ?? item.quantity * item.unitPriceCents)}</dd></div>)
      : <div><dt>{sale.concept || 'Cobro rápido'}</dt><dd>{money(sale.subtotalCents ?? sale.totalCents)}</dd></div>}
      {sale.tipCents > 0 && <div><dt>Propina</dt><dd>{money(sale.tipCents)}</dd></div>}
      <div><dt>Total MXN</dt><dd><strong>{money(sale.totalCents)}</strong></dd></div><div><dt>Estado</dt><dd>{saleStates[sale.status] || 'En revisión'}</dd></div></dl></div>;
}
export function Sales({ report, period, setPeriod, open, local }) {
  return <div className="content sales"><div className="segments">{[['day','Día'],['week','Semana']].map(([id, label]) => <button key={id} aria-pressed={period === id} onClick={() => setPeriod(id)}>{label}</button>)}</div>
    <p className="muted">{period === 'day' ? 'Hoy' : 'Esta semana'} · {dateLabel(Date.now())}</p>
    {!report ? <p role="status">Consultando ventas…</p> : <><span className="muted">Total cobrado</span><h1>{fullMoney(report.summary.paid.totalCents)}</h1>
      <p className="pending-total">Pendiente {fullMoney(report.summary.pending.totalCents)}</p><h2>{local ? 'Historial de ventas' : 'Ventas de este navegador'}</h2>
      {!local && <small>Hasta 50 cobros recientes de este dispositivo.</small>}
      {report.sales.length ? <ul className="sale-list">{report.sales.map(s => <li key={s.id}><button onClick={() => open(s)}><span><strong>{folio(s)}</strong><small>{timeLabel(s.createdAt)} · {s.concept || (s.kind === 'quick' ? 'Cobro rápido' : 'Venta con productos')}</small></span><span><strong>{money(s.totalCents)}</strong><small className={'status ' + s.status}>{saleStates[s.status] || 'En revisión'}</small></span></button></li>)}</ul>
        : <p className="empty">Las ventas de este periodo aparecerán aquí.</p>}
</>}
  </div>;
}
