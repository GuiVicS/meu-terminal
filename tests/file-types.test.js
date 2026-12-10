/**
 * Explorador de arquivos: tipos, rótulos e nomes cortados no meio (public/managers/fileTypes.js).
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { pathToFileURL } = require('url');

const load = () => import(pathToFileURL(path.join(__dirname, '..', 'public', 'managers', 'fileTypes.js')).href);

test('arquivos: o corte no meio nunca perde a extensão', async () => {
    const { truncateMiddle } = await load();
    const name = 'captura-de-tela-2026-12-10-as-17-55-muito-longa.png';
    const short = truncateMiddle(name, 24);
    assert.ok(short.length <= 24, short);
    assert.ok(short.endsWith('.png'), short);
    assert.ok(short.includes('…'), short);
    assert.strictEqual(truncateMiddle('curto.txt', 24), 'curto.txt');
});

test('arquivos: splitName separa o começo do final que fica sempre à vista', async () => {
    const { splitName } = await load();
    const [head, tail] = splitName('PROMPT-MEUTERMINAL-COMPLETO.md', 5);
    assert.strictEqual(head + tail, 'PROMPT-MEUTERMINAL-COMPLETO.md');
    assert.ok(tail.endsWith('.md'));
});

test('arquivos: rótulos de tipo em português, com fallback "Arquivo XYZ"', async () => {
    const { typeLabel, categoryOf } = await load();
    assert.strictEqual(typeLabel({ name: 'relatorio.pdf', type: 'file' }), 'Documento PDF');
    assert.strictEqual(typeLabel({ name: 'audio.ogg', type: 'file' }), 'Áudio OGG');
    assert.strictEqual(typeLabel({ name: 'fotos', type: 'dir' }), 'Pasta');
    assert.strictEqual(typeLabel({ name: 'dados.xyz', type: 'file' }), 'Arquivo XYZ');
    assert.strictEqual(categoryOf({ name: 'foto.JPG', type: 'file' }), 'image');
    assert.strictEqual(categoryOf({ name: 'deploy.sh', type: 'file' }), 'script');
});

test('arquivos: um ícone por categoria, com a classe de cor do tipo', async () => {
    const { fileIcon } = await load();
    const i = fileIcon({ name: 'video.mp4', type: 'file' }, { size: 20 });
    assert.strictEqual(i.category, 'video');
    assert.strictEqual(i.cls, 'ft-video');
    assert.match(i.svg, /^<svg class="ft" width="20"/);
});

test('arquivos: o CSS do explorador usa os tokens de linha e de tipo, sem preto fixo na borda', () => {
    const css = require('fs').readFileSync(path.join(__dirname, '..', 'public', 'styles.css'), 'utf8');
    const block = css.slice(css.indexOf('Explorador de arquivos (managers/filesSession.js)'));
    assert.ok(block.length > 1000, 'bloco do explorador ausente');
    assert.ok(!/border[^;{]*:\s*[^;]*#000\b/.test(block), 'borda preta fixa no explorador');
    for (const cat of ['folder', 'code', 'image', 'audio', 'video', 'pdf', 'unknown']) assert.match(block, new RegExp(`\\.ft-${cat} \\{`));
});
