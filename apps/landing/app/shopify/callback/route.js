import { shopifyCallbackPage } from '../../../lib/auth-pages.mjs';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export function GET() { return shopifyCallbackPage(); }
