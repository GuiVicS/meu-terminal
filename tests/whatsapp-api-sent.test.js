const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { readApiSentIds, recordApiSentId, apiSentFile, KEEP_LINES } = require('../scripts/whatsapp/api-sent');
const { WhatsAppBot } = require('../scripts/whatsapp/bot');

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mt-wa-')), 'sub', 'ids.txt');

test('arquivo ausente: nenhum id', () => {
    assert.strictEqual(readApiSentIds(tmp()).size, 0);
});

test('grava, lê e apara os ids', () => {
    const f = tmp();
    recordApiSentId('3EB0AAA', f);
    recordApiSentId('', f);
    recordApiSentId('com espaço', f);
    assert.deepStrictEqual([...readApiSentIds(f)], ['3EB0AAA']);
    for (let i = 0; i < KEEP_LINES * 2 + 5; i++) recordApiSentId(`ID${i}`, f);
    assert.ok(fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).length <= KEEP_LINES * 2);
    assert.ok(readApiSentIds(f).has(`ID${KEEP_LINES * 2 + 4}`));
});

test('caminho pode vir do ambiente', () => {
    assert.strictEqual(apiSentFile({ WHATSAPP_API_SENT_FILE: '/x/y.txt' }), '/x/y.txt');
});

function botWith(records, apiFile) {
    process.env.WHATSAPP_API_SENT_FILE = apiFile;
    const store = { 'whatsapp-config': JSON.stringify({ listenMode: false }) }; // modo "só eu"
    const gateway = { on() {} };
    const meta = { get: k => store[k], set: (k, v) => { store[k] = v; } };
    const bot = new WhatsAppBot({ gateway, accounts: {}, meta, dataDir: os.tmpdir(), home: os.tmpdir() });
    bot.client = () => ({ recentMessages: async () => records });
    const handled = [];
    bot.handle = async r => { handled.push(r.key.id); };
    return { bot, handled };
}

const msg = (id, ageS, text = 'oi') => ({
    key: { id, fromMe: true }, messageTimestamp: Math.floor(Date.now() / 1000 - ageS), message: { conversation: text },
});

test('o bot ignora o que outro programa mandou pela API e atende o resto', async () => {
    const f = tmp();
    recordApiSentId('API1', f);
    const { bot, handled } = botWith([msg('API1', 30), msg('EU1', 30)], f);
    await bot.poll();
    await bot.chain;
    assert.deepStrictEqual(handled, ['EU1']);
    delete process.env.WHATSAPP_API_SENT_FILE;
});

test('mensagem de agora espera a próxima leitura (o id ainda pode estar a caminho)', async () => {
    const f = tmp();
    const records = [msg('NOVA', 0)];
    const { bot, handled } = botWith(records, f);
    await bot.poll();
    await bot.chain;
    assert.deepStrictEqual(handled, []);
    recordApiSentId('NOVA', f);
    records[0].messageTimestamp -= 10;
    await bot.poll();
    await bot.chain;
    assert.deepStrictEqual(handled, []);
    delete process.env.WHATSAPP_API_SENT_FILE;
});
