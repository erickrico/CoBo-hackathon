import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Emit the reviewed static document verbatim at build time.
export const dynamic = 'force-static';
export function GET() {
  return new Response(readFileSync(join(process.cwd(), 'index.html'), 'utf8'), {
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
}
