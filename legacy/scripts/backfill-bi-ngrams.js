"use strict";

// Executar uma vez após publicar os índices: npm run firestore:backfill-bi-ngrams
const path = require("node:path");
require("../lib/env").loadEnv(path.join(__dirname, "..", ".env"));
const { createStore } = require("../lib/store");
const { normalizeBI, trigrams } = require("../lib/bi-match");

const store = createStore();
if (store.kind !== "firestore") {
    console.error("Este backfill requer Firebase Admin e acesso à colecção students.");
    process.exit(1);
}

const { FieldPath, getFirestore } = require("firebase-admin/firestore");
const db = getFirestore();
const collection = `${process.env.FIRESTORE_PREFIX ?? "sda_"}students`;
const PAGE_SIZE = 400;

(async () => {
    let last = null;
    let scanned = 0;
    let updated = 0;
    while (true) {
        let query = db.collection(collection)
            .orderBy(FieldPath.documentId())
            .select("bi", "biKey", "biNgrams")
            .limit(PAGE_SIZE);
        if (last) query = query.startAfter(last);
        const page = await query.get();
        if (page.empty) break;

        const batch = db.batch();
        let pageUpdates = 0;
        for (const doc of page.docs) {
            scanned += 1;
            const data = doc.data();
            const biKey = normalizeBI(data.biKey || data.bi);
            if (biKey.length < 3) continue;
            const biNgrams = trigrams(biKey);
            if (data.biKey === biKey && Array.isArray(data.biNgrams) && data.biNgrams.length === biNgrams.length && data.biNgrams.every((gram, index) => gram === biNgrams[index])) continue;
            batch.update(doc.ref, { biKey, biNgrams });
            pageUpdates += 1;
        }
        if (pageUpdates) await batch.commit();
        updated += pageUpdates;
        last = page.docs[page.docs.length - 1];
        console.log(`[bi-backfill] processados ${scanned}; actualizados ${updated}`);
        if (page.size < PAGE_SIZE) break;
    }
    console.log(`[bi-backfill] concluído: ${scanned} contas analisadas, ${updated} actualizadas.`);
})().catch(error => {
    console.error("[bi-backfill] falhou:", error.message);
    process.exitCode = 1;
});
