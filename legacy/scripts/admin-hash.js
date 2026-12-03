"use strict";
// Uso: npm run admin:hash -- "a-sua-nova-senha"
// Gera o valor para ADMIN_PASSWORD_HASH no .env (a senha em texto nunca fica guardada).
const { hashPassword } = require("../lib/security");
const password = process.argv[2];
if (!password || password.length < 8) { console.error('Indique a senha: npm run admin:hash -- "senha"  (mínimo 8 caracteres)'); process.exit(1); }
hashPassword(password).then(hash => { console.log("\nCole no .env:\nADMIN_PASSWORD_HASH=" + hash + "\n"); });
