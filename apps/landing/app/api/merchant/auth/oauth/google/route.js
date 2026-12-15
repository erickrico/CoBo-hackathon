import { merchantAuth } from '../../../../../../lib/merchant-bff.mjs';
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export function GET(request) { return merchantAuth(request, 'google'); }
