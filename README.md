# AutoPrático — Next.js

Migração do SDA original para Next.js App Router. A interface e as funcionalidades existentes foram preservadas dentro de uma camada de compatibilidade, enquanto as APIs passam a ser servidas por Route Handlers Next.js em runtime Node.

## Requisitos

- Node.js 20.9 ou superior
- npm
- Projecto Firebase/Firestore para produção
- Variáveis de ambiente configuradas (não usar o `.env` antigo)

## Executar localmente

1. Descompacte o projecto.
2. Copie `.env.example` para `.env.local`.
3. Preencha as variáveis necessárias.
4. Execute:

```bash
npm install
npm run dev
```

Abra `http://localhost:3000`.

Para validar a versão de produção:

```bash
npm run build
npm start
```

## Variáveis de ambiente

Consulte `.env.example`. Nunca coloque chaves no código, em `public/`, no Git ou no browser. O ficheiro original `.env` e a chave JSON do Firebase foram deliberadamente excluídos do ZIP.

**Importante:** como as credenciais presentes no ZIP original foram expostas, revogue/rode todas as chaves Gemini, Groq, Resend e a chave da conta de serviço Firebase antes de configurar este projecto.

## Firebase / Firestore

O browser nunca acede directamente ao Firestore. O Firebase Admin SDK corre apenas no servidor. Configure `FIREBASE_PROJECT_ID`, `FIRESTORE_PREFIX=sda_` e `FIREBASE_SERVICE_ACCOUNT_JSON` (JSON completo numa única linha ou Base64). Em produção, o sistema recusa arrancar com armazenamento local porque o disco das funções serverless não é persistente.

Mantenha as regras Firestore a negar acesso directo de clientes. A chave de serviço deve ter permissões mínimas necessárias e ser guardada apenas nos segredos da plataforma.

## Protecção contra brute force e abuso

- Hash de palavra-passe scrypt, cookies HttpOnly/SameSite, verificação de origem e bloqueios por conta existentes no backend original.
- Limite adicional por IP na camada Next.js.
- Para produção/serverless, configure `UPSTASH_REDIS_REST_URL` e `UPSTASH_REDIS_REST_TOKEN` para que os limites sejam partilhados entre instâncias. Sem Redis, o fallback é local à instância e não deve ser considerado protecção distribuída suficiente.
- Configure também as regras de firewall/rate limiting da Vercel.
- Use HTTPS, segredos separados por ambiente, rotação periódica e monitorização de logs.
- Não exponha `FIREBASE_SERVICE_ACCOUNT_JSON`, `ADMIN_PASSWORD_HASH`, `RESEND_API_KEY`, `GEMINI_API_KEY` ou `GROQ_API_KEY` com prefixo `NEXT_PUBLIC_`.

## Vercel

A Vercel é o destino recomendado para esta versão, porque o backend utiliza `firebase-admin`, `node:crypto`, `node-forge` e `pdf-parse`, que exigem runtime Node. Importe o repositório, seleccione Next.js e configure todas as variáveis do `.env.example` em Project Settings → Environment Variables. Faça deploy e teste login, recuperação de senha, leitura de pautas, pagamentos, avisos e painel admin.

## Cloudflare Pages

Esta versão **não é compatível directamente com Cloudflare Pages/Workers em runtime Edge**. O projecto depende de módulos Node e Firebase Admin SDK. Para Cloudflare será necessária uma migração adicional do backend para Workers (por exemplo, D1/KV/R2 e integrações compatíveis), não basta mudar o comando de build.

## Segurança e revisão legal

Foram adicionadas páginas de Termos, Privacidade e Cookies. Os textos são modelos técnicos iniciais, não uma certificação de conformidade legal. Antes de abrir ao público, preencha todos os campos `[PREENCHER ...]`, identifique o operador legal, confirme bases legais, prazos de conservação, fornecedores/subprocessadores, transferências internacionais, procedimentos de direitos dos titulares e regras de pagamentos/reembolsos com um jurista em Angola.

O cookie de sessão é estritamente necessário. A mensagem de cookies não activa analytics nem publicidade adicional. Se instalar analytics ou publicidade que use cookies/identificadores opcionais, implemente consentimento válido antes da activação.

## Notas de compatibilidade

- O frontend original foi mantido em `public/legacy.html` e `public/assets/` para preservar o comportamento já testado.
- As rotas API originais são encaminhadas pelos Route Handlers em `app/api/[...path]/route.js`.
- A página Next.js contém a camada de enquadramento e sincronização de URL; a migração da interface antiga para componentes React nativos pode ser feita numa fase seguinte, sem alterar o backend/API.
- O runtime Node é obrigatório nesta fase.
