import { resendEmail } from '../../../lib/resend.mjs';
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export function POST(request) { return resendEmail(request); }
