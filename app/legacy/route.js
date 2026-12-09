import { NextResponse } from 'next/server';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { getCloudflareContext } from '@opennextjs/cloudflare';
export const runtime = 'nodejs';

async function readLegacyHtml(request) {
  try {
    return await readFile(path.join(process.cwd(), 'public', 'legacy.html'), 'utf8');
  } catch (fileError) {
    // Cloudflare serves public assets through the ASSETS binding. Keep the
    // filesystem path first for Vercel and local Node deployments.
    try {
      const { env } = await getCloudflareContext({ async: true });
      if (!env.ASSETS) throw fileError;
      const response = await env.ASSETS.fetch(new URL('/legacy.html', request.url));
      if (!response.ok) throw fileError;
      return await response.text();
    } catch {
      throw fileError;
    }
  }
}

export async function GET(request) {
  const html = await readLegacyHtml(request);
  const origin = new URL(request.url).origin;
  const rendered = html.replaceAll('__SDA_OG_IMAGE__', `${origin}/assets/sda-logo.png`).replaceAll('__SDA_OG_URL__', origin);
  return new NextResponse(rendered, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'SAMEORIGIN', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin' } });
}
