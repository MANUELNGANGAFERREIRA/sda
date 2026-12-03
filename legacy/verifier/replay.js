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

async function callUpstash(config, commandArray) {
  const response = await fetch(config.upstashUrl, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + config.upstashToken,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(commandArray)
  });
  if (!response.ok) {
    throw new Error('Upstash respondeu com HTTP ' + response.status);
  }
  const payload = await response.json();
  return payload.result;
}

function createMemoryStore() {
  return {
    kind: 'memory',
    async lookup(key) {
      return memoryRegistry.get(key) || null;
    },
    async claim(key, value) {
      if (memoryRegistry.has(key)) {
        return { created: false, existing: memoryRegistry.get(key) };
      }
      memoryRegistry.set(key, value);
      return { created: true, existing: null };
    }
  };
}

function createUpstashStore(config) {
  return {
    kind: 'upstash-redis',
    async lookup(key) {
      return callUpstash(config, ['GET', key]);
    },
    async claim(key, value) {
      const result = await callUpstash(config, ['SET', key, value, 'NX', 'EX', String(config.replayTtlSeconds)]);
      if (result === 'OK') {
        return { created: true, existing: null };
      }
      const existing = await callUpstash(config, ['GET', key]);
      return { created: false, existing };
    }
  };
}

function selectReplayStore(config) {
  if (config.upstashUrl && config.upstashToken) {
    return createUpstashStore(config);
  }
  return createMemoryStore();
}

async function evaluateReplay(config, identifiers, options) {
  const store = selectReplayStore(config);
  const outcome = {
    store: store.kind,
    persistent: store.kind !== 'memory',
    registered: false,
    duplicate: false,
    duplicateBy: null,
    firstSeenAt: null,
    error: null
  };

  const entries = [
    { by: 'ficheiro', key: 'mcx:file:' + identifiers.fileHash },
    { by: 'transação', key: identifiers.transactionKey ? 'mcx:tx:' + identifiers.transactionKey : null }
  ].filter((entry) => entry.key);

  try {
    if (options.dryRun) {
      for (let index = 0; index < entries.length; index += 1) {
        const existing = await store.lookup(entries[index].key);
        if (existing && !outcome.duplicate) {
          outcome.duplicate = true;
          outcome.duplicateBy = entries[index].by;
          outcome.firstSeenAt = existing;
        }
      }
      return outcome;
    }

    const stamp = new Date().toISOString();
    for (let index = 0; index < entries.length; index += 1) {
      const claim = await store.claim(entries[index].key, stamp);
      if (!claim.created && !outcome.duplicate) {
        outcome.duplicate = true;
        outcome.duplicateBy = entries[index].by;
        outcome.firstSeenAt = claim.existing;
      }
    }
    outcome.registered = !outcome.duplicate;
  } catch (error) {
    outcome.error = error.message;
  }
  return outcome;
}

module.exports = { evaluateReplay, buildTransactionFingerprint, sha256Hex };
