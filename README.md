
# RotaCarta — Next.js 16

Plataforma digital de gestão de escolas de condução em Angola. A interface HTML/CSS/JS existente foi preservada em `public/legacy.html` e `public/assets/`; as APIs são servidas por Route Handlers no Next.js App Router.

## requisitos e execução local

- Node.js 20.9+
- npm
- Firebase/Firestore configurado
- Variáveis em `.env.local`

```bash
cp .env.example .env.local
npm install
npm run dev
```

Abra `http://localhost:3000`. Para validar a compilação:

```bash
npm run build
npm start
```

## O que está dentro desta migração

- Interface existente e respectivos assets preservados durante a migração para Next.js.
- Rotas Next.js para APIs de autenticação, escola, aluno, administração, publicidade, faturação e leitura de pautas.
- Firebase Admin SDK no servidor; Firestore como armazenamento persistente.
- Leitura de pautas por Gemini e Groq.
- E-mails transaccionais via API REST do Brevo, exclusivamente no servidor.
- Verificação local de comprovativos e suporte opcional a verificador remoto.
- Limitação partilhada de tentativas nas operações sensíveis, armazenada no Firestore por transacções atómicas; não requer Upstash nem outro serviço adicional.
- Páginas iniciais de Termos, Privacidade e Cookies. Os campos de identificação legal ainda têm de ser preenchidos e revistos por jurista.

## Variáveis de ambiente

O `.env.example` enumera as variáveis lidas pelo backend web, incluindo os parâmetros opcionais do verificador. O `.env` original não é incluído por segurança.

O projecto original contém estes valores/configurações não secretos confirmados:
- `FIREBASE_PROJECT_ID=sistemaalertas-900d9`
- `FIRESTORE_PREFIX=sda_`
- `BREVO_FROM_NAME=RotaCarta`
- `PUBLIC_URL=http://localhost:3000` (em produção, configurar para `https://rotacarta.com` depois de confirmar o domínio)
- `TRUST_PROXY=0` (na Vercel deve ser `1`)

As chaves `GEMINI_API_KEY`, `GROQ_API_KEY`, `BREVO_API_KEY`, `ADMIN_PASSWORD_HASH` e a conta de serviço Firebase são lidas do `.env` original, mas não são copiadas para este ZIP.

Configure no servidor (Vercel e `.env.local`) as variáveis `BREVO_API_KEY`, `BREVO_FROM_EMAIL` e `BREVO_FROM_NAME=RotaCarta`. O endereço remetente deve estar verificado no Brevo; mantenha o endereço actual e altere apenas o nome de apresentação. O envio usa `https://api.brevo.com/v3/smtp/email`; envios múltiplos são pedidos individuais com pausa e limite por execução. Falhas de avisos são guardadas no Firestore para reenvio. Nunca use prefixo `NEXT_PUBLIC_` nestas credenciais.

### Gerar `.env.vercel` com os valores do projecto original

Este script deve ser executado dentro da pasta do projecto original que contém `.env` e `firebase-service-account.json`. Copie o script `scripts/create-vercel-env.sh` para essa pasta. Depois de confirmar que o domínio personalizado está associado à Vercel, pode gerar as variáveis com:

```bash
bash scripts/create-vercel-env.sh https://rotacarta.com
```

Ele preserva as variáveis originais, remove a referência ao ficheiro Firebase e converte a conta de serviço em Base64 para `FIREBASE_SERVICE_ACCOUNT_JSON`. O ficheiro fica pronto para importar na Vercel; não precisa de variáveis Upstash. Não envie `.env.vercel` para GitHub.

## Firebase

A aplicação usa Firebase Admin SDK no servidor. O `FIREBASE_SERVICE_ACCOUNT_JSON` aceita JSON ou Base64 de JSON; o script `create-vercel-env.sh` gera Base64 numa única linha para evitar truncagem ao copiar para a Vercel. `FIREBASE_PROJECT_ID` deve corresponder ao `project_id` da conta de serviço. Se os logs indicarem credenciais incompletas, substitua a variável na Vercel pelo valor completo de `FIREBASE_SERVICE_ACCOUNT_JSON` do `.env.vercel`, em Production e Preview, e faça novo Redeploy. `firestore.rules` nega acesso directo a clientes; o Admin SDK ignora essas regras. Publique as regras com Firebase CLI, a partir da pasta que contém `firebase.json`:

```bash
npx firebase-tools deploy --only firestore:rules
```

O projecto não deve usar o armazenamento local em produção. Se não encontrar credenciais Firebase, o runtime de produção recusa iniciar.

## Protecção contra força bruta sem Upstash

As operações sensíveis usam um contador partilhado no Firestore, com transacções atómicas, para que as tentativas sejam contabilizadas entre instâncias serverless. Os limites por IP são: login (30 por 15 minutos), registo (10 por hora), recuperação de palavra-passe (10 por hora), redefinição (15 por hora) e OCR (8 por minuto). O backend também mantém verificações internas por conta/e-mail. Não é necessária conta Upstash nem variáveis Redis. Como o contador é guardado no Firestore, a conta de serviço precisa de permissões de leitura e escrita nas colecções da aplicação.

## Vercel — limites de ficheiros

A Vercel impõe um limite de corpo de pedido às Functions. Para manter compatibilidade com o limite padrão de 4,5 MB, a interface limita imagens de OCR preparadas a 2,8 MB e PDFs a 3 MB. Se alterares estes limites, confirma primeiro as quotas e configurações activas da tua conta Vercel. A Vercel anunciou uma opção beta de 20 MiB que exige `VERCEL_SUPPORT_LARGE_REQUEST_BODY=1` e memória Performance de 4 GB; não é necessária para os limites conservadores usados nesta versão.

Na Vercel:
1. Importa o repositório GitHub.
2. Usa framework preset Next.js e runtime Node.js.
3. Adiciona todas as variáveis do `.env.vercel` como Environment Variables (Production e Preview).
4. Confirma que as credenciais Firebase/Firestore estão válidas e que o projecto permite leituras e escritas.
5. Faz deploy de Preview e testa registo/login, persistência, OCR, pagamentos e e-mails antes de abrir ao público.

## Bot WhatsApp

O pacote original contém também uma pasta `bot/` com um bot WhatsApp Baileys separado. Esta aplicação Next.js é apenas o módulo web; o bot não foi integrado nem deve ser executado como função serverless da Vercel, pois precisa de processo persistente e sessão WhatsApp. Se o bot fizer parte do lançamento, deve ser hospedado separadamente num serviço Node persistente e receber as suas próprias variáveis (`WA_AUTH_DIR`, `FIREBASE_SERVICE_ACCOUNT_JSON`, `FIREBASE_PROJECT_ID`, `FIRESTORE_PREFIX`, `LOG_LEVEL`).

## Cloudflare

Esta aplicação pode ser publicada na Vercel com o `next build` existente ou em Cloudflare Workers através de `@opennextjs/cloudflare`. No Worker, o Firestore usa a API REST; na Vercel e em Node.js local continua a usar Firebase Admin quando existem credenciais. Use `npm run preview` para preparar e testar o Worker localmente e `npm run deploy` para o publicar. O `wrangler.jsonc` define o nome de apresentação do Brevo como `RotaCarta`. Configure `PUBLIC_URL=https://rotacarta.com` no ambiente de produção da Vercel e do Cloudflare apenas depois de associar o domínio e confirmar o DNS; até lá, mantenha o URL de produção actualmente activo. O domínio, DNS e certificado dependem da configuração no fornecedor de domínio/Cloudflare.

## Segurança e revisão legal

- Nunca use `NEXT_PUBLIC_` para chaves privadas.
- Não inclua `.env`, `.env.vercel`, JSON de conta de serviço ou credenciais no Git.
- O ficheiro `.gitignore` exclui esses segredos.
- Configure HTTPS, remetente de envio Brevo verificado e monitorização.
- Os textos legais são modelos iniciais, não aconselhamento jurídico nem garantia de conformidade. Preencha operador legal, NIF, morada, contactos, bases legais, retenção, fornecedores/subprocessadores e transferências internacionais antes do lançamento.

## Testes

Foram executados testes simulados da configuração, envio individual, envio individual de vários avisos, destinatário inválido, erro 503 com repetição, remetente não autorizado, aceitação de vinculação com aviso pendente e remoção do aviso após reenvio bem-sucedido. A API real do Brevo não foi chamada. `npm run build` depende de instalar as dependências (`npm install`) neste checkout.
