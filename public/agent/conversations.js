/**
 * conversations.js
 * A lista de conversas de um agente, igual em todo lugar (barra lateral, lista do celular, escolha da
 * conversa): vem do SQL do servidor, sem ligar agente nenhum.
 */
import { askPassword } from '../ui/prompt.js';
import { toast } from '../ui/toast.js';

const basePath = () => (window.appConfig?.basePath || '').replace(/\/+$/, '');
export const WORKING = new Set(['thinking', 'waiting_permission', 'starting']);

export async function fetchConversations(agent, { cwd = null, archived = false } = {}) {
    const q = new URLSearchParams({ agent });
    if (cwd) q.set('cwd', cwd);
    if (archived) q.set('archived', '1');
    const r = await fetch(`${basePath()}/api/conversations?${q}`, { credentials: 'same-origin', cache: 'no-store' });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || `Erro ${r.status}`);
    return data.conversations || [];
}

export async function deleteConversation(agent, acpSessionId) {
    const r = await fetch(`${basePath()}/api/agent-history/${encodeURIComponent(agent)}/${encodeURIComponent(acpSessionId)}`,
        { method: 'DELETE', credentials: 'same-origin', headers: lockHeaders(agent, acpSessionId) });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || `Erro ${r.status}`);
}

async function send(method, route, body, headers = {}) {
    const r = await fetch(`${basePath()}/api/${route}`, { method, credentials: 'same-origin', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body || {}) });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || `Erro ${r.status}`);
    return data;
}

/** Mudar nome, arquivar, marcar como lida/não lida. */
export const updateConversation = (agent, acp, fields) => send('PATCH', `conversations/${encodeURIComponent(agent)}/${encodeURIComponent(acp)}`, fields, lockHeaders(agent, acp));
export const stopAgent = sessionId => send('POST', `agent-sessions/${encodeURIComponent(sessionId)}/stop`);

/**
 * Linhas para desenhar. A conversa aberta nesta aba aparece mesmo antes da primeira mensagem (é só
 * visual: não existe no banco ainda).
 */
export function conversationRows(list, active) {
    const rows = list.map(c => ({ key: c.acpSessionId, acp: c.acpSessionId, title: c.title, cwd: c.cwd, at: c.updatedAt,
        working: WORKING.has(c.status), online: !!c.status, sessionId: c.sessionId || null,
        unread: !!c.unread, waiting: c.status === 'waiting_permission', archived: !!c.archived, locked: !!c.locked,
        // A aba pode ainda não saber o id da conversa, mas a sessão aberta já está ligada a ela
        current: !!active && (c.acpSessionId === active.session?.acpSessionId || (!!c.sessionId && c.sessionId === active.agentSessionId)) }));
    if (active?.agentSessionId && !rows.some(r => r.current)) {
        rows.unshift({ key: 'atual', acp: active.session?.acpSessionId || null, title: active.session?.title || 'Nova conversa',
            cwd: active.cwd, at: null, working: WORKING.has(active.session?.status), online: false, current: true });
    }
    return rows;
}

// ---------- conversas trancadas: uma senha para todas ----------
// Acertar a senha dá uma chave só (a do cofre), que abre todas as trancadas e a lista delas. Ela fica
// só na memória desta página: recarregar pede a senha de novo. Conversas trancadas antes, cada uma com
// a sua senha, ainda têm chave própria (keys) até entrarem no cofre.

const keys = new Map(); // "agente/conversa" -> { key, expiresAt } (formato antigo)
let vault = null; // { key, expiresAt }
const keyId = (agent, acp) => `${agent}/${acp}`;
export const LOCK_MIN = 4;
const fresh = k => k && k.expiresAt > Date.now() + 5000;

/** A chave do cofre, se ainda vale. */
export const vaultKey = () => (fresh(vault) ? vault.key : '');
export const vaultHeaders = () => (vaultKey() ? { 'X-Conversa-Chave': vaultKey() } : {});

/** A chave que abre esta conversa: a própria (formato antigo) ou a do cofre. */
export function conversationKey(agent, acp) {
    if (!agent || !acp) return '';
    const k = keys.get(keyId(agent, acp));
    return fresh(k) ? k.key : vaultKey();
}

export function lockHeaders(agent, acp) {
    const key = conversationKey(agent, acp);
    return key ? { 'X-Conversa-Chave': key } : {};
}

/** "Trancar agora": esquece as chaves (todas as trancadas pedem a senha de novo). */
export function forgetConversationKey(agent, acp) {
    if (agent && acp) keys.delete(keyId(agent, acp));
}
export function lockVault() {
    vault = null;
    keys.clear();
    window.dispatchEvent(new CustomEvent('conversation-relock', { detail: { all: true } }));
}

function keep(agent, acp, data) {
    if (!data?.key) return;
    if (data.scope === 'cofre') {
        vault = { key: data.key, expiresAt: data.expiresAt };
        if (agent && acp) keys.delete(keyId(agent, acp));
    } else if (agent && acp) keys.set(keyId(agent, acp), { key: data.key, expiresAt: data.expiresAt });
}

const lockRoute = (agent, acp, tail = '') => `conversations/${encodeURIComponent(agent)}/${encodeURIComponent(acp)}/${tail}`;

/** O cofre já tem senha? */
export async function vaultStatus() {
    const r = await fetch(`${basePath()}/api/conversation-vault`, { credentials: 'same-origin', cache: 'no-store', headers: vaultHeaders() });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || `Erro ${r.status}`);
    return data;
}

/** As conversas trancadas (pede o cofre aberto). */
export async function fetchLockedConversations(agent) {
    const q = new URLSearchParams({ agent, locked: '1' });
    const r = await fetch(`${basePath()}/api/conversations?${q}`, { credentials: 'same-origin', cache: 'no-store', headers: vaultHeaders() });
    const data = await r.json().catch(() => ({}));
    if (r.status === 423) { vault = null; return null; }
    if (!r.ok) throw new Error(data.error || `Erro ${r.status}`);
    return data.conversations || [];
}

/** Confere a senha e guarda a chave. @returns {Promise<string|null>} o erro, ou null se abriu */
export async function unlockWithPassword(agent, acp, password) {
    try {
        keep(agent, acp, await send('POST', lockRoute(agent, acp, 'unlock'), { password }, vaultHeaders()));
        return null;
    } catch (e) {
        return e.message;
    }
}

// Sessão do app -> conversa (as rotas da sessão levam a chave da conversa dela)
const sessionConversation = new Map();
export function registerSessionConversation(sessionId, agent, acp) {
    sessionConversation.set(sessionId, { agent, acp });
}
export function lockHeadersForSession(sessionId) {
    const c = sessionConversation.get(sessionId);
    return c ? lockHeaders(c.agent, c.acp) : {};
}

const VAULT_MESSAGE = 'A mesma senha abre todas as conversas trancadas.';

/** Abre as trancadas (pede a senha). @returns {Promise<boolean>} aberto */
export async function askVaultUnlock() {
    if (vaultKey()) return true;
    const status = await vaultStatus().catch(() => ({ hasPassword: true }));
    if (!status.hasPassword) {
        toast('Nenhuma conversa trancada ainda. Use "Trancar" no menu de uma conversa.', { duration: 5000 });
        return false;
    }
    const values = await askPassword({
        title: 'Conversas trancadas',
        message: VAULT_MESSAGE,
        fields: [{ name: 'password', label: 'Senha' }],
        confirm: 'Abrir',
        check: async ({ password }) => {
            try {
                keep(null, null, await send('POST', 'conversation-vault/unlock', { password }));
                return null;
            } catch (e) {
                return e.message;
            }
        },
    });
    return !!values;
}

/** Pede a senha até acertar (ou cancelar). @returns {Promise<boolean>} aberta */
export async function askUnlock(agent, acp, { title = '' } = {}) {
    if (conversationKey(agent, acp)) return true;
    const values = await askPassword({
        title: 'Conversa trancada',
        message: title && title !== 'Conversa trancada' ? `Digite a senha para abrir "${title}".` : 'Digite a senha das conversas trancadas.',
        fields: [{ name: 'password', label: 'Senha' }],
        confirm: 'Abrir',
        check: async ({ password }) => {
            try {
                keep(agent, acp, await send('POST', lockRoute(agent, acp, 'unlock'), { password }, vaultHeaders()));
                return null;
            } catch (e) {
                return e.message;
            }
        },
    });
    return !!values;
}

/**
 * Trancar: a conversa some da lista e vai para "Conversas trancadas". Na primeira vez cria a senha
 * (a mesma para todas); depois só pede a senha se as trancadas não estiverem abertas nesta página.
 * @returns {Promise<boolean>}
 */
export async function lockConversation(agent, acp) {
    const route = lockRoute(agent, acp, 'lock');
    if (vaultKey()) {
        try {
            keep(agent, acp, await send('POST', route, {}, vaultHeaders()));
            return true;
        } catch { /* a chave caiu (senha trocada em outro aparelho): pede a senha */ vault = null; }
    }
    const { hasPassword } = await vaultStatus().catch(() => ({ hasPassword: true }));
    const values = await askPassword({
        title: hasPassword ? 'Trancar conversa' : 'Criar a senha das trancadas',
        message: hasPassword
            ? `Ela some da lista e fica em "Conversas trancadas". ${VAULT_MESSAGE}`
            : 'Esta senha vai abrir todas as conversas trancadas, aqui e em qualquer aparelho. Não dá para recuperar uma senha esquecida.',
        fields: [{ name: 'password', label: 'Senha', ...(hasPassword ? {} : { autocomplete: 'new-password' }) }],
        repeat: !hasPassword,
        minLength: hasPassword ? 0 : LOCK_MIN,
        confirm: 'Trancar',
        check: async ({ password }) => {
            try {
                keep(agent, acp, await send('POST', route, { password }));
                return null;
            } catch (e) {
                return e.message;
            }
        },
    });
    return !!values;
}

/** Trocar a senha de todas as trancadas (pede a atual). @returns {Promise<boolean>} */
export async function changeVaultPassword() {
    const values = await askPassword({
        title: 'Trocar a senha das trancadas',
        message: 'A senha nova abre todas as conversas trancadas. Os outros aparelhos vão pedir a senha de novo.',
        fields: [
            { name: 'current', label: 'Senha atual' },
            { name: 'password', label: 'Nova senha', autocomplete: 'new-password' },
        ],
        repeat: true,
        minLength: LOCK_MIN,
        confirm: 'Trocar',
        check: async ({ password, current }) => {
            try {
                keep(null, null, await send('POST', 'conversation-vault/password', { password, current }));
                return null;
            } catch (e) {
                return e.message;
            }
        },
    });
    return !!values;
}

/** Destrancar: a conversa volta para a lista normal. @returns {Promise<boolean>} */
export async function unlockConversationForGood(agent, acp, { title = '' } = {}) {
    if (!(await askUnlock(agent, acp, { title }))) return false;
    try {
        await send('POST', lockRoute(agent, acp, 'lock/remove'), {}, lockHeaders(agent, acp));
        keys.delete(keyId(agent, acp));
        return true;
    } catch (e) {
        toast(e.message, { tone: 'error' });
        return false;
    }
}

/** Avisa as abas abertas desta conversa que ela deve pedir a senha de novo. */
export function relockOpenTabs(agent, acp) {
    window.dispatchEvent(new CustomEvent('conversation-relock', { detail: { agent, acp } }));
}
