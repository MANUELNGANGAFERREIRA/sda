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

async function distributedLimit(req, pathname, sec) {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  const ip = sec.clientIp(req) || 'unknown';
  const authPath = pathname.startsWith('/api/auth/');
  const limit = authPath ? 20 : pathname.includes('/extract') ? 8 : 120;
  const windowSeconds = 60;
  const key = `autopratico:rl:${authPath ? 'auth' : pathname.includes('/extract') ? 'ai' : 'api'}:${ip}`;
  if (url && token) {
    const endpoint = `${url.replace(/\/$/, '')}/pipeline`;
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify([['INCR', key], ['EXPIRE', key, windowSeconds, 'NX'], ['TTL', key]])
    });
    if (!response.ok) throw new Error('Serviço de protecção de pedidos indisponível.');
    const result = await response.json();
    if (result?.some?.(item => item?.error)) throw new Error('Redis rejeitou a operação de rate limit.');
    const count = Number(result?.[0]?.result || 0);
    return count <= limit;
  }
  // Em serverless, um contador em memória não protege entre instâncias. Falhar fechado em produção.
  if (process.env.NODE_ENV === 'production') throw Object.assign(new Error('Configure Upstash Redis para activar a protecção distribuída contra abuso.'), { status: 503 });
  return sec.hit(`platform:${key}`, limit, windowSeconds * 1000);
}

export async function dispatchLegacy(request, pathname) {
  let rawBody;
  try { rawBody = await parseBody(request); }
  catch (error) { return Response.json({ error: error.message }, { status: error.status || 413 }); }

  let runtime;
  try { runtime = getRuntime(); }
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
    if (!(await distributedLimit(req, pathname, runtime.sec))) {
      return Response.json({ error: 'Demasiados pedidos. Aguarde um minuto e tente novamente.' }, { status: 429, headers: { 'Retry-After': '60' } });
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
