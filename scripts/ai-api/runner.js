/**
 * ai-api/runner.js
 * Roda um agente de terminal sem interação para responder uma chamada da API da IA:
 *  - claude:   claude -p --output-format stream-json --include-partial-messages (prompt pelo stdin)
 *  - opencode: opencode run --format json <mensagem>
 *  - agy:      agy --input-format stream-json --output-format stream-json -p= (como agy-acp.js)
 * Sem ferramentas (padrão das chaves) o agente só escreve texto: no Claude Code "--tools ''" e sem
 * MCP; no OpenCode todas as ferramentas desligadas e permissões negadas pela configuração inline;
 * no agy o modo "plan" dentro do sandbox. Cada chamada roda numa pasta temporária própria, a não ser
 * que a chave tenha uma pasta, num grupo de processos próprio (tempo-limite e cancelamento matam
 * tudo o que ele abriu).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { killGroup } = require('../process-runner');
const { isUsageLimitText } = require('../agents/gateway');

/** Nome público (campo "model") <-> id interno. */
const PUBLIC_NAMES = { claude: 'claude-code', opencode: 'opencode', agy: 'agy' };
const FROM_PUBLIC = { 'claude-code': 'claude', claude: 'claude', opencode: 'opencode', agy: 'agy', antigravity: 'agy' };
const COMMANDS = { claude: 'claude', opencode: 'opencode', agy: 'agy' };

/** Avisos de limite/cota no que o agente escreveu no stderr ou num erro. */
const QUOTA_RE = /\b(usage limit|rate[ _-]?limit|quota|too many requests|insufficient[_ ]quota|credit balance|out of (usage|credits)|resource[_ ]exhausted|429)\b/i;

class AgentFailure extends Error {
    constructor(message, { kind = 'erro', agent } = {}) {
        super(message);
        this.kind = kind;   // 'erro' | 'limite' | 'vazio' | 'tempo' | 'cancelado' | 'ausente' | 'json'
        this.agent = agent;
    }
}

const NO_TOOLS_OPENCODE = {
    tools: Object.fromEntries(['bash', 'edit', 'write', 'patch', 'read', 'grep', 'glob', 'list', 'webfetch', 'websearch',
        'codesearch', 'task', 'todowrite', 'todoread', 'lsp', 'skill'].map(t => [t, false])),
    permission: { edit: 'deny', bash: 'deny', webfetch: 'deny', external_directory: 'deny' },
};

const TEXT_ONLY_SYSTEM = 'Você está respondendo uma chamada de API. Não use ferramentas, não leia nem altere arquivos: '
    + 'responda apenas com o texto da resposta.';

/**
 * Como iniciar cada agente.
 * @returns {{ command: string, args: string[], stdin: string|null, env: object, parse: (obj: object, st: object) => void }}
 */
function invocation(agent, { prompt, system, model, allowTools, workDir }) {
    if (agent === 'claude') {
        const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--no-session-persistence'];
        if (model) args.push('--model', model);
        if (allowTools) {
            args.push('--dangerously-skip-permissions');
            if (system) args.push('--append-system-prompt', system);
        } else {
            args.push('--tools', '', '--strict-mcp-config', '--disallowedTools', 'Bash,Edit,Write,MultiEdit,NotebookEdit,WebFetch,WebSearch,Task,Read,Glob,Grep',
                '--system-prompt', system ? `${system}\n\n${TEXT_ONLY_SYSTEM}` : TEXT_ONLY_SYSTEM);
        }
        return { command: COMMANDS.claude, args, stdin: prompt, env: allowTools ? { IS_SANDBOX: '1' } : {}, parse: parseClaude };
    }
    if (agent === 'opencode') {
        const text = system ? `[SISTEMA]\n${system}\n\n${prompt}` : prompt;
        const args = ['run', '--format', 'json', '--dir', workDir];
        if (model) args.push('-m', model);
        let message = text;
        // Argumento grande demais para o sistema (128 KB): vai como arquivo anexo
        if (Buffer.byteLength(text) > 100 * 1024) {
            const file = path.join(workDir, '.mt-ia-prompt.md');
            fs.writeFileSync(file, text);
            args.push('-f', file);
            message = 'Responda à conversa do arquivo anexo, seguindo as instruções que estão nele.';
        }
        if (allowTools) args.push('--auto');
        args.push('--', message);
        const env = allowTools ? {} : { OPENCODE_CONFIG_CONTENT: JSON.stringify(NO_TOOLS_OPENCODE) };
        return { command: COMMANDS.opencode, args, stdin: null, env, parse: parseOpenCode };
    }
    if (agent === 'agy') {
        const text = system ? `[SISTEMA]\n${system}\n\n${prompt}` : prompt;
        const args = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands'];
        if (model) args.push('--model', model);
        if (allowTools) args.push('--dangerously-skip-permissions');
        else args.push('--mode', 'plan', '--sandbox');
        args.push('-p=');
        return { command: COMMANDS.agy, args, stdin: JSON.stringify({ event: 'user', message: { content: text } }) + '\n', env: {}, parse: parseAgy, endOnResult: true };
    }
    throw new AgentFailure(`Agente desconhecido: ${agent}`, { agent });
}

// ---- leitura da saída (uma linha JSON por evento) ----

function parseClaude(ev, st) {
    if (ev.type === 'stream_event') {
        const e = ev.event || {};
        if (e.type === 'content_block_delta' && e.delta?.type === 'text_delta' && e.delta.text) st.delta(e.delta.text);
        // Novo bloco de texto depois de outro (entre ferramentas): separa
        if (e.type === 'content_block_start' && e.content_block?.type === 'text' && st.text && !st.text.endsWith('\n')) st.delta('\n\n');
        return;
    }
    if (ev.type === 'result') {
        st.done = true;
        const u = ev.usage || {};
        st.usage = { input: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0), output: u.output_tokens || 0 };
        if (ev.is_error || ev.subtype !== 'success') st.error = String(ev.result || ev.subtype || 'erro do Claude Code');
        else st.final = typeof ev.result === 'string' ? ev.result : null;
    }
}

function parseOpenCode(ev, st) {
    const part = ev.part || {};
    if (ev.type === 'text' && typeof part.text === 'string') {
        // Cada evento "text" traz a parte inteira (quando termina): junta as partes
        if (st.text && !st.text.endsWith('\n')) st.delta('\n\n');
        st.delta(part.text);
        return;
    }
    if (ev.type === 'step_finish' && part.tokens) {
        st.usage = { input: (st.usage?.input || 0) + (part.tokens.input || 0) + (part.tokens.cache?.read || 0), output: (st.usage?.output || 0) + (part.tokens.output || 0) };
        return;
    }
    if (ev.type === 'error') {
        const e = ev.error || {};
        st.error = String(e.data?.message || e.message || e.name || 'erro do OpenCode');
    }
}

function parseAgy(ev, st) {
    if (ev.event === 'step_update') {
        const s = ev.step_update || {};
        if (s.step_type === 'agent_response' && s.text_delta) st.delta(s.text_delta);
        return;
    }
    if (ev.event === 'result') {
        st.done = true;
        const r = ev.result || {};
        if (r.usage) st.usage = { input: r.usage.input_tokens || r.usage.prompt_tokens || 0, output: r.usage.output_tokens || r.usage.completion_tokens || 0 };
        if (r.status !== 'SUCCESS') st.error = String(r.error || 'erro do agy');
    }
}

/** Uma chamada pode escrever o aviso de limite como "resposta": segura o começo até ter certeza. */
const HOLDBACK_CHARS = 260;

/**
 * Roda um agente até o fim.
 * @param {object} o
 * @param {'claude'|'opencode'|'agy'} o.agent
 * @param {string} o.prompt
 * @param {string} [o.system]
 * @param {string} [o.model]
 * @param {string} [o.cwd] - pasta da chave; vazio = pasta temporária desta chamada
 * @param {boolean} [o.allowTools]
 * @param {object} o.env - ambiente completo (sem os segredos do app)
 * @param {string} o.home
 * @param {number} [o.timeoutMs]
 * @param {AbortSignal} [o.signal]
 * @param {(text: string) => void} [o.onDelta] - pedaços de texto, na ordem (já sem o "segurado")
 * @returns {Promise<{ text: string, usage: {input:number, output:number}|null, agent: string }>}
 */
async function runAgent({ agent, prompt, system = '', model = '', cwd = '', allowTools = false, env, home, timeoutMs = 5 * 60 * 1000, signal, onDelta }) {
    let tmpDir = null;
    let workDir = cwd ? cwd.replace(/^~(?=$|\/)/, home) : '';
    if (workDir) {
        try { if (!fs.statSync(workDir).isDirectory()) throw new Error(); } catch { throw new AgentFailure(`A pasta da chave não existe: ${workDir}`, { agent }); }
    } else {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-ia-'));
        workDir = tmpDir;
    }
    try {
        const inv = invocation(agent, { prompt, system, model, allowTools, workDir });
        return await new Promise((resolve, reject) => {
            if (signal?.aborted) return reject(new AgentFailure('Cancelado pelo cliente.', { kind: 'cancelado', agent }));
            const child = spawn(inv.command, inv.args, {
                cwd: workDir,
                env: { ...env, ...inv.env },
                stdio: [inv.stdin != null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
                detached: process.platform !== 'win32',
            });
            let emitted = 0;
            let released = false;
            const st = {
                text: '', final: null, error: null, usage: null, done: false,
                delta(t) {
                    st.text += t;
                    if (!onDelta) return;
                    if (!released && st.text.length < HOLDBACK_CHARS) return;
                    released = true;
                    onDelta(st.text.slice(emitted));
                    emitted = st.text.length;
                },
            };
            let stderr = '';
            let settled = false;
            let timedOut = false;
            const finish = (err, value) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                signal?.removeEventListener('abort', onAbort);
                killGroup(child);
                if (err) reject(err); else resolve(value);
            };
            const onAbort = () => finish(new AgentFailure('Cancelado pelo cliente.', { kind: 'cancelado', agent }));
            signal?.addEventListener('abort', onAbort, { once: true });
            const timer = setTimeout(() => { timedOut = true; finish(new AgentFailure(`O agente passou do tempo-limite (${Math.round(timeoutMs / 1000)} s).`, { kind: 'tempo', agent })); }, timeoutMs);
            timer.unref?.();

            if (inv.stdin != null) {
                child.stdin.on('error', () => {});
                // agy lê uma linha por turno e encerra ao fechar a entrada: fecha só depois do "result"
                if (inv.endOnResult) child.stdin.write(inv.stdin); else child.stdin.end(inv.stdin);
            }
            let buf = '';
            child.stdout.setEncoding('utf8');
            child.stdout.on('data', chunk => {
                buf += chunk;
                let nl;
                while ((nl = buf.indexOf('\n')) !== -1) {
                    const line = buf.slice(0, nl).trim();
                    buf = buf.slice(nl + 1);
                    if (!line) continue;
                    let ev;
                    try { ev = JSON.parse(line); } catch { continue; }
                    try { inv.parse(ev, st); } catch { /* evento num formato inesperado: ignora */ }
                    if (inv.endOnResult && st.done) child.stdin?.end?.();
                }
            });
            child.stderr.setEncoding('utf8');
            child.stderr.on('data', c => { if (stderr.length < 20000) stderr += c; });
            child.on('error', e => finish(new AgentFailure(e.code === 'ENOENT' ? `"${inv.command}" não está instalado.` : e.message, { kind: 'ausente', agent })));
            child.on('close', code => {
                if (settled) return;
                // O Claude Code manda o texto completo no fim: completa o que não veio em pedaços
                if (st.final && st.final.startsWith(st.text) && st.final.length > st.text.length) st.delta(st.final.slice(st.text.length));
                else if (st.final && !st.text) st.delta(st.final);
                const text = st.text.trim();
                const errTail = (st.error || stderr.trim().split('\n').slice(-3).join(' ')).slice(0, 400);
                if (st.error || (code !== 0 && !text)) {
                    const kind = QUOTA_RE.test(`${st.error || ''} ${errTail}`) || isUsageLimitText(st.error || '') ? 'limite' : 'erro';
                    return finish(new AgentFailure(errTail || `${inv.command} saiu com código ${code}`, { kind, agent }));
                }
                if (isUsageLimitText(text)) return finish(new AgentFailure(text.slice(0, 300), { kind: 'limite', agent }));
                if (!text) return finish(new AgentFailure('O agente não respondeu nada.', { kind: 'vazio', agent }));
                if (code !== 0 && QUOTA_RE.test(errTail)) return finish(new AgentFailure(errTail, { kind: 'limite', agent }));
                // Resposta curta ainda "segurada": solta agora
                if (onDelta && st.text.length > emitted) onDelta(st.text.slice(emitted));
                finish(null, { text: st.text.replace(/^\s+/, ''), usage: st.usage && (st.usage.input || st.usage.output) ? st.usage : null, agent, timedOut });
            });
        });
    } finally {
        if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    }
}

module.exports = { runAgent, AgentFailure, PUBLIC_NAMES, FROM_PUBLIC, COMMANDS, invocation, parseClaude, parseOpenCode, parseAgy };
