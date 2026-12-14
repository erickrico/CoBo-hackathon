import { proxyPhotoUpload } from '../../../../lib/bff-photos.mjs';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export function POST(request) {
  return proxyPhotoUpload(request);
}
