import { proxyRpc } from '../../../../lib/bff-rpc.mjs';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(request, context) {
  const { functionName } = await context.params;
  return proxyRpc(request, { functionName });
}
