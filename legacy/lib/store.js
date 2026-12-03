"use strict";

// Camada de armazenamento do SDA.
//  - Firestore (Firebase Admin SDK) quando há credenciais de serviço — modo de produção.
//  - Ficheiro local (data/store.json) como reserva de desenvolvimento, para o sistema arrancar sem Firebase.
// O navegador NUNCA fala com o Firestore: tudo passa pelo servidor, e as regras do Firestore ficam em "negar tudo".
const fs = require("node:fs");
const path = require("node:path");
const { parseEnv } = require("./env");

const PREFIX = process.env.FIRESTORE_PREFIX ?? "sda_";   // evita colidir com outras apps no mesmo projecto Firebase
const clone = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

/* ------------------------------------------------------------------ Firestore */

function firestoreBackend(db, deps = {}) {
    const col = name => db.collection(PREFIX + name);
    const FieldValue = () => deps.FieldValue || require("firebase-admin/firestore").FieldValue;
    const isExists = error => error && (error.code === 6 || /already exists/i.test(String(error.message)));
    return {
        kind: "firestore",
        async get(name, id) { const snap = await col(name).doc(id).get(); return snap.exists ? snap.data() : null; },
        async set(name, id, data) { await col(name).doc(id).set(data); },
        async update(name, id, patch) { await col(name).doc(id).update(patch); },
        async create(name, id, data) {
            try { await col(name).doc(id).create(data); }
            catch (error) { if (isExists(error)) throw Object.assign(new Error("exists"), { code: "exists" }); throw error; }
        },
        async del(name, id) { await col(name).doc(id).delete(); },
        async query(name, filters = [], opts = {}) {
            let ref = col(name);
            for (const [field, op, value] of filters) ref = ref.where(field, op, value);
            if (opts.orderBy) ref = ref.orderBy(opts.orderBy, opts.dir || "asc");
            if (opts.limit) ref = ref.limit(opts.limit);
            const snap = await ref.get();
            return snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
        },
        // Pesquisa por prefixo num único campo (sem índices compostos): campo >= prefixo e < prefixo+\uf8ff.
        async queryPrefix(name, field, prefix, opts = {}) {
            let ref = col(name).where(field, ">=", prefix).where(field, "<", prefix + "\uf8ff").orderBy(field, opts.dir || "asc");
            if (opts.limit) ref = ref.limit(opts.limit);
            const snap = await ref.get();
            return snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
        },
        // Contagem agregada (1 leitura por cada 1000 documentos): evita ler a lista toda.
        async count(name, filters = []) {
            let ref = col(name);
            for (const [field, op, value] of filters) ref = ref.where(field, op, value);
            const snap = await ref.count().get();
            return snap.data().count;
        },
        // Soma atómica de vários contadores (cria o documento se não existir).
        async incr(name, id, deltas) {
            const patch = {};
            for (const [field, delta] of Object.entries(deltas)) patch[field] = FieldValue().increment(delta);
            await col(name).doc(id).set(patch, { merge: true });
        },
        // Soma atómica com mínimo (transacção): lança code "insufficient" se o resultado ficar abaixo do mínimo.
        async adjust(name, id, field, delta, opts = {}) {
            const min = opts.min ?? 0;
            const ref = col(name).doc(id);
            return db.runTransaction(async transaction => {
                const snap = await transaction.get(ref);
                if (!snap.exists) throw Object.assign(new Error("not-found"), { code: "not-found" });
                const current = Number(snap.data()[field] || 0);
                const next = current + delta;
                if (next < min) throw Object.assign(new Error("insufficient"), { code: "insufficient", available: current });
                transaction.update(ref, { [field]: next });
                return next;
            });
        }
    };
}

/* ------------------------------------------------------------------ ficheiro local */

function fileBackend(dir) {
    const file = path.join(dir, "store.json");
    let data = {};
    try { if (fs.existsSync(file)) data = JSON.parse(fs.readFileSync(file, "utf8")); } catch (error) { console.error("store.json ilegível:", error.message); }
    let timer = null;
    const flush = () => {
        timer = null;
        fs.mkdirSync(dir, { recursive: true });
        const tmp = file + ".tmp";
        fs.writeFileSync(tmp, JSON.stringify(data));
        fs.renameSync(tmp, file);
    };
    const schedule = () => { if (!timer) timer = setTimeout(flush, 120); };
    process.on("exit", () => { if (timer) { try { flush(); } catch { /* sem escrita */ } } });
    const table = name => (data[name] ||= {});
    const compare = (a, op, b) => op === "==" ? a === b : op === "<" ? a < b : op === "<=" ? a <= b : op === ">" ? a > b : op === ">=" ? a >= b : false;
    return {
        kind: "ficheiro local",
        async get(name, id) { return clone(table(name)[id]) ?? null; },
        async set(name, id, value) { table(name)[id] = clone(value); schedule(); },
        async update(name, id, patch) {
            if (!table(name)[id]) throw new Error("not-found");
            Object.assign(table(name)[id], clone(patch)); schedule();
        },
        async create(name, id, value) {
            if (table(name)[id]) throw Object.assign(new Error("exists"), { code: "exists" });
            table(name)[id] = clone(value); schedule();
        },
        async del(name, id) { delete table(name)[id]; schedule(); },
        async query(name, filters = [], opts = {}) {
            let rows = Object.entries(table(name)).map(([id, value]) => ({ id, ...clone(value) }));
            for (const [field, op, value] of filters) rows = rows.filter(row => compare(row[field], op, value));
            if (opts.orderBy) {
                const dir = opts.dir === "desc" ? -1 : 1;
                rows.sort((a, b) => (a[opts.orderBy] > b[opts.orderBy] ? 1 : a[opts.orderBy] < b[opts.orderBy] ? -1 : 0) * dir);
            }
            return opts.limit ? rows.slice(0, opts.limit) : rows;
        },
        async queryPrefix(name, field, prefix, opts = {}) {
            const dir = opts.dir === "desc" ? -1 : 1;
            const rows = Object.entries(table(name)).map(([id, value]) => ({ id, ...clone(value) }))
                .filter(row => typeof row[field] === "string" && row[field] >= prefix && row[field] < prefix + "\uf8ff");
            rows.sort((a, b) => (a[field] > b[field] ? 1 : a[field] < b[field] ? -1 : 0) * dir);
            return opts.limit ? rows.slice(0, opts.limit) : rows;
        },
        async count(name, filters = []) {
            return Object.values(table(name)).filter(row => filters.every(([field, op, value]) => compare(row[field], op, value))).length;
        },
        async incr(name, id, deltas) {
            const row = (table(name)[id] ||= {});
            for (const [field, delta] of Object.entries(deltas)) row[field] = Number(row[field] || 0) + delta;
            schedule();
        },
        async adjust(name, id, field, delta, opts = {}) {
            const row = table(name)[id];
            if (!row) throw Object.assign(new Error("not-found"), { code: "not-found" });
            const current = Number(row[field] || 0);
            const next = current + delta;
            if (next < (opts.min ?? 0)) throw Object.assign(new Error("insufficient"), { code: "insufficient", available: current });
            row[field] = next; schedule();
            return next;
        }
    };
}

/* ------------------------------------------------------------------ credenciais */

const ROOT = path.join(__dirname, "..");
const tryJson = text => { try { return JSON.parse(text); } catch { return null; } };

// Procura a conta de serviço, por esta ordem:
//  1) FIREBASE_SERVICE_ACCOUNT_JSON (JSON, ou base64 do JSON) — também lê JSON colado em várias linhas no .env;
//  2) ficheiro indicado em FIREBASE_SERVICE_ACCOUNT_FILE / GOOGLE_APPLICATION_CREDENTIALS;
//  3) firebase-service-account.json na raiz do projecto.
function readServiceAccount() {
    const inline = (process.env.FIREBASE_SERVICE_ACCOUNT_JSON || "").trim();
    if (inline) {
        let account = inline.startsWith("{") ? tryJson(inline) : tryJson(Buffer.from(inline, "base64").toString("utf8"));
        if (!account) {          // JSON de várias linhas no .env: o leitor simples só apanhou a 1.ª linha
            try { account = tryJson(parseEnv(fs.readFileSync(path.join(ROOT, ".env"), "utf8")).FIREBASE_SERVICE_ACCOUNT_JSON || ""); } catch { /* sem .env */ }
        }
        if (account) return account;
        console.warn("⚠ FIREBASE_SERVICE_ACCOUNT_JSON no .env está incompleto (JSON em várias linhas). A usar o ficheiro firebase-service-account.json.");
    }
    const configured = process.env.FIREBASE_SERVICE_ACCOUNT_FILE || process.env.GOOGLE_APPLICATION_CREDENTIALS || "";
    const candidates = [configured && path.resolve(ROOT, configured), path.join(ROOT, "firebase-service-account.json")].filter(Boolean);
    const found = candidates.find(file => fs.existsSync(file));
    if (!found) return null;
    const account = tryJson(fs.readFileSync(found, "utf8"));
    if (!account) throw new Error(`O ficheiro ${path.basename(found)} não é um JSON válido.`);
    return account;
}

function createStore(options = {}) {
    if (options.firestore) return firestoreBackend(options.firestore, options.deps);   // usado nos testes
    let account = null;
    try { account = readServiceAccount(); } catch (error) { console.error("Credenciais Firebase inválidas:", error.message); }
    if (account) {
        const { initializeApp, cert } = require("firebase-admin/app");
        const { getFirestore } = require("firebase-admin/firestore");
        initializeApp({ credential: cert(account), projectId: process.env.FIREBASE_PROJECT_ID || account.project_id });
        const db = getFirestore();
        db.settings({ ignoreUndefinedProperties: true });
        console.log(`Base de dados: Firestore (${process.env.FIREBASE_PROJECT_ID || account.project_id}), colecções com prefixo «${PREFIX}».`);
        return firestoreBackend(db);
    }
    console.warn("⚠ Sem credenciais do Firebase (firebase-service-account.json): a usar armazenamento LOCAL em data/. Em produção configure o Firestore.");
    return fileBackend(options.dir || path.join(ROOT, "data"));
}

module.exports = { createStore, firestoreBackend, fileBackend };
