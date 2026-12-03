import { NextResponse } from 'next/server';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
export const runtime = 'nodejs';
export async function GET(request) {
  const html = await readFile(path.join(process.cwd(), 'public', 'legacy.html'), 'utf8');
  const origin = new URL(request.url).origin;
  const rendered = html.replaceAll('__SDA_OG_IMAGE__', `${origin}/assets/sda-logo.png`).replaceAll('__SDA_OG_URL__', origin);
  return new NextResponse(rendered, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin' } });
}
