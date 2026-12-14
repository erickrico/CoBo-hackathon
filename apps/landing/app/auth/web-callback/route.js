import { handleWebOAuthCallback } from '../../../lib/bff-auth.mjs';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export function GET(request) {
  return handleWebOAuthCallback(request);
}
