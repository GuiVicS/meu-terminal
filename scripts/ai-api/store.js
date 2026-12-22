/**
 * ai-api/store.js
 * Chaves da "API da IA" (endpoints /v1 compatíveis com OpenAI e Anthropic que respondem rodando
 * um agente de terminal) e o registro de cada chamada. Mesma conexão SQLite do SessionStore.
 * A chave só existe inteira na resposta da criação: aqui fica o sha256 e um prefixo visível.
 */
const crypto = require('crypto');

const AGENTS = ['claude', 'opencode', 'agy', 'aleatorio'];
const KEY_PREFIX = 'mt-ia-';
const LOG_KEEP_PER_KEY = 300;

const hashKey = key => crypto.createHash('sha256').update(String(key)).digest('hex');

function toKey(row) {
    if (!row) return null;
    return {
        id: row.id,
        name: row.name,
        prefix: row.prefix,
        agent: row.agent,
        model: row.model || '',
        cwd: row.cwd || '',
        allowTools: !!row.allow_tools,
        createdAt: row.created_at,
        lastUsedAt: row.last_used_at || null,
        revokedAt: row.revoked_at || null,
        revoked: !!row.revoked_at,
    };
}

class AiApiStore {
    /** @param {import('node:sqlite').DatabaseSync} db */
    constructor(db) {
        this.db = db;
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS ia_api_keys (
                id            TEXT PRIMARY KEY,
                name          TEXT NOT NULL,
                prefix        TEXT NOT NULL,
                hash          TEXT NOT NULL UNIQUE,
                agent         TEXT NOT NULL,
                model         TEXT,
                cwd           TEXT,
                allow_tools   INTEGER NOT NULL DEFAULT 0,
                created_at    INTEGER NOT NULL,
                last_used_at  INTEGER,
                revoked_at    INTEGER
            );
            CREATE TABLE IF NOT EXISTS ia_api_log (
                id            INTEGER PRIMARY KEY AUTOINCREMENT,
                key_id        TEXT NOT NULL,
                at            INTEGER NOT NULL,
                endpoint      TEXT NOT NULL,
                agent         TEXT,
                stream        INTEGER NOT NULL DEFAULT 0,
                duration_ms   INTEGER NOT NULL DEFAULT 0,
                status        TEXT NOT NULL,
                error         TEXT,
                tokens_in     INTEGER,
                tokens_out    INTEGER
            );
            CREATE INDEX IF NOT EXISTS ia_api_log_key ON ia_api_log (key_id, id);
        `);
    }

    list() {
        return this.db.prepare('SELECT * FROM ia_api_keys ORDER BY created_at DESC').all().map(toKey);
    }

    get(id) {
        return toKey(this.db.prepare('SELECT * FROM ia_api_keys WHERE id = ?').get(String(id)));
    }

    /** @returns {{ key: object, secret: string }} secret = a chave inteira (só agora) */
    create({ name, agent, model = '', cwd = '', allowTools = false }) {
        const cleanName = String(name || '').trim().slice(0, 80);
        if (!cleanName) throw Object.assign(new Error('Dê um nome à chave.'), { status: 400 });
        if (!AGENTS.includes(agent)) throw Object.assign(new Error('Agente inválido.'), { status: 400 });
        const cleanModel = String(model || '').trim().slice(0, 120);
        if (cleanModel && !/^[\w.:/@+-]+$/.test(cleanModel)) throw Object.assign(new Error('Modelo inválido.'), { status: 400 });
        const cleanCwd = String(cwd || '').trim().slice(0, 500);
        if (cleanCwd && !cleanCwd.startsWith('/') && !cleanCwd.startsWith('~')) {
            throw Object.assign(new Error('A pasta precisa ser um caminho absoluto (ou começar com ~).'), { status: 400 });
        }
        const secret = KEY_PREFIX + crypto.randomBytes(32).toString('base64url');
        const id = crypto.randomUUID();
        this.db.prepare(`INSERT INTO ia_api_keys (id, name, prefix, hash, agent, model, cwd, allow_tools, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(id, cleanName, secret.slice(0, KEY_PREFIX.length + 6), hashKey(secret), agent, cleanModel || null, cleanCwd || null, allowTools ? 1 : 0, Date.now());
        return { key: this.get(id), secret };
    }

    revoke(id) {
        return this.db.prepare('UPDATE ia_api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(Date.now(), String(id)).changes > 0;
    }

    /** Apaga de vez (só chaves já revogadas), com o registro. */
    remove(id) {
        const changes = this.db.prepare('DELETE FROM ia_api_keys WHERE id = ? AND revoked_at IS NOT NULL').run(String(id)).changes;
        if (changes) this.db.prepare('DELETE FROM ia_api_log WHERE key_id = ?').run(String(id));
        return changes > 0;
    }

    /** A chave ativa que corresponde a este segredo, ou null. */
    verify(secret) {
        if (typeof secret !== 'string' || !secret.startsWith(KEY_PREFIX) || secret.length > 200) return null;
        const row = this.db.prepare('SELECT * FROM ia_api_keys WHERE hash = ? AND revoked_at IS NULL').get(hashKey(secret));
        return toKey(row);
    }

    touch(id) {
        this.db.prepare('UPDATE ia_api_keys SET last_used_at = ? WHERE id = ?').run(Date.now(), id);
    }

    log({ keyId, endpoint, agent = null, stream = false, durationMs = 0, status, error = null, tokensIn = null, tokensOut = null }) {
        this.db.prepare(`INSERT INTO ia_api_log (key_id, at, endpoint, agent, stream, duration_ms, status, error, tokens_in, tokens_out)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(keyId, Date.now(), endpoint, agent, stream ? 1 : 0, Math.round(durationMs), status, error ? String(error).slice(0, 500) : null, tokensIn, tokensOut);
        this.db.prepare(`DELETE FROM ia_api_log WHERE key_id = ? AND id NOT IN
            (SELECT id FROM ia_api_log WHERE key_id = ? ORDER BY id DESC LIMIT ${LOG_KEEP_PER_KEY})`).run(keyId, keyId);
    }

    recentLog(keyId, limit = 50) {
        return this.db.prepare('SELECT * FROM ia_api_log WHERE key_id = ? ORDER BY id DESC LIMIT ?')
            .all(String(keyId), Math.min(Math.max(1, Number(limit) || 50), LOG_KEEP_PER_KEY))
            .map(r => ({
                at: r.at, endpoint: r.endpoint, agent: r.agent, stream: !!r.stream, durationMs: r.duration_ms,
                status: r.status, error: r.error, tokensIn: r.tokens_in, tokensOut: r.tokens_out,
            }));
    }
}

module.exports = { AiApiStore, AGENTS, KEY_PREFIX, hashKey };
