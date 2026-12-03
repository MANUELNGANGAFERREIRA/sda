"use strict";

// Carrega o ficheiro .env. Além de CHAVE=valor, aceita valores JSON em várias linhas
// (por exemplo a conta de serviço do Firebase colada tal como foi descarregada).
const fs = require("node:fs");

function parseEnv(text) {
    const lines = String(text).split(/\r?\n/);
    const out = {};
    const isJson = value => { try { JSON.parse(value); return true; } catch { return false; } };
    for (let i = 0; i < lines.length; i++) {
        if (/^\s*#/.test(lines[i])) continue;
        const match = lines[i].match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)$/);
        if (!match) continue;
        let value = match[2].trim();
        if (value.startsWith("{") || value.startsWith("[")) {
            let acc = value, j = i;
            while (!isJson(acc) && j + 1 < lines.length && acc.length < 30000) { j++; acc += "\n" + lines[j]; }
            if (isJson(acc)) { value = acc; i = j; }
        } else {
            value = value.replace(/^(["'])(.*)\1$/, "$2");
        }
        out[match[1]] = value;
    }
    return out;
}

function loadEnv(file) {
    if (!fs.existsSync(file)) return;
    for (const [key, value] of Object.entries(parseEnv(fs.readFileSync(file, "utf8")))) {
        if (!process.env[key]) process.env[key] = value;
    }
}

module.exports = { parseEnv, loadEnv };
