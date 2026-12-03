import security from '../../legacy/lib/security.js';
import storeModule from '../../legacy/lib/store.js';
import createAuth from '../../legacy/lib/auth.js';
import createBilling from '../../legacy/lib/billing.js';
import createSchoolData from '../../legacy/lib/schooldata.js';
import createAds from '../../legacy/lib/ads.js';
import ai from '../../legacy/ai.js';

const globalForSda = globalThis;

function buildRuntime() {
  const store = storeModule.createStore();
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
  if (!globalForSda.__autopraticoRuntime) globalForSda.__autopraticoRuntime = buildRuntime();
  return globalForSda.__autopraticoRuntime;
}
