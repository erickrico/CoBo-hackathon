import { confirmEmailChange, emailChangePage } from '../../lib/email-change.mjs';
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export function GET() { return emailChangePage(); }
export function POST(request) { return confirmEmailChange(request); }
