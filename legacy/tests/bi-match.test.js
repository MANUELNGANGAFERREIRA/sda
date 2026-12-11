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

test("Damerau-Levenshtein trata transposições de letras e números como uma diferença", () => {
    assert.equal(levenshtein("008991836KS045", "008991836SK045"), 1);
    assert.equal(levenshtein("008991836KS045", "008991863KS045"), 1);
    assert.equal(levenshtein("123456", "132456"), 1);
});

test("aceita 1, 2, 3 e 4 diferenças para BI normal e classifica a confiança", () => {
    const base = "008991836KS045";
    const examples = [
        ["008991836KS046", 1, "muito forte"],
        ["008991836KT047", 2, "forte"],
        ["008991837KT047", 3, "possível"],
        ["008991837KT057", 4, "possível"]
    ];
    for (const [bi, distance, confidence] of examples) {
        assert.equal(levenshtein(base, bi), distance);
        const matched = scoreCandidate(
            { name: "Nome completamente diferente", bi: base },
            { name: "Manuel Nganga Ferreira", bi, biKey: bi }
        );
        assert.equal(matched.biDistance, distance);
        assert.equal(matched.confidence, confidence);
    }
});

test("exemplo real de transposição KS/SK é candidato, mesmo sem nome coincidente", () => {
    const result = scoreCandidate(
        { name: "Nome lido com erro", bi: "008991836SK045" },
        { name: "Manuel Nganga Ferreira", bi: "008991836KS045", biKey: "008991836KS045" }
    );
    assert.equal(result.biDistance, 1);
    assert.equal(result.confidence, "muito forte");
});

test("distância curta é conservadora e BI longo aceita quatro diferenças", () => {
    assert.equal(scoreCandidate({ name: "Igual", bi: "123456" }, { name: "Igual", bi: "123400" }), null);
    assert.equal(levenshtein("123456", "123400"), 2);
    const base = "12345678901234567890";
    const changed = "92395678901234567801";
    assert.equal(levenshtein(base, changed), 4);
    assert.ok(scoreCandidate({ name: "Outro nome", bi: base }, { name: "Registado", bi: changed }));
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

test("cinco omissões e BI sem relação não geram sugestão", () => {
    const student = { name: "João Pedro", bi: "005123456LA042", biKey: "005123456LA042" };
    assert.equal(scoreCandidate({ nome_aluno: "Joao Pedro", numero_bi: "005123456" }, student), null);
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

test("nome igual reforça a ordenação quando o BI também é próximo", () => {
    const bi = "008991836KS045";
    const extracted = { name: "Manuel Nganga Ferreira", bi: "008991837KT047" };
    const sameName = scoreCandidate(extracted, { name: "Manuel Nganga Ferreira", bi });
    const differentName = scoreCandidate(extracted, { name: "Maria José", bi });
    assert.equal(sameName.biDistance, 3);
    assert.ok(sameName.score > differentName.score);
});

test("omissão e adição são aceites dentro do limite normal", () => {
    const bi = "008991836KS045";
    assert.equal(scoreCandidate({ name: "x", bi: "008991836KS04" }, { name: "y", bi }).biDistance, 1);
    assert.equal(scoreCandidate({ name: "x", bi: "008991836KXS045" }, { name: "y", bi }).biDistance, 1);
});
