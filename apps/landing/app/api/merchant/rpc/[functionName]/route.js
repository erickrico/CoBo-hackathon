import { merchantRpc } from "../../../../../lib/merchant-bff.mjs";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export async function POST(request, context) {
  const { functionName } = await context.params;
  return merchantRpc(request, functionName);
}
