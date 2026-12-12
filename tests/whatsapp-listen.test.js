const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { ChatListener, parseTrigger, senderOf, isAllowed, phoneKey, formatWindow, protocolOf } = require('../scripts/whatsapp/listen');
const { guestArgs } = require('../scripts/whatsapp/guest');

const GROUP = '120363000000000001@g.us';

// Formatos reais da Evolution (grupo com LID)
const fromGuest = (id, text, extra = {}) => ({
    key: { id, fromMe: false, remoteJid: GROUP, participant: '100000000000001@lid', addressingMode: 'lid', participantAlt: '5511987654321@s.whatsapp.net' },
    pushName: 'Ana Souza', messageTimestamp: 2000000000 + Number(id.replace(/\D/g, '') || 0),
    message: { conversation: text }, ...extra,
});
const fromOwner = (id, text) => ({
    key: { id, fromMe: true, remoteJid: GROUP, participant: '200000000000002@lid' },
    pushName: 'Dono Teste', messageTimestamp: 2000000000 + Number(id.replace(/\D/g, '') || 0),
    message: { conversation: text },
});

function fakeBot(cfg = {}) {
    const said = [];
    const reacted = [];
    const config = { trigger: '-ia', allowed: [], guestFull: false, maxChars: 800, ...cfg };
    return {
        dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'mt-ouvir-')),
        sentIds: new Set(), said, reacted, commands: [],
        log() {}, python: () => '',
        config: () => config,
        updateConfig(patch) { Object.assign(config, patch); },
        react: async (r, e) => { reacted.push([r.key.id, e]); },
        replyIn: async (chat, text, opts = {}) => { said.push({ text, quoted: opts.quoted?.key?.id || null }); return { key: { id: `S${said.length}` } }; },
        chainCommand(text) { this.commands.push(text); },
    };
}

test('comando: começa com -ia, com ou sem pedido', () => {
    assert.strictEqual(parseTrigger('-ia', '-ia'), '');
    assert.strictEqual(parseTrigger('-IA resume aí', '-ia'), 'resume aí');
    assert.strictEqual(parseTrigger('-ia: faz o orçamento', '-ia'), 'faz o orçamento');
    assert.strictEqual(parseTrigger('-iana', '-ia'), null);
    assert.strictEqual(parseTrigger('olha o -ia aqui', '-ia'), null);
});

test('quem mandou: LID com número alternativo', () => {
    const s = senderOf(fromGuest('A1', 'oi'), GROUP);
    assert.strictEqual(s.id, '100000000000001@lid');
    assert.strictEqual(s.phone, '5511987654321');
    assert.strictEqual(s.name, 'Ana Souza');
    assert.strictEqual(s.me, false);
});

test('liberados: número com ou sem o 9, ou o id do WhatsApp', () => {
    const s = { id: '100000000000001@lid', phone: '5511987654321' };
    assert.ok(isAllowed(s, ['5511987654321']));
    assert.ok(isAllowed(s, ['551187654321'])); // sem o 9
    assert.ok(isAllowed(s, ['100000000000001@lid']));
    assert.ok(!isAllowed(s, ['5511900000000']));
    assert.ok(!isAllowed(s, []));
    assert.strictEqual(phoneKey('5511987654321'), phoneKey('551187654321'));
});

test('edição e mensagem apagada', () => {
    assert.deepStrictEqual(protocolOf({ message: { protocolMessage: { type: 0, key: { id: 'X' } } } }), { revoke: 'X' });
    const ed = protocolOf({ message: { protocolMessage: { type: 14, key: { id: 'Y' }, editedMessage: { conversation: 'novo' } } } });
    assert.deepStrictEqual(ed, { edit: 'Y', text: 'novo' });
});

test('janela: nomes, citação e menções', () => {
    const text = formatWindow([
        { id: '1', at: 2000000000, who: 'Ana', kind: 'text', text: 'fala @5511987654321', me: false },
        { id: '2', at: 2000000060, who: 'Dono', kind: 'text', text: 'blz', me: true, quote: { who: 'Ana', text: 'fala' } },
    ], { people: { 5511987654321: 'Ana' } });
    assert.match(text, /Ana: fala @Ana/);
    assert.match(text, /Dono \(dono\): blz/);
    assert.match(text, /↳ respondendo a Ana: "fala"/);
});

test('ouve todos, guarda, e o -ia do convidado não liberado só ganha 🔒', () => {
    const bot = fakeBot();
    const l = new ChatListener({ bot, chat: { id: GROUP, name: 'MeuTerminal', main: true } });
    l.pump = () => {};
    l.ingest(fromGuest('A1', 'preciso de um orçamento'));
    l.ingest(fromOwner('A2', 'beleza, vou ver'));
    assert.strictEqual(l.state.buffer.length, 2);
    l.ingest(fromGuest('A3', '-ia faz o orçamento'));
    assert.deepStrictEqual(bot.reacted, [['A3', '🔒']]);
    assert.strictEqual(l.state.buffer.length, 2, 'o comando recusado não entra');
    assert.strictEqual(l.state.queue.length, 0);
});

test('-ia do dono leva tudo desde a última resposta e zera o caderno', () => {
    const bot = fakeBot();
    const l = new ChatListener({ bot, chat: { id: GROUP, name: 'MeuTerminal', main: true } });
    l.pump = () => {};
    l.ingest(fromGuest('B1', 'quanto fica 100 camisetas?'));
    l.ingest(fromOwner('B2', '-ia responde ele'));
    assert.strictEqual(l.state.queue.length, 1);
    const job = l.state.queue[0];
    assert.strictEqual(job.role, 'owner');
    assert.strictEqual(job.pedido, 'responde ele');
    assert.deepStrictEqual(job.entries.map(e => e.id), ['B1']);
    assert.strictEqual(l.state.buffer.length, 0);
    l.ingest(fromGuest('B3', 'e 200?'));
    assert.deepStrictEqual(l.state.buffer.map(e => e.id), ['B3']);
});

test('convidado liberado aciona; outros comandos do dono vão para o bot', () => {
    const bot = fakeBot({ allowed: ['5511987654321'] });
    const l = new ChatListener({ bot, chat: { id: GROUP, name: 'MeuTerminal', main: true } });
    l.pump = () => {};
    l.ingest(fromGuest('C1', '-ia'));
    assert.strictEqual(l.state.queue[0].role, 'guest');
    assert.strictEqual(l.state.queue[0].pedido, '');
    l.ingest(fromOwner('C2', '-pasta projeto-x'));
    assert.deepStrictEqual(bot.commands, ['-pasta projeto-x']);
});

test('resposta citando mensagem: guarda quem e o quê', () => {
    const bot = fakeBot();
    const l = new ChatListener({ bot, chat: { id: GROUP, name: 'MeuTerminal', main: true } });
    l.ingest(fromOwner('D1', 'o prazo é sexta'));
    const reply = fromGuest('D2', '', {
        message: { extendedTextMessage: { text: 'sexta não dá', contextInfo: { stanzaId: 'D1', participant: '200000000000002@lid', quotedMessage: { conversation: 'o prazo é sexta' } } } },
    });
    l.ingest(reply);
    const e = l.state.buffer.find(x => x.id === 'D2');
    assert.deepStrictEqual({ who: e.quote.who, text: e.quote.text }, { who: 'Dono Teste', text: 'o prazo é sexta' });
});

test('-liberar respondendo a mensagem da pessoa', async () => {
    const bot = fakeBot();
    const l = new ChatListener({ bot, chat: { id: GROUP, name: 'MeuTerminal', main: true } });
    l.ingest(fromGuest('E1', 'oi'));
    const cmd = fromOwner('E2', '-liberar');
    cmd.message = { extendedTextMessage: { text: '-liberar', contextInfo: { stanzaId: 'E1', participant: '100000000000001@lid', quotedMessage: { conversation: 'oi' } } } };
    l.ingest(cmd);
    await new Promise(r => setImmediate(r));
    assert.deepStrictEqual(bot.config().allowed, ['5511987654321']);
    assert.match(bot.said.at(-1).text, /Ana Souza\* pode me acionar/);
});

test('apagar e editar mudam o que foi guardado', () => {
    const bot = fakeBot();
    const l = new ChatListener({ bot, chat: { id: GROUP, main: true } });
    l.ingest(fromGuest('F1', 'errado'));
    l.ingest(fromGuest('F2', 'segredo'));
    l.ingest({ ...fromGuest('F3', ''), message: { protocolMessage: { type: 14, key: { id: 'F1' }, editedMessage: { conversation: 'certo' } } } });
    l.ingest({ ...fromGuest('F4', ''), message: { protocolMessage: { type: 0, key: { id: 'F2' } } } });
    assert.strictEqual(l.state.buffer[0].text, 'certo');
    assert.ok(l.state.buffer[1].deleted && !l.state.buffer[1].text);
    assert.strictEqual(l.state.buffer.length, 2);
});

test('estado sobrevive a reinício', () => {
    const bot = fakeBot();
    const l = new ChatListener({ bot, chat: { id: GROUP, main: true } });
    l.ingest(fromGuest('G1', 'guardado'));
    l.save();
    const again = new ChatListener({ bot, chat: { id: GROUP, main: true } });
    assert.strictEqual(again.state.buffer[0].text, 'guardado');
});

test('convidado: Claude fechado, sem terminal nem MCP', () => {
    const a = guestArgs({ sessionId: 'x', resume: false });
    assert.strictEqual(a[a.indexOf('--tools') + 1], 'Read');
    assert.ok(a.includes('--strict-mcp-config'));
    assert.strictEqual(a[a.indexOf('--permission-mode') + 1], 'dontAsk');
    assert.strictEqual(a[a.indexOf('--setting-sources') + 1], '');
    assert.deepStrictEqual(guestArgs({ sessionId: 'x', resume: true }).slice(-2), ['--resume', 'x']);
});
