"use strict";

// Contas, sessões e recuperação de senha — tudo no servidor.
const sec = require("./security");
const mailer = require("./mailer");
const { trigrams } = require("./bi-match");

const SESSION_TTL = 7 * 24 * 3600 * 1000;        // 7 dias, renovável
const SESSION_MAX = 30 * 24 * 3600 * 1000;       // limite absoluto
const RESET_TTL_MIN = 30;
const COOKIE = { school: "sda_school", student: "sda_student" };
const TABLE = { school: "schools", student: "students" };
const GENERIC_LOGIN_ERROR = "E-mail ou palavra-passe incorretos.";
const ADMIN_TTL = 4 * 3600 * 1000;        // 4 horas (renovável até ao limite)
const ADMIN_MAX = 12 * 3600 * 1000;       // limite absoluto de 12 horas
const ADMIN_COOKIE = "sda_admin";

module.exports = function createAuth(store) {
    /* ---------------- administrador: entra pelo login normal (escola ou aluno) ---------------- */

    const adminEmail = () => sec.normEmail(process.env.ADMIN_EMAIL || "");
    const isAdminEmail = email => Boolean(adminEmail()) && sec.sha256(email) === sec.sha256(adminEmail());
    let plainAdminWarned = false;
    let plainAdminHash = null;
    async function adminHash() {
        if (process.env.ADMIN_PASSWORD_HASH) return process.env.ADMIN_PASSWORD_HASH;
        if (process.env.ADMIN_PASSWORD) {      // compatibilidade: converte a senha em texto num hash em memória
            if (!plainAdminWarned) { plainAdminWarned = true; console.warn("⚠ ADMIN_PASSWORD em texto no .env: use ADMIN_PASSWORD_HASH (npm run admin:hash)."); }
            plainAdminHash ||= await sec.hashPassword(process.env.ADMIN_PASSWORD);
            return plainAdminHash;
        }
        return "";
    }
    // Muda sempre que a senha do admin muda: termina todas as sessões antigas.
    const adminEpoch = async () => sec.sha256(await adminHash()).slice(0, 16);
    const fail = (status, message) => Object.assign(new Error(message), { status });
    const nowIso = () => new Date().toISOString();

    const publicSchool = account => account && { id: account.id, name: account.name, email: account.email, code: account.code };
    const publicStudent = async account => {
        if (!account) return null;
        const school = await store.get("schools", account.schoolId);
        return { id: account.id, name: account.name, email: account.email, phone: account.phone || "", bi: account.bi, schoolId: account.schoolId, schoolName: school?.name || "", schoolCode: school?.code || "", linkStatus: account.linkStatus || "ativo" };
    };

    const uaHash = req => sec.sha256(req.headers["user-agent"] || "").slice(0, 16);
    const adminToken = req => sec.readCookie(req, ADMIN_COOKIE);

    async function openAdminSession(req, res) {
        const token = sec.randomToken(32);
        const now = Date.now();
        await store.set("sessions", sec.sha256(token), { type: "admin", accountId: await adminEpoch(), ua: uaHash(req), createdAt: now, lastSeen: now, expiresAt: now + ADMIN_TTL });
        sec.setCookie(req, res, ADMIN_COOKIE, token, Math.floor(ADMIN_TTL / 1000), { sameSite: "Strict", hostPrefix: true });
    }

    async function isAdmin(req) {
        const token = adminToken(req);
        if (!token || token.length < 20) return false;
        const id = sec.sha256(token);
        const session = await store.get("sessions", id);
        if (!session || session.type !== "admin") return false;
        const valid = session.expiresAt > Date.now() && session.accountId === await adminEpoch() && session.ua === uaHash(req);
        if (!valid) { await store.del("sessions", id).catch(() => {}); return false; }
        if (Date.now() - session.lastSeen > 10 * 60 * 1000) await store.update("sessions", id, { lastSeen: Date.now(), expiresAt: Math.min(Date.now() + ADMIN_TTL, session.createdAt + ADMIN_MAX) }).catch(() => {});
        return true;
    }

    async function adminAlert(subject, text) {
        if (!adminEmail()) return;
        mailer.sendMail({ to: adminEmail(), subject, html: `<p style="font-family:Arial,sans-serif;font-size:15px">${mailer.esc(text).replace(/\n/g, "<br>")}</p>`, text }).catch(() => {});
    }

    async function adminLogin(req, res, password) {
        const ip = sec.clientIp(req);
        if (sec.blocked(`admin-fail:${ip}`, 5, 15 * 60000)) {
            if (sec.hit(`admin-alert:${ip}`, 1, 3600000)) adminAlert("RotaCarta: tentativas falhadas de acesso de administrador", `Foram bloqueadas tentativas de início de sessão de administrador a partir do IP ${ip} (5 falhas em 15 minutos).`);
            throw fail(429, "Demasiadas tentativas. Aguarde alguns minutos ou recupere a senha.");
        }
        const hash = await adminHash();
        const ok = hash ? await sec.verifyPassword(password, hash) : await sec.dummyVerify(password);
        if (!ok) { sec.hit(`admin-fail:${ip}`, 5, 15 * 60000); throw fail(401, GENERIC_LOGIN_ERROR); }
        await openAdminSession(req, res);
        adminAlert("RotaCarta: início de sessão de administrador", `Início de sessão de administrador em ${new Date().toLocaleString("pt-PT")}\nIP: ${ip}\nNavegador: ${String(req.headers["user-agent"] || "").slice(0, 120)}\n\nSe não foi você, mude a senha do administrador de imediato.`);
        return { admin: true };
    }

    /* ---------------- sessões ---------------- */

    async function openSession(req, res, type, accountId) {
        const token = sec.randomToken(32);
        const now = Date.now();
        await store.set("sessions", sec.sha256(token), { type, accountId, createdAt: now, lastSeen: now, expiresAt: now + SESSION_TTL });
        sec.setCookie(req, res, COOKIE[type], token, Math.floor(SESSION_TTL / 1000));
    }

    async function getSession(req, type) {
        const token = sec.parseCookies(req)[COOKIE[type]];
        if (!token || token.length < 20) return null;
        const id = sec.sha256(token);
        const session = await store.get("sessions", id);
        if (!session || session.type !== type || session.expiresAt < Date.now()) { if (session) await store.del("sessions", id).catch(() => {}); return null; }
        const account = await store.get(TABLE[type], session.accountId);
        if (!account) { await store.del("sessions", id).catch(() => {}); return null; }
        if (Date.now() - session.lastSeen > 10 * 60 * 1000) {   // renovação deslizante
            await store.update("sessions", id, { lastSeen: Date.now(), expiresAt: Math.min(Date.now() + SESSION_TTL, session.createdAt + SESSION_MAX) }).catch(() => {});
        }
        return { account, sessionId: id };
    }

    async function closeSession(req, res, type) {
        const token = sec.parseCookies(req)[COOKIE[type]];
        if (token) await store.del("sessions", sec.sha256(token)).catch(() => {});
        sec.clearCookie(req, res, COOKIE[type]);
    }

    async function killAllSessions(type, accountId) {
        const rows = await store.query("sessions", [["accountId", "==", accountId]]);
        await Promise.all(rows.filter(row => row.type === type).map(row => store.del("sessions", row.id)));
    }

    const getSchool = async req => (await getSession(req, "school"))?.account || null;
    const getStudent = async req => (await getSession(req, "student"))?.account || null;

    /* ---------------- registo ---------------- */

    async function makeSchoolCode(name) {
        const base = sec.normBI(name.normalize("NFD").replace(/[\u0300-\u036f]/g, "")).slice(0, 8) || "ESCOLA";
        for (let i = 0; i < 12; i++) {
            const code = `SDA-${base}-${sec.randomToken(3).replace(/[^A-Za-z0-9]/g, "").toUpperCase().padEnd(4, "X").slice(0, 4)}`;
            try { await store.create("codes", code, { createdAt: nowIso() }); return code; } catch (error) { if (error.code !== "exists") throw error; }
        }
        throw fail(500, "Não foi possível gerar o código da escola. Tente novamente.");
    }

    async function claimEmail(type, email, accountId) {
        if (isAdminEmail(email)) throw fail(409, "Já existe uma conta com este e-mail.");
        try { await store.create("emails", `${type}:${sec.sha256(email)}`, { accountId }); }
        catch (error) { if (error.code === "exists") throw fail(409, "Já existe uma conta com este e-mail."); throw error; }
    }

    async function registerSchool(req, res, body) {
        const ip = sec.clientIp(req);
        if (!sec.hit(`register:${ip}`, 10, 3600000)) throw fail(429, "Demasiados registos a partir desta rede. Tente mais tarde.");
        const name = String(body.schoolName || "").trim().replace(/\s+/g, " ");
        const email = sec.normEmail(body.email);
        if (name.length < 3 || name.length > 120) throw fail(400, "Escreva o nome da escola (3 a 120 caracteres).");
        if (!sec.validEmail(email)) throw fail(400, "Indique um e-mail válido.");
        const problem = sec.passwordProblem(body.password, email, name);
        if (problem) throw fail(400, problem);
        if (body.acceptTerms !== true || body.acceptResponsibility !== true) throw fail(400, "Aceite os Termos e a responsabilidade pelos dados publicados para continuar.");
        const id = "esc-" + sec.randomToken(9);
        await claimEmail("school", email, id);
        let code;
        try { code = await makeSchoolCode(name); }
        catch (error) { await store.del("emails", `school:${sec.sha256(email)}`); throw error; }
        const account = { id, name, email, code, passwordHash: await sec.hashPassword(body.password), createdAt: nowIso(), suspended: false, credits: 0, freeUntil: "", nameKey: sec.nameKey(name), failedLogins: 0, lockedUntil: 0, termsAcceptedAt: nowIso() };
        await store.set("schools", id, account);
        await store.incr("stats", "main", { schools: 1 });
        await store.update("codes", code, { schoolId: id });
        await openSession(req, res, "school", id);
        return { school: publicSchool(account) };
    }

    async function registerStudent(req, res, body) {
        const ip = sec.clientIp(req);
        if (!sec.hit(`register:${ip}`, 10, 3600000)) throw fail(429, "Demasiados registos a partir desta rede. Tente mais tarde.");
        const name = String(body.name || "").trim().replace(/\s+/g, " ");
        const email = sec.normEmail(body.email);
        const bi = String(body.bi || "").trim();
        const biKey = sec.normBI(bi);
        const phone = String(body.phone || "").trim().slice(0, 30);
        const schoolCode = String(body.schoolCode || "").trim().toUpperCase().replace(/\s+/g, "");
        if (name.length < 3 || name.length > 120) throw fail(400, "Escreva o nome completo.");
        if (biKey.length < 5 || biKey.length > 40) throw fail(400, "Indique um número de BI válido.");
        if (!sec.validEmail(email)) throw fail(400, "Indique um e-mail válido.");
        if (phone && !/^[0-9+\s()-]{6,30}$/.test(phone)) throw fail(400, "Telemóvel inválido.");
        const problem = sec.passwordProblem(body.password, email, name);
        if (problem) throw fail(400, problem);
        if (body.acceptTerms !== true) throw fail(400, "Aceite os Termos e condições para continuar.");
        const codeDoc = schoolCode ? await store.get("codes", schoolCode) : null;
        let school = codeDoc?.schoolId ? await store.get("schools", codeDoc.schoolId) : null;
        if (!school && schoolCode) school = (await store.query("schools", [["code", "==", schoolCode]]))[0] || null;
        if (!school) throw fail(400, "Não encontrámos uma escola com esse código. Confirme o código com a escola de condução.");
        const id = "alu-" + sec.randomToken(9);
        await claimEmail("student", email, id);
        try { await store.create("bis", biKey, { studentId: id }); }
        catch (error) {
            await store.del("emails", `student:${sec.sha256(email)}`).catch(() => {});
            if (error.code === "exists") throw fail(409, "Já existe uma conta associada a este BI.");
            throw error;
        }
        const account = { id, name, email, phone, bi, biKey, biNgrams: trigrams(biKey), schoolId: school.id, passwordHash: await sec.hashPassword(body.password), createdAt: nowIso(), failedLogins: 0, lockedUntil: 0, termsAcceptedAt: nowIso(), linkStatus: "pendente", linkedAt: "", nameKey: sec.nameKey(name), schoolBi: `${school.id}|${biKey}` };
        await store.set("students", id, account);
        await openSession(req, res, "student", id);
        return { student: await publicStudent(account) };
    }

    /* ---------------- entrada ---------------- */

    async function login(req, res, type, body) {
        const ip = sec.clientIp(req);
        const email = sec.normEmail(body.email);
        const password = String(body.password ?? "");
        if (!sec.hit(`login-ip:${ip}`, 30, 15 * 60000) || !sec.hit(`login:${type}:${email}`, 8, 15 * 60000)) {
            throw fail(429, "Demasiadas tentativas. Aguarde alguns minutos ou recupere a senha.");
        }
        if (!sec.validEmail(email) || !password || password.length > 128) { await sec.dummyVerify(password); throw fail(401, GENERIC_LOGIN_ERROR); }
        if (isAdminEmail(email)) return adminLogin(req, res, password);
        const index = await store.get("emails", `${type}:${sec.sha256(email)}`);
        const account = index ? await store.get(TABLE[type], index.accountId) : null;
        const locked = account && account.lockedUntil > Date.now();
        const ok = account && !locked ? await sec.verifyPassword(password, account.passwordHash) : await sec.dummyVerify(password);
        if (!account || locked || !ok) {
            if (account && !locked) {
                const failed = (account.failedLogins || 0) + 1;
                await store.update(TABLE[type], account.id, { failedLogins: failed, lockedUntil: failed >= 8 ? Date.now() + 15 * 60000 : 0 }).catch(() => {});
            }
            throw fail(401, GENERIC_LOGIN_ERROR);
        }
        if (account.failedLogins || account.lockedUntil) await store.update(TABLE[type], account.id, { failedLogins: 0, lockedUntil: 0 }).catch(() => {});
        await openSession(req, res, type, account.id);
        return type === "school" ? { school: publicSchool(account) } : { student: await publicStudent(account) };
    }

    /* ---------------- recuperação de senha ---------------- */

    async function forgot(req, body) {
        const ip = sec.clientIp(req);
        const type = body.type === "student" ? "student" : "school";
        const email = sec.normEmail(body.email);
        const reply = { ok: true, message: "Se existir uma conta com esse e-mail, enviámos as instruções de recuperação. Verifique também o spam." };
        if (!sec.hit(`forgot-ip:${ip}`, 10, 3600000)) throw fail(429, "Demasiados pedidos. Tente mais tarde.");
        if (!sec.validEmail(email) || !sec.hit(`forgot:${type}:${email}`, 3, 3600000)) return reply;
        // O trabalho (e o envio) corre em segundo plano para a resposta ser igual exista ou não a conta.
        (async () => {
            const index = await store.get("emails", `${type}:${sec.sha256(email)}`);
            const account = index ? await store.get(TABLE[type], index.accountId) : null;
            if (!account) return;
            const old = await store.query("resets", [["accountId", "==", account.id]]);
            await Promise.all(old.map(row => store.del("resets", row.id)));
            const token = sec.randomToken(32);
            await store.set("resets", sec.sha256(token), { type, accountId: account.id, createdAt: Date.now(), expiresAt: Date.now() + RESET_TTL_MIN * 60000 });
            const link = `${sec.publicOrigin(req)}/redefinir#t=${token}`;
            const mail = mailer.templates.resetRequest({ name: account.name, link, minutes: RESET_TTL_MIN });
            await mailer.sendMail({ to: account.email, ...mail });
        })().catch(error => console.error("[recuperação]", error.message));
        return reply;
    }

    async function resetInfo(token) {
        const row = token ? await store.get("resets", sec.sha256(token)) : null;
        return row && row.expiresAt > Date.now() ? row : null;
    }

    async function reset(req, body) {
        const ip = sec.clientIp(req);
        if (!sec.hit(`reset-ip:${ip}`, 15, 3600000)) throw fail(429, "Demasiadas tentativas. Tente mais tarde.");
        const token = String(body.token || "");
        const row = await resetInfo(token);
        if (!row) throw fail(400, "Esta ligação de recuperação é inválida ou já expirou. Peça uma nova.");
        const account = await store.get(TABLE[row.type], row.accountId);
        if (!account) throw fail(400, "Esta ligação de recuperação é inválida ou já expirou. Peça uma nova.");
        const problem = sec.passwordProblem(body.password, account.email, account.name);
        if (problem) throw fail(400, problem);
        await store.update(TABLE[row.type], account.id, { passwordHash: await sec.hashPassword(body.password), failedLogins: 0, lockedUntil: 0, passwordChangedAt: nowIso() });
        await store.del("resets", sec.sha256(token));
        const others = await store.query("resets", [["accountId", "==", account.id]]);
        await Promise.all(others.map(item => store.del("resets", item.id)));
        await killAllSessions(row.type, account.id);
        mailer.sendMail({ to: account.email, ...mailer.templates.resetDone({ name: account.name }) }).catch(() => {});
        return { ok: true, type: row.type };
    }

    /* ---------------- perfil ---------------- */

    async function changeEmail(type, account, newEmail) {
        if (newEmail === account.email) return;
        await claimEmail(type, newEmail, account.id);
        await store.del("emails", `${type}:${sec.sha256(account.email)}`).catch(() => {});
    }

    async function updateSchoolProfile(account, body) {
        const name = String(body.name || "").trim().replace(/\s+/g, " ");
        const email = sec.normEmail(body.email);
        if (name.length < 3 || name.length > 120) throw fail(400, "Escreva o nome da escola (3 a 120 caracteres).");
        if (!sec.validEmail(email)) throw fail(400, "Indique um e-mail válido.");
        await changeEmail("school", account, email);
        await store.update("schools", account.id, { name, email, nameKey: sec.nameKey(name) });
        return { school: publicSchool({ ...account, name, email }) };
    }

    async function updateStudentProfile(account, body) {
        const name = String(body.name || "").trim().replace(/\s+/g, " ");
        const email = sec.normEmail(body.email);
        const phone = String(body.phone || "").trim().slice(0, 30);
        if (name.length < 3 || name.length > 120) throw fail(400, "Escreva o nome completo.");
        if (!sec.validEmail(email)) throw fail(400, "Indique um e-mail válido.");
        if (phone && !/^[0-9+\s()-]{6,30}$/.test(phone)) throw fail(400, "Telemóvel inválido.");
        await changeEmail("student", account, email);
        await store.update("students", account.id, { name, email, phone, nameKey: sec.nameKey(name) });
        return { student: await publicStudent({ ...account, name, email, phone }) };
    }

    /* ---------------- limpeza ---------------- */

    async function purge() {
        const cutoff = Date.now();
        for (const name of ["sessions", "resets"]) {
            const rows = await store.query(name, [["expiresAt", "<", cutoff]]).catch(() => []);
            await Promise.all(rows.map(row => store.del(name, row.id).catch(() => {})));
        }
    }
    setInterval(() => purge().catch(() => {}), 3600000).unref();
    purge().catch(() => {});

    /* ---------------- rotas ---------------- */

    async function handle(req, res, pathname, { readJson, sendJson }) {
        const method = req.method;
        try {
            if (pathname === "/api/auth/me" && method === "GET") {
                const school = await getSchool(req), student = await getStudent(req);
                return sendJson(res, 200, { school: publicSchool(school), student: await publicStudent(student), admin: await isAdmin(req) });
            }
            if (pathname === "/api/auth/reset-check" && method === "POST") {
                const row = await resetInfo(String((await readJson(req, 4096)).token || ""));
                return sendJson(res, 200, { valid: Boolean(row) });
            }
            let match = pathname.match(/^\/api\/auth\/(school|student)\/(register|login)$/);
            if (match && method === "POST") {
                const [, type, action] = match;
                const body = await readJson(req, 16 * 1024);
                const result = action === "login" ? await login(req, res, type, body) : (type === "school" ? await registerSchool(req, res, body) : await registerStudent(req, res, body));
                return sendJson(res, 200, result);
            }
            if (pathname === "/api/auth/logout" && method === "POST") {
                const body = await readJson(req, 1024);
                if (body.type === "admin") {
                    const token = adminToken(req);
                    if (token) await store.del("sessions", sec.sha256(token)).catch(() => {});
                    sec.clearCookie(req, res, ADMIN_COOKIE, { sameSite: "Strict", hostPrefix: true });
                    sec.clearCookie(req, res, ADMIN_COOKIE, { sameSite: "Strict" });
                } else await closeSession(req, res, body.type === "student" ? "student" : "school");
                return sendJson(res, 200, { ok: true });
            }
            if (pathname === "/api/auth/forgot" && method === "POST") return sendJson(res, 200, await forgot(req, await readJson(req, 4096)));
            if (pathname === "/api/auth/reset" && method === "POST") return sendJson(res, 200, await reset(req, await readJson(req, 4096)));
            if (pathname === "/api/school/profile" && method === "PUT") {
                const account = await getSchool(req);
                if (!account) throw fail(401, "Sessão da escola não reconhecida.");
                return sendJson(res, 200, await updateSchoolProfile(account, await readJson(req, 4096)));
            }
            if (pathname === "/api/student/profile" && method === "PUT") {
                const account = await getStudent(req);
                if (!account) throw fail(401, "Inicie sessão como aluno.");
                return sendJson(res, 200, await updateStudentProfile(account, await readJson(req, 4096)));
            }
            return false;
        } catch (error) {
            sendJson(res, error.status || 500, { error: error.status ? error.message : "Erro no servidor." });
            if (!error.status) console.error("[auth]", error);
            return true;
        }
    }

    return { handle, getSchool, getStudent, getSession, publicSchool, publicStudent, isAdmin };
};
