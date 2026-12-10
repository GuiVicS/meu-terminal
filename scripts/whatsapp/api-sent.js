/**
 * api-sent.js
 * Ids das mensagens que OUTROS programas mandaram pela Evolution API com o mesmo número (por
 * exemplo, a ferramenta MCP `enviar_audio` que os agentes usam). O bot não tem como distingui-las
 * das suas: no WhatsApp Web todas chegam como fromMe, source "web" e id 3EB0…. Sem esta lista, um
 * áudio mandado pela ferramenta voltava transcrito como se você tivesse falado.
 *
 * Formato: um id por linha, só acrescentando (vários processos escrevem sem trava).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const KEEP_LINES = 500;

function apiSentFile(env = process.env) {
    return env.WHATSAPP_API_SENT_FILE || path.join(os.homedir(), '.meuterminal', 'whatsapp', 'enviados-api.txt');
}

/** Ids gravados (só os últimos KEEP_LINES). Arquivo ausente ou ilegível = nenhum. */
function readApiSentIds(file = apiSentFile()) {
    let txt;
    try { txt = fs.readFileSync(file, 'utf8'); } catch { return new Set(); }
    return new Set(txt.split('\n').map(s => s.trim()).filter(Boolean).slice(-KEEP_LINES));
}

/** Acrescenta um id; quando passa de 2×KEEP_LINES linhas, reescreve só as últimas. */
function recordApiSentId(id, file = apiSentFile()) {
    if (!id || typeof id !== 'string' || /\s/.test(id)) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, id + '\n');
    try {
        const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
        if (lines.length > KEEP_LINES * 2) fs.writeFileSync(file, lines.slice(-KEEP_LINES).join('\n') + '\n');
    } catch { /* aparar é só economia */ }
}

module.exports = { apiSentFile, readApiSentIds, recordApiSentId, KEEP_LINES };
