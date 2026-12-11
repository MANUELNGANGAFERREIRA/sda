"use strict";

// Publicidade na página principal: até 3 banners (imagem para computador + imagem para telemóvel)
// e 2 espaços para códigos de redes de anúncios (Monetag, Adsterra, …) que correm num quadro isolado (iframe sandbox).
// Poupança de leituras: a configuração pública é guardada em memória 60 s e as imagens têm cache de 1 ano.
const sec = require("./security");

const BANNER_IDS = ["b1", "b2", "b3"];
const SLOTS = ["middle", "bottom"];
const MAX_IMAGE_BYTES = 650 * 1024;            // cabe com folga no limite de 1 MB de um documento do Firestore (base64)
const MAX_CODE_CHARS = 20000;
const FRAME_SANDBOX = "allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms";

const defaults = () => ({
    enabled: false, label: "Publicidade", rotateSeconds: 6,
    banners: BANNER_IDS.map(id => ({ id, title: "", link: "", active: false, startsAt: "", endsAt: "", desktop: "", mobile: "" })),
    slots: { middle: { enabled: false, code: "" }, bottom: { enabled: false, code: "" } }
});

function detectImage(buffer) {
    if (buffer.length > 12 && buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF) return "image/jpeg";
    if (buffer.length > 12 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]))) return "image/png";
    if (buffer.length > 12 && buffer.subarray(0, 4).toString("latin1") === "RIFF" && buffer.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
    return null;
}

module.exports = function createAds(store, auth) {
    const fail = (status, message) => Object.assign(new Error(message), { status });
    let cache = null;          // { at, settings }
    const imageCache = new Map();

    async function loadSettings(force = false) {
        if (!force && cache && Date.now() - cache.at < 60000) return cache.settings;
        const saved = (await store.get("settings", "ads")) || {};
        const base = defaults();
        const settings = {
            enabled: Boolean(saved.enabled), label: saved.label || base.label, rotateSeconds: saved.rotateSeconds || base.rotateSeconds,
            banners: base.banners.map(item => ({ ...item, ...((saved.banners || []).find(b => b.id === item.id) || {}) })),
            slots: { middle: { ...base.slots.middle, ...(saved.slots?.middle || {}) }, bottom: { ...base.slots.bottom, ...(saved.slots?.bottom || {}) } }
        };
        cache = { at: Date.now(), settings };
        return settings;
    }

    async function saveSettings(settings) {
        await store.set("settings", "ads", settings);
        cache = { at: Date.now(), settings };
    }

    const todayAngola = () => new Date(Date.now() + 3600000).toISOString().slice(0, 10);
    const inWindow = banner => (!banner.startsAt || banner.startsAt <= todayAngola()) && (!banner.endsAt || banner.endsAt >= todayAngola());
    const validDate = value => value === "" || /^\d{4}-\d{2}-\d{2}$/.test(value);

    function cleanLink(value) {
        const text = String(value || "").trim();
        if (!text) return "";
        if (text.length > 500) throw fail(400, "O link do banner é demasiado longo.");
        let url;
        try { url = new URL(text); } catch { throw fail(400, "O link do banner não é válido (use https://…)."); }
        if (url.protocol !== "https:" || !url.hostname.includes(".")) throw fail(400, "O link do banner tem de começar por https://.");
        return url.toString();
    }

    /* ---------------- público ---------------- */

    async function publicConfig() {
        const s = await loadSettings();
        if (!s.enabled) return { enabled: false };
        const banners = s.banners.filter(b => b.active && b.link && (b.desktop || b.mobile) && inWindow(b)).map(b => ({
            id: b.id, alt: b.title || s.label,
            desktop: b.desktop ? `/ads/img/${b.desktop}` : "", mobile: b.mobile ? `/ads/img/${b.mobile}` : "",
            href: `/ads/click/${b.id}`
        }));
        return { enabled: true, label: s.label, rotateSeconds: s.rotateSeconds, banners, slots: { middle: s.slots.middle.enabled && Boolean(s.slots.middle.code.trim()), bottom: s.slots.bottom.enabled && Boolean(s.slots.bottom.code.trim()) } };
    }

    function frameHtml(slot, code) {
        return `<!doctype html><html lang="pt"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><base target="_blank"><style>html,body{margin:0;padding:0;background:transparent;overflow:hidden}body{display:flex;justify-content:center;align-items:flex-start}</style></head><body>
${code}
<script>(function(){var slot=${JSON.stringify(slot)};function post(){var h=Math.ceil(Math.max(document.body.scrollHeight,document.documentElement.scrollHeight));try{parent.postMessage({sdaAd:slot,h:h},"*")}catch(e){}}window.addEventListener("load",post);setInterval(post,1500);if(window.ResizeObserver)new ResizeObserver(post).observe(document.body);})();</script>
</body></html>`;
    }

    function send(res, status, headers, body) {
        res.writeHead(status, headers);
        res.end(body);
    }

    /* ---------------- imagens ---------------- */

    async function readImage(id) {
        if (imageCache.has(id)) return imageCache.get(id);
        const row = await store.get("adImages", id);
        if (!row) return null;
        const entry = { mime: row.mime, buffer: Buffer.from(row.data, "base64") };
        imageCache.set(id, entry);
        if (imageCache.size > 12) imageCache.delete(imageCache.keys().next().value);
        return entry;
    }

    async function storeImage(dataUrl) {
        const match = String(dataUrl || "").match(/^data:image\/(?:jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/);
        if (!match) throw fail(400, "Envie uma imagem JPG, PNG ou WebP.");
        const buffer = Buffer.from(match[1], "base64");
        if (!buffer.length || buffer.length > MAX_IMAGE_BYTES) throw fail(400, `A imagem deve ter até ${Math.round(MAX_IMAGE_BYTES / 1024)} KB (é reduzida automaticamente no envio).`);
        const mime = detectImage(buffer);
        if (!mime) throw fail(400, "O ficheiro não é uma imagem válida (JPG, PNG ou WebP).");
        const id = "img-" + sec.randomToken(9).replace(/[^A-Za-z0-9]/g, "x");
        await store.set("adImages", id, { id, mime, bytes: buffer.length, data: buffer.toString("base64"), createdAt: new Date().toISOString() });
        return id;
    }

    async function dropImage(id) {
        if (!id) return;
        imageCache.delete(id);
        await store.del("adImages", id).catch(() => {});
    }

    /* ---------------- administração ---------------- */

    async function adminView() {
        const [settings, stats] = await Promise.all([loadSettings(true), store.get("stats", "ads")]);
        return {
            ...settings,
            banners: settings.banners.map(b => ({ ...b, desktopUrl: b.desktop ? `/ads/img/${b.desktop}` : "", mobileUrl: b.mobile ? `/ads/img/${b.mobile}` : "", clicks: Number(stats?.[`click_${b.id}`] || 0) }))
        };
    }

    async function saveAdmin(body) {
        const current = await loadSettings(true);
        const next = { ...current, banners: current.banners.map(b => ({ ...b })), slots: { middle: { ...current.slots.middle }, bottom: { ...current.slots.bottom } } };
        next.enabled = Boolean(body.enabled);
        next.label = String(body.label || "Publicidade").trim().slice(0, 30) || "Publicidade";
        const seconds = Math.round(Number(body.rotateSeconds));
        next.rotateSeconds = Number.isFinite(seconds) ? Math.min(30, Math.max(3, seconds)) : 6;
        for (const item of Array.isArray(body.banners) ? body.banners : []) {
            const banner = next.banners.find(b => b.id === item.id);
            if (!banner) continue;
            if (!validDate(String(item.startsAt || "")) || !validDate(String(item.endsAt || ""))) throw fail(400, "Datas do banner inválidas.");
            banner.title = String(item.title || "").trim().slice(0, 120);
            banner.link = cleanLink(item.link);
            banner.active = Boolean(item.active);
            banner.startsAt = String(item.startsAt || "");
            banner.endsAt = String(item.endsAt || "");
            if (banner.active && !banner.link) throw fail(400, `Banner ${banner.id.slice(1)}: indique o link de destino antes de o activar.`);
            if (banner.active && !(banner.desktop || banner.mobile)) throw fail(400, `Banner ${banner.id.slice(1)}: envie pelo menos uma imagem antes de o activar.`);
        }
        for (const slot of SLOTS) {
            const input = body.slots?.[slot];
            if (!input) continue;
            const code = String(input.code || "");
            if (code.length > MAX_CODE_CHARS) throw fail(400, "O código do anúncio é demasiado grande (máximo 20 000 caracteres).");
            next.slots[slot] = { enabled: Boolean(input.enabled), code };
        }
        await saveSettings(next);
        return adminView();
    }

    async function uploadImage(id, kind, body) {
        const settings = await loadSettings(true);
        const banner = settings.banners.find(b => b.id === id);
        if (!banner || !["desktop", "mobile"].includes(kind)) throw fail(404, "Banner não encontrado.");
        const newId = await storeImage(body.image);
        const old = banner[kind];
        banner[kind] = newId;
        try { await saveSettings(settings); } catch (error) { await dropImage(newId); throw error; }
        await dropImage(old);
        return adminView();
    }

    async function removeImage(id, kind) {
        const settings = await loadSettings(true);
        const banner = settings.banners.find(b => b.id === id);
        if (!banner || !["desktop", "mobile"].includes(kind)) throw fail(404, "Banner não encontrado.");
        const old = banner[kind];
        banner[kind] = "";
        if (!banner.desktop && !banner.mobile) banner.active = false;
        await saveSettings(settings);
        await dropImage(old);
        return adminView();
    }

    /* ---------------- rotas ---------------- */

    async function handle(req, res, pathname, { readJson, sendJson, url }) {
        const isPublicApi = pathname === "/api/public/ads";
        const isAdminApi = pathname.startsWith("/api/admin/ads");
        const isAsset = pathname.startsWith("/ads/");
        if (!isPublicApi && !isAdminApi && !isAsset) return false;
        try {
            const ip = sec.clientIp(req);
            if (isPublicApi && req.method === "GET") {
                if (!sec.hit(`ads-cfg:${ip}`, 120, 60000)) throw fail(429, "Demasiados pedidos.");
                res.setHeader("Cache-Control", "public, max-age=60");
                sendJson(res, 200, await publicConfig());
                return true;
            }

            let match = pathname.match(/^\/ads\/img\/(img-[A-Za-z0-9_-]{6,40})$/);
            if (match && req.method === "GET") {
                const image = await readImage(match[1]);
                if (!image) { send(res, 404, { "Content-Type": "text/plain" }, "Não encontrado"); return true; }
                send(res, 200, { "Content-Type": image.mime, "Content-Length": image.buffer.length, "Cache-Control": "public, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox" }, image.buffer);
                return true;
            }

            match = pathname.match(/^\/ads\/click\/(b[1-3])$/);
            if (match && req.method === "GET") {
                const settings = await loadSettings();
                const banner = settings.banners.find(b => b.id === match[1]);
                const target = settings.enabled && banner?.active && banner.link && inWindow(banner) ? banner.link : "/";
                if (target !== "/" && sec.hit(`ads-click:${ip}:${match[1]}`, 3, 60000)) store.incr("stats", "ads", { [`click_${match[1]}`]: 1 }).catch(() => {});
                send(res, 302, { Location: target, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" }, "");
                return true;
            }

            match = pathname.match(/^\/ads\/frame\/(middle|bottom)$/);
            if (match && req.method === "GET") {
                const settings = await loadSettings();
                const slot = settings.slots[match[1]];
                const active = settings.enabled && slot.enabled && slot.code.trim();
                send(res, active ? 200 : 404, {
                    "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=60",
                    // O quadro corre num «sandbox»: origem própria isolada, sem acesso à página, às contas ou aos cookies da RotaCarta.
                    "Content-Security-Policy": `sandbox ${FRAME_SANDBOX}; frame-ancestors 'self'`,
                    "X-Frame-Options": "SAMEORIGIN", "X-Content-Type-Options": "nosniff"
                }, active ? frameHtml(match[1], slot.code) : "");
                return true;
            }

            if (isAdminApi) {
                if (!(await auth.isAdmin(req))) throw fail(401, "Sessão de administrador inválida.");
                if (pathname === "/api/admin/ads" && req.method === "GET") { sendJson(res, 200, await adminView()); return true; }
                if (pathname === "/api/admin/ads" && req.method === "PUT") { sendJson(res, 200, await saveAdmin(await readJson(req, 128 * 1024))); return true; }
                match = pathname.match(/^\/api\/admin\/ads\/banners\/(b[1-3])\/image\/(desktop|mobile)$/);
                if (match && req.method === "POST") { sendJson(res, 200, await uploadImage(match[1], match[2], await readJson(req, 1200 * 1024))); return true; }
                if (match && req.method === "DELETE") { sendJson(res, 200, await removeImage(match[1], match[2])); return true; }
            }
            return false;
        } catch (error) {
            if (res.headersSent) { res.end(); return true; }
            sendJson(res, error.status || 500, { error: error.status ? error.message : "Erro no servidor." });
            if (!error.status) console.error("[ads]", error);
            return true;
        }
    }

    return { handle };
};
