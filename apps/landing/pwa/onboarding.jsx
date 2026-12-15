import { useEffect, useRef, useState } from 'react';
import { merchantApi } from './merchant-api.mjs';
import { ActivationBanner, Catalog, Charge, Checkbox, Field, Header, Keypad, LoadingState, Nav, OnboardingNav, OnboardingStep, Receipt, RefreshIndicator, Sales, SecureLine, Welcome, hashStep, stepTransition } from './views.jsx';
import { amountCents, money } from './checkout.mjs';
import { activationCopy, allPages, canCharge, catalogProducts, checkedCharge, importState, initialStep, merchantErrorText as errorText, readOwned, submitOwnedCharge, writeOwned } from './merchant-state.mjs';
import { bankAttemptResolved, bankOutcome, bankRegistrationAllowed, bankRequest, validClabe } from './bank-state.mjs';

const go = (path, direction = 'forward') => hashStep(path, direction);
const merchantTitles = { caja: 'Caja', rapido: 'Cobro rápido', ventas: 'Ventas', perfil: 'Ajustes', inventario: 'Inventario', venta: 'Cobro', recibo: 'Comprobante', producto: 'Agregar producto' };

// One cancellable operation per screen; stale responses never update a different account or route.
function useOperation() {
  const active = useRef(null);
  const [busy, setBusy] = useState(false);
  const [action, setAction] = useState(null);
  const [error, setError] = useState('');
  const cancel = () => { active.current?.abort(); active.current = null; setBusy(false); setAction(null); };
  useEffect(() => () => active.current?.abort(), []);
  async function run(work, name = 'action') {
    if (active.current) return;
    const controller = new AbortController(); active.current = controller; setBusy(true); setAction(name); setError('');
    try { await work(controller.signal, () => active.current === controller && !controller.signal.aborted); }
    catch (e) { if (!controller.signal.aborted) setError(errorText(e)); }
    finally { if (active.current === controller) { active.current = null; setBusy(false); setAction(null); } }
  }
  return { run, busy, action, error, setError, cancel };
}

function BusyButton({ busy, verb, disabled, onClick, children, ...props }) {
  return <button {...props} disabled={Boolean(disabled && !busy)} aria-busy={busy || undefined} aria-disabled={busy || undefined} aria-live="polite" onClick={event => {
    if (busy) { event.preventDefault(); return; }
    onClick?.(event);
  }}>{busy ? verb : children}</button>;
}

function Frame({ title, subtitle, back, children, actions, busy, error, art, step = 0, steps = 3 }) {
  const main = useRef(null);
  useEffect(() => { main.current?.focus(); document.title = title + ' · CoBo'; }, [title]);
  return <main className="merchant-onboarding route-fade" ref={main} tabIndex={-1}><OnboardingStep key={title} id={title} art={art}>
    <OnboardingNav back={back} step={step} steps={steps}/>
    <div className="onboarding-content"><h1>{title}</h1>{subtitle && <p className="lede">{subtitle}</p>}{error && <p className="error" role="alert">{error}</p>}{children}</div>
    <div className="onboarding-actions" aria-busy={busy}>{actions}</div>
  </OnboardingStep></main>;
}

function EmailAuth({ api, authenticated, back }) {
  const [email, setEmail] = useState(''); const [password, setPassword] = useState('');
  const [signup, setSignup] = useState(false); const [confirmation, setConfirmation] = useState(false);
  const op = useOperation();
  function submit(e) {
    e.preventDefault();
    const credentials = { email: email.trim(), password }; setPassword('');
    op.run(async (signal, current) => {
      const result = await (signup ? api.signUp(credentials, { signal }) : api.signIn(credentials, { signal }));
      if (!current()) return;
      if (result.confirmation_required) setConfirmation(true);
      else { if (signup) await api.signIn(credentials, { signal }); if (current()) authenticated(); }
    });
  }
  return <Frame title={confirmation ? 'Confirma tu correo.' : signup ? 'Crea tu cuenta.' : 'Entra con tu correo.'} subtitle={confirmation ? 'Revisa tu correo y sigue el enlace. Después vuelve para iniciar sesión.' : 'Tu correo y una contraseña para entrar.'} back={() => { op.cancel(); back(); }} error={op.error} busy={op.busy}>
    {confirmation ? <button className="primary" onClick={() => { setConfirmation(false); setSignup(false); }}>Iniciar sesión</button> : <form onSubmit={submit}>
      <Field label="Correo" type="email" autoComplete="email" required maxLength={254} value={email} onChange={e => setEmail(e.target.value)}/>
      <Field label="Contraseña" type="password" autoComplete={signup ? 'new-password' : 'current-password'} required minLength={signup ? 15 : 1} maxLength={128} value={password} onChange={e => setPassword(e.target.value)}/>
      {signup && <p className="muted">Usa al menos 15 caracteres.</p>}
      <BusyButton className="primary" busy={op.busy} verb={signup ? 'Creando cuenta…' : 'Iniciando sesión…'}>{signup ? 'Crear cuenta' : 'Iniciar sesión'}</BusyButton>
      <button type="button" className="text-button" disabled={op.busy} onClick={() => { setSignup(!signup); setPassword(''); op.setError(''); }}>{signup ? 'Ya tengo cuenta · Iniciar sesión' : 'Crear cuenta con correo'}</button>
      {signup && <p className="muted">Al crear tu cuenta aceptas los <a href="/terms">Términos</a> y el <a href="/privacy">Aviso de privacidad</a>.</p>}
    </form>}
  </Frame>;
}

export function MerchantEntry({ screen, id, api = merchantApi }) {
  const [session, setSession] = useState(null); const [ready, setReady] = useState(false); const [revision, setRevision] = useState(0);
  const [checking, setChecking] = useState(true); const [googleBusy, setGoogleBusy] = useState(false);
  const op = useOperation();
  useEffect(() => {
    const resume = () => { if (!document.hidden) setRevision(n => n + 1); };
    window.addEventListener('focus', resume);
    return () => window.removeEventListener('focus', resume);
  }, []);
  useEffect(() => {
    const controller = new AbortController(); setChecking(true); op.setError('');
    api.getSession({ signal: controller.signal }).then(result => { if (!controller.signal.aborted) { setSession(result.authenticated ? result : null); setReady(true); } }).catch(e => { if (!controller.signal.aborted) { op.setError(errorText(e)); setReady(true); } }).finally(() => { if (!controller.signal.aborted) setChecking(false); });
    return () => controller.abort();
  }, [api, revision]);
  const refresh = () => setRevision(n => n + 1);
  if (!ready) return <LoadingState splash/>;
  if (session?.user?.id) return <>{checking && <RefreshIndicator label="Consultando sesión"/>}{op.error && <p className="error" role="alert">{op.error}</p>}<MerchantAccount key={session.user.id} api={api} user={session.user} screen={screen} id={id} signedOut={() => { setSession(null); go(''); }}/></>;
  if (screen === 'email') return <EmailAuth api={api} authenticated={() => { setReady(false); refresh(); }} back={() => go('', 'back')}/>;
  const callbackError = new URLSearchParams(location.search).has('auth_error') ? 'No pudimos iniciar sesión con Google. Inténtalo de nuevo o usa tu correo.' : '';
  return <><Welcome google={() => { if (googleBusy) return; setGoogleBusy(true); location.assign(api.googleSignInUrl()); }} googleState={googleBusy ? 'connecting' : 'idle'} email={() => go('merchant/email')} store={() => go('tienda/caja')} error={op.error || callbackError}/>{op.error && <BusyButton className="text-button" busy={checking} verb="Consultando…" onClick={refresh}>Reintentar sesión</BusyButton>}</>;
}

function MerchantAccount({ api, user, screen, id, signedOut }) {
  const [snapshot, setSnapshot] = useState(null); const [step, setStep] = useState(null); const [revision, setRevision] = useState(0);
  const op = useOperation();
  const saveStep = next => { writeOwned(user.id, 'step', ['pey', 'store', 'import'].includes(next) ? next : null); stepTransition(() => setStep(next)); };
  useEffect(() => {
    const controller = new AbortController();
    api.getMerchant({ signal: controller.signal }).then(value => {
      if (controller.signal.aborted) return;
      setSnapshot(value); setStep(previous => previous || initialStep(value, readOwned(user.id, 'step')));
    }).catch(e => { if (!controller.signal.aborted) op.setError(errorText(e)); });
    return () => controller.abort();
  }, [api, user.id, revision]);
  function logout() { op.run(async (signal, current) => { await api.logout({ signal }); if (current()) { writeOwned(user.id, 'pending', null); signedOut(); } }); }
  if (!snapshot) return op.error ? <Frame title="No pudimos abrir tu cuenta" error={op.error} actions={<><button className="secondary" onClick={() => { op.setError(''); setRevision(n => n + 1); }}>Reintentar</button><BusyButton className="text-button" busy={op.busy} verb="Cerrando sesión…" onClick={logout}>Cambiar cuenta</BusyButton></>}/> : <LoadingState label="Preparando tu cuenta…"/>;
  if (step === 'profile') return <Profile key={user.id} api={api} user={user} saved={next => { setSnapshot(next); saveStep('pey'); }} logout={logout}/>;
  if (step === 'pey' || screen === 'activacion') return <BankActivation api={api} user={user} snapshot={snapshot} update={setSnapshot} done={() => { if (step === 'pey') saveStep('store'); else go('merchant/caja'); }} settings={() => { saveStep('caja'); go('merchant/perfil'); }}/>;
  if (['store', 'import'].includes(step) || screen === 'store') return <Store api={api} importing={step === 'import'} setImport={() => saveStep('import')} back={() => { saveStep('caja'); go('merchant/caja', 'back'); }} done={() => { saveStep('caja'); go('merchant/caja'); }} />;
  return <MerchantWorkspace key={user.id} api={api} user={user} snapshot={snapshot} update={setSnapshot} page={screen} id={id} logout={logout} logoutError={op.error} logoutBusy={op.busy}/>;
}

function Profile({ api, user, saved, logout }) {
  const [name, setName] = useState(user.userMetadata?.full_name || user.userMetadata?.name || '');
  const op = useOperation();
  return <Frame title="Hola." step={1} subtitle="¿Cómo te llamas?" error={op.error} busy={op.busy} actions={<BusyButton className="primary" form="merchant-profile" busy={op.busy} verb="Guardando…" disabled={name.trim().length < 2}>Continuar</BusyButton>}>
    <form id="merchant-profile" onSubmit={e => { e.preventDefault(); op.run(async (signal, current) => { const value = await api.saveProfile({ fullName: name.trim(), businessName: ('Tienda de ' + name.trim().split(' ')[0]).slice(0, 60), email: user.email }, { signal }); if (current()) saved(value); }); }}>
      <Field label="Tu nombre" required minLength={2} maxLength={120} autoComplete="name" placeholder="Nombre y apellido" value={name} onChange={e => setName(e.target.value)}/>
    </form><p className="account-line">Sesión iniciada como {user.email} · <button className="text-button" disabled={op.busy} onClick={logout}>Cambiar cuenta</button></p>
  </Frame>;
}

function Activation({ snapshot }) {
  return <ActivationBanner title={activationCopy(snapshot)}>{!canCharge(snapshot) && 'La activación puede tardar hasta 5 días hábiles como estimación; el plazo puede variar. Verás el estado en Ajustes. Puedes continuar sin activar los cobros.'}</ActivationBanner>;
}

function BankActivation({ api, user, snapshot, update, done, settings }) {
  const [form, setForm] = useState({ holderName: snapshot.bankAccount?.holderName || '', clabe: '', entity: snapshot.bankAccount?.entity || 'PERSON', ownershipConfirmed: false });
  const [review, setReview] = useState(null); const [correcting, setCorrecting] = useState(false);
  const [sending, setSending] = useState(false);
  const refusedClabe = useRef('');
  const [attempt, setAttempt] = useState(() => readOwned(user.id, 'bank-attempt'));
  const op = useOperation();
  const outcome = bankOutcome(snapshot, attempt);
  const allowed = bankRegistrationAllowed(snapshot) && outcome !== 'submission_unknown';
  const editing = allowed && (outcome === 'needs_bank_account' || correcting);
  const field = (name, value) => { setForm(previous => ({ ...previous, [name]: value, ownershipConfirmed: false })); setReview(null); };
  const receive = next => {
    const stored = readOwned(user.id, 'bank-attempt');
    if (!stored || bankAttemptResolved(stored, next)) { writeOwned(user.id, 'bank-attempt', null); setAttempt(null); }
    update(next);
  };
  const refresh = () => op.run(async (signal, current) => { const next = await api.getMerchant({ signal }); if (current()) receive(next); });
  useEffect(() => {
    if (op.busy || !['pending', 'processing'].includes(outcome)) return;
    const delay = Math.max(30, Number(snapshot.activation?.refreshAfterSeconds) || 30) * 1000;
    const timer = setTimeout(() => { if (!document.hidden) refresh(); }, delay);
    return () => clearTimeout(timer);
  }, [snapshot, outcome, op.busy]);
  const leave = () => { op.cancel(); done(); };
  function submit() {
    op.run(async (signal, current) => {
      if (!review || !form.ownershipConfirmed || !allowed) throw Error('Revisa los datos y confirma la titularidad.');
      const session = await api.getSession({ signal });
      if (!current()) return;
      if (!session.authenticated || session.user?.id !== user.id) throw Error('Tu sesión cambió. Vuelve a abrir tu cuenta.');
      const request = bankRequest({ ...form, ownershipConfirmed: true }, review.idempotencyKey);
      // Persist only the attempt identity, never the holder, CLABE, consent or a credential.
      const marker = { idempotencyKey: request.idempotencyKey, beforeBankId: snapshot.bankAccount?.id || null };
      writeOwned(user.id, 'bank-attempt', marker); setAttempt(marker); setSending(true);
      try {
        const next = await api.submitBankAccount(request, { signal });
        if (!current()) return;
        if (!['pending', 'processing', 'active', 'error', 'submission_unknown'].includes(next.activation?.state)) throw Error('No pudimos confirmar la solicitud. Consulta el estado antes de continuar.');
        if (next.activation.state === 'error' && next.activation.recovery?.sameClabeAllowed === false) refusedClabe.current = request.clabe;
        writeOwned(user.id, 'bank-attempt', null); setAttempt(null); setReview(null); setCorrecting(false);
        setForm(previous => ({ ...previous, clabe: '', ownershipConfirmed: false })); update(next);
      } catch (error) {
        if (error.beforeMutation || (!error.ambiguous && ['VALIDATION_FAILED', 'BANK_ACCOUNT_LOCKED', 'PAYMENTS_DISABLED', 'PROFILE_REQUIRED'].includes(error.code))) {
          writeOwned(user.id, 'bank-attempt', null);
          if (current()) { setAttempt(null); setReview(null); }
        }
        if (current()) {
          // A provider rejection may have persisted a REJECTED account. Read that truth; never POST again here.
          try {
            const next = await api.getMerchant({ signal });
            if (current()) {
              if (bankAttemptResolved(marker, next)) { if (next.activation?.state === 'error' && next.activation.recovery?.sameClabeAllowed === false) refusedClabe.current = request.clabe; writeOwned(user.id, 'bank-attempt', null); setAttempt(null); setReview(null); setCorrecting(false); setForm(previous => ({ ...previous, clabe: '', ownershipConfirmed: false })); }
              update(next);
            }
          } catch { /* Keep the attempt marker when status cannot be read. */ }
        }
        throw error;
      } finally { if (current()) setSending(false); }
    });
  }
  const statusTitle = outcome === 'submission_unknown' ? 'Tu solicitud está por confirmar.' : ['pending', 'processing'].includes(outcome) ? 'Todo listo por tu parte.' : outcome === 'active' ? 'Tu cuenta está activa.' : outcome === 'error' ? 'Revisa tu cuenta.' : 'Prepara tus cobros.';
  if ((!editing || outcome === 'submission_unknown') && !sending) return <Frame art="review" step={2} title={statusTitle} subtitle={outcome === 'submission_unknown' ? 'No recibimos confirmación. Para no registrar tu cuenta dos veces, no enviaremos otra solicitud.' : ['pending', 'processing'].includes(outcome) ? 'Tu solicitud está en revisión. Puedes organizar tus productos mientras se activa tu cuenta.' : undefined} error={op.error} busy={op.busy} actions={<><button className="primary" onClick={leave}>{['pending', 'processing', 'active'].includes(outcome) ? 'Preparar mis productos' : 'Lo haré después'}</button><SecureLine/></>}>
    <Activation snapshot={snapshot}/>
    {outcome === 'submission_unknown' && <p>Consulta el estado de nuevo. Si sigue sin confirmarse, revisa la solicitud en Pey antes de iniciar otra activación.</p>}
    {outcome === 'error' && <p>No pudimos completar la activación. Revisa las opciones para corregir los datos de tu cuenta.</p>}
    {!allowed && ['needs_bank_account', 'error'].includes(outcome) && <p>La activación bancaria todavía no está habilitada para esta cuenta. No enviaremos tus datos bancarios. Puedes preparar tus productos.</p>}
    {allowed && outcome === 'error' && snapshot.activation.recovery?.canCorrect === true && <button className="secondary" onClick={() => { setCorrecting(true); setReview(null); setForm(previous => ({ ...previous, clabe: '', ownershipConfirmed: false })); }}>Corregir datos</button>}
    <BusyButton className="secondary" busy={op.busy} verb="Consultando…" onClick={refresh}>Actualizar estado</BusyButton>
    <p>Si ya tienes una cuenta de Pey, puedes conectar tu propia llave API en Ajustes para hacer pruebas. No registres otra vez una cuenta que ya existe en Pey.</p><button className="text-button" disabled={op.busy} onClick={settings}>Conectar mi cuenta de Pey en Ajustes</button>
  </Frame>;
  return <Frame art="review" step={2} title={review ? 'Revisa tu cuenta' : '¿Dónde recibes tus cobros?'} subtitle={review ? 'Aquí recibirás tus pagos con CoDi.' : undefined} back={review && !op.busy ? () => stepTransition(() => { setReview(null); setForm(previous => ({ ...previous, ownershipConfirmed: false })); }, 'back') : undefined} error={op.error} busy={op.busy} actions={<>
    {review ? <><Checkbox checked={form.ownershipConfirmed} onChange={checked => setForm(previous => ({ ...previous, ownershipConfirmed: checked }))} disabled={op.busy}>Confirmo que soy titular o representante autorizado y autorizo el registro de esta cuenta para recibir pagos.</Checkbox><BusyButton className="primary" busy={op.busy} verb="Enviando solicitud…" disabled={!form.ownershipConfirmed} onClick={submit}>Iniciar activación</BusyButton></> : <button className="primary" disabled={op.busy || form.holderName.trim().length < 2 || !validClabe(form.clabe) || form.clabe === refusedClabe.current} onClick={() => { op.setError(''); setReview({ idempotencyKey: crypto.randomUUID() }); }}>Revisar cuenta</button>}
    <button className="text-button" disabled={op.busy} onClick={leave}>Lo haré después</button>{sending && <button className="text-button" onClick={() => { op.cancel(); setSending(false); }}>Cancelar espera</button>}<SecureLine/>
  </>}>
    {correcting && <p className="notice">{snapshot.activation.recovery?.sameClabeAllowed === false ? 'Para continuar, registra una CLABE diferente. No vuelvas a enviar la cuenta anterior.' : 'Revisa los datos de la cuenta.'}</p>}
    {review ? <><div className="bank-review"><dl><div><dt>Tipo de cuenta</dt><dd>{form.entity === 'PERSON' ? 'Persona física' : 'Empresa'}</dd></div><div><dt>Titular</dt><dd>{form.holderName}</dd></div></dl><hr/><span className="label">CLABE</span><strong className="clabe">{form.clabe.replace(/(.{4})/g, '$1 ').trim()}</strong></div><ActivationBanner title="Puede tardar hasta 5 días hábiles como estimación.">Pey registra tu cuenta con Banxico. El plazo puede variar.</ActivationBanner></> : <>
      <div><p id="bank-entity-label" className="field-label">La cuenta está a nombre de</p><div className="bank-entity" role="group" aria-labelledby="bank-entity-label">{[['PERSON', 'Persona física'], ['BUSINESS', 'Empresa']].map(([value, label]) => <button type="button" key={value} aria-pressed={form.entity === value} onClick={() => field('entity', value)}>{label}</button>)}</div></div>
      <Field label={form.entity === 'PERSON' ? 'Nombre del titular' : 'Razón social'} required maxLength={255} autoComplete="off" value={form.holderName} onChange={e => field('holderName', e.target.value)}/>
      <Field label="CLABE · 18 dígitos" required maxLength={18} inputMode="numeric" autoComplete="off" value={form.clabe} error={form.clabe && form.clabe === refusedClabe.current ? 'Esta CLABE ya no se puede usar. Usa una cuenta diferente.' : form.clabe.length === 18 && !validClabe(form.clabe) ? 'Revisa el dígito de control de tu CLABE.' : undefined} onChange={e => field('clabe', e.target.value.replace(/\D/g, '').slice(0, 18))}/>
      <p>Puedes omitir la activación por ahora. También puedes conectar tu propia llave API de Pey desde Ajustes para hacer pruebas.</p><button className="text-button" onClick={settings}>Ya tengo cuenta de Pey</button>
    </>}
  </Frame>;
}

function Store({ api, importing, setImport, back, done }) {
  const [shop, setShop] = useState(''); const [status, setStatus] = useState(null); const [authorize, setAuthorize] = useState(null);
  const op = useOperation();
  const refresh = () => op.run(async (signal, current) => { const result = await api.getShopifyStatus({ signal }); if (current()) setStatus(result); }, 'status');
  useEffect(() => { refresh(); const focus = () => refresh(); window.addEventListener('focus', focus); return () => window.removeEventListener('focus', focus); }, [api]);
  const state = importState(status);
  return <Frame art="store" step={3} title={importing ? 'Trayendo tu catálogo' : '¿Ya vendes en Shopify?'} subtitle={importing ? 'Mostramos únicamente el estado confirmado por Shopify.' : 'Trae tus productos, precios, fotos y existencias. Cobra en persona con CoBo.'} back={() => { op.cancel(); back(); }} error={op.error} busy={op.busy} actions={<><button className="text-button" onClick={() => { op.cancel(); done(); }}>{importing ? 'Ir a Caja mientras se importa' : 'Empezar sin tienda'}</button><small>Puedes conectar tu tienda después en Ajustes.</small></>}>
    {!status && op.action === 'status' && <LoadingState label={importing ? 'Consultando la importación…' : 'Consultando Shopify…'}/>}
    {importing ? <div className="import-status" aria-busy={op.busy || undefined}>{status?.shopify?.productCount != null && <><strong>{status.shopify.productCount}</strong><p>Productos confirmados en tu cuenta</p></>}{op.action === 'import' && <LoadingState label="Consultando la importación…"/>}<p>{state === 'ready' ? 'Tu catálogo está disponible.' : state === 'error' ? 'La conexión necesita atención. Revisa Shopify e intenta de nuevo.' : 'Aún no confirmamos que la importación haya terminado.'}</p>{state === 'ready' && <button className="primary" onClick={done}>Ir a mi Caja</button>}<p>Salir de esta pantalla no cancela la importación. Puedes revisar su estado en Ajustes.</p></div> : <form className="store-options" onSubmit={e => { e.preventDefault(); op.run(async (signal, current) => { const result = await api.connectShopify({ shopDomain: shop.trim().toLowerCase() }, { signal }); if (current()) { const url = new URL(result.authorizeUrl); if (url.protocol !== 'https:') throw Error('No pudimos verificar el enlace de Shopify.'); setAuthorize(url.href); } }, 'connect'); }}>
      <Field label="Tu tienda Shopify" required placeholder="tu-tienda.myshopify.com" pattern={'[a-zA-Z0-9][a-zA-Z0-9\\-]*\\.myshopify\\.com'} value={shop} onChange={e => setShop(e.target.value)}/><BusyButton className="primary" busy={op.action === 'connect'} verb="Conectando…" disabled={op.busy || !status || status.shopify?.configured === false}>Conectar Shopify</BusyButton>
      {status?.shopify?.configured === false && <p>Shopify no está disponible en este momento.</p>}
    </form>}
    {authorize && <><a className="primary" href={authorize} target="_blank" rel="noopener noreferrer">Continuar en Shopify ↗</a><p>Al terminar, vuelve a esta pestaña y consulta el estado.</p></>}
    {status?.shopify?.shopDomain && <p>{status.shopify.shopDomain} · {{ connected: 'Conectada', connecting: 'Conectando', disconnected: 'Desconectada', needs_attention: 'Necesita atención', unconfigured: 'No disponible' }[status.shopify.state] || 'Estado por confirmar'}</p>}
    {(authorize || importing || status?.shopify?.shopDomain || status?.shopify?.pendingShopDomain || op.error) && <BusyButton className="secondary" busy={op.action === 'status'} verb="Consultando…" disabled={op.busy} onClick={refresh}>Revisar estado</BusyButton>}
    {status?.shopify?.verifiedBinding && <BusyButton className="primary" busy={op.action === 'import'} verb="Importando…" disabled={op.busy} onClick={() => { setImport(); op.run(async (signal, current) => { const result = await api.importShopify({ signal }); if (current()) setStatus(result); }, 'import'); }}>Importar mi catálogo</BusyButton>}
  </Frame>;
}

function Settings({ api, snapshot, update, logout, logoutBusy }) {
  const [key, setKey] = useState(''); const [consent, setConsent] = useState(false); const op = useOperation();
  return <div className="content account merchant-settings"><h1>Ajustes</h1><p>{snapshot.merchant.businessName}</p><Activation snapshot={snapshot}/>{op.error && <p className="error" role="alert">{op.error}</p>}
    <h2>Conecta tu cuenta de Pey</h2><p>En el portal de Pey, abre Desarrollador y copia la llave vinculada a la cuenta CoDi de tu negocio. Usa tu propia cuenta para las pruebas; una llave live puede generar cobros reales cuando estén habilitados.</p>
    <form onSubmit={e => { e.preventDefault(); const apiKey = key.trim(); setKey(''); op.run(async (signal, current) => { const next = await api.connectPey({ apiKey }, { signal }); if (current()) { update(next); setConsent(false); } }); }}>
      <Field label="Llave de Pey" className="secret" type="password" autoComplete="off" spellCheck={false} value={key} onChange={e => setKey(e.target.value)} required/>
      <Checkbox checked={consent} onChange={setConsent}>Confirmo que la cuenta CoDi vinculada es de mi negocio y autorizo a CoBo a generar y consultar mis cobros.</Checkbox>
      <BusyButton className="primary" busy={op.busy} verb="Validando…" disabled={!consent || !key.trim() || snapshot.capabilities?.merchantPeyAvailable !== true}>Conectar mi cuenta</BusyButton>
    </form><SecureLine/>{snapshot.capabilities?.merchantPeyAvailable !== true && <p>La conexión de cuentas Pey todavía no está disponible para esta cuenta.</p>}
    {snapshot.capabilities?.merchantPeyConnected && <p role="status">Tu cuenta Pey está conectada.</p>}
    <button className="secondary" disabled={op.busy} onClick={() => go('merchant/activacion')}>Activación bancaria y estado</button>
    <button className="secondary" onClick={() => go('merchant/store')}>Conectar o revisar Shopify</button><BusyButton className="secondary" busy={logoutBusy} verb="Cerrando sesión…" disabled={op.busy} onClick={logout}>Cerrar sesión</BusyButton>
  </div>;
}

function NewProduct({ api, saved, cancel }) {
  const [name, setName] = useState(''); const [price, setPrice] = useState(''); const op = useOperation();
  return <Frame title="Agregar producto" back={() => { op.cancel(); cancel(); }} error={op.error} busy={op.busy}>
    <form onSubmit={e => { e.preventDefault(); op.run(async (signal, current) => {
      if (!/^\d{1,7}(?:\.\d{1,2})?$/.test(price) || amountCents(price) < 1 || amountCents(price) > 9999999) throw Error('Escribe un precio válido con hasta dos decimales.');
      await api.saveProduct({ name: name.trim(), priceCents: amountCents(price), icon: 'box', trackStock: false, quickAccess: true }, { signal });
      if (current()) saved();
    }); }}>
      <Field label="Nombre del producto" required maxLength={80} value={name} onChange={e => setName(e.target.value)}/>
      <Field label="Precio en MXN" required inputMode="decimal" placeholder="0.00" value={price} onChange={e => setPrice(e.target.value)}/>
      <p>Este producto no lleva control de existencias.</p><BusyButton className="primary" busy={op.busy} verb="Guardando…">Guardar producto</BusyButton>
    </form>
  </Frame>;
}

function MerchantWorkspace({ api, user, snapshot, update, page = 'caja', id, logout, logoutError, logoutBusy }) {
  useEffect(() => { document.title = (merchantTitles[page] || 'Caja') + ' · CoBo'; }, [page]);
  const [products, setProducts] = useState(null); const [categories, setCategories] = useState([]); const [cart, setCart] = useState({});
  const [revision, setRevision] = useState(0); const [sale, setSale] = useState(null); const [report, setReport] = useState(null); const [period, setPeriod] = useState('day');
  const [pending, setPending] = useState(() => readOwned(user.id, 'pending')); const [review, setReview] = useState(null); const [now, setNow] = useState(Date.now());
  const [catalogBusy, setCatalogBusy] = useState(true); const [readBusy, setReadBusy] = useState(false); const [readRevision, setReadRevision] = useState(0); const [reportPeriod, setReportPeriod] = useState('day');
  const [online, setOnline] = useState(navigator.onLine); const [loadError, setLoadError] = useState(''); const op = useOperation();
  const open = (route, direction = 'forward') => go('merchant/' + route, direction); const business = snapshot.merchant.businessName;
  const enabled = canCharge(snapshot) && online; const mode = snapshot.capabilities?.providerEnvironment || 'unconfigured';
  useEffect(() => { const change = () => setOnline(navigator.onLine); window.addEventListener('online', change); window.addEventListener('offline', change); return () => { window.removeEventListener('online', change); window.removeEventListener('offline', change); }; }, []);
  useEffect(() => {
    const controller = new AbortController(); const options = { signal: controller.signal }; setLoadError(''); setCatalogBusy(true);
    (async () => {
      const [all, cats, me] = await Promise.all([allPages(api.listProducts, 'products', options), allPages(api.listCategories, 'categories', options), api.getMerchant(options)]);
      if (!controller.signal.aborted) { setProducts(catalogProducts(all)); setCategories(cats); update(me); }
    })().catch(e => { if (!controller.signal.aborted) setLoadError(errorText(e)); }).finally(() => { if (!controller.signal.aborted) setCatalogBusy(false); });
    return () => controller.abort();
  }, [api, revision]);
  useEffect(() => {
    op.cancel(); setReview(null);
  }, [page, id]);
  useEffect(() => {
    const resume = () => { if (!document.hidden) setRevision(n => n + 1); };
    window.addEventListener('focus', resume);
    return () => window.removeEventListener('focus', resume);
  }, []);
  useEffect(() => {
    setReadBusy(true); op.setError('');
    const controller = new AbortController(); let timer;
    const read = async () => {
      if (document.hidden) { if (page === 'venta') timer = setTimeout(read, 4000); return; }
      try {
        if (['venta', 'recibo'].includes(page) && id) { const result = await api.getSale({ saleId: id }, { signal: controller.signal }); if (!controller.signal.aborted) { setSale(result.sale); setNow(Date.now()); } }
        else if (page === 'ventas') { const date = new Date(); const localDate = [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-'); const result = await api.salesReport({ period: { kind: period, date: localDate, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }, includeSummary: true }, { signal: controller.signal }); if (!controller.signal.aborted) { setReport(result); setReportPeriod(period); } }
      } catch (e) { if (!controller.signal.aborted) op.setError(errorText(e)); }
      if (!controller.signal.aborted) setReadBusy(false);
      if (!controller.signal.aborted && page === 'venta') timer = setTimeout(read, 4000);
    };
    read(); const clock = setInterval(() => setNow(Date.now()), 1000);
    return () => { controller.abort(); clearTimeout(timer); clearInterval(clock); };
  }, [page, id, period, readRevision]);
  const items = (products || []).filter(p => cart[p.id] > 0); const total = items.reduce((sum, p) => sum + p.priceCents * cart[p.id], 0);
  const stale = items.some(p => p.trackStock && cart[p.id] > (p.stockQuantity ?? 0));
  function prepare(request, amount) { if (!enabled || pending) return; try { setReview({ request: checkedCharge(request, amount), amount }); } catch (e) { op.setError(errorText(e)); } }
  function submit(retry = false) {
    op.run(async (signal, current) => {
      const request = retry ? pending : review?.request;
      if (!request) return;
      if (!retry && !enabled) throw Error('Los cobros no están habilitados.');
      setPending(request);
      try {
        const result = await submitOwnedCharge(api, user.id, request, { signal });
        if (current()) { setPending(null); setCart({}); setSale(result.sale); open('venta/' + result.sale.id); }
      } finally { if (current()) { setPending(readOwned(user.id, 'pending')); setReview(null); } }
    });
  }
  const catalogPage = !page || page === 'caja' || page === 'inventario';
  if (page === 'producto') return <NewProduct api={api} cancel={() => open('caja', 'back')} saved={() => { setRevision(n => n + 1); open('caja'); }}/>;
  return <><Header title={{ rapido: 'Cobro rápido', ventas: 'Ventas', perfil: 'Mi cuenta', inventario: 'Inventario', venta: 'Cobro', recibo: 'Comprobante' }[page] || 'Caja'} mode={mode} initial={snapshot.merchant.fullName?.[0]} profile={() => open('perfil')} back={page && !['caja', 'rapido', 'ventas'].includes(page) ? () => open('caja', 'back') : null}/>
    <main className="app-main" tabIndex={-1}>{!online && <p className="notice">Sin conexión. Reconéctate para consultar tu cuenta.</p>}{(op.error || loadError || logoutError) && <div className="error" role="alert">{op.error || loadError || logoutError}<button className="text-button" onClick={() => { setRevision(n => n + 1); setReadRevision(n => n + 1); }}>Reintentar consulta</button></div>}
      {page === 'perfil' ? <Settings api={api} snapshot={snapshot} update={update} logout={logout} logoutBusy={logoutBusy}/> : catalogPage ? <>
        {pending && <div className="notice"><p>Hay una solicitud pendiente de revisión. Retoma el mismo cobro antes de crear otro.</p><BusyButton className="secondary" busy={op.busy} verb="Consultando cobro…" disabled={!online} onClick={() => submit(true)}>Retomar cobro original</BusyButton></div>}
        {!products ? catalogBusy && <LoadingState label="Consultando tus productos…"/> : products.length > 0 && <Catalog refreshing={catalogBusy} merchant ownerId={user.id} products={products} categories={categories} cart={cart} adjust={(productId, change, max) => setCart(old => ({ ...old, [productId]: Math.max(0, Math.min(max, (old[productId] || 0) + change)) }))} firstName={snapshot.merchant.fullName?.split(' ')[0]} business={business} local={false} inventory={page === 'inventario'} manage={() => open('inventario')}/>}
        {products?.length === 0 && <div className="content"><p>Tu caja está en blanco. Aquí solo aparecerán los productos de tu cuenta.</p><button className="secondary" onClick={() => open('store')}>Traer productos de Shopify</button><button className="text-button" onClick={() => open('rapido')}>Cobro rápido</button></div>}
        {products && <div className="content"><button className="text-button" onClick={() => open('producto')}>Agregar producto</button></div>}
      </> : page === 'rapido' ? <><Keypad busy={op.busy} merchant business={business} maxCents={9999999} local={false} disabled={!enabled || op.busy || Boolean(pending)} submit={prepare}/>{!enabled && <p className="notice">Los cobros todavía no están disponibles. <button className="text-button" onClick={() => open('perfil')}>Revisar activación en Ajustes</button></p>}</>
      : page === 'ventas' ? (report || readBusy) && <Sales refreshing={readBusy} merchant local={false} report={report} period={report ? reportPeriod : period} setPeriod={setPeriod} open={s => open((s.status === 'paid' ? 'recibo/' : 'venta/') + s.id)}/>
      : ['venta', 'recibo'].includes(page) ? (!sale || sale.id !== id) ? readBusy && <LoadingState label="Consultando tu cobro…"/> : page === 'recibo' ? <Receipt sale={sale} business={business} mode={mode}/> : <Charge refreshing={readBusy} sale={sale} business={business} mode={mode} local={false} canSimulate={false} now={now} busy={op.busy} receipt={() => open('recibo/' + id)} finish={() => { setRevision(n => n + 1); open('caja'); }} refresh={() => setReadRevision(n => n + 1)}/> : <button className="primary" onClick={() => open('caja')}>Volver a Caja</button>}
    </main>
    {catalogPage && items.length > 0 && <div className="cart-footer">{!enabled && <p>Para cobrar, <button className="text-button" onClick={() => open('perfil')}>revisa la activación en Ajustes</button>.</p>}<button className="primary" disabled={!enabled || stale || op.busy || Boolean(pending)} onClick={() => prepare({ kind: 'itemized', items: items.map(p => ({ productId: p.id, quantity: cart[p.id] })) }, total)}>Cobrar · {money(total)}</button><button className="secondary" onClick={() => setCart({})}>Cancelar compra</button></div>}
    {!['venta', 'recibo', 'perfil'].includes(page) && !(catalogPage && items.length > 0) && <Nav page={page || 'caja'} open={open}/>}
    {review && <Review review={review} business={business} mode={mode} busy={op.busy} cancel={() => setReview(null)} submit={() => submit(false)}/>}
  </>;
}

function Review({ review, business, mode, busy, cancel, submit }) {
  const dialog = useRef(null); useEffect(() => { const node = dialog.current; node.showModal(); return () => node.close(); }, []);
  return <dialog className="sheet" ref={dialog} aria-labelledby="merchant-review" onCancel={e => { e.preventDefault(); if (!busy) cancel(); }}><h2 id="merchant-review">Revisar cobro</h2><strong className="review-total">{money(review.amount)} MXN</strong><p>{mode === 'production' ? 'Cobro real a ' : 'Cobro de prueba a '}{business}.</p><BusyButton className="primary" busy={busy} verb="Creando código…" onClick={submit}>Generar QR</BusyButton><button className="secondary" disabled={busy} onClick={cancel}>Volver</button></dialog>;
}
