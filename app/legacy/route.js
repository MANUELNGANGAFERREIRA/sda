import { NextResponse } from 'next/server';
import { getCloudflareContext } from '@opennextjs/cloudflare';
export const runtime = 'nodejs';

async function readLegacyHtml(request) {
  // Workers do not have a deploy-time filesystem. Read the static asset from
  // the binding first so the Worker path never evaluates fs or process.cwd().
  try {
    const { env } = await getCloudflareContext({ async: true });
    if (env.ASSETS) {
      const response = await env.ASSETS.fetch(new URL('/legacy.html', request.url));
      if (response.ok) return await response.text();
    }
  } catch {
    // On Vercel and local Node there is no Cloudflare request context.
  }

  // Keep Vercel and local Node support without pulling filesystem APIs into
  // the Cloudflare execution path.
  const [{ readFile }, path] = await Promise.all([
    import('node:fs/promises'),
    import('node:path')
  ]);
  return readFile(path.join(process.cwd(), 'public', 'legacy.html'), 'utf8');
}

export async function GET(request) {
  const html = await readLegacyHtml(request);
  const canonicalOrigin = 'https://rotacarta.com';
  const pathname = new URL(request.url).pathname;
  const canonicalPath = pathname === '/legacy' ? '/' : pathname;
  const canonicalUrl = new URL(canonicalPath, canonicalOrigin).href;
  const rendered = html
    .replace('<link rel="canonical" href="https://rotacarta.com/">', `<link rel="canonical" href="${canonicalUrl}">`)
    .replace('<meta property="og:url" content="https://rotacarta.com/">', `<meta property="og:url" content="${canonicalUrl}">`);
  return new NextResponse(rendered, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'SAMEORIGIN', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin' } });
}
