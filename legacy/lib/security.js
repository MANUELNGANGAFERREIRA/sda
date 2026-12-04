"use strict";

const crypto = require("node:crypto");
const { promisify } = require("node:util");
const scrypt = promisify(crypto.scrypt);

/* ------------------------------------------------------------------ palavras-passe */

const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };
const COMMON = new Set(["12345678", "123456789", "1234567890", "11111111", "00000000", "password", "password1", "qwertyui", "qwerty123", "abcd1234", "senha123", "senha1234", "admin123", "iloveyou", "angola123", "luanda123", "sda12345"]);

async function hashPassword(password) {
    const salt = crypto.randomBytes(16);
    const key = await scrypt(password, salt, 64, SCRYPT);
    return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64")}$${key.toString("base64")}`;
}

async function verifyPassword(password, stored) {
    const parts = String(stored || "").split("$");
    if (parts.length !== 6 || parts[0] !== "scrypt") return false;
    const [, N, r, p, saltB64, hashB64] = parts;
    const expected = Buffer.from(hashB64, "base64");
    const key = await scrypt(String(password), Buffer.from(saltB64, "base64"), expected.length, { N: Number(N), r: Number(r), p: Number(p), maxmem: SCRYPT.maxmem });
    return key.length === expected.length && crypto.timingSafeEqual(key, expected);
}

// Hash falso para que o tempo de resposta não revele se o e-mail existe.
let dummyHash = null;
async function dummyVerify(password) {
    dummyHash ||= await hashPassword(crypto.randomBytes(8).toString("hex"));
    await verifyPassword(password, dummyHash);
    return false;
}

// Devolve uma mensagem de erro, ou "" se a palavra-passe for aceitável.
function passwordProblem(password, ...personal) {
    const value = String(password ?? "");
    if (value.length < 8) return "A palavra-passe deve ter pelo menos 8 caracteres.";
    if (value.length > 128) return "A palavra-passe é demasiado longa (máximo 128 caracteres).";
    const lower = value.toLowerCase();
    if (COMMON.has(lower) || /^(.)\1+$/.test(value)) return "Esta palavra-passe é demasiado comum. Escolha outra.";
    if (!/[A-Za-zÀ-ÿ]/.test(value) || !/\d/.test(value)) return "Use letras e números na palavra-passe.";
    for (const item of personal) {
        const bit = String(item || "").toLowerCase().split("@")[0];
        if (bit.length >= 4 && lower.includes(bit)) return "A palavra-passe não deve conter o seu nome ou e-mail.";
    }
    return "";
}

/* ------------------------------------------------------------------ tokens */

const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString("base64url");
const sha256 = value => crypto.createHash("sha256").update(String(value)).digest("hex");

/* ------------------------------------------------------------------ limite de pedidos (em memória) */

const buckets = new Map();
function hit(key, max, windowMs) {
    const now = Date.now();
    const list = (buckets.get(key) || []).filter(time => now - time < windowMs);
    if (list.length >= max) { buckets.set(key, list); return false; }
    list.push(now); buckets.set(key, list);
    return true;
}
// Só verifica (sem contar): para limitar apenas as tentativas falhadas.
function blocked(key, max, windowMs) {
    const now = Date.now();
    return (buckets.get(key) || []).filter(time => now - time < windowMs).length >= max;
}
setInterval(() => { const now = Date.now(); for (const [key, list] of buckets) if (!list.length || now - list[list.length - 1] > 3600000) buckets.delete(key); }, 600000).unref();

/* ------------------------------------------------------------------ pedidos / cookies */

function clientIp(req) {
    // Em Vercel, x-real-ip é definido pelo proxy de entrada. Preferi-lo evita
    // depender do primeiro elemento de um X-Forwarded-For que pode conter valores do cliente.
    const trustedEdgeIp = String(req.headers["x-real-ip"] || req.headers["cf-connecting-ip"] || "").trim();
    if (trustedEdgeIp) return trustedEdgeIp;
    const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
    return (process.env.TRUST_PROXY === "1" && forwarded) || req.socket.remoteAddress || "";
}

function publicOrigin(req) {
    if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/+$/, "");
    return `http://localhost:${process.env.PORT || 3000}`;
}

function isSecure(req) {
    return String(process.env.PUBLIC_URL || "").startsWith("https://") || String(req.headers["x-forwarded-proto"] || "").split(",")[0] === "https" || Boolean(req.socket.encrypted);
}

function parseCookies(req) {
    const out = {};
    for (const part of String(req.headers.cookie || "").split(";")) {
        const index = part.indexOf("=");
        if (index > 0) out[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
    }
    return out;
}

function setCookie(req, res, name, value, maxAgeSeconds, options = {}) {
    const secure = isSecure(req);
    const cookieName = options.hostPrefix && secure ? `__Host-${name}` : name;   // __Host-: só HTTPS, sem Domain, Path=/
    const parts = [`${cookieName}=${encodeURIComponent(value)}`, "Path=/", "HttpOnly", `SameSite=${options.sameSite || "Lax"}`, `Max-Age=${maxAgeSeconds}`];
    if (secure) parts.push("Secure");
    const previous = res.getHeader("Set-Cookie");
    res.setHeader("Set-Cookie", [...(Array.isArray(previous) ? previous : previous ? [previous] : []), parts.join("; ")]);
}
// Lê um cookie com ou sem o prefixo __Host-.
const readCookie = (req, name) => { const all = parseCookies(req); return all[`__Host-${name}`] || all[name]; };
const clearCookie = (req, res, name, options) => setCookie(req, res, name, "", 0, options);

// Protecção CSRF: pedidos que alteram dados só valem se vierem do próprio site.
function sameOrigin(req) {
    if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return true;
    const site = req.headers["sec-fetch-site"];
    if (site && !["same-origin", "none"].includes(site)) return false;
    const origin = req.headers.origin;
    if (!origin) return true;
    try {
        const url = new URL(origin);
        const allowed = [new URL(publicOrigin(req)).host, String(req.headers.host || "")];
        return allowed.includes(url.host);
    } catch { return false; }
}

const normEmail = value => String(value || "").trim().toLowerCase();
const validEmail = value => value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value);
const nameKey = value => String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const normBI = value => String(value || "").toUpperCase().replace(/[^A-Z0-9]/g, "");

module.exports = { blocked, readCookie, hashPassword, verifyPassword, dummyVerify, passwordProblem, randomToken, sha256, hit, clientIp, publicOrigin, isSecure, parseCookies, setCookie, clearCookie, sameOrigin, normEmail, validEmail, normBI, nameKey };
