/**
 * whatsapp.js
 * Configurações → WhatsApp: conector da Evolution API (endereço, chave, instância e grupo) para o
 * agente no WhatsApp (scripts/whatsapp/bot.js). A chave nunca volta inteira do servidor.
 */
import { toast } from '../ui/toast.js';
import { api } from './remote.js';
import { esc } from './addonPanels.js';

const dateFormat = new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

export function mountWhatsAppSection(section) {
    section.innerHTML = `
        <h3 class="section-label">WhatsApp</h3>
        <p class="setting-help">Controle os agentes por um grupo do WhatsApp. No modo ouvir, o agente acompanha a conversa
            de todos e responde ao comando (<b>-ia</b>); no modo "só eu", atende cada mensagem do número conectado.
            As conversas do dono aparecem também na tela de agentes.</p>
        <label class="setting">
            <span class="setting-text">Agente no WhatsApp ligado</span>
            <input type="checkbox" class="switch" data-wa="enabled">
        </label>
        <h3 class="section-label" style="margin-top:24px">Conector da Evolution API</h3>
        <label class="setting setting-stack">
            <span class="setting-text">Endereço</span>
            <input type="url" class="mono" data-wa="url" placeholder="https://evolution.seudominio.com" autocapitalize="off" autocorrect="off" spellcheck="false">
        </label>
        <label class="setting setting-stack">
            <span class="setting-text">Chave de API
                <span class="setting-help" data-wa-keyhint></span></span>
            <input type="password" class="mono" data-wa="apiKey" placeholder="apikey" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false">
        </label>
        <label class="setting setting-stack">
            <span class="setting-text">Instância</span>
            <input type="text" class="mono" data-wa="instance" placeholder="minha-instancia" autocapitalize="off" autocorrect="off" spellcheck="false">
        </label>
        <label class="setting setting-stack">
            <span class="setting-text">Grupo
                <span class="setting-help">Busque os grupos da instância e escolha, ou cole o ID (termina em @g.us).</span></span>
            <select data-wa-groups><option value="">—</option></select>
            <input type="text" class="mono" data-wa="groupId" placeholder="1203…@g.us" autocapitalize="off" autocorrect="off" spellcheck="false">
        </label>
        <div class="push-actions">
            <button type="button" class="btn" data-wa-load-groups>Buscar grupos</button>
            <button type="button" class="btn" data-wa-test>Testar conexão</button>
            <button type="button" class="btn btn-primary" data-wa-save>Salvar</button>
        </div>
        <p class="backup-status" data-wa-status>Carregando…</p>
        <h3 class="section-label" style="margin-top:24px">Modo ouvir</h3>
        <p class="setting-help">O agente participa do grupo como uma terceira pessoa: guarda o que todos mandam (texto,
            áudio, foto, arquivo, respostas) e só fala quando alguém liberado manda o comando. Ele recebe a conversa desde a
            última resposta, mais o pedido escrito depois do comando. No grupo: <b>-liberar</b> respondendo uma mensagem
            da pessoa, <b>-modo</b> para alternar com "só eu".</p>
        <label class="setting">
            <span class="setting-text">Ouvir o grupo
                <span class="setting-help">Desligado = modo "só eu": cada mensagem sua vai direto ao agente.</span></span>
            <input type="checkbox" class="switch" data-wa="listenMode">
        </label>
        <label class="setting">
            <span class="setting-text">Comando para acionar</span>
            <input type="text" class="mono" data-wa="trigger" placeholder="-ia" style="width:96px" autocapitalize="off" autocorrect="off" spellcheck="false">
        </label>
        <label class="setting setting-stack">
            <span class="setting-text">Quem mais pode acionar
                <span class="setting-help">Um número com DDD por linha (você sempre pode). Os demais só são ouvidos.</span></span>
            <textarea class="mono" data-wa="allowed" rows="3" placeholder="5511999999999" autocapitalize="off" autocorrect="off" spellcheck="false"></textarea>
        </label>
        <label class="setting">
            <span class="setting-text">Convidados com acesso total
                <span class="setting-help">Desligado (recomendado): quem não é você recebe um agente sem terminal, sem
                    arquivos do servidor e sem MCP, que só conversa e lê as mídias do grupo.</span></span>
            <input type="checkbox" class="switch" data-wa="guestFull">
        </label>
        <label class="setting setting-stack">
            <span class="setting-text">Outras conversas para ouvir (opcional)
                <span class="setting-help">Uma por linha: ID do grupo (…@g.us) ou número de uma conversa privada,
                    com um nome depois de "|" se quiser. Cada uma tem a sua memória e a sua fila.</span></span>
            <textarea class="mono" data-wa="extraChats" rows="3" placeholder="1203…@g.us | Equipe&#10;5511999999999 | Cliente" autocapitalize="off" autocorrect="off" spellcheck="false"></textarea>
        </label>
        <h3 class="section-label" style="margin-top:24px">Comportamento</h3>
        <label class="setting setting-stack">
            <span class="setting-text">Pasta de trabalho padrão
                <span class="setting-help">Onde os agentes abertos pelo WhatsApp trabalham (no grupo: -pasta). Vazio = home.</span></span>
            <input type="text" class="mono" data-wa="cwd" placeholder="~/projetos" autocapitalize="off" autocorrect="off" spellcheck="false">
        </label>
        <label class="setting">
            <span class="setting-text">Tamanho alvo das respostas
                <span class="setting-help">Caracteres. O agente resume até aqui, podendo passar quando precisar.</span></span>
            <input type="number" min="200" max="4000" step="100" data-wa="maxChars" style="width:96px">
        </label>
        <label class="setting">
            <span class="setting-text">Avisos dos agentes no grupo
                <span class="setting-help">A ferramenta notify (e o comando wa-avisar) também manda para o WhatsApp.</span></span>
            <input type="checkbox" class="switch" data-wa="notifyMcp">
        </label>
        <label class="setting setting-stack">
            <span class="setting-text">Python das ferramentas de mídia (opcional)
                <span class="setting-help">Com faster-whisper, pypdf, python-docx, openpyxl e python-pptx. Vazio = detectar.</span></span>
            <input type="text" class="mono" data-wa="python" placeholder="/caminho/venv/bin/python" autocapitalize="off" autocorrect="off" spellcheck="false">
        </label>`;

    const $ = sel => section.querySelector(sel);
    const field = name => $(`[data-wa="${name}"]`);
    const groupsSelect = $('[data-wa-groups]');
    const status = $('[data-wa-status]');
    let cfg = null;

    const formValues = () => ({
        url: field('url').value.trim(),
        apiKey: field('apiKey').value.trim(),
        instance: field('instance').value.trim(),
        groupId: field('groupId').value.trim(),
        groupName: groupsSelect.selectedOptions[0]?.dataset.name || cfg?.groupName || '',
        cwd: field('cwd').value.trim(),
        maxChars: Number(field('maxChars').value) || 800,
        notifyMcp: field('notifyMcp').checked,
        python: field('python').value.trim(),
        listenMode: field('listenMode').checked,
        trigger: field('trigger').value.trim() || '-ia',
        guestFull: field('guestFull').checked,
        allowed: field('allowed').value,
        extraChats: field('extraChats').value,
    });

    function renderStatus() {
        const s = cfg.status || {};
        const parts = [];
        if (!cfg.enabled) parts.push('Desligado.');
        else if (s.lastError) parts.push(`Erro: ${s.lastError}`);
        else if (s.lastPollAt) parts.push(`Lendo o grupo · última leitura ${dateFormat.format(new Date(s.lastPollAt))}`);
        else parts.push('Ligando…');
        if (s.connection) parts.push(`WhatsApp: ${s.connection === 'open' ? 'conectado' : s.connection}`);
        status.textContent = parts.join(' · ');
    }

    function fill(c) {
        cfg = c;
        field('enabled').checked = c.enabled;
        field('url').value = c.url;
        field('apiKey').value = '';
        field('apiKey').placeholder = c.hasKey ? `salva (${c.keyHint}) — deixe vazio para manter` : 'apikey';
        $('[data-wa-keyhint]').textContent = c.hasKey ? `Salva: ${c.keyHint}` : 'Ainda não salva.';
        field('instance').value = c.instance;
        field('groupId').value = c.groupId;
        if (c.groupId && !groupsSelect.querySelector(`option[value="${CSS.escape(c.groupId)}"]`)) {
            groupsSelect.insertAdjacentHTML('beforeend', `<option value="${esc(c.groupId)}" data-name="${esc(c.groupName)}">${esc(c.groupName || c.groupId)}</option>`);
        }
        groupsSelect.value = c.groupId || '';
        field('cwd').value = c.cwd;
        field('maxChars').value = String(c.maxChars);
        field('notifyMcp').checked = c.notifyMcp;
        field('python').value = c.python;
        field('listenMode').checked = c.listenMode;
        field('trigger').value = c.trigger;
        field('guestFull').checked = c.guestFull;
        field('allowed').value = (c.allowed || []).join('\n');
        field('extraChats').value = (c.extraChats || []).map(x => (x.name ? `${x.id} | ${x.name}` : x.id)).join('\n');
        renderStatus();
    }

    async function save(extra = {}) {
        try {
            fill(await api('PUT', '/api/whatsapp', { ...formValues(), ...extra }));
            return true;
        } catch (e) {
            toast(`Não foi possível salvar: ${e.message}`, { tone: 'error', duration: 6000 });
            return false;
        }
    }

    groupsSelect.addEventListener('change', () => {
        if (groupsSelect.value) field('groupId').value = groupsSelect.value;
    });

    $('[data-wa-load-groups]').addEventListener('click', async e => {
        const btn = e.currentTarget;
        btn.disabled = true;
        status.textContent = 'Buscando grupos (pode levar alguns segundos)…';
        try {
            const groups = await api('POST', '/api/whatsapp/groups', formValues());
            groupsSelect.innerHTML = `<option value="">— escolha (${groups.length}) —</option>`
                + groups.map(g => `<option value="${esc(g.id)}" data-name="${esc(g.name)}">${esc(g.name)}</option>`).join('');
            if (field('groupId').value) groupsSelect.value = field('groupId').value;
            renderStatus();
        } catch (err) {
            toast(err.message, { tone: 'error', duration: 6000 });
            renderStatus();
        } finally {
            btn.disabled = false;
        }
    });

    $('[data-wa-test]').addEventListener('click', async e => {
        const btn = e.currentTarget;
        btn.disabled = true;
        try {
            const r = await api('POST', '/api/whatsapp/test', { ...formValues(), send: !!cfg?.enabled });
            toast(`WhatsApp ${r.connection === 'open' ? 'conectado' : r.connection}${r.sent ? ' · mensagem de teste enviada ao grupo' : ''}.`);
            cfg.status = { ...cfg.status, connection: r.connection };
            renderStatus();
        } catch (err) {
            toast(err.message, { tone: 'error', duration: 6000 });
        } finally {
            btn.disabled = false;
        }
    });

    $('[data-wa-save]').addEventListener('click', async () => {
        if (await save()) toast('WhatsApp salvo.');
    });

    field('enabled').addEventListener('change', async () => {
        const ok = await save({ enabled: field('enabled').checked });
        if (!ok) field('enabled').checked = !field('enabled').checked;
        else toast(field('enabled').checked ? 'Agente no WhatsApp ligado. Mande uma mensagem no grupo.' : 'Agente no WhatsApp desligado.');
    });
    for (const name of ['cwd', 'maxChars', 'notifyMcp', 'python', 'listenMode', 'trigger', 'guestFull', 'allowed', 'extraChats']) field(name).addEventListener('change', () => save());

    async function refresh() {
        try {
            fill(await api('GET', '/api/whatsapp'));
        } catch (e) {
            status.textContent = e.message;
        }
    }
    refresh();
    // Status ao vivo enquanto a seção está aberta
    setInterval(() => { if (!section.hidden && document.visibilityState === 'visible') api('GET', '/api/whatsapp').then(c => { cfg = { ...cfg, ...c }; renderStatus(); }).catch(() => {}); }, 10000);
    return { refresh };
}
