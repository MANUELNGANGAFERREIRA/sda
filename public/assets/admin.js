/* RotaCarta · Área de administração (só o dono do sistema) */
"use strict";

const adminUi = { tab: "painel", data: {}, filter: "all", search: "", editingPlan: null, busy: false };

const esc = value => String(value ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
const kz = value => Number(value || 0).toLocaleString("pt-AO", { maximumFractionDigits: 2 }).replace(/\u00a0/g, " ") + " Kz";
const dDay = iso => iso ? new Date(iso).toLocaleDateString("pt-PT") : "—";
const dTime = iso => iso ? new Date(iso).toLocaleString("pt-PT", { dateStyle: "short", timeStyle: "short" }) : "—";

async function adminApi(method, path, body) {
    const response = await fetch("/api/admin/" + path, {
        method,
        headers: body === undefined ? {} : { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        credentials: "same-origin",
        signal: AbortSignal.timeout(120000)
    });
    const payload = await response.json().catch(() => ({}));
    if (response.status === 401) { isAdmin = false; renderUserMenu(); navigate("/", true); throw new Error("Sessão de administrador terminada."); }
    if (!response.ok) throw new Error(payload.error || "Erro no servidor.");
    return payload;
}

function adminRoot() { return document.getElementById("admin-root"); }

function renderAdmin() {
    if (!isAdmin) return;
    renderAdminShell();
    loadAdminTab();
}

const ADMIN_TABS = [["painel", "Painel", "fa-chart-line"], ["escolas", "Escolas", "fa-school"], ["creditos", "Créditos e descontos", "fa-coins"], ["gratuitos", "Planos gratuitos", "fa-gift"], ["pagamentos", "Pagamentos", "fa-receipt"], ["publicidade", "Publicidade", "fa-rectangle-ad"], ["dados", "Dados de pagamento", "fa-building-columns"]];

function renderAdminShell() {
    adminRoot().innerHTML = `
        <div class="area-head"><div><h1>Administração da RotaCarta</h1><p class="mb-0 text-muted">Área reservada ao dono do sistema.</p></div>
        <button id="admin-logout" class="btn btn-sm btn-outline-primary pill">Terminar sessão</button></div>
        <div class="area-nav">${ADMIN_TABS.map(([id, label, icon]) => `<button type="button" data-tab="${id}" class="${adminUi.tab === id ? "active" : ""}"><i class="fa-solid ${icon} me-1"></i>${label}</button>`).join("")}</div>
        <div id="admin-content"><p class="text-muted">A carregar…</p></div>`;
    document.getElementById("admin-logout").addEventListener("click", async () => {
        try { await api("POST", "/api/auth/logout", { type: "admin" }); } catch { /* sessão já terminada */ }
        isAdmin = false; renderUserMenu(); navigate("/", true);
    });
    adminRoot().querySelectorAll("[data-tab]").forEach(button => button.addEventListener("click", () => { adminUi.tab = button.dataset.tab; renderAdminShell(); loadAdminTab(); }));
}

async function loadAdminTab() {
    const box = document.getElementById("admin-content");
    try {
        if (adminUi.tab === "painel") { adminUi.data.overview = await adminApi("GET", "overview"); box.innerHTML = viewPainel(adminUi.data.overview); }
        else if (adminUi.tab === "escolas") { adminUi.data.schools = (await adminApi("GET", `schools?q=${encodeURIComponent(adminUi.search)}`)).schools; drawSchools(); }
        else if (adminUi.tab === "gratuitos") { adminUi.data.plans = (await adminApi("GET", "plans")).plans; drawPlans(); }
        else if (adminUi.tab === "pagamentos") { adminUi.data.payments = (await adminApi("GET", `payments?status=${adminUi.filter}&q=${encodeURIComponent(adminUi.paySearch || "")}`)).payments; drawPayments(); }
        else if (adminUi.tab === "publicidade") { adminUi.data.ads = await adminApi("GET", "ads"); drawAds(); }
        else if (adminUi.tab === "creditos" || adminUi.tab === "dados") { adminUi.data.settings = await adminApi("GET", "settings"); adminUi.tab === "creditos" ? drawCredits() : drawSettings(); }
    } catch (error) { box.innerHTML = `<p class="form-msg err">${esc(error.message)}</p>`; }
}

const debounceAdmin = (fn, ms = 400) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };

/* ---------------- Painel ---------------- */

function viewPainel(o) {
    const max = Math.max(1, ...o.months.map(m => m.total));
    const kpi = (icon, num, label) => `<div class="col-6 col-xl-3"><div class="tag"><i class="fa-solid ${icon}"></i><div><div class="num">${num}</div><div class="lbl">${label}</div></div></div></div>`;
    return `
        <div class="row g-3 tags mb-4">
            ${kpi("fa-school", o.schools, "Escolas no sistema")}
            ${kpi("fa-coins", o.withCredits, "Escolas com créditos")}
            ${kpi("fa-gift", o.freeActive, "Em plano gratuito")}
            ${kpi("fa-hourglass-half", o.freeExpiring, "Gratuito a expirar em 7 dias")}
            ${kpi("fa-money-bill-wave", kz(o.revenueTotal), "Receita total")}
            ${kpi("fa-calendar", kz(o.revenueMonth), "Receita deste mês")}
            ${kpi("fa-file-circle-check", o.approvedCount, "Pagamentos confirmados")}
            ${kpi("fa-file-circle-question", o.pending, "Pagamentos por rever")}
            ${kpi("fa-cart-shopping", o.creditsSold, "Créditos vendidos")}
            ${kpi("fa-hand-holding-heart", o.creditsGranted, "Créditos oferecidos")}
            ${kpi("fa-fire", o.creditsConsumed, "Créditos gastos")}
            ${kpi("fa-wallet", o.creditsOutstanding, "Créditos por gastar")}
        </div>
        <div class="panel-box"><div class="ph"><h2>Receita dos últimos 6 meses</h2></div>
            <div class="bars">${o.months.map(m => `<div class="bar-col"><div class="bar-val">${m.total ? kz(m.total) : ""}</div><div class="bar" style="height:${Math.round(m.total / max * 150)}px"></div><div class="bar-lbl">${esc(m.label)}</div></div>`).join("")}</div></div>
        <div class="panel-box"><div class="ph"><h2>Últimos pagamentos</h2></div>${paymentsTable(o.recent, false)}</div>`;
}

/* ---------------- Escolas (até 10; pesquisar para ver outras) ---------------- */

const ACCESS_LABEL = { free: ["Gratuito", "sit-ok"], credits: ["Com créditos", "sit-ok"], empty: ["Sem créditos", "sit-bad"], none: ["Sem créditos", "sit-off"], suspended: ["Suspensa", "sit-bad"] };

function drawSchools() {
    const rows = adminUi.data.schools;
    document.getElementById("admin-content").innerHTML = `
        <div class="panel-box p-0 overflow-hidden"><div class="p-4 pb-3 d-flex flex-wrap justify-content-between gap-2"><div><h2 class="h5 fw-bold mb-1">Escolas</h2><p class="text-muted small mb-0">${adminUi.search ? "Resultados da pesquisa" : "As 10 mais recentes"} (${rows.length}). Para ver outras, pesquise por nome, e-mail ou código.</p></div>
        <input id="school-search" class="field" style="max-width:300px" placeholder="Pesquisar escola, e-mail ou código…" value="${esc(adminUi.search)}"></div>
        <div class="table-responsive"><table class="table table-sm table-hover mb-0"><thead class="table-primary"><tr><th>Escola</th><th>E-mail</th><th>Código</th><th>Registo</th><th>Créditos</th><th>Acesso</th><th>Acções</th></tr></thead><tbody>
        ${rows.map(s => { const [text, tone] = ACCESS_LABEL[s.access.status] || ACCESS_LABEL.none; const free = s.access.free; return `<tr><td class="fw-semibold">${esc(s.name)}</td><td>${esc(s.email)}</td><td>${esc(s.code)}</td><td>${dDay(s.createdAt)}</td><td class="fw-bold">${s.credits}</td><td><span class="sit ${tone}">${text}</span>${free ? ` <small class="text-muted">até ${dDay(free.until)}</small>` : ""}</td>
        <td class="text-nowrap"><button class="btn btn-sm btn-secondary" data-credits="${esc(s.id)}">± créditos</button> <button class="btn btn-sm btn-secondary" data-log="${esc(s.id)}">Histórico</button>${free ? ` <button class="btn btn-sm btn-secondary" data-freedate="${esc(s.id)}" data-until="${esc(free.until)}">Data</button> <button class="btn btn-sm btn-danger-soft" data-freeend="${esc(s.id)}">Terminar gratuito</button>` : ""} <button class="btn btn-sm ${s.suspended ? "btn-primary" : "btn-danger-soft"}" data-suspend="${esc(s.id)}" data-value="${s.suspended ? "0" : "1"}">${s.suspended ? "Reactivar" : "Suspender"}</button></td></tr>`; }).join("") || `<tr><td colspan="7" class="text-center text-muted py-4">Nenhuma escola encontrada.</td></tr>`}
        </tbody></table></div></div>`;
    document.getElementById("school-search").addEventListener("input", debounceAdmin(async event => { adminUi.search = event.target.value.trim(); await loadAdminTab(); const input = document.getElementById("school-search"); input.focus(); input.setSelectionRange(input.value.length, input.value.length); }));
    const act = async (promise) => { try { await promise; loadAdminTab(); } catch (error) { alert(error.message); } };
    document.querySelectorAll("[data-credits]").forEach(b => b.addEventListener("click", () => {
        const delta = Number(prompt("Quantos créditos dar a esta escola? (número positivo para dar, negativo para retirar)", "10"));
        if (!delta) return;
        const note = prompt("Nota (opcional):", delta > 0 ? "Créditos concedidos pelo administrador" : "Ajuste do administrador") || "";
        act(adminApi("POST", `schools/${encodeURIComponent(b.dataset.credits)}/credits`, { delta, note }));
    }));
    document.querySelectorAll("[data-log]").forEach(b => b.addEventListener("click", async () => {
        try {
            const { log } = await adminApi("GET", `schools/${encodeURIComponent(b.dataset.log)}/credit-log`);
            alert(log.length ? log.map(x => `${dTime(x.createdAt)}  ${x.delta > 0 ? "+" : ""}${x.delta}  (saldo ${x.balance})  ${x.reason || x.kind}`).join("\n") : "Ainda sem movimentos de créditos.");
        } catch (error) { alert(error.message); }
    }));
    document.querySelectorAll("[data-freeend]").forEach(b => b.addEventListener("click", () => { if (confirm("Terminar o acesso gratuito desta escola? Os créditos que tiver mantêm-se.")) act(adminApi("POST", `schools/${encodeURIComponent(b.dataset.freeend)}/free`, { action: "revoke" })); }));
    document.querySelectorAll("[data-freedate]").forEach(b => b.addEventListener("click", () => { const until = prompt("Nova data de fim do acesso gratuito (AAAA-MM-DD):", b.dataset.until.slice(0, 10)); if (until) act(adminApi("POST", `schools/${encodeURIComponent(b.dataset.freedate)}/free`, { action: "set-date", until })); }));
    document.querySelectorAll("[data-suspend]").forEach(b => b.addEventListener("click", () => { if (b.dataset.value === "1" && !confirm("Suspender esta escola? Fica sem acesso às funcionalidades pagas.")) return; act(adminApi("POST", `schools/${encodeURIComponent(b.dataset.suspend)}/suspend`, { suspended: b.dataset.value === "1" })); }));
}

/* ---------------- Planos gratuitos (por data de expiração) ---------------- */

function drawPlans() {
    const plan = adminUi.editingPlan;
    document.getElementById("admin-content").innerHTML = `
        <div class="panel-box"><div class="ph"><h2>${plan?.id ? "Editar plano gratuito" : "Novo plano gratuito"}</h2><p>Dá acesso sem créditos nem comprovativo até à data de expiração. Quando a data chega, o acesso fecha e o plano sai das opções.</p></div>
        <form id="plan-form" class="row g-3"><div class="col-md-4"><label>Nome *</label><input id="pf-name" class="field" required maxlength="60" value="${esc(plan?.name || "")}" placeholder="Ex.: Lançamento"></div>
        <div class="col-md-3"><label>Expira em *</label><input id="pf-exp" type="date" class="field" required value="${esc(plan?.expiresAt ? plan.expiresAt.slice(0, 10) : "")}"></div>
        <div class="col-md-5"><label>Descrição</label><input id="pf-desc" class="field" maxlength="200" value="${esc(plan?.description || "")}"></div>
        <div class="col-12"><div class="form-check"><input id="pf-active" type="checkbox" class="form-check-input" ${plan ? (plan.active ? "checked" : "") : "checked"}><label for="pf-active" class="form-check-label">Plano disponível (desmarcar cancela o plano e corta o acesso de quem o usa)</label></div></div>
        <div class="col-12 d-flex gap-2"><button class="btn btn-primary" type="submit">${plan?.id ? "Guardar alterações" : "Criar plano gratuito"}</button>${plan ? '<button type="button" id="pf-cancel" class="btn btn-secondary">Cancelar</button>' : ""}</div><div class="col-12"><p id="pf-msg" class="form-msg err hidden"></p></div></form></div>
        <div class="panel-box p-0 overflow-hidden"><div class="p-4 pb-3"><h2 class="h5 fw-bold mb-0">Planos gratuitos (${adminUi.data.plans.length})</h2></div><div class="table-responsive"><table class="table table-sm table-hover mb-0"><thead class="table-primary"><tr><th>Nome</th><th>Expira em</th><th>Descrição</th><th>Estado</th><th>Acções</th></tr></thead><tbody>
        ${adminUi.data.plans.map(p => { const expired = new Date(p.expiresAt) < new Date(); return `<tr><td class="fw-semibold">${esc(p.name)}</td><td>${dDay(p.expiresAt)}</td><td>${esc(p.description)}</td><td><span class="sit ${p.active && !expired ? "sit-ok" : "sit-off"}">${!p.active ? "Cancelado" : expired ? "Expirado" : "Disponível"}</span></td><td class="text-nowrap"><button class="btn btn-sm btn-secondary" data-edit="${esc(p.id)}">Editar</button> <button class="btn btn-sm btn-danger-soft" data-del="${esc(p.id)}">Cancelar/remover</button></td></tr>`; }).join("") || `<tr><td colspan="5" class="text-center text-muted py-4">Ainda não há planos gratuitos.</td></tr>`}
        </tbody></table></div></div>`;
    document.getElementById("pf-cancel")?.addEventListener("click", () => { adminUi.editingPlan = null; drawPlans(); });
    document.getElementById("plan-form").addEventListener("submit", async event => {
        event.preventDefault();
        const body = { name: document.getElementById("pf-name").value, expiresAt: document.getElementById("pf-exp").value, description: document.getElementById("pf-desc").value, active: document.getElementById("pf-active").checked };
        try { if (plan?.id) await adminApi("PUT", `plans/${encodeURIComponent(plan.id)}`, body); else await adminApi("POST", "plans", body); adminUi.editingPlan = null; loadAdminTab(); }
        catch (error) { const msg = document.getElementById("pf-msg"); msg.textContent = error.message; msg.classList.remove("hidden"); }
    });
    document.querySelectorAll("[data-edit]").forEach(b => b.addEventListener("click", () => { adminUi.editingPlan = adminUi.data.plans.find(p => p.id === b.dataset.edit); drawPlans(); window.scrollTo({ top: 0, behavior: "smooth" }); }));
    document.querySelectorAll("[data-del]").forEach(b => b.addEventListener("click", async () => {
        if (!confirm("Cancelar/remover este plano? Se alguma escola já o usou, fica apenas cancelado e essas escolas perdem o acesso gratuito.")) return;
        try { await adminApi("DELETE", `plans/${encodeURIComponent(b.dataset.del)}`); loadAdminTab(); } catch (error) { alert(error.message); }
    }));
}

/* ---------------- Pagamentos (até 10; pesquisar para ver outros) ---------------- */

const PAY_LABEL = { approved: ["Confirmado", "sit-ok"], pending: ["Por rever", "sit-warn"], rejected: ["Rejeitado", "sit-bad"] };

function paymentsTable(list, actions = true) {
    if (!list.length) return `<p class="text-muted mb-0">Ainda não há pagamentos.</p>`;
    return `<div class="table-responsive"><table class="table table-sm table-hover mb-0"><thead class="table-primary"><tr><th>Data</th><th>Escola</th><th>Descrição</th><th>Valor</th><th>Referência</th><th>Estado</th>${actions ? "<th>Acções</th>" : ""}</tr></thead><tbody>
    ${list.map(p => { const [text, tone] = PAY_LABEL[p.status]; return `<tr><td>${dTime(p.createdAt)}</td><td class="fw-semibold">${esc(p.schoolName)}</td><td>${esc(p.planName)}${p.discount ? ` <small class="text-muted">(−${esc(p.discount)}%)</small>` : ""}</td><td>${p.amount ? kz(p.amount) : "—"}</td><td>${esc(p.reference || "—")}</td><td><span class="sit ${tone}">${text}</span></td>
    ${actions ? `<td class="text-nowrap"><button class="btn btn-sm btn-secondary" data-detail="${esc(p.id)}">Detalhes</button>${p.status !== "approved" ? ` <button class="btn btn-sm btn-primary" data-approve="${esc(p.id)}">Aprovar</button>` : ""}${p.status === "pending" ? ` <button class="btn btn-sm btn-danger-soft" data-reject="${esc(p.id)}">Rejeitar</button>` : ""}</td>` : ""}</tr>
    ${actions ? `<tr class="hidden" data-detail-row="${esc(p.id)}"><td colspan="7" class="bg-light">${paymentDetail(p)}</td></tr>` : ""}`; }).join("")}</tbody></table></div>`;
}

function verificationList(checks) {
    const icon = { pass: "fa-check", fail: "fa-xmark", warn: "fa-triangle-exclamation", info: "fa-circle-info" };
    return `<ul class="check-list mt-2">${(checks || []).map(c => `<li class="${c.status === "pass" || c.status === "info" ? "ok" : "bad"}"><i class="fa-solid ${icon[c.status] || "fa-circle"}"></i> <strong>${esc(c.group)}:</strong> ${esc(c.label)} — <span class="text-muted">${esc(c.detail)}</span></li>`).join("")}</ul>`;
}

function paymentDetail(p) {
    return `<div class="p-2 small"><div class="row g-3"><div class="col-lg-6"><strong>Comprovativo</strong><br>Data do pagamento: ${dTime(p.paidAt)} · Operação: ${esc(p.operation || "—")}<br>Destinatário: ${esc(p.recipient || "—")}<br>${p.credits ? `Créditos: ${p.credits} · Valor da compra: ${kz(p.planPrice)}` : "Plano gratuito / manual"}${p.decidedBy ? `<br>Decidido por: ${p.decidedBy === "auto" ? "sistema (automático)" : "administrador"} em ${dTime(p.decidedAt)}` : ""}
    ${(p.reasons || []).length ? `<ul class="mt-2 mb-0">${p.reasons.map(r => `<li>${esc(r)}</li>`).join("")}</ul>` : ""}</div>
    <div class="col-lg-6"><strong>Verificações</strong><ul class="check-list mb-2">${(p.checks || []).map(c => `<li class="${c.ok ? "ok" : "bad"}"><i class="fa-solid ${c.ok ? "fa-check" : "fa-xmark"}"></i> ${esc(c.label)}</li>`).join("") || "<li>—</li>"}</ul>
    ${p.verification ? `<details><summary>Verificação do MULTICAIXA Express: ${esc(p.verification.status)} (risco ${esc(p.verification.riskScore)}/100 · ${esc(p.verification.source)})</summary>${verificationList(p.verification.checks)}</details>` : ""}</div></div></div>`;
}

function drawPayments() {
    const list = adminUi.data.payments;
    document.getElementById("admin-content").innerHTML = `
        <div class="panel-box p-0 overflow-hidden"><div class="p-4 pb-3 d-flex flex-wrap justify-content-between gap-2"><div><h2 class="h5 fw-bold mb-1">Pagamentos</h2><p class="text-muted small mb-0">Mostramos os 10 mais recentes. Para ver outros, pesquise pelo nome da escola ou pela referência. Os não conclusivos ficam «por rever» para a sua decisão.</p></div>
        <div class="d-flex gap-2 flex-wrap"><input id="pay-search" class="field" style="max-width:260px" placeholder="Escola ou nº de referência…" value="${esc(adminUi.paySearch || "")}"><select id="pay-filter" class="field" style="max-width:190px"><option value="all">Todos</option><option value="pending">Por rever</option><option value="approved">Confirmados</option><option value="rejected">Rejeitados</option></select></div></div>${paymentsTable(list)}</div>`;
    document.getElementById("pay-filter").value = adminUi.filter;
    document.getElementById("pay-filter").addEventListener("change", event => { adminUi.filter = event.target.value; loadAdminTab(); });
    document.getElementById("pay-search").addEventListener("input", debounceAdmin(async event => { adminUi.paySearch = event.target.value.trim(); await loadAdminTab(); const input = document.getElementById("pay-search"); input.focus(); input.setSelectionRange(input.value.length, input.value.length); }));
    document.querySelectorAll("[data-detail]").forEach(b => b.addEventListener("click", () => document.querySelector(`[data-detail-row="${CSS.escape(b.dataset.detail)}"]`).classList.toggle("hidden")));
    const decide = (attr, action, question) => document.querySelectorAll(`[${attr}]`).forEach(b => b.addEventListener("click", async () => {
        if (!confirm(question)) return;
        try { await adminApi("POST", `payments/${encodeURIComponent(b.getAttribute(attr))}/${action}`, {}); loadAdminTab(); } catch (error) { alert(error.message); }
    }));
    decide("data-approve", "approve", "Aprovar este pagamento? Os créditos da compra serão adicionados à escola.");
    decide("data-reject", "reject", "Rejeitar este pagamento? O comprovativo volta a ficar livre.");
}

/* ---------------- Créditos e descontos ---------------- */

function drawCredits() {
    const { settings } = adminUi.data.settings;
    const c = settings.credits;
    const tierRow = (t = {}) => `<div class="row g-2 mb-2 tier-row"><div class="col-5 col-md-3"><input class="field t-min" type="number" min="1" placeholder="A partir de (créditos)" value="${esc(t.min ?? "")}"></div><div class="col-5 col-md-3"><input class="field t-disc" type="number" min="0.1" max="99" step="0.1" placeholder="Desconto %" value="${esc(t.discount ?? "")}"></div><div class="col-2"><button type="button" class="btn btn-danger-soft t-del">Remover</button></div></div>`;
    document.getElementById("admin-content").innerHTML = `
        <div class="panel-box"><div class="ph"><h2>Preço dos créditos</h2><p>As escolas escolhem quantos créditos comprar. O total paga-se pelo MULTICAIXA Express, com o valor exacto.</p></div>
        <form id="credits-form" class="row g-3">
            <div class="col-md-3"><label>Preço por crédito (Kz) *</label><input id="cr-price" type="number" min="0" step="0.01" class="field" required value="${esc(c.unitPrice)}"></div>
            <div class="col-md-3"><label>Compra mínima (créditos)</label><input id="cr-min" type="number" min="1" class="field" value="${esc(c.minPurchase)}"></div>
            <div class="col-md-3"><label>Compra máxima (créditos)</label><input id="cr-max" type="number" min="1" class="field" value="${esc(c.maxPurchase)}"></div>
            <div class="col-12"><h3 class="h6 fw-bold mb-2">Descontos por quantidade</h3><p class="small text-muted">Exemplo: a partir de 100 créditos, 10% de desconto. Vale o maior desconto cuja quantidade for atingida.</p><div id="tiers">${(c.tiers || []).map(tierRow).join("")}</div><button type="button" id="add-tier" class="btn btn-sm btn-secondary">+ Adicionar desconto</button></div>
            <div class="col-12 d-flex gap-2 align-items-center"><button class="btn btn-primary" type="submit">Guardar</button><span id="cr-msg" class="small"></span></div>
        </form></div>
        <div class="panel-box"><div class="ph"><h2>Simulação</h2></div><div class="d-flex flex-wrap gap-2 align-items-end"><div><label class="small">Créditos</label><input id="sim-qty" type="number" min="1" class="field" style="width:160px" value="100"></div><div id="sim-out" class="sum-note mb-0"></div></div></div>`;
    const bindDel = () => document.querySelectorAll(".t-del").forEach(b => b.onclick = () => b.closest(".tier-row").remove());
    bindDel();
    document.getElementById("add-tier").addEventListener("click", () => { document.getElementById("tiers").insertAdjacentHTML("beforeend", tierRow()); bindDel(); });
    const collect = () => ({ unitPrice: document.getElementById("cr-price").value, minPurchase: document.getElementById("cr-min").value, maxPurchase: document.getElementById("cr-max").value, tiers: [...document.querySelectorAll(".tier-row")].map(r => ({ min: r.querySelector(".t-min").value, discount: r.querySelector(".t-disc").value })).filter(t => t.min !== "" || t.discount !== "") });
    const simulate = () => {
        const cfg = collect(); const qty = Math.round(Number(document.getElementById("sim-qty").value)); const price = Number(cfg.unitPrice);
        const tiers = cfg.tiers.map(t => ({ min: Number(t.min), discount: Number(t.discount) })).filter(t => t.min > 0 && t.discount > 0).sort((a, b) => b.min - a.min);
        const d = (tiers.find(t => qty >= t.min) || {}).discount || 0; const total = Math.round(qty * price * (100 - d) / 100);
        document.getElementById("sim-out").textContent = qty > 0 && price > 0 ? `${qty} créditos × ${kz(price)}${d ? ` − ${d}%` : ""} = ${kz(total)} (${kz(total / qty)} por crédito)` : "Defina o preço por crédito.";
    };
    document.getElementById("credits-form").addEventListener("input", simulate); simulate();
    document.getElementById("credits-form").addEventListener("submit", async event => {
        event.preventDefault();
        const msg = document.getElementById("cr-msg");
        try {
            const current = (await adminApi("GET", "settings")).settings;
            await adminApi("PUT", "settings", { ...current, credits: collect() });
            msg.className = "small text-success"; msg.textContent = "Guardado.";
        } catch (error) { msg.className = "small text-danger"; msg.textContent = error.message; }
    });
}

/* ---------------- Dados de pagamento ---------------- */

function drawSettings() {
    const { settings, verifier } = adminUi.data.settings;
    document.getElementById("admin-content").innerHTML = `
        <div class="panel-box"><div class="ph"><h2>Dados de pagamento das escolas</h2><p>As escolas só têm estas duas opções e são informadas de que o pagamento é obrigatoriamente por MULTICAIXA Express.</p></div>
        <form id="settings-form" class="row g-3">
            <div class="col-lg-6"><div class="pay-card"><h3>Express (telemóvel)</h3><label>Nº de telemóvel Express *</label><input id="st-phone" class="field" value="${esc(settings.express.phone)}" placeholder="9xx xxx xxx"><label class="mt-2">Titular (opcional)</label><input id="st-eholder" class="field" value="${esc(settings.express.holder)}"></div></div>
            <div class="col-lg-6"><div class="pay-card"><h3>IBAN</h3><label>IBAN *</label><input id="st-iban" class="field" value="${esc(settings.iban.iban)}" placeholder="AO06.0000.0000.0000.0000.0000.0"><label class="mt-2">Nome do destinatário (como aparece no comprovativo) *</label><input id="st-iholder" class="field" value="${esc(settings.iban.holder)}"><label class="mt-2">Banco (opcional)</label><input id="st-bank" class="field" value="${esc(settings.iban.bank)}"></div></div>
            <div class="col-md-4"><label>Idade máxima do comprovativo (dias)</label><input id="st-age" type="number" min="1" max="90" class="field" value="${esc(settings.maxProofAgeDays)}"></div>
            <div class="col-12 d-flex gap-2 align-items-center"><button class="btn btn-primary" type="submit">Guardar dados de pagamento</button><span id="st-msg" class="small"></span></div></form></div>
        <div class="panel-box"><div class="ph"><h2>Testar um comprovativo</h2><p>Carregue um PDF para ver o veredicto do verificador e todas as camadas (nada é registado).</p></div>
            <p class="small text-muted">Verificador: ${esc(verifier.mode)}${verifier.url ? " · " + esc(verifier.url) : ""}. Só são aceites comprovativos originais do MULTICAIXA Express.</p>
            <input id="test-file" type="file" accept="application/pdf" class="field mb-2" style="max-width:420px"><button id="test-btn" class="btn btn-secondary" type="button">Analisar PDF</button><div id="test-out" class="mt-3"></div></div>`;
    document.getElementById("settings-form").addEventListener("submit", async event => {
        event.preventDefault();
        const msg = document.getElementById("st-msg");
        try {
            await adminApi("PUT", "settings", { express: { phone: document.getElementById("st-phone").value, holder: document.getElementById("st-eholder").value }, iban: { iban: document.getElementById("st-iban").value, holder: document.getElementById("st-iholder").value, bank: document.getElementById("st-bank").value }, maxProofAgeDays: document.getElementById("st-age").value, credits: settings.credits });
            msg.className = "small text-success"; msg.textContent = "Guardado.";
        } catch (error) { msg.className = "small text-danger"; msg.textContent = error.message; }
    });
    document.getElementById("test-btn").addEventListener("click", async () => {
        const file = document.getElementById("test-file").files[0];
        const out = document.getElementById("test-out");
        if (!file) { out.innerHTML = '<p class="form-msg err">Escolha um PDF.</p>'; return; }
        out.innerHTML = '<p class="text-muted">A analisar…</p>';
        try {
            const reader = await new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(String(r.result).split(",")[1]); r.onerror = reject; r.readAsDataURL(file); });
            const result = await adminApi("POST", "test-proof", { pdf: reader });
            const r = result.result;
            const tone = { VALIDO: "sit-ok", SUSPEITO: "sit-warn", INVALIDO: "sit-bad" }[r.status] || "sit-off";
            const d = r.data || {};
            out.innerHTML = `<p><span class="sit ${tone}">${esc(r.status)}</span> <span class="ms-2">Risco ${esc(r.riskScore)}/100 · verificador ${esc(result.source)}</span></p><p>${esc(r.summary)}</p>
                <div class="row g-3"><div class="col-lg-5"><strong>Lido do comprovativo</strong><ul class="small mt-1">${[["Operação", d.operacao], ["Data/hora", d.dataHora], ["Total", d.totalFormatado], ["Transação", d.numeroTransacao], ["Telemóvel destinatário", d.telemovelDestinatario], ["IBAN", d.iban], ["Destinatário", d.destinatario], ["Banco ordenante", d.bancoOrdenante]].filter(x => x[1]).map(x => `<li>${esc(x[0])}: <strong>${esc(x[1])}</strong></li>`).join("")}</ul></div>
                <div class="col-lg-7"><strong>Verificações</strong>${verificationList(r.checks)}</div></div>`;
        } catch (error) { out.innerHTML = `<p class="form-msg err">${esc(error.message)}</p>`; }
    });
}


/* ---------------- Publicidade (banners + redes de anúncios) ---------------- */

// Reduz a imagem no navegador (fica leve e rápida) e devolve um data URL.
async function shrinkImage(file, maxW, maxH) {
    if (!/^image\/(jpeg|png|webp)$/.test(file.type)) throw new Error("Use uma imagem JPG, PNG ou WebP.");
    let bitmap;
    try { bitmap = await createImageBitmap(file); } catch { throw new Error("Não foi possível ler esta imagem. Use um JPG, PNG ou WebP válido."); }
    const scale = Math.min(1, maxW / bitmap.width, maxH / bitmap.height);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close?.();
    const limit = 480 * 1024;
    for (const type of ["image/webp", "image/jpeg"]) {
        for (const quality of [0.88, 0.8, 0.7, 0.6, 0.5]) {
            const blob = await new Promise(resolve => canvas.toBlob(resolve, type, quality));
            if (blob && blob.type === type && blob.size <= limit) return new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(r.result); r.onerror = reject; r.readAsDataURL(blob); });
        }
    }
    throw new Error("A imagem continua grande demais depois de reduzida. Use uma imagem mais simples ou mais pequena.");
}

function drawAds() {
    const a = adminUi.data.ads;
    const preview = (url, text) => url ? `<img src="${esc(url)}?v=${Date.now() % 100000}" alt="${esc(text)}">` : `<span>Sem imagem</span>`;
    const bannerCard = (b, index) => `
        <div class="panel-box ad-card" data-banner="${esc(b.id)}">
            <div class="ph d-flex justify-content-between align-items-center gap-2"><h2>Banner ${index + 1}</h2><span class="sit ${b.clicks ? "sit-ok" : "sit-off"}">${b.clicks} clique(s)</span></div>
            <div class="row g-3">
                <div class="col-md-6"><label>Descrição (texto alternativo)</label><input class="field ab-title" maxlength="120" value="${esc(b.title)}" placeholder="Ex.: Promoção da Escola X"></div>
                <div class="col-md-6"><label>Link de destino (https://…)</label><input class="field ab-link" maxlength="500" value="${esc(b.link)}" placeholder="https://…"></div>
                <div class="col-md-3"><label>Começa em (opcional)</label><input type="date" class="field ab-start" value="${esc(b.startsAt)}"></div>
                <div class="col-md-3"><label>Termina em (opcional)</label><input type="date" class="field ab-end" value="${esc(b.endsAt)}"></div>
                <div class="col-md-6 d-flex align-items-end"><div class="form-check"><input type="checkbox" id="ab-active-${esc(b.id)}" class="form-check-input ab-active" ${b.active ? "checked" : ""}><label class="form-check-label" for="ab-active-${esc(b.id)}">Banner activo (aparece no site)</label></div></div>
                ${["desktop", "mobile"].map(kind => `
                <div class="col-lg-6"><strong>Imagem para ${kind === "desktop" ? "computador" : "telemóvel"}</strong> <small class="text-muted">recomendado ${kind === "desktop" ? "1200×300 px (horizontal)" : "640×320 px"} · JPG, PNG ou WebP</small>
                    <div class="ad-prev" data-prev="${kind}">${preview(b[kind + "Url"], kind)}</div>
                    <div class="d-flex flex-wrap gap-2"><input type="file" class="field ab-file" data-kind="${kind}" accept="image/jpeg,image/png,image/webp" style="max-width:300px">${b[kind] ? `<button type="button" class="btn btn-sm btn-danger-soft ab-remove" data-kind="${kind}">Remover imagem</button>` : ""}</div>
                    <span class="small text-muted ab-msg" data-msg="${kind}"></span></div>`).join("")}
            </div>
        </div>`;
    const slotCard = (name, title, hint) => `
        <div class="panel-box ad-slot-card" data-slot="${name}">
            <div class="ph"><h2>${title}</h2><p>${hint}</p></div>
            <div class="form-check mb-2"><input type="checkbox" id="as-on-${name}" class="form-check-input as-on" ${a.slots[name].enabled ? "checked" : ""}><label class="form-check-label" for="as-on-${name}">Mostrar este espaço</label></div>
            <label>Código da rede de anúncios (Monetag, Adsterra, etc.)</label>
            <textarea class="field ad-code as-code" spellcheck="false" placeholder="Cole aqui o código de banner / native que a rede lhe deu">${esc(a.slots[name].code)}</textarea>
            ${a.slots[name].enabled && a.slots[name].code.trim() ? `<details class="mt-2"><summary class="small">Pré-visualizar o que está guardado</summary><iframe src="/ads/frame/${name}" sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms" title="Pré-visualização" style="width:100%;height:280px;border:1px dashed #b9c5d3;border-radius:8px;margin-top:6px"></iframe></details>` : ""}
        </div>`;
    document.getElementById("admin-content").innerHTML = `
        <div class="notice mb-3"><strong>Publicidade na página principal</strong>Os anúncios só aparecem na página principal (nunca nas áreas da escola, do aluno ou de administração) e levam sempre a etiqueta «Publicidade». Posição: os banners ficam entre «Serviços mais pesquisados» e «Sobre a RotaCarta»; os dois espaços de redes ficam a meio da página e antes do rodapé.</div>
        <div class="panel-box"><div class="ph"><h2>Definições gerais</h2></div>
            <div class="row g-3"><div class="col-md-4"><div class="form-check"><input type="checkbox" id="ad-enabled" class="form-check-input" ${a.enabled ? "checked" : ""}><label class="form-check-label" for="ad-enabled"><strong>Mostrar publicidade no site</strong></label></div></div>
            <div class="col-md-4"><label>Etiqueta</label><input id="ad-label" class="field" maxlength="30" value="${esc(a.label)}"></div>
            <div class="col-md-4"><label>Mudar de banner a cada (segundos)</label><input id="ad-seconds" type="number" min="3" max="30" class="field" value="${esc(a.rotateSeconds)}"></div></div></div>
        ${a.banners.map(bannerCard).join("")}
        ${slotCard("middle", "Rede de anúncios — a meio da página", "Aparece entre «Sobre a RotaCarta» e «Como funciona».")}
        ${slotCard("bottom", "Rede de anúncios — antes do rodapé", "Aparece depois de «Como funciona», mesmo antes do rodapé.")}
        <div class="notice mb-3"><strong>Como funcionam os códigos das redes</strong>O código corre num quadro isolado (sandbox), sem acesso às contas, sessões ou dados da RotaCarta. Funcionam banners e «native» em quadro. Formatos que precisam de correr na página inteira — popunder, social bar, notificações push — não funcionam neste modo. Registe o domínio do site na rede antes de colar o código e não clique nos seus próprios anúncios (as redes penalizam isso).</div>
        <div class="d-flex gap-2 align-items-center mb-5"><button id="ads-save" class="btn btn-primary" type="button">Guardar publicidade</button><span id="ads-msg" class="small"></span></div>`;

    const collect = () => ({
        enabled: document.getElementById("ad-enabled").checked, label: document.getElementById("ad-label").value, rotateSeconds: document.getElementById("ad-seconds").value,
        banners: [...document.querySelectorAll(".ad-card")].map(card => ({ id: card.dataset.banner, title: card.querySelector(".ab-title").value, link: card.querySelector(".ab-link").value, startsAt: card.querySelector(".ab-start").value, endsAt: card.querySelector(".ab-end").value, active: card.querySelector(".ab-active").checked })),
        slots: Object.fromEntries([...document.querySelectorAll(".ad-slot-card")].map(card => [card.dataset.slot, { enabled: card.querySelector(".as-on").checked, code: card.querySelector(".as-code").value }]))
    });
    const note = (text, ok) => { const msg = document.getElementById("ads-msg"); msg.className = "small " + (ok ? "text-success" : "text-danger"); msg.textContent = text; };

    document.getElementById("ads-save").addEventListener("click", async () => {
        try { adminUi.data.ads = await adminApi("PUT", "ads", collect()); drawAds(); note("Guardado. Pode demorar até 1 minuto a aparecer no site.", true); }
        catch (error) { note(error.message, false); }
    });
    document.querySelectorAll(".ab-file").forEach(input => input.addEventListener("change", async () => {
        const card = input.closest(".ad-card"), kind = input.dataset.kind, msg = card.querySelector(`[data-msg="${kind}"]`);
        const file = input.files[0];
        if (!file) return;
        msg.className = "small text-muted ab-msg"; msg.textContent = "A reduzir e enviar…";
        try {
            const image = await shrinkImage(file, kind === "desktop" ? 1400 : 800, kind === "desktop" ? 400 : 600);
            const draft = collect();                                   // não perde o que já escreveu
            adminUi.data.ads = await adminApi("POST", `ads/banners/${card.dataset.banner}/image/${kind}`, { image });
            adminUi.data.ads.banners.forEach(b => { const mine = draft.banners.find(x => x.id === b.id); if (mine) Object.assign(b, { title: mine.title, link: mine.link, startsAt: mine.startsAt, endsAt: mine.endsAt, active: mine.active }); });
            adminUi.data.ads.enabled = draft.enabled; adminUi.data.ads.label = draft.label; adminUi.data.ads.rotateSeconds = draft.rotateSeconds;
            for (const [name, value] of Object.entries(draft.slots)) Object.assign(adminUi.data.ads.slots[name], value);
            drawAds();
        } catch (error) { msg.className = "small text-danger ab-msg"; msg.textContent = error.message; }
    }));
    document.querySelectorAll(".ab-remove").forEach(button => button.addEventListener("click", async () => {
        if (!confirm("Remover esta imagem?")) return;
        const card = button.closest(".ad-card");
        try { adminUi.data.ads = await adminApi("DELETE", `ads/banners/${card.dataset.banner}/image/${button.dataset.kind}`); drawAds(); } catch (error) { alert(error.message); }
    }));
}
