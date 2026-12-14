import { authPage } from '../../../lib/auth-pages.mjs';
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
// ASWebAuthenticationSession catches this exact HTTPS URL on iOS 17.4+.
// A browser fallback must never exchange codes or bounce to a custom scheme.
export function GET() { return authPage('callback'); }
