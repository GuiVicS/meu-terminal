#!/usr/bin/env node
/**
 * Agente falso para os testes da API da IA: responde como claude, opencode ou agy (pelo nome com
 * que foi chamado) nos mesmos formatos de saída. Falha quando existe o arquivo
 * $FAKE_AI_DIR/fail-<agente> (conteúdo: "limite" | "erro" | "vazio").
 */
const fs = require('fs');
const path = require('path');

const name = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const dir = process.env.FAKE_AI_DIR || '/tmp/fake-ai';
let mode = '';
try { mode = fs.readFileSync(path.join(dir, `fail-${name}`), 'utf8').trim(); } catch { /* sem falha */ }
try { fs.appendFileSync(path.join(dir, 'calls.log'), `${name} ${JSON.stringify(args)}\n`); } catch { /* sem pasta */ }

const out = obj => process.stdout.write(JSON.stringify(obj) + '\n');
const readStdin = () => new Promise(resolve => {
    let s = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', c => { s += c; });
    process.stdin.on('end', () => resolve(s));
});
const answerFor = prompt => (/SOMENTE com um objeto JSON/.test(prompt)
    ? `Claro! Aqui está:\n\`\`\`json\n{"ok": true, "agente": "${name}"}\n\`\`\``
    : `Resposta do ${name}: ${prompt.split('\n').filter(Boolean).pop().slice(0, 80)} — ${'texto longo '.repeat(30).trim()}`);

(async () => {
    if (name === 'claude' && args[0] === 'auth') { out({ loggedIn: true, email: 'teste@exemplo', subscriptionType: 'max' }); return; }
    if (name === 'agy' && args[0] === 'models') { process.stdout.write('m1\tModelo 1\n'); return; }
    // Outros subcomandos (plugin, mcp, --version...) que o app chama: saem na hora
    const headless = (name === 'claude' && args.includes('-p')) || (name === 'opencode' && args[0] === 'run') || (name === 'agy' && args.includes('--input-format'));
    if (!headless) { out({}); return; }

    if (name === 'claude') {
        const prompt = await readStdin();
        if (mode === 'limite') { out({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your limit · resets 3pm" }); process.exit(1); }
        if (mode === 'erro') { process.stderr.write('falhou de propósito\n'); process.exit(2); }
        if (mode === 'vazio') { out({ type: 'result', subtype: 'success', is_error: false, result: '' }); return; }
        if (mode === 'lento') await new Promise(r => setTimeout(r, 60000));
        const text = answerFor(prompt);
        out({ type: 'system', subtype: 'init' });
        for (let i = 0; i < text.length; i += 40) {
            out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: text.slice(i, i + 40) } } });
            await new Promise(r => setTimeout(r, 5));
        }
        out({ type: 'result', subtype: 'success', is_error: false, result: text, usage: { input_tokens: 11, output_tokens: 22 } });
        return;
    }
    if (name === 'opencode') {
        const prompt = args[args.length - 1];
        if (mode === 'erro' || mode === 'limite') { out({ type: 'error', error: { name: 'APIError', data: { message: mode === 'limite' ? 'Rate limit exceeded (429)' : 'falhou' } } }); process.exit(1); }
        if (mode === 'vazio') return;
        out({ type: 'step_start', part: {} });
        out({ type: 'text', part: { type: 'text', text: answerFor(prompt) } });
        out({ type: 'step_finish', part: { tokens: { input: 7, output: 9, cache: { read: 0 } } } });
        return;
    }
    if (name === 'agy') {
        const line = await new Promise(resolve => {
            let s = '';
            process.stdin.setEncoding('utf8');
            process.stdin.on('data', c => { s += c; if (s.includes('\n')) resolve(s.split('\n')[0]); });
        });
        const prompt = JSON.parse(line).message.content;
        if (mode === 'erro' || mode === 'limite') { out({ event: 'result', result: { status: 'ERROR', error: mode === 'limite' ? 'quota exceeded' : 'falhou' } }); process.exit(1); }
        if (mode === 'vazio') { out({ event: 'result', result: { status: 'SUCCESS' } }); return; }
        out({ event: 'init', conversation_id: 'c1' });
        const text = answerFor(prompt);
        for (let i = 0; i < text.length; i += 50) out({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: text.slice(i, i + 50) } });
        out({ event: 'result', result: { status: 'SUCCESS' } });
        process.stdin.on('end', () => process.exit(0));
    }
})();
