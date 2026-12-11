"use strict";

// Firestore REST adapter for Cloudflare Workers. It implements the subset of
// the Admin Firestore API used by the RotaCarta store without eval or Node crypto.
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const TOKEN_SCOPE = "https://www.googleapis.com/auth/datastore";
const tokenCache = new Map();
const encoder = new TextEncoder();

const toBase64Url = bytes => {
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
};

function encodeJsonBase64Url(value) {
    return toBase64Url(encoder.encode(JSON.stringify(value)));
}

function pemBytes(pem) {
    const body = String(pem).replace(/\\n/g, "\n").replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, "");
    const binary = atob(body);
    return Uint8Array.from(binary, char => char.charCodeAt(0));
}

async function getAccessToken(account) {
    const cacheKey = account.client_email;
    const cached = tokenCache.get(cacheKey);
    const now = Math.floor(Date.now() / 1000);
    if (cached && cached.expiresAt > now + 60) return cached.value;

    const issuedAt = now;
    const unsigned = `${encodeJsonBase64Url({ alg: "RS256", typ: "JWT" })}.${encodeJsonBase64Url({
        iss: account.client_email,
        scope: TOKEN_SCOPE,
        aud: account.token_uri || TOKEN_URL,
        iat: issuedAt,
        exp: issuedAt + 3600
    })}`;
    const key = await globalThis.crypto.subtle.importKey("pkcs8", pemBytes(account.private_key), {
        name: "RSASSA-PKCS1-v1_5",
        hash: "SHA-256"
    }, false, ["sign"]);
    const signature = await globalThis.crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, encoder.encode(unsigned));
    const assertion = `${unsigned}.${toBase64Url(new Uint8Array(signature))}`;
    const response = await fetch(account.token_uri || TOKEN_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
            assertion
        })
    });
    const result = await response.json();
    if (!response.ok || !result.access_token) {
        throw new Error(`OAuth Firebase falhou (${response.status}): ${result.error_description || result.error || "token não recebido"}`);
    }
    tokenCache.set(cacheKey, { value: result.access_token, expiresAt: now + Number(result.expires_in || 3600) });
    return result.access_token;
}

function encodeValue(value) {
    if (value === null) return { nullValue: null };
    if (typeof value === "string") return { stringValue: value };
    if (typeof value === "boolean") return { booleanValue: value };
    if (typeof value === "number") return Number.isInteger(value)
        ? { integerValue: String(value) }
        : { doubleValue: value };
    if (typeof value === "bigint") return { integerValue: String(value) };
    if (value instanceof Date) return { timestampValue: value.toISOString() };
    if (Array.isArray(value)) return { arrayValue: { values: value.map(encodeValue) } };
    if (value && typeof value === "object") return { mapValue: { fields: encodeFields(value) } };
    throw new TypeError(`Tipo de valor Firestore não suportado: ${typeof value}`);
}

function encodeFields(data) {
    return Object.fromEntries(Object.entries(data || {})
        .filter(([, value]) => value !== undefined)
        .map(([key, value]) => [key, encodeValue(value)]));
}

function decodeValue(value) {
    if (Object.hasOwn(value, "nullValue")) return null;
    if (Object.hasOwn(value, "stringValue")) return value.stringValue;
    if (Object.hasOwn(value, "booleanValue")) return value.booleanValue;
    if (Object.hasOwn(value, "integerValue")) return Number(value.integerValue);
    if (Object.hasOwn(value, "doubleValue")) return Number(value.doubleValue);
    if (Object.hasOwn(value, "timestampValue")) return new Date(value.timestampValue);
    if (Object.hasOwn(value, "bytesValue")) return value.bytesValue;
    if (Object.hasOwn(value, "referenceValue")) return value.referenceValue;
    if (value.arrayValue) return (value.arrayValue.values || []).map(decodeValue);
    if (value.mapValue) return decodeFields(value.mapValue.fields || {});
    return null;
}

function decodeFields(fields = {}) {
    return Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, decodeValue(value)]));
}

function fieldPath(field) {
    return String(field).split(".").map(part => /^[A-Za-z_][A-Za-z0-9_]*$/.test(part)
        ? part
        : `\`${part.replace(/\\/g, "\\\\").replace(/`/g, "\\`")}\``).join(".");
}

const filterOps = {
    "==": "EQUAL", "<": "LESS_THAN", "<=": "LESS_THAN_OR_EQUAL",
    ">": "GREATER_THAN", ">=": "GREATER_THAN_OR_EQUAL", "!=": "NOT_EQUAL",
    in: "IN", "not-in": "NOT_IN", "array-contains": "ARRAY_CONTAINS",
    "array-contains-any": "ARRAY_CONTAINS_ANY"
};

function structuredQuery(collection, filters = [], opts = {}) {
    const query = { from: [{ collectionId: collection }] };
    const fieldFilters = filters.map(([field, op, value]) => ({
        fieldFilter: { field: { fieldPath: fieldPath(field) }, op: filterOps[op], value: encodeValue(value) }
    }));
    if (fieldFilters.length === 1) query.where = fieldFilters[0];
    if (fieldFilters.length > 1) query.where = { compositeFilter: { op: "AND", filters: fieldFilters } };
    if (opts.orderBy) query.orderBy = [{ field: { fieldPath: fieldPath(opts.orderBy) }, direction: opts.dir === "desc" ? "DESCENDING" : "ASCENDING" }];
    if (opts.limit) query.limit = Math.max(0, Math.floor(opts.limit));
    return query;
}

function fromDocument(document) {
    const id = decodeURIComponent(document.name.split("/").pop());
    return { id, ...decodeFields(document.fields || {}) };
}

function firestoreRestBackend(account, projectId, prefix) {
    const root = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents`;
    const collectionPath = name => `${root}/${encodeURIComponent(prefix + name)}`;
    const documentPath = (name, id) => `${collectionPath(name)}/${encodeURIComponent(id)}`;

    async function request(url, { method = "GET", body, headers = {}, allowMissing = false } = {}) {
        const token = await getAccessToken(account);
        const response = await fetch(url, {
            method,
            headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
            ...(body === undefined ? {} : { body: JSON.stringify(body) })
        });
        if (response.status === 404 && allowMissing) return { missing: true };
        if (!response.ok) {
            const detail = await response.json().catch(() => ({}));
            const error = new Error(detail.error?.message || `Firestore REST respondeu HTTP ${response.status}.`);
            error.httpStatus = response.status;
            error.code = response.status === 409 ? 6 : response.status;
            throw error;
        }
        if (response.status === 204) return {};
        return response.json();
    }

    async function read(name, id, transaction) {
        const suffix = transaction ? `?transaction=${encodeURIComponent(transaction)}` : "";
        const result = await request(documentPath(name, id) + suffix, { allowMissing: true });
        return result.missing ? null : result;
    }

    async function beginTransaction() {
        const result = await request(`${root}:beginTransaction`, { method: "POST", body: { options: { readWrite: {} } } });
        return result.transaction;
    }

    async function commit(transaction, writes = []) {
        return request(`${root}:commit`, { method: "POST", body: { transaction, writes } });
    }

    function updateWrite(name, id, data, { mask = false, exists } = {}) {
        const write = { update: { name: documentPath(name, id), fields: encodeFields(data) } };
        if (mask) write.updateMask = { fieldPaths: Object.keys(data).filter(key => data[key] !== undefined).map(fieldPath) };
        if (exists !== undefined) write.currentDocument = { exists };
        return write;
    }

    async function runOneDocumentTransaction(name, id, action) {
        for (let attempt = 0; attempt < 5; attempt++) {
            const transaction = await beginTransaction();
            try {
                const snapshot = await read(name, id, transaction);
                const decision = await action(snapshot);
                await commit(transaction, decision.writes || []);
                return decision.result;
            } catch (error) {
                if (error.httpStatus === 409 && attempt < 4) continue;
                throw error;
            }
        }
        throw new Error("A transacção Firestore excedeu o limite de tentativas.");
    }

    return {
        kind: "firestore",
        async get(name, id) {
            const doc = await read(name, id);
            return doc ? decodeFields(doc.fields || {}) : null;
        },
        async set(name, id, data) {
            await request(documentPath(name, id), { method: "PATCH", body: { fields: encodeFields(data) } });
        },
        async update(name, id, patch) {
            const fields = Object.keys(patch).filter(key => patch[key] !== undefined);
            if (!fields.length) return;
            const params = new URLSearchParams();
            fields.forEach(field => params.append("updateMask.fieldPaths", fieldPath(field)));
            params.set("currentDocument.exists", "true");
            await request(`${documentPath(name, id)}?${params}`, { method: "PATCH", body: { fields: encodeFields(patch) } });
        },
        async create(name, id, data) {
            try {
                await request(`${documentPath(name, id)}?${new URLSearchParams({ "currentDocument.exists": "false" })}`, { method: "PATCH", body: { fields: encodeFields(data) } });
            } catch (error) {
                if (error.httpStatus === 409) throw Object.assign(new Error("exists"), { code: "exists" });
                throw error;
            }
        },
        async del(name, id) {
            await request(documentPath(name, id), { method: "DELETE", allowMissing: true });
        },
        async query(name, filters = [], opts = {}) {
            const result = await request(`${root}:runQuery`, { method: "POST", body: { structuredQuery: structuredQuery(prefix + name, filters, opts) } });
            return (Array.isArray(result) ? result : [result]).filter(row => row.document).map(row => fromDocument(row.document));
        },
        async queryPrefix(name, field, value, opts = {}) {
            return this.query(name, [[field, ">=", value], [field, "<", `${value}\uf8ff`]], { ...opts, orderBy: field });
        },
        async count(name, filters = []) {
            const result = await request(`${root}:runAggregationQuery`, {
                method: "POST",
                body: { structuredAggregationQuery: { structuredQuery: structuredQuery(prefix + name, filters), aggregations: [{ count: {}, alias: "count" }] } }
            });
            const rows = Array.isArray(result) ? result : [result];
            return Number(rows[0]?.result?.aggregateFields?.count?.integerValue || 0);
        },
        async incr(name, id, deltas) {
            await runOneDocumentTransaction(name, id, snapshot => {
                const current = snapshot ? decodeFields(snapshot.fields || {}) : {};
                const patch = Object.fromEntries(Object.entries(deltas).map(([field, delta]) => [field, Number(current[field] || 0) + delta]));
                return { writes: [updateWrite(name, id, patch, { mask: true })], result: undefined };
            });
        },
        async consumeRateLimit(id, limit, windowMs) {
            return runOneDocumentTransaction("rate_limits", id, snapshot => {
                const now = Date.now();
                const data = snapshot ? decodeFields(snapshot.fields || {}) : {};
                const windowStart = Number(data.windowStart || 0);
                const active = windowStart > 0 && now - windowStart < windowMs;
                const count = active ? Number(data.count || 0) : 0;
                if (count >= limit) return { writes: [], result: false };
                return {
                    writes: [updateWrite("rate_limits", id, { windowStart: active ? windowStart : now, count: count + 1, updatedAt: now })],
                    result: true
                };
            });
        },
        async lookupReplay(key) {
            const doc = await read("references", key);
            return doc ? decodeFields(doc.fields || {}) : null;
        },
        async claimReplay(key, value) {
            try {
                return await runOneDocumentTransaction("references", key, snapshot => snapshot
                    ? { writes: [], result: { created: false, existing: decodeFields(snapshot.fields || {}) } }
                    : { writes: [updateWrite("references", key, value, { exists: false })], result: { created: true, existing: null } });
            } catch (error) {
                if (error.httpStatus === 409) {
                    const existing = await this.lookupReplay(key);
                    if (existing) return { created: false, existing };
                }
                throw error;
            }
        },
        async adjust(name, id, field, delta, opts = {}) {
            return runOneDocumentTransaction(name, id, snapshot => {
                if (!snapshot) throw Object.assign(new Error("not-found"), { code: "not-found" });
                const currentData = decodeFields(snapshot.fields || {});
                const current = Number(currentData[field] || 0);
                const next = current + delta;
                if (next < (opts.min ?? 0)) throw Object.assign(new Error("insufficient"), { code: "insufficient", available: current });
                return { writes: [updateWrite(name, id, { [field]: next }, { mask: true })], result: next };
            });
        }
    };
}

module.exports = { firestoreRestBackend };
