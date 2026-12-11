"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const createSchoolData = require("../lib/schooldata");
const { trigrams } = require("../lib/bi-match");

function makeStudent(id, schoolId, name, bi, linkStatus = "ativo") {
    return { id, schoolId, name, bi, biKey: bi, biNgrams: trigrams(bi), linkStatus, email: `${id}@private.test`, passwordHash: "never-return-this" };
}

function harness(students, sessionSchool = { id: "school-A", name: "Escola A" }) {
    const queries = [];
    const store = {
        async query(collection, filters, options = {}) {
            queries.push({ collection, filters, options });
            let rows = students.filter(student => collection === "students");
            for (const [field, op, value] of filters) {
                if (op === "==") rows = rows.filter(row => row[field] === value);
                else if (op === "in") rows = rows.filter(row => value.includes(row[field]));
                else if (op === "array-contains-any") rows = rows.filter(row => (row[field] || []).some(item => value.includes(item)));
            }
            return options.limit ? rows.slice(0, options.limit) : rows;
        }
    };
    const auth = { async getSchool() { return sessionSchool; } };
    const schoolData = createSchoolData(store, auth, {});
    return { queries, async post(body) {
        let response;
        const handled = await schoolData.handle(
            { method: "POST" },
            { writeHead(status) { response = { status }; }, end(text) { response.body = JSON.parse(text); } },
            "/api/school/verify-bis",
            { readJson: async () => body, sendJson(res, status, value) { res.writeHead(status); res.end(JSON.stringify(value)); } }
        );
        return { ...response, handled };
    } };
}

test("exact match searches only active students of the authenticated school and returns minimal data", async () => {
    const { queries, post } = harness([
        makeStudent("same-school", "school-A", "Amélia José", "005123456LA042"),
        makeStudent("other-school", "school-B", "Amélia José", "005123456LA042"),
        makeStudent("pending", "school-A", "Amélia José", "005123456LA042", "pendente")
    ]);
    const response = await post({ schoolId: "school-B", rows: [{ id: "row-1", name: "Amelia Jose", bi: "005123456LA042" }] });
    assert.equal(response.status, 200);
    assert.equal(response.body.results[0].status, "exact");
    const serialized = JSON.stringify(response.body);
    assert.ok(!serialized.includes("private.test"));
    assert.ok(!serialized.includes("never-return-this"));
    assert.ok(queries.every(query => query.filters.some(([field, , value]) => field === "schoolId" && value === "school-A")));
    assert.ok(queries.every(query => query.filters.some(([field, , value]) => field === "linkStatus" && value === "ativo")));
});

test("approximate BI returns an explicit candidate; close ties return multiple candidates", async () => {
    const input = "005123456LA048";
    const { post } = harness([
        makeStudent("candidate-1", "school-A", "Amélia José", "005123456LA042"),
        makeStudent("candidate-2", "school-A", "Amélia José", "005123456LA049")
    ]);
    const response = await post({ rows: [{ id: "row-1", name: "Amelia Jose", bi: input }] });
    const result = response.body.results[0];
    assert.equal(result.status, "ambiguous");
    assert.equal(result.matches.length, 2);
    assert.ok(result.matches.every(candidate => candidate.bi !== input));
});

test("BI de conta antiga sem biNgrams é recuperado por consulta limitada à escola", async () => {
    const oldAccount = makeStudent("legacy-account", "school-A", "Manuel Nganga Ferreira", "008991836KS045");
    delete oldAccount.biNgrams;
    const otherSchool = makeStudent("other-account", "school-B", "Manuel Nganga Ferreira", "008991836KS045");
    delete otherSchool.biNgrams;
    const { queries, post } = harness([oldAccount, otherSchool]);
    const response = await post({ rows: [{ id: "row-legacy", name: "Nome lido com erro", bi: "008991836SK045" }] });
    const suggestion = response.body.results[0];
    assert.equal(suggestion.status, "approximate");
    assert.equal(suggestion.matches[0].name, "Manuel Nganga Ferreira");
    assert.equal(suggestion.matches[0].bi, "008991836KS045");
    assert.equal(suggestion.matches[0].biDistance, 1);
    assert.ok(queries.some(query => query.filters.length === 2 && query.filters.some(([field]) => field === "schoolId")));
    assert.ok(queries.every(query => query.filters.some(([field, , value]) => field === "schoolId" && value === "school-A")));
    assert.ok(queries.every(query => query.options.limit === undefined || query.options.limit <= 601));
});

test("quatro diferenças no BI encontram candidato e devolvem grau de semelhança", async () => {
    const { post } = harness([
        makeStudent("four-diffs", "school-A", "Nome diferente", "008991836KS045")
    ]);
    const response = await post({ rows: [{ id: "row-four-diffs", name: "Nome completamente errado", bi: "008991837KT057" }] });
    const result = response.body.results[0];
    assert.equal(result.status, "approximate");
    assert.equal(result.matches[0].biDistance, 4);
    assert.equal(result.matches[0].biSimilarity, 71);
    assert.equal(result.matches[0].bi, "008991836KS045");
});

test("unmatched BI remains a non-blocking no-match result", async () => {
    const { post } = harness([]);
    const response = await post({ rows: [{ id: "row-1", name: "Pessoa sem conta", bi: "005123456LA042" }] });
    assert.equal(response.status, 200);
    assert.equal(response.body.results[0].status, "none");
});

test("school session is required and input size is bounded", async () => {
    const noSession = await harness([], null).post({ rows: [{ id: "row-1", name: "Aluno", bi: "005123456LA042" }] });
    assert.equal(noSession.status, 401);
    const oversized = await harness([]).post({ rows: Array.from({ length: 201 }, (_, index) => ({ id: `row-${index}`, name: "Aluno", bi: "005123456LA042" })) });
    assert.equal(oversized.status, 400);
});

test("31 exact BI values are queried in two Firestore IN batches, not one read per student", async () => {
    const rows = Array.from({ length: 31 }, (_, index) => {
        const bi = `005123456LA${String(index).padStart(3, "0")}`;
        return { id: `row-${index}`, name: `Aluno ${index}`, bi };
    });
    const students = rows.map((row, index) => makeStudent(`student-${index}`, "school-A", row.name, row.bi));
    const { queries, post } = harness(students);
    const response = await post({ rows });
    assert.equal(response.status, 200);
    assert.equal(queries.length, 2);
    assert.deepEqual(queries.map(query => query.filters.find(([field]) => field === "biKey")[2].length), [30, 1]);
    assert.ok(response.body.results.every(result => result.status === "exact"));
});
