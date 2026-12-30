/**
 * ai-api/routes.js
 * A "API da IA": endpoints compatíveis com a OpenAI (/v1/models, /v1/chat/completions) e com a
 * Anthropic (/v1/messages) que respondem rodando um agente de terminal do próprio MeuTerminal.
 * Autenticação só pela chave (Authorization: Bearer ... ou x-api-key) - sem sessão, login ou 2FA.
 * Mais as rotas da tela Configurações → API da IA (estas, com a sessão normal do app).
 */
const crypto = require('crypto');
const { runAgent, AgentFailure, PUBLIC_NAMES, FROM_PUBLIC, COMMANDS } = require('./runner');
const { AGENTS } = require('./store');

const REAL_AGENTS = ['claude', 'opencode', 'agy'];
const AGENT_LABELS = { claude: 'Claude Code', opencode: 'OpenCode', agy: 'Antigravity (agy)', aleatorio: 'Aleatório' };
const MAX_MESSAGES = 500;

const estimateTokens = text => Math.max(1, Math.ceil(String(text || '').length / 4));
const shuffle = list => {
    const a = [...list];
    for (let i = a.length - 1; i > 0; i--) {
        const j = crypto.randomInt(i + 1);
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
};

/** Texto de um "content" da OpenAI ou da Anthropic (string ou lista de partes). */
function contentText(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return content == null ? '' : String(content);
    return content.map(p => {
        if (typeof p === 'string') return p;
        if (!p || typeof p !== 'object') return '';
        if (p.type === 'text' || p.type === 'input_text') return p.text || '';
        if (p.type === 'tool_result') return contentText(p.content);
        if (p.type === 'image' || p.type === 'image_url' || p.type === 'input_image') return '[imagem omitida]';
        return '';
    }).filter(Boolean).join('\n');
}

const ROLE_LABEL = { user: 'USUÁRIO', assistant: 'ASSISTENTE', tool: 'FERRAMENTA', function: 'FERRAMENTA' };

/**
 * Conversa -> um prompt só, com papéis claros. Uma única mensagem do usuário vai como está.
 * @param {{role: string, content: any}[]} messages - sem as de sistema
 */
function buildPrompt(messages, { json = false } = {}) {
    const turns = messages.map(m => ({ role: m.role, text: contentText(m.content).trim() })).filter(t => t.text);
    let prompt;
    if (turns.length === 1 && turns[0].role === 'user') prompt = turns[0].text;
    else {
        prompt = 'Conversa até agora (cada mensagem marcada com quem a escreveu):\n\n'
            + turns.map(t => `[${ROLE_LABEL[t.role] || t.role.toUpperCase()}]\n${t.text}`).join('\n\n')
            + '\n\nResponda agora como ASSISTENTE à última mensagem do USUÁRIO. Escreva só a resposta, sem o rótulo [ASSISTENTE].';
    }
    if (json) {
        prompt += '\n\nIMPORTANTE: responda SOMENTE com um objeto JSON válido. Sem markdown, sem ``` e sem nenhum texto antes ou depois do JSON.';
    }
    return prompt;
}

/** O JSON da resposta (aceita cercas ``` e texto em volta), ou null. */
function extractJson(text) {
    const t = String(text || '').trim();
    const tries = [t];
    const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) tries.push(fence[1].trim());
    const a = t.indexOf('{');
    const b = t.lastIndexOf('}');
    if (a !== -1 && b > a) tries.push(t.slice(a, b + 1));
    for (const s of tries) {
        try {
            const v = JSON.parse(s);
            if (v && typeof v === 'object') return JSON.stringify(v);
        } catch { /* próximo */ }
    }
    return null;
}

// ---- erros no formato de cada API ----

const OPENAI_TYPES = { 400: 'invalid_request_error', 401: 'invalid_request_error', 403: 'permission_error', 404: 'invalid_request_error', 429: 'rate_limit_error', 500: 'server_error', 503: 'server_error', 504: 'server_error' };
const OPENAI_CODES = { 401: 'invalid_api_key', 429: 'rate_limit_exceeded' };
const ANTHROPIC_TYPES = { 400: 'invalid_request_error', 401: 'authentication_error', 403: 'permission_error', 404: 'not_found_error', 429: 'rate_limit_error', 500: 'api_error', 503: 'overloaded_error', 504: 'api_error' };

function errorBody(flavor, status, message) {
    if (flavor === 'anthropic') return { type: 'error', error: { type: ANTHROPIC_TYPES[status] || 'api_error', message } };
    return { error: { message, type: OPENAI_TYPES[status] || 'server_error', param: null, code: OPENAI_CODES[status] || null } };
}

class HttpError extends Error {
    constructor(status, message) { super(message); this.status = status; }
}

/**
 * @param {object} o
 * @param {import('express').Express} o.app
 * @param {string} o.basePath
 * @param {import('./store').AiApiStore} o.store
 * @param {() => object} o.env - ambiente dos agentes (sem os segredos do app, com o PATH das pastas do usuário)
 * @param {string} o.home
 * @param {(cmd: string) => string|null} o.which - caminho do comando, ou null
 * @param {Record<string, {status: (id?: string|null) => Promise<{loggedIn: boolean}>|{loggedIn:boolean}}>} o.accounts
 * @param {(fn: Function) => Function} o.adminRoute - rotas da tela (sessão do app já verificada antes)
 * @param {{ isLockedOut: Function, record: Function, reset: Function }} o.limiter - tentativas de chave errada por IP
 * @param {object} [o.limits]
 * @param {(...a: any[]) => void} [o.log]
 */
function registerAiApi({ app, basePath, store, env, home, which, accounts, adminRoute, limiter, limits = {}, log = () => {}, runImpl = runAgent }) {
    const TIMEOUT_MS = limits.timeoutMs || 5 * 60 * 1000;
    const MAX_PER_KEY = limits.perKey || 2;
    const MAX_GLOBAL = limits.global || 4;
    const running = { total: 0, perKey: new Map() };

    // ---- quais agentes estão prontos (instalados e com login), em cache por 60 s ----
    let availability = { at: 0, value: null, pending: null };
    async function availableAgents(force = false) {
        if (!force && availability.value && Date.now() - availability.at < 60000) return availability.value;
        availability.pending ||= (async () => {
            const out = {};
            await Promise.all(REAL_AGENTS.map(async id => {
                const file = which(COMMANDS[id]);
                if (!file) { out[id] = { installed: false, loggedIn: false }; return; }
                let loggedIn = false;
                try { loggedIn = !!(await accounts[id]?.status(null))?.loggedIn; } catch { /* sem login */ }
                out[id] = { installed: true, loggedIn };
            }));
            availability = { at: Date.now(), value: out, pending: null };
            return out;
        })().finally(() => { availability.pending = null; });
        return availability.pending;
    }
    const readyList = av => REAL_AGENTS.filter(id => av[id]?.installed && av[id]?.loggedIn);

    // ---- autenticação pela chave ----
    function authenticate(req, flavor) {
        const ip = req.ip;
        if (limiter.isLockedOut(ip)) throw new HttpError(429, 'Muitas tentativas com chave inválida. Tente mais tarde.');
        const auth = String(req.headers.authorization || '');
        const secret = (auth.match(/^Bearer\s+(.+)$/i)?.[1] || req.headers['x-api-key'] || '').toString().trim();
        if (!secret) throw new HttpError(401, flavor === 'anthropic' ? 'Falta a chave: envie o cabeçalho x-api-key.' : 'Falta a chave: envie Authorization: Bearer <chave>.');
        const key = store.verify(secret);
        if (!key) {
            limiter.record(ip);
            throw new HttpError(401, 'Chave de API inválida ou revogada.');
        }
        limiter.reset(ip);
        return key;
    }

    const handler = (flavor, fn) => async (req, res) => {
        try {
            await fn(req, res);
        } catch (e) {
            const status = e instanceof HttpError ? e.status : 500;
            if (status >= 500) log(`API da IA: ${e.stack || e.message}`);
            if (res.headersSent) { try { res.end(); } catch { /* fechada */ } return; }
            res.status(status).json(errorBody(flavor, status, e.message || 'Erro interno.'));
        }
    };

    /** A ordem dos agentes a tentar para esta chave (e o "model" pedido, quando a chave é aleatória). */
    async function agentOrder(key, requestedModel) {
        const av = await availableAgents();
        const ready = readyList(av);
        if (key.agent !== 'aleatorio') {
            if (!av[key.agent]?.installed) throw new HttpError(503, `${AGENT_LABELS[key.agent]} não está instalado no servidor.`);
            return [key.agent]; // sem login, o próprio agente explica o erro
        }
        const wanted = FROM_PUBLIC[String(requestedModel || '').toLowerCase()];
        if (wanted && ready.includes(wanted)) return [wanted];
        if (!ready.length) throw new HttpError(503, 'Nenhum agente instalado e com login no servidor (claude, opencode ou agy).');
        return shuffle(ready);
    }

    /**
     * Roda a chamada com controle de concorrência, cancelamento e o "aleatório" (próximo agente se
     * um falhar antes de escrever qualquer coisa). onStart(agent) é chamado antes do primeiro texto.
     */
    async function execute({ key, req, res, prompt, system, requestedModel, json, stream, onStart, onDelta }) {
        const mine = running.perKey.get(key.id) || 0;
        if (mine >= MAX_PER_KEY) throw new HttpError(429, `Limite de ${MAX_PER_KEY} chamadas ao mesmo tempo para esta chave.`);
        if (running.total >= MAX_GLOBAL) throw new HttpError(429, `O servidor já está com ${MAX_GLOBAL} chamadas de IA em andamento. Tente de novo em instantes.`);
        const order = await agentOrder(key, requestedModel);
        running.total += 1;
        running.perKey.set(key.id, mine + 1);
        const controller = new AbortController();
        const onClose = () => { if (!res.writableEnded) controller.abort(); };
        res.on('close', onClose);
        const failures = [];
        try {
            for (const agent of order) {
                if (controller.signal.aborted) break;
                let started = false;
                try {
                    const result = await runImpl({
                        agent, prompt, system, model: key.agent === 'aleatorio' ? '' : key.model, cwd: key.cwd, allowTools: key.allowTools,
                        env: env(), home, timeoutMs: TIMEOUT_MS, signal: controller.signal,
                        // JSON: só depois de validar; texto: em pedaços, se for stream
                        onDelta: stream && !json ? t => { if (!started) { started = true; onStart(agent); } onDelta(t); } : undefined,
                    });
                    let text = result.text;
                    if (json) {
                        const parsed = extractJson(text);
                        if (!parsed) throw new AgentFailure('A resposta do agente não é um JSON válido.', { kind: 'json', agent });
                        text = parsed;
                    }
                    return { ...result, text, agent, started, failures };
                } catch (e) {
                    const failure = e instanceof AgentFailure ? e : new AgentFailure(e.message, { agent });
                    failures.push({ agent, kind: failure.kind, message: failure.message });
                    log(`API da IA: ${agent} falhou (${failure.kind}): ${failure.message}`);
                    // Já escreveu para o cliente, ou cancelado: não dá para trocar de agente
                    if (started || failure.kind === 'cancelado') throw Object.assign(failure, { started });
                }
            }
            const last = failures[failures.length - 1];
            const all = failures.map(f => `${PUBLIC_NAMES[f.agent]}: ${f.message}`).join(' | ');
            const err = new AgentFailure(order.length > 1 ? `Nenhum agente conseguiu responder. ${all}` : (last?.message || 'Cancelado.'), { kind: last?.kind || 'cancelado', agent: last?.agent });
            throw err;
        } finally {
            running.total -= 1;
            const n = (running.perKey.get(key.id) || 1) - 1;
            if (n > 0) running.perKey.set(key.id, n); else running.perKey.delete(key.id);
            res.off('close', onClose);
        }
    }

    const statusOf = e => (e.kind === 'limite' ? 429 : e.kind === 'tempo' ? 504 : 500);

    function logCall({ key, endpoint, stream, startedAt, agent, error, usage }) {
        try {
            store.touch(key.id);
            store.log({
                keyId: key.id, endpoint, stream, agent: agent || null, durationMs: Date.now() - startedAt,
                status: error ? (error.kind === 'cancelado' ? 'cancelado' : 'erro') : 'ok', error: error?.message || null,
                tokensIn: usage?.input ?? null, tokensOut: usage?.output ?? null,
            });
        } catch (e) { log(`API da IA (registro): ${e.message}`); }
    }

    const sseHeaders = (res, agent) => {
        res.status(200).set({
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
            'x-meuterminal-agente': PUBLIC_NAMES[agent] || agent,
        });
        res.flushHeaders?.();
    };

    // ---- GET /v1/models ----
    const listModels = flavor => handler(flavor, async (req, res) => {
        authenticate(req, flavor);
        const ready = readyList(await availableAgents());
        const ids = [...ready.map(id => PUBLIC_NAMES[id]), ...(ready.length ? ['aleatorio'] : [])];
        if (flavor === 'anthropic' && req.headers['anthropic-version']) {
            return res.json({ data: ids.map(id => ({ type: 'model', id, display_name: id, created_at: '2026-01-01T00:00:00Z' })), has_more: false, first_id: ids[0] || null, last_id: ids[ids.length - 1] || null });
        }
        res.json({ object: 'list', data: ids.map(id => ({ id, object: 'model', created: 1767225600, owned_by: 'meuterminal' })) });
    });
    app.get(basePath + '/v1/models', (req, res, next) => listModels(req.headers['anthropic-version'] ? 'anthropic' : 'openai')(req, res, next));

    // ---- POST /v1/chat/completions (OpenAI) ----
    app.post(basePath + '/v1/chat/completions', handler('openai', async (req, res) => {
        const key = authenticate(req, 'openai');
        const body = req.body || {};
        if (!Array.isArray(body.messages) || !body.messages.length) throw new HttpError(400, '"messages" precisa ser uma lista com ao menos uma mensagem.');
        if (body.messages.length > MAX_MESSAGES) throw new HttpError(400, `No máximo ${MAX_MESSAGES} mensagens.`);
        const system = body.messages.filter(m => m && (m.role === 'system' || m.role === 'developer')).map(m => contentText(m.content).trim()).filter(Boolean).join('\n\n');
        const rest = body.messages.filter(m => m && m.role !== 'system' && m.role !== 'developer');
        if (!rest.some(m => m.role === 'user')) throw new HttpError(400, 'Falta uma mensagem com role "user".');
        const json = ['json_object', 'json_schema'].includes(body.response_format?.type);
        const schemaHint = body.response_format?.type === 'json_schema' && body.response_format.json_schema?.schema
            ? `\n\nO JSON deve seguir este schema:\n${JSON.stringify(body.response_format.json_schema.schema)}` : '';
        const prompt = buildPrompt(rest, { json }) + schemaHint;
        const stream = !!body.stream;
        const id = `chatcmpl-${crypto.randomBytes(12).toString('hex')}`;
        const created = Math.floor(Date.now() / 1000);
        const startedAt = Date.now();
        let agentUsed = null;
        const chunk = (model, delta, finish = null, extra = {}) => `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, system_fingerprint: null, choices: [{ index: 0, delta, logprobs: null, finish_reason: finish }], ...extra })}\n\n`;
        try {
            const result = await execute({
                key, req, res, prompt, system, requestedModel: body.model, json, stream,
                onStart: agent => { agentUsed = agent; sseHeaders(res, agent); res.write(chunk(PUBLIC_NAMES[agent], { role: 'assistant', content: '' })); },
                onDelta: t => res.write(chunk(PUBLIC_NAMES[agentUsed], { content: t })),
            });
            agentUsed = result.agent;
            const model = PUBLIC_NAMES[result.agent];
            const usage = result.usage || { input: estimateTokens(system + prompt), output: estimateTokens(result.text) };
            const openaiUsage = { prompt_tokens: usage.input, completion_tokens: usage.output, total_tokens: usage.input + usage.output };
            logCall({ key, endpoint: 'chat/completions', stream, startedAt, agent: result.agent, usage });
            if (stream) {
                if (!result.started) {
                    sseHeaders(res, result.agent);
                    res.write(chunk(model, { role: 'assistant', content: '' }));
                    res.write(chunk(model, { content: result.text }));
                }
                res.write(chunk(model, {}, 'stop'));
                if (body.stream_options?.include_usage) res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [], usage: openaiUsage })}\n\n`);
                res.write('data: [DONE]\n\n');
                return res.end();
            }
            res.set('x-meuterminal-agente', model).json({
                id, object: 'chat.completion', created, model, system_fingerprint: null,
                choices: [{ index: 0, message: { role: 'assistant', content: result.text, refusal: null }, logprobs: null, finish_reason: 'stop' }],
                usage: openaiUsage,
            });
        } catch (e) {
            if (!(e instanceof AgentFailure)) throw e;
            logCall({ key, endpoint: 'chat/completions', stream, startedAt, agent: e.agent || agentUsed, error: e });
            if (e.kind === 'cancelado') return res.end?.();
            if (res.headersSent) {
                res.write(`data: ${JSON.stringify(errorBody('openai', statusOf(e), e.message))}\n\n`);
                return res.end();
            }
            throw new HttpError(statusOf(e), e.message);
        }
    }));

    // ---- POST /v1/messages (Anthropic) ----
    app.post(basePath + '/v1/messages', handler('anthropic', async (req, res) => {
        const key = authenticate(req, 'anthropic');
        const body = req.body || {};
        if (!Array.isArray(body.messages) || !body.messages.length) throw new HttpError(400, 'messages: precisa ser uma lista com ao menos uma mensagem.');
        if (body.messages.length > MAX_MESSAGES) throw new HttpError(400, `No máximo ${MAX_MESSAGES} mensagens.`);
        if (!body.messages.some(m => m && m.role === 'user')) throw new HttpError(400, 'Falta uma mensagem com role "user".');
        const system = contentText(body.system).trim();
        const prompt = buildPrompt(body.messages.filter(m => m && (m.role === 'user' || m.role === 'assistant')));
        const stream = !!body.stream;
        const id = `msg_${crypto.randomBytes(12).toString('hex')}`;
        const startedAt = Date.now();
        let agentUsed = null;
        const event = (name, data) => `event: ${name}\ndata: ${JSON.stringify({ type: name, ...data })}\n\n`;
        const inputEstimate = estimateTokens(system + prompt);
        const startStream = agent => {
            sseHeaders(res, agent);
            res.write(event('message_start', { message: { id, type: 'message', role: 'assistant', model: PUBLIC_NAMES[agent], content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: inputEstimate, output_tokens: 1 } } }));
            res.write(event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }));
            res.write(event('ping', {}));
        };
        const textDelta = t => event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: t } });
        try {
            const result = await execute({
                key, req, res, prompt, system, requestedModel: body.model, json: false, stream,
                onStart: agent => { agentUsed = agent; startStream(agent); },
                onDelta: t => res.write(textDelta(t)),
            });
            const model = PUBLIC_NAMES[result.agent];
            const usage = result.usage || { input: inputEstimate, output: estimateTokens(result.text) };
            logCall({ key, endpoint: 'messages', stream, startedAt, agent: result.agent, usage });
            if (stream) {
                if (!result.started) { startStream(result.agent); res.write(textDelta(result.text)); }
                res.write(event('content_block_stop', { index: 0 }));
                res.write(event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: usage.output } }));
                res.write(event('message_stop', {}));
                return res.end();
            }
            res.set('x-meuterminal-agente', model).json({
                id, type: 'message', role: 'assistant', model,
                content: [{ type: 'text', text: result.text }],
                stop_reason: 'end_turn', stop_sequence: null,
                usage: { input_tokens: usage.input, output_tokens: usage.output },
            });
        } catch (e) {
            if (!(e instanceof AgentFailure)) throw e;
            logCall({ key, endpoint: 'messages', stream, startedAt, agent: e.agent || agentUsed, error: e });
            if (e.kind === 'cancelado') return res.end?.();
            if (res.headersSent) {
                res.write(`event: error\ndata: ${JSON.stringify(errorBody('anthropic', statusOf(e), e.message))}\n\n`);
                return res.end();
            }
            throw new HttpError(statusOf(e), e.message);
        }
    }));

    // Qualquer outro /v1/...: 404 no formato da OpenAI (em vez da página de login)
    app.all(basePath + '/v1/*splat', (req, res) => res.status(404).json(errorBody('openai', 404, `Rota não encontrada: ${req.method} ${req.path}`)));

    // ---- tela Configurações → API da IA (sessão do app) ----
    app.get(basePath + '/api/ia-api/keys', adminRoute(async (req, res) => res.json(store.list())));
    app.get(basePath + '/api/ia-api/agents', adminRoute(async (req, res) => {
        const av = await availableAgents(req.query.refresh === '1');
        res.json({ limits: { timeoutSec: Math.round(TIMEOUT_MS / 1000), perKey: MAX_PER_KEY, global: MAX_GLOBAL }, agents: AGENTS.map(id => ({ id, label: AGENT_LABELS[id], model: id === 'aleatorio' ? 'aleatorio' : PUBLIC_NAMES[id], ...(av[id] || { installed: readyList(av).length > 0, loggedIn: readyList(av).length > 0 }) })) });
    }));
    app.post(basePath + '/api/ia-api/keys', adminRoute(async (req, res) => {
        const b = req.body || {};
        const { key, secret } = store.create({ name: b.name, agent: b.agent, model: b.model, cwd: b.cwd, allowTools: !!b.allowTools });
        res.status(201).json({ ...key, secret });
    }));
    /** A chave ativa da rota, ou responde o erro. */
    const activeKey = req => {
        const key = store.get(req.params.id);
        if (!key) throw new HttpError(404, 'Chave não encontrada.');
        if (key.revoked) throw new HttpError(400, 'Esta chave foi revogada.');
        return key;
    };
    app.patch(basePath + '/api/ia-api/keys/:id', adminRoute(async (req, res) => {
        const b = req.body || {};
        const key = activeKey(req);
        res.json(store.update(key.id, { name: b.name, agent: b.agent, model: b.model, cwd: b.cwd, allowTools: b.allowTools }));
    }));
    app.post(basePath + '/api/ia-api/keys/:id/rotate', adminRoute(async (req, res) => {
        const { key, secret } = store.rotate(activeKey(req).id);
        res.json({ ...key, secret });
    }));
    // "Testar": roda a chave pela própria tela, sem precisar do segredo (que não fica guardado)
    app.post(basePath + '/api/ia-api/keys/:id/test', adminRoute(async (req, res) => {
        const key = activeKey(req);
        const prompt = String(req.body?.prompt || '').trim().slice(0, 4000) || 'Responda apenas: ok';
        const startedAt = Date.now();
        try {
            const r = await execute({ key, req, res, prompt, system: '', requestedModel: '', json: false, stream: false });
            logCall({ key, endpoint: 'teste', stream: false, startedAt, agent: r.agent, usage: r.usage });
            res.json({ ok: true, text: r.text, agent: PUBLIC_NAMES[r.agent], durationMs: Date.now() - startedAt });
        } catch (e) {
            if (e instanceof AgentFailure) logCall({ key, endpoint: 'teste', stream: false, startedAt, agent: e.agent, error: e });
            else if (!(e instanceof HttpError)) throw e;
            if (!res.writableEnded && !res.destroyed) res.json({ ok: false, error: e.message, durationMs: Date.now() - startedAt });
        }
    }));
    app.delete(basePath + '/api/ia-api/keys/:id', adminRoute(async (req, res) => {
        const key = store.get(req.params.id);
        if (!key) return res.status(404).json({ error: 'Chave não encontrada.' });
        if (key.revoked) store.remove(key.id); else store.revoke(key.id);
        res.json({ ok: true, removed: key.revoked });
    }));
    app.get(basePath + '/api/ia-api/keys/:id/log', adminRoute(async (req, res) => {
        if (!store.get(req.params.id)) return res.status(404).json({ error: 'Chave não encontrada.' });
        res.json(store.recentLog(req.params.id, req.query.limit));
    }));

    return { availableAgents, running };
}

module.exports = { registerAiApi, buildPrompt, extractJson, contentText, errorBody };
