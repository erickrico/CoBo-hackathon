import { authPage } from '../../lib/auth-pages.mjs';
import { confirmEmail } from '../../lib/confirm.mjs';
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export function GET() { return authPage('confirm'); }
export function POST(request) { return confirmEmail(request); }
