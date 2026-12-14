import { resetPage } from '../../lib/auth-pages.mjs';
import { resetPassword } from '../../lib/reset.mjs';
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export function GET() { return resetPage(); }
export function POST(request) { return resetPassword(request); }
