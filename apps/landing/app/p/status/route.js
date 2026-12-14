import { resolvePayment } from '../../../lib/payment-resolve.mjs';
import { privateHeaders } from '../../../lib/auth-pages.mjs';
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export function POST(request) { return resolvePayment(request); }
export function GET() { return new Response(null, { status: 405, headers: privateHeaders }); }
