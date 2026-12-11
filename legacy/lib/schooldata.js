"use strict";

// Pautas, novos alunos e pedidos de vinculação das escolas; consulta pública e área do aluno.
// Regras: leituras limitadas a 10 registos (para poupar leituras no Firestore) — para ver outros usa-se a pesquisa;
// créditos só são gastos nas acções ligadas a avisos (publicar pauta, autorizar aulas práticas, aceitar vinculação).
const sec = require("./security");
const mailer = require("./mailer");
const { normalizeBI, trigrams, scoreCandidate } = require("./bi-match");

const ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const DOC_STATES = new Set(["aprovado", "pendente", "devolvido"]);
const NEW_STATES = new Set(["pendente", "autorizado", "devolvido"]);
const LIST_LIMIT = 10;
const MAX_BATCH = 200;
const MAX_BI_CHECK_ROWS = 200;
const BI_IN_BATCH = 30;
const MAX_BI_QUERY_CHUNKS = 12;
const MAX_BI_CANDIDATES = 600;
const COST = { publish: 1, authorize: 1, link: 1 };

module.exports = function createSchoolData(store, auth, billing) {
    const fail = (status, message, extra) => Object.assign(new Error(message), { status }, extra || {});
    const validDate = value => DATE_RE.test(value) && !Number.isNaN(new Date(value + "T00:00:00Z").getTime());
    const text = (value, max, label, required = true) => {
        const out = String(value ?? "").trim().replace(/\s+/g, " ");
        if (required && !out) throw fail(400, `${label}: campo obrigatório.`);
        if (out.length > max) throw fail(400, `${label}: máximo ${max} caracteres.`);
        return out;
    };
    const iso = value => { const date = new Date(value); return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString(); };
    const docId = (schoolId, id) => `${schoolId}_${id}`;

    const derived = (item, schoolId) => ({
        schoolCreated: `${schoolId}|${item.criado_em}`,
        schoolBi: `${schoolId}|${item.biKey}`,
        schoolName: `${schoolId}|${sec.nameKey(item.nome_aluno)}`
    });
    const strip = ({ schoolId, biKey, schoolCreated, schoolBi, schoolName, publishCharged, authorizeCharged, nameKey, ...rest }) => rest;

    function cleanRecord(raw, schoolId, index) {
        if (!raw || typeof raw !== "object" || !ID_RE.test(String(raw.id))) throw fail(400, `Registo ${index + 1}: identificador inválido.`);
        const bi = text(raw.numero_bi, 40, "BI");
        const record = {
            id: String(raw.id), schoolId,
            nome_aluno: text(raw.nome_aluno, 150, "Nome"), numero_bi: bi, biKey: sec.normBI(bi),
            data_exame: String(raw.data_exame || ""), local_exame: text(raw.local_exame, 120, "Local", false), hora_exame: String(raw.hora_exame || ""),
            estado_documentos: DOC_STATES.has(raw.estado_documentos) ? raw.estado_documentos : (raw.autorizado_dtsp === true ? "aprovado" : "pendente"),
            motivo_devolucao: text(raw.motivo_devolucao, 500, "Motivo", false),
            autorizado_dtsp: raw.autorizado_dtsp === true, publicado: raw.publicado !== false,
            origem: text(raw.origem, 40, "Origem", false),
            criado_em: iso(raw.criado_em), atualizado_em: iso(raw.atualizado_em)
        };
        if (record.biKey.length < 3) throw fail(400, `Registo ${index + 1}: BI inválido.`);
        if (!validDate(record.data_exame)) throw fail(400, `Registo ${index + 1}: data do exame inválida.`);
        if (!TIME_RE.test(record.hora_exame)) throw fail(400, `Registo ${index + 1}: hora do exame inválida.`);
        return record;
    }

    function cleanNewStudent(raw, schoolId, index) {
        if (!raw || typeof raw !== "object" || !ID_RE.test(String(raw.id))) throw fail(400, `Aluno ${index + 1}: identificador inválido.`);
        const bi = text(raw.numero_bi, 40, "BI");
        const item = {
            id: String(raw.id), schoolId,
            nome_aluno: text(raw.nome_aluno, 150, "Nome"), numero_bi: bi, biKey: sec.normBI(bi),
            escola: text(raw.escola, 120, "Escola"), data_pedido: String(raw.data_pedido || ""),
            estado: NEW_STATES.has(raw.estado) ? raw.estado : "pendente",
            criado_em: iso(raw.criado_em), atualizado_em: iso(raw.atualizado_em)
        };
        if (item.biKey.length < 3) throw fail(400, `Aluno ${index + 1}: BI inválido.`);
        if (!validDate(item.data_pedido)) throw fail(400, `Aluno ${index + 1}: data do pedido inválida.`);
        return item;
    }

    const same = (a, b, fields) => fields.every(field => String(a[field] ?? "") === String(b[field] ?? ""));
    const RECORD_NOTIFY = ["data_exame", "local_exame", "hora_exame", "estado_documentos", "motivo_devolucao"];

    /* ---------------- leituras (no máximo 10; o resto encontra-se pesquisando) ---------------- */

    async function listWindow(name, schoolId, q) {
        const key = sec.nameKey(q);
        const bi = sec.normBI(q);
        if (!key && !bi) return store.queryPrefix(name, "schoolCreated", `${schoolId}|`, { limit: LIST_LIMIT, dir: "desc" });
        const found = await Promise.all([
            bi.length >= 2 ? store.queryPrefix(name, "schoolBi", `${schoolId}|${bi}`, { limit: LIST_LIMIT }) : [],
            key.length >= 2 ? store.queryPrefix(name, "schoolName", `${schoolId}|${key}`, { limit: LIST_LIMIT }) : []
        ]);
        const unique = new Map();
        found.flat().forEach(row => unique.set(row.id, row));
        return [...unique.values()].sort((a, b) => String(b.criado_em).localeCompare(String(a.criado_em))).slice(0, LIST_LIMIT);
    }

    async function schoolStats(schoolId) {
        const base = [["schoolId", "==", schoolId]];
        const [exams, published, approved, pending, newStudents, links, notices] = await Promise.all([
            store.count("records", base),
            store.count("records", [...base, ["publicado", "==", true]]),
            store.count("records", [...base, ["estado_documentos", "==", "aprovado"]]),
            store.count("records", [...base, ["estado_documentos", "==", "pendente"]]),
            store.count("newStudents", base),
            store.count("students", [...base, ["linkStatus", "==", "pendente"]]),
            store.count("notices", base)
        ]);
        return { exams, published, approved, pending, newStudents, pendingLinks: links, pendingNotices: notices };
    }

    const studentsByBi = biKey => store.query("students", [["biKey", "==", biKey]]);
    // Só avisamos alunos vinculados (pedido aceite) a esta mesma escola.
    const eligible = (students, school) => students.filter(student => student.email && student.linkStatus === "ativo" && student.schoolId === school.id);
    const studentLink = () => `${sec.publicOrigin()}/aluno/entrar`;

    async function verifyStudentBIs(school, rows) {
        const startedAt = Date.now();
        const metrics = { analyzed: rows.length, exact: 0, approximate: 0, ambiguous: 0, candidates: 0, queries: 0, documentsRead: 0 };
        const results = new Map(rows.map(row => [row.id, { id: row.id, status: "none", matches: [] }]));
        const normalizedRows = rows.map(row => ({ ...row, biKey: normalizeBI(row.bi) }));
        const uniqueBIs = [...new Set(normalizedRows.map(row => row.biKey).filter(bi => bi.length >= 3 && bi.length <= 40))];
        if (!uniqueBIs.length) return { results: [...results.values()], metrics };

        const exactByBI = new Map(uniqueBIs.map(bi => [bi, []]));
        let exactReadBudget = MAX_BI_CHECK_ROWS;
        let exactOverflow = false;
        for (let offset = 0; offset < uniqueBIs.length; offset += BI_IN_BATCH) {
            const remainingReads = exactReadBudget;
            if (remainingReads <= 0) { exactOverflow = true; break; }
            const batch = uniqueBIs.slice(offset, offset + BI_IN_BATCH);
            metrics.queries += 1;
            const students = await store.query("students", [
                ["schoolId", "==", school.id], ["linkStatus", "==", "ativo"], ["biKey", "in", batch]
            ], { limit: remainingReads + 1 });
            metrics.documentsRead += students.length;
            if (students.length > remainingReads) exactOverflow = true;
            exactReadBudget -= Math.min(students.length, remainingReads);
            students.slice(0, remainingReads).forEach(student => {
                if (student.schoolId !== school.id || student.linkStatus !== "ativo") return;
                const bi = normalizeBI(student.biKey || student.bi);
                if (exactByBI.has(bi)) exactByBI.get(bi).push(student);
            });
            if (exactOverflow) break;
        }

        const exactRows = new Set();
        normalizedRows.forEach(row => {
            if (!row.biKey || row.biKey.length < 3 || row.biKey.length > 40) {
                results.set(row.id, { id: row.id, status: "invalid", matches: [] });
                return;
            }
            const matches = exactByBI.get(row.biKey) || [];
            if (!matches.length) return;
            exactRows.add(row.id);
            metrics.exact += 1;
            results.set(row.id, { id: row.id, status: "exact", matches: matches.slice(0, 3).map(student => ({ name: student.name || "", bi: student.bi || student.biKey })) });
        });

        const unmatched = normalizedRows.filter(row => row.biKey.length >= 3 && row.biKey.length <= 40 && !exactRows.has(row.id));
        const grams = [...new Set(unmatched.flatMap(row => trigrams(row.biKey)))];
        const maxQueryGrams = BI_IN_BATCH * MAX_BI_QUERY_CHUNKS;
        const gramsTruncated = grams.length > maxQueryGrams;
        const candidateById = new Map();
        let candidateOverflow = false;
        let fuzzyDocumentsRead = 0;
        for (let offset = 0; offset < Math.min(grams.length, maxQueryGrams); offset += BI_IN_BATCH) {
            const remainingReads = MAX_BI_CANDIDATES - fuzzyDocumentsRead;
            if (remainingReads <= 0 || candidateById.size >= MAX_BI_CANDIDATES) { candidateOverflow = true; break; }
            const batch = grams.slice(offset, offset + BI_IN_BATCH);
            metrics.queries += 1;
            const students = await store.query("students", [
                ["schoolId", "==", school.id], ["linkStatus", "==", "ativo"], ["biNgrams", "array-contains-any", batch]
            ], { limit: remainingReads + 1 });
            metrics.documentsRead += students.length;
            fuzzyDocumentsRead += Math.min(students.length, remainingReads);
            if (students.length > remainingReads) candidateOverflow = true;
            students.forEach(student => {
                if (student.schoolId === school.id && student.linkStatus === "ativo") candidateById.set(student.id, student);
            });
            if (candidateById.size > MAX_BI_CANDIDATES) candidateOverflow = true;
            if (candidateOverflow) break;
        }

        const rankedCandidates = row => [...candidateById.values()]
            .map(student => scoreCandidate(row, student))
            .filter(Boolean)
            .sort((left, right) => right.score - left.score || left.biDistance - right.biDistance || right.nameSimilarity - left.nameSimilarity);

        // Accounts created before biNgrams existed cannot appear in the array
        // query. If it leaves any row without a plausible BI candidate, perform
        // one bounded, school-scoped recovery query. The total fuzzy read budget
        // (including the ngram queries above) remains capped at 600 documents.
        const needsLegacyRecovery = unmatched.some(row => rankedCandidates(row).length === 0);
        const remainingRecoveryReads = MAX_BI_CANDIDATES - fuzzyDocumentsRead;
        if (needsLegacyRecovery && remainingRecoveryReads > 0 && !candidateOverflow) {
            metrics.queries += 1;
            const legacyStudents = await store.query("students", [
                ["schoolId", "==", school.id], ["linkStatus", "==", "ativo"]
            ], { limit: remainingRecoveryReads + 1 });
            metrics.documentsRead += legacyStudents.length;
            if (legacyStudents.length > remainingRecoveryReads) candidateOverflow = true;
            legacyStudents.slice(0, remainingRecoveryReads).forEach(student => {
                if (student.schoolId === school.id && student.linkStatus === "ativo") candidateById.set(student.id, student);
            });
            if (candidateById.size > MAX_BI_CANDIDATES) candidateOverflow = true;
        }
        metrics.candidates = candidateById.size;

        unmatched.forEach(row => {
            if (exactOverflow || candidateOverflow || gramsTruncated) {
                results.set(row.id, { id: row.id, status: "unavailable", matches: [] });
                return;
            }
            const possible = rankedCandidates(row);
            if (!possible.length) return;
            const ambiguous = possible.length > 1 && (possible[0].score - possible[1].score <= 4);
            const matches = (ambiguous ? possible.filter(match => possible[0].score - match.score <= 4) : possible.slice(0, 1))
                .slice(0, 3)
                .map(({ name, bi, score, biDistance, biSimilarity, confidence }) => ({ name, bi, score, biDistance, biSimilarity, confidence }));
            if (ambiguous) {
                metrics.ambiguous += 1;
                results.set(row.id, { id: row.id, status: "ambiguous", matches });
            } else {
                metrics.approximate += 1;
                results.set(row.id, { id: row.id, status: "approximate", matches });
            }
        });
        metrics.elapsedMs = Date.now() - startedAt;
        console.info("[bi-check]", JSON.stringify(metrics));
        return { results: [...results.values()], metrics };
    }

    async function examMessages(school, changes) {
        const messages = [];
        for (const { item, old } of changes) {
            if (!item.publicado) continue;
            if (old && old.publicado && same(old, item, RECORD_NOTIFY)) continue;
            for (const student of eligible(await studentsByBi(item.biKey), school)) {
                messages.push({ to: student.email, meta: { kind: "exam", name: student.name, bi: student.bi }, ...mailer.templates.examPublished({ name: student.name, school: school.name, record: item, link: studentLink() }) });
            }
        }
        return messages;
    }

    async function classMessages(school, changes) {
        const messages = [];
        for (const { item, old } of changes) {
            if (item.estado === "pendente" || (old && old.estado === item.estado)) continue;
            const template = item.estado === "autorizado" ? mailer.templates.classesStarted : mailer.templates.documentsReturned;
            for (const student of eligible(await studentsByBi(item.biKey), school)) messages.push({ to: student.email, meta: { kind: item.estado === "autorizado" ? "classes" : "documents", name: student.name, bi: student.bi }, ...template({ name: student.name, school: school.name, link: studentLink() }) });
        }
        return messages;
    }

    /* ---------------- avisos que falharam: lista de pendentes ---------------- */

    const NOTICE_KIND = { exam: "Pauta publicada", classes: "Aulas práticas", documents: "Documentos devolvidos", link: "Pedido aceite" };
    const maskEmail = email => String(email).replace(/^(.).*(@.*)$/, "$1***$2");
    const busyError = text => /limite|timeout|tempo limite|indisponível/i.test(String(text));

    async function saveNotice(school, message, error) {
        // Identificador determinístico para a mesma notificação não gerar pendentes duplicados.
        const id = "av-" + sec.sha256(`${school.id}|${message.meta?.kind || "exam"}|${message.to}|${message.subject}`).slice(0, 40);
        const createdAt = new Date().toISOString();
        const existing = await store.get("notices", id);
        await store.set("notices", id, {
            id, schoolId: school.id, schoolCreated: `${school.id}|${existing?.createdAt || createdAt}`, createdAt: existing?.createdAt || createdAt, attempts: (existing?.attempts || 0) + 1, lastTryAt: createdAt,
            kind: message.meta?.kind || "exam", name: message.meta?.name || "", bi: message.meta?.bi || "",
            to: message.to, subject: message.subject, html: message.html, text: message.text,
            busy: busyError(error), lastError: String(error || "Falha no envio").slice(0, 200)
        });
    }

    // Envia e devolve quantos foram enviados; os que falharem ficam guardados para a escola tentar mais tarde.
    async function dispatch(school, messages) {
        if (!messages.length) return { total: 0, sent: 0, failed: 0 };
        const out = await mailer.sendBatch(messages.map(({ to, subject, html, text }) => ({ to, subject, html, text })));
        const failed = messages.map((message, index) => ({ message, result: out.results[index] })).filter(item => !item.result?.ok);
        const stored = await Promise.all(failed.map(async item => {
            try { await saveNotice(school, item.message, item.result?.error); return true; }
            catch (error) { console.error(`[avisos] Falha ao guardar pendente (${item.result?.category || "email"}): ${error.message}`); return false; }
        }));
        console.log(`[avisos] ${school.name}: Brevo aceitou ${out.sent}/${messages.length}; pendentes guardados ${stored.filter(Boolean).length}; falhas de armazenamento ${stored.filter(ok => !ok).length}`);
        return { total: messages.length, sent: out.sent, failed: failed.length, pendingStored: stored.filter(Boolean).length };
    }

    function noticeReason(value) {
        const error = String(value || "").toLowerCase();
        if (/autentica|credential|unauthorized|401/.test(error)) return "Falha de autenticação do serviço de e-mail.";
        if (/remetente|sender|403/.test(error)) return "Remetente não autorizado no serviço de e-mail.";
        if (/endereço|email|recipient|address|400/.test(error)) return "Endereço de e-mail inválido ou recusado.";
        if (/limite|rate|429/.test(error)) return "Limite de envios atingido.";
        if (/timeout|tempo limite/.test(error)) return "Tempo limite ao contactar o serviço de e-mail.";
        if (/indisponível|unavailable|5\d\d/.test(error)) return "Serviço de e-mail temporariamente indisponível.";
        if (/configura/.test(error)) return "Serviço de e-mail por configurar.";
        return "Falha no envio. Tente novamente mais tarde.";
    }
    const noticeView = row => ({ id: row.id, kind: NOTICE_KIND[row.kind] || "Aviso", name: row.name, bi: row.bi, to: maskEmail(row.to), createdAt: row.createdAt, attempts: row.attempts || 1, busy: Boolean(row.busy), reason: noticeReason(row.lastError), lastTryAt: row.lastTryAt });
    const countNotices = schoolId => store.count("notices", [["schoolId", "==", schoolId]]);

    async function listNotices(school) {
        const [rows, pending] = await Promise.all([store.queryPrefix("notices", "schoolCreated", `${school.id}|`, { limit: LIST_LIMIT }), countNotices(school.id)]);
        return { notices: rows.map(noticeView), pending, limit: LIST_LIMIT };
    }

    // Tenta reenviar (no máximo 20 de cada vez, para não voltar a pesar no serviço de e-mail).
    async function retryNotices(school, ids) {
        if (!sec.hit(`notices:${school.id}`, 20, 3600000)) throw fail(429, "Já tentou várias vezes. Aguarde um pouco e volte a tentar mais tarde.");
        let rows;
        if (Array.isArray(ids) && ids.length) rows = (await Promise.all(ids.slice(0, 20).map(id => store.get("notices", String(id))))).filter(row => row && row.schoolId === school.id);
        else rows = await store.queryPrefix("notices", "schoolCreated", `${school.id}|`, { limit: 20 });
        if (!rows.length) return { sent: 0, failed: 0, pending: await countNotices(school.id) };
        const out = await mailer.sendBatch(rows.map(({ to, subject, html, text }) => ({ to, subject, html, text })));
        const now = new Date().toISOString();
        await Promise.all(rows.map((row, index) => out.results[index].ok
            ? store.del("notices", row.id)
            : store.update("notices", row.id, { attempts: (row.attempts || 1) + 1, lastTryAt: now, lastError: String(out.results[index].error || "").slice(0, 200), busy: busyError(out.results[index].error) })));
        return { sent: out.sent, failed: out.failed, pending: await countNotices(school.id), errors: [...new Set(out.results.filter(row => !row.ok).map(row => row.error))] };
    }

    /* ---------------- gravação em lote (com cobrança de créditos) ---------------- */

    async function batch(school, kind, body) {
        const isRecords = kind === "records";
        const name = isRecords ? "records" : "newStudents";
        const upserts = Array.isArray(body.upserts) ? body.upserts : [];
        const deletes = Array.isArray(body.deletes) ? body.deletes : [];
        if (upserts.length > MAX_BATCH || deletes.length > MAX_BATCH) throw fail(400, `No máximo ${MAX_BATCH} alterações de cada vez.`);
        const incoming = upserts.map((raw, index) => (isRecords ? cleanRecord : cleanNewStudent)(raw, school.id, index));
        if (new Set(incoming.map(item => item.id)).size !== incoming.length) throw fail(400, "Identificadores repetidos.");
        const removeIds = deletes.map(String).filter(id => ID_RE.test(id));

        const existing = await Promise.all(incoming.map(item => store.get(name, docId(school.id, item.id))));
        if (!isRecords) {
            for (const [index, item] of incoming.entries()) {
                const clash = await store.query("newStudents", [["schoolBi", "==", `${school.id}|${item.biKey}`]], { limit: 2 });
                if (clash.some(row => row.id !== item.id)) throw fail(400, `Já existe um pedido com o BI ${incoming[index].numero_bi}.`);
            }
        }

        // quanto custa: cada pauta publicada pela 1.ª vez / cada aluno autorizado pela 1.ª vez
        const chargeable = incoming.filter((item, index) => isRecords ? (item.publicado && !existing[index]?.publishCharged) : (item.estado === "autorizado" && !existing[index]?.authorizeCharged));
        const cost = chargeable.length * (isRecords ? COST.publish : COST.authorize);
        const charge = await billing.charge(school, cost, isRecords ? "Publicação de pautas" : "Alunos autorizados para aulas práticas");
        const chargedIds = new Set(chargeable.map(item => item.id));

        const changes = [];
        try {
            for (const [index, item] of incoming.entries()) {
                const old = existing[index];
                if (old && same(old, item, isRecords ? ["nome_aluno", "numero_bi", "data_exame", "local_exame", "hora_exame", "estado_documentos", "motivo_devolucao", "autorizado_dtsp", "publicado", "origem"] : ["nome_aluno", "numero_bi", "escola", "data_pedido", "estado"]) && !chargedIds.has(item.id)) continue;
                const doc = {
                    ...item, criado_em: old?.criado_em || item.criado_em, nameKey: sec.nameKey(item.nome_aluno),
                    ...(isRecords ? { publishCharged: Boolean(old?.publishCharged || item.publicado) } : { authorizeCharged: Boolean(old?.authorizeCharged || item.estado === "autorizado") })
                };
                Object.assign(doc, derived(doc, school.id));
                await store.set(name, docId(school.id, item.id), doc);
                changes.push({ item: doc, old });
            }
            for (const id of removeIds) await store.del(name, docId(school.id, id));
        } catch (error) {
            await billing.refund(school, charge.charged, "Falha ao guardar");
            throw error;
        }
        const notices = await dispatch(school, isRecords ? await examMessages(school, changes) : await classMessages(school, changes));
        return { ok: true, saved: changes.length, removed: removeIds.length, charged: charge.charged, free: charge.free, credits: charge.credits, notified: notices.sent, notices, pendingNotices: notices.failed ? await countNotices(school.id) : undefined };
    }

    /* ---------------- consulta ---------------- */

    const publicRecord = ({ id, schoolId, biKey, criado_em, atualizado_em, autorizado_dtsp, origem, schoolCreated, schoolBi, schoolName, publishCharged, nameKey, ...rest }) => rest;

    async function lookup(biKey) {
        const [records, newOnes] = await Promise.all([
            store.query("records", [["biKey", "==", biKey], ["publicado", "==", true]], { limit: 30 }),
            store.query("newStudents", [["biKey", "==", biKey]], { limit: 10 })
        ]);
        const latest = newOnes.sort((a, b) => String(b.atualizado_em).localeCompare(String(a.atualizado_em)))[0] || null;
        return {
            records: records.sort((a, b) => String(b.data_exame).localeCompare(String(a.data_exame))).slice(0, LIST_LIMIT).map(publicRecord),
            newStudent: latest ? { nome_aluno: latest.nome_aluno, numero_bi: latest.numero_bi, escola: latest.escola, data_pedido: latest.data_pedido, estado: latest.estado } : null
        };
    }

    /* ---------------- vinculação de alunos ---------------- */

    const linkView = row => ({ id: row.id, name: row.name, bi: row.bi, email: row.email, phone: row.phone || "", requestedAt: row.createdAt, linkedAt: row.linkedAt || "", status: row.linkStatus });

    async function listLinks(school, status) {
        const wanted = ["pendente", "ativo", "recusado"].includes(status) ? status : "pendente";
        const rows = await store.query("students", [["schoolId", "==", school.id], ["linkStatus", "==", wanted]], { limit: LIST_LIMIT });
        return { requests: rows.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).map(linkView), status: wanted };
    }

    async function decideLink(school, studentId, action) {
        const student = await store.get("students", studentId);
        if (!student || student.schoolId !== school.id) throw fail(404, "Pedido não encontrado.");
        if (action === "reject") {
            if (student.linkStatus === "ativo") throw fail(409, "Este aluno já está vinculado.");
            await store.update("students", student.id, { linkStatus: "recusado" });
            return { ok: true, status: "recusado", credits: Number(school.credits || 0) };
        }
        if (student.linkStatus === "ativo") throw fail(409, "Este pedido já foi aceite.");
        const charge = await billing.charge(school, COST.link, "Aceitar pedido de vinculação", student.id);
        try { await store.update("students", student.id, { linkStatus: "ativo", linkedAt: new Date().toISOString() }); }
        catch (error) { await billing.refund(school, charge.charged, "Falha ao aceitar pedido"); throw error; }
        const mail = { to: student.email, meta: { kind: "link", name: student.name, bi: student.bi }, ...mailer.templates.linkAccepted({ name: student.name, school: school.name, link: studentLink() }) };
        const notices = await dispatch(school, [mail]);
        return { ok: true, status: "ativo", charged: charge.charged, free: charge.free, credits: charge.credits, notices };
    }

    /* ---------------- rotas ---------------- */

    async function handle(req, res, pathname, { readJson, sendJson, url }) {
        const method = req.method;
        const known = pathname.startsWith("/api/school/") && !/^\/api\/school\/(billing|payments|plans|profile)/.test(pathname) || pathname === "/api/student/overview" || pathname === "/api/public/consult";
        if (!known) return false;
        const ok = (status, value) => { sendJson(res, status, value); return true; };
        try {
            if (pathname === "/api/public/consult" && method === "GET") {
                if (!sec.hit(`consult:${sec.clientIp(req)}`, 30, 60000)) throw fail(429, "Demasiadas consultas. Aguarde um minuto.");
                const biKey = sec.normBI(url.searchParams.get("bi"));
                if (biKey.length < 3 || biKey.length > 40) throw fail(400, "Indique um número de BI válido.");
                return ok(200, await lookup(biKey));
            }
            if (pathname === "/api/student/overview" && method === "GET") {
                const student = await auth.getStudent(req);
                if (!student) throw fail(401, "Inicie sessão como aluno.");
                const view = await auth.publicStudent(student);
                if (view.linkStatus !== "ativo") return ok(200, { student: view, link: { status: view.linkStatus, schoolName: view.schoolName, schoolCode: view.schoolCode }, records: [], newStudent: null });
                return ok(200, { student: view, link: { status: "ativo", schoolName: view.schoolName, schoolCode: view.schoolCode }, ...(await lookup(student.biKey)) });
            }

            const school = await auth.getSchool(req);
            if (!school) throw fail(401, "Sessão da escola não reconhecida. Inicie sessão novamente.");

            if (pathname === "/api/school/verify-bis" && method === "POST") {
                const body = await readJson(req, 256 * 1024);
                if (!body || !Array.isArray(body.rows) || body.rows.length > MAX_BI_CHECK_ROWS) throw fail(400, `Envie uma lista com até ${MAX_BI_CHECK_ROWS} linhas.`);
                const seenIds = new Set();
                const rows = body.rows.map((raw, index) => {
                    if (!raw || typeof raw !== "object" || !ID_RE.test(String(raw.id || ""))) throw fail(400, `Linha ${index + 1}: identificador inválido.`);
                    if (seenIds.has(raw.id)) throw fail(400, "A lista contém identificadores repetidos.");
                    seenIds.add(raw.id);
                    if (typeof raw.name !== "string" || typeof raw.bi !== "string" || raw.name.length > 150 || raw.bi.length > 40) throw fail(400, `Linha ${index + 1}: dados inválidos.`);
                    return { id: raw.id, nome_aluno: raw.name.trim(), bi: raw.bi.trim() };
                });
                const checked = await verifyStudentBIs(school, rows);
                return ok(200, { results: checked.results });
            }

            if (pathname === "/api/school/data" && method === "GET") {
                const [records, newStudents, stats, access] = await Promise.all([listWindow("records", school.id, ""), listWindow("newStudents", school.id, ""), schoolStats(school.id), billing.accessFor(school)]);
                return ok(200, { records: records.map(strip), newStudents: newStudents.map(strip), stats, access, limit: LIST_LIMIT });
            }
            if (pathname === "/api/school/records" && method === "GET") return ok(200, { records: (await listWindow("records", school.id, url.searchParams.get("q"))).map(strip), limit: LIST_LIMIT });
            if (pathname === "/api/school/new-students" && method === "GET") return ok(200, { newStudents: (await listWindow("newStudents", school.id, url.searchParams.get("q"))).map(strip), limit: LIST_LIMIT });
            if (pathname === "/api/school/stats" && method === "GET") return ok(200, { stats: await schoolStats(school.id), access: await billing.accessFor(school) });
            if (pathname === "/api/school/links" && method === "GET") return ok(200, { ...(await listLinks(school, url.searchParams.get("status"))), limit: LIST_LIMIT, pendingCount: await store.count("students", [["schoolId", "==", school.id], ["linkStatus", "==", "pendente"]]) });
            if (pathname === "/api/school/export" && method === "GET") {   // só quando a escola pede explicitamente
                const [records, newStudents] = await Promise.all([store.query("records", [["schoolId", "==", school.id]]), store.query("newStudents", [["schoolId", "==", school.id]])]);
                return ok(200, { records: records.map(strip), newStudents: newStudents.map(strip) });
            }
            if (pathname === "/api/school/notices" && method === "GET") return ok(200, await listNotices(school));
            if (pathname === "/api/school/notices/retry" && method === "POST") return ok(200, await retryNotices(school, (await readJson(req, 4096)).ids));
            const discard = pathname.match(/^\/api\/school\/notices\/([^/]+)\/discard$/);
            if (discard && method === "POST") {
                const row = await store.get("notices", decodeURIComponent(discard[1]));
                if (!row || row.schoolId !== school.id) throw fail(404, "Aviso não encontrado.");
                await store.del("notices", row.id);
                return ok(200, { ok: true, pending: await countNotices(school.id) });
            }
            if (pathname === "/api/school/records/batch" && method === "POST") return ok(200, await batch(school, "records", await readJson(req, 2 * 1024 * 1024)));
            if (pathname === "/api/school/new-students/batch" && method === "POST") return ok(200, await batch(school, "new-students", await readJson(req, 1024 * 1024)));
            const link = pathname.match(/^\/api\/school\/links\/([^/]+)\/(accept|reject)$/);
            if (link && method === "POST") return ok(200, await decideLink(school, decodeURIComponent(link[1]), link[2]));
            return false;
        } catch (error) {
            sendJson(res, error.status || 500, { error: error.status ? error.message : "Erro no servidor.", needed: error.needed, available: error.available });
            if (!error.status) console.error("[dados]", error);
            return true;
        }
    }

    return { handle };
};
