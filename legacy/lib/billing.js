"use strict";

// Planos, pagamentos e administração da RotaCarta — dados no Firestore (via ./store).
const crypto = require("node:crypto");
const sec = require("./security");

const DAY = 86400000;
const MAX_PDF_BYTES = 4 * 1024 * 1024;
const newId = prefix => prefix + "-" + crypto.randomBytes(6).toString("hex");
const safeEqual = (a, b) => crypto.timingSafeEqual(Buffer.from(sec.sha256(a)), Buffer.from(sec.sha256(b)));
const fail = (status, message) => Object.assign(new Error(message), { status });

const DEFAULT_SETTINGS = {
    express: { phone: "", holder: "" }, iban: { iban: "", holder: "", bank: "" }, maxProofAgeDays: 30,
    credits: { unitPrice: 0, minPurchase: 10, maxPurchase: 100000, tiers: [] }   // tiers: [{ min, discount }]
};
const nowIso = () => new Date().toISOString();

const { verifyReceipt } = require("../verifier/verifier");
const { loadVerifierConfig } = require("../verifier/config");
const { buildTransactionFingerprint, sha256Hex } = require("../verifier/replay");

const REMOTE_VERIFIER_URL = process.env.MCX_VERIFIER_URL || "";   // opcional: o seu verificador serverless (ex.: https://xxx.vercel.app/api/verify)
const EXPRESS_ONLY = "Só aceitamos comprovativos gerados pelo MULTICAIXA Express (PDF original, assinado digitalmente).";

const norm = value => String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const digits = value => String(value || "").replace(/\D/g, "");
const money = value => Number(value).toLocaleString("pt-AO").replace(/\u00a0/g, " ") + " Kz";

async function verifyProof(buffer, fileName, store) {
    if (REMOTE_VERIFIER_URL) {
        try {
            const response = await fetch(REMOTE_VERIFIER_URL, {
                method: "POST", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ fileName, data: buffer.toString("base64"), dryRun: true }),
                signal: AbortSignal.timeout(45000)
            });
            if (response.ok) return { source: "remoto", result: await response.json() };
        } catch { /* se o verificador remoto falhar, usa o interno */ }
    }
    const config = { ...loadVerifierConfig(process.env), maxAgeDays: 0 };
    return { source: "interno", result: await verifyReceipt(buffer, { dryRun: true, fileName, config, store }) };
}

function proofFacts(result, buffer) {
    const d = result.data || {};
    const facts = {
        operation: d.operacao || "",
        total: typeof d.total === "number" ? d.total : (typeof d.montante === "number" ? d.montante : null),
        reference: d.numeroTransacao || "",
        paidAt: d.dataHoraIso || "",
        phone: digits(d.telemovelDestinatario),
        iban: norm(d.iban),
        holder: d.destinatario || "",
        payerNib: d.contaOrdenante || ""
    };
    facts.kind = facts.iban ? "iban" : (facts.phone ? "express" : "");
    facts.keys = facts.reference && facts.paidAt ? [
        "tx:" + buildTransactionFingerprint({ payerNib: facts.payerNib, transactionNumber: facts.reference, operationIso: facts.paidAt, total: facts.total, operation: facts.operation }),
        "file:" + sha256Hex(buffer)
    ] : ["file:" + sha256Hex(buffer)];
    return facts;
}

function groupChecks(result) {
    const groups = new Map();
    (result.checks || []).forEach(check => {
        const row = groups.get(check.group) || { ok: true, details: [] };
        if (check.status !== "pass" && check.status !== "info") { row.ok = false; row.details.push(check.label); }
        groups.set(check.group, row);
    });
    return [...groups.entries()].map(([label, row]) => ({ ok: row.ok, label: row.ok ? label : `${label} — ${row.details.slice(0, 2).join("; ")}` }));
}


module.exports = function createBilling(store, auth) {
    const monthStamp = (date = new Date()) => `${date.getFullYear()}_${String(date.getMonth() + 1).padStart(2, "0")}`;

    /* ---------------------------------------------------------------- dados base */

    const getPlans = async () => (await store.query("plans")).filter(plan => plan.price === 0).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    const getSettings = async () => {
        const saved = (await store.get("settings", "main")) || {};
        return { ...DEFAULT_SETTINGS, ...saved, credits: { ...DEFAULT_SETTINGS.credits, ...(saved.credits || {}) } };
    };
    const getRec = async schoolId => (await store.get("subscriptions", schoolId)) || {};

    /* ---------------------------------------------------------------- plano gratuito (por data de expiração) */

    const isOffered = plan => plan.active && plan.price === 0 && Boolean(plan.expiresAt && new Date(plan.expiresAt).getTime() > Date.now());

    function freeAccess(rec, plans) {
        if (!rec.free) return null;
        const plan = plans.find(item => item.id === rec.free.planId);
        if (!plan || !plan.active) return null;     // plano cancelado ou removido corta o acesso
        const until = rec.free.until || plan.expiresAt;
        return until ? { planName: plan.name, until: new Date(until).toISOString() } : null;
    }

    // Estado de acesso da escola: gratuito (até uma data) e/ou créditos.
    function accessOf(school, rec, plans) {
        const free = freeAccess(rec, plans);
        const freeActive = Boolean(free) && new Date(free.until).getTime() > Date.now() && !school.suspended;
        const credits = Number(school.credits || 0);
        const daysLeft = freeActive ? Math.ceil((new Date(free.until).getTime() - Date.now()) / DAY) : 0;
        let status = "none";
        if (school.suspended) status = "suspended"; else if (freeActive) status = "free"; else if (credits > 0) status = "credits"; else if (rec.free) status = "empty";
        return { status, freeActive, free: freeActive ? { ...free, daysLeft } : null, credits, active: !school.suspended && (freeActive || credits > 0), suspended: Boolean(school.suspended) };
    }

    async function accessFor(school) {
        const [rec, plans] = await Promise.all([getRec(school.id), getPlans()]);
        return accessOf(school, rec, plans);
    }

    // Mantém no documento da escola a data de fim do gratuito (para contar e pesquisar sem ler tudo).
    async function syncFreeUntil(schoolId) {
        const [school, rec, plans] = await Promise.all([store.get("schools", schoolId), getRec(schoolId), getPlans()]);
        if (!school) return;
        const free = freeAccess(rec, plans);
        await store.update("schools", schoolId, { freeUntil: free ? free.until : "" });
    }

    /* ---------------------------------------------------------------- créditos */

    async function applyCredits(schoolId, delta, kind, meta = {}) {
        const next = await store.adjust("schools", schoolId, "credits", delta, { min: 0 });
        const counters = { purchase: { creditsSold: delta }, grant: { creditsGranted: delta }, consume: { creditsConsumed: -delta }, refund: { creditsConsumed: -delta }, adjust: { creditsRemoved: -delta } }[kind] || {};
        if (Object.keys(counters).length) await store.incr("stats", "main", counters);
        const createdAt = nowIso();
        const id = newId("cl");
        await store.set("creditLog", id, { id, schoolId, delta, kind, reason: String(meta.reason || "").slice(0, 200), ref: meta.ref || "", balance: next, createdAt, schoolCreated: `${schoolId}|${createdAt}` });
        return next;
    }

    // Cobra créditos por uma acção ligada a avisos (publicar pauta, autorizar aulas, aceitar vinculação).
    // Durante o plano gratuito não consome.
    async function charge(school, amount, reason, ref = "") {
        if (school.suspended) throw fail(403, "A conta da escola está suspensa. Contacte a RotaCarta.");
        if (amount <= 0) return { charged: 0, free: false, credits: Number(school.credits || 0) };
        const access = await accessFor(school);
        if (access.freeActive) return { charged: 0, free: true, credits: access.credits };
        try {
            const credits = await applyCredits(school.id, -amount, "consume", { reason, ref });
            return { charged: amount, free: false, credits };
        } catch (error) {
            if (error.code === "insufficient") throw Object.assign(fail(402, `Nada foi guardado. Precisa de ${amount} crédito(s) e só tem ${error.available}. Elimine ${amount - error.available} da lista (você decide quais) ou compre créditos em «Créditos e pagamento».`), { needed: amount, available: error.available });
            throw error;
        }
    }
    const refund = (school, amount, reason) => amount > 0 ? applyCredits(school.id, amount, "refund", { reason }).catch(() => {}) : Promise.resolve();

    function priceFor(credits, config) {
        const tiers = (config.tiers || []).filter(tier => credits >= tier.min).sort((a, b) => b.min - a.min);
        const discount = tiers[0]?.discount || 0;
        const gross = credits * config.unitPrice;
        return { credits, unitPrice: config.unitPrice, discount, gross, total: Math.round(gross * (100 - discount) / 100) };
    }

    async function requireActiveSchool(req, res, sendJson) {
        const school = await auth.getSchool(req);
        if (!school) { sendJson(res, 401, { error: "Inicie sessão como escola para usar esta função." }); return null; }
        if (!(await accessFor(school)).active) { sendJson(res, 402, { error: "Sem créditos nem plano gratuito activo. Compre créditos para usar a leitura por IA." }); return null; }
        return school;
    }

    /* ---------------------------------------------------------------- limpeza de referências */

    async function purgeReferences() {
        const settings = await getSettings();
        const cutoff = new Date(Date.now() - ((Number(settings.maxProofAgeDays) || 30) + 1) * DAY).toISOString();
        const rows = await store.query("references", [["paymentAt", "<", cutoff]]);
        await Promise.all(rows.map(row => store.del("references", row.id)));
    }
    setInterval(() => purgeReferences().catch(() => {}), 60 * 60 * 1000).unref();

    /* ---------------------------------------------------------------- pagamentos */

    const publicSettings = settings => ({
        express: { phone: settings.express.phone, holder: settings.express.holder },
        iban: { iban: settings.iban.iban, holder: settings.iban.holder, bank: settings.iban.bank },
        maxProofAgeDays: settings.maxProofAgeDays
    });
    const settingsConfigured = settings => Boolean(digits(settings.express.phone) || (norm(settings.iban.iban) && norm(settings.iban.holder)));

    async function savePayment(payment, schoolKey) {
        payment.statusCreated = `${payment.status}|${payment.createdAt}`;
        payment.schoolCreated = `${payment.schoolId}|${payment.createdAt}`;
        if (schoolKey) payment.schoolKey = schoolKey;
        await store.set("payments", payment.id, payment);
    }

    // Regista receita e entrega os créditos quando um pagamento é aprovado.
    async function settlePayment(payment) {
        const when = new Date(payment.decidedAt || Date.now());
        if (payment.credits > 0) await applyCredits(payment.schoolId, payment.credits, "purchase", { reason: `Compra de ${payment.credits} créditos`, ref: payment.id });
        if (payment.amount > 0) await store.incr("stats", "main", { revenueTotal: payment.amount, [`rev_${monthStamp(when)}`]: payment.amount, paymentsApproved: 1 });
    }

    function evaluate(result, facts, order, schoolId, settings, usedRef) {
        const checks = groupChecks(result);
        const hard = [], soft = [];
        const add = (ok, label) => checks.push({ ok, label });
        const maxAge = Number(settings.maxProofAgeDays) || 30;
        const problems = (result.reasons || []).slice(0, 4).map(item => item.message);

        if (result.status === "INVALIDO") hard.push(EXPRESS_ONLY, ...problems);
        else if (result.status === "SUSPEITO") soft.push("O comprovativo não pôde ser totalmente confirmado como original do MULTICAIXA Express.", ...problems);

        if (facts.paidAt) {
            const age = (Date.now() - new Date(facts.paidAt).getTime()) / DAY;
            add(age >= -0.01 && age <= maxAge, `Pagamento feito nos últimos ${maxAge} dias`);
            if (age < -0.01) hard.push("A data do comprovativo está no futuro.");
            else if (age > maxAge) hard.push(`Comprovativo com mais de ${maxAge} dias — já não é aceite.`);
        }
        if (facts.total != null) {
            add(Math.abs(facts.total - order.total) < 0.005, `Valor igual ao da compra (${money(order.total)})`);
            if (facts.total < order.total) hard.push(`O valor pago (${money(facts.total)}) é inferior ao da compra (${money(order.total)}).`);
            else if (facts.total > order.total) soft.push(`O valor pago (${money(facts.total)}) é superior ao da compra (${money(order.total)}).`);
        }
        const { express, iban } = settings;
        if (facts.kind === "express") {
            const configured = digits(express.phone).slice(-9);
            const ok = Boolean(configured) && facts.phone.slice(-9) === configured;
            add(ok, "Destinatário (telemóvel Express) corresponde à RotaCarta");
            if (!ok) hard.push("O destinatário do comprovativo não corresponde às contas de pagamento da RotaCarta.");
        } else if (facts.kind === "iban") {
            const ibanOk = Boolean(norm(iban.iban)) && facts.iban === norm(iban.iban);
            const holderOk = Boolean(norm(iban.holder)) && norm(facts.holder) === norm(iban.holder);
            add(ibanOk, "IBAN do destinatário corresponde à RotaCarta");
            add(holderOk, "Nome do destinatário corresponde à RotaCarta");
            if (!ibanOk || !holderOk) hard.push("O destinatário do comprovativo não corresponde às contas de pagamento da RotaCarta.");
        } else if (result.status !== "INVALIDO") hard.push("Não foi possível identificar o destinatário no comprovativo.");

        add(!usedRef, "Comprovativo ainda não utilizado");
        if (usedRef) hard.push(usedRef.schoolId === schoolId ? "Este comprovativo já foi enviado por si." : "Este comprovativo já foi utilizado.");

        let status = "approved";
        if (hard.length) status = "rejected"; else if (soft.length) status = "pending";
        return { status, checks, reasons: [...new Set(hard.length ? hard : soft)] };
    }

    async function reserveKeys(keys, payment, paidAt) {
        const done = [];
        try {
            for (const key of keys) {
                await store.create("references", key, { schoolId: payment.schoolId, paymentId: payment.id, paymentAt: paidAt || nowIso() });
                done.push(key);
            }
            return true;
        } catch (error) {
            await Promise.all(done.map(key => store.del("references", key).catch(() => {})));
            if (error.code === "exists") return false;
            throw error;
        }
    }

    function creditOrder(settings, rawCredits) {
        const config = settings.credits;
        const credits = Math.round(Number(rawCredits));
        if (!(config.unitPrice > 0)) throw fail(409, "O preço dos créditos ainda não foi definido. Contacte a RotaCarta.");
        if (!Number.isFinite(credits) || credits < config.minPurchase) throw fail(400, `A compra mínima é de ${config.minPurchase} créditos.`);
        if (credits > config.maxPurchase) throw fail(400, `A compra máxima é de ${config.maxPurchase} créditos.`);
        return priceFor(credits, config);
    }

    async function submitPayment(school, body) {
        const settings = await getSettings();
        if (!settingsConfigured(settings)) throw fail(409, "Os dados de pagamento ainda não foram configurados. Contacte a RotaCarta.");
        const order = creditOrder(settings, body.credits);
        const buffer = Buffer.from(String(body.pdf || "").replace(/^data:application\/pdf;base64,/, ""), "base64");
        if (!buffer.length || buffer.length > MAX_PDF_BYTES) throw fail(400, "O PDF deve ter até 4 MB.");
        if (buffer.subarray(0, 5).toString("latin1") !== "%PDF-") throw fail(400, "O ficheiro não é um PDF. " + EXPRESS_ONLY);
        if (!sec.hit(`proof:${school.id}`, 10, 3600000)) throw fail(429, "Demasiadas tentativas. Aguarde antes de enviar outro comprovativo.");
        await purgeReferences();

        const { source, result } = await verifyProof(buffer, body.fileName, store);
        const facts = proofFacts(result, buffer);
        const usedRef = (await Promise.all(facts.keys.map(key => store.get("references", key)))).find(Boolean) || null;
        const decision = evaluate(result, facts, order, school.id, settings, usedRef);
        const payment = {
            id: newId("pg"), schoolId: school.id, schoolName: school.name,
            planId: "creditos", planName: `${order.credits} créditos`, planDays: 0, planPrice: order.total, credits: order.credits, discount: order.discount,
            amount: facts.total ?? 0, reference: facts.reference, refKeys: facts.keys,
            paidAt: facts.paidAt, operation: facts.operation,
            recipient: facts.kind === "iban" ? `${facts.holder} · ${facts.iban}` : facts.phone,
            status: decision.status, reasons: decision.reasons, checks: decision.checks,
            verification: { source, status: result.status, riskScore: result.riskScore, summary: result.summary, checks: result.checks || [], signer: result.signature?.signer || null },
            createdAt: nowIso(), decidedAt: decision.status === "approved" ? nowIso() : null,
            decidedBy: decision.status === "approved" ? "auto" : null, creditsAdded: 0
        };
        if (decision.status !== "rejected" && !(await reserveKeys(facts.keys, payment, facts.paidAt))) {
            payment.status = "rejected"; payment.reasons = ["Este comprovativo já foi utilizado."]; payment.decidedAt = null; payment.decidedBy = null;
        }
        if (payment.status === "approved") { await settlePayment(payment); payment.creditsAdded = payment.credits; }
        await savePayment(payment, sec.nameKey(school.name));
        return payment;
    }

    /* ---------------------------------------------------------------- estatísticas (contadores: poucas leituras) */

    async function overview() {
        const nowStr = nowIso();
        const in7 = new Date(Date.now() + 7 * DAY).toISOString();
        const [stats, total, withCredits, freeActive, freeExpiring, pending, recent] = await Promise.all([
            store.get("stats", "main"), store.count("schools"), store.count("schools", [["credits", ">", 0]]),
            store.count("schools", [["freeUntil", ">", nowStr]]), store.count("schools", [["freeUntil", ">", nowStr], ["freeUntil", "<", in7]]),
            store.count("payments", [["status", "==", "pending"]]),
            store.query("payments", [], { orderBy: "createdAt", dir: "desc", limit: 6 })
        ]);
        const s = stats || {};
        const now = new Date();
        const months = [];
        for (let i = 5; i >= 0; i--) {
            const date = new Date(now.getFullYear(), now.getMonth() - i, 1);
            months.push({ key: monthStamp(date), label: date.toLocaleDateString("pt-PT", { month: "short" }).replace(".", ""), total: Number(s[`rev_${monthStamp(date)}`] || 0) });
        }
        const sold = Number(s.creditsSold || 0), granted = Number(s.creditsGranted || 0), consumed = Number(s.creditsConsumed || 0), removed = Number(s.creditsRemoved || 0);
        return {
            schools: total, withCredits, freeActive, freeExpiring, pending, approvedCount: Number(s.paymentsApproved || 0),
            revenueTotal: Number(s.revenueTotal || 0), revenueMonth: months[months.length - 1].total, months,
            creditsSold: sold, creditsGranted: granted, creditsConsumed: consumed, creditsOutstanding: Math.max(0, sold + granted - consumed - removed),
            recent: recent.map(({ verification, refKeys, ...rest }) => rest)
        };
    }

    /* ---------------------------------------------------------------- administrador */

    // O administrador entra pelo login normal de escola/aluno (ver auth.js); aqui só se valida a sessão.
    const isAdmin = req => auth.isAdmin(req);

    // Planos gratuitos: nome, descrição e data de expiração.
    function cleanPlan(input, existing) {
        const name = String(input.name || "").trim().slice(0, 60);
        if (!name) throw fail(400, "Indique o nome do plano.");
        const date = String(input.expiresAt || "").slice(0, 10);
        const expires = /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(`${date}T23:59:59+01:00`) : null;
        if (!expires || Number.isNaN(expires.getTime())) throw fail(400, "Indique a data de expiração do plano gratuito.");
        if (!existing.name && expires.getTime() < Date.now()) throw fail(400, "A data de expiração deve ser futura.");
        return { ...existing, name, description: String(input.description || "").trim().slice(0, 200), active: input.active !== false, days: 0, price: 0, expiresAt: expires.toISOString() };
    }

    function cleanCreditSettings(input) {
        const unitPrice = Number(input?.unitPrice);
        const minPurchase = Math.round(Number(input?.minPurchase));
        const maxPurchase = Math.round(Number(input?.maxPurchase));
        if (!Number.isFinite(unitPrice) || unitPrice < 0) throw fail(400, "Preço por crédito inválido.");
        const tiers = (Array.isArray(input?.tiers) ? input.tiers : []).slice(0, 20).map(tier => ({ min: Math.round(Number(tier.min)), discount: Number(tier.discount) }));
        for (const tier of tiers) {
            if (!Number.isFinite(tier.min) || tier.min < 1) throw fail(400, "Cada desconto precisa de uma quantidade mínima válida.");
            if (!Number.isFinite(tier.discount) || tier.discount <= 0 || tier.discount >= 100) throw fail(400, "O desconto deve estar entre 0 e 100%.");
        }
        tiers.sort((a, b) => a.min - b.min);
        return {
            unitPrice: Math.round(unitPrice * 100) / 100,
            minPurchase: Number.isFinite(minPurchase) && minPurchase >= 1 ? minPurchase : 10,
            maxPurchase: Number.isFinite(maxPurchase) && maxPurchase >= 1 ? maxPurchase : 100000,
            tiers
        };
    }

    const schoolView = (school, access) => ({ id: school.id, name: school.name, email: school.email, code: school.code, createdAt: school.createdAt, suspended: Boolean(school.suspended), credits: Number(school.credits || 0), access });
    const clean = ({ verification, refKeys, statusCreated, schoolCreated, schoolKey, ...rest }) => rest;
    const LIST_LIMIT = 10;

    async function listSchools(q) {
        const plans = await getPlans();
        const key = sec.nameKey(q), mail = String(q || "").trim().toLowerCase();
        let rows;
        if (!key) rows = await store.query("schools", [], { orderBy: "createdAt", dir: "desc", limit: LIST_LIMIT });
        else {
            const found = await Promise.all([
                store.queryPrefix("schools", "nameKey", key, { limit: LIST_LIMIT }),
                mail.includes("@") || /^[a-z0-9._-]{3,}$/.test(mail) ? store.queryPrefix("schools", "email", mail, { limit: LIST_LIMIT }) : [],
                store.query("schools", [["code", "==", String(q).trim().toUpperCase()]], { limit: 3 })
            ]);
            const seen = new Map();
            found.flat().forEach(row => seen.set(row.id, row));
            rows = [...seen.values()].slice(0, LIST_LIMIT);
        }
        const recs = await Promise.all(rows.map(row => getRec(row.id)));
        return rows.map((row, index) => schoolView(row, accessOf(row, recs[index], plans)));
    }

    async function listPayments(status, q) {
        const key = sec.nameKey(q);
        let rows;
        if (/^\d{4,}$/.test(String(q || "").trim())) rows = await store.query("payments", [["reference", "==", String(q).trim()]], { limit: LIST_LIMIT });
        else if (key) rows = await store.queryPrefix("payments", "schoolKey", key, { limit: LIST_LIMIT });
        else if (["approved", "pending", "rejected"].includes(status)) rows = await store.queryPrefix("payments", "statusCreated", `${status}|`, { limit: LIST_LIMIT, dir: "desc" });
        else rows = await store.query("payments", [], { orderBy: "createdAt", dir: "desc", limit: LIST_LIMIT });
        if (key && ["approved", "pending", "rejected"].includes(status)) rows = rows.filter(row => row.status === status);
        return rows.map(row => ({ ...row, statusCreated: undefined, schoolCreated: undefined, schoolKey: undefined }));
    }

    /* ---------------------------------------------------------------- rotas */

    async function handle(req, res, pathname, { readJson, sendJson, url }) {
        const method = req.method;
        const isSchoolRoute = pathname === "/api/school/billing" || pathname === "/api/school/payments" || /^\/api\/school\/plans\//.test(pathname);
        if (!isSchoolRoute && !pathname.startsWith("/api/admin/")) return false;
        const ok = (status, value) => { sendJson(res, status, value); return true; };
        try {
            /* ---------- escola ---------- */
            if (isSchoolRoute) {
                const school = await auth.getSchool(req);
                if (!school) throw fail(401, "Sessão da escola não reconhecida. Inicie sessão novamente.");
                if (pathname === "/api/school/billing" && method === "GET") {
                    const [plans, settings, rec, payments] = await Promise.all([getPlans(), getSettings(), getRec(school.id), store.queryPrefix("payments", "schoolCreated", `${school.id}|`, { limit: LIST_LIMIT, dir: "desc" })]);
                    const access = accessOf(school, rec, plans);
                    return ok(200, {
                        school: schoolView(school, access),
                        pricing: { unitPrice: settings.credits.unitPrice, minPurchase: settings.credits.minPurchase, maxPurchase: settings.credits.maxPurchase, tiers: settings.credits.tiers },
                        freePlans: plans.filter(isOffered), freeUsed: rec.usedFree || [],
                        paymentInfo: publicSettings(settings), configured: settingsConfigured(settings) && settings.credits.unitPrice > 0,
                        payments: payments.map(clean)
                    });
                }
                const freeMatch = pathname.match(/^\/api\/school\/plans\/([^/]+)\/activate$/);
                if (freeMatch && method === "POST") {
                    if (school.suspended) throw fail(403, "A conta da escola está suspensa.");
                    const [plans, rec] = await Promise.all([getPlans(), getRec(school.id)]);
                    const plan = plans.find(item => item.id === decodeURIComponent(freeMatch[1]));
                    if (!plan || !isOffered(plan)) throw fail(400, "Este plano gratuito não está disponível.");
                    if ((rec.usedFree || []).includes(plan.id)) throw fail(409, "Já utilizou este plano gratuito.");
                    if (accessOf(school, rec, plans).freeActive) throw fail(409, "Já tem um plano gratuito activo.");
                    const next = { ...rec, free: { planId: plan.id, activatedAt: nowIso() }, freePlanId: plan.id, usedFree: [...(rec.usedFree || []), plan.id] };
                    await store.set("subscriptions", school.id, next);
                    await store.update("schools", school.id, { freeUntil: plan.expiresAt });
                    const days = Math.max(1, Math.ceil((new Date(plan.expiresAt).getTime() - Date.now()) / DAY));
                    const payment = { id: newId("pg"), schoolId: school.id, schoolName: school.name, planId: plan.id, planName: plan.name, planDays: days, planPrice: 0, credits: 0, amount: 0, reference: "", refKeys: [], paidAt: "", operation: "Plano gratuito", recipient: "", status: "approved", reasons: [`Plano gratuito activo até ${new Date(plan.expiresAt).toLocaleDateString("pt-PT")} — sem pagamento nem comprovativo.`], checks: [], verification: null, createdAt: nowIso(), decidedAt: nowIso(), decidedBy: "auto", creditsAdded: 0 };
                    await savePayment(payment, sec.nameKey(school.name));
                    const fresh = await store.get("schools", school.id);
                    return ok(200, { payment: clean(payment), access: accessOf(fresh, next, plans) });
                }
                if (pathname === "/api/school/payments" && method === "POST") {
                    const payment = await submitPayment(school, await readJson(req, 6 * 1024 * 1024));
                    const fresh = await store.get("schools", school.id);
                    return ok(200, { payment: clean(payment), access: await accessFor(fresh) });
                }
                return false;
            }

            /* ---------- administrador ---------- */
            if (!(await isAdmin(req))) throw fail(401, "Sessão de administrador inválida.");

            if (pathname === "/api/admin/overview" && method === "GET") { await purgeReferences().catch(() => {}); return ok(200, await overview()); }
            if (pathname === "/api/admin/schools" && method === "GET") return ok(200, { schools: await listSchools(url.searchParams.get("q")), limit: LIST_LIMIT });

            let match = pathname.match(/^\/api\/admin\/schools\/([^/]+)\/(credits|suspend|free|credit-log)$/);
            if (match) {
                const school = await store.get("schools", decodeURIComponent(match[1]));
                if (!school) throw fail(404, "Escola não encontrada.");
                const view = async () => { const fresh = await store.get("schools", school.id); return schoolView(fresh, await accessFor(fresh)); };
                if (match[2] === "credit-log" && method === "GET") {
                    const rows = await store.queryPrefix("creditLog", "schoolCreated", `${school.id}|`, { limit: LIST_LIMIT, dir: "desc" });
                    return ok(200, { log: rows.map(({ schoolCreated, ...rest }) => rest) });
                }
                if (method !== "POST") throw fail(405, "Método não permitido.");
                const body = await readJson(req, 4096);
                if (match[2] === "free") {
                    const rec = await getRec(school.id);
                    if (!rec.free) throw fail(409, "Esta escola não tem plano gratuito.");
                    if (body.action === "revoke") rec.free = null;
                    else if (body.action === "set-date") {
                        const date = String(body.until || "").slice(0, 10);
                        const until = /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(`${date}T23:59:59+01:00`) : null;
                        if (!until || Number.isNaN(until.getTime())) throw fail(400, "Indique uma data válida.");
                        rec.free = { ...rec.free, until: until.toISOString() };
                    } else throw fail(400, "Acção desconhecida.");
                    await store.set("subscriptions", school.id, rec);
                    await syncFreeUntil(school.id);
                    return ok(200, { school: await view() });
                }
                if (match[2] === "suspend") { await store.update("schools", school.id, { suspended: Boolean(body.suspended) }); return ok(200, { school: await view() }); }
                const delta = Math.round(Number(body.delta));
                if (!Number.isFinite(delta) || delta === 0 || Math.abs(delta) > 1000000) throw fail(400, "Indique um número de créditos (positivo para dar, negativo para retirar).");
                try { await applyCredits(school.id, delta, delta > 0 ? "grant" : "adjust", { reason: String(body.note || (delta > 0 ? "Créditos concedidos pelo administrador" : "Ajuste do administrador")) }); }
                catch (error) { if (error.code === "insufficient") throw fail(409, `A escola só tem ${error.available} créditos.`); throw error; }
                return ok(200, { school: await view() });
            }

            if (pathname === "/api/admin/plans" && method === "GET") return ok(200, { plans: await getPlans() });
            if (pathname === "/api/admin/plans" && method === "POST") {
                const plan = cleanPlan(await readJson(req, 8192), { id: newId("plano"), createdAt: nowIso() });
                await store.set("plans", plan.id, plan);
                return ok(200, { plan });
            }
            match = pathname.match(/^\/api\/admin\/plans\/([^/]+)$/);
            if (match) {
                const id = decodeURIComponent(match[1]);
                const current = await store.get("plans", id);
                if (!current) throw fail(404, "Plano não encontrado.");
                const refreshHolders = async () => { for (const row of await store.query("subscriptions", [["freePlanId", "==", id]])) await syncFreeUntil(row.id).catch(() => {}); };
                if (method === "PUT") { const plan = cleanPlan(await readJson(req, 8192), current); await store.set("plans", id, plan); await refreshHolders(); return ok(200, { plan }); }
                if (method === "DELETE") {
                    const used = (await store.query("subscriptions", [["freePlanId", "==", id]], { limit: 1 })).length > 0;
                    if (used) { await store.update("plans", id, { active: false }); await refreshHolders(); return ok(200, { archived: true }); }
                    await store.del("plans", id);
                    return ok(200, { deleted: true });
                }
            }

            if (pathname === "/api/admin/settings" && method === "GET") return ok(200, { settings: await getSettings(), verifier: { mode: REMOTE_VERIFIER_URL ? "remoto (com reserva interna)" : "interno (algoritmo MCX da RotaCarta)", url: REMOTE_VERIFIER_URL || "" } });
            if (pathname === "/api/admin/settings" && method === "PUT") {
                const body = await readJson(req, 8192);
                const clip = (value, max) => String(value || "").trim().slice(0, max);
                const maxAge = Math.round(Number(body.maxProofAgeDays));
                const settings = {
                    express: { phone: digits(body.express?.phone).slice(-9), holder: clip(body.express?.holder, 80) },
                    iban: { iban: clip(body.iban?.iban, 40), holder: clip(body.iban?.holder, 80), bank: clip(body.iban?.bank, 60) },
                    maxProofAgeDays: Number.isFinite(maxAge) && maxAge >= 1 && maxAge <= 90 ? maxAge : 30,
                    credits: cleanCreditSettings(body.credits)
                };
                await store.set("settings", "main", settings);
                return ok(200, { settings });
            }

            if (pathname === "/api/admin/payments" && method === "GET") return ok(200, { payments: await listPayments(url.searchParams.get("status"), url.searchParams.get("q")), limit: LIST_LIMIT });
            match = pathname.match(/^\/api\/admin\/payments\/([^/]+)\/(approve|reject)$/);
            if (match && method === "POST") {
                const payment = await store.get("payments", decodeURIComponent(match[1]));
                if (!payment) throw fail(404, "Pagamento não encontrado.");
                if (payment.status === "approved") throw fail(409, "Pagamento já aprovado.");
                if (match[2] === "approve") {
                    const keys = payment.refKeys || [];
                    const taken = (await Promise.all(keys.map(key => store.get("references", key)))).find(row => row && row.paymentId !== payment.id);
                    if (taken) throw fail(409, "Este comprovativo já está ligado a outro pagamento.");
                    await Promise.all(keys.map(key => store.set("references", key, { schoolId: payment.schoolId, paymentId: payment.id, paymentAt: payment.paidAt || nowIso() })));
                    Object.assign(payment, { status: "approved", decidedAt: nowIso(), decidedBy: "admin" });
                    await settlePayment(payment);
                    payment.creditsAdded = payment.credits;
                } else {
                    for (const key of payment.refKeys || []) { const row = await store.get("references", key); if (row?.paymentId === payment.id) await store.del("references", key); }
                    Object.assign(payment, { status: "rejected", decidedAt: nowIso(), decidedBy: "admin" });
                }
                await savePayment(payment, payment.schoolKey || sec.nameKey(payment.schoolName));
                return ok(200, { payment: clean(payment) });
            }

            if (pathname === "/api/admin/test-proof" && method === "POST") {
                const body = await readJson(req, 6 * 1024 * 1024);
                const buffer = Buffer.from(String(body.pdf || "").replace(/^data:application\/pdf;base64,/, ""), "base64");
                if (!buffer.length || buffer.length > MAX_PDF_BYTES) throw fail(400, "O PDF deve ter até 4 MB.");
                if (buffer.subarray(0, 5).toString("latin1") !== "%PDF-") throw fail(400, "O ficheiro não é um PDF.");
                const { source, result } = await verifyProof(buffer, "teste.pdf", store);
                return ok(200, { source, result });
            }
            return false;
        } catch (error) {
            sendJson(res, error.status || 500, { error: error.status ? error.message : "Erro no servidor.", needed: error.needed, available: error.available });
            if (!error.status) console.error("[billing]", error);
            return true;
        }
    }

    return { handle, requireActiveSchool, accessFor, charge, refund, priceFor, applyCredits, creditOrder, getSettings };
};
