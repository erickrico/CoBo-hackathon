import { formatMXN, payableNow } from './payment-state.mjs';

const byId = (id) => document.getElementById(id);
let current = null;
let deadline = 0;
let busy = false;
let stopped = false;
let controller;
let nextRead = 0;
const token = location.pathname.split('/')[2];
const messages = {
  payable: ['Paga a tu comercio', 'Escanea el QR o descárgalo para pagar.'],
  paid: ['Pago recibido', 'El pago fue confirmado. No necesitas volver a pagar.'],
  expired: ['Este cobro venció', 'Pide al comercio un nuevo enlace para continuar.'],
  unavailable: ['Cobro no disponible', 'Consulta con el comercio antes de intentar pagar.'],
  error: ['No pudimos consultar el cobro', 'Revisa tu conexión y vuelve a consultar. No pagues de nuevo si ya confirmaste en tu banco.'],
};
function removeQR() {
  byId('payable').hidden = true;
  byId('qr').removeAttribute('src');
}
function render(state, data = null) {
  const showQR = state === 'payable' && payableNow(data, Date.now()) && performance.now() < deadline;
  if (!showQR) removeQR();
  current = data;
  const copy = messages[state] || messages.error;
  byId('heading').textContent = copy[0];
  byId('status').textContent = copy[1];
  byId('retry').hidden = state !== 'error';
  byId('details').hidden = !data || !['payable', 'paid'].includes(state);
  if (data && ['payable', 'paid'].includes(state)) {
    byId('merchant').textContent = data.merchantName;
    byId('amount').textContent = formatMXN(data.amountMinor);
  }
  if (showQR) {
    if (byId('qr').src !== data.qrImage) byId('qr').src = data.qrImage;
    byId('expiry').textContent = 'Vence el ' + new Intl.DateTimeFormat('es-MX', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(data.expiresAt));
    byId('payable').hidden = false;
  }
}
async function refresh() {
  if (busy || stopped || document.hidden || performance.now() < nextRead) return;
  busy = true;
  byId('retry').disabled = true;
  const started = performance.now();
  nextRead = started + 5000;
  controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch('/p/status', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }),
      cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal: controller.signal,
    });
    if (!response.ok) throw new Error('unavailable');
    const data = await response.json();
    if (document.hidden) return;
    deadline = started + Math.max(0, data.remainingMs || 0);
    const state = data.status === 'payable' && (!payableNow(data, Date.now()) || performance.now() >= deadline) ? 'expired' : data.status;
    if (!messages[state]) throw new Error('invalid');
    render(state, data);
    stopped = ['paid', 'expired', 'unavailable'].includes(state);
  } catch {
    if (!document.hidden) render('error');
  } finally {
    clearTimeout(timeout);
    busy = false;
    byId('retry').disabled = false;
  }
}
byId('retry').addEventListener('click', refresh);
byId('download').addEventListener('click', () => {
  if (!payableNow(current, Date.now()) || performance.now() >= deadline) { render('expired'); stopped = true; return; }
  const link = document.createElement('a');
  link.href = current.qrImage;
  link.download = 'cobo-qr.png';
  document.body.append(link);
  link.click();
  link.remove();
});
setInterval(() => {
  if (document.hidden) return;
  if (current?.status === 'payable' && (!payableNow(current, Date.now()) || performance.now() >= deadline)) {
    render('expired'); stopped = true;
  }
}, 250);
setInterval(refresh, 5000);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { controller?.abort(); removeQR(); current = null; }
  else if (!stopped) refresh();
});
addEventListener('pagehide', () => { controller?.abort(); removeQR(); current = null; });
addEventListener('pageshow', (event) => { if (event.persisted) { stopped = false; refresh(); } });
refresh();
