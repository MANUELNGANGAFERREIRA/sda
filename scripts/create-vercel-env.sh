#!/usr/bin/env bash
set -euo pipefail

if [[ ! -f .env ]]; then
  echo "ERRO: executa este script dentro da pasta sda original, onde existe .env." >&2
  exit 1
fi
if [[ ! -f firebase-service-account.json ]]; then
  echo "ERRO: firebase-service-account.json não encontrado nesta pasta." >&2
  exit 1
fi
if [[ -z "${1:-}" || "$1" != https://* ]]; then
  echo "Uso: bash scripts/create-vercel-env.sh https://rotacarta.com (depois de configurar o domínio)" >&2
  exit 1
fi

DOMAIN="${1%/}"
cp .env .env.vercel

# Remove as versões antigas destas chaves para não deixar entradas duplicadas.
for key in PUBLIC_URL TRUST_PROXY PORT FIREBASE_SERVICE_ACCOUNT_FILE FIREBASE_SERVICE_ACCOUNT_JSON GOOGLE_APPLICATION_CREDENTIALS ADMIN_PASSWORD GEMINI_MODEL GROQ_MODEL RESEND_API_KEY RESEND_FROM RESEND_API_URL BREVO_FROM_NAME MCX_VERIFIER_URL TRUSTED_SIGNER_SHA256 MAX_FILE_BYTES SIGNER_EMAIL SIGNER_ORG_HINT MAX_SIGNATURE_DELAY_SECONDS FUTURE_TOLERANCE_SECONDS MAX_AGE_DAYS REPLAY_TTL_SECONDS ALLOWED_ORIGIN; do
  sed -i "/^${key}=/d" .env.vercel
done

FIREBASE_JSON_B64="$(base64 < firebase-service-account.json | tr -d '\r\n')"
printf 'PUBLIC_URL=%s\nTRUST_PROXY=1\nPORT=3000\n' "$DOMAIN" >> .env.vercel
printf 'FIREBASE_SERVICE_ACCOUNT_JSON=%s\n' "$FIREBASE_JSON_B64" >> .env.vercel
cat >> .env.vercel <<'EOF'
GOOGLE_APPLICATION_CREDENTIALS=
ADMIN_PASSWORD=
GEMINI_MODEL=gemini-3.8-flash
GROQ_MODEL=qwen/qwen3.8-27b
BREVO_FROM_NAME=RotaCarta
MCX_VERIFIER_URL=
TRUSTED_SIGNER_SHA256=
MAX_FILE_BYTES=3145728
SIGNER_EMAIL=noreply@mcxexpress.co.ao
SIGNER_ORG_HINT=EMIS
MAX_SIGNATURE_DELAY_SECONDS=180
FUTURE_TOLERANCE_SECONDS=300
MAX_AGE_DAYS=0
REPLAY_TTL_SECONDS=7776000
ALLOWED_ORIGIN=
EOF

echo "Criado .env.vercel. O rate limiting partilhado utiliza o Firestore; não é necessário Upstash."
echo "Confirma que PUBLIC_URL corresponde ao domínio Vercel real."
echo "Não publiques nem envies .env.vercel para o GitHub."
