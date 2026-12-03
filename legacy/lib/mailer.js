"use strict";

// E-mails do SDA através do Resend (https://resend.com).
// A chave fica só no servidor (.env → RESEND_API_KEY); nunca vai para o navegador.
const RESEND_URL = (process.env.RESEND_API_URL || "https://api.resend.com").replace(/\/+$/, "");
const BREVO_URL = "https://api.brevo.com/v3/smtp/email";
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

const esc = value => String(value ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
const fmtDate = iso => { const [y, m, d] = String(iso || "").split("-"); return y && m && d ? `${d}/${m}/${y}` : String(iso || ""); };
function useBrevo() { return Boolean(process.env.BREVO_API_KEY && process.env.BREVO_FROM_EMAIL); }
function from() { return process.env.BREVO_FROM_EMAIL || process.env.RESEND_FROM || "AutoPrático <onboarding@resend.dev>"; }
function sender() {
    const value = from();
    const match = value.match(/^\s*(.*?)\s*<([^<>]+)>\s*$/);
    return match ? { name: match[1] || "AutoPrático", email: match[2] } : { name: "AutoPrático", email: value.trim() };
}
function enabled() { return useBrevo() || Boolean(process.env.RESEND_API_KEY); }

async function post(path, body, attempt = 0) {
    if (useBrevo()) {
        const item = Array.isArray(body) ? body[0] : body;
        const payload = {
            sender: sender(),
            to: [{ email: Array.isArray(item.to) ? item.to[0] : item.to }],
            subject: item.subject,
            htmlContent: item.html,
            textContent: item.text
        };
        const response = await fetch(BREVO_URL, {
            method: "POST",
            headers: { "api-key": process.env.BREVO_API_KEY, "Content-Type": "application/json", "Accept": "application/json" },
            body: JSON.stringify(payload), signal: AbortSignal.timeout(20000)
        });
        const result = await response.json().catch(() => ({}));
        if (response.status === 429 && attempt < 2) {
            const retryAfter = Number(response.headers.get("retry-after"));
            await wait(Math.min(3000, (Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1100 * (attempt + 1))));
            return post(path, body, attempt + 1);
        }
        if (!response.ok) throw Object.assign(new Error(result.message || result.code || `Brevo HTTP ${response.status}`), { status: response.status });
        return result;
    }
    const response = await fetch(RESEND_URL + path, {
        method: "POST",
        headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify(body), signal: AbortSignal.timeout(20000)
    });
    const payload = await response.json().catch(() => ({}));
    if (response.status === 429 && attempt < 2) {
        const retryAfter = Number(response.headers.get("retry-after"));
        await wait(Math.min(3000, (Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1100 * (attempt + 1))));
        return post(path, body, attempt + 1);
    }
    if (!response.ok) throw Object.assign(new Error(payload.message || payload.error || `Resend HTTP ${response.status}`), { status: response.status });
    return payload;
}

const maskEmail = email => String(email).replace(/^(.).*(@.*)$/, "$1***$2");

async function sendMail({ to, subject, html, text }) {
    if (!enabled()) { console.warn(`[e-mail] BREVO_API_KEY/BREVO_FROM_EMAIL em falta — não enviado: «${subject}» para ${maskEmail(to)}`); return { skipped: true }; }
    try {
        const result = await post("/emails", { from: from(), to: [to], subject, html, text });
        return { ok: true, id: result.messageId || result.id };
    } catch (error) {
        console.error(`[e-mail] falhou «${subject}» para ${maskEmail(to)}: ${error.message}`);
        return { ok: false, error: error.message };
    }
}

const INDIVIDUAL_MAX = 12;
async function sendBatch(messages) {
    const results = messages.map(() => ({ ok: false, error: "não enviado" }));
    if (!messages.length) return { results, sent: 0, failed: 0 };
    if (!enabled()) {
        console.warn(`[e-mail] serviço de e-mail não configurado — ${messages.length} aviso(s) não enviado(s).`);
        results.forEach(item => { item.error = "serviço de e-mail não configurado"; });
        return { results, sent: 0, failed: messages.length, unavailable: true };
    }
    if (useBrevo()) {
        for (let i = 0; i < messages.length; i++) {
            if (i >= INDIVIDUAL_MAX) { results[i] = { ok: false, error: "Limite de envio desta execução; tente novamente nos avisos pendentes." }; continue; }
            const result = await sendMail(messages[i]);
            results[i] = result.ok ? { ok: true } : { ok: false, error: result.error || "Falha no envio" };
            if (i + 1 < messages.length) await wait(550);
        }
        const sent = results.filter(item => item.ok).length;
        return { results, sent, failed: results.length - sent };
    }
    for (let i = 0; i < messages.length; i += 100) {
        const slice = messages.slice(i, i + 100);
        const payload = slice.map(m => ({ from: from(), to: [m.to], subject: m.subject, html: m.html, text: m.text }));
        try {
            await post("/emails/batch", payload);
            slice.forEach((_, j) => { results[i + j] = { ok: true }; });
        } catch (batchError) {
            console.error("[e-mail] lote falhou:", batchError.message);
            const overloaded = batchError.status === 429 || batchError.status >= 500 || batchError.name === "TimeoutError" || batchError.name === "TypeError";
            let stop = overloaded;
            for (let j = 0; j < slice.length; j++) {
                if (stop || j >= INDIVIDUAL_MAX) { results[i + j] = { ok: false, error: batchError.message }; continue; }
                try { await post("/emails", payload[j]); results[i + j] = { ok: true }; }
                catch (error) { results[i + j] = { ok: false, error: error.message }; if (error.status === 429 || error.status >= 500) stop = true; }
                await wait(550);
            }
        }
        if (i + 100 < messages.length) await wait(600);
    }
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
