export const dynamic = 'force-static';
export function GET() {
  return Response.json({ webcredentials: { apps: ['8V8Z9ZQ725.mx.cobo.app', '8V8Z9ZQ725.mx.cobo.review'] } }, {
    headers: { 'Cache-Control': 'public, max-age=3600', 'X-Content-Type-Options': 'nosniff' },
  });
}
