/**
 * conversations.js
 * A lista de conversas de um agente, igual em todo lugar (barra lateral, lista do celular, escolha da
 * conversa): vem do SQL do servidor, sem ligar agente nenhum.
 */
import { askPassword } from '../ui/prompt.js';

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

// ---------- conversa trancada com senha ----------
// A chave que o servidor dá ao acertar a senha fica só na memória desta página (recarregar pede de novo)

const keys = new Map(); // "agente/conversa" -> { key, expiresAt }
const keyId = (agent, acp) => `${agent}/${acp}`;
export const LOCK_MIN = 4;

/** A chave guardada desta conversa, se ainda vale. */
export function conversationKey(agent, acp) {
    if (!agent || !acp) return '';
    const k = keys.get(keyId(agent, acp));
    if (!k || k.expiresAt < Date.now() + 5000) return '';
    return k.key;
}

export function lockHeaders(agent, acp) {
    const key = conversationKey(agent, acp);
    return key ? { 'X-Conversa-Chave': key } : {};
}

/** "Trancar agora": esquece a chave (a conversa pede a senha de novo). */
export function forgetConversationKey(agent, acp) {
    keys.delete(keyId(agent, acp));
}

function keep(agent, acp, data) {
    if (data?.key) keys.set(keyId(agent, acp), { key: data.key, expiresAt: data.expiresAt });
}

const lockRoute = (agent, acp, tail = '') => `conversations/${encodeURIComponent(agent)}/${encodeURIComponent(acp)}/${tail}`;

/** Confere a senha e guarda a chave. @returns {Promise<string|null>} o erro, ou null se abriu */
export async function unlockWithPassword(agent, acp, password) {
    try {
        keep(agent, acp, await send('POST', lockRoute(agent, acp, 'unlock'), { password }));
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

/** Pede a senha até acertar (ou cancelar). @returns {Promise<boolean>} aberta */
export async function askUnlock(agent, acp, { title = '' } = {}) {
    if (conversationKey(agent, acp)) return true;
    const values = await askPassword({
        title: 'Conversa trancada',
        message: title && title !== 'Conversa trancada' ? `Digite a senha para abrir "${title}".` : 'Digite a senha desta conversa para abrir.',
        fields: [{ name: 'password', label: 'Senha' }],
        confirm: 'Abrir',
        check: async ({ password }) => {
            try {
                keep(agent, acp, await send('POST', lockRoute(agent, acp, 'unlock'), { password }));
                return null;
            } catch (e) {
                return e.message;
            }
        },
    });
    return !!values;
}

/** Trancar (sem senha ainda) ou trocar a senha (pede a atual). @returns {Promise<boolean>} */
export async function setConversationPassword(agent, acp, { locked = false } = {}) {
    const values = await askPassword({
        title: locked ? 'Trocar a senha' : 'Trancar com senha',
        message: locked ? '' : 'Quem abrir esta conversa vai precisar da senha, aqui e em qualquer aparelho. Não dá para recuperar uma senha esquecida.',
        fields: [
            ...(locked ? [{ name: 'current', label: 'Senha atual' }] : []),
            { name: 'password', label: locked ? 'Nova senha' : 'Senha', autocomplete: 'new-password' },
        ],
        repeat: true,
        minLength: LOCK_MIN,
        confirm: locked ? 'Trocar' : 'Trancar',
        check: async ({ password, current }) => {
            try {
                keep(agent, acp, await send('POST', lockRoute(agent, acp, 'lock'), { password, current }));
                return null;
            } catch (e) {
                return e.message;
            }
        },
    });
    return !!values;
}

/** Tirar a senha (pede a atual). @returns {Promise<boolean>} */
export async function removeConversationPassword(agent, acp) {
    const values = await askPassword({
        title: 'Tirar a senha',
        message: 'A conversa volta a abrir sem senha.',
        fields: [{ name: 'password', label: 'Senha atual' }],
        confirm: 'Tirar a senha',
        check: async ({ password }) => {
            try {
                await send('POST', lockRoute(agent, acp, 'lock/remove'), { password });
                keys.delete(keyId(agent, acp));
                return null;
            } catch (e) {
                return e.message;
            }
        },
    });
    return !!values;
}

/** Avisa as abas abertas desta conversa que ela deve pedir a senha de novo. */
export function relockOpenTabs(agent, acp) {
    window.dispatchEvent(new CustomEvent('conversation-relock', { detail: { agent, acp } }));
}
