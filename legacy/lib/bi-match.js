"use strict";

function normalizeBI(value) {
    return String(value || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function normalizeName(value) {
    return String(value || "")
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/[’‘`´]/g, "'")
        .replace(/[^a-z0-9]+/g, "")
        .trim();
}

function trigrams(value) {
    const normalized = normalizeBI(value);
    const out = new Set();
    for (let index = 0; index <= normalized.length - 3; index++) out.add(normalized.slice(index, index + 3));
    return [...out];
}

function levenshtein(left, right, ceiling = Infinity) {
    const a = String(left || ""), b = String(right || "");
    if (a === b) return 0;
    if (Math.abs(a.length - b.length) > ceiling) return ceiling + 1;
    if (!a.length) return b.length;
    if (!b.length) return a.length;
    let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
    for (let row = 1; row <= a.length; row++) {
        const current = [row];
        let minimum = row;
        for (let column = 1; column <= b.length; column++) {
            current[column] = Math.min(
                previous[column] + 1,
                current[column - 1] + 1,
                previous[column - 1] + (a[row - 1] === b[column - 1] ? 0 : 1)
            );
            minimum = Math.min(minimum, current[column]);
        }
        if (minimum > ceiling) return ceiling + 1;
        previous = current;
    }
    return previous[b.length];
}

function similarity(left, right) {
    const length = Math.max(left.length, right.length);
    return length ? 1 - levenshtein(left, right) / length : 1;
}

function scoreCandidate(extracted, student) {
    const extractedBI = normalizeBI(extracted.numero_bi || extracted.bi);
    const studentBI = normalizeBI(student.biKey || student.bi);
    const maxLength = Math.max(extractedBI.length, studentBI.length);
    const maxDistance = maxLength > 24 ? 2 : 1;
    const distance = levenshtein(extractedBI, studentBI, maxDistance);
    const biSimilarity = maxLength ? 1 - distance / maxLength : 0;
    if (distance > maxDistance || biSimilarity < (maxLength <= 7 ? 0.78 : 0.86)) return null;

    const inputName = normalizeName(extracted.nome_aluno || extracted.name);
    const storedName = normalizeName(student.name);
    const nameSimilarity = inputName && storedName ? similarity(inputName, storedName) : 0;
    return {
        name: String(student.name || ""),
        bi: String(student.bi || student.biKey || ""),
        score: Math.round((biSimilarity * 0.85 + nameSimilarity * 0.15) * 100),
        biDistance: distance,
        biSimilarity,
        nameSimilarity
    };
}

module.exports = { normalizeBI, normalizeName, trigrams, levenshtein, scoreCandidate };
