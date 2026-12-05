"use strict";

// E-mails do SDA através da API REST do Brevo.
// Segredos apenas no servidor (.env / variáveis de ambiente).
const BREVO_URL = "https://api.brevo.com/v3";
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

const esc = value => String(value ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
const fmtDate = iso => { const [y, m, d] = String(iso || "").split("-"); return y && m && d ? `${d}/${m}/${y}` : String(iso || ""); };

function sender() {
    const email = String(process.env.BREVO_FROM_EMAIL || "").trim();
    const name = String(process.env.BREVO_FROM_NAME || "AutoPrático").trim();
    return email ? { name, email } : null;
}
function configurationError() {
    const missing = [!process.env.BREVO_API_KEY && "BREVO_API_KEY", !String(process.env.BREVO_FROM_EMAIL || "").trim() && "BREVO_FROM_EMAIL"];
    return missing.filter(Boolean);
}
function enabled() { return configurationError().length === 0; }

function classifyError(error) {
    const status = Number(error?.status || 0);
    if (error?.name === "TimeoutError" || error?.name === "AbortError") return "timeout";
    if (error?.name === "TypeError" || /fetch failed|network|socket/i.test(String(error?.message || ""))) return "unavailable";
    if (status === 401) return "authentication";
    if (status === 403) return "sender";
    if (status === 400 && /email|recipient|address|invalid/i.test(String(error?.message || ""))) return "invalid_recipient";
    if (status === 429) return "rate_limit";
    if (status >= 500) return "unavailable";
    return "rejected";
}

function safeError(error) {
    const kind = classifyError(error);
    return ({
        authentication: "Autenticação Brevo recusada.", sender: "Remetente não autorizado no Brevo.",
        invalid_recipient: "Endereço de e-mail inválido ou recusado.", rate_limit: "Limite de pedidos do Brevo atingido.",
        timeout: "Tempo limite ao contactar o Brevo.", unavailable: "Brevo temporariamente indisponível.",
        rejected: "Brevo recusou o envio."
    })[kind];
}

function logError(context, error, to) {
    const kind = classifyError(error);
    const detail = String(error?.message || "").replace(/[\r\n]/g, " ").slice(0, 180);
    console.error(`[e-mail] ${context}: tipo=${kind}, HTTP=${error?.status || "n/a"}${to ? `, destino=${maskEmail(to)}` : ""}, detalhe=${detail}`);
}

async function post(path, body, attempt = 0, deadline = Date.now() + 45000) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw Object.assign(new Error("Brevo request deadline exceeded"), { name: "TimeoutError" });
    const response = await fetch(BREVO_URL + path, {
        method: "POST",
        headers: {
            "api-key": process.env.BREVO_API_KEY,
            "Content-Type": "application/json",
            "Accept": "application/json"
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(Math.min(20000, remaining))
    });
    const payload = await response.json().catch(() => ({}));
    if ((response.status === 429 || response.status >= 500) && attempt < 2) {
        if (deadline - Date.now() < 1500) throw Object.assign(new Error(`Brevo HTTP ${response.status}; retry deadline exceeded`), { name: "TimeoutError", status: response.status });
        const retryAfter = Number(response.headers.get("retry-after"));
        await wait(Math.min(5000, (Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1200 * (attempt + 1))));
        return post(path, body, attempt + 1, deadline);
    }
    if (!response.ok) {
        const detail = payload.message || payload.code || `Brevo HTTP ${response.status}`;
        throw Object.assign(new Error(detail), { status: response.status });
    }
    return payload;
}

const maskEmail = email => String(email).replace(/^(.).*(@.*)$/, "$1***$2");

function brevoPayload({ to, subject, html, text }) {
    return {
        sender: sender(),
        to: [{ email: String(to).trim() }],
        subject,
        htmlContent: html,
        textContent: text
    };
}

async function sendMail({ to, subject, html, text }) {
    if (!enabled()) {
        const missing = configurationError();
        console.error(`[e-mail] Configuração Brevo incompleta; variáveis em falta: ${missing.join(", ")}.`);
        return { ok: false, skipped: true, error: "Serviço de e-mail não configurado." };
    }
    try {
        const result = await post("/smtp/email", brevoPayload({ to, subject, html, text }));
        console.info(`[e-mail] Brevo aceitou «${subject}» para ${maskEmail(to)}; messageId=${String(result.messageId || "n/a").slice(0, 120)}`);
        return { ok: true, id: result.messageId };
    } catch (error) {
        logError(`Brevo falhou «${subject}»`, error, to);
        return { ok: false, error: safeError(error), category: classifyError(error) };
    }
}

// O envio em lote é feito por mensagens individuais para usar o endpoint
// transacional oficial do Brevo e devolver o resultado de cada aluno.
async function sendBatch(messages) {
    const results = messages.map(() => ({ ok: false, error: "não enviado" }));
    if (!messages.length) return { results, sent: 0, failed: 0 };
    if (!enabled()) {
        const missing = configurationError();
        console.error(`[e-mail] Configuração Brevo incompleta; variáveis em falta: ${missing.join(", ")}.`);
        results.forEach(item => { item.error = "Serviço de e-mail não configurado."; item.category = "configuration"; });
        return { results, sent: 0, failed: messages.length, unavailable: true };
    }
    // Limita cada operação serverless e mantém margem entre chamadas individuais.
    const MAX_PER_BATCH = 20;
    const deadline = Date.now() + 45000;
    for (let i = 0; i < Math.min(messages.length, MAX_PER_BATCH) && Date.now() < deadline; i++) {
        try {
            const result = await post("/smtp/email", brevoPayload(messages[i]), 0, deadline);
            results[i] = { ok: true, id: result.messageId };
            console.info(`[e-mail] Brevo aceitou aviso ${i + 1}/${messages.length} para ${maskEmail(messages[i].to)}; messageId=${String(result.messageId || "n/a").slice(0, 120)}`);
        } catch (error) {
            results[i] = { ok: false, error: safeError(error), category: classifyError(error) };
            logError(`Brevo falhou no aviso ${i + 1}/${messages.length}`, error, messages[i].to);
            if (error.status === 401 || error.status === 403) {
                for (let j = i + 1; j < messages.length; j++) results[j] = { ok: false, error: safeError(error), category: classifyError(error) };
                break;
            }
        }
        if (i + 1 < Math.min(messages.length, MAX_PER_BATCH) && Date.now() < deadline) await wait(300);
    }
    for (let i = 0; i < messages.length; i++) if (!results[i].ok && results[i].error === "não enviado") results[i] = { ok: false, error: "Limite desta tentativa atingido; aviso guardado para reenvio.", category: "deferred" };
    const sent = results.filter(item => item.ok).length;
    return { results, sent, failed: results.length - sent };
}

/* ------------------------------------------------------------------ modelos */

function layout(title, bodyHtml) {
    return `<!doctype html><html lang="pt"><body style="margin:0;background:#ECF2F8;font-family:Arial,Helvetica,sans-serif;color:#002E64">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#fff;border-radius:14px;overflow:hidden">
<tr><td style="background:#002E64;padding:18px 28px;color:#fff;font-size:22px;font-weight:bold">SDA<span style="color:#F5B400;font-weight:300">.com</span> <span style="font-size:11px;font-weight:normal;letter-spacing:.04em;text-transform:uppercase">Sistema Digital de Autoescola</span></td></tr>
<tr><td style="padding:28px"><h1 style="margin:0 0 14px;font-size:20px;color:#002E64">${esc(title)}</h1>${bodyHtml}</td></tr>
<tr><td style="padding:16px 28px;background:#f5f7fa;color:#66778a;font-size:12px;line-height:1.5">Mensagem automática do SDA. O SDA é apenas uma plataforma de consulta; os dados são publicados pelas escolas de condução.</td></tr>
</table></td></tr></table></body></html>`;
}

const p = text => `<p style="margin:0 0 12px;font-size:15px;line-height:1.6;color:#243449">${text}</p>`;
const button = (href, label) => `<p style="margin:18px 0"><a href="${esc(href)}" style="background:#002E64;color:#fff;text-decoration:none;padding:12px 26px;border-radius:30px;font-weight:bold;display:inline-block">${esc(label)}</a></p>`;
const box = rows => `<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;margin:14px 0;border:1px solid #d9e1ea;border-radius:10px">${rows.filter(Boolean).map(([k, v]) => `<tr><td style="padding:9px 14px;font-size:12px;color:#66778a;text-transform:uppercase;letter-spacing:.04em;width:38%">${esc(k)}</td><td style="padding:9px 14px;font-size:15px;font-weight:bold;color:#002E64">${esc(v)}</td></tr>`).join("")}</table>`;

const templates = {
    resetRequest({ name, link, minutes }) {
        return {
            subject: "Recuperação de senha — SDA",
            html: layout("Recuperar a sua senha", p(`Olá, ${esc(name)}.`) + p(`Recebemos um pedido para redefinir a senha da sua conta no SDA. Clique no botão para escolher uma nova senha. A ligação é válida durante ${minutes} minutos e só pode ser usada uma vez.`) + button(link, "Escolher nova senha") + p("Se o botão não funcionar, copie esta ligação para o navegador:") + p(`<span style="word-break:break-all;font-size:13px">${esc(link)}</span>`) + p("<strong>Não fez este pedido?</strong> Ignore este e-mail: a sua senha continua a mesma.")),
            text: `Olá, ${name}.\n\nPara redefinir a sua senha do SDA abra esta ligação (válida ${minutes} minutos, uso único):\n${link}\n\nSe não fez este pedido, ignore este e-mail.`
        };
    },
    resetDone({ name }) {
        return {
            subject: "A sua senha do SDA foi alterada",
            html: layout("Senha alterada", p(`Olá, ${esc(name)}.`) + p("A senha da sua conta no SDA foi alterada e todas as sessões abertas foram terminadas.") + p("<strong>Não foi você?</strong> Recupere a conta de imediato em «Esqueci a senha» e contacte o SDA.")),
            text: `Olá, ${name}.\n\nA senha da sua conta no SDA foi alterada e as sessões foram terminadas. Se não foi você, recupere a conta de imediato e contacte o SDA.`
        };
    },
    examPublished({ name, school, record, link }) {
        const status = { aprovado: "Apto para exame", pendente: "Em análise", devolvido: "Documentos devolvidos à escola" }[record.estado_documentos] || "Em análise";
        const reason = record.estado_documentos === "devolvido" && record.motivo_devolucao ? record.motivo_devolucao : "";
        return {
            subject: `Pauta publicada: exame a ${fmtDate(record.data_exame)} — SDA`,
            html: layout("A sua pauta foi publicada", p(`Olá, ${esc(name)}.`) + p(`A escola <strong>${esc(school)}</strong> publicou a sua pauta de exame. Estes são os dados:`) + box([["Data do exame", fmtDate(record.data_exame)], ["Hora", record.hora_exame], ["Local", record.local_exame], ["Situação", status], reason && ["Motivo", reason]]) + p("Confirme sempre a informação junto da sua escola de condução.") + button(link, "Abrir o Portal do Aluno")),
            text: `Olá, ${name}.\n\nA escola ${school} publicou a sua pauta de exame:\nData: ${fmtDate(record.data_exame)}\nHora: ${record.hora_exame}\nLocal: ${record.local_exame}\nSituação: ${status}${reason ? `\nMotivo: ${reason}` : ""}\n\nPortal do Aluno: ${link}`
        };
    },
    classesStarted({ name, school, link }) {
        return {
            subject: "Já pode iniciar as aulas práticas — SDA",
            html: layout("Aulas práticas autorizadas", p(`Olá, ${esc(name)}.`) + p(`A escola <strong>${esc(school)}</strong> indicou que já pode <strong>iniciar as aulas práticas de condução</strong>. Contacte a escola para combinar o primeiro dia.`) + button(link, "Abrir o Portal do Aluno")),
            text: `Olá, ${name}.\n\nA escola ${school} indicou que já pode iniciar as aulas práticas de condução. Contacte a escola para combinar o primeiro dia.\n${link}`
        };
    },
    linkAccepted({ name, school, link }) {
        return {
            subject: "A escola aceitou o seu pedido — SDA",
            html: layout("Pedido aceite", p(`Olá, ${esc(name)}.`) + p(`A escola <strong>${esc(school)}</strong> aceitou o seu pedido de vinculação. Já pode consultar a sua situação no Portal do Aluno.`) + button(link, "Abrir o Portal do Aluno")),
            text: `Olá, ${name}.\n\nA escola ${school} aceitou o seu pedido de vinculação. Já pode consultar a sua situação no Portal do Aluno.\n${link}`
        };
    },
    documentsReturned({ name, school, link }) {
        return {
            subject: "Os seus documentos foram devolvidos — SDA",
            html: layout("Documentos devolvidos", p(`Olá, ${esc(name)}.`) + p(`A escola <strong>${esc(school)}</strong> devolveu o seu pedido de inscrição para aulas práticas. Contacte a escola para saber o que falta entregar ou corrigir.`) + button(link, "Abrir o Portal do Aluno")),
            text: `Olá, ${name}.\n\nA escola ${school} devolveu o seu pedido de inscrição para aulas práticas. Contacte a escola para saber o que falta.\n${link}`
        };
    }
};

module.exports = { sendMail, sendBatch, templates, enabled, esc };
