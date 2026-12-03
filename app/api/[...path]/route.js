import { dispatchLegacy } from '@/lib/server/bridge';
export const runtime = 'nodejs';
export const maxDuration = 60;
export const dynamic = 'force-dynamic';
async function handler(request, context) {
  const pathname = new URL(request.url).pathname;
  return dispatchLegacy(request, pathname);
}
export { handler as GET, handler as POST, handler as PUT, handler as PATCH, handler as DELETE };
