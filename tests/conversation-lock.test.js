/**
 * Conversa trancada com senha (scripts/agents/conversation-lock.js).
 */
const test = require('node:test');
const assert = require('node:assert');
const lock = require('../scripts/agents/conversation-lock');

test('tranca: a senha não fica guardada e só ela confere', () => {
    const h = lock.hashPassword('abcd1234');
    assert.ok(!h.includes('abcd1234'));
    assert.ok(lock.checkPassword('abcd1234', h));
    assert.ok(!lock.checkPassword('abcd1235', h));
    assert.notStrictEqual(lock.hashPassword('abcd1234'), h, 'cada hash tem sal próprio');
});

test('tranca: senha curta é recusada', () => {
    assert.ok(lock.badPassword('12'));
    assert.strictEqual(lock.badPassword('1234'), null);
});

test('tranca: a chave vale só para a conversa e a senha que a geraram', () => {
    const h = lock.hashPassword('abcd1234');
    const { key } = lock.issueKey('claude', 'c1', h);
    assert.ok(lock.keyValid('claude', 'c1', h, key));
    assert.ok(!lock.keyValid('claude', 'c2', h, key), 'outra conversa');
    assert.ok(!lock.keyValid('claude', 'c1', lock.hashPassword('outra123'), key), 'senha trocada');
    assert.ok(!lock.keyValid('claude', 'c1', h, ''), 'sem chave');
    assert.ok(!lock.keyValid('claude', 'c1', h, `${Date.now() - 1}.${key.split('.')[1]}`), 'vencida ou alterada');
    assert.ok(lock.keyValid('claude', 'c1', null, ''), 'sem tranca: aberta');
});

test('tranca: 5 senhas erradas bloqueiam, mesmo a certa', () => {
    const h = lock.hashPassword('abcd1234');
    for (let i = 0; i < 5; i++) assert.throws(() => lock.verifyOrThrow('claude', 'bloq', h, 'errada'), e => e.status === 401);
    assert.throws(() => lock.verifyOrThrow('claude', 'bloq', h, 'abcd1234'), e => e.status === 429);
    assert.doesNotThrow(() => lock.verifyOrThrow('claude', 'outra', h, 'abcd1234'));
});

test('cofre: uma chave abre todas as trancadas e só elas', () => {
    const hash = lock.hashPassword('senha-unica');
    const { key, scope } = lock.issueVaultKey(hash);
    assert.equal(scope, 'cofre');
    assert.ok(lock.keyValid('claude', 'a', lock.VAULT, key, hash));
    assert.ok(lock.keyValid('codex', 'b', lock.VAULT, key, hash));
    assert.ok(!lock.keyValid('claude', 'a', lock.VAULT, key, lock.hashPassword('outra')), 'senha trocada: chave velha não vale');
    assert.ok(!lock.keyValid('claude', 'a', lock.hashPassword('x1234'), key, hash), 'não abre trancada do formato antigo');
    assert.ok(!lock.keyValid('claude', 'a', lock.VAULT, '', hash));
    assert.ok(!lock.vaultKeyValid(null, key), 'sem senha criada: nada abre');
});
