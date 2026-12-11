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

// Optimal-string-alignment Damerau–Levenshtein: insertion, deletion,
// substitution and one adjacent transposition each cost one operation.
function levenshtein(left, right, ceiling = Infinity) {
    const a = String(left || ""), b = String(right || "");
    if (a === b) return 0;
    if (Math.abs(a.length - b.length) > ceiling) return ceiling + 1;
    if (!a.length) return b.length;
    if (!b.length) return a.length;
    const matrix = Array.from({ length: a.length + 1 }, () => Array(b.length + 1).fill(0));
    for (let row = 0; row <= a.length; row++) matrix[row][0] = row;
    for (let column = 0; column <= b.length; column++) matrix[0][column] = column;
    for (let row = 1; row <= a.length; row++) {
        for (let column = 1; column <= b.length; column++) {
            const substitution = matrix[row - 1][column - 1] + (a[row - 1] === b[column - 1] ? 0 : 1);
            matrix[row][column] = Math.min(
                matrix[row - 1][column] + 1,
                matrix[row][column - 1] + 1,
                substitution
            );
            if (row > 1 && column > 1 && a[row - 1] === b[column - 2] && a[row - 2] === b[column - 1]) {
                matrix[row][column] = Math.min(matrix[row][column], matrix[row - 2][column - 2] + 1);
            }
        }
    }
    const distance = matrix[a.length][b.length];
    return distance > ceiling ? ceiling + 1 : distance;
}

function similarity(left, right) {
    const length = Math.max(left.length, right.length);
    return length ? 1 - levenshtein(left, right) / length : 1;
}

function scoreCandidate(extracted, student) {
    const extractedBI = normalizeBI(extracted.numero_bi || extracted.bi);
    const studentBI = normalizeBI(student.biKey || student.bi);
    const maxLength = Math.max(extractedBI.length, studentBI.length);
    // Four errors are only appropriate for a normal/long BI. On short IDs the
    // same absolute distance would produce too many unrelated suggestions.
    const maxDistance = maxLength <= 7 ? 1 : maxLength <= 10 ? 2 : maxLength <= 13 ? 3 : 4;
    const distance = levenshtein(extractedBI, studentBI, maxDistance);
    const biSimilarity = maxLength ? 1 - distance / maxLength : 0;
    if (distance > maxDistance || !extractedBI || !studentBI) return null;

    const inputName = normalizeName(extracted.nome_aluno || extracted.name);
    const storedName = normalizeName(student.name);
    const nameSimilarity = inputName && storedName ? similarity(inputName, storedName) : 0;
    return {
        name: String(student.name || ""),
        bi: String(student.bi || student.biKey || ""),
        score: Math.round((1 - distance / (maxDistance + 1)) * 90 + nameSimilarity * 10),
        biDistance: distance,
        biSimilarity: Math.round(biSimilarity * 100),
        confidence: distance === 0 ? "exact" : distance === 1 ? "muito forte" : distance === 2 ? "forte" : "possível",
        nameSimilarity
    };
}

module.exports = { normalizeBI, normalizeName, trigrams, levenshtein, scoreCandidate };
