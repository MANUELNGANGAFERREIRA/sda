import security from '../../legacy/lib/security.js';
import storeModule from '../../legacy/lib/store.js';
import createAuth from '../../legacy/lib/auth.js';
import createBilling from '../../legacy/lib/billing.js';
import createSchoolData from '../../legacy/lib/schooldata.js';
import createAds from '../../legacy/lib/ads.js';
import ai from '../../legacy/ai.js';
import { getCloudflareContext } from '@opennextjs/cloudflare';

const globalForSda = globalThis;

async function buildRuntime() {
  let cloudflareEnv = null;
  try {
    // The synchronous accessor only succeeds inside an active Worker request.
    // Do not initialize Wrangler's local proxy here: ordinary Node/Vercel
    // deployments must continue to select the Firebase Admin backend.
    cloudflareEnv = getCloudflareContext().env;
  } catch {
    // Vercel and plain Node.js have no Cloudflare request context.
  }
  const store = storeModule.createStore(cloudflareEnv ? { cloudflareEnv } : {});
  if (process.env.NODE_ENV === 'production' && store.kind !== 'firestore') {
    throw new Error('Firestore não configurado. O armazenamento local não é persistente em Vercel/serverless.');
  }
  const auth = createAuth(store);
  const billing = createBilling(store, auth);
  const schoolData = createSchoolData(store, auth, billing);
  const ads = createAds(store, auth);
  return { sec: security, store, auth, billing, schoolData, ads, ai };
}

export function getRuntime() {
  if (!globalForSda.__autopraticoRuntime) {
    const runtimePromise = buildRuntime();
    globalForSda.__autopraticoRuntime = runtimePromise;
    runtimePromise.catch(() => {
      if (globalForSda.__autopraticoRuntime === runtimePromise) globalForSda.__autopraticoRuntime = null;
    });
  }
  return globalForSda.__autopraticoRuntime;
}
