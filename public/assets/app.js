"use strict";

/*
 * As chaves de API ficam apenas no servidor (.env / variáveis de ambiente).
 * O frontend chama os endpoints /api/gemini/extract e /api/groq/extract.
 */

/* ==================== ESTADO E COMUNICAÇÃO COM O SERVIDOR ==================== */
// Contas, sessões e dados ficam no servidor (Firestore). O navegador só guarda uma cópia em memória;
// a sessão vai num cookie HttpOnly que o JavaScript não consegue ler.

let records = [];
let newStudents = [];
let isAdmin = false;           // sessão de administrador (cookie do servidor)
let schoolSession = null;      // { accountId, schoolName, schoolCode, email }
let studentSession = null;     // { accountId }
let studentAccount = null;     // dados da conta do aluno (vindos do servidor)
let studentOverview = null;    // { records, newStudent } do aluno
let selectedImages = [];
let currentExtractedStudents = [];
let pendingStudentsSaved = true;
let isProcessing = false;
let isCheckingBI = false;

async function api(method, path, body) {
    let response;
    try {
        response = await fetch(path, {
            method,
            headers: body === undefined ? {} : { "Content-Type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
            credentials: "same-origin",
            signal: AbortSignal.timeout(60000)
        });
    } catch {
        throw Object.assign(new Error("Sem ligação ao servidor. Verifique a internet e tente novamente."), { status: 0 });
    }
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(payload.error || "Erro no servidor."), { status: response.status });
    return payload;
}

function applyMe(me) {
    isAdmin = Boolean(me.admin);
    schoolSession = me.school ? { accountId: me.school.id, schoolName: me.school.name, schoolCode: me.school.code, email: me.school.email } : null;
    studentAccount = me.student || null;
    studentSession = me.student ? { accountId: me.student.id } : null;
    if (!schoolSession) { records = []; newStudents = []; }
    if (!studentSession) studentOverview = null;
}

async function loadSession() {
    try { applyMe(await api("GET", "/api/auth/me")); } catch { applyMe({}); }
    if (schoolSession) await loadSchoolData();
}

let schoolStats = { exams: 0, published: 0, approved: 0, pending: 0, newStudents: 0, pendingLinks: 0 };
let recordsSnap = new Map();       // o que o servidor confirmou da janela de pautas
let newSnap = new Map();           // o mesmo para novos alunos
let recordsQuery = "";             // pesquisa activa (vazio = os 10 mais recentes)
let newQuery = "";

const snapOf = list => new Map(list.map(item => [item.id, JSON.stringify(item)]));
const diffAgainst = (list, snap) => ({
    upserts: list.filter(item => snap.get(item.id) !== JSON.stringify(item)),
    deletes: [...snap.keys()].filter(id => !list.some(item => item.id === id))
});

// As listas trazem no máximo 10 registos (poupa leituras). Para ver outros usa-se a pesquisa.
async function loadSchoolData() {
    try {
        const data = await api("GET", "/api/school/data");
        records = data.records || [];
        newStudents = data.newStudents || [];
        recordsQuery = ""; newQuery = "";
        recordsSnap = snapOf(records); newSnap = snapOf(newStudents);
        schoolStats = data.stats || schoolStats;
        if (typeof setAccess === "function") setAccess(data.access);
    } catch (error) {
        console.error("Não foi possível carregar os dados da escola:", error.message);
    }
    renderDashboard();
    renderNewStudents();
}

async function reloadSchoolLists() {
    try {
        const [recordsResult, newResult, stats] = await Promise.all([
            api("GET", "/api/school/records?q=" + encodeURIComponent(recordsQuery)),
            api("GET", "/api/school/new-students?q=" + encodeURIComponent(newQuery)),
            api("GET", "/api/school/stats")
        ]);
        records = recordsResult.records; newStudents = newResult.newStudents;
        recordsSnap = snapOf(records); newSnap = snapOf(newStudents);
        schoolStats = stats.stats;
        if (typeof setAccess === "function") setAccess(stats.access);
    } catch (error) { console.error("Não foi possível actualizar as listas:", error.message); }
    renderDashboard();
    renderNewStudents();
    if (typeof refreshLinksBadge === "function") refreshLinksBadge();
    if (typeof renderNoticeBanner === "function") renderNoticeBanner();
}

const debounce = (fn, ms) => { let timer; return (...args) => { clearTimeout(timer); timer = setTimeout(() => fn(...args), ms); }; };

/* ---------- Guardar no servidor (com aviso visível) ---------- */

let toastTimer = null;
function showToast(text, kind = "info") {
    let toast = document.getElementById("sync-toast");
    if (!toast) { toast = document.createElement("div"); toast.id = "sync-toast"; toast.setAttribute("role", "status"); document.body.appendChild(toast); }
    toast.className = "sync-toast " + kind;
    toast.textContent = text;
    clearTimeout(toastTimer);
    if (kind !== "saving") toastTimer = setTimeout(() => toast.classList.add("hide"), kind === "error" ? 14000 : 3500);
}

const syncQueue = { records: null, "new-students": null };
const syncRunning = { records: false, "new-students": false };

function scheduleSync(kind) {
    clearTimeout(syncQueue[kind]);
    showToast("A guardar…", "saving");
    syncQueue[kind] = setTimeout(() => runSync(kind), 350);
}

async function runSync(kind) {
    if (syncRunning[kind]) { scheduleSync(kind); return; }
    syncRunning[kind] = true;
    const isRecords = kind === "records";
    try {
        const { upserts, deletes } = isRecords ? diffAgainst(records, recordsSnap) : diffAgainst(newStudents, newSnap);
        if (!upserts.length && !deletes.length) { showToast("Sem alterações", "ok"); return; }
        let charged = 0, notified = 0, failedNotices = 0, last = null;
        for (let i = 0; i < Math.max(1, Math.ceil(upserts.length / 150)); i++) {
            last = await api("POST", isRecords ? "/api/school/records/batch" : "/api/school/new-students/batch", { upserts: upserts.slice(i * 150, (i + 1) * 150), deletes: i === 0 ? deletes : [] });
            charged += last.charged; notified += last.notified; failedNotices += last.notices?.failed || 0;
        }
        if (last && typeof setCredits === "function") setCredits(last.credits, last.free);
        const parts = ["Guardado"];
        if (charged) parts.push(`${charged} crédito(s) gasto(s)`);
        if (notified) parts.push(`${notified} aluno(s) avisado(s) por e-mail`);
        if (failedNotices) {
            showToast(`${parts.join(" · ")} — ${failedNotices} aluno(s) NÃO foram avisados porque o sistema está pesado. Tente mais tarde em «Avisos pendentes».`, "error");
        } else showToast(parts.join(" · "), "ok");
    } catch (error) {
        showToast("Não foi possível guardar: " + error.message, "error");
        if (error.status === 401) { applyMe({}); navigate("/escola/entrar", true); return; }
    } finally {
        syncRunning[kind] = false;
    }
    await reloadSchoolLists();      // volta a mostrar o que está realmente guardado (e as contagens)
}

function saveRecords() { scheduleSync("records"); return true; }
function saveNewStudents() { scheduleSync("new-students"); return true; }

function normalizeSchoolCode(value) {
    return String(value || "").trim().toLocaleUpperCase("en");
}

function createId() {
    if (window.crypto && typeof window.crypto.randomUUID === "function") {
        return window.crypto.randomUUID();
    }

    return "sda-" + Date.now() + "-" +
        Math.random().toString(36).slice(2, 10);
}

function normalizeBI(value) {
    return String(value || "").trim().toUpperCase().replace(/\s+/g, "");
}

function getDocumentStatus(record) {
    if (record.estado_documentos) return record.estado_documentos;
    return record.autorizado_dtsp === true ? "aprovado" : "pendente";
}

function isRecordPublished(record) {
    return record.publicado !== false;
}

/* ==================== ROTAS / NAVEGAÇÃO ==================== */

const PAGE_TITLES = {
    "/": "RotaCarta | Gestão Digital de Escolas de Condução em Angola",
    "/sobre": "Sobre a RotaCarta",
    "/servicos": "Gestão de escolas de condução | RotaCarta",
    "/perguntas-frequentes": "Perguntas frequentes | RotaCarta",
    "/contactos": "Contactos | RotaCarta",
    "/termos": "Termos de utilização | RotaCarta",
    "/privacidade": "Política de privacidade | RotaCarta",
    "/cookies": "Política de cookies | RotaCarta",
    "/aluno/entrar": "Portal do Aluno | RotaCarta",
    "/aluno/registar": "Registo de Aluno | RotaCarta",
    "/aluno": "Área pessoal do Aluno | RotaCarta",
    "/escola/entrar": "Acesso da Escola | RotaCarta",
    "/escola/registar": "Registo de Escola | RotaCarta",
    "/escola": "Gestão da Escola | RotaCarta",
    "/escola/novos-alunos": "Novos alunos | RotaCarta",
    "/escola/plano": "Créditos e pagamento | RotaCarta",
    "/escola/pedidos": "Pedidos de alunos | RotaCarta",
    "/escola/avisos": "Avisos pendentes | RotaCarta",
    "/escola/recuperar": "Recuperar senha da escola | RotaCarta",
    "/aluno/recuperar": "Recuperar senha do aluno | RotaCarta",
    "/redefinir": "Nova senha | RotaCarta",
    "/admin": "Administração | RotaCarta",
    "404": "Página não encontrada | RotaCarta"
};

const PAGE_DESCRIPTIONS = {
    "/": "A RotaCarta simplifica a gestão de escolas de condução em Angola. Organize alunos, leia pautas de exames, publique resultados e facilite a comunicação com os alunos.",
    "/sobre": "Conheça a RotaCarta, plataforma digital para gestão de escolas de condução, organização de alunos, pautas de exames e comunicação em Angola.",
    "/servicos": "Organize alunos, leia pautas de exames, publique resultados e facilite a comunicação entre escolas de condução e alunos com a RotaCarta.",
    "/perguntas-frequentes": "Respostas sobre contas, códigos de escola, gestão de alunos, pautas e consulta de resultados de exames de condução na RotaCarta.",
    "/contactos": "Informações de contacto e suporte da plataforma RotaCarta para escolas de condução e alunos em Angola.",
    "/termos": "Consulte os termos de utilização da plataforma RotaCarta.",
    "/privacidade": "Saiba como a RotaCarta trata os dados pessoais utilizados no funcionamento da plataforma.",
    "/cookies": "Informação sobre cookies necessários e armazenamento local usados pela RotaCarta."
};
const PAGE_KEYWORDS = {
    "/": "RotaCarta, RotaCarta Angola, escolas de condução em Angola, gestão de escolas de condução, software para escolas de condução, pautas de exames de condução, portal do aluno",
    "/sobre": "RotaCarta Angola, gestão de escolas de condução, digitalização de escolas de condução",
    "/servicos": "software para escolas de condução, sistema de gestão de autoescolas, gestão de exames de condução, pautas de exames de condução",
    "/perguntas-frequentes": "consulta de pautas de condução, resultados de exames de condução, portal do aluno de condução",
    "/contactos": "RotaCarta, escolas de condução em Angola",
    "/termos": "termos de utilização RotaCarta",
    "/privacidade": "privacidade RotaCarta, dados pessoais",
    "/cookies": "cookies RotaCarta, armazenamento local"
};

function updatePageMetadata(path) {
    const description = PAGE_DESCRIPTIONS[path] || `Área ${PAGE_TITLES[path] || "RotaCarta"}.`;
    const canonical = `https://rotacarta.com${path === "/" ? "/" : path}`;
    const setMeta = (selector, content, attribute = "content") => {
        const element = document.head.querySelector(selector);
        if (element) element.setAttribute(attribute, content);
    };
    document.title = PAGE_TITLES[path] || PAGE_TITLES["404"];
    setMeta('meta[name="description"]', description);
    if (PAGE_KEYWORDS[path]) setMeta('meta[name="keywords"]', PAGE_KEYWORDS[path]);
    setMeta('meta[property="og:title"]', document.title);
    setMeta('meta[property="og:description"]', description);
    setMeta('meta[property="og:url"]', canonical);
    setMeta('meta[name="twitter:title"]', document.title);
    setMeta('meta[name="twitter:description"]', description);
    setMeta('link[rel="canonical"]', canonical, "href");
    setMeta('meta[name="robots"]', path.startsWith("/aluno") || path.startsWith("/escola") || path === "/admin" || path === "/redefinir" ? "noindex,nofollow" : "index,follow");
}

function currentPath() {
    const path = location.pathname.replace(/\/+$/, "").replace(/\/index\.html$|\/preview\.html$/, "");
    return path || "/";
}

function navigate(url, replace = false) {
    const target = new URL(url, location.origin);
    if (target.origin !== location.origin) { location.href = url; return; }
    history[replace ? "replaceState" : "pushState"]({}, "", target.pathname + target.hash);
    try { window.parent.postMessage({ type: "autopratico:navigate", path: target.pathname + target.hash, replace }, location.origin); } catch {}
    renderRoute();
}

function renderRoute() {
    let path = currentPath();
    if (path === "/admin" && !isAdmin) path = "404";      // sem página de entrada para o admin: quem não é admin vê «não encontrada»
    let section = document.querySelector(`.page[data-route="${path}"]`);
    if (!section) { path = "404"; section = document.querySelector('.page[data-route="404"]'); }

    const guard = section.dataset.guard;
    if (guard === "school" && !schoolSession) return navigate("/escola/entrar", true);
    if (guard === "student" && !studentSession) return navigate("/aluno/entrar", true);
    if (schoolSession && (path === "/escola/entrar" || path === "/escola/registar")) return navigate("/escola", true);
    if (studentSession && (path === "/aluno/entrar" || path === "/aluno/registar")) return navigate("/aluno", true);

    document.querySelectorAll(".page").forEach(page => page.classList.toggle("hidden-view", page !== section));
    document.body.classList.toggle("homepage", path === "/");
    if (window.SDA_ADS) { if (path === "/") window.SDA_ADS.enter(); else window.SDA_ADS.leave(); }
    document.body.classList.toggle("admin-mode", path === "/admin");
    updatePageMetadata(path);

    document.querySelectorAll(".site-header .nav-link[data-link]").forEach(link => {
        link.classList.toggle("active", new URL(link.href).pathname === path);
    });
    const collapse = document.getElementById("collapsibleNavId");
    if (collapse?.classList.contains("show") && window.bootstrap) bootstrap.Collapse.getOrCreateInstance(collapse).hide();

    if (path === "/aluno") renderStudentArea();
    if (path === "/admin") renderAdmin();
    if (path === "/redefinir") initResetPage();
    if (["/escola", "/escola/novos-alunos", "/escola/plano", "/escola/pedidos", "/escola/avisos"].includes(path)) {
        applyAccessUi();
        refreshBilling().then(() => { if (currentPath() === "/escola/plano") renderPlanPage(); });
        if (path === "/escola/pedidos") loadLinks();
        else refreshLinksBadge();
        if (path === "/escola/avisos") loadNotices();
        renderNoticeBanner();
    } else {
        document.body.classList.remove("plan-locked");
    }
    if (path === "/escola" || path === "/escola/novos-alunos") renderSchoolSession();
    if (path === "/escola/novos-alunos") document.getElementById("new-student-name")?.focus({ preventScroll: true });

    if (location.hash) {
        requestAnimationFrame(() => document.getElementById(location.hash.slice(1))?.scrollIntoView({ behavior: "smooth", block: "start" }));
    } else {
        window.scrollTo(0, 0);
    }
}

document.addEventListener("click", event => {
    const link = event.target.closest("a[data-link]");
    if (!link || link.target === "_blank" || event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
    event.preventDefault();
    navigate(link.getAttribute("href"));
});
window.addEventListener("popstate", () => {
    renderRoute();
    try { window.parent.postMessage({ type: "autopratico:navigate", path: location.pathname + location.hash, replace: true }, location.origin); } catch {}
});

function renderUserMenu() {
    const menu = document.getElementById("user-menu");
    menu.replaceChildren();
    const addHeader = text => { const li = document.createElement("li"); li.innerHTML = '<h6 class="dropdown-header"></h6>'; li.firstChild.textContent = text; menu.appendChild(li); };
    const addLink = (text, href) => { const li = document.createElement("li"); const a = document.createElement("a"); a.className = "dropdown-item"; a.href = href; a.dataset.link = ""; a.textContent = text; li.appendChild(a); menu.appendChild(li); };
    const addAction = (text, handler) => { const li = document.createElement("li"); const b = document.createElement("button"); b.type = "button"; b.className = "dropdown-item"; b.textContent = text; b.addEventListener("click", handler); li.appendChild(b); menu.appendChild(li); };
    if (isAdmin) { addHeader("Administração"); addLink("Painel de administração", "/admin"); const div = document.createElement("li"); div.innerHTML = '<hr class="dropdown-divider">'; menu.appendChild(div); }
    addHeader("Portal do Aluno");
    if (studentSession) { addLink("A minha área", "/aluno"); addAction("Terminar sessão", logoutStudent); }
    else { addLink("Entrar", "/aluno/entrar"); addLink("Registar", "/aluno/registar"); }
    const divider = document.createElement("li"); divider.innerHTML = '<hr class="dropdown-divider">'; menu.appendChild(divider);
    addHeader("Escola de condução");
    if (schoolSession) { addLink("Administração", "/escola"); addLink("Pedidos de alunos", "/escola/pedidos"); addLink("Avisos pendentes", "/escola/avisos"); addLink("Créditos e pagamento", "/escola/plano"); addAction("Terminar sessão", logoutSchool); }
    else { addLink("Entrar", "/escola/entrar"); addLink("Registar escola", "/escola/registar"); }
}

async function logoutStudent() {
    try { await api("POST", "/api/auth/logout", { type: "student" }); } catch { /* sessão já terminada */ }
    applyMe({ admin: isAdmin, school: schoolSession ? { id: schoolSession.accountId, name: schoolSession.schoolName, code: schoolSession.schoolCode, email: schoolSession.email } : null });
    renderUserMenu();
    navigate("/aluno/entrar");
}

async function logoutSchool() {
    billing.state = null;
    billing.lastResult = null;
    try { await api("POST", "/api/auth/logout", { type: "school" }); } catch { /* sessão já terminada */ }
    const keepStudent = studentAccount;
    applyMe({ admin: isAdmin, student: keepStudent });
    renderDashboard();
    renderNewStudents();
    renderUserMenu();
    navigate("/escola/entrar");
}

document.querySelectorAll(".school-logout-btn").forEach(button => button.addEventListener("click", logoutSchool));
document.getElementById("student-logout").addEventListener("click", logoutStudent);
document.getElementById("to-top").addEventListener("click", event => { event.preventDefault(); window.scrollTo({ top: 0, behavior: "smooth" }); });

function renderSchoolSession() {
    const schoolCode = schoolSession?.schoolCode || "";
    const schoolName = schoolSession?.schoolName || "";
    const text = schoolCode ? `${schoolName} · Código: ${schoolCode}` : "";
    document.querySelectorAll("#school-code-badge, .school-code-slot").forEach(badge => {
        badge.textContent = text;
        badge.classList.toggle("hidden", !text);
    });
    const newSchoolInput = document.getElementById("new-student-school");
    if (newSchoolInput && !newSchoolInput.value) newSchoolInput.value = schoolName;
    renderUserMenu();
    if (typeof applyAccessUi === "function") applyAccessUi();
}

function showMessage(id, text, success = false) {
    const message = document.getElementById(id);
    message.className = "form-msg " + (success ? "okk" : "err");
    message.textContent = text;
}

function hideMessage(id) {
    const message = document.getElementById(id);
    message.classList.add("hidden");
    message.textContent = "";
}

function showProfileMessage(id, text, success = false) { showMessage(id, text, success); }

async function renderStudentArea() {
    if (!studentAccount) return;
    const view = { nome_aluno: studentAccount.name, email: studentAccount.email, telefone: studentAccount.phone, numero_bi: studentAccount.bi, schoolName: studentAccount.schoolName, schoolCode: studentAccount.schoolCode };
    document.getElementById("student-account-heading").textContent = `Olá, ${view.nome_aluno}`;
    document.getElementById("student-account-contact").textContent = [view.email, view.telefone, view.schoolName].filter(Boolean).join(" · ");
    try { studentOverview = await api("GET", "/api/student/overview"); } catch (error) { if (error.status === 401) { applyMe({}); navigate("/aluno/entrar", true); return; } }
    if (studentOverview?.link && studentOverview.link.status !== "ativo") { renderStudentPending(studentOverview.link); return; }
    renderStudentDashboard(view, studentOverview);
}

function renderStudentPending(link) {
    const container = document.getElementById("student-account-result");
    container.replaceChildren();
    const refused = link.status === "recusado";
    const card = document.createElement("div");
    card.className = "student-section-card pending-link";
    const add = (tag, className, text) => { const node = document.createElement(tag); if (className) node.className = className; node.textContent = text; card.appendChild(node); return node; };

    add("h3", "student-section-title", refused ? "A escola ainda não aceitou o seu pedido" : "Falta só um passo: peça à sua escola para aceitar o seu pedido!");
    add("p", "small-note", `Para ver a data, a hora, o local e a situação do seu exame, a escola ${link.schoolName} tem de aceitar o seu pedido de vinculação. Assim que aceitar, receberá um e-mail e esta área abre-se.`);

    const rights = document.createElement("div");
    rights.className = "notice mt-3";
    const strong = document.createElement("strong");
    strong.textContent = "É um direito seu ser aceite";
    rights.append(strong, document.createTextNode("Se já fez o pagamento na escola, o seu pedido deve ser aceite — faz parte do serviço que pagou. A escola cobra-lhe esse serviço e, do valor cobrado, guarda uma parte para carregar créditos na RotaCarta; aceitar o seu pedido custa-lhe apenas 1 crédito. Por isso pode, e deve, pedir que o aceitem já."));
    card.appendChild(rights);

    add("h4", "h6 fw-bold mt-4", "O que fazer agora");
    const steps = document.createElement("ol");
    steps.className = "small-note";
    ["Vá hoje à escola (ou ligue) e diga: «Aceitem já o meu pedido!».", `Mostre-lhes o seu nome e o código ${link.schoolCode}.`, "Peça que abram a Área da Escola → «Pedidos de alunos» e carreguem em «Aceitar».", "Volte aqui: receberá um e-mail quando aceitarem."].forEach(text => { const li = document.createElement("li"); li.textContent = text; steps.appendChild(li); });
    card.appendChild(steps);

    const message = `Olá! Já me registei na RotaCarta (código ${link.schoolCode}) e já fiz o pagamento na escola. Peço que aceitem já o meu pedido de vinculação em Área da Escola → Pedidos de alunos. Obrigado!`;
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "btn btn-primary btn-sm pill mt-2";
    copy.textContent = "Copiar mensagem para a escola";
    copy.addEventListener("click", async () => {
        try { await navigator.clipboard.writeText(message); copy.textContent = "Copiada! Envie à escola"; } catch { prompt("Copie esta mensagem:", message); }
    });
    card.appendChild(copy);
    container.appendChild(card);
}

function openSchoolProfileEditor() {
    if (!schoolSession) return;
    document.getElementById("school-profile-name").value = schoolSession.schoolName || "";
    document.getElementById("school-profile-email").value = schoolSession.email || "";
    document.getElementById("school-profile-code").value = schoolSession.schoolCode || "";
    hideMessage("school-profile-message");
    document.getElementById("school-profile-editor").classList.remove("hidden");
    document.getElementById("school-profile-editor").scrollIntoView({ behavior: "smooth", block: "center" });
}

function openStudentProfileEditor() {
    if (!studentAccount) return;
    document.getElementById("student-profile-name").value = studentAccount.name || "";
    document.getElementById("student-profile-email").value = studentAccount.email || "";
    document.getElementById("student-profile-phone").value = studentAccount.phone || "";
    document.getElementById("student-profile-bi").value = studentAccount.bi || "";
    document.getElementById("student-profile-school").value = `${studentAccount.schoolName || "Escola associada"} · ${studentAccount.schoolCode || ""}`;
    hideMessage("student-profile-message");
    document.getElementById("student-profile-editor").classList.remove("hidden");
    document.getElementById("student-profile-editor").scrollIntoView({ behavior: "smooth", block: "center" });
}

function renderStudentDashboard(account, overview) {
    const container = document.getElementById("student-account-result");
    const newStudent = overview?.newStudent || null;
    const studentRecords = (overview?.records || []).slice()
        .sort((a, b) => String(b.data_exame).localeCompare(String(a.data_exame)));
    const latest = studentRecords[0];
    const documentState = latest ? getDocumentStatus(latest) : null;

    const practical = !newStudent
        ? { value: "Sem pedido registado", note: `Conta associada a ${account.schoolName || "uma escola"}; ainda não foi localizado um pedido de inscrição para aulas práticas.`, tone: "tone-neutral" }
        : newStudent.estado === "autorizado"
            ? { value: "Aprovado para iniciar aulas práticas", note: `${newStudent.escola || "Escola de condução"} · Pedido em ${formatDate(newStudent.data_pedido)}`, tone: "tone-success" }
            : newStudent.estado === "devolvido"
                ? { value: "Pedido devolvido à escola", note: `${newStudent.escola || "Escola de condução"} · Consulte a escola para mais informações.`, tone: "tone-danger" }
                : { value: "Pedido em análise", note: `${newStudent.escola || "Escola de condução"} · Pedido em ${formatDate(newStudent.data_pedido)}`, tone: "tone-warning" };

    const aptitude = !latest
        ? { value: "Sem pauta publicada", note: "A aptidão será apresentada quando a escola publicar os documentos para exame.", tone: "tone-neutral" }
        : documentState === "aprovado"
            ? { value: "Apto para exame", note: `Documentos aprovados · Pauta de ${formatDate(latest.data_exame)}`, tone: "tone-success" }
            : documentState === "devolvido"
                ? { value: "Documentos devolvidos", note: latest.motivo_devolucao || "Contacte a escola para corrigir os documentos.", tone: "tone-danger" }
                : { value: "Documentos em análise", note: `Última pauta publicada em ${formatDate(latest.data_exame)}.`, tone: "tone-warning" };

    container.replaceChildren();

    const summaryGrid = document.createElement("div");
    summaryGrid.className = "student-summary-grid";
    [
        { label: "Aulas práticas", ...practical },
        { label: "Situação para exame", ...aptitude },
        { label: "Pautas publicadas", value: String(studentRecords.length), note: studentRecords.length ? "Consulte o histórico das suas pautas abaixo." : "As pautas publicadas pela escola aparecerão aqui.", tone: studentRecords.length ? "tone-neutral" : "tone-neutral" }
    ].forEach(item => {
        const card = document.createElement("article");
        card.className = `student-summary-card ${item.tone}`;
        const label = document.createElement("p");
        label.className = "summary-label";
        label.textContent = item.label;
        const value = document.createElement("p");
        value.className = "summary-value";
        value.textContent = item.value;
        const note = document.createElement("p");
        note.className = "summary-note";
        note.textContent = item.note;
        card.append(label, value, note);
        summaryGrid.appendChild(card);
    });
    container.appendChild(summaryGrid);

    const shortcuts = document.createElement("div");
    shortcuts.className = "student-shortcuts";
    [
        { title: "Os meus pedidos", detail: "Consulte a situação da inscrição e dos documentos.", target: "student-process-section" },
        { title: "Pautas e exames", detail: "Veja as datas e os locais das pautas publicadas.", target: "student-history-section" },
        { title: "Dados da conta", detail: [account.email, account.telefone].filter(Boolean).join(" · ") || "Os seus dados de contacto." }
    ].forEach(item => {
        const card = document.createElement(item.target ? "button" : "article");
        card.className = "student-section-card";
        if (item.target) {
            card.type = "button";
            card.addEventListener("click", () => document.getElementById(item.target)?.scrollIntoView({ behavior: "smooth", block: "start" }));
        }
        const title = document.createElement("h4");
        title.className = "student-section-title";
        title.textContent = item.title;
        const detail = document.createElement("p");
        detail.className = "small-note";
        detail.textContent = item.detail;
        card.append(title, detail);
        shortcuts.appendChild(card);
    });
    container.appendChild(shortcuts);

    const processSection = document.createElement("section");
    processSection.id = "student-process-section";
    processSection.className = "student-section-card";
    const processHeading = document.createElement("h4");
    processHeading.className = "student-section-title";
    processHeading.textContent = "Acompanhamento dos pedidos";
    const processList = document.createElement("div");
    processList.className = "student-process-list";
    [
        { title: "Inscrição para aulas práticas", status: practical.value, detail: practical.note, tone: practical.tone },
        { title: "Aptidão para exame", status: aptitude.value, detail: aptitude.note, tone: aptitude.tone }
    ].forEach(item => {
        const row = document.createElement("div");
        row.className = "student-process-row";
        const copy = document.createElement("div");
        const title = document.createElement("p");
        title.className = "student-process-title";
        title.textContent = item.title;
        const detail = document.createElement("p");
        detail.className = "student-process-detail";
        detail.textContent = item.detail;
        copy.append(title, detail);
        const badge = document.createElement("span");
        badge.className = `student-status-badge ${item.tone}`;
        badge.textContent = item.status;
        row.append(copy, badge);
        processList.appendChild(row);
    });
    processSection.append(processHeading, processList);
    container.appendChild(processSection);

    const historySection = document.createElement("section");
    historySection.id = "student-history-section";
    historySection.className = "student-section-card";
    const historyHeading = document.createElement("h4");
    historyHeading.className = "student-section-title";
    historyHeading.textContent = "Atividade recente";
    historySection.appendChild(historyHeading);
    if (!newStudent && !studentRecords.length) {
        const empty = document.createElement("p");
        empty.className = "student-empty-state mt-4";
        empty.textContent = "Ainda não há pedidos ou pautas associados ao seu BI. Quando a escola publicar uma atualização, ela aparecerá nesta área.";
        historySection.appendChild(empty);
    } else {
        const table = document.createElement("table");
        table.className = "student-history-table";
        const head = document.createElement("thead");
        const headRow = document.createElement("tr");
        ["Data", "Pedido", "Detalhe", "Estado"].forEach(text => {
            const cell = document.createElement("th");
            cell.textContent = text;
            headRow.appendChild(cell);
        });
        head.appendChild(headRow);
        const body = document.createElement("tbody");
        const activities = [];
        if (newStudent) activities.push({
            date: newStudent.data_pedido,
            label: "Inscrição para aulas práticas",
            detail: newStudent.escola || "Escola de condução",
            status: practical.value
        });
        studentRecords.forEach(record => activities.push({
            date: record.data_exame,
            label: "Pauta de exame",
            detail: [record.local_exame, record.hora_exame].filter(Boolean).join(" · ") || "Local e hora não indicados",
            status: getDocumentStatus(record) === "aprovado" ? "Apto para exame" : getDocumentStatus(record) === "devolvido" ? "Documentos devolvidos" : "Em análise"
        }));
        activities.sort((a, b) => String(b.date).localeCompare(String(a.date)));
        activities.forEach(activity => {
            const row = document.createElement("tr");
            [formatDate(activity.date), activity.label, activity.detail, activity.status].forEach(text => {
                const cell = document.createElement("td");
                cell.textContent = text;
                row.appendChild(cell);
            });
            body.appendChild(row);
        });
        table.append(head, body);
        historySection.appendChild(table);
    }
    container.appendChild(historySection);
}



document.getElementById("student-school-code").addEventListener("input", event => {
    event.target.value = normalizeSchoolCode(event.target.value).replace(/\s+/g, "");
});
document.getElementById("hero-consult-form").addEventListener("submit", event => {
    event.preventDefault();
    const bi = document.getElementById("hero-student-bi").value.trim();
    if (!bi) return;
    showStudentResult(bi, "hero-student-result").then(() => document.getElementById("hero-student-result").scrollIntoView({ behavior: "smooth", block: "start" }));
});

document.getElementById("school-profile-edit-open").addEventListener("click", openSchoolProfileEditor);
["school-profile-edit-close", "school-profile-edit-cancel"].forEach(id => {
    document.getElementById(id).addEventListener("click", () => document.getElementById("school-profile-editor").classList.add("hidden"));
});
function setBusy(button, busy, label) {
    if (!button) return;
    if (busy) { button.dataset.label = button.textContent; button.textContent = label || "A processar…"; }
    else if (button.dataset.label) button.textContent = button.dataset.label;
    button.disabled = busy;
}

document.getElementById("school-profile-form").addEventListener("submit", async event => {
    event.preventDefault();
    try {
        const result = await api("PUT", "/api/school/profile", { name: document.getElementById("school-profile-name").value, email: document.getElementById("school-profile-email").value });
        schoolSession = { ...schoolSession, schoolName: result.school.name, email: result.school.email };
        renderSchoolSession();
        showProfileMessage("school-profile-message", "Perfil da escola actualizado.", true);
    } catch (error) { showProfileMessage("school-profile-message", error.message); }
});

document.getElementById("student-profile-edit-open").addEventListener("click", openStudentProfileEditor);
["student-profile-edit-close", "student-profile-edit-cancel"].forEach(id => {
    document.getElementById(id).addEventListener("click", () => document.getElementById("student-profile-editor").classList.add("hidden"));
});
document.getElementById("student-profile-form").addEventListener("submit", async event => {
    event.preventDefault();
    try {
        const result = await api("PUT", "/api/student/profile", { name: document.getElementById("student-profile-name").value, email: document.getElementById("student-profile-email").value, phone: document.getElementById("student-profile-phone").value });
        studentAccount = result.student;
        renderStudentArea();
        showProfileMessage("student-profile-message", "Perfil actualizado.", true);
    } catch (error) { showProfileMessage("student-profile-message", error.message); }
});

/* ---------- Registo e entrada (validação final no servidor) ---------- */

async function afterSchoolAuth(result) {
    applyMe({ admin: isAdmin, school: result.school, student: studentAccount });
    await loadSchoolData();
    billing.state = null;
    renderUserMenu();
    navigate("/escola");
}

async function afterAdminAuth() {
    isAdmin = true;
    renderUserMenu();
    navigate("/admin");
}

async function afterStudentAuth(result) {
    applyMe({ admin: isAdmin, school: schoolSession ? { id: schoolSession.accountId, name: schoolSession.schoolName, code: schoolSession.schoolCode, email: schoolSession.email } : null, student: result.student });
    renderUserMenu();
    navigate("/aluno");
}

function bindAuthForm(formId, messageId, buttonId, handler) {
    document.getElementById(formId).addEventListener("submit", async event => {
        event.preventDefault();
        const button = document.getElementById(buttonId);
        setBusy(button, true);
        hideMessage(messageId);
        try {
            await handler();
        } catch (error) {
            showMessage(messageId, error.message || "Não foi possível concluir.");
        } finally {
            setBusy(button, false);
        }
    });
}

bindAuthForm("school-register-form", "school-register-message", "school-register-submit", async () => {
    const password = document.getElementById("school-password").value;
    if (password !== document.getElementById("school-password2").value) throw new Error("As palavras-passe não coincidem.");
    const result = await api("POST", "/api/auth/school/register", {
        schoolName: document.getElementById("school-name").value,
        email: document.getElementById("school-email").value,
        password,
        acceptTerms: document.getElementById("school-terms").checked,
        acceptResponsibility: document.getElementById("school-responsibility-accept").checked
    });
    document.getElementById("school-register-form").reset();
    await afterSchoolAuth(result);
});

bindAuthForm("school-login-form", "school-login-message", "school-login-submit", async () => {
    const result = await api("POST", "/api/auth/school/login", { email: document.getElementById("school-login-email").value, password: document.getElementById("school-login-password").value });
    document.getElementById("school-login-form").reset();
    if (result.admin) { await afterAdminAuth(); return; }
    await afterSchoolAuth(result);
});

bindAuthForm("student-register-form", "student-register-message", "student-register-submit", async () => {
    const password = document.getElementById("student-password").value;
    if (password !== document.getElementById("student-password2").value) throw new Error("As palavras-passe não coincidem.");
    const result = await api("POST", "/api/auth/student/register", {
        name: document.getElementById("student-name").value,
        bi: document.getElementById("student-bi").value,
        schoolCode: document.getElementById("student-school-code").value,
        phone: document.getElementById("student-phone").value,
        email: document.getElementById("student-email").value,
        password,
        acceptTerms: document.getElementById("student-terms").checked
    });
    document.getElementById("student-register-form").reset();
    await afterStudentAuth(result);
});

bindAuthForm("student-login-form", "student-login-message", "student-login-submit", async () => {
    const result = await api("POST", "/api/auth/student/login", { email: document.getElementById("student-login-email").value, password: document.getElementById("student-login-password").value });
    document.getElementById("student-login-form").reset();
    if (result.admin) { await afterAdminAuth(); return; }
    await afterStudentAuth(result);
});

/* ---------- Recuperação de senha ---------- */

[["school", "/escola/entrar"], ["student", "/aluno/entrar"]].forEach(([type]) => {
    bindAuthForm(`${type}-forgot-form`, `${type}-forgot-message`, `${type}-forgot-submit`, async () => {
        const result = await api("POST", "/api/auth/forgot", { type, email: document.getElementById(`${type}-forgot-email`).value });
        showMessage(`${type}-forgot-message`, result.message, true);
        document.getElementById(`${type}-forgot-form`).reset();
    });
});

let resetToken = "";
async function initResetPage() {
    const fromHash = new URLSearchParams(location.hash.slice(1)).get("t");
    if (fromHash) {                       // guarda o código só em memória e retira-o do endereço
        resetToken = fromHash;
        history.replaceState({}, "", location.pathname);
    }
    const form = document.getElementById("reset-form");
    const invalid = document.getElementById("reset-invalid");
    let valid = false;
    if (resetToken) { try { valid = (await api("POST", "/api/auth/reset-check", { token: resetToken })).valid; } catch { valid = false; } }
    form.classList.toggle("hidden", !valid);
    invalid.classList.toggle("hidden", valid);
    document.getElementById("reset-done").classList.add("hidden");
}

bindAuthForm("reset-form", "reset-message", "reset-submit", async () => {
    const password = document.getElementById("reset-password").value;
    if (password !== document.getElementById("reset-password2").value) throw new Error("As palavras-passe não coincidem.");
    const result = await api("POST", "/api/auth/reset", { token: resetToken, password });
    resetToken = "";
    applyMe({});
    renderUserMenu();
    document.getElementById("reset-form").classList.add("hidden");
    const done = document.getElementById("reset-done");
    done.classList.remove("hidden");
    document.getElementById("reset-login-link").setAttribute("href", result.type === "student" ? "/aluno/entrar" : "/escola/entrar");
});

/* ---------- Faixa de avisos ---------- */
(function startTicker() {
    const items = Array.from(document.querySelectorAll("#ticker span"));
    if (items.length < 2) return;
    let index = 0;
    setInterval(() => {
        items[index].classList.remove("on");
        index = (index + 1) % items.length;
        items[index].classList.add("on");
    }, 5000);
})();

/* ==================== ESTATÍSTICAS E TABELA ==================== */

function renderDashboard() {
    document.getElementById("stat-exams").textContent = schoolStats.exams;
    document.getElementById("stat-students").textContent = schoolStats.published;
    document.getElementById("stat-approved").textContent = schoolStats.approved;
    document.getElementById("stat-pending").textContent = schoolStats.pending;
    renderTable();
}

function makeBadge(text, className) {
    const span = document.createElement("span");
    span.className = "sit " + className;
    span.textContent = text;
    return span;
}

function createActionButton(text, className, handler) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = className;
    button.textContent = text;
    button.addEventListener("click", handler);
    return button;
}

function renderTable() {
    const tbody = document.getElementById("records-table");
    tbody.replaceChildren();

    const filtered = [...records];

    filtered.forEach(record => {
        const row = document.createElement("tr");

        const nameCell = document.createElement("td");
        const name = document.createElement("p");
        name.className = "fw-semibold";
        name.textContent = record.nome_aluno;
        nameCell.appendChild(name);

        if (String(record.origem || "").includes("IA")) {
            const origin = document.createElement("span");
            origin.className = "d-block small text-primary";
            origin.textContent = "Leitura por IA";
            nameCell.appendChild(origin);
        }

        const biCell = document.createElement("td");
        biCell.textContent = record.numero_bi;

        const dateCell = document.createElement("td");
        dateCell.textContent = formatDate(record.data_exame);

        const locationCell = document.createElement("td");
        locationCell.textContent = record.local_exame || "—";

        const timeCell = document.createElement("td");
        timeCell.textContent = record.hora_exame || "—";

        const docsCell = document.createElement("td");
        const docStatus = getDocumentStatus(record);
        const docLabels = {
            pendente: ["Em análise", "sit-warn"],
            aprovado: ["Apto para exame", "sit-ok"],
            devolvido: ["Não apto · devolvido à escola", "sit-bad"]
        };
        const [docLabel, docClass] = docLabels[docStatus] || docLabels.pendente;
        docsCell.appendChild(makeBadge(docLabel, docClass));
        if (docStatus === "devolvido" && record.motivo_devolucao) {
            const reason = document.createElement("p");
            reason.className = "small text-muted mt-1";
            reason.textContent = record.motivo_devolucao;
            docsCell.appendChild(reason);
        }

        const publishedCell = document.createElement("td");
        const publishButton = document.createElement("button");
        const published = isRecordPublished(record);
        publishButton.type = "button";
        publishButton.className = "sit " + (published ? "sit-ok" : "sit-off");
        publishButton.textContent = published ? "Publicado" : "Não publicado";
        publishButton.addEventListener("click", () => setRecordPublished(record.id, !published));
        publishedCell.appendChild(publishButton);

        const actionsCell = document.createElement("td");
        const actions = document.createElement("div");
        actions.className = "d-flex align-items-center gap-2";

        actions.appendChild(createActionButton(
            "Editar", "btn btn-sm btn-secondary",
            () => editRecord(record.id)
        ));

        actions.appendChild(createActionButton(
            "Eliminar", "btn-danger-soft",
            () => deleteRecord(record.id)
        ));

        actionsCell.appendChild(actions);

        [
            nameCell, biCell, dateCell, locationCell, timeCell,
            docsCell, publishedCell, actionsCell
        ].forEach(cell => row.appendChild(cell));

        tbody.appendChild(row);
    });

    document.getElementById("empty-records").classList.toggle(
        "hidden", filtered.length > 0
    );

    document.getElementById("table-count").textContent =
        (recordsQuery ? "Resultados da pesquisa: " : "Últimos registos: ") + filtered.length + (filtered.length === 1 ? " registo" : " registos") +
        " · mostramos no máximo 10; use a pesquisa para encontrar outros.";
}

function formatDate(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ""))) {
        return "—";
    }

    const [year, month, day] = value.split("-");
    return day + "/" + month + "/" + year;
}

document.getElementById("search-records").addEventListener("input", debounce(async event => {
    recordsQuery = event.target.value.trim();
    try { records = (await api("GET", "/api/school/records?q=" + encodeURIComponent(recordsQuery))).records; recordsSnap = snapOf(records); } catch (error) { showToast(error.message, "error"); }
    renderTable();
}, 400));

/* ==================== PUBLICAÇÃO DE PAUTAS ==================== */

function setRecordPublished(id, published) {
    if (published) {
        const confirmed = window.confirm("Aviso importante\n\nConfirma que os dados desta pauta provêm de uma pauta oficial e que a escola tem autorização para os divulgar? A escola é responsável pelo conteúdo publicado. A RotaCarta disponibiliza ferramentas digitais de gestão e consulta.");
        if (!confirmed) return;
    }
    const previous = [...records];
    records = records.map(record => record.id === id
        ? { ...record, publicado: published, atualizado_em: new Date().toISOString() }
        : record);
    if (!saveRecords()) {
        records = previous;
        return;
    }
    renderDashboard();
}

/* ==================== REGISTO MANUAL ==================== */

const examForm = document.getElementById("exam-form");

document.getElementById("estado-documentos").addEventListener("change", event => {
    const showReason = event.target.value === "devolvido";
    document.getElementById("motivo-devolucao-wrap").classList.toggle("hidden", !showReason);
    document.getElementById("motivo-devolucao").required = showReason;
});

examForm.addEventListener("submit", event => {
    event.preventDefault();

    const editId = document.getElementById("edit-id").value;
    const oldRecord = editId
        ? records.find(record => record.id === editId)
        : null;

    const nome = document.getElementById("nome").value.trim();
    const bi = document.getElementById("bi").value.trim();
    const data = document.getElementById("data-exame").value;
    const local = document.getElementById("local-exame").value.trim();
    const hora = document.getElementById("hora-exame").value;
    const estadoDocumentos = document.getElementById("estado-documentos").value;
    const motivoDevolucao = document.getElementById("motivo-devolucao").value.trim();
    const publicado = document.getElementById("publicado").checked;
    if (publicado && !oldRecord?.publicado && !needCredits(1, "publicar esta pauta")) return;

    if (!nome || !bi || !data) {
        alert("Preenche todos os campos obrigatórios.");
        return;
    }

    if (!isValidDate(data)) {
        alert("A data do exame é inválida.");
        return;
    }

    const legacyRecordWithoutSchedule = oldRecord &&
        (!oldRecord.local_exame || !oldRecord.hora_exame);
    if ((!local || !hora) && !legacyRecordWithoutSchedule) {
        alert("Preenche o local e a hora do exame.");
        return;
    }
    if (hora && !isValidTime(hora)) {
        alert("A hora do exame é inválida.");
        return;
    }

    if (!["pendente", "aprovado", "devolvido"].includes(estadoDocumentos)) {
        alert("Seleciona uma decisão válida para os documentos.");
        return;
    }
    if (estadoDocumentos === "devolvido" && !motivoDevolucao) {
        alert("Indica o motivo para devolver os documentos à escola.");
        return;
    }

    const newRecord = {
        ...(oldRecord || {}),
        id: editId || createId(),
        nome_aluno: nome,
        numero_bi: bi,
        data_exame: data,
        local_exame: local || oldRecord?.local_exame || "",
        hora_exame: hora || oldRecord?.hora_exame || "",
        estado_documentos: estadoDocumentos,
        motivo_devolucao: estadoDocumentos === "devolvido" ? motivoDevolucao : "",
        autorizado_dtsp: estadoDocumentos === "aprovado",
        publicado,
        origem: oldRecord?.origem || "Manual",
        criado_em: oldRecord
            ? (oldRecord.criado_em || new Date().toISOString())
            : new Date().toISOString(),
        atualizado_em: new Date().toISOString()
    };

    const previous = [...records];

    if (oldRecord) {
        records = records.map(record =>
            record.id === editId ? newRecord : record
        );

    } else {
        records.push(newRecord);
    }

    if (!saveRecords()) {
        records = previous;
        return;
    }

    resetForm();
    renderDashboard();

    alert(editId ? "Registo atualizado com sucesso." : "Registo guardado com sucesso.");
});

function isValidDate(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const [year, month, day] = value.split("-").map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year &&
        date.getUTCMonth() === month - 1 &&
        date.getUTCDate() === day;
}

function isValidTime(value) {
    return /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(String(value || ""));
}

function editRecord(id) {
    const record = records.find(item => item.id === id);
    if (!record) return;

    document.getElementById("edit-id").value = record.id;
    document.getElementById("nome").value = record.nome_aluno;
    document.getElementById("bi").value = record.numero_bi;
    document.getElementById("data-exame").value = record.data_exame;
    document.getElementById("local-exame").value = record.local_exame || "";
    document.getElementById("hora-exame").value = record.hora_exame || "";
    document.getElementById("estado-documentos").value = getDocumentStatus(record);
    document.getElementById("motivo-devolucao").value = record.motivo_devolucao || "";
    document.getElementById("motivo-devolucao-wrap").classList.toggle("hidden", getDocumentStatus(record) !== "devolvido");
    document.getElementById("motivo-devolucao").required = getDocumentStatus(record) === "devolvido";
    document.getElementById("publicado").checked = isRecordPublished(record);

    document.getElementById("save-exam").textContent = "Guardar alterações";
    document.getElementById("cancel-edit").classList.remove("hidden");
    const editMessage = document.getElementById("edit-mode-message");
    editMessage.className = "alert alert-info mt-3 py-2 small";
    editMessage.textContent = "Modo de edição. As alterações só serão aplicadas quando clicares em Guardar alterações.";

    document.getElementById("exam-form").scrollIntoView({
        behavior: "smooth",
        block: "start"
    });
}

function resetForm(notice = "") {
    examForm.reset();
    document.getElementById("motivo-devolucao-wrap").classList.add("hidden");
    document.getElementById("motivo-devolucao").required = false;

    document.getElementById("edit-id").value = "";
    document.getElementById("save-exam").textContent = "Guardar registo";
    document.getElementById("cancel-edit").classList.add("hidden");
    const editMessage = document.getElementById("edit-mode-message");
    if (notice) {
        editMessage.className = "alert alert-success mt-3 py-2 small";
        editMessage.textContent = notice;
    } else {
        editMessage.className = "hidden mt-3";
        editMessage.textContent = "";
    }
}

document.getElementById("cancel-edit").addEventListener("click", event => {
    event.preventDefault();
    if (!document.getElementById("edit-id").value) return;
    resetForm("Edição cancelada. O registo original foi mantido.");
});

function deleteRecord(id) {
    const record = records.find(item => item.id === id);
    if (!record) return;

    if (!confirm(
        "Eliminar o registo do exame de " + record.nome_aluno + "?"
    )) return;

    const previous = [...records];
    records = records.filter(item => item.id !== id);

    if (!saveRecords()) {
        records = previous;
        return;
    }

    renderDashboard();
}

/* ==================== NOVOS ALUNOS / INÍCIO DE AULAS ==================== */

const newStudentForm = document.getElementById("new-student-form");
newStudentForm.addEventListener("submit", event => {
    event.preventDefault();
    const student = {
        id: createId(),
        nome_aluno: document.getElementById("new-student-name").value.trim(),
        numero_bi: document.getElementById("new-student-bi").value.trim(),
        escola: document.getElementById("new-student-school").value.trim(),
        data_pedido: document.getElementById("new-student-date").value,
        estado: document.getElementById("new-student-status").value,
        criado_em: new Date().toISOString(),
        atualizado_em: new Date().toISOString()
    };
    if (!student.nome_aluno || !student.numero_bi || !student.escola || !isValidDate(student.data_pedido)) {
        alert("Preenche o nome, BI, escola e uma data válida.");
        return;
    }
    if (student.estado === "autorizado" && !needCredits(1, "autorizar este aluno a iniciar as aulas práticas")) return;
    if (newStudents.some(item => normalizeBI(item.numero_bi) === normalizeBI(student.numero_bi))) {
        alert("Já existe um pedido de novo aluno com esse BI. Atualiza o estado na lista existente.");
        return;
    }
    const previous = newStudents;
    newStudents = [...newStudents, student];
    if (!saveNewStudents()) {
        newStudents = previous;
        return;
    }
    newStudentForm.reset();
    renderNewStudents();
});

function renderNewStudents() {
    const tbody = document.getElementById("new-students-table");
    tbody.replaceChildren();
    newStudents.sort((a, b) => String(b.data_pedido).localeCompare(String(a.data_pedido)));
    newStudents.forEach(student => {
        const row = document.createElement("tr");
        [student.nome_aluno, student.numero_bi, student.escola, formatDate(student.data_pedido)].forEach(value => {
            const cell = document.createElement("td");
            cell.textContent = value || "—";
            row.appendChild(cell);
        });
        const statusCell = document.createElement("td");
        const statusSelect = document.createElement("select");
        statusSelect.className = "field";
        [["pendente", "Aguarda decisão"], ["autorizado", "Pode iniciar aulas"], ["devolvido", "Documentos devolvidos"]].forEach(([value, label]) => {
            const option = document.createElement("option");
            option.value = value;
            option.textContent = label;
            statusSelect.appendChild(option);
        });
        statusSelect.value = student.estado || "pendente";
        statusSelect.addEventListener("change", () => updateNewStudentStatus(student.id, statusSelect.value));
        statusCell.appendChild(statusSelect);
        const actionCell = document.createElement("td");
        actionCell.appendChild(createActionButton("Remover", "btn-danger-soft", () => removeNewStudent(student.id)));
        row.append(statusCell, actionCell);
        tbody.appendChild(row);
    });
    document.getElementById("new-students-empty").classList.toggle("hidden", newStudents.length > 0);
    const note = document.getElementById("new-students-note");
    if (note) note.textContent = (newQuery ? "Resultados da pesquisa: " : "Últimos pedidos: ") + newStudents.length + " · mostramos no máximo 10; use a pesquisa para encontrar outros.";
}

const searchNewStudents = document.getElementById("search-new-students");
if (searchNewStudents) searchNewStudents.addEventListener("input", debounce(async event => {
    newQuery = event.target.value.trim();
    try { newStudents = (await api("GET", "/api/school/new-students?q=" + encodeURIComponent(newQuery))).newStudents; newSnap = snapOf(newStudents); } catch (error) { showToast(error.message, "error"); }
    renderNewStudents();
}, 400));

function updateNewStudentStatus(id, status) {
    const current = newStudents.find(item => item.id === id);
    if (status === "autorizado" && current?.estado !== "autorizado" && !needCredits(1, "autorizar este aluno a iniciar as aulas práticas")) { renderNewStudents(); return; }
    const previous = newStudents;
    newStudents = newStudents.map(item => item.id === id ? { ...item, estado: status, atualizado_em: new Date().toISOString() } : item);
    if (!saveNewStudents()) newStudents = previous;
}

function removeNewStudent(id) {
    const previous = newStudents;
    newStudents = newStudents.filter(item => item.id !== id);
    if (!saveNewStudents()) newStudents = previous;
    renderNewStudents();
}

/* ==================== LEITURA DE PAUTA COM IA ==================== */

const MAX_PHOTOS = 5;
const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
const MAX_PHOTO_UPLOAD_BYTES = 2.8 * 1024 * 1024;
const SUPPORTED_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"]);
// Ordem de tentativa: Groq primeiro; se falhar, passa automaticamente para o Gemini.
const AI_ENGINES = [
    { id: "groq", name: "Groq", url: "/api/groq/extract" },
    { id: "gemini", name: "Gemini", url: "/api/gemini/extract" }
];

const fileInput = document.getElementById("pauta-file");
const processAIButton = document.getElementById("process-ai");
const clearButton = document.getElementById("clear-image");
const aiStatus = document.getElementById("ai-status");
const saveAIStudentsButton = document.getElementById("save-ai-students");
const aiResults = document.getElementById("ai-results");
const aiResultsBody = document.getElementById("ai-results-body");

const aiSession = { data_exame: "", local_exame: "", hora_exame: "" };   // dados do exame, iguais para todos os alunos
const aiSessionInputs = { data_exame: "ai-data-exame", local_exame: "ai-local-exame", hora_exame: "ai-hora-exame" };
let photoStates = [];          // estado de cada fotografia selecionada
let imagePreviewUrls = [];
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

saveAIStudentsButton.addEventListener("click", saveAIStudents);
function sessionFieldInvalid(field) {
    if (field === "data_exame") return !isValidDate(aiSession.data_exame);
    if (field === "hora_exame") return !isValidTime(aiSession.hora_exame);
    return !aiSession.local_exame.trim();
}
function refreshSessionInputs() {
    Object.entries(aiSessionInputs).forEach(([field, id]) => {
        const input = document.getElementById(id);
        if (input.value !== aiSession[field]) input.value = aiSession[field];
        input.classList.toggle("is-bad", currentExtractedStudents.length > 0 && sessionFieldInvalid(field));
    });
}
Object.entries(aiSessionInputs).forEach(([field, id]) => {
    document.getElementById(id).addEventListener("input", event => {
        aiSession[field] = event.target.value;
        pendingStudentsSaved = false;
        event.target.classList.toggle("is-bad", sessionFieldInvalid(field));
    });
});
function resetAISession() { Object.keys(aiSession).forEach(field => { aiSession[field] = ""; }); refreshSessionInputs(); }
processAIButton.addEventListener("click", processPauta);
clearButton.addEventListener("click", clearImage);
document.getElementById("discard-ai-rows").addEventListener("click", () => {
    if (!currentExtractedStudents.length) return;
    if (!confirm("Descartar a lista de alunos lidos? As alterações ainda não registadas serão perdidas.")) return;
    currentExtractedStudents = [];
    pendingStudentsSaved = true;
    resetAISession();
    renderAIRows();
    aiStatus.classList.add("hidden");
});

fileInput.addEventListener("change", () => {
    const files = Array.from(fileInput.files || []);
    if (!files.length) { clearImage(); return; }
    if (files.length > MAX_PHOTOS) {
        clearImage();
        showAIStatus(`Pode enviar no máximo ${MAX_PHOTOS} fotografias de cada vez. Se tiver mais páginas, leia primeiro estas e depois envie as restantes.`, "error");
        return;
    }
    const invalidType = files.find(file => !SUPPORTED_IMAGE_TYPES.has(file.type));
    if (invalidType) {
        clearImage();
        showAIStatus(`Formato não suportado em «${invalidType.name}». Use JPG, PNG, WebP ou HEIC.`, "error");
        return;
    }
    const oversized = files.find(file => file.size > MAX_PHOTO_BYTES);
    if (oversized) {
        clearImage();
        showAIStatus(`A fotografia «${oversized.name}» tem mais de 10 MB. Reduza o tamanho.`, "error");
        return;
    }
    selectedImages = files;
    photoStates = files.map(() => ({ status: "wait" }));
    renderImagePreviews(files);
    document.getElementById("image-preview-wrap").classList.remove("hidden");
    processAIButton.disabled = false;
    document.getElementById("ai-progress").classList.add("hidden");
    showAIStatus(files.length === 1
        ? "Fotografia seleccionada. Clique em «Ler com IA»."
        : `${files.length} fotografias seleccionadas. Serão lidas uma a uma; clique em «Ler com IA».`, "info");
});

function clearImage() {
    if (isProcessing) return;
    selectedImages = [];
    photoStates = [];
    fileInput.value = "";
    processAIButton.disabled = true;
    clearImagePreviews();
    document.getElementById("image-preview-wrap").classList.add("hidden");
    document.getElementById("ai-progress").classList.add("hidden");
    aiStatus.classList.add("hidden");
}

function clearImagePreviews() {
    imagePreviewUrls.forEach(url => URL.revokeObjectURL(url));
    imagePreviewUrls = [];
    document.getElementById("image-previews").replaceChildren();
}

const PHOTO_BADGES = {
    wait: ["Em espera", "sit-off"],
    reading: ["A ler…", "sit-warn"],
    done: ["Lida", "sit-ok"],
    failed: ["Falhou", "sit-bad"]
};

function renderImagePreviews(files) {
    const container = document.getElementById("image-previews");
    clearImagePreviews();
    files.forEach((file, index) => {
        const col = document.createElement("div");
        col.className = "col-6 col-md-4 col-xl-2";
        const card = document.createElement("div");
        card.className = "photo-card";
        const image = document.createElement("img");
        const url = URL.createObjectURL(file);
        imagePreviewUrls.push(url);
        image.src = url;
        image.alt = `Pré-visualização da fotografia ${index + 1}`;
        const badge = document.createElement("span");
        badge.className = "sit mt-2";
        badge.dataset.photoBadge = String(index);
        const caption = document.createElement("div");
        caption.className = "cap";
        caption.textContent = `${index + 1}. ${file.name}`;
        card.append(image, caption, badge);
        col.appendChild(card);
        container.appendChild(col);
        refreshPhotoBadge(index);
    });
}

function refreshPhotoBadge(index) {
    const badge = document.querySelector(`[data-photo-badge="${index}"]`);
    if (!badge) return;
    const state = photoStates[index] || { status: "wait" };
    const [label, tone] = PHOTO_BADGES[state.status];
    badge.className = "sit mt-2 " + tone;
    badge.textContent = label;
    badge.title = state.error || "";
}

function showAIStatus(message, type) {
    const styles = { info: "alert alert-info", success: "alert alert-success", error: "alert alert-danger", warning: "alert alert-warning" };
    aiStatus.classList.remove("hidden");
    aiStatus.className = "mt-3 mb-0 small " + (styles[type] || styles.info);
    aiStatus.textContent = message;
}

/* ---------- Barra de progresso ---------- */

let progressTimer = null;
let progressValue = 0;

function setProgress(percent, label) {
    progressValue = Math.max(progressValue, Math.min(100, percent));
    const rounded = Math.round(progressValue);
    document.getElementById("ai-progress-bar").style.width = progressValue + "%";
    document.getElementById("ai-progress-pct").textContent = rounded + "%";
    document.querySelector("#ai-progress .progress").setAttribute("aria-valuenow", String(rounded));
    if (label) document.getElementById("ai-progress-label").textContent = label;
}

// Faz a barra avançar continuamente durante a leitura de uma fotografia:
// anda depressa no início e abranda perto do limite, sem nunca ficar parada nem saltar para 100%.
function startPhotoProgress(photoIndex, total, label) {
    stopPhotoProgress();
    const slice = 100 / total;
    const base = photoIndex * slice;
    let fraction = 0.04;
    setProgress(base + fraction * slice, label);
    progressTimer = setInterval(() => {
        fraction += (0.92 - fraction) * 0.045;
        setProgress(base + fraction * slice);
    }, 250);
    return {
        bump(minFraction, newLabel) { fraction = Math.max(fraction, minFraction); setProgress(base + fraction * slice, newLabel); },
        label(newLabel) { document.getElementById("ai-progress-label").textContent = newLabel; }
    };
}

function stopPhotoProgress() {
    if (progressTimer) { clearInterval(progressTimer); progressTimer = null; }
}

/* ---------- Preparação e envio ---------- */

function fileToBase64(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
            const result = String(reader.result || "");
            const comma = result.indexOf(",");
            if (comma < 0) { reject(new Error("Não foi possível converter a imagem.")); return; }
            resolve(result.slice(comma + 1));
        };
        reader.onerror = () => reject(new Error("Erro ao ler o ficheiro de imagem."));
        reader.readAsDataURL(file);
    });
}

// Reduz fotografias muito grandes (mantém o texto legível) para o envio ser mais rápido e leve.
async function prepareImage(file) {
    const original = async () => {
        if (file.size > MAX_PHOTO_UPLOAD_BYTES) throw new Error("A imagem não pode ultrapassar 2,8 MB depois da preparação. Converta para JPG ou reduza a resolução.");
        return { mimeType: file.type, data: await fileToBase64(file) };
    };
    if (file.type === "image/heic" || file.type === "image/heif" || !window.createImageBitmap) return original();
    let bitmap;
    try {
        bitmap = await createImageBitmap(file);
        let scale = Math.min(1, 2200 / Math.max(bitmap.width, bitmap.height));
        let quality = 0.84;
        let blob = null;
        for (let attempt = 0; attempt < 5; attempt++) {
            const canvas = document.createElement("canvas");
            canvas.width = Math.max(1, Math.round(bitmap.width * scale));
            canvas.height = Math.max(1, Math.round(bitmap.height * scale));
            canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
            blob = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", quality));
            if (blob && blob.size <= MAX_PHOTO_UPLOAD_BYTES) break;
            scale *= 0.82;
            quality = Math.max(0.58, quality - 0.07);
        }
        bitmap.close?.();
        if (!blob || blob.size > MAX_PHOTO_UPLOAD_BYTES) throw new Error("Não foi possível reduzir a imagem o suficiente. Envie uma fotografia mais pequena.");
        return { mimeType: "image/jpeg", data: await fileToBase64(blob) };
    } catch (error) {
        bitmap?.close?.();
        if (error?.message?.includes("Não foi possível") || error?.message?.includes("não pode ultrapassar")) throw error;
        return original();
    }
}

async function callEngine(engine, image) {
    const response = await fetch(engine.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...schoolHeaders() },
        body: JSON.stringify({ images: [image] }),
        signal: AbortSignal.timeout(80000)
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
        const apiMessage = (payload.error && (payload.error.message || payload.error)) || payload.message;
        const failure = new Error(apiMessage || `HTTP ${response.status}`);
        failure.status = response.status;
        throw failure;
    }
    return payload && payload.data && payload.data.alunos ? payload.data : payload;
}

// Tenta o Groq; se falhar (erro, limite, sem chave ou nada legível), passa ao Gemini.
async function readPhotoWithFallback(image, progress, photoLabel) {
    const problems = [];
    for (let i = 0; i < AI_ENGINES.length; i++) {
        const engine = AI_ENGINES[i];
        progress.label(i === 0 ? `${photoLabel} · a ler a pauta…` : `${photoLabel} · a tentar novamente com outro motor…`);
        if (i > 0) progress.bump(0.35);
        try {
            const data = await callEngine(engine, image);
            const validated = validateExtractedStudents(data);
            if (!validated.students.length) throw new Error("não encontrou linhas legíveis");
            return { engine: engine.name, validated };
        } catch (error) {
            if (error.status === 401 || error.status === 402) throw error;   // sem plano: não vale a pena tentar outro motor
            const reason = error instanceof TypeError ? "sem ligação ao servidor" : (error.name === "TimeoutError" ? "demorou demasiado" : error.message);
            problems.push(`${engine.name}: ${reason}`);
        }
    }
    throw new Error(problems.join(" · "));
}

function setProcessingState(on) {
    isProcessing = on;
    processAIButton.disabled = on || !selectedImages.length;
    processAIButton.textContent = on ? "A ler…" : "Ler com IA";
    clearButton.disabled = on;
    fileInput.disabled = on;
    document.getElementById("discard-ai-rows").disabled = on;
    saveAIStudentsButton.disabled = on || isCheckingBI || !currentExtractedStudents.length;
}

async function processPauta() {
    if (!selectedImages.length || isProcessing) return;
    if (!requireAccess()) return;
    const total = selectedImages.length;
    photoStates = selectedImages.map(() => ({ status: "wait" }));
    photoStates.forEach((_, index) => refreshPhotoBadge(index));
    setProcessingState(true);
    aiStatus.classList.add("hidden");
    document.getElementById("ai-progress").classList.remove("hidden");
    progressValue = 0;
    setProgress(0, "A preparar…");

    let added = 0, duplicates = 0, omitted = 0;
    const failures = [];

    for (let index = 0; index < total; index++) {
        const photoLabel = total > 1 ? `Fotografia ${index + 1} de ${total}` : "Fotografia";
        photoStates[index] = { status: "reading" };
        refreshPhotoBadge(index);
        const progress = startPhotoProgress(index, total, `${photoLabel} · a preparar…`);
        try {
            const image = await prepareImage(selectedImages[index]);
            progress.bump(0.12);
            const { engine, validated } = await readPhotoWithFallback(image, progress, photoLabel);
            ["data_exame", "local_exame", "hora_exame"].forEach(field => { if (!aiSession[field] && validated.metadata[field]) aiSession[field] = validated.metadata[field]; });
            omitted += validated.omitted;
            duplicates += validated.duplicates;
            validated.students.forEach(student => {
                const row = {
                    id: createId(),
                    nome_aluno: student.nome_aluno,
                    numero_bi: student.numero_bi,
                    escola: student.escola || "",
                    foto: index + 1,
                    motor: engine
                };
                if (currentExtractedStudents.some(existing => sameStudent(existing, row))) { duplicates += 1; return; }
                currentExtractedStudents.push(row);
                added += 1;
            });
            photoStates[index] = { status: "done", engine };
            stopPhotoProgress();
            setProgress(((index + 1) / total) * 100, `${photoLabel} · lida`);
        } catch (error) {
            console.error("Erro na leitura da fotografia", index + 1, error);
            photoStates[index] = { status: "failed", error: error.message };
            failures.push(`Fotografia ${index + 1}: ${error.message}`);
            stopPhotoProgress();
            setProgress(((index + 1) / total) * 100, `${photoLabel} · não foi possível ler`);
            if (error.status === 401 || error.status === 402) { refreshBilling(); break; }
        }
        refreshPhotoBadge(index);
        renderAIRows();
        if (index < total - 1) await wait(500);   // pausa curta entre fotografias para não sobrecarregar a IA
    }

    stopPhotoProgress();
    setProgress(100, failures.length === total ? "Leitura terminada sem resultados" : "Leitura concluída");
    pendingStudentsSaved = currentExtractedStudents.length === 0;
    if (currentExtractedStudents.length) await verifyExtractedBIs();
    setProcessingState(false);
    renderAIRows();

    if (failures.length === total) {
        showAIStatus("Não foi possível ler nenhuma fotografia. " + failures.join(" | ") + " Tente fotografias mais próximas, nítidas e direitas.", "error");
        return;
    }
    const parts = [`${added} aluno(s) novo(s) na lista`];
    if (duplicates) parts.push(`${duplicates} repetição(ões) removida(s)`);
    if (omitted) parts.push(`${omitted} linha(s) ignorada(s) por dados incompletos`);
    if (failures.length) parts.push(`${failures.length} fotografia(s) falharam`);
    showAIStatus(parts.join("; ") + ". Reveja e corrija a lista abaixo e depois registe a pauta." + (failures.length ? " Falhas: " + failures.join(" | ") : ""), failures.length ? "warning" : "success");
    aiResults.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

/* ---------- Lista editável ---------- */

function renderBICheckStatus(container, row) {
    container.replaceChildren();
    const check = row.biCheck;
    const statusRow = container.closest("tr");
    if (statusRow) statusRow.hidden = !check;
    if (!check) return;
    const notes = {
        checking: ["A verificar BI…", "checking"],
        exact: ["Aluno encontrado — BI coincide.", "exact"],
        approximate: ["Possível correspondência encontrada.", "suggestion"],
        ambiguous: ["Várias correspondências possíveis. Escolha a conta correcta.", "suggestion"],
        none: ["Nenhuma correspondência encontrada.", "none"],
        invalid: ["BI incompleto. Não foi possível verificar.", "none"],
        unavailable: ["Verificação inconclusiva. O aluno pode continuar normalmente.", "error"],
        error: ["Não foi possível verificar o BI. Pode continuar normalmente.", "error"],
        accepted: [`BI registado utilizado${check.name ? ` — ${check.name}` : ""}.`, "accepted"]
    };
    const [message, tone] = notes[check.status] || notes.error;
    const label = document.createElement("span");
    label.className = `ai-bi-check-note is-${tone}`;
    label.textContent = message;
    container.appendChild(label);

    if (check.status !== "approximate" && check.status !== "ambiguous") return;
    (check.matches || []).forEach(candidate => {
        const option = document.createElement("span");
        option.className = "ai-bi-check-option";
        const detail = document.createElement("span");
        const confidence = candidate.confidence || "possível";
        detail.textContent = `${candidate.name || "Aluno"} · BI lido: ${row.numero_bi} · BI registado: ${candidate.bi} · ${candidate.biDistance} diferença(s), ${candidate.biSimilarity}% de semelhança (${confidence})`;
        option.appendChild(detail);
        const accept = createActionButton("Utilizar BI registado", "btn btn-sm btn-outline-primary ai-bi-check-accept", () => {
            row.numero_bi = candidate.bi;
            row.biCheck = { status: "accepted", name: candidate.name || "" };
            pendingStudentsSaved = false;
            renderAIRows();
        });
        option.appendChild(accept);
        container.appendChild(option);
    });
}

async function verifyExtractedBIs() {
    const rows = currentExtractedStudents.filter(row => row.nome_aluno && row.numero_bi);
    if (!rows.length) return;
    const checkedValues = new Map(rows.map(row => [row.id, { name: row.nome_aluno, bi: normalizeBI(row.numero_bi) }]));
    isCheckingBI = true;
    rows.forEach(row => { row.biCheck = { status: "checking" }; });
    renderAIRows();
    try {
        const { results = [] } = await api("POST", "/api/school/verify-bis", {
            rows: rows.map(row => ({ id: row.id, name: row.nome_aluno, bi: row.numero_bi }))
        });
        const byId = new Map(results.map(result => [result.id, result]));
        rows.forEach(row => {
            const checked = checkedValues.get(row.id);
            if (!checked || row.nome_aluno !== checked.name || normalizeBI(row.numero_bi) !== checked.bi) return;
            const result = byId.get(row.id);
            if (result) row.biCheck = { status: result.status, matches: result.matches || [] };
        });
    } catch (error) {
        console.warn("Não foi possível verificar os BI da pauta:", error.message);
        rows.forEach(row => {
            const checked = checkedValues.get(row.id);
            if (checked && row.nome_aluno === checked.name && normalizeBI(row.numero_bi) === checked.bi) row.biCheck = { status: "error" };
        });
    } finally {
        isCheckingBI = false;
        renderAIRows();
    }
}

function rowFieldInvalid(row, field) {
    if (field === "nome_aluno") return !row.nome_aluno.trim();
    if (field === "numero_bi") return !row.numero_bi.trim();
    return false;
}

/* ---------- Alunos de outras escolas ("alheios") ---------- */

const FOREIGN_THRESHOLD = 0.70;
const SCHOOL_STOPWORDS = new Set(["escola", "de", "da", "do", "das", "dos", "e", "a", "o", "conducao", "autoescola", "auto", "viacao", "centro", "lda", "sa", "ensino", "instituto"]);
const simNorm = value => String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

function levRatio(a, b) {
    if (!a && !b) return 1;
    if (!a || !b) return 0;
    let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
        const row = [i];
        for (let j = 1; j <= b.length; j++) row[j] = Math.min(previous[j] + 1, row[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        previous = row;
    }
    return 1 - previous[b.length] / Math.max(a.length, b.length);
}

// Semelhança tolerante (0 a 1): aguenta erros de escrita e palavras a mais (ex.: "LDA", "Autoescola").
function schoolSimilarity(a, b) {
    const na = simNorm(a), nb = simNorm(b);
    const full = levRatio(na, nb);
    const ta = na.split(" ").filter(token => token && !SCHOOL_STOPWORDS.has(token));
    const tb = nb.split(" ").filter(token => token && !SCHOOL_STOPWORDS.has(token));
    if (!ta.length || !tb.length) return full;
    const [small, big] = ta.length <= tb.length ? [ta, tb] : [tb, ta];
    const tokenScore = small.reduce((sum, token) => sum + Math.max(...big.map(other => levRatio(token, other))), 0) / small.length;
    return Math.max(full, tokenScore * (0.7 + 0.3 * (small.length / big.length)));
}

// Só é «alheio» quando a pauta indica uma escola e ela difere (< 70%) da escola registada no sistema.
function isForeign(row) {
    const school = (row.escola || "").trim();
    return Boolean(school && schoolSession && schoolSimilarity(school, schoolSession.schoolName) < FOREIGN_THRESHOLD);
}

function refreshForeignButton() {
    const button = document.getElementById("remove-foreign");
    if (!button) return;
    const count = currentExtractedStudents.filter(isForeign).length;
    button.textContent = `Remover alunos alheios (${count})`;
    button.disabled = count === 0 || isProcessing;
    button.title = `Remove os alunos cuja escola indicada na pauta tem menos de ${Math.round(FOREIGN_THRESHOLD * 100)}% de semelhança com «${schoolSession?.schoolName || ""}»`;
}

document.getElementById("remove-foreign").addEventListener("click", () => {
    const foreign = currentExtractedStudents.filter(isForeign);
    if (!foreign.length) return;
    if (!confirm(`Remover ${foreign.length} aluno(s) cuja escola na pauta não corresponde a «${schoolSession.schoolName}» (semelhança abaixo de ${Math.round(FOREIGN_THRESHOLD * 100)}%)?`)) return;
    currentExtractedStudents = currentExtractedStudents.filter(row => !isForeign(row));
    showAIStatus(`${foreign.length} aluno(s) de outras escolas removido(s) da lista.`, "info");
    renderAIRows();
});

// Quantos créditos vai gastar (1 por aluno publicado) e quantos tem.
function refreshAICreditBar() {
    const bar = document.getElementById("ai-credit-bar");
    if (!bar) return;
    const count = currentExtractedStudents.length;
    bar.className = "ai-credit-bar";
    if (!count) { bar.textContent = ""; return; }
    if (schoolAccess.freeActive) { bar.classList.add("ok"); bar.textContent = `Plano gratuito activo: publicar estes ${count} aluno(s) não gasta créditos.`; return; }
    const credits = schoolAccess.credits;
    if (count > credits) {
        bar.classList.add("bad");
        bar.textContent = `Esta pauta tem ${count} aluno(s) e tem ${credits} crédito(s). O sistema não guarda nada enquanto não couber: elimine ${count - credits} nome(s) da lista (você decide quais) ou compre créditos.`;
    } else {
        bar.classList.add("ok");
        bar.textContent = `Esta pauta tem ${count} aluno(s) (1 crédito cada) · Tem ${credits} crédito(s) · Ficará com ${credits - count}.`;
    }
}

function renderAIRows() {
    aiResultsBody.replaceChildren();
    const has = currentExtractedStudents.length > 0;
    aiResults.classList.toggle("hidden", !has);
    document.getElementById("ai-results-count").textContent = String(currentExtractedStudents.length);
    saveAIStudentsButton.disabled = !has || isProcessing || isCheckingBI;
    saveAIStudentsButton.textContent = has ? `Registar e publicar pauta (${currentExtractedStudents.length})` : "Registar e publicar pauta";

    const columns = [
        ["nome_aluno", "text", "ai-name", 150, "Nome completo"],
        ["numero_bi", "text", "ai-bi", 40, "Número do BI"],
        ["escola", "text", "ai-school", 120, "Escola indicada na pauta"]
    ];
    refreshSessionInputs();
    currentExtractedStudents.forEach((row, index) => {
        const tr = document.createElement("tr");
        tr.classList.toggle("is-foreign", isForeign(row));
        const statusRow = document.createElement("tr");
        statusRow.className = "ai-bi-check-row";
        const statusCell = document.createElement("td");
        statusCell.colSpan = 6;
        statusCell.setAttribute("aria-live", "polite");
        statusRow.appendChild(statusCell);
        const number = document.createElement("td");
        number.textContent = String(index + 1);
        tr.appendChild(number);
        columns.forEach(([field, type, extra, max, label]) => {
            const td = document.createElement("td");
            const input = document.createElement("input");
            input.type = type;
            input.value = row[field] || "";
            input.className = extra;
            input.setAttribute("aria-label", `${label} (linha ${index + 1})`);
            if (max) input.maxLength = max;
            input.classList.toggle("is-bad", rowFieldInvalid(row, field));
            input.addEventListener("input", () => {
                row[field] = field === "numero_bi" ? input.value.replace(/\s+/g, "").toUpperCase() : input.value;
                if (field === "numero_bi" || field === "nome_aluno") {
                    row.biCheck = null;
                    renderBICheckStatus(statusCell, row);
                }
                if (field === "escola") { tr.classList.toggle("is-foreign", isForeign(row)); refreshForeignButton(); }
                if (field === "numero_bi" && input.value !== row[field]) input.value = row[field];
                input.classList.toggle("is-bad", rowFieldInvalid(row, field));
                pendingStudentsSaved = false;
            });
            td.appendChild(input);
            tr.appendChild(td);
        });
        const source = document.createElement("td");
        source.className = "small text-muted text-nowrap";
        source.textContent = String(row.foto);
        tr.appendChild(source);
        const remove = document.createElement("td");
        remove.appendChild(createActionButton("Remover", "btn-danger-soft", () => {
            currentExtractedStudents = currentExtractedStudents.filter(item => item.id !== row.id);
            renderAIRows();
        }));
        tr.appendChild(remove);
        aiResultsBody.appendChild(tr);
        renderBICheckStatus(statusCell, row);
        statusRow.hidden = !row.biCheck;
        aiResultsBody.appendChild(statusRow);
    });
    refreshForeignButton();
    refreshAICreditBar();
}

function validateExtractedStudents(data) {
    if (!data || !Array.isArray(data.alunos)) {
        return { students: [], omitted: 0, duplicates: 0, metadata: { data_exame: "", local_exame: "", hora_exame: "" } };
    }
    const students = [];
    const seenBI = new Set();
    const seenNames = new Set();
    let omitted = 0;
    let duplicates = 0;
    data.alunos.forEach(student => {
        const nome = typeof student?.nome_aluno === "string" ? student.nome_aluno.trim().replace(/\s+/g, " ") : "";
        const bi = typeof student?.numero_bi === "string" ? student.numero_bi.trim().replace(/\s+/g, "").toUpperCase() : "";
        if (!nome || !bi || nome.length > 150 || bi.length > 40) { omitted += 1; return; }
        const normalizedBI = normalizeBI(bi);
        const normalizedName = normalizeStudentName(nome);
        if (seenBI.has(normalizedBI) || seenNames.has(normalizedName)) { duplicates += 1; return; }
        seenBI.add(normalizedBI);
        seenNames.add(normalizedName);
        const escola = typeof student?.escola === "string" ? student.escola.trim().replace(/\s+/g, " ").slice(0, 120) : "";
        students.push({ nome_aluno: nome, numero_bi: bi, escola });
    });
    const metadata = {
        data_exame: isValidDate(data.data_exame) ? data.data_exame : "",
        local_exame: typeof data.local_exame === "string" ? data.local_exame.trim().slice(0, 120) : "",
        hora_exame: isValidTime(data.hora_exame) ? data.hora_exame : ""
    };
    return { students, omitted, duplicates, metadata };
}

function normalizeStudentName(value) {
    return String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function sameStudent(left, right) {
    const sameIdentity = normalizeBI(left.numero_bi) === normalizeBI(right.numero_bi) ||
        normalizeStudentName(left.nome_aluno) === normalizeStudentName(right.nome_aluno);
    const sameExamSession = (left.data_exame || "") === (right.data_exame || "") &&
        normalizeStudentName(left.local_exame || "") === normalizeStudentName(right.local_exame || "") &&
        (left.hora_exame || "") === (right.hora_exame || "");
    return sameIdentity && sameExamSession;
}

function saveAIStudents() {
    if (!currentExtractedStudents.length || isProcessing) return;
    if (!schoolAccess.freeActive && currentExtractedStudents.length > schoolAccess.credits) {
        refreshAICreditBar();
        showAIStatus(`Nada foi guardado. Só tem ${schoolAccess.credits} crédito(s) e a lista tem ${currentExtractedStudents.length} aluno(s). Elimine ${currentExtractedStudents.length - schoolAccess.credits} nome(s) da lista (você decide quais, por exemplo com «Remover alunos alheios») ou compre créditos.`, "error");
        return;
    }

    const badRows = currentExtractedStudents.filter(row => ["nome_aluno", "numero_bi"].some(field => rowFieldInvalid(row, field)));
    const badSession = Object.keys(aiSession).filter(sessionFieldInvalid);
    if (badRows.length || badSession.length) {
        renderAIRows();
        refreshSessionInputs();
        showAIStatus(badSession.length
            ? "Preencha a data, o local e a hora do exame (valem para todos os alunos)."
            : `Complete o nome e o BI das linhas a vermelho (${badRows.length}).`, "error");
        (document.querySelector("#ai-results .is-bad"))?.focus();
        return;
    }

    const previous = [...records];
    let added = 0;
    let alreadySaved = 0;
    currentExtractedStudents.forEach(row => {
        const sessionStudent = {
            nome_aluno: row.nome_aluno.trim(), numero_bi: row.numero_bi.trim(),
            data_exame: aiSession.data_exame, local_exame: aiSession.local_exame.trim(), hora_exame: aiSession.hora_exame
        };
        if (records.some(saved => sameStudent(saved, sessionStudent))) { alreadySaved += 1; return; }
        records.push({
            id: createId(),
            ...sessionStudent,
            estado_documentos: "aprovado",
            motivo_devolucao: "",
            autorizado_dtsp: true,
            publicado: true,
            origem: "Pauta IA",
            criado_em: new Date().toISOString(),
            atualizado_em: new Date().toISOString()
        });
        added += 1;
    });

    if (!saveRecords()) { records = previous; return; }

    currentExtractedStudents = [];
    pendingStudentsSaved = true;
    resetAISession();
    renderAIRows();
    renderDashboard();
    selectedImages = [];
    photoStates = [];
    fileInput.value = "";
    processAIButton.disabled = true;
    clearImagePreviews();
    document.getElementById("image-preview-wrap").classList.add("hidden");
    document.getElementById("ai-progress").classList.add("hidden");

    showAIStatus(added
        ? `${added} aluno(s) registado(s) e pauta publicada no Portal do Aluno${alreadySaved ? `; ${alreadySaved} já estava(m) registado(s)` : ""}.`
        : "Todos os alunos desta lista já estavam registados.", "success");
}

/* ==================== CONSULTA POR BI ==================== */

function resBox(tone, kicker, value, detail) {
    const box = document.createElement("div");
    box.className = "res-box " + tone;
    const k = document.createElement("p"); k.className = "k"; k.textContent = kicker;
    const v = document.createElement("p"); v.className = "v"; v.textContent = value;
    box.append(k, v);
    if (detail) { const d = document.createElement("p"); d.className = "d"; d.textContent = detail; box.appendChild(d); }
    return box;
}

async function showStudentResult(bi, targetId = "student-result") {
    const container = document.getElementById(targetId);
    container.classList.remove("hidden");
    container.classList.add("result-card");
    container.textContent = "A consultar…";
    let data;
    try {
        data = await api("GET", `/api/public/consult?bi=${encodeURIComponent(bi)}`);
    } catch (error) {
        container.replaceChildren(resBox("bad", "Consulta", "Não foi possível consultar", error.message));
        return;
    }
    const newStudent = data.newStudent;
    const studentRecords = (data.records || []).slice();
    studentRecords.sort((a, b) => String(b.data_exame).localeCompare(String(a.data_exame)));

    container.replaceChildren();
    container.classList.remove("hidden");
    container.classList.add("result-card");

    const legal = document.createElement("p");
    legal.className = "legal-line";
    legal.textContent = "Informação publicada pela escola de condução. A RotaCarta disponibiliza ferramentas de gestão e consulta e não é a fonte original dos dados, não se responsabilizando por erros ou omissões. Confirme sempre junto da escola.";

    if (studentRecords.length === 0 && !newStudent) {
        container.appendChild(resBox("warn", "Consulta", "Nenhum registo encontrado", "Confirme o número do BI. Se estiver correcto, contacte a escola."));
        container.appendChild(legal);
        return;
    }

    const first = studentRecords[0] || newStudent;
    const header = document.createElement("div");
    header.className = "res-head";
    const name = document.createElement("h3");
    name.textContent = first.nome_aluno;
    const biText = document.createElement("p");
    biText.textContent = "BI: " + first.numero_bi;
    header.append(name, biText);
    container.appendChild(header);

    if (newStudent) {
        const allowed = newStudent.estado === "autorizado";
        container.appendChild(resBox(
            allowed ? "ok" : newStudent.estado === "devolvido" ? "bad" : "warn",
            "Inscrição na escola de condução",
            allowed ? "Pode iniciar aulas de condução" : (newStudent.estado === "devolvido" ? "Pedido devolvido à escola" : "Aguarda decisão da escola"),
            `${newStudent.escola} · Pedido em ${formatDate(newStudent.data_pedido)}`
        ));
    }

    if (studentRecords.length === 0) {
        const notice = document.createElement("p");
        notice.className = "text-muted";
        notice.textContent = "Ainda não há pautas de exame publicadas para este BI.";
        container.append(notice, legal);
        return;
    }

    const latest = studentRecords[0];
    const documentState = getDocumentStatus(latest);
    container.appendChild(resBox(
        documentState === "aprovado" ? "ok" : documentState === "devolvido" ? "bad" : "warn",
        "Estado dos documentos",
        documentState === "aprovado" ? "Apto para exame" : documentState === "devolvido" ? "Não apto — documentos devolvidos à escola" : "Em análise",
        documentState === "devolvido" && latest.motivo_devolucao ? "Motivo: " + latest.motivo_devolucao : ""
    ));

    const historyTitle = document.createElement("h4");
    historyTitle.className = "h6 fw-bold mb-3";
    historyTitle.textContent = "Pautas publicadas (" + studentRecords.length + ")";
    container.appendChild(historyTitle);

    const timeline = document.createElement("div");
    studentRecords.forEach(record => {
        const item = document.createElement("div");
        item.className = "timeline-item";
        const dot = document.createElement("span");
        dot.className = "timeline-dot";
        const date = document.createElement("p");
        date.className = "dt";
        date.textContent = formatDate(record.data_exame);
        const type = document.createElement("h5");
        type.textContent = "Pauta de exame";
        item.append(dot, date, type);
        const scheduleText = [record.local_exame, record.hora_exame].filter(Boolean).join(" · ");
        if (scheduleText) {
            const schedule = document.createElement("p");
            schedule.className = "ds";
            schedule.textContent = scheduleText;
            item.appendChild(schedule);
        }
        timeline.appendChild(item);
    });
    container.appendChild(timeline);
    container.appendChild(legal);
}

/* ==================== EXPORTAÇÃO ==================== */

document.getElementById("export-json").addEventListener("click", async () => {
    let data;
    try { data = await api("GET", "/api/school/export"); } catch (error) { showToast(error.message, "error"); return; }
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "rotacarta_backup_" + new Date().toISOString().slice(0, 10) + ".json";
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
});

/* ==================== PEDIDOS DE VINCULAÇÃO (alunos que pedem ligação à escola) ==================== */

let linksStatus = "pendente";

function setLinksBadge(count) {
    document.querySelectorAll("[data-links-pill]").forEach(pill => {
        pill.textContent = count ? String(count) : "";
        pill.classList.toggle("hidden", !count);
    });
}

async function refreshLinksBadge() {
    if (!schoolSession) return;
    setLinksBadge(schoolStats.pendingLinks || 0);
}

async function loadLinks() {
    const body = document.getElementById("links-body");
    const empty = document.getElementById("links-empty");
    try {
        const data = await api("GET", "/api/school/links?status=" + encodeURIComponent(linksStatus));
        setLinksBadge(data.pendingCount);
        const nudge = document.getElementById("links-nudge");
        const needs = data.pendingCount > 0 && data.status === "pendente";
        nudge.classList.toggle("hidden", !needs);
        nudge.replaceChildren();
        if (needs) {
            const title = document.createElement("strong");
            title.textContent = `${data.pendingCount} aluno(s) à espera de serem aceites`;
            nudge.append(title, document.createTextNode("Estes alunos já pagaram à escola e têm direito a que o seu pedido seja aceite. Aceitar custa 1 crédito por aluno — carregue créditos para os aceitar já."));
            if (!schoolAccess.freeActive && schoolAccess.credits < data.pendingCount) {
                const buy = document.createElement("a"); buy.href = "/escola/plano"; buy.dataset.link = ""; buy.className = "btn btn-sm btn-primary pill mt-2"; buy.textContent = `Carregar créditos (tem ${schoolAccess.credits})`;
                nudge.append(document.createElement("br"), buy);
            }
        }
        body.replaceChildren();
        empty.classList.toggle("hidden", data.requests.length > 0);
        document.getElementById("links-note").textContent = `A mostrar até ${data.limit} pedidos ${{ pendente: "pendentes", ativo: "aceites", recusado: "recusados" }[data.status]}. Quando tratar estes, aparecem os seguintes.`;
        data.requests.forEach(request => {
            const tr = document.createElement("tr");
            [request.name, request.bi, request.email, request.phone || "—", new Date(request.requestedAt).toLocaleDateString("pt-PT")].forEach(value => {
                const td = document.createElement("td"); td.textContent = value; tr.appendChild(td);
            });
            const actions = document.createElement("td");
            actions.className = "text-nowrap";
            if (request.status !== "ativo") {
                const accept = createActionButton(`Aceitar (1 crédito)`, "btn btn-sm btn-primary", () => decideLink(request, "accept"));
                actions.appendChild(accept);
                if (request.status === "pendente") { actions.append(" "); actions.appendChild(createActionButton("Recusar", "btn-danger-soft", () => decideLink(request, "reject"))); }
            } else actions.textContent = "Vinculado";
            tr.appendChild(actions);
            body.appendChild(tr);
        });
    } catch (error) {
        body.replaceChildren();
        empty.classList.remove("hidden");
        empty.textContent = error.message;
    }
}

async function decideLink(request, action) {
    if (action === "accept" && !needCredits(1, `aceitar o pedido de ${request.name}`)) return;
    try {
        const result = await api("POST", `/api/school/links/${encodeURIComponent(request.id)}/${action}`, {});
        if (action === "accept") {
            setCredits(result.credits, result.free);
            const accepted = result.charged ? "Pedido aceite · 1 crédito gasto" : "Pedido aceite";
            if (result.notices?.failed) {
                showToast(`${accepted}. ${result.notices.pendingStored ? "O e-mail ficou pendente para nova tentativa." : "O e-mail falhou e não foi possível guardar a tentativa."}`, "error");
            } else showToast(accepted, "ok");
        } else showToast("Pedido recusado", "ok");
    } catch (error) {
        showToast(error.message, "error");
    }
    await reloadSchoolLists();
    loadLinks();
}

document.getElementById("links-filter").addEventListener("change", event => { linksStatus = event.target.value; loadLinks(); });

/* ==================== AVISOS PENDENTES (e-mails que não seguiram) ==================== */

function setNoticesBadge(count) {
    document.querySelectorAll("[data-notices-pill]").forEach(pill => {
        pill.textContent = count ? String(count) : "";
        pill.classList.toggle("hidden", !count);
    });
}

// Faixa visível em todas as páginas da escola enquanto houver avisos por enviar.
function renderNoticeBanner() {
    document.querySelectorAll(".notice-banner").forEach(node => node.remove());
    const count = schoolStats.pendingNotices || 0;
    setNoticesBadge(count);
    const path = typeof currentPath === "function" ? currentPath() : "";
    if (!count || !schoolSession || path === "/escola/avisos" || !path.startsWith("/escola")) return;
    const host = document.querySelector(".page:not(.hidden-view) .area-nav");
    if (!host) return;
    const banner = document.createElement("div");
    banner.className = "plan-lock notice-banner";
    banner.setAttribute("role", "alert");
    const icon = document.createElement("i"); icon.className = "fa-solid fa-envelope-circle-check";
    const text = document.createElement("div");
    const title = document.createElement("strong"); title.textContent = `${count} aluno(s) ainda não receberam o aviso por e-mail`;
    const body = document.createElement("span"); body.textContent = "Consulte «Avisos pendentes» para ver o motivo de cada falha e tentar novamente.";
    text.append(title, body);
    const link = document.createElement("a"); link.href = "/escola/avisos"; link.dataset.link = ""; link.className = "btn btn-sm btn-primary pill"; link.textContent = "Ir a Avisos pendentes";
    banner.append(icon, text, link);
    host.insertAdjacentElement("afterend", banner);
}

async function loadNotices() {
    const body = document.getElementById("notices-body");
    const empty = document.getElementById("notices-empty");
    try {
        const data = await api("GET", "/api/school/notices");
        schoolStats.pendingNotices = data.pending;
        setNoticesBadge(data.pending);
        body.replaceChildren();
        empty.classList.toggle("hidden", data.notices.length > 0);
        document.getElementById("retry-all-notices").disabled = data.pending === 0;
        document.getElementById("notices-note").textContent = data.pending ? `${data.pending} aviso(s) por enviar · a mostrar os ${Math.min(data.pending, data.limit)} mais antigos. Ao tentar, enviamos até 20 de cada vez.` : "";
        data.notices.forEach(item => {
            const tr = document.createElement("tr");
            [item.name, item.bi, item.kind, item.to, new Date(item.createdAt).toLocaleDateString("pt-PT"), String(item.attempts), item.reason].forEach(value => { const td = document.createElement("td"); td.textContent = value; tr.appendChild(td); });
            const actions = document.createElement("td"); actions.className = "text-nowrap";
            actions.appendChild(createActionButton("Tentar enviar", "btn btn-sm btn-secondary", () => retryNotices([item.id])));
            actions.append(" ");
            actions.appendChild(createActionButton("Descartar", "btn-danger-soft", async () => {
                if (!confirm(`Descartar o aviso de ${item.name}? O aluno não receberá este e-mail.`)) return;
                try { await api("POST", `/api/school/notices/${encodeURIComponent(item.id)}/discard`, {}); } catch (error) { showToast(error.message, "error"); }
                loadNotices();
            }));
            tr.appendChild(actions);
            body.appendChild(tr);
        });
    } catch (error) {
        body.replaceChildren(); empty.classList.remove("hidden"); empty.textContent = error.message;
    }
}

async function retryNotices(ids) {
    const button = document.getElementById("retry-all-notices");
    button.disabled = true;
    showToast("A tentar enviar…", "saving");
    try {
        const result = await api("POST", "/api/school/notices/retry", ids ? { ids } : {});
        if (result.failed && !result.sent) showToast(`${result.errors?.[0] || "Nenhum aviso foi enviado."} ${result.pending} por enviar.`, "error");
        else if (result.failed) showToast(`${result.sent} enviado(s); ${result.failed} falharam. ${result.errors?.[0] || "Tente novamente mais tarde."} (${result.pending} por enviar)`, "error");
        else showToast(`${result.sent} aviso(s) enviado(s). Faltam ${result.pending}.`, "ok");
    } catch (error) { showToast(error.message, "error"); }
    await loadNotices();
    renderNoticeBanner();
}

document.getElementById("retry-all-notices").addEventListener("click", () => retryNotices());

/* ==================== INICIALIZAÇÃO ==================== */

const footerYear = document.getElementById("footer-year");
if (footerYear) footerYear.textContent = String(new Date().getFullYear());
renderDashboard();
resetForm();
renderNewStudents();
(async () => {
    await loadSession();          // sessão (cookie) e dados vêm do servidor antes de mostrar a página
    renderSchoolSession();
    renderRoute();
})();
