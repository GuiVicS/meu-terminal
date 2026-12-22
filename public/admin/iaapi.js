/**
 * iaapi.js
 * Configurações → API da IA: chaves para os endpoints /v1 (compatíveis com OpenAI e Anthropic) que
 * respondem rodando um agente de terminal deste servidor (scripts/ai-api). A chave aparece inteira
 * só uma vez, na criação.
 */
import { toast } from '../ui/toast.js';
import { icon } from '../ui/icons.js';
import { api } from './remote.js';
import { esc } from './addonPanels.js';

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

export function mountIaApiSection(section) {
    section.innerHTML = `
        <h3 class="section-label">API da IA</h3>
        <p class="setting-help">Endpoints compatíveis com a OpenAI e com a Anthropic que respondem rodando um agente deste
            servidor (Claude Code, OpenCode ou Antigravity). Use em outros sistemas (CRM, automações) como se fosse a API
            de uma IA. Endereço base: <b class="mono" data-ia-base></b></p>
        <p class="setting-help" data-ia-agents>Verificando os agentes…</p>
        <h3 class="section-label" style="margin-top:24px">Nova chave</h3>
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
            <input type="text" class="mono" data-ia="model" placeholder="padrão do agente" autocapitalize="off" autocorrect="off" spellcheck="false">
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
        </div>
        <div data-ia-created hidden>
            <h3 class="section-label" style="margin-top:24px">Chave criada</h3>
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
        <div data-ia-log-box hidden>
            <h3 class="section-label" style="margin-top:24px" data-ia-log-title>Últimas chamadas</h3>
            <ul class="backup-history" data-ia-log></ul>
        </div>`;

    const $ = sel => section.querySelector(sel);
    const field = name => $(`[data-ia="${name}"]`);
    let lastSecret = '';
    let lastExamples = '';
    let openLog = null;

    $('[data-ia-base]').textContent = baseUrl();

    async function loadAgents(refresh = false) {
        try {
            const { agents } = await api('GET', `/api/ia-api/agents${refresh ? '?refresh=1' : ''}`);
            const parts = agents.filter(a => a.id !== 'aleatorio').map(a => `${a.label}: ${!a.installed ? 'não instalado' : a.loggedIn ? 'pronto' : 'sem login'}`);
            $('[data-ia-agents]').textContent = `Agentes neste servidor — ${parts.join(' · ')}.`;
        } catch (e) {
            $('[data-ia-agents]').textContent = e.message;
        }
    }

    async function loadKeys() {
        const box = $('[data-ia-keys]');
        try {
            const keys = await api('GET', '/api/ia-api/keys');
            box.innerHTML = keys.length ? keys.map(k => `
                <li class="wh-row">
                    <button type="button" class="wh-row-main" data-ia-log-key="${esc(k.id)}" style="background:none;border:0;color:inherit;cursor:pointer">
                        <span class="wh-row-title">${esc(k.name)} <span class="mono" style="font-weight:400">${esc(k.prefix)}…</span>${k.revoked ? ' <span style="color:var(--danger);font-weight:400">revogada</span>' : ''}</span>
                        <span class="wh-row-meta">${esc(AGENT_NAMES[k.agent] || k.agent)}${k.model ? ` · ${esc(k.model)}` : ''}${k.allowTools ? ' · com ferramentas' : ' · só texto'}${k.cwd ? ` · ${esc(k.cwd)}` : ''}
                            · criada ${dateFormat.format(new Date(k.createdAt))}${k.lastUsedAt ? ` · último uso ${dateFormat.format(new Date(k.lastUsedAt))}` : ' · nunca usada'}</span>
                    </button>
                    <button type="button" class="icon-btn" data-ia-revoke="${esc(k.id)}" data-revoked="${k.revoked ? '1' : ''}" aria-label="${k.revoked ? 'Apagar' : 'Revogar'}" title="${k.revoked ? 'Apagar' : 'Revogar'}">${icon(k.revoked ? 'trash' : 'x', 15)}</button>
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
        try {
            const k = await api('POST', '/api/ia-api/keys', {
                name, agent: field('agent').value, model: field('model').value.trim(), cwd: field('cwd').value.trim(), allowTools: field('allowTools').checked,
            });
            lastSecret = k.secret;
            lastExamples = examples(k.secret, k.agent);
            $('[data-ia-secret]').textContent = k.secret;
            $('[data-ia-examples]').textContent = lastExamples;
            $('[data-ia-created]').hidden = false;
            field('name').value = '';
            await navigator.clipboard?.writeText(k.secret).then(() => toast('Chave criada e copiada.'), () => toast('Chave criada. Copie agora.'));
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

    $('[data-ia-keys]').addEventListener('click', async e => {
        const revoke = e.target.closest('[data-ia-revoke]');
        if (revoke) {
            const removing = !!revoke.dataset.revoked;
            if (!confirm(removing ? 'Apagar esta chave e o registro dela?' : 'Revogar esta chave? Quem usa recebe 401 na hora.')) return;
            try {
                await api('DELETE', `/api/ia-api/keys/${encodeURIComponent(revoke.dataset.iaRevoke)}`);
                toast(removing ? 'Chave apagada.' : 'Chave revogada.');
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
