import { signIn } from '../../../../lib/bff-auth.mjs';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export function POST(request) {
  return signIn(request);
}
