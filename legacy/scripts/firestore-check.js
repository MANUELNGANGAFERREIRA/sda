"use strict";
// Uso: npm run firestore:check — confirma que o servidor consegue escrever, ler e apagar no Firestore.
const path = require("node:path");
require("../lib/env").loadEnv(path.join(__dirname, "..", ".env"));
const { createStore } = require("../lib/store");

const store = createStore();
if (store.kind !== "firestore") { console.error("\n✗ Não está a usar o Firestore: credenciais não encontradas (firebase-service-account.json).\n"); process.exit(1); }

const withTimeout = (promise, ms) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error("tempo esgotado (sem resposta do Google)"), { code: "timeout" })), ms))]);

(async () => {
    const id = "check-" + Date.now();
    try {
        await withTimeout(store.set("healthcheck", id, { ok: true, at: new Date().toISOString() }), 25000);
        const back = await withTimeout(store.get("healthcheck", id), 25000);
        await withTimeout(store.del("healthcheck", id), 25000);
        console.log(back && back.ok ? "\n✓ Firestore OK: escrita, leitura e remoção funcionaram.\n" : "\n✗ Resposta inesperada do Firestore.\n");
        process.exit(back && back.ok ? 0 : 1);
    } catch (error) {
        const text = String(error.message || error);
        console.error("\n✗ Falhou:", text, "\n");
        if (error.code === 7 || /PERMISSION_DENIED|permission/i.test(text)) console.error("→ A API «Cloud Firestore» pode não estar ativa neste projecto, ou a conta de serviço não tem permissão.\n  Google Cloud Console → APIs e serviços → Cloud Firestore API → Ativar.\n");
        else if (error.code === 5 || /NOT_FOUND/i.test(text)) console.error("→ A base de dados Firestore ainda não foi criada.\n  Firebase Console → Criação → Firestore Database → Criar base de dados (modo de produção).\n");
        else if (/invalid_grant|UNAUTHENTICATED|JWT|private key/i.test(text)) console.error("→ Chave inválida ou revogada (ou relógio do computador desajustado). Gere uma nova chave de conta de serviço.\n");
        else console.error("→ Verifique a ligação à internet/firewall (o servidor precisa de aceder a googleapis.com).\n");
        process.exit(1);
    }
})();
