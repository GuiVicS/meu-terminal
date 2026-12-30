const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { buildPrompt, extractJson, contentText, errorBody } = require('../scripts/ai-api/routes');
const { runAgent, AgentFailure, invocation, parseClaude } = require('../scripts/ai-api/runner');

const FAKE = path.join(__dirname, 'fixtures', 'ai-api', 'fake-agent.js');

/** PATH com claude/opencode/agy apontando para o agente falso. */
function fakeEnv() {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-ia-bin-'));
    const state = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-ia-state-'));
    for (const n of ['claude', 'opencode', 'agy']) fs.symlinkSync(FAKE, path.join(bin, n));
    return { bin, state, env: { PATH: `${bin}:${process.env.PATH}`, HOME: os.tmpdir(), FAKE_AI_DIR: state } };
}

test('buildPrompt: one user message goes as is; a conversation gets roles', () => {
    assert.equal(buildPrompt([{ role: 'user', content: 'oi' }]), 'oi');
    const p = buildPrompt([{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: [{ type: 'text', text: 'c' }] }]);
    assert.match(p, /\[USUÁRIO\]\na\n\n\[ASSISTENTE\]\nb\n\n\[USUÁRIO\]\nc/);
    assert.match(buildPrompt([{ role: 'user', content: 'x' }], { json: true }), /SOMENTE com um objeto JSON/);
});

test('contentText: OpenAI and Anthropic content parts', () => {
    assert.equal(contentText([{ type: 'text', text: 'a' }, { type: 'image_url', image_url: {} }]), 'a\n[imagem omitida]');
    assert.equal(contentText(null), '');
});

test('extractJson: plain, fenced and surrounded by text', () => {
    assert.equal(extractJson('{"a":1}'), '{"a":1}');
    assert.equal(extractJson('Aqui:\n```json\n{"a": 2}\n```'), '{"a":2}');
    assert.equal(extractJson('resultado {"a":3} fim'), '{"a":3}');
    assert.equal(extractJson('sem json'), null);
});

test('errorBody: each API its own format', () => {
    assert.deepEqual(errorBody('openai', 401, 'x'), { error: { message: 'x', type: 'invalid_request_error', param: null, code: 'invalid_api_key' } });
    assert.deepEqual(errorBody('anthropic', 429, 'y'), { type: 'error', error: { type: 'rate_limit_error', message: 'y' } });
});

test('invocation: no tools = text only flags per agent', () => {
    const c = invocation('claude', { prompt: 'p', system: '', allowTools: false, workDir: '/tmp' });
    assert.ok(c.args.includes('-p') && c.args.includes('--strict-mcp-config'));
    assert.equal(c.args[c.args.indexOf('--tools') + 1], '');
    assert.ok(!c.args.includes('--dangerously-skip-permissions'));
    const o = invocation('opencode', { prompt: 'p', allowTools: false, workDir: '/tmp' });
    assert.equal(JSON.parse(o.env.OPENCODE_CONFIG_CONTENT).tools.bash, false);
    const a = invocation('agy', { prompt: 'p', allowTools: false, workDir: '/tmp' });
    assert.ok(a.args.includes('--sandbox') && a.args[a.args.indexOf('--mode') + 1] === 'plan');
    const t = invocation('claude', { prompt: 'p', allowTools: true, workDir: '/tmp' });
    assert.ok(t.args.includes('--dangerously-skip-permissions') && !t.args.includes('--tools'));
});

test('parseClaude: deltas, usage and the error result', () => {
    const st = { text: '', delta(t) { this.text += t; } };
    parseClaude({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'oi' } } }, st);
    parseClaude({ type: 'result', subtype: 'success', is_error: false, result: 'oi', usage: { input_tokens: 3, output_tokens: 4 } }, st);
    assert.equal(st.text, 'oi');
    assert.deepEqual(st.usage, { input: 3, output: 4 });
});

for (const agent of ['claude', 'opencode', 'agy']) {
    test(`runAgent(${agent}): answers through the fake agent, streaming in order`, async () => {
        const { env } = fakeEnv();
        const pieces = [];
        const r = await runAgent({ agent, prompt: 'pergunta', env, home: os.tmpdir(), timeoutMs: 15000, onDelta: t => pieces.push(t) });
        assert.match(r.text, new RegExp(`^Resposta do ${agent}: pergunta`));
        assert.equal(pieces.join('').trim(), r.text.trim());
    });
}

test('runAgent: usage-limit answer is a "limite" failure and nothing is streamed', async () => {
    const { env, state } = fakeEnv();
    fs.writeFileSync(path.join(state, 'fail-claude'), 'limite');
    const pieces = [];
    await assert.rejects(runAgent({ agent: 'claude', prompt: 'x', env, home: os.tmpdir(), timeoutMs: 15000, onDelta: t => pieces.push(t) }),
        e => e instanceof AgentFailure && e.kind === 'limite');
    assert.equal(pieces.length, 0);
});

test('runAgent: empty answer, missing command, timeout and cancel', async () => {
    const { env, state } = fakeEnv();
    fs.writeFileSync(path.join(state, 'fail-opencode'), 'vazio');
    await assert.rejects(runAgent({ agent: 'opencode', prompt: 'x', env, home: os.tmpdir() }), e => e.kind === 'vazio');
    await assert.rejects(runAgent({ agent: 'agy', prompt: 'x', env: { PATH: '/nada', HOME: os.tmpdir() }, home: os.tmpdir() }), e => e.kind === 'ausente');
    fs.writeFileSync(path.join(state, 'fail-claude'), 'lento');
    await assert.rejects(runAgent({ agent: 'claude', prompt: 'x', env, home: os.tmpdir(), timeoutMs: 500 }), e => e.kind === 'tempo');
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    await assert.rejects(runAgent({ agent: 'claude', prompt: 'x', env, home: os.tmpdir(), signal: ac.signal }), e => e.kind === 'cancelado');
});

test('runAgent: own temp folder per call, removed afterwards; key folder is used as is', async () => {
    const { env, state } = fakeEnv();
    await runAgent({ agent: 'opencode', prompt: 'x', env, home: os.tmpdir() });
    const call = fs.readFileSync(path.join(state, 'calls.log'), 'utf8').trim().split('\n').pop();
    const dir = JSON.parse(call.slice('opencode '.length))[JSON.parse(call.slice('opencode '.length)).indexOf('--dir') + 1];
    assert.match(path.basename(dir), /^mt-ia-/);
    assert.equal(fs.existsSync(dir), false);
    await assert.rejects(runAgent({ agent: 'opencode', prompt: 'x', env, home: os.tmpdir(), cwd: '/nao/existe' }), /não existe/);
});

test('chave: editar mantém o segredo, gerar novo troca, revogada não muda', () => {
    const { DatabaseSync } = require('node:sqlite');
    const { AiApiStore } = require('../scripts/ai-api/store');
    const store = new AiApiStore(new DatabaseSync(':memory:'));
    const { key, secret } = store.create({ name: 'CRM', agent: 'claude' });
    const edited = store.update(key.id, { name: 'CRM 2', agent: 'aleatorio', allowTools: true });
    assert.equal(edited.name, 'CRM 2');
    assert.equal(edited.agent, 'aleatorio');
    assert.equal(edited.allowTools, true);
    assert.equal(store.verify(secret).id, key.id);
    assert.equal(store.update(key.id, { model: 'x' }).name, 'CRM 2'); // campo ausente fica
    assert.throws(() => store.update(key.id, { cwd: 'relativa' }), /caminho absoluto/);
    const rotated = store.rotate(key.id);
    assert.equal(store.verify(secret), null);
    assert.equal(store.verify(rotated.secret).id, key.id);
    store.revoke(key.id);
    assert.equal(store.update(key.id, { name: 'x' }), null);
    assert.equal(store.rotate(key.id), null);
});
