import { proxyPhotoDownload } from '../../../../lib/bff-photos.mjs';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(request, context) {
  const { path } = await context.params;
  return proxyPhotoDownload(request, { path });
}
