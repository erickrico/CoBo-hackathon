import { paymentPage } from '../../../lib/payment-page.mjs';
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export function GET() { return paymentPage(); }
