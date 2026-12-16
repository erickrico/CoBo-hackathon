// Only a public HTTPS installation and an optional WordPress subdirectory.
// The connector also checks DNS and pins the destination before using credentials.
export function normalizeWooStore(input) {
  if (typeof input !== 'string') return null;
  const value = input.trim();
  if (!value || value.length > 512 || /[\s\\@?#%\x00-\x1f\x7f]/.test(value)) return null;
  const parts = /^(?:https:\/\/)?([^/:]+)(?::443)?((?:\/[a-z0-9_-]+)*\/?)$/i.exec(value);
  if (!parts) return null;
  let hostname;
  try { hostname = new URL('https://' + parts[1]).hostname; } catch { return null; }
  const labels = hostname.split('.');
  if (hostname.length > 253 || labels.length < 2 || !/^[a-z]/.test(labels.at(-1)) ||
      ['local', 'localhost', 'internal', 'home', 'lan'].includes(labels.at(-1)) ||
      !labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
  return 'https://' + hostname + parts[2].replace(/\/$/, '');
}

// Only a trusted upstream may choose the key delivery endpoint. The browser returns
// to the web app, independently of the native app's associated-domain callback.
export const webWooReturn = 'https://www.cobo.run/woocommerce/callback';
export function wooWebAuthorization(result, storeUrl) {
  try {
    const link = new URL(result.authorizeUrl);
    const params = link.searchParams;
    if (!storeUrl || !link.href.startsWith(storeUrl + '/wc-auth/v1/authorize?') ||
        link.username || link.password || link.hash || link.protocol !== 'https:' ||
        ['user_id', 'scope', 'callback_url', 'return_url'].some(name => params.getAll(name).length !== 1 || !params.get(name)) ||
        params.get('scope') !== 'read_write') return null;
    const keys = new URL(params.get('callback_url'));
    if (keys.protocol !== 'https:' || keys.href !== keys.origin + '/auth/keys' ||
        params.get('return_url') !== keys.origin + '/auth/return') return null;
    params.set('return_url', webWooReturn);
    return { authorizeUrl: link.href, callbackUrl: webWooReturn };
  } catch { return null; }
}
