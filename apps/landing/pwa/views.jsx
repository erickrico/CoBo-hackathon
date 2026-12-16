import { useEffect, useId, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import QRCode from 'qrcode';
import { observeNavigationScroll } from './navigation-scroll.mjs';
import glyphs from './glyphs.svg';
import shopifyWordmark from '../assets/website/shopify.svg';
import wooWordmark from '../assets/website/woo.svg';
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
  const [compact, setCompact] = useState(false);
  const nav = useRef(null);
  useEffect(() => {
    setCompact(false);
    if (!['caja', 'ventas'].includes(page)) return;
    const root = nav.current?.parentElement.querySelector('.app-main');
    if (root) return observeNavigationScroll(root, setCompact);
  }, [page]);
  return <nav ref={nav} className={'tabs' + (compact ? ' compact' : '')} aria-label="Navegación principal">
    <button aria-label="Caja" aria-current={page === 'caja' ? 'page' : undefined} onClick={() => open('caja')}><Glyph name="caja"/><span className="tab-label">Caja</span></button>
    <button aria-label="Cobro rápido" className="fast-tab" onClick={() => open('rapido')}><span className="quick-circle"><Glyph name="bolt" size={26}/></span><span className="tab-label">Cobro rápido</span></button>
    <button aria-label="Ventas" aria-current={page === 'ventas' ? 'page' : undefined} onClick={() => open('ventas')}><Glyph name="ventas"/><span className="tab-label">Ventas</span></button>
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
/**
 * The shared shader band. `intensity` mirrors CoBoDitheringBackdrop(intensity:) and is applied once, as opacity
 * over the page colour (the shader's backfill is the page colour, so this equals native's single multiply).
 */
export function Dithering({ className, edgeFade = 0, intensity = 1 }) {
  const canvas = useRef(null);
  useDithering(canvas, edgeFade);
  return <div className={className} aria-hidden="true" style={intensity < 1 ? { opacity: intensity } : undefined}><canvas ref={canvas}/></div>;
}
/** Native PaidCheck: the stroke draws in once (0.12 s, 0.7 s), then the seal settles. */
function PaidSeal() {
  return <span className="paid-seal"><svg viewBox="-10 -10 157 126" aria-hidden="true">
    <path d="M0 53 L48 106 L137 0" pathLength="1"/></svg></span>;
}
/* Brand marks, inlined from apps/ios Assets.xcassets (brand-google-g, brand-pey-logo) so the PWA ships no new files. */
const peyPaths = ["M365.504 599.659C365.498 600.22 366.23 600.441 366.534 599.97C374.958 586.913 386.777 570.054 401.095 562.231C416.017 554.077 433.484 550 453.493 550C476.895 550 498.092 555.946 517.084 567.837C536.077 579.728 551 596.715 561.852 618.798C573.044 640.881 578.64 666.532 578.64 695.75C578.64 724.968 573.044 750.788 561.852 773.212C551 795.295 536.077 812.452 517.084 824.683C498.092 836.574 476.895 842.519 453.493 842.519C433.823 842.519 416.356 838.442 401.095 830.288C386.773 822.463 375.42 812.448 367.033 800.242C366.72 799.785 365.992 800.005 365.992 800.559V971.211C365.992 972.751 364.728 974 363.186 974C316.945 974 279 936.533 279 890.316V556.866C279 555.326 280.25 554.077 281.791 554.077H301.327C323.826 554.077 354.931 571.089 364.595 593.919C365.272 595.518 365.53 597.255 365.512 598.992L365.504 599.659ZM490.122 695.75C490.122 674.006 484.017 657.019 471.808 644.788C459.937 632.218 445.184 625.933 427.548 625.933C410.252 625.933 395.499 632.218 383.289 644.788C371.419 657.359 365.484 674.516 365.484 696.26C365.484 718.003 371.419 735.16 383.289 747.731C395.499 760.301 410.252 766.587 427.548 766.587C444.845 766.587 459.598 760.301 471.808 747.731C484.017 734.821 490.122 717.494 490.122 695.75Z","M889.398 691.673C889.398 706.228 876.881 717.154 862.319 717.154H691.597C691.272 717.154 691.016 717.433 691.043 717.757C692.48 735.13 698.06 748.519 707.783 757.923C717.957 767.096 730.336 771.683 744.92 771.683C765.981 771.683 780.816 763.046 789.424 745.773C789.909 744.799 790.893 744.163 791.982 744.163H879.197C881.017 744.163 882.35 745.877 881.854 747.627C876.946 764.933 868.608 780.596 856.84 794.615C844.63 809.564 829.199 821.285 810.546 829.779C791.892 838.272 771.035 842.519 747.972 842.519C720.162 842.519 695.404 836.574 673.698 824.683C651.992 812.792 635.035 795.805 622.825 773.721C610.616 751.638 604.511 725.817 604.511 696.26C604.511 666.702 610.446 640.881 622.317 618.798C634.526 596.715 651.484 579.728 673.189 567.837C694.895 555.946 719.823 550 747.972 550C775.444 550 799.862 555.776 821.229 567.327C842.595 578.878 859.214 595.356 871.084 616.76C883.294 638.163 889.398 663.135 889.398 691.673ZM797.58 668.74C799.122 668.74 800.378 667.491 800.311 665.952C799.71 652.306 794.643 641.344 785.109 633.067C774.935 624.234 762.217 619.817 746.955 619.817C732.371 619.817 719.992 624.064 709.818 632.558C700.664 640.462 694.742 651.457 692.051 665.541C691.731 667.218 693.042 668.74 694.75 668.74H797.58Z","M1217.21 554.077C1219.21 554.077 1220.56 556.116 1219.78 557.956L1065.02 922.494C1051.89 953.411 1021.54 973.49 987.941 973.49H954.077C952.052 973.49 950.701 971.403 951.531 969.557L1014.78 828.981C1014.84 828.84 1014.84 828.679 1014.78 828.536L901.025 557.947C900.252 556.109 901.603 554.077 903.598 554.077H938.203C973.271 554.077 1004.62 575.92 1016.76 608.805L1061.66 730.508C1061.84 730.995 1062.53 730.994 1062.71 730.507L1107.2 609.003C1119.28 576.015 1150.68 554.077 1185.83 554.077H1217.21Z"];
export function PeyMark({ width = 44 }) {
  return <svg className="pey-mark" viewBox="279 550 941 424" width={width} height={width * 424 / 941} role="img" aria-label="Pey">
    {peyPaths.map(d => <path key={d.slice(0, 12)} d={d} fill="#0067F1"/>)}</svg>;
}
export function GoogleMark({ size = 20 }) {
  return <svg aria-hidden="true" viewBox="0 0 48 48" width={size} height={size} className="glyph">
    <path d="M43.61 20.46H24v7.92h11.3c-.49 2.55-1.96 4.71-4.17 6.16v5.12h6.75c3.93-3.62 6.2-8.95 6.2-15.28 0-1.45-.13-2.84-.47-4.2z" fill="#4285F4"/>
    <path d="M24 44c5.6 0 10.3-1.86 13.73-5.04l-6.75-5.12c-1.87 1.25-4.26 2-6.98 2-5.4 0-9.98-3.65-11.63-8.56H5.41v5.29A20.74 20.74 0 0 0 24 44z" fill="#34A853"/>
    <path d="M12.37 27.28a12.4 12.4 0 0 1 0-7.92v-5.29H5.41a20.7 20.7 0 0 0 0 18.5z" fill="#FBBC05"/>
    <path d="M24 10.8c3.06 0 5.79 1.05 7.95 3.13l5.96-5.96A20 20 0 0 0 24 2.6 20.74 20.74 0 0 0 5.41 14.07l6.96 5.29C14.02 14.45 18.6 10.8 24 10.8z" fill="#EA4335"/></svg>;
}
function LockGlyph({ size = 17 }) {
  return <svg aria-hidden="true" viewBox="0 0 24 24" width={size} height={size} className="glyph" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
    <rect x="5" y="10" width="14" height="11" rx="3"/><path d="M8 10V7a4 4 0 0 1 8 0v3M12 14v3"/></svg>;
}
/** Native RingSpinner: 18 px, 2 px stroke on a 25% track, one turn per 0.9 s. Decorative; the verb carries meaning. */
export function Spinner() { return <span className="spinner" aria-hidden="true"/>; }
/** Native LoadingLabel: spinner + explicit verb ("Validando…"), cross-faded in over 150 ms. */
export function LoadingLabel({ verb }) { return <span className="loading-label"><Spinner/>{verb}</span>; }
/** Button content: idle children, or the native spinner + verb while `busy` (pair with aria-busy on the button). */
export function BusyLabel({ busy, verb, children }) { return busy ? <LoadingLabel verb={verb}/> : children; }
/**
 * First load with nothing to show yet (native ProgressView("Cargando productos…") / StartupSplashView).
 * Never a skeleton or a percentage. After `delay` ms the label becomes the native "taking longer" line.
 * `splash`: the session check: wordmark + "Preparando tu tienda", no step chrome, no spinner (as native).
 */
export function LoadingState({ label = 'Cargando…', slowLabel = 'Está tomando un poco más de tiempo…', splash = false, delay = 8000, children }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => { const timer = setTimeout(() => setSlow(true), delay); return () => clearTimeout(timer); }, [delay]);
  if (splash) return <div className="loading-splash" role="status" aria-live="polite">
    <span className="wordmark" aria-hidden="true">CoBo</span><p>{slow ? slowLabel : label === 'Cargando…' ? 'Preparando tu tienda' : label}</p></div>;
  return <div className="loading-state" role="status" aria-live="polite"><Spinner/><span>{slow ? slowLabel : label}</span>{children}</div>;
}
/** Background refresh beside content that stays visible (native accent ProgressView "Actualizando catálogo"). */
export function RefreshIndicator({ label = 'Actualizando…' }) {
  return <span className="refresh-indicator" role="status" aria-live="polite"><Spinner/><span className="visually-hidden">{label}</span></span>;
}
/** Loading more at the end of a list (native 44 pt RingSpinner row). */
export function LoadingRow({ label = 'Cargando más…' }) {
  return <div className="loading-row" role="status" aria-live="polite"><Spinner/><span className="visually-hidden">{label}</span></div>;
}

/**
 * Welcome (native WelcomeView, Paper p-7-2). Backward compatible: with only {account} it renders the
 * public trial welcome unchanged. With `google` and/or `email` it renders the merchant sign-in welcome:
 * Google (secondary, "Conectando…" while `googleState` is 'connecting') and correo; with Google absent or
 * 'unavailable', correo becomes the primary action. `store` adds the real-store trial link.
 * googleState: 'loading' (providers not known yet) | 'idle' | 'connecting' | 'unavailable'.
 */
export function Welcome({ account, google, email, store, googleState = 'idle', error }) {
  const merchant = Boolean(google || email);
  const connecting = googleState === 'connecting';
  const offersGoogle = Boolean(google) && googleState !== 'unavailable';
  return <main className={merchant ? 'welcome merchant-welcome' : 'welcome'}>
    <Dithering className="welcome-art" edgeFade={1}/>
    <div className="intro"><span className="wordmark">CoBo</span><h1>Tu negocio,<br/>listo para cobrar.</h1><p>Tus productos y cobros, en un solo lugar.</p></div>
    {merchant ? <div className="welcome-actions" aria-busy={connecting || undefined}>
      {error && <InlineNote>{error}</InlineNote>}
      {googleState === 'loading' ? <p className="welcome-loading" role="status"><Spinner/><span className="visually-hidden">Cargando opciones de acceso</span></p>
      : offersGoogle ? <>
        <button className="secondary google" aria-label={connecting ? 'Conectando con Google' : undefined} aria-disabled={connecting || undefined}
          onClick={() => { if (!connecting) google(); }}><GoogleMark/>{connecting ? <LoadingLabel verb="Conectando…"/> : 'Continuar con Google'}</button>
        {email && <button className="secondary" disabled={connecting} onClick={email}><Glyph name="mail" size={20}/>Continuar con correo</button>}
      </> : email && <button className="primary" onClick={email}><Glyph name="mail" size={20}/>Continuar con correo</button>}
      {store && <div className="welcome-alt">
        {store && <button className="strong-link small" disabled={connecting} onClick={store}>Probar la tienda de Erick<small>Cobros reales con Pey de hasta $30 MXN</small></button>}
      </div>}
    </div>
    : <div className="welcome-actions"><button className="primary" onClick={account}><Glyph name="caja" size={21}/>Abrir Tienda de Erick</button>
      <small>Shopify y WooCommerce · Cobros reales con Pey de hasta $30 MXN.</small>
      </div>}
  </main>;
}

/* ───────── Merchant onboarding building blocks (native OnboardingFlow / Components.swift) ───────── */

/**
 * Native NavigationStack push/pop. Call with the state update that swaps the step; `direction` is 'forward'
 * or 'back'. Uses the View Transitions API where present (old page slides -30% and dims under the new one,
 * 350 ms), otherwise the keyed .onboarding-step entrance animation runs. Reduced motion: an instant update
 * plus the 150 ms opacity fade in CSS.
 */
let active = null;
export function stepTransition(update, direction = 'forward') {
  const root = document.documentElement;
  if (!document.startViewTransition || matchMedia('(prefers-reduced-motion: reduce)').matches) { update(); return; }
  root.dataset.stepNav = direction === 'back' ? 'back' : 'forward';
  const transition = document.startViewTransition(() => { let result; flushSync(() => { result = update(); }); return result; });
  const clear = () => { if (active === transition) { active = null; delete root.dataset.stepNav; } };
  // A newer navigation skips this one; that is expected, not an error (ready/updateCallbackDone reject).
  transition.ready.catch(() => {}); transition.updateCallbackDone.catch(() => {});
  transition.finished.then(clear, clear);
  active = transition;
}
/**
 * Hash-route version of stepTransition. Setting location.hash renders on the later `hashchange` event, so a
 * plain synchronous update would let the View Transition capture the old screen twice. This waits for the
 * event and React's commit before the new snapshot is taken (300 ms safety timeout).
 */
export function hashStep(path, direction = 'forward') {
  const target = '#' + path.replace(/^#/, '');
  if (location.hash === target || (target === '#' && !location.hash)) return;
  stepTransition(() => new Promise(resolve => {
    let settled = false;
    const done = () => { if (settled) return; settled = true; removeEventListener('hashchange', done); setTimeout(resolve, 0); };
    addEventListener('hashchange', done);
    setTimeout(done, 300);
    location.hash = target;
  }), direction);
}
/**
 * One pushed screen. Re-keyed per `id`, so it replays the push (or pop with `back`) entrance and moves
 * focus to its heading, like VoiceOver after a native push. Put the nav, content and actions inside.
 */
export function OnboardingStep({ id, back = false, art, children }) {
  const ref = useRef(null);
  useEffect(() => {
    const heading = ref.current?.querySelector('h1');
    if (heading) { heading.tabIndex = -1; heading.focus({ preventScroll: true }); }
  }, [id]);
  return <section key={id} ref={ref} className={'onboarding-step' + (back ? ' is-back' : '')}>
    {art && <Dithering className={'onboarding-art' + (art === 'review' ? ' tall' : '')} intensity={art === 'review' ? .75 : art === 'store' ? .5 : .35}/>}
    {children}</section>;
}
/** Native OnboardingNav: 64 px row, 44 px round back (or a spacer), 4 px progress segments, optional end slot. */
export function OnboardingNav({ back, step = 0, steps = 2, end }) {
  return <div className="onboarding-nav">
    {back ? <button className="round" aria-label="Atrás" onClick={back}><Glyph name="back"/></button> : <span className="nav-spacer"/>}
    {step > 0 ? <div className="onboarding-segments" role="img" aria-label={'Paso ' + Math.min(step, steps) + ' de ' + steps}>
      {Array.from({ length: steps }, (_, i) => <span key={i} className={i < step ? 'done' : undefined}/>)}</div> : <span className="nav-fill"/>}
    {end || <span className="nav-spacer"/>}
  </div>;
}
/** Native PillField: 13/16 label, 56 px r28 field fill, 1.5 px inset error ring (no layout shift), linked error. */
export function Field({ label, error, hint, id, className = '', ...input }) {
  const auto = useId();
  const fieldId = id || auto;
  const note = error ? fieldId + '-error' : hint ? fieldId + '-hint' : undefined;
  return <div className={'onboarding-field' + (error ? ' is-error' : '') + (className ? ' ' + className : '')}>
    <label className="field-label" htmlFor={fieldId}>{label}</label>
    <div className="pill"><input id={fieldId} aria-invalid={error ? true : undefined} aria-describedby={note} {...input}/></div>
    {error ? <p className="field-error" id={note}>{error}</p> : hint && <p className="field-hint" id={note}>{hint}</p>}
  </div>;
}
/** Native InlineNote: r18, 16 padding, 19 px alert glyph; an error splits into a bold first sentence + muted rest. */
export function InlineNote({ children, tone = 'error', title }) {
  const text = typeof children === 'string' ? children : null;
  const cut = tone === 'error' && !title && text ? text.indexOf('. ') : -1;
  const head = title || (cut > 0 ? text.slice(0, cut + 1) : null);
  const body = cut > 0 ? text.slice(cut + 2) : children;
  return <div className={'inline-note' + (tone === 'error' ? ' is-error' : '')} role={tone === 'error' ? 'alert' : 'status'}>
    <span className="note-glyph" aria-hidden="true">{tone === 'error' ? '!' : <Glyph name="check" size={19}/>}</span>
    <div>{head && <strong>{head}</strong>}{body && <p>{body}</p>}</div></div>;
}
/** Native consent row (Paper 7DH-0): the whole row toggles; 22 px r5 box, 1.5 px ink stroke, ink fill + check. */
export function Checkbox({ checked, onChange, disabled, children }) {
  return <label className="consent"><input type="checkbox" checked={checked} disabled={disabled} onChange={e => onChange(e.target.checked)}/>
    <span className="box" aria-hidden="true"><Glyph name="check" size={15}/></span><span>{children}</span></label>;
}
/** Native ReviewAccountView banner (Paper FR1). Copy is the owner's; the estimate is the provider's upper bound. */
export function ActivationBanner({ title = 'Puede tardar hasta 5 días hábiles.', children = 'Pey registra tu cuenta con Banxico.' }) {
  return <div className="activation-banner"><PeyMark width={40}/><strong>{title}</strong><p>{children}</p></div>;
}
/** Native footer line: lock + "Integración segura con" + Pey mark. */
export function SecureLine() {
  return <p className="secure-line"><LockGlyph/><span>Integración segura con</span><PeyMark width={44}/></p>;
}
/** Same provider cards as the iOS online-store chooser. */
export function StoreCard({ provider, onClick, disabled, label }) {
  return <button type="button" className={'store-card ' + provider} aria-label={label} disabled={disabled} onClick={onClick}>
    <img src={provider === 'woocommerce' ? wooWordmark : shopifyWordmark} alt="" width="132" height="38"/><span className="store-arrow" aria-hidden="true"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M7 17 17 7M8 7h9v9"/></svg></span></button>;
}
/** Native HeroSquare (circle): 76 px surface disc with a 34 px glyph. */
export function HeroGlyph({ name = 'clock' }) { return <span className="hero-glyph" aria-hidden="true"><Glyph name={name} size={34}/></span>; }
/**
 * Native "Trayendo tu catálogo": shows only what the server reported. `count` null renders no number;
 * there is deliberately no progress bar or percentage (the import API reports no fraction).
 */
export function ImportStatus({ title = 'Trayendo tu catálogo', count = null, location, busy, children }) {
  return <div className="import-status" aria-busy={busy || undefined}>
    <h1>{title}</h1>{location && <p className="lede">Desde {location}, tu ubicación principal.</p>}
    {count !== null && <p className="import-count"><output aria-live="polite">{count}</output><small>{count === 1 ? 'producto' : 'productos'}</small></p>}
    {busy && count === null && <p className="import-note" role="status"><Spinner/>Consultando el estado de la importación…</p>}
    {children}</div>;
}
function ProductArt({ product, local }) {
  const [failed, setFailed] = useState(false);
  const name = aliases[product.icon] || product.icon;
  const publicWooPhoto = !product.external && /^https:\/\/[a-z0-9]+\.execute-api\.us-east-2\.amazonaws\.com\/wp-content\/uploads\//.test(product.photoUrl || '');
  if (!local && !failed && (product.external?.source === 'woocommerce' || publicWooPhoto) && product.photoUrl) {
    return <img alt="" src={product.photoUrl} loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailed(true)}/>;
  }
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
/** `merchant` + `ownerId`: a signed-in merchant's own catalog; favourites are scoped per identity, `note` replaces the trial line. */
export function Catalog({ products, categories, firstName, local, cart, adjust, inventory, business, manage, merchant, ownerId, note, refreshing }) {
  const [query, setQuery] = useState('');
  const favoriteKey = 'cobo.pwa.quick.' + (merchant ? 'merchant.' + (ownerId || 'anon') : local ? 'demo' : 'shopify');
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
    <div className="catalog-title"><h1>{inventory ? 'Productos' : firstName ? 'Hola, ' + firstName : 'Hola'}</h1>{refreshing && <RefreshIndicator label="Actualizando catálogo"/>}</div>
    {inventory ? <p className="store-note">Elige los productos de acceso rápido para este dispositivo.</p>
      : local ? <p className="store-note">Demo · Pagos simulados</p>
      : merchant ? (note || business) && <p className="store-note">{note || business}</p>
      : <p className="store-note">{business} · Máximo $30 MXN</p>}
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
        {merchant && p.storeLabel && <small className="store-origin">{p.storeLabel}</small>}
        {p.external?.source === 'woocommerce' && variants.every(v => !(v.stockQuantity > 0)) && <small>Sin existencias</small>}
      </article>;
    })}</div>
    {!visible.length && (search ? <p className="empty">Sin resultados para esta búsqueda.</p>
      : filter === 'quick' ? <button className="text-button" onClick={manage}>Elegir productos de acceso rápido</button>
      : <p className="empty">Aún no hay productos en esta vista.</p>)}
    {picking && groups.has(picking) && <Variants variants={groups.get(picking)} cart={cart} adjust={adjust} close={() => setPicking(null)}/>}
  </div>;
}
/** `merchant`: the merchant's own business and server-provided `maxCents` (the server stays the authority). */
export function Keypad({ submit, disabled, local, merchant, business, maxCents, busy }) {
  const cap = merchant ? maxCents ?? Infinity : MAX_CENTS;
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
    {local ? <input aria-label="Concepto (opcional)" className="concept" placeholder="Concepto (opcional)" maxLength={40} value={concept} onChange={e => setConcept(e.target.value)}/> : <div className="quick-destination"><span>{merchant ? business : 'Tienda de Erick'}</span>{Number.isFinite(cap) && <span className={cents > cap ? "limit" : ""}>Máximo {money(cap)} MXN</span>}</div>}
    <div className="keypad-group"><div className="entered"><output aria-label="Monto">{money(Number(whole || 0) * 100)}{fraction !== undefined ? '.' + fraction : ''}</output><small>MXN</small></div>
      <div className="keys">{['1','2','3','4','5','6','7','8','9','.','0','⌫'].map(key => <button key={key} aria-label={key === '⌫' ? 'Borrar dígito' : key} onClick={() => press(key)}>{key}</button>)}</div>
      <button className="primary" aria-busy={busy || undefined} aria-disabled={busy || undefined} disabled={!busy && (disabled || !cents || (!local && cents > cap))} onClick={() => { if (!busy) submit({ kind: 'quick', amountCents: cents, ...(concept.trim() ? { concept: concept.trim() } : {}) }, cents); }}><BusyLabel busy={busy} verb="Creando código…">Crear código <Glyph name="qr" size={20}/></BusyLabel></button>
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
/** `refreshing`: only the explicit "Consultar estado" request shows a busy button; the background poll stays quiet. */
export function Charge({ sale, business, mode, local, canSimulate, now, simulate, receipt, finish, refresh, busy, refreshing }) {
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
        <p>Consulta el estado de esta venta antes de volver a cobrar.</p>{!local && <button className="secondary" aria-busy={refreshing || undefined} aria-disabled={busy || refreshing || undefined} onClick={() => { if (!busy && !refreshing) refresh(); }}><BusyLabel busy={refreshing} verb="Consultando…">Consultar estado</BusyLabel></button>}</div>}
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
      <div><dt>Total MXN</dt><dd><strong>{money(sale.totalCents)}</strong></dd></div><div><dt>Estado</dt><dd>{saleStates[sale.status] || 'En revisión'}</dd></div></dl>
    {sale.storeOrders?.length > 1 && <div className="order-breakdown"><h3>Pedidos por tienda</h3>
      {sale.storeOrders.map(order => <div key={order.provider + order.address}><span>{order.address.replace(/^https:\/\//, '')}
        <small>{order.state === 'synced' ? 'Pedido confirmado' : order.state === 'needs_attention' ? 'Revisar pedido' : 'Sincronizando pedido'}</small></span>
        <strong>{money(order.totalCents)}</strong></div>)}
    </div>}
  </div>;
}
/** First load (`report` null) shows LoadingState in place; `refreshing` keeps the previous report with a quiet indicator. */
export function Sales({ report, period, setPeriod, open, local, merchant, refreshing }) {
  return <div className="content sales"><div className="segments">{[['day','Día'],['week','Semana']].map(([id, label]) => <button key={id} aria-pressed={period === id} onClick={() => setPeriod(id)}>{label}</button>)}</div>
    <p className="muted">{period === 'day' ? 'Hoy' : 'Esta semana'} · {dateLabel(Date.now())}{report && refreshing && <RefreshIndicator label="Actualizando ventas"/>}</p>
    {!report ? <LoadingState label="Consultando ventas…"/> : <><span className="muted">Total cobrado</span><h1>{fullMoney(report.summary.paid.totalCents)}</h1>
      <p className="pending-total">Pendiente {fullMoney(report.summary.pending.totalCents)}</p><h2>{local || merchant ? 'Historial de ventas' : 'Ventas de este navegador'}</h2>
      {!local && !merchant && <small>Hasta 50 cobros recientes de este dispositivo.</small>}
      {report.sales.length ? <ul className="sale-list">{report.sales.map(s => <li key={s.id}><button onClick={() => open(s)}><span><strong>{folio(s)}</strong><small>{timeLabel(s.createdAt)} · {s.concept || (s.kind === 'quick' ? 'Cobro rápido' : 'Venta con productos')}</small></span><span><strong>{money(s.totalCents)}</strong><small className={'status ' + s.status}>{saleStates[s.status] || 'En revisión'}</small></span></button></li>)}</ul>
        : <p className="empty">Las ventas de este periodo aparecerán aquí.</p>}
</>}
  </div>;
}
