export function formatMXN(minor) {
  if (!Number.isSafeInteger(minor) || minor <= 0) throw new TypeError('Invalid amount');
  // Integer division preserves centavos even for values near Number.MAX_SAFE_INTEGER.
  const integer = BigInt(minor);
  return '$' + (integer / 100n).toLocaleString('es-MX') + '.' + String(integer % 100n).padStart(2, '0');
}
export function payableNow(data, now) {
  return data?.status === 'payable' && Number.isSafeInteger(data.amountMinor) && data.amountMinor > 0 &&
    typeof data.merchantName === 'string' && data.merchantName.length > 0 &&
    Number.isFinite(Date.parse(data.expiresAt)) && Date.parse(data.expiresAt) > now &&
    typeof data.qrImage === 'string' && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(data.qrImage);
}
