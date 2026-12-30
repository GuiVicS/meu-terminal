/**
 * iaapi.js
 * Configurações → API da IA: chaves para os endpoints /v1 (compatíveis com OpenAI e Anthropic) que
 * respondem rodando um agente de terminal deste servidor (scripts/ai-api). A chave aparece inteira
 * só uma vez, na criação ou ao gerar um segredo novo. Duas abas: Chaves e Documentação
 * (settings/iaapiDocs.js).
 */
import { toast } from '../ui/toast.js';
import { icon } from '../ui/icons.js';
import { api } from './remote.js';
import { esc } from './addonPanels.js';
import { docsHtml } from './iaapiDocs.js';

const dateFormat = new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const AGENT_NAMES = { claude: 'Claude Code', opencode: 'OpenCode', agy: 'Antigravity (agy)', aleatorio: 'Aleatório' };
const MODEL_NAMES = { claude: 'claude-code', opencode: 'opencode', agy: 'agy', aleatorio: 'aleatorio' };

function baseUrl() {
    const base = (window.appConfig?.basePath || '').replace(/\/+$/, '');
    return `${window.location.origin}${base}/v1`;
}

function examples(secret, agent) {
    const url = baseUrl();
    const model = MODEL_NAMES[agent] || 'aleatorio';
    return `# OpenAI (chat/completions)
curl ${url}/chat/completions \\
  -H "Authorization: Bearer ${secret}" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"${model}","messages":[{"role":"user","content":"Olá!"}]}'

# Anthropic (messages)
curl ${url}/messages \\
  -H "x-api-key: ${secret}" \\
  -H "anthropic-version: 2023-06-01" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"${model}","max_tokens":1024,"messages":[{"role":"user","content":"Olá!"}]}'

# SDK da OpenAI (Node)
import OpenAI from 'openai';
const ia = new OpenAI({ baseURL: '${url}', apiKey: '${secret}' });
const r = await ia.chat.completions.create({ model: '${model}', messages: [{ role: 'user', content: 'Olá!' }] });
console.log(r.choices[0].message.content);`;
}

/** Copia e avisa (sem HTTPS o navegador não tem área de transferência). */
function copy(text, ok, fail = 'Não foi possível copiar.') {
    if (!navigator.clipboard) return void toast(fail, { tone: 'error' });
    navigator.clipboard.writeText(text).then(() => toast(ok), () => toast(fail, { tone: 'error' }));
}

export function mountIaApiSection(section) {
    section.innerHTML = `
        <h3 class="section-label">API da IA</h3>
        <div class="ia-tabs" role="tablist">
            <button type="button" role="tab" data-ia-tab="keys" aria-selected="true">${icon('lock', 15)} Chaves</button>
            <button type="button" role="tab" data-ia-tab="docs" aria-selected="false">${icon('info', 15)} Documentação</button>
        </div>
        <div data-ia-pane="keys">
        <p class="setting-help">Use os agentes deste servidor em outros sistemas (CRM, automações) como se fosse a API
            da OpenAI ou da Anthropic. Endereço base:</p>
        <div class="ia-base"><code class="mono" data-ia-base></code>
            <button type="button" class="btn" data-ia-copy-base>${icon('copy', 15)} Copiar</button></div>
        <ul class="ia-agents" data-ia-agents><li>Verificando os agentes…</li></ul>
        <h3 class="section-label" style="margin-top:24px" data-ia-form-title>Nova chave</h3>
        <label class="setting setting-stack">
            <span class="setting-text">Nome</span>
            <input type="text" data-ia="name" placeholder="CRM" maxlength="80">
        </label>
        <label class="setting setting-stack">
            <span class="setting-text">Agente que vai responder
                <span class="setting-help">Aleatório: sorteia a ordem entre os que estão prontos e passa para o próximo se um falhar (erro, resposta vazia ou limite de uso).</span></span>
            <select data-ia="agent">
                <option value="opencode">OpenCode</option>
                <option value="claude">Claude Code</option>
                <option value="agy">Antigravity (agy)</option>
                <option value="aleatorio">Aleatório (tenta até um dar certo)</option>
            </select>
        </label>
        <label class="setting setting-stack">
            <span class="setting-text">Modelo do agente (opcional)
                <span class="setting-help">Vazio = o padrão do agente. Ex.: sonnet (Claude Code), anthropic/claude-sonnet-4-5 (OpenCode). Ignorado no Aleatório.</span></span>
            <input type="text" class="mono" data-ia="model" list="ia-models" placeholder="padrão do agente" autocapitalize="off" autocorrect="off" spellcheck="false">
            <datalist id="ia-models"><option value="opus"></option><option value="sonnet"></option><option value="haiku"></option></datalist>
        </label>
        <label class="setting setting-stack">
            <span class="setting-text">Pasta de trabalho (opcional)
                <span class="setting-help">Vazio = uma pasta temporária nova a cada chamada, apagada no fim.</span></span>
            <input type="text" class="mono" data-ia="cwd" placeholder="pasta temporária" autocapitalize="off" autocorrect="off" spellcheck="false">
        </label>
        <label class="setting">
            <span class="setting-text">Permitir ferramentas
                <span class="setting-help">Desligado (recomendado): o agente só escreve texto, sem terminal, sem editar nem ler arquivos.
                    Ligado: ele pode rodar comandos e mexer em arquivos deste servidor sem pedir permissão.</span></span>
            <input type="checkbox" class="switch" data-ia="allowTools">
        </label>
        <div class="push-actions">
            <button type="button" class="btn btn-primary" data-ia-create>Criar chave</button>
            <button type="button" class="btn" data-ia-cancel hidden>Cancelar edição</button>
        </div>
        <div data-ia-created hidden>
            <h3 class="section-label" style="margin-top:24px">Guarde a chave</h3>
            <p class="setting-help"><b>Copie agora: ela não aparece de novo.</b></p>
            <pre class="wh-output" data-ia-secret></pre>
            <div class="push-actions">
                <button type="button" class="btn btn-primary" data-ia-copy>${icon('copy', 15)} Copiar chave</button>
                <button type="button" class="btn" data-ia-copy-examples>${icon('copy', 15)} Copiar exemplos</button>
                <button type="button" class="btn" data-ia-hide>Já copiei</button>
            </div>
            <pre class="wh-output" data-ia-examples></pre>
        </div>
        <h3 class="section-label" style="margin-top:24px">Chaves</h3>
        <ul class="wh-token-list" data-ia-keys><li class="nt-none">Carregando…</li></ul>
        <div class="ia-test" data-ia-test-box hidden>
            <h3 class="section-label" style="margin-top:24px" data-ia-test-title>Testar</h3>
            <textarea rows="2" data-ia-test-prompt aria-label="Mensagem de teste">Responda apenas: ok</textarea>
            <div class="push-actions"><button type="button" class="btn btn-primary" data-ia-test-run>Enviar teste</button></div>
            <pre class="wh-output" data-ia-test-out hidden></pre>
        </div>
        <div data-ia-log-box hidden>
            <h3 class="section-label" style="margin-top:24px" data-ia-log-title>Últimas chamadas</h3>
            <ul class="backup-history" data-ia-log></ul>
        </div>
        </div>
        <div data-ia-pane="docs" hidden></div>`;

    const $ = sel => section.querySelector(sel);
    const field = name => $(`[data-ia="${name}"]`);
    let lastSecret = '';
    let lastExamples = '';
    let openLog = null;
    let keys = [];
    let limits = { timeoutSec: 300, perKey: 2, global: 4 };
    let editing = null; // id da chave em edição
    let testing = null; // id da chave em teste

    $('[data-ia-base]').textContent = baseUrl();
    $('[data-ia-copy-base]').addEventListener('click', () => copy(baseUrl(), 'Endereço copiado.'));

    const docs = $('[data-ia-pane="docs"]');
    const showTab = name => {
        section.querySelectorAll('[data-ia-tab]').forEach(b => b.setAttribute('aria-selected', String(b.dataset.iaTab === name)));
        section.querySelectorAll('[data-ia-pane]').forEach(p => { p.hidden = p.dataset.iaPane !== name; });
        if (name === 'docs') docs.innerHTML = docsHtml(baseUrl(), limits);
    };
    $('.ia-tabs').addEventListener('click', e => {
        const tab = e.target.closest('[data-ia-tab]');
        if (tab) showTab(tab.dataset.iaTab);
    });
    docs.addEventListener('click', e => {
        const btn = e.target.closest('[data-ia-copy-code]');
        if (btn) copy(btn.closest('.ia-code').querySelector('pre').textContent, 'Exemplo copiado.');
    });

    function showSecret(k) {
        lastSecret = k.secret;
        lastExamples = examples(k.secret, k.agent);
        $('[data-ia-secret]').textContent = k.secret;
        $('[data-ia-examples]').textContent = lastExamples;
        $('[data-ia-created]').hidden = false;
        $('[data-ia-created]').scrollIntoView({ block: 'nearest' });
        copy(k.secret, 'Chave criada e copiada.', 'Chave criada. Copie agora.');
    }

    function edit(k) {
        editing = k?.id || null;
        field('name').value = k?.name || '';
        field('agent').value = k?.agent || 'opencode';
        field('model').value = k?.model || '';
        field('cwd').value = k?.cwd || '';
        field('allowTools').checked = !!k?.allowTools;
        $('[data-ia-form-title]').textContent = k ? `Editar chave — ${k.name}` : 'Nova chave';
        $('[data-ia-create]').textContent = k ? 'Salvar' : 'Criar chave';
        $('[data-ia-cancel]').hidden = !k;
        if (k) $('[data-ia-form-title]').scrollIntoView({ block: 'start' });
    }
    $('[data-ia-cancel]').addEventListener('click', () => edit(null));

    async function loadAgents(refresh = false) {
        const box = $('[data-ia-agents]');
        try {
            const data = await api('GET', `/api/ia-api/agents${refresh ? '?refresh=1' : ''}`);
            limits = data.limits || limits;
            box.innerHTML = data.agents.filter(a => a.id !== 'aleatorio').map(a => {
                const state = !a.installed ? 'não instalado' : a.loggedIn ? 'pronto' : 'sem login';
                return `<li class="${a.installed && a.loggedIn ? 'ok' : 'off'}">${esc(a.label)}: ${state}</li>`;
            }).join('');
        } catch (e) {
            box.innerHTML = `<li class="off">${esc(e.message)}</li>`;
        }
    }

    async function loadKeys() {
        const box = $('[data-ia-keys]');
        try {
            keys = await api('GET', '/api/ia-api/keys');
            box.innerHTML = keys.length ? keys.map(k => `
                <li class="wh-row ia-row">
                    <button type="button" class="wh-row-main" data-ia-log-key="${esc(k.id)}" style="background:none;border:0;color:inherit;cursor:pointer">
                        <span class="wh-row-title">${esc(k.name)} <span class="mono" style="font-weight:400">${esc(k.prefix)}…</span>${k.revoked ? ' <span style="color:var(--danger);font-weight:400">revogada</span>' : ''}</span>
                        <span class="wh-row-meta">${esc(AGENT_NAMES[k.agent] || k.agent)}${k.model ? ` · ${esc(k.model)}` : ''}${k.allowTools ? ' · com ferramentas' : ' · só texto'}${k.cwd ? ` · ${esc(k.cwd)}` : ''}
                            · criada ${dateFormat.format(new Date(k.createdAt))}${k.lastUsedAt ? ` · último uso ${dateFormat.format(new Date(k.lastUsedAt))}` : ' · nunca usada'}</span>
                    </button>
                    <span class="ia-actions">
                        ${k.revoked ? '' : `<button type="button" class="btn" data-ia-test="${esc(k.id)}">Testar</button>
                        <button type="button" class="btn" data-ia-edit="${esc(k.id)}">Editar</button>
                        <button type="button" class="btn" data-ia-rotate="${esc(k.id)}">Novo segredo</button>`}
                        <button type="button" class="btn" data-ia-revoke="${esc(k.id)}" data-revoked="${k.revoked ? '1' : ''}">${k.revoked ? 'Apagar' : 'Revogar'}</button>
                    </span>
                </li>`).join('')
                : '<li class="nt-none">Nenhuma chave ainda.</li>';
        } catch (e) {
            box.innerHTML = `<li class="nt-none">${esc(e.message)}</li>`;
        }
    }

    async function loadLog(id, name) {
        openLog = id;
        $('[data-ia-log-box]').hidden = false;
        $('[data-ia-log-title]').textContent = `Últimas chamadas — ${name}`;
        const box = $('[data-ia-log]');
        try {
            const rows = await api('GET', `/api/ia-api/keys/${encodeURIComponent(id)}/log?limit=30`);
            box.innerHTML = rows.length ? rows.map(r => `
                <li class="backup-history-row ${r.status === 'ok' ? 'ok' : 'error'}">
                    <span>${dateFormat.format(new Date(r.at))} · ${esc(r.endpoint)}${r.stream ? ' (stream)' : ''}</span>
                    <span>${esc(MODEL_NAMES[r.agent] || r.agent || '—')} · ${(r.durationMs / 1000).toFixed(1)} s</span>
                    <span title="${esc(r.error || '')}">${r.status === 'ok' ? `ok${r.tokensOut != null ? ` · ${r.tokensIn}→${r.tokensOut} tokens` : ''}` : esc(r.status === 'cancelado' ? 'cancelado' : (r.error || 'erro'))}</span>
                </li>`).join('')
                : '<li class="backup-history-empty">Nenhuma chamada ainda.</li>';
        } catch (e) {
            box.innerHTML = `<li class="backup-history-empty">${esc(e.message)}</li>`;
        }
    }

    $('[data-ia-create]').addEventListener('click', async e => {
        const btn = e.currentTarget;
        const name = field('name').value.trim();
        if (!name) { toast('Dê um nome à chave.', { tone: 'error' }); field('name').focus(); return; }
        btn.disabled = true;
        const data = {
            name, agent: field('agent').value, model: field('model').value.trim(), cwd: field('cwd').value.trim(), allowTools: field('allowTools').checked,
        };
        try {
            if (editing) {
                await api('PATCH', `/api/ia-api/keys/${encodeURIComponent(editing)}`, data);
                toast('Chave salva.');
                edit(null);
            } else {
                showSecret(await api('POST', '/api/ia-api/keys', data));
                field('name').value = '';
            }
            void loadKeys();
        } catch (err) {
            toast(err.message, { tone: 'error', duration: 6000 });
        } finally {
            btn.disabled = false;
        }
    });
    $('[data-ia-copy]').addEventListener('click', () => navigator.clipboard?.writeText(lastSecret).then(() => toast('Chave copiada.'), () => toast('Não foi possível copiar.', { tone: 'error' })));
    $('[data-ia-copy-examples]').addEventListener('click', () => navigator.clipboard?.writeText(lastExamples).then(() => toast('Exemplos copiados.'), () => toast('Não foi possível copiar.', { tone: 'error' })));
    $('[data-ia-hide]').addEventListener('click', () => {
        lastSecret = '';
        lastExamples = '';
        $('[data-ia-secret]').textContent = '';
        $('[data-ia-examples]').textContent = '';
        $('[data-ia-created]').hidden = true;
    });

    $('[data-ia-test-run]').addEventListener('click', async e => {
        const btn = e.currentTarget;
        const out = $('[data-ia-test-out]');
        const id = testing;
        btn.disabled = true;
        out.hidden = false;
        out.textContent = 'Aguardando o agente… pode levar um minuto.';
        try {
            const r = await api('POST', `/api/ia-api/keys/${encodeURIComponent(id)}/test`, { prompt: $('[data-ia-test-prompt]').value });
            if (testing === id) out.textContent = r.ok ? `${r.agent} · ${(r.durationMs / 1000).toFixed(1)} s\n\n${r.text}` : `Falhou: ${r.error}`;
            void loadKeys();
        } catch (err) {
            out.textContent = err.message;
        } finally {
            btn.disabled = false;
        }
    });

    $('[data-ia-keys]').addEventListener('click', async e => {
        const target = e.target.closest('[data-ia-test], [data-ia-edit], [data-ia-rotate]');
        if (target) {
            const { iaTest, iaEdit, iaRotate } = target.dataset;
            const key = keys.find(k => k.id === (iaTest || iaEdit || iaRotate));
            if (!key) return;
            if (iaEdit) edit(key);
            else if (iaTest) {
                testing = key.id;
                $('[data-ia-test-box]').hidden = false;
                $('[data-ia-test-title]').textContent = `Testar — ${key.name}`;
                $('[data-ia-test-out]').hidden = true;
                $('[data-ia-test-box]').scrollIntoView({ block: 'nearest' });
            } else if (confirm('Gerar um segredo novo? O atual para de funcionar na hora.')) {
                try {
                    showSecret(await api('POST', `/api/ia-api/keys/${encodeURIComponent(key.id)}/rotate`));
                    void loadKeys();
                } catch (err) { toast(err.message, { tone: 'error' }); }
            }
            return;
        }
        const revoke = e.target.closest('[data-ia-revoke]');
        if (revoke) {
            const removing = !!revoke.dataset.revoked;
            if (!confirm(removing ? 'Apagar esta chave e o registro dela?' : 'Revogar esta chave? Quem usa recebe 401 na hora.')) return;
            try {
                await api('DELETE', `/api/ia-api/keys/${encodeURIComponent(revoke.dataset.iaRevoke)}`);
                toast(removing ? 'Chave apagada.' : 'Chave revogada.');
                if (editing === revoke.dataset.iaRevoke) edit(null);
                if (testing === revoke.dataset.iaRevoke) $('[data-ia-test-box]').hidden = true;
                if (removing && openLog === revoke.dataset.iaRevoke) $('[data-ia-log-box]').hidden = true;
                void loadKeys();
            } catch (err) { toast(err.message, { tone: 'error' }); }
            return;
        }
        const row = e.target.closest('[data-ia-log-key]');
        if (row) void loadLog(row.dataset.iaLogKey, row.querySelector('.wh-row-title')?.firstChild?.textContent?.trim() || '');
    });

    loadAgents();
    loadKeys();
    return { refresh: () => { loadAgents(true); loadKeys(); } };
}
