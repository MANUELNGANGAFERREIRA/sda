"use strict";
const API_KEY = process.env.GEMINI_API_KEY;
const GROQ_API_KEY = process.env.GROQ_API_KEY;
const PREFERRED_MODEL = process.env.GEMINI_MODEL || "gemini-3.8-flash";
const GROQ_MODEL = process.env.GROQ_MODEL || "qwen/qwen3.8-27b";
const MAX_IMAGES = 1;
const MAX_TOTAL_BASE64_CHARS = 18 * 1024 * 1024;
const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta";
const GROQ_BASE = "https://api.groq.com/openai/v1";
let modelCache = { expiresAt: 0, names: [] };
const prompt = `Analisa a fotografia de uma pauta de exames de condução. Extrai
os dados gerais do exame e TODOS os alunos visíveis, uma entrada por linha.
Do cabeçalho, lê: a data indicada em "PAUTA REFERENTE AO DIA", o local indicado
em "Local:" e a hora indicada em "Horário:". Converte a data DD.MM.YYYY ou
DD/MM/YYYY para YYYY-MM-DD. Converte horas como 12H00 para 12:00. Se algum
desses dados não estiver legível, devolve uma string vazia para esse campo.
Para cada aluno extrai o nome completo, o número do BI e o nome da escola de
conducção (autoescola/viação) indicado nessa mesma linha ou coluna "Escola"; se
não houver escola legível nessa linha, devolve "" em escola. Ignora número da
pauta, classe, provas, resultados, cabeçalhos, assinaturas e carimbos.
Lê da esquerda para a direita e de cima para baixo, mantendo a ordem das linhas.
Preserva nomes, acentos, letras e zeros iniciais do BI; remove apenas espaços
extra. Não confundas o BI com o número de ordem ou de processo. Não inventes nem
completes caracteres ilegíveis. Omite uma linha se o nome ou BI não puder ser
lido com confiança. Não repitas nomes completos duplicados: compara sem distinção
de maiúsculas, acentos e espaços e conserva apenas a primeira ocorrência.
Devolve exclusivamente JSON neste formato:
{"data_exame":"2025-09-30","local_exame":"Local","hora_exame":"12:00","alunos":[{"nome_aluno":"Nome completo","numero_bi":"BI","escola":"Nome da escola"}]}
Se não houver nenhuma linha legível, devolve {"data_exame":"","local_exame":"","hora_exame":"","alunos":[]}.`;

async function listModels() {
    if (modelCache.expiresAt > Date.now() && modelCache.names.length) {
        return modelCache.names;
    }
    const response = await fetch(`${GEMINI_BASE}/models?pageSize=1000`, {
        headers: { "x-goog-api-key": API_KEY }
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
        const error = new Error(payload.error?.message || "Não foi possível consultar models.list.");
        error.status = response.status;
        throw error;
    }
    const names = (payload.models || [])
        .filter(model => (model.supportedGenerationMethods || []).includes("generateContent"))
        .map(model => model.name.replace(/^models\//, ""));
    if (!names.length) throw new Error("models.list não devolveu modelos com generateContent.");
    modelCache = { expiresAt: Date.now() + 5 * 60 * 1000, names };
    return names;
}

function chooseModel(names) {
    if (names.includes(PREFERRED_MODEL)) return PREFERRED_MODEL;
    // Fall back only to a vision-capable Gemini Flash model returned by models.list.
    const compatible = names.filter(name => /^gemini-.*flash/i.test(name));
    if (compatible.length) return compatible.sort((a, b) => a.localeCompare(b))[0];
    throw new Error("A chave não tem acesso a um modelo Gemini Flash compatível com generateContent.");
}

function getModelFallbacks(names) {
    const preferred = chooseModel(names);
    const priority = [
        preferred,
        "gemini-3.8-flash",
        "gemini-3.7-flash",
        "gemini-3.6-flash",
        "gemini-3.5-flash",
        "gemini-flash-latest"
    ];
    return [...new Set(priority)].filter(name => names.includes(name));
}

async function extract(body) {
    const images = body?.images;
    const allowedTypes = new Set(["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"]);
    if (!Array.isArray(images) || images.length !== MAX_IMAGES) {
        const error = new Error("Envia uma fotografia por processamento.");
        error.status = 400;
        throw error;
    }

    let totalBase64Chars = 0;
    for (const image of images) {
        if (!allowedTypes.has(image?.mimeType) || typeof image?.data !== "string" ||
            !image.data.length || image.data.length > 14 * 1024 * 1024) {
            const error = new Error("Uma imagem é inválida, não suportada ou demasiado grande.");
            error.status = 400;
            throw error;
        }
        if (!/^[A-Za-z0-9+/]*={0,2}$/.test(image.data)) {
            const error = new Error("Uma imagem não está codificada em Base64 válido.");
            error.status = 400;
            throw error;
        }
        totalBase64Chars += image.data.length;
    }
    if (totalBase64Chars > MAX_TOTAL_BASE64_CHARS) {
        const error = new Error("O conjunto de imagens excede o limite total permitido. Reduz o tamanho ou envia menos imagens.");
        error.status = 413;
        throw error;
    }

    const models = getModelFallbacks(await listModels());
    let lastError;
    for (const model of models) {
        let response;
        try {
            response = await fetch(`${GEMINI_BASE}/models/${encodeURIComponent(model)}:generateContent`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "x-goog-api-key": API_KEY
                },
                body: JSON.stringify({
                    contents: [{
                        role: "user",
                        parts: [
                            { text: prompt },
                            ...images.map(image => ({
                                inlineData: {
                                    mimeType: image.mimeType,
                                    data: image.data
                                }
                            }))
                        ]
                    }],
                    generationConfig: {
                        temperature: 0.1,
                        responseMimeType: "application/json",
                        responseSchema: {
                            type: "OBJECT",
                            properties: {
                                data_exame: { type: "STRING" },
                                local_exame: { type: "STRING" },
                                hora_exame: { type: "STRING" },
                                alunos: {
                                    type: "ARRAY",
                                    items: {
                                        type: "OBJECT",
                                        properties: {
                                            nome_aluno: { type: "STRING" },
                                            numero_bi: { type: "STRING" },
                                            escola: { type: "STRING" }
                                        },
                                        required: ["nome_aluno", "numero_bi"]
                                    }
                                }
                            },
                            required: ["data_exame", "local_exame", "hora_exame", "alunos"]
                        }
                    }
                }),
                signal: AbortSignal.timeout(60000)
            });
        } catch (cause) {
            lastError = new Error(`Falha de ligação ao Gemini (${model}): ${cause.message}`);
            lastError.status = 502;
            continue;
        }

        const payload = await response.json().catch(() => ({}));
        if (!response.ok) {
            const message = payload.error?.message || `Gemini devolveu HTTP ${response.status}.`;
            lastError = new Error(`${model}: ${message}`);
            lastError.status = response.status === 429 ? 429 : response.status === 503 ? 503 : 502;
            // Overload/rate limits may affect only one model; try the next listed model.
            if (response.status === 429 || response.status === 503) continue;
            throw lastError;
        }

        const candidate = payload.candidates?.[0];
        const answer = candidate?.content?.parts?.map(part => part.text || "").join("").trim();
        if (!answer) {
            const reason = candidate?.finishReason ? ` Motivo: ${candidate.finishReason}.` : "";
            throw new Error("Gemini não devolveu texto. A imagem pode estar ilegível ou ter sido bloqueada." + reason);
        }
        try {
            const data = JSON.parse(answer);
            if (!data || !Array.isArray(data.alunos)) {
                throw new Error("Gemini não devolveu a lista de alunos esperada.");
            }
            return { data, model };
        } catch {
            throw new Error(`Gemini (${model}) devolveu dados JSON inválidos ou sem a lista de alunos.`);
        }
    }
    throw lastError || new Error("Não foi possível encontrar um modelo Gemini disponível.");
}

function validateImages(body) {
    const images = body?.images;
    const allowedTypes = new Set(["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"]);
    if (!Array.isArray(images) || images.length !== MAX_IMAGES) {
        const error = new Error("Envia uma fotografia por processamento.");
        error.status = 400;
        throw error;
    }

    let totalBase64Chars = 0;
    for (const image of images) {
        if (!allowedTypes.has(image?.mimeType) || typeof image?.data !== "string" ||
            !image.data.length || image.data.length > 14 * 1024 * 1024) {
            const error = new Error("Uma imagem é inválida, não suportada ou demasiado grande.");
            error.status = 400;
            throw error;
        }
        if (!/^[A-Za-z0-9+/]*={0,2}$/.test(image.data)) {
            const error = new Error("Uma imagem não está codificada em Base64 válido.");
            error.status = 400;
            throw error;
        }
        totalBase64Chars += image.data.length;
    }
    if (totalBase64Chars > MAX_TOTAL_BASE64_CHARS) {
        const error = new Error("O conjunto de imagens excede o limite total permitido. Reduz o tamanho ou envia menos imagens.");
        error.status = 413;
        throw error;
    }
    return images;
}

async function extractWithGroq(body) {
    if (!GROQ_API_KEY) {
        const error = new Error("GROQ_API_KEY não está configurada no servidor.");
        error.status = 503;
        throw error;
    }

    const images = validateImages(body);
    const image = images[0];
    const dataUrl = `data:${image.mimeType};base64,${image.data}`;

    let response;
    try {
        response = await fetch(`${GROQ_BASE}/chat/completions`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${GROQ_API_KEY}`
            },
            body: JSON.stringify({
                model: GROQ_MODEL,
                messages: [{
                    role: "user",
                    content: [
                        { type: "text", text: prompt },
                        {
                            type: "image_url",
                            image_url: { url: dataUrl }
                        }
                    ]
                }],
                temperature: 0.1,
                response_format: { type: "json_object" }
            }),
            signal: AbortSignal.timeout(60000)
        });
    } catch (cause) {
        const error = new Error(`Falha de ligação ao Groq: ${cause.message}`);
        error.status = 502;
        throw error;
    }

    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
        const message = payload.error?.message || `Groq devolveu HTTP ${response.status}.`;
        const error = new Error(message);
        error.status = response.status === 429 ? 429 : response.status === 503 ? 503 : 502;
        throw error;
    }

    const answer = payload.choices?.[0]?.message?.content?.trim();
    if (!answer) {
        throw new Error("Groq não devolveu texto. A imagem pode estar ilegível.");
    }

    try {
        const data = JSON.parse(answer);
        if (!data || !Array.isArray(data.alunos)) {
            throw new Error("Groq não devolveu a lista de alunos esperada.");
        }
        return { data, model: GROQ_MODEL };
    } catch {
        throw new Error("Groq devolveu dados JSON inválidos ou sem a lista de alunos.");
    }
}

async function extractFromBody(body) { return extract(body); }
async function extractGroqFromBody(body) { return extractWithGroq(body); }
module.exports = { extractFromBody, extractGroqFromBody, hasGeminiKey: () => Boolean(API_KEY), hasGroqKey: () => Boolean(GROQ_API_KEY) };
