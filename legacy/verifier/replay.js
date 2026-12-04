const crypto = require('crypto');

const memoryRegistry = new Map();

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function buildTransactionFingerprint(parts) {
  const material = [
    parts.payerNib || '',
    parts.transactionNumber || '',
    parts.operationIso || '',
    parts.total === null || parts.total === undefined ? '' : Number(parts.total).toFixed(2),
    parts.operation || ''
  ].join('|');
  return sha256Hex(material);
}

function createMemoryStore() {
  return {
    kind: 'memory',
    persistent: false,
    async lookup(key) { return memoryRegistry.get(key) || null; },
    async claim(key, value) {
      if (memoryRegistry.has(key)) return { created: false, existing: memoryRegistry.get(key) };
      memoryRegistry.set(key, value);
      return { created: true, existing: null };
    },
    async release(key) { memoryRegistry.delete(key); }
  };
}

function createFirestoreStore(store) {
  return {
    kind: 'firestore',
    persistent: true,
    async lookup(key) { return store.lookupReplay(key); },
    async claim(key, value) { return store.claimReplay(key, { paymentId: 'verifier', paymentAt: value }); },
    async release(key) { await store.del('references', key); }
  };
}

async function evaluateReplay(config, identifiers, options, persistentStore) {
  const store = persistentStore ? createFirestoreStore(persistentStore) : createMemoryStore();
  const outcome = {
    store: store.kind,
    persistent: store.persistent,
    registered: false,
    duplicate: false,
    duplicateBy: null,
    firstSeenAt: null,
    error: null
  };

  const entries = [
    { by: 'ficheiro', key: 'file:' + identifiers.fileHash },
    { by: 'transação', key: identifiers.transactionKey ? 'tx:' + identifiers.transactionKey : null }
  ].filter((entry) => entry.key);

  const claimed = [];
  try {
    if (options.dryRun) {
      for (const entry of entries) {
        const existing = await store.lookup(entry.key);
        if (existing && !outcome.duplicate) {
          outcome.duplicate = true;
          outcome.duplicateBy = entry.by;
          outcome.firstSeenAt = existing.paymentAt || existing;
        }
      }
      return outcome;
    }

    const stamp = new Date().toISOString();
    for (const entry of entries) {
      const claim = await store.claim(entry.key, stamp);
      if (!claim.created) {
        outcome.duplicate = true;
        outcome.duplicateBy = entry.by;
        outcome.firstSeenAt = claim.existing?.paymentAt || claim.existing;
        await Promise.all(claimed.map(key => store.release(key).catch(() => {})));
        break;
      }
      claimed.push(entry.key);
    }
    outcome.registered = !outcome.duplicate;
  } catch (error) {
    await Promise.all(claimed.map(key => store.release(key).catch(() => {})));
    outcome.error = error.message;
  }
  return outcome;
}

module.exports = { evaluateReplay, buildTransactionFingerprint, sha256Hex };
