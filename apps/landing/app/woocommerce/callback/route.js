import { privateHeaders, woocommerceCallbackPage } from '../../../lib/auth-pages.mjs';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export function GET(request) {
  // Drop Woo's result and attempt id before serving the inert page. Neither proves approval.
  if (new URL(request.url).search) {
    return new Response(null, { status: 303, headers: { ...privateHeaders, Location: '/woocommerce/callback' } });
  }
  return woocommerceCallbackPage();
}
