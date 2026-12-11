/**
 * conversation-lock.js
 * Conversas trancadas: TODAS usam a mesma senha (o "cofre"). A conversa trancada guarda só a marca
 * 'cofre' em lock_hash; o hash da senha (scrypt com sal) fica uma vez só, no meta 'conversation-vault'.
 * Acertar a senha dá UMA chave que abre todas as trancadas (e a lista delas, que fica escondida).
 * Conversas trancadas antes disto (uma senha por conversa, lock_hash 'scrypt$...') continuam abrindo
 * com a senha própria até passarem para o cofre.
 *
 * Tranca de conversa com senha (formato antigo). A senha não é guardada: só o hash (scrypt com sal) na coluna
 * lock_hash de agent_conversations. Quem acerta a senha recebe uma chave temporária (HMAC), que a
 * tela manda de volta ao abrir a conversa, ao enviar mensagem, ao renomear ou apagar.
 *
 * A chave vale 6 horas e só enquanto o servidor estiver no ar (o segredo nasce com o processo):
 * depois de reiniciar ou de trocar a senha, pede a senha de novo. Errar 5 vezes bloqueia 5 minutos.
 */
const crypto = require('crypto');

const KEY_TTL = 6 * 60 * 60 * 1000;
const MAX_TRIES = 5;
const BLOCK_MS = 5 * 60 * 1000;
const MIN_LEN = 4;
const MAX_LEN = 200;

const secret = crypto.randomBytes(32);
const tries = new Map(); // "agente/conversa" -> { count, until }

const id = (agent, acp) => `${agent}/${acp}`;

function hashPassword(password) {
    const salt = crypto.randomBytes(16);
    const hash = crypto.scryptSync(String(password), salt, 32);
    return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

function checkPassword(password, stored) {
    const [kind, salt, hash] = String(stored || '').split('$');
    if (kind !== 'scrypt' || !salt || !hash) return false;
    const expected = Buffer.from(hash, 'base64');
    const got = crypto.scryptSync(String(password), Buffer.from(salt, 'base64'), expected.length);
    return crypto.timingSafeEqual(got, expected);
}

/** Senha aceitável? Devolve o problema, ou null. */
function badPassword(password) {
    if (typeof password !== 'string' || password.length < MIN_LEN) return `A senha precisa ter pelo menos ${MIN_LEN} caracteres.`;
    if (password.length > MAX_LEN) return 'Senha longa demais.';
    return null;
}

// A chave depende do hash atual: trocar ou tirar a senha invalida as chaves antigas
const sign = (agent, acp, stored, exp) => crypto.createHmac('sha256', secret).update(`${id(agent, acp)}|${stored}|${exp}`).digest('base64url');

function issueKey(agent, acp, stored) {
    const exp = Date.now() + KEY_TTL;
    return { key: `${exp}.${sign(agent, acp, stored, exp)}`, expiresAt: exp };
}

// ---------- cofre: uma senha para todas ----------
const VAULT = 'cofre';
const signVault = (vaultHash, exp) => crypto.createHmac('sha256', secret).update(`${VAULT}|${vaultHash}|${exp}`).digest('base64url');

/** Chave do cofre (abre todas as trancadas). Trocar a senha invalida as chaves antigas. */
function issueVaultKey(vaultHash) {
    const exp = Date.now() + KEY_TTL;
    return { key: `v.${exp}.${signVault(vaultHash, exp)}`, expiresAt: exp, scope: VAULT };
}

function vaultKeyValid(vaultHash, key) {
    if (!vaultHash) return false;
    const [tag, expText, mac] = String(key || '').split('.');
    const exp = Number(expText);
    if (tag !== 'v' || !mac || !Number.isFinite(exp) || exp < Date.now()) return false;
    const want = Buffer.from(signVault(vaultHash, exp));
    const got = Buffer.from(mac);
    return want.length === got.length && crypto.timingSafeEqual(want, got);
}

/** Senha do cofre, com o mesmo limite de tentativas (5 erros = 5 min). */
const verifyVaultOrThrow = (vaultHash, password) => verifyOrThrow(VAULT, '*', vaultHash, password);

function keyValid(agent, acp, stored, key, vaultHash = null) {
    if (!stored) return true;
    if (stored === VAULT) return vaultKeyValid(vaultHash, key);
    const [expText, mac] = String(key || '').split('.');
    const exp = Number(expText);
    if (!mac || !Number.isFinite(exp) || exp < Date.now()) return false;
    const want = Buffer.from(sign(agent, acp, stored, exp));
    const got = Buffer.from(mac);
    return want.length === got.length && crypto.timingSafeEqual(want, got);
}

/** Erros seguidos: depois de 5, espera. Devolve os segundos de espera, ou 0. */
function blockedFor(agent, acp) {
    const t = tries.get(id(agent, acp));
    return t && t.until > Date.now() ? Math.ceil((t.until - Date.now()) / 1000) : 0;
}

function noteTry(agent, acp, ok) {
    const k = id(agent, acp);
    if (ok) {
        tries.delete(k);
        return;
    }
    const t = tries.get(k) || { count: 0, until: 0 };
    t.count++;
    if (t.count >= MAX_TRIES) {
        t.count = 0;
        t.until = Date.now() + BLOCK_MS;
    }
    tries.set(k, t);
}

/**
 * Confere a senha com limite de tentativas. Lança um erro com status (401 senha errada, 429 bloqueado).
 */
function verifyOrThrow(agent, acp, stored, password) {
    const wait = blockedFor(agent, acp);
    if (wait) throw Object.assign(new Error(`Muitas tentativas erradas. Tente de novo em ${Math.ceil(wait / 60)} min.`), { status: 429 });
    const ok = checkPassword(password, stored);
    noteTry(agent, acp, ok);
    if (!ok) throw Object.assign(new Error('Senha errada.'), { status: 401 });
}

module.exports = { VAULT, issueVaultKey, vaultKeyValid, verifyVaultOrThrow, hashPassword, checkPassword, badPassword, issueKey, keyValid, verifyOrThrow, KEY_TTL, MIN_LEN };
