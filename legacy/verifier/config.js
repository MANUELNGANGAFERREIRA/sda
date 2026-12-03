const DEFAULT_TRUSTED_SIGNER_SHA256 = [
  'D8A462D4908F664D74DD5916B4D8FA863D35CC1D973372826EC1D16408A94B11'
];

const KNOWN_BANK_CODES = {
  '0006': 'BFA',
  '0040': 'BAI'
};

const BANK_TEXT_HINTS = [
  { code: '0006', name: 'BFA', pattern: /\bBFA\b/i },
  { code: '0040', name: 'BAI', pattern: /BAIDIRECTO|BAI\.\s*Confian[çc]a/i }
];

const KNOWN_OPERATIONS = ['Transferência Express', 'Transferência Bancária'];

function splitList(value) {
  return String(value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function normalizeFingerprint(value) {
  return String(value || '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();
}

function loadVerifierConfig(env) {
  const source = env || process.env;
  const pins = splitList(source.TRUSTED_SIGNER_SHA256).map(normalizeFingerprint);
  return {
    maxFileBytes: Number(source.MAX_FILE_BYTES) || 3 * 1024 * 1024,
    trustedSignerSha256: pins.length ? pins : DEFAULT_TRUSTED_SIGNER_SHA256.map(normalizeFingerprint),
    signerEmail: source.SIGNER_EMAIL || 'noreply@mcxexpress.co.ao',
    signerOrganizationHint: source.SIGNER_ORG_HINT || 'EMIS',
    maxSignatureDelaySeconds: Number(source.MAX_SIGNATURE_DELAY_SECONDS) || 180,
    futureToleranceSeconds: Number(source.FUTURE_TOLERANCE_SECONDS) || 300,
    maxAgeDays: Number(source.MAX_AGE_DAYS) || 0,
    replayTtlSeconds: Number(source.REPLAY_TTL_SECONDS) || 60 * 60 * 24 * 90,
    upstashUrl: source.UPSTASH_REDIS_REST_URL || '',
    upstashToken: source.UPSTASH_REDIS_REST_TOKEN || '',
    allowedOrigin: source.ALLOWED_ORIGIN || '*',
    knownBankCodes: KNOWN_BANK_CODES,
    bankTextHints: BANK_TEXT_HINTS,
    knownOperations: KNOWN_OPERATIONS
  };
}

module.exports = { loadVerifierConfig, normalizeFingerprint };
