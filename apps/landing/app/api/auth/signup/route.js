import { signUp } from '../../../../lib/bff-auth.mjs';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export function POST(request) {
  return signUp(request);
}
