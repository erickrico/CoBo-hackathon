import { getEffectiveOrigin, coboError } from './bff-http.mjs';
import { getSession, signIn, signUp, logout, startGoogleOAuth, handleWebOAuthCallback } from './bff-auth.mjs';
import { proxyRpc } from './bff-rpc.mjs';

export const MERCHANT_COOKIE_NAMES = Object.freeze({
  access: 'cobo_merchant_access', refresh: 'cobo_merchant_refresh', oauth: 'cobo_merchant_oauth',
});

// No legacy key, cookie or application fallback: these represent different tenants/projects.
export function merchantDependencies(request) {
  return {
    anonKey: process.env.COBO_MERCHANT_AUTH_ANON_KEY || '',
    apiUrl: 'https://api.volcano.dev',
    applicationBaseUrl: process.env.COBO_MERCHANT_APPLICATION_BASE_URL || '',
    cookieNames: MERCHANT_COOKIE_NAMES,
    callbackUrl: `${getEffectiveOrigin(request)}/auth/merchant-callback`,
    dashboardPath: '/app/#merchant',
  };
}

const handlers = { session: getSession, signin: signIn, signup: signUp, logout, google: startGoogleOAuth, callback: handleWebOAuthCallback };
export function merchantAuth(request, action) {
  const handler = Object.hasOwn(handlers, action) ? handlers[action] : null;
  if (!handler) return coboError(404, 'NOT_FOUND', 'Unknown authentication operation');
  return handler(request, merchantDependencies(request));
}

export function merchantRpc(request, functionName) {
  const deps = merchantDependencies(request);
  // Auth cannot substitute for an unconfigured application API.
  if (!deps.applicationBaseUrl) return coboError(503, 'UNAVAILABLE', 'Merchant application is not configured');
  return proxyRpc(request, { ...deps, functionName, merchantWeb: true });
}
