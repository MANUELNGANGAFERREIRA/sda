/* RotaCarta · Créditos e pagamento da escola (cliente) */
"use strict";

const billing = { state: null, qty: 0, uploading: false, lastResult: null };

const fmtKz = value => Number(value || 0).toLocaleString("pt-AO", { maximumFractionDigits: 2 }).replace(/\u00a0/g, " ") + " Kz";
const fmtDay = iso => iso ? new Date(iso).toLocaleDateString("pt-PT") : "—";
const fmtDateTime = iso => iso ? new Date(iso).toLocaleString("pt-PT", { dateStyle: "short", timeStyle: "short" }) : "—";

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
}

// A autenticação da escola vai num cookie HttpOnly; já não são precisos cabeçalhos.
function schoolHeaders() { return {}; }

/* ---------------- Estado de acesso (créditos / plano gratuito) ---------------- */

const schoolAccess = { credits: 0, freeActive: false, free: null, active: false, suspended: false, known: false };

function setAccess(access) {
    if (!access) return;
    Object.assign(schoolAccess, { credits: Number(access.credits || 0), freeActive: Boolean(access.freeActive), free: access.free || null, active: Boolean(access.active), suspended: Boolean(access.suspended), known: true });
    applyAccessUi();
}

// Chamado depois de gravações que gastaram créditos.
function setCredits(credits, free) {
    if (typeof credits === "number") schoolAccess.credits = credits;
    if (typeof free === "boolean" && free) schoolAccess.freeActive = true;
    schoolAccess.active = schoolAccess.freeActive || schoolAccess.credits > 0;
    applyAccessUi();
}

function creditsLabel() { return schoolAccess.freeActive ? "Gratuito" : String(schoolAccess.credits); }

function applyAccessUi() {
    const path = typeof currentPath === "function" ? currentPath() : "";
    const onSchoolPage = ["/escola", "/escola/novos-alunos", "/escola/pedidos", "/escola/plano"].includes(path);
    document.querySelectorAll("[data-credits-chip]").forEach(chip => {
        chip.textContent = schoolAccess.known ? (schoolAccess.freeActive ? `Plano gratuito até ${fmtDay(schoolAccess.free?.until)}` : `Créditos: ${schoolAccess.credits}`) : "";
        chip.classList.toggle("hidden", !schoolAccess.known);
        chip.classList.toggle("low", schoolAccess.known && !schoolAccess.freeActive && schoolAccess.credits <= 3);
    });
    document.querySelectorAll("[data-plan-pill]").forEach(pill => {
        pill.textContent = schoolAccess.known ? (schoolAccess.freeActive ? "grátis" : String(schoolAccess.credits)) : "";
        pill.classList.toggle("hidden", !schoolAccess.known);
        pill.classList.toggle("bad", schoolAccess.known && !schoolAccess.active);
    });
    const noAccess = Boolean(onSchoolPage && schoolAccess.known && !schoolAccess.active);
    document.body.classList.toggle("plan-locked", noAccess);
    document.querySelectorAll("[data-plan-lock]").forEach(box => box.classList.toggle("hidden", !(noAccess && path !== "/escola/plano")));
    document.querySelectorAll("[data-lockable]").forEach(panel => {
        panel.classList.toggle("is-locked", noAccess);
        if (noAccess) panel.setAttribute("inert", ""); else panel.removeAttribute("inert");
    });
    document.querySelectorAll("[data-plan-lock-text]").forEach(node => {
        node.textContent = schoolAccess.suspended
            ? "A conta da escola está suspensa. Contacte a RotaCarta."
            : "Sem créditos. Compre créditos para ler pautas com IA e para publicar pautas, autorizar aulas práticas e aceitar pedidos de alunos.";
    });
}

// Pré-verificação antes de uma acção que gasta créditos.
function needCredits(amount, what = "esta acção") {
    if (schoolAccess.freeActive || schoolAccess.credits >= amount) return true;
    if (confirm(`Para ${what} precisa de ${amount} crédito(s) e tem ${schoolAccess.credits}.\n\nQuer ir comprar créditos agora?`)) navigate("/escola/plano");
    return false;
}

function requireAccess() {
    if (schoolAccess.active) return true;
    alert("Precisa de créditos (ou de um plano gratuito activo) para ler pautas com IA. Vamos levá-lo à página de créditos.");
    navigate("/escola/plano");
    return false;
}

function billingActive() { return schoolAccess.active; }

async function refreshBilling() {
    if (typeof schoolSession === "undefined" || !schoolSession) { billing.state = null; schoolAccess.known = false; applyAccessUi(); return null; }
    try {
        const response = await fetch("/api/school/billing", { credentials: "same-origin" });
        if (!response.ok) throw new Error("billing");
        billing.state = await response.json();
        billing.state.error = false;
        setAccess(billing.state.school.access);
    } catch {
        billing.state = { school: { access: {} }, pricing: null, freePlans: [], payments: [], paymentInfo: null, configured: false, error: true };
    }
    applyAccessUi();
    return billing.state;
}

/* ---------------- Preços ---------------- */

function priceFor(credits, pricing) {
    const tiers = (pricing.tiers || []).filter(tier => credits >= tier.min).sort((a, b) => b.min - a.min);
    const discount = tiers[0]?.discount || 0;
    const gross = credits * pricing.unitPrice;
    return { credits, discount, gross, total: Math.round(gross * (100 - discount) / 100) };
}

/* ---------------- Página «Créditos e pagamento» ---------------- */

function statusBanner() {
    const a = schoolAccess;
    const box = el("div", "plan-status " + (a.active ? "ok" : "off"));
    const text = el("div");
    if (a.suspended) text.append(el("strong", "", "Conta suspensa"), el("span", "", "Contacte a RotaCarta para regularizar a situação."));
    else if (a.freeActive) text.append(el("strong", "", `Plano gratuito activo até ${fmtDay(a.free.until)}`), el("span", "", `${a.free.daysLeft} dia(s) restante(s). Durante este período nada gasta créditos. Tem ${a.credits} crédito(s) guardados.`));
    else text.append(el("strong", "", `${a.credits} crédito(s) disponíveis`), el("span", "", a.credits > 0 ? "Cada pauta publicada, aluno autorizado para aulas práticas e pedido de vinculação aceite gasta 1 crédito." : "Sem créditos: compre créditos abaixo para publicar pautas, autorizar alunos e aceitar pedidos."));
    box.append(el("i", "fa-solid " + (a.active ? "fa-coins" : "fa-circle-exclamation")), text);
    return box;
}

function copyButton(value) {
    const button = el("button", "btn btn-sm btn-secondary ms-2", "Copiar");
    button.type = "button";
    button.addEventListener("click", async () => {
        try { await navigator.clipboard.writeText(value); button.textContent = "Copiado"; setTimeout(() => button.textContent = "Copiar", 1500); } catch { /* sem permissão */ }
    });
    return button;
}

function payRow(label, value, copy) {
    const row = el("div", "pay-row");
    row.append(el("span", "k", label));
    const v = el("span", "v", value || "—");
    if (value && copy) v.appendChild(copyButton(value));
    row.appendChild(v);
    return row;
}

function renderChecks(checks) {
    const list = el("ul", "check-list");
    (checks || []).forEach(item => {
        const li = el("li", item.ok ? "ok" : "bad");
        li.append(el("i", "fa-solid " + (item.ok ? "fa-check" : "fa-xmark")), document.createTextNode(" " + item.label));
        list.appendChild(li);
    });
    return list;
}

function renderResult(result) {
    const wrap = el("div", "pay-result " + result.payment.status);
    const titles = { approved: "Pagamento confirmado", pending: "Comprovativo em análise manual", rejected: "Comprovativo não aceite" };
    wrap.appendChild(el("h3", "", titles[result.payment.status]));
    if (result.payment.status === "approved") wrap.appendChild(el("p", "", `Foram adicionados ${result.payment.creditsAdded} crédito(s). Saldo actual: ${result.access.credits}.`));
    else if (result.payment.status === "pending") wrap.appendChild(el("p", "", "O comprovativo foi guardado e será confirmado pela administração da RotaCarta. Os créditos entram assim que for aprovado."));
    (result.payment.reasons || []).forEach(reason => wrap.appendChild(el("p", "reason", reason)));
    wrap.appendChild(renderChecks(result.payment.checks));
    return wrap;
}

function setUploadProgress(box, percent, label) {
    box.querySelector(".lbl").textContent = label;
    box.querySelector(".pct").textContent = Math.round(percent) + "%";
    box.querySelector(".progress-bar").style.width = percent + "%";
}

function fileToBase64Plain(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(",")[1] || "");
        reader.onerror = () => reject(new Error("Não foi possível ler o ficheiro."));
        reader.readAsDataURL(file);
    });
}

async function submitProof(file, credits, progressBox, resultBox, button) {
    billing.uploading = true;
    button.disabled = true;
    resultBox.replaceChildren();
    progressBox.classList.remove("hidden");
    let percent = 4;
    setUploadProgress(progressBox, percent, "A enviar o comprovativo…");
    const timer = setInterval(() => {
        percent += (92 - percent) * 0.035;
        setUploadProgress(progressBox, percent, percent < 25 ? "A enviar o comprovativo…" : percent < 55 ? "A ler os dados do PDF…" : "A verificar a assinatura digital do Express…");
    }, 300);
    try {
        const pdf = await fileToBase64Plain(file);
        const response = await fetch("/api/school/payments", {
            method: "POST", headers: { "Content-Type": "application/json" }, credentials: "same-origin",
            body: JSON.stringify({ credits, fileName: file.name, pdf }), signal: AbortSignal.timeout(150000)
        });
        const payload = await response.json().catch(() => ({}));
        clearInterval(timer);
        setUploadProgress(progressBox, 100, "Concluído");
        if (!response.ok) throw new Error(payload.error || "Não foi possível analisar o comprovativo.");
        billing.lastResult = payload;
        setAccess(payload.access);
        await refreshBilling();
        billing.uploading = false;
        renderPlanPage(true);
    } catch (error) {
        clearInterval(timer);
        progressBox.classList.add("hidden");
        resultBox.appendChild(el("p", "form-msg err", error.name === "TimeoutError" ? "A verificação demorou demasiado. Tente novamente." : error.message));
    } finally {
        billing.uploading = false;
        button.disabled = false;
    }
}

function panel(title, subtitle) {
    const box = el("div", "panel-box");
    const head = el("div", "ph");
    head.append(el("h2", "", title));
    if (subtitle) head.appendChild(el("p", "", subtitle));
    box.appendChild(head);
    return box;
}

async function renderPlanPage(keepResult = false) {
    const root = document.getElementById("plan-page");
    if (!root) return;
    if (!billing.state) { root.replaceChildren(el("p", "text-muted", "A carregar…")); await refreshBilling(); }
    const state = billing.state;
    const keptResult = keepResult && billing.lastResult ? billing.lastResult : null;
    root.replaceChildren();
    if (state.error) { root.appendChild(el("p", "form-msg err", "Não foi possível ligar ao servidor da RotaCarta.")); return; }
    const pricing = state.pricing;

    root.appendChild(statusBanner());

    /* como funcionam */
    const how = panel("Como funcionam os créditos", "Só gastam créditos as acções que geram um aviso ao aluno. Editar ou eliminar registos é grátis.");
    const list = el("ul", "mb-0");
    [["Publicar a pauta de um aluno", "1 crédito (só da primeira vez; editar depois é grátis)"], ["Autorizar um novo aluno a iniciar aulas práticas", "1 crédito"], ["Aceitar o pedido de vinculação de um aluno", "1 crédito"]].forEach(([a, b]) => { const li = el("li"); li.append(el("strong", "", a + ": "), document.createTextNode(b)); list.appendChild(li); });
    how.appendChild(list);
    root.appendChild(how);

    /* plano gratuito */
    if (state.freePlans.length) {
        const free = panel("Plano gratuito", "Acesso sem pagar nem enviar comprovativo, até à data de expiração. Durante esse período não gasta créditos.");
        const grid = el("div", "row g-3");
        state.freePlans.forEach(plan => {
            const col = el("div", "col-md-6 col-xl-4");
            const card = el("div", "plan-card selected");
            card.append(el("span", "pn", plan.name), el("span", "pp", "Gratuito"), el("span", "pd", `Disponível até ${fmtDay(plan.expiresAt)}`));
            if (plan.description) card.appendChild(el("span", "pt", plan.description));
            const used = (state.freeUsed || []).includes(plan.id);
            const activate = el("button", "btn btn-primary btn-sm mt-3 pill", used ? "Já utilizado" : (schoolAccess.freeActive ? "Plano gratuito já activo" : "Activar plano gratuito"));
            activate.type = "button"; activate.disabled = used || schoolAccess.freeActive;
            const msg = el("div", "mt-2 small");
            activate.addEventListener("click", async () => {
                activate.disabled = true;
                try {
                    const response = await fetch(`/api/school/plans/${encodeURIComponent(plan.id)}/activate`, { method: "POST", headers: { "Content-Type": "application/json" }, credentials: "same-origin", body: "{}" });
                    const payload = await response.json().catch(() => ({}));
                    if (!response.ok) throw new Error(payload.error || "Não foi possível activar o plano.");
                    setAccess(payload.access); await refreshBilling(); billing.lastResult = null; renderPlanPage();
                } catch (error) { msg.textContent = error.message; msg.className = "mt-2 small text-danger"; activate.disabled = false; }
            });
            card.append(activate, msg);
            col.appendChild(card); grid.appendChild(col);
        });
        free.appendChild(grid);
        root.appendChild(free);
    }

    /* comprar créditos */
    const buy = panel("Comprar créditos", pricing && pricing.unitPrice > 0 ? `Cada crédito custa ${fmtKz(pricing.unitPrice)}. Quanto mais comprar, maior o desconto.` : "O preço dos créditos ainda não foi definido pela RotaCarta.");
    const info = state.paymentInfo;
    if (pricing && pricing.unitPrice > 0) {
        const quick = [pricing.minPurchase, ...pricing.tiers.map(tier => tier.min)].filter((v, i, all) => all.indexOf(v) === i).slice(0, 5);
        if (!billing.qty || billing.qty < pricing.minPurchase) billing.qty = quick[Math.min(1, quick.length - 1)] || pricing.minPurchase;
        const row = el("div", "d-flex flex-wrap gap-2 align-items-end mb-3");
        const qtyWrap = el("div"); qtyWrap.append(el("label", "d-block small fw-semibold", "Quantidade de créditos"));
        const input = document.createElement("input");
        input.type = "number"; input.className = "field"; input.style.width = "170px"; input.min = String(pricing.minPurchase); input.max = String(pricing.maxPurchase); input.step = "1"; input.value = String(billing.qty);
        qtyWrap.appendChild(input); row.appendChild(qtyWrap);
        quick.forEach(value => { const b = el("button", "btn btn-sm btn-secondary", String(value)); b.type = "button"; b.addEventListener("click", () => { billing.qty = value; renderPlanPage(true); }); row.appendChild(b); });
        buy.appendChild(row);
        const summary = el("div", "sum-note");
        const draw = () => {
            const qty = Math.round(Number(input.value));
            billing.qty = qty;
            if (!Number.isFinite(qty) || qty < pricing.minPurchase || qty > pricing.maxPurchase) { summary.textContent = `Escolha entre ${pricing.minPurchase} e ${pricing.maxPurchase} créditos.`; proofSection.classList.add("hidden"); return; }
            const price = priceFor(qty, pricing);
            summary.textContent = `${qty} créditos × ${fmtKz(pricing.unitPrice)} = ${fmtKz(price.gross)}` + (price.discount ? ` − ${price.discount}% de desconto = ` : " → ") + `Total a pagar: ${fmtKz(price.total)}`;
            amountLabel.textContent = fmtKz(price.total);
            proofSection.classList.remove("hidden");
        };
        input.addEventListener("input", draw);
        buy.appendChild(summary);
        if (pricing.tiers.length) {
            const tiers = el("p", "small text-muted mt-2 mb-0");
            tiers.textContent = "Descontos: " + pricing.tiers.map(tier => `a partir de ${tier.min} créditos −${tier.discount}%`).join(" · ");
            buy.appendChild(tiers);
        }
        var amountLabel = el("strong"); // eslint-disable-line no-var
        var proofSection = el("div", "mt-4"); // eslint-disable-line no-var

        const notice = el("div", "notice express-only mb-3");
        notice.append(el("strong", "", "Só aceitamos comprovativos do MULTICAIXA Express"), document.createTextNode(`O pagamento é feito obrigatoriamente pela app MULTICAIXA Express, para o telemóvel Express ou o IBAN abaixo — são as únicas opções. Depois, envie o PDF original do comprovativo, gerado e assinado digitalmente pelo Express (data até ${info?.maxProofAgeDays || 30} dias). O valor pago deve ser exactamente o total. Não aceitamos comprovativos de outras apps ou bancos, capturas de ecrã, fotografias, nem PDFs impressos, convertidos ou editados.`));
        proofSection.appendChild(notice);
        if (!state.configured) proofSection.appendChild(el("p", "form-msg err", "Os dados de pagamento ainda não foram configurados. Contacte a RotaCarta."));
        else {
            const amount = el("p", "mb-2"); amount.append(document.createTextNode("Valor a pagar: "), amountLabel);
            proofSection.appendChild(amount);
            const cols = el("div", "row g-3 mb-3");
            if (info.express.phone) { const col = el("div", "col-lg-6"); const card = el("div", "pay-card"); card.append(el("h3", "", "Express (telemóvel)"), payRow("Telemóvel", info.express.phone, true), payRow("Titular", info.express.holder)); col.appendChild(card); cols.appendChild(col); }
            if (info.iban.iban) { const col = el("div", "col-lg-6"); const card = el("div", "pay-card"); card.append(el("h3", "", "IBAN"), payRow("IBAN", info.iban.iban, true), payRow("Titular", info.iban.holder, true), payRow("Banco", info.iban.bank)); col.appendChild(card); cols.appendChild(col); }
            proofSection.appendChild(cols);
            proofSection.appendChild(el("h3", "h6 fw-bold", "Envie o comprovativo do MULTICAIXA Express (PDF)"));
            const file = document.createElement("input");
            file.type = "file"; file.accept = "application/pdf,.pdf"; file.className = "field mb-3"; file.setAttribute("aria-label", "Comprovativo em PDF");
            const send = el("button", "btn btn-primary", "Enviar comprovativo"); send.type = "button"; send.disabled = billing.uploading;
            const progress = el("div", "hidden mt-3");
            progress.innerHTML = '<div class="d-flex justify-content-between small mb-1"><span class="lbl"></span><strong class="pct">0%</strong></div><div class="progress sda-progress"><div class="progress-bar"></div></div>';
            const resultBox = el("div", "mt-3"); resultBox.id = "plan-result-slot";
            if (keptResult) resultBox.appendChild(renderResult(keptResult));
            send.addEventListener("click", () => {
                const f = file.files?.[0];
                if (!f) { resultBox.replaceChildren(el("p", "form-msg err", "Seleccione o PDF do comprovativo.")); return; }
                if (f.type !== "application/pdf" && !/\.pdf$/i.test(f.name)) { resultBox.replaceChildren(el("p", "form-msg err", "Só aceitamos comprovativos em PDF.")); return; }
                if (f.size > 3 * 1024 * 1024) { resultBox.replaceChildren(el("p", "form-msg err", "O PDF deve ter até 3 MB.")); return; }
                submitProof(f, billing.qty, progress, resultBox, send);
            });
            proofSection.append(file, send, progress, resultBox);
        }
        buy.appendChild(proofSection);
        draw();
    }
    root.appendChild(buy);

    /* histórico (até 10) */
    const histBox = el("div", "panel-box p-0 overflow-hidden");
    const histHead = el("div", "p-4 pb-3"); histHead.append(el("h2", "h5 fw-bold mb-1", "Últimos pagamentos"), el("p", "small text-muted mb-0", "Mostra os 10 mais recentes."));
    histBox.appendChild(histHead);
    const wrap = el("div", "table-responsive");
    const table = el("table", "table table-sm table-hover mb-0");
    table.innerHTML = '<thead class="table-primary"><tr><th>Data</th><th>Descrição</th><th>Valor</th><th>Referência</th><th>Estado</th></tr></thead>';
    const body = document.createElement("tbody");
    const labels = { approved: ["Confirmado", "sit-ok"], pending: ["Em análise", "sit-warn"], rejected: ["Rejeitado", "sit-bad"] };
    state.payments.forEach(payment => {
        const tr = document.createElement("tr");
        const [text, tone] = labels[payment.status];
        const statusCell = document.createElement("td"); statusCell.appendChild(el("span", "sit " + tone, text));
        [fmtDateTime(payment.createdAt), payment.planName, payment.amount ? fmtKz(payment.amount) : (payment.operation === "Plano gratuito" ? "Gratuito" : "—"), payment.reference || "—"].forEach(value => { const td = document.createElement("td"); td.textContent = value; tr.appendChild(td); });
        tr.appendChild(statusCell); body.appendChild(tr);
    });
    if (!state.payments.length) { const tr = document.createElement("tr"); const td = el("td", "text-center text-muted py-4", "Ainda não há pagamentos."); td.colSpan = 5; tr.appendChild(td); body.appendChild(tr); }
    table.appendChild(body); wrap.appendChild(table); histBox.appendChild(wrap);
    root.appendChild(histBox);
}
