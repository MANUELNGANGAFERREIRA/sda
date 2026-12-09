import { getRuntime } from './runtime';

const MAX_BODY = 20 * 1024 * 1024;

function createLegacyRequest(request, rawBody) {
  const headers = {};
  request.headers.forEach((value, key) => { headers[key.toLowerCase()] = value; });
  const ip = headers['x-real-ip'] || headers['cf-connecting-ip'] || '';
  const forwarded = headers['x-forwarded-for'];
  const socket = { remoteAddress: ip || (forwarded ? forwarded.split(',')[0].trim() : 'unknown'), encrypted: new URL(request.url).protocol === 'https:' };
  const req = {
    method: request.method,
    url: new URL(request.url).pathname + new URL(request.url).search,
    headers,
    socket,
    on(event, callback) {
      if (event === 'data' && rawBody?.length) queueMicrotask(() => callback(rawBody));
      if (event === 'end') queueMicrotask(() => callback());
      return this;
    }
  };
  return req;
}

function createLegacyResponse() {
  let status = 200;
  let ended = false;
  let body = '';
  const headers = new Headers();
  let setCookies = [];
  return {
    get headersSent() { return ended; },
    getHeader(name) { return String(name).toLowerCase() === 'set-cookie' ? setCookies : headers.get(name); },
    setHeader(name, value) {
      if (String(name).toLowerCase() === 'set-cookie') { setCookies = Array.isArray(value) ? value.map(String) : [String(value)]; return; }
      if (Array.isArray(value)) headers.set(name, value.join(', '));
      else headers.set(name, String(value));
    },
    writeHead(code, values = {}) {
      status = code;
      for (const [key, value] of Object.entries(values)) this.setHeader(key, value);
    },
    end(value = '') { body = value; ended = true; },
    toResponse() {
      const output = body === undefined || body === null ? '' : body;
      const responseHeaders = new Headers(headers);
      for (const cookie of setCookies) responseHeaders.append('Set-Cookie', cookie);
      return new Response(output, { status, headers: responseHeaders });
    }
  };
}

async function parseBody(request) {
  if (['GET', 'HEAD'].includes(request.method)) return Buffer.alloc(0);
  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > MAX_BODY) throw Object.assign(new Error('Pedido demasiado grande.'), { status: 413 });
  const body = Buffer.from(await request.arrayBuffer());
  if (body.length > MAX_BODY) throw Object.assign(new Error('Pedido demasiado grande.'), { status: 413 });
  return body;
}

async function applyRateLimit(req, pathname, runtime, rawBody) {
  const ip = runtime.sec.clientIp(req) || 'unknown';
  let category = '';
  let limit = 0;
  let windowMs = 0;

  if (/^\/api\/auth\/(school|student)\/login$/.test(pathname)) {
    category = 'login'; limit = 30; windowMs = 15 * 60 * 1000;
  } else if (/^\/api\/auth\/(school|student)\/register$/.test(pathname)) {
    category = 'register'; limit = 10; windowMs = 60 * 60 * 1000;
  } else if (pathname === '/api/auth/forgot') {
    category = 'forgot'; limit = 10; windowMs = 60 * 60 * 1000;
  } else if (pathname === '/api/auth/reset' || pathname === '/api/auth/reset-check') {
    category = 'reset'; limit = 15; windowMs = 60 * 60 * 1000;
  } else if (pathname === '/api/gemini/extract' || pathname === '/api/groq/extract') {
    category = 'ocr'; limit = 8; windowMs = 60 * 1000;
  }

  // Operações sensíveis usam o Firestore, que já é a base persistente obrigatória
  // do produto. Se a transação REST estiver indisponível, o limitador local
  // ainda protege esta instância/isolate em vez de bloquear todos os logins.
  const consume = async (key, max, windowMs, label) => {
    try {
      return await runtime.store.consumeRateLimit(key, max, windowMs);
    } catch (error) {
      console.error(`[rate-limit] Firestore indisponível (${label}); aplicado fallback local:`, error);
      return runtime.sec.hit(`rate-fallback:${key}`, max, windowMs);
    }
  };

  if (category) {
    const key = runtime.sec.sha256(`autopratico:rate:${category}:ip:${ip}`);
    const allowedByIp = await consume(key, limit, windowMs, `${category}/ip`);
    if (!allowedByIp) return false;

    // Login e recuperação também recebem um limite partilhado por conta/e-mail,
    // para que alternar de IP ou instância não elimine a protecção por identidade.
    if (category === 'login' || category === 'forgot') {
      let email = '';
      try { email = String(JSON.parse(rawBody.toString('utf8') || '{}').email || '').trim().toLowerCase().slice(0, 254); }
      catch { /* a validação normal do endpoint trata o JSON inválido */ }
      if (email) {
        const emailLimit = category === 'login' ? 8 : 3;
        const emailWindow = category === 'login' ? 15 * 60 * 1000 : 60 * 60 * 1000;
        const emailKey = runtime.sec.sha256(`autopratico:rate:${category}:email:${email}`);
        if (!(await consume(emailKey, emailLimit, emailWindow, `${category}/email`))) return false;
      }
    }
    return true;
  }

  // Limite leve por instância para endpoints comuns; não substitui os limites
  // partilhados aplicados acima nas operações de autenticação e OCR.
  return runtime.sec.hit(`platform:${pathname}:${ip}`, 120, 60 * 1000);
}

export async function dispatchLegacy(request, pathname) {
  let rawBody;
  try { rawBody = await parseBody(request); }
  catch (error) { return Response.json({ error: error.message }, { status: error.status || 413 }); }

  let runtime;
  try { runtime = await getRuntime(); }
  catch (error) {
    console.error('[runtime]', error.message);
    return Response.json({ error: 'O servidor não está configurado correctamente.' }, { status: 503 });
  }

  const req = createLegacyRequest(request, rawBody);
  const res = createLegacyResponse();
  const helpers = {
    readJson: async (_req, maxBytes = MAX_BODY) => {
      if (rawBody.length > maxBytes) throw Object.assign(new Error('Pedido demasiado grande.'), { status: 413 });
      try { return JSON.parse(rawBody.toString('utf8') || '{}'); }
      catch { throw Object.assign(new Error('JSON do pedido inválido.'), { status: 400 }); }
    },
    sendJson: (response, status, value) => {
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      response.end(JSON.stringify(value));
    },
    url: new URL(request.url)
  };

  if (!runtime.sec.sameOrigin(req)) return Response.json({ error: 'Pedido recusado (origem inválida).' }, { status: 403 });
  try {
    let allowed;
    try {
      allowed = await applyRateLimit(req, pathname, runtime, rawBody);
    } catch (error) {
      // The local limiter above is fail-safe for datastore outages. This catch
      // only handles unexpected failures outside consumeRateLimit itself.
      console.error('[rate-limit] Falha inesperada na protecção:', error);
      return Response.json({ error: 'Não foi possível verificar a protecção contra tentativas repetidas.' }, { status: 503 });
    }
    if (!allowed) {
      return Response.json({ error: 'Demasiadas tentativas. Aguarde alguns minutos e tente novamente.' }, { status: 429, headers: { 'Retry-After': '60' } });
    }
    if (pathname === '/api/gemini/extract' || pathname === '/api/groq/extract') {
      if (request.method !== 'POST') return Response.json({ error: 'Método não permitido.' }, { status: 405 });
      if (!(await runtime.billing.requireActiveSchool(req, res, helpers.sendJson))) return res.toResponse();
      const body = await helpers.readJson(req);
      if (pathname === '/api/gemini/extract') {
        if (!runtime.ai.hasGeminiKey()) return Response.json({ error: 'GEMINI_API_KEY não configurada no servidor.' }, { status: 503 });
        const result = await runtime.ai.extractFromBody(body);
        return Response.json(result, { headers: { 'Cache-Control': 'no-store' } });
      }
      if (!runtime.ai.hasGroqKey()) return Response.json({ error: 'GROQ_API_KEY não configurada no servidor.' }, { status: 503 });
      const result = await runtime.ai.extractGroqFromBody(body);
      return Response.json(result, { headers: { 'Cache-Control': 'no-store' } });
    }

    for (const module of [runtime.auth, runtime.ads, runtime.schoolData, runtime.billing]) {
      if (await module.handle(req, res, pathname, helpers) !== false) return res.toResponse();
    }
    return Response.json({ error: 'Não encontrado.' }, { status: 404 });
  } catch (error) {
    console.error('[api]', error);
    return Response.json({ error: error.status ? error.message : 'Erro no servidor.' }, { status: error.status || 500 });
  }
}
