"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { normalizeBI, normalizeName, trigrams, levenshtein, scoreCandidate } = require("../lib/bi-match");

test("normaliza BI sem perder letras nem zeros iniciais", () => {
    assert.equal(normalizeBI(" 005 123-456/la042 "), "005123456LA042");
    assert.equal(normalizeBI("0000123"), "0000123");
});

test("gera trigramas únicos para procurar candidatos aproximados", () => {
    assert.deepEqual(trigrams("001001"), ["001", "010", "100"]);
});

test("Levenshtein reconhece substituição, omissão, adição e caracteres parecidos", () => {
    assert.equal(levenshtein("005123456LA048", "005123456LA042"), 1);
    assert.equal(levenshtein("005123456LA048", "00512356LA048"), 1);
    assert.equal(levenshtein("00512356LA048", "005123456LA048"), 1);
    assert.equal(levenshtein("005123456LA04O", "005123456LA040"), 1);
});

test("BI idênticos têm correspondência exacta e um erro único pode ser sugerido", () => {
    const student = { name: "Manuel António", bi: "005123456LA042", biKey: "005123456LA042" };
    const exact = scoreCandidate({ nome_aluno: "Manuel Antonio", numero_bi: "005123456LA042" }, student);
    assert.equal(exact.biDistance, 0);
    assert.equal(exact.nameSimilarity, 1);
    const approximate = scoreCandidate({ nome_aluno: "Manuel Antonio", numero_bi: "005123456LA048" }, student);
    assert.equal(approximate.biDistance, 1);
    assert.ok(approximate.score > 80);
});

test("comprimentos muito diferentes e BI sem relação não geram sugestão", () => {
    const student = { name: "João Pedro", bi: "005123456LA042", biKey: "005123456LA042" };
    assert.equal(scoreCandidate({ nome_aluno: "Joao Pedro", numero_bi: "005123456LA" }, student), null);
    assert.equal(scoreCandidate({ nome_aluno: "Joao Pedro", numero_bi: "999999999ZZ999" }, student), null);
});

test("normaliza acentos, apóstrofos, hífenes e espaços sem reordenar nomes", () => {
    for (const [left, right] of [
        ["António", "Antonio"], ["João", "Joao"], ["José", "Jose"],
        ["Mário", "Mario"], ["Luís", "Luis"], ["Gonçalves", "Goncalves"],
        ["Áurea", "Aurea"], ["Ana  Maria", "Ana Maria"],
        ["Ana-Maria", "Ana Maria"], ["D'Ávila", "D Avila"]
    ]) assert.equal(normalizeName(left), normalizeName(right), `${left} / ${right}`);
    assert.notEqual(normalizeName("Maria João"), normalizeName("João Maria"));
});

test("nome semelhante nunca compensa um BI distante", () => {
    assert.equal(scoreCandidate(
        { nome_aluno: "João Pedro", numero_bi: "009999999ZZ999" },
        { name: "Joao Pedro", bi: "005123456LA042", biKey: "005123456LA042" }
    ), null);
});
