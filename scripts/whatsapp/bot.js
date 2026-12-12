/**
 * bot.js
 * Agente no WhatsApp: um grupo (só seu) vira um controle dos agentes do MeuTerminal. Menus para
 * escolher agente e conta, conversa pelo gateway de agentes (aparece também no Modo UI), modo
 * contexto, comandos com "-", mídia de todo tipo e notificações.
 *
 * Você e o bot usam o mesmo número, então toda mensagem chega como "fromMe": as do bot começam com
 * *Agente* e têm o id guardado, e só elas são ignoradas. O que outros programas mandam pela API com o
 * mesmo número (ferramenta MCP da Evolution) é ignorado pelos ids em api-sent.js. Mensagens de outras
 * pessoas do grupo nunca são atendidas.
 *
 * No modo ouvir (padrão), o grupo é lido por listen.js: todos falam, o agente guarda tudo e só
 * responde ao comando (-ia). Outras conversas (grupos ou privadas) podem ser ligadas em extraChats.
 */
const fs = require('fs');
const path = require('path');
const { EvolutionClient } = require('./evolution');
const { MediaProcessor, describe } = require('./media');
const { styleInstruction, SHORT_REMINDER, toWhatsApp, split, withMark, isBotText } = require('./format');
const { readApiSentIds } = require('./api-sent');
const { ChatListener } = require('./listen');

const CONFIG_KEY = 'whatsapp-config';
const STATE_KEY = 'whatsapp-state';
const DEFAULTS = {
    enabled: false, url: '', apiKey: '', instance: '', groupId: '', groupName: '',
    pollMs: 3000, maxChars: 800, cwd: '', notifyMcp: true, python: '',
    // Modo ouvir: guarda a conversa de todos e responde só ao comando (listen.js)
    listenMode: true, trigger: '-ia', allowed: [], guestFull: false, extraChats: [],
};
const AGENT_ORDER = ['claude', 'codex', 'opencode', 'agy'];
const FIRST_NOTICE_MS = 20000; // sem resposta em 20 s: avisa que está trabalhando
const PROGRESS_EVERY_MS = 3 * 60 * 1000;
const SEEN_KEEP = 400;
const MAX_FILES_BACK = 5;
const SEND_FILE_MAX = 60 * 1024 * 1024;
const API_SENT_GRACE_S = 4; // segundos que uma mensagem nova espera pelo id gravado por quem mandou pela API
const FILE_RE = /(\/[\w\-./@+À-ÿ ]*?\.(?:png|jpe?g|webp|gif|pdf|mp4|mov|webm|mp3|ogg|opus|wav|m4a|xlsx|docx|pptx|csv|zip|md|txt|html|svg))(?=[\s`'")\],;:!?]|$)/gi;
const MIME = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', svg: 'image/svg+xml',
    mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mp3: 'audio/mpeg', ogg: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav', m4a: 'audio/mp4',
    pdf: 'application/pdf', zip: 'application/zip', csv: 'text/csv', md: 'text/markdown', txt: 'text/plain', html: 'text/html',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

const HELP_LISTEN = `*Modo ouvir* (estou guardando a conversa de todos)
• *-ia* _[pedido]_ — leio tudo desde a minha última resposta e faço o pedido (sem pedido: analiso a conversa)
• *-esquece* — apago o que guardei até aqui
• *-liberar* / *-bloquear* — responda uma mensagem da pessoa (ou escreva o número) para deixar ou não ela usar o *-ia*
• *-liberados* — quem pode me acionar
• *-ouvindo* — o que guardei e a fila
• *-modo* — alterna para "só eu" (respondo direto a cada mensagem sua)

`;

const HELP = `*Comandos*
• *-novo* — abrir conversa (escolher agente e conta)
• *-fechar* — encerrar a conversa
• *-contexto* — guardar mensagens sem acionar o agente
• *-analisar* _[pedido]_ — mandar o contexto guardado
• *-limpar* — descartar o contexto guardado
• *-parar* — interromper o que o agente está fazendo
• *-status* — conversa atual
• *-sessoes* — últimas conversas · *-retomar N*
• *-pasta* _[caminho]_ — pasta de trabalho
• *-completo* — última resposta inteira em arquivo
• *-enviar* _caminho_ — mandar um arquivo do servidor
• *-transcricao* — transcrição do último áudio/vídeo
• *-cancelar* — sair de um menu
• *-help* — esta lista

Aceito texto, áudio, imagem, vídeo, PDF, Word, Excel, PowerPoint e ZIP.`;

/** Lista vinda da tela (texto com uma por linha/vírgula) ou do servidor (array). */
const listOf = v => (Array.isArray(v) ? v : String(v || '').split(/[\n,;]+/)).map(x => (typeof x === 'string' ? x.trim() : x)).filter(Boolean);

const fmtMin = ms => (ms < 60000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60000)} min`);

class WhatsAppBot {
    /**
     * @param {object} deps
     * @param {import('../agents/gateway').AgentGateway} deps.gateway
     * @param {object} deps.accounts - { claude, codex, opencode, agy } com ids()
     * @param {{ get: Function, set: Function }} deps.meta - texto por chave (banco do MeuTerminal)
     * @param {string} deps.dataDir - onde ficam os arquivos recebidos (uma pasta por conversa)
     * @param {string} deps.home - pasta padrão de trabalho
     * @param {string[]} [deps.pythonCandidates] - python com as ferramentas de mídia
     * @param {Function} [deps.log]
     */
    constructor({ gateway, accounts, meta, dataDir, home, pythonCandidates = [], log = () => {} }) {
        this.gateway = gateway;
        this.accounts = accounts;
        this.meta = meta;
        this.dataDir = dataDir;
        this.home = home;
        this.pythonCandidates = pythonCandidates;
        this.log = log;
        this.timer = null;
        this.polling = false;
        this.chain = Promise.resolve();
        this.sentIds = new Set();
        this.turn = null; // resposta em andamento da conversa aberta
        this.context = []; // modo contexto (imagens ficam só na memória)
        this.lastFull = '';
        this.lastTranscript = '';
        this.listeners = new Map(); // conversas no modo ouvir (listen.js), por id
        this.status = { running: false, lastPollAt: null, lastError: null, connection: null };
        this.state = this.loadState();
        this.seen = new Set(this.state.seen || []);
        gateway.on('event', ev => {
            try {
                for (const l of this.listeners.values()) if (l.onEvent(ev)) return;
                this.onEvent(ev);
            } catch (e) { this.log('WhatsApp evento:', e.message); }
        });
    }

    // ---------- configuração ----------

    config() {
        try { return { ...DEFAULTS, ...JSON.parse(this.meta.get(CONFIG_KEY) || '{}') }; } catch { return { ...DEFAULTS }; }
    }

    /** O que a tela de configurações vê: a chave nunca sai inteira. */
    publicConfig() {
        const { apiKey, ...rest } = this.config();
        return { ...rest, hasKey: !!apiKey, keyHint: apiKey ? `••••${apiKey.slice(-4)}` : '', status: this.status };
    }

    updateConfig(patch = {}, { quiet = false } = {}) {
        const cur = this.config();
        const next = { ...cur };
        for (const k of ['url', 'instance', 'groupId', 'groupName', 'cwd', 'python']) {
            if (patch[k] !== undefined) next[k] = String(patch[k] || '').trim();
        }
        if (next.url) next.url = next.url.replace(/\/+$/, '');
        if (patch.apiKey !== undefined && String(patch.apiKey).trim() && !String(patch.apiKey).startsWith('••••')) next.apiKey = String(patch.apiKey).trim();
        if (patch.enabled !== undefined) next.enabled = !!patch.enabled;
        if (patch.notifyMcp !== undefined) next.notifyMcp = !!patch.notifyMcp;
        if (patch.maxChars !== undefined) next.maxChars = Math.min(Math.max(Number(patch.maxChars) || 800, 200), 4000);
        if (patch.pollMs !== undefined) next.pollMs = Math.min(Math.max(Number(patch.pollMs) || 3000, 1500), 60000);
        if (patch.listenMode !== undefined) next.listenMode = !!patch.listenMode;
        if (patch.guestFull !== undefined) next.guestFull = !!patch.guestFull;
        if (patch.trigger !== undefined) {
            const t = String(patch.trigger || '').trim().toLowerCase();
            if (!/^-[\p{L}\d]{1,15}$/u.test(t)) throw Object.assign(new Error('O comando começa com "-" e não tem espaços (ex.: -ia).'), { status: 400 });
            next.trigger = t;
        }
        if (patch.allowed !== undefined) next.allowed = listOf(patch.allowed).map(a => (a.includes('@') ? a : a.replace(/\D/g, ''))).filter(Boolean);
        if (patch.extraChats !== undefined) {
            next.extraChats = listOf(patch.extraChats).map(c => {
                const [id, ...name] = (typeof c === 'string' ? c : `${c.id}|${c.name || ''}`).split('|');
                let jid = id.trim();
                if (/^\+?[\d\s()-]{10,}$/.test(jid)) jid = `${jid.replace(/\D/g, '')}@s.whatsapp.net`; // número -> conversa privada
                return { id: jid, name: name.join('|').trim() };
            }).filter(c => /@(g\.us|s\.whatsapp\.net|lid)$/.test(c.id) && c.id !== next.groupId);
        }
        if (next.enabled && (!next.url || !next.apiKey || !next.instance || !next.groupId)) {
            throw Object.assign(new Error('Para ligar, preencha endereço, chave, instância e grupo.'), { status: 400 });
        }
        const groupChanged = next.groupId !== cur.groupId || next.instance !== cur.instance;
        this.meta.set(CONFIG_KEY, JSON.stringify(next));
        // Grupo novo ou religado: só o que chegar daqui para frente é atendido
        if (groupChanged || (next.enabled && !cur.enabled)) this.saveState({ since: Math.floor(Date.now() / 1000) });
        if (next.listenMode !== cur.listenMode) this.listenSwitched(next.listenMode);
        if (!quiet) this.restart();
        return this.publicConfig();
    }

    /** Cliente com a configuração salva (ou com valores de teste ainda não salvos). */
    client(over = {}) {
        const c = { ...this.config(), ...Object.fromEntries(Object.entries(over).filter(([, v]) => v)) };
        if (over.apiKey && String(over.apiKey).startsWith('••••')) c.apiKey = this.config().apiKey;
        return new EvolutionClient({ url: c.url, apiKey: c.apiKey, instance: c.instance });
    }

    python() {
        const cfg = this.config().python;
        return [cfg, ...this.pythonCandidates].find(p => p && fs.existsSync(p)) || '';
    }

    // ---------- estado da conversa ----------

    loadState() {
        try {
            return { stage: 'idle', mode: 'chat', history: [], ...JSON.parse(this.meta.get(STATE_KEY) || '{}') };
        } catch {
            return { stage: 'idle', mode: 'chat', history: [] };
        }
    }

    saveState(patch = {}) {
        Object.assign(this.state, patch);
        this.state.seen = [...this.seen].slice(-SEEN_KEEP);
        this.meta.set(STATE_KEY, JSON.stringify(this.state));
    }

    // ---------- ciclo de leitura ----------

    start() {
        const cfg = this.config();
        if (!cfg.enabled) return;
        if (!this.state.since) this.saveState({ since: Math.floor(Date.now() / 1000) });
        this.status.running = true;
        // Aviso único guardado antes de um reinício (ex.: "pronto para usar"), enviado ao subir
        if (this.state.announce) {
            const text = this.state.announce;
            this.saveState({ announce: null });
            setTimeout(() => this.reply(text).catch(e => this.log('WhatsApp aviso:', e.message)), 3000);
        }
        const tick = async () => {
            await this.poll();
            if (this.status.running) this.timer = setTimeout(tick, this.status.lastError ? Math.max(cfg.pollMs, 15000) : cfg.pollMs);
        };
        this.timer = setTimeout(tick, 500);
        this.timer.unref?.();
        this.log('WhatsApp: lendo o grupo', cfg.groupName || cfg.groupId);
    }

    stop() {
        this.status.running = false;
        clearTimeout(this.timer);
        this.timer = null;
    }

    restart() {
        this.stop();
        this.start();
    }

    // ---------- modo ouvir ----------

    /** Conversas lidas pelo ouvinte: o grupo principal (se no modo ouvir) e as extras. */
    listenChats() {
        const cfg = this.config();
        const chats = [];
        if (cfg.listenMode && cfg.groupId) chats.push({ id: cfg.groupId, name: cfg.groupName, main: true });
        for (const c of cfg.extraChats || []) if (c.id && c.id !== cfg.groupId) chats.push({ id: c.id, name: c.name, main: false });
        return chats;
    }

    listenerFor(chat) {
        let l = this.listeners.get(chat.id);
        if (!l) {
            l = new ChatListener({ bot: this, chat });
            this.listeners.set(chat.id, l);
        }
        l.chat = chat;
        return l;
    }

    /** Liga/desliga o modo ouvir do grupo principal: cada modo só vê o que chegar depois. */
    listenSwitched(on) {
        const cfg = this.config();
        if (on && cfg.groupId) this.listenerFor({ id: cfg.groupId, name: cfg.groupName, main: true }).resetSince();
        else this.saveState({ since: Math.floor(Date.now() / 1000) });
    }

    setListenMode(on) {
        this.updateConfig({ listenMode: on }, { quiet: true });
    }

    /** Comando do dono vindo do ouvinte (grupo principal), na mesma fila das mensagens. */
    chainCommand(text) {
        this.chain = this.chain.then(() => this.command(text)).catch(e => this.reply(`⚠️ ${e.message}`).catch(() => {}));
        return this.chain;
    }

    /** Conversa do grupo principal para o -ia do dono: a aberta, ou abre uma em silêncio. */
    async ensureSession() {
        const row = this.state.stage === 'open' && this.session();
        if (row) return row.id;
        const agent = this.state.agent || 'claude';
        let created = await this.gateway.openSession({ agent, cwd: this.cwd() });
        if (this.state.account) created = await this.gateway.setAccount(created.id, this.state.account);
        try { this.gateway.store.updateSession(created.id, { title: `👂 ${this.config().groupName || 'WhatsApp'}` }); } catch { /* só o nome */ }
        const history = [{ id: created.id, agent, account: this.state.account || null, cwd: created.cwd, at: Date.now() }, ...(this.state.history || [])].slice(0, 15);
        this.saveState({ stage: 'open', mode: 'chat', sessionId: created.id, agent, cwd: created.cwd, history, sentFirst: false });
        return created.id;
    }

    async poll() {
        if (this.polling) return;
        this.polling = true;
        const cfg = this.config();
        try {
            const client = this.client();
            if (!cfg.listenMode) await this.pollOwner(client, cfg);
            for (const chat of this.listenChats()) {
                // Menu do -novo aberto: as respostas numéricas do dono vão para o menu, não para o ouvinte
                await this.listenerFor(chat).poll(client, chat.main && /^menu/.test(this.state.stage || '') ? r => this.menuAnswer(r) : null);
            }
            this.status.lastPollAt = Date.now();
            this.status.lastError = null;
        } catch (e) {
            this.status.lastError = e.message;
        } finally {
            this.polling = false;
        }
    }

    /** Mensagem do dono enquanto o menu está aberto: true se foi para o menu. */
    menuAnswer(r) {
        if (!r.key?.fromMe) return false;
        const info = describe(r);
        const text = (info.text || '').trim();
        if (info.kind !== 'text' || !(/^\d+$/.test(text) || /^-cancelar$/i.test(text))) return false;
        this.chain = this.chain.then(() => this.handle(r, info)).catch(e => this.reply(`⚠️ ${e.message}`).catch(() => {}));
        return true;
    }

    /** Modo "só eu": cada mensagem do dono vai direto ao agente. */
    async pollOwner(client, cfg) {
        {
            const records = await client.recentMessages(cfg.groupId, 25);
            const nowSec = Date.now() / 1000;
            const fresh = records
                .filter(r => r?.key?.id && !this.seen.has(r.key.id) && Number(r.messageTimestamp) >= (this.state.since || 0))
                .sort((a, b) => Number(a.messageTimestamp) - Number(b.messageTimestamp));
            // Quem manda pela API grava o id logo depois da resposta: uma mensagem de segundos atrás
            // espera a próxima leitura, para não ser atendida antes de o id chegar ao arquivo.
            const cut = fresh.findIndex(r => nowSec - Number(r.messageTimestamp) < API_SENT_GRACE_S);
            const ready = cut === -1 ? fresh : fresh.slice(0, cut);
            const apiSent = ready.length ? readApiSentIds() : new Set();
            for (const r of ready) {
                this.seen.add(r.key.id);
                // Só o dono do número (fromMe) e nunca o que o próprio bot ou outro programa mandou pela API
                if (!r.key.fromMe || this.sentIds.has(r.key.id) || apiSent.has(r.key.id)) continue;
                const info = describe(r);
                if (info.kind === 'ignore' || isBotText(info.text)) continue;
                this.chain = this.chain.then(() => this.handle(r, info)).catch(e => this.reply(`⚠️ ${e.message}`).catch(() => {}));
            }
            if (ready.length) this.saveState({ since: Math.max(this.state.since || 0, ...ready.map(r => Number(r.messageTimestamp))) });
        }
    }

    // ---------- envio ----------

    async reply(text) {
        return this.replyIn(this.config().groupId, text);
    }

    /** Texto para uma conversa (grupo principal ou do ouvinte), opcionalmente respondendo uma mensagem. */
    async replyIn(chatId, text, { quoted = null } = {}) {
        let sent;
        try {
            sent = await this.client().sendText(chatId, withMark(text), { quoted });
        } catch (e) {
            if (!quoted) throw e;
            sent = await this.client().sendText(chatId, withMark(text)); // citação recusada: manda sem
        }
        if (sent?.key?.id) this.sentIds.add(sent.key.id);
        if (this.sentIds.size > 500) this.sentIds = new Set([...this.sentIds].slice(-300));
        return sent;
    }

    async sendFile(file, caption = '', chatId = this.config().groupId) {
        const stat = fs.statSync(file);
        if (stat.size > SEND_FILE_MAX) throw new Error(`${path.basename(file)} tem ${Math.round(stat.size / 1048576)} MB (máx. 60 MB).`);
        const ext = path.extname(file).slice(1).toLowerCase();
        const mimetype = MIME[ext] || 'application/octet-stream';
        // Áudio vai como áudio de verdade (toca no próprio WhatsApp), não como documento
        if (mimetype.startsWith('audio/')) {
            const sent = await this.client().sendAudio(chatId, fs.readFileSync(file).toString('base64'));
            if (sent?.key?.id) this.sentIds.add(sent.key.id);
            return;
        }
        const mediatype = /^image\/(png|jpeg|webp|gif)$/.test(mimetype) ? 'image' : /^video\/(mp4)$/.test(mimetype) ? 'video' : 'document';
        const sent = await this.client().sendMedia(chatId, {
            mediatype, mimetype, media: fs.readFileSync(file).toString('base64'), fileName: path.basename(file), caption: withMark(caption),
        });
        if (sent?.key?.id) this.sentIds.add(sent.key.id);
    }

    async react(record, emoji) {
        try { await this.client().react(record.key, emoji); } catch { /* reação é só um sinal */ }
    }

    /** Aviso de fora (ferramenta notify do MCP, scripts): vai para o grupo se estiver ligado. */
    async notify(message, title = '') {
        const cfg = this.config();
        if (!cfg.enabled || !cfg.groupId) return false;
        await this.reply(`🔔 ${title ? `*${title}*\n` : ''}${message}`);
        return true;
    }

    // ---------- mensagens recebidas ----------

    async handle(record, info) {
        const text = (info.text || '').trim();
        if (text.startsWith('-') && info.kind === 'text') return this.command(text);
        const st = this.state;
        if (st.stage === 'menu-agent' || st.stage === 'menu-account') {
            if (info.kind === 'text' && /^\d+$/.test(text)) return st.stage === 'menu-agent' ? this.pickAgent(Number(text)) : this.pickAccount(Number(text));
            return this.reply(`Responda com o número da opção, ou *-cancelar*.\n\n${st.stage === 'menu-agent' ? this.agentMenuText() : this.accountMenuText(st.pickAgent)}`);
        }
        if (st.stage !== 'open' || !this.session()) {
            // Sem conversa aberta: a mensagem fica guardada e vai assim que você escolher
            this.saveState({ pending: record });
            return this.showAgentMenu('Nenhuma conversa aberta. Sua mensagem fica guardada e vai assim que você escolher.');
        }
        return this.incoming(record);
    }

    /** Mensagem para a conversa aberta: contexto (guarda) ou conversa (manda ao agente). */
    async incoming(record) {
        const sid = this.state.sessionId;
        const media = new MediaProcessor({ dir: this.dataDir, python: this.python(), log: this.log });
        const info = describe(record);
        if (info.kind === 'audio' || info.kind === 'video') await this.react(record, '🎧');
        const item = await media.process(this.client(), record, path.join(this.dataDir, sid));
        if (item.transcript) this.lastTranscript = item.transcript;
        if (this.state.mode === 'context') {
            this.context.push(item);
            this.saveState({ contextText: this.context.map(i => this.itemText(i)) });
            await this.react(record, '✅');
            return;
        }
        await this.react(record, '👀');
        return this.send([item]);
    }

    itemText(item) {
        const parts = [];
        if (item.text) parts.push(item.text);
        if (item.transcript) parts.push(`[Transcrição do ${item.kind === 'video' ? 'vídeo' : 'áudio'}] ${item.transcript}`);
        for (const n of item.notes) parts.push(`[${n}]`);
        return parts.join('\n');
    }

    /** Junta os itens numa mensagem e manda ao agente (pela fila do gateway). */
    async send(items, instruction = '') {
        const sid = this.state.sessionId;
        const row = this.gateway.get(sid);
        if (!row) throw new Error('A conversa não existe mais. Use -novo.');
        const body = [...items.map(i => this.itemText(i)).filter(Boolean), instruction].filter(Boolean).join('\n\n');
        let images = items.flatMap(i => i.images).slice(0, 10);
        await this.gateway.ensureRuntime(sid);
        const caps = this.gateway.get(sid).capabilities || {};
        let extra = '';
        if (images.length && !caps.images) {
            extra = '\n[As imagens foram salvas nos caminhos acima; este agente não recebe imagem direto: abra os arquivos se precisar.]';
            images = [];
        }
        if (!body.trim() && !images.length) return;
        const first = !this.state.sentFirst;
        const prefix = first ? styleInstruction(this.config().maxChars) : SHORT_REMINDER;
        if (first) {
            const title = `📱 ${body.replace(/\s+/g, ' ').slice(0, 50)}`;
            try { this.gateway.store.updateSession(sid, { title }); } catch { /* só o nome */ }
            this.saveState({ sentFirst: true });
        }
        this.gateway.enqueue(sid, `${prefix}\n\n${body}${extra}`, { images });
    }

    // ---------- menus ----------

    agentList() {
        const list = this.gateway.listAgents().filter(a => !a.terminalOnly);
        return list.sort((a, b) => (AGENT_ORDER.indexOf(a.id) + 1 || 99) - (AGENT_ORDER.indexOf(b.id) + 1 || 99));
    }

    accountList(agent) {
        const ids = this.accounts[agent]?.ids?.() || [];
        return [{ id: null, label: 'principal' }, ...ids.map(id => ({ id, label: id }))];
    }

    agentMenuText() {
        return `🤖 *Qual agente?*\n${this.agentList().map((a, i) => `${i + 1}. ${a.label}`).join('\n')}\n\n_responda o número · -cancelar_`;
    }

    accountMenuText(agent) {
        const label = this.agentList().find(a => a.id === agent)?.label || agent;
        return `👤 *${label}* — qual conta?\n${this.accountList(agent).map((a, i) => `${i + 1}. ${a.label}`).join('\n')}\n\n_responda o número · -cancelar_`;
    }

    async showAgentMenu(lead = '') {
        this.saveState({ stage: 'menu-agent', backTo: this.session() ? 'open' : 'idle' });
        return this.reply(`${lead ? `${lead}\n\n` : ''}${this.agentMenuText()}`);
    }

    async pickAgent(n) {
        const agent = this.agentList()[n - 1];
        if (!agent) return this.reply(`Opção inválida.\n\n${this.agentMenuText()}`);
        const accounts = this.accountList(agent.id);
        if (accounts.length === 1) return this.openConversation(agent.id, null);
        this.saveState({ stage: 'menu-account', pickAgent: agent.id });
        return this.reply(this.accountMenuText(agent.id));
    }

    async pickAccount(n) {
        const agent = this.state.pickAgent;
        const account = this.accountList(agent)[n - 1];
        if (!account) return this.reply(`Opção inválida.\n\n${this.accountMenuText(agent)}`);
        return this.openConversation(agent, account.id);
    }

    // ---------- conversa ----------

    session() {
        const id = this.state.sessionId;
        const row = id && this.gateway.get(id);
        return row && row.status !== 'closed' ? row : null;
    }

    cwd() {
        const want = String(this.state.cwd || this.config().cwd || this.home).replace(/^~(?=\/|$)/, this.home);
        return fs.existsSync(want) ? want : this.home;
    }

    async closeCurrent() {
        const sid = this.state.sessionId;
        this.turnEnd();
        if (sid) await this.gateway.stopAgent(sid).catch(() => {});
    }

    async openConversation(agent, account, { cwd = this.cwd(), resumeId = null } = {}) {
        await this.closeCurrent();
        let row;
        if (resumeId) {
            row = this.gateway.get(resumeId);
        } else {
            row = await this.gateway.openSession({ agent, cwd });
            if (account) row = await this.gateway.setAccount(row.id, account);
        }
        const history = [{ id: row.id, agent, account, cwd: row.cwd, at: Date.now() }, ...(this.state.history || []).filter(h => h.id !== row.id)].slice(0, 15);
        this.context = [];
        this.saveState({ stage: 'open', mode: 'chat', sessionId: row.id, agent, account, cwd: row.cwd, history, contextText: [], sentFirst: !!resumeId, pickAgent: null });
        const label = this.agentList().find(a => a.id === agent)?.label || agent;
        await this.reply(`✅ *Conversa ${resumeId ? 'retomada' : 'aberta'}*\n${label} · ${account || 'principal'} · \`${row.cwd}\`\n\nMande sua mensagem. *-help* para comandos.`);
        // A mensagem que chegou antes da escolha
        const pending = this.state.pending;
        if (pending) {
            this.saveState({ pending: null });
            const info = describe(pending);
            if (!(info.kind === 'text' && !info.text.trim())) await this.incoming(pending);
        }
    }

    // ---------- comandos ----------

    async command(raw) {
        const [cmd, ...rest] = raw.trim().split(/\s+/);
        const arg = raw.trim().slice(cmd.length).trim();
        const name = cmd.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
        const sid = this.state.sessionId;
        const needOpen = () => {
            if (this.state.stage === 'open' && this.session()) return true;
            this.reply('Nenhuma conversa aberta. Use *-novo*.');
            return false;
        };
        switch (name) {
            case '-help': case '-ajuda': case '-h':
                return this.reply(this.config().listenMode ? `${HELP_LISTEN}${HELP}` : `${HELP}\n\n• *-modo* — volta a ouvir o grupo todo (*-ia* para me acionar)`);
            case '-modo':
                if (this.config().listenMode) return this.reply('Já estou no modo ouvir.');
                this.setListenMode(true);
                return this.reply(`👂 *Modo ouvir.* Guardo a conversa de todos e só respondo com *${this.config().trigger}* _[pedido]_. *-help* para os comandos.`);
            case '-novo': case '-abrir':
                return this.showAgentMenu();
            case '-cancelar': {
                const back = this.state.backTo === 'open' && this.session() ? 'open' : 'idle';
                this.saveState({ stage: back, pending: null });
                return this.reply(back === 'open' ? 'Ok, continuamos na conversa atual.' : 'Ok, cancelado.');
            }
            case '-fechar': case '-encerrar':
                if (!needOpen()) return;
                await this.closeCurrent();
                this.context = [];
                this.saveState({ stage: 'idle', mode: 'chat', contextText: [] });
                return this.reply('🔒 Conversa encerrada. Ela fica em *-sessoes* e na tela de agentes do MeuTerminal.');
            case '-contexto':
                if (!needOpen()) return;
                this.saveState({ mode: 'context' });
                return this.reply('📥 *Modo contexto.* Pode mandar texto, áudio, imagem, vídeo e arquivos: eu só guardo (✅).\nQuando terminar: *-analisar* _o que você quer_.');
            case '-analisar': {
                if (!needOpen()) return;
                const items = this.context;
                if (!items.length && !arg) return this.reply('Não há contexto guardado. Mande mensagens depois de *-contexto*, ou escreva o pedido junto: *-analisar* _pedido_.');
                this.context = [];
                this.saveState({ mode: 'chat', contextText: [] });
                const lead = items.length ? `[Contexto enviado em ${items.length} mensagens pelo WhatsApp]` : '';
                await this.reply(`🧠 Analisando ${items.length} ${items.length === 1 ? 'item' : 'itens'}…`);
                return this.send([{ kind: 'text', text: lead, images: [], notes: [], transcript: null }, ...items], arg || 'Analise o contexto acima.');
            }
            case '-limpar':
                this.context = [];
                this.saveState({ contextText: [] });
                return this.reply('🧹 Contexto descartado.');
            case '-parar':
                if (!needOpen()) return;
                try { this.gateway.cancel(sid); } catch (e) { return this.reply(`Nada rodando agora (${e.message}).`); }
                return this.reply('⏹️ Pedido de parada enviado.');
            case '-status': {
                const row = this.session();
                if (!row || this.state.stage !== 'open') return this.reply(`Sem conversa aberta. Pasta padrão: \`${this.cwd()}\``);
                const working = this.turn ? `trabalhando há ${fmtMin(Date.now() - this.turn.startedAt)}${this.turn.lastTool ? ` · último passo: ${this.turn.lastTool}` : ''}` : (row.running ? 'livre' : 'desligado (liga ao mandar mensagem)');
                return this.reply(`📊 *Status*\n• Agente: ${row.agentLabel} · ${this.state.account || 'principal'}\n• Pasta: \`${row.cwd}\`\n• Modo: ${this.state.mode === 'context' ? `contexto (${this.context.length} guardados)` : 'conversa'}\n• Agora: ${working}${row.queue?.length ? `\n• Na fila: ${row.queue.length}` : ''}`);
            }
            case '-sessoes': {
                const list = (this.state.history || []).map(h => ({ ...h, row: this.gateway.get(h.id) })).filter(h => h.row);
                if (!list.length) return this.reply('Nenhuma conversa ainda.');
                const lines = list.slice(0, 10).map((h, i) => `${i + 1}. ${h.row.title || '(sem título)'}\n    _${h.row.agentLabel} · ${h.account || 'principal'} · ${new Date(h.at).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}_${h.id === sid && this.state.stage === 'open' ? ' ← atual' : ''}`);
                return this.reply(`🗂️ *Conversas*\n${lines.join('\n')}\n\n_*-retomar N* para voltar a uma_`);
            }
            case '-retomar': {
                const list = (this.state.history || []).filter(h => this.gateway.get(h.id));
                const h = list[Number(arg) - 1];
                if (!h) return this.reply('Número inválido. Veja *-sessoes*.');
                if (this.gateway.get(h.id).status === 'closed') return this.reply('Essa conversa foi encerrada na tela de agentes e não pode ser retomada.');
                return this.openConversation(h.agent, h.account, { resumeId: h.id });
            }
            case '-pasta': {
                if (!arg) {
                    let projects = [];
                    try { projects = fs.readdirSync(path.join(this.home, 'projetos'), { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name).slice(0, 30); } catch { /* sem pasta projetos */ }
                    return this.reply(`📁 Pasta atual: \`${this.cwd()}\`${projects.length ? `\n\nProjetos:\n${projects.map(p => `• ${p}`).join('\n')}` : ''}\n\n_*-pasta* caminho ou nome do projeto_`);
                }
                const candidates = [arg.replace(/^~(?=\/|$)/, this.home), path.join(this.home, 'projetos', arg), path.join(this.home, arg)];
                const dir = candidates.find(p => path.isAbsolute(p) && fs.existsSync(p) && fs.statSync(p).isDirectory());
                if (!dir) return this.reply(`Pasta não encontrada: \`${arg}\``);
                this.saveState({ cwd: dir });
                if (this.state.stage === 'open' && this.session()) {
                    await this.reply(`📁 Pasta: \`${dir}\`. Abrindo uma conversa nova nela (mesmo agente e conta)…`);
                    return this.openConversation(this.state.agent, this.state.account, { cwd: dir });
                }
                return this.reply(`📁 Pasta: \`${dir}\`. Vale para a próxima conversa.`);
            }
            case '-completo': {
                if (!this.lastFull) return this.reply('Ainda não há resposta.');
                const file = path.join(this.dataDir, sid || 'geral', `resposta-${new Date().toISOString().replace(/[:.]/g, '-')}.md`);
                fs.mkdirSync(path.dirname(file), { recursive: true });
                fs.writeFileSync(file, this.lastFull);
                return this.sendFile(file, 'Resposta completa');
            }
            case '-enviar': {
                const file = arg.replace(/^~(?=\/)/, this.home);
                if (!file || !path.isAbsolute(file) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return this.reply(`Arquivo não encontrado: \`${arg || '(vazio)'}\``);
                return this.sendFile(file, path.basename(file));
            }
            case '-transcricao':
                return this.reply(this.lastTranscript ? `🎧 *Transcrição*\n${this.lastTranscript}` : 'Nenhum áudio ou vídeo transcrito ainda.');
            default:
                return this.reply(`Comando desconhecido: ${cmd}\n\n${HELP}`);
        }
    }

    // ---------- respostas do agente ----------

    onEvent(ev) {
        if (!this.config().enabled || ev.sessionId !== this.state.sessionId || this.state.stage !== 'open') return;
        const d = ev.data || {};
        if (d.replayed) return;
        switch (ev.type) {
            case 'message.user':
                this.turnStart();
                break;
            case 'message.assistant.delta':
                if (!this.turn) this.turnStart();
                this.turn.text += d.text || '';
                break;
            case 'tool.start':
                if (this.turn) {
                    this.turn.tools += 1;
                    this.turn.lastTool = String(d.title || d.kind || '').replace(/\s+/g, ' ').slice(0, 80);
                }
                break;
            case 'permission.request': {
                // Sem como aprovar pelo WhatsApp: o grupo é só seu, então aprova (preferindo "sempre")
                const opts = d.options || [];
                const pick = opts.find(o => o.kind === 'allow_always') || opts.find(o => o.kind === 'allow_once') || opts.find(o => /allow/.test(o.kind || ''));
                if (pick) this.gateway.respondPermission(ev.sessionId, d.permissionId, { optionId: pick.id, answeredBy: 'whatsapp' });
                break;
            }
            case 'message.assistant.done':
                this.deliver(d.stopReason).catch(e => this.log('WhatsApp resposta:', e.message));
                break;
            case 'error':
                this.reply(`⚠️ ${d.message}${d.detail ? `\n\`\`\`${String(d.detail).slice(0, 600)}\`\`\`` : ''}`).catch(() => {});
                break;
            case 'notice':
                this.reply(`ℹ️ ${d.text}`).catch(() => {});
                break;
            default:
        }
    }

    turnStart() {
        this.turnEnd();
        const turn = { text: '', tools: 0, lastTool: '', startedAt: Date.now(), timers: [] };
        turn.timers.push(setTimeout(() => {
            if (this.turn !== turn) return;
            this.reply('⏳ trabalhando…').catch(() => {});
            const every = setInterval(() => {
                if (this.turn !== turn) return clearInterval(every);
                this.reply(`⏳ ainda trabalhando (${fmtMin(Date.now() - turn.startedAt)})${turn.lastTool ? ` · ${turn.lastTool}` : ''}`).catch(() => {});
            }, PROGRESS_EVERY_MS);
            turn.timers.push(every);
        }, FIRST_NOTICE_MS));
        this.turn = turn;
    }

    turnEnd() {
        if (!this.turn) return;
        for (const t of this.turn.timers) { clearTimeout(t); clearInterval(t); }
        this.turn = null;
    }

    async deliver(stopReason) {
        const turn = this.turn;
        this.turnEnd();
        if (!turn) return;
        const full = turn.text.trim();
        if (!full) {
            if (stopReason === 'cancelled') return this.reply('⏹️ Interrompido.');
            return this.reply(turn.tools ? `✅ Feito (${turn.tools} ${turn.tools === 1 ? 'passo' : 'passos'}, sem texto na resposta).` : '(o agente não respondeu nada)');
        }
        this.lastFull = full;
        const parts = split(toWhatsApp(full));
        for (const part of parts) await this.reply(`\n${part}`);
        if (stopReason === 'cancelled') await this.reply('⏹️ Interrompido.');
        await this.sendFilesFrom(full, turn.startedAt);
    }

    /** Arquivos que o agente criou/alterou neste turno e citou na resposta. */
    async sendFilesFrom(full, startedAt, chatId = this.config().groupId) {
        const files = [...new Set([...full.matchAll(FILE_RE)].map(m => m[1].trim()))].filter(f => {
            try {
                const s = fs.statSync(f);
                return s.isFile() && s.mtimeMs >= startedAt - 5000 && s.size <= SEND_FILE_MAX;
            } catch { return false; }
        }).slice(0, MAX_FILES_BACK);
        for (const f of files) await this.sendFile(f, path.basename(f), chatId).catch(e => this.replyIn(chatId, `Não consegui mandar ${path.basename(f)}: ${e.message}`));
    }
}

module.exports = { WhatsAppBot, HELP };
