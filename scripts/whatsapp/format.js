/**
 * format.js
 * Converte respostas em Markdown (o que os agentes escrevem) para o formato do WhatsApp e divide
 * textos longos em partes. As respostas do bot sempre começam com a marca *Agente*.
 */

const MARK = '*Agente*';
const MAX_PART = 3500;

/** Instrução enviada ao agente: escrever curto e no formato do WhatsApp. */
function styleInstruction(maxChars) {
    return [
        '[Instruções do canal: esta conversa acontece pelo WhatsApp.',
        'Escreva no formato do WhatsApp: *negrito* com um asterisco, _itálico_, ~tachado~, ```código```, listas com • ou 1.',
        'Não use títulos com #, tabelas, nem links em Markdown [texto](url).',
        `Comece pela conclusão. Seja enxuto: mire em até ~${maxChars} caracteres, podendo passar quando o conteúdo exigir, sem perder o sentido.`,
        'Para mandar um arquivo que você criou (imagem, PDF, vídeo, planilha), cite o caminho absoluto dele na resposta.]',
    ].join(' ');
}

const SHORT_REMINDER = '[WhatsApp: resposta curta, formato WhatsApp, conclusão primeiro.]';

/** Tabela Markdown -> linhas "• a — b — c" (a linha de cabeçalho vira negrito). */
function convertTables(text) {
    const lines = text.split('\n');
    const out = [];
    for (let i = 0; i < lines.length; i++) {
        const isRow = l => /^\s*\|.*\|\s*$/.test(l || '');
        const isSep = l => /^\s*\|?[\s:|-]+\|?\s*$/.test(l || '') && /-/.test(l || '');
        if (isRow(lines[i]) && isSep(lines[i + 1])) {
            const cells = l => l.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
            out.push(`*${cells(lines[i]).join(' · ')}*`);
            i += 1;
            while (isRow(lines[i + 1])) {
                i += 1;
                out.push(`• ${cells(lines[i]).filter(Boolean).join(' — ')}`);
            }
            continue;
        }
        out.push(lines[i]);
    }
    return out.join('\n');
}

/** Markdown -> WhatsApp. Blocos de código ficam intactos. */
function toWhatsApp(md) {
    const parts = String(md || '').replace(/\r\n/g, '\n').split(/(```[\s\S]*?```)/g);
    return parts.map((part, i) => {
        if (i % 2 === 1) return part.replace(/^```[\w+-]*\n/, '```\n');
        let t = convertTables(part);
        t = t.replace(/^#{1,6}\s+(.+?)\s*#*$/gm, (_, h) => `*${h.replace(/\*+/g, '').trim()}*`);
        t = t.replace(/\*\*\*(.+?)\*\*\*/g, '*_$1_*');
        t = t.replace(/\*\*(.+?)\*\*/g, '*$1*');
        t = t.replace(/__(.+?)__/g, '*$1*');
        t = t.replace(/~~(.+?)~~/g, '~$1~');
        t = t.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_, alt, url) => (alt ? `${alt}: ${url}` : url));
        t = t.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label, url) => (label === url ? url : `${label}: ${url}`));
        t = t.replace(/^(\s*)[-*+]\s+/gm, '$1• ');
        t = t.replace(/^\s*(-{3,}|\*{3,}|_{3,})\s*$/gm, '');
        t = t.replace(/^>\s?/gm, '> ');
        return t;
    }).join('').replace(/\n{3,}/g, '\n\n').trim();
}

/** Divide em partes de até `max` caracteres, quebrando em parágrafo/linha; numera (1/3). */
function split(text, max = MAX_PART) {
    const body = String(text || '').trim();
    if (body.length <= max) return [body];
    const parts = [];
    let rest = body;
    while (rest.length > max) {
        let cut = rest.lastIndexOf('\n\n', max);
        if (cut < max * 0.5) cut = rest.lastIndexOf('\n', max);
        if (cut < max * 0.5) cut = rest.lastIndexOf(' ', max);
        if (cut < max * 0.5) cut = max;
        let chunk = rest.slice(0, cut);
        // Não deixa um bloco de código aberto entre duas partes
        if ((chunk.match(/```/g) || []).length % 2 === 1) {
            chunk += '\n```';
            rest = '```\n' + rest.slice(cut).replace(/^\s+/, '');
        } else {
            rest = rest.slice(cut).replace(/^\s+/, '');
        }
        parts.push(chunk.trim());
    }
    if (rest.trim()) parts.push(rest.trim());
    return parts.map((p, i) => `${p}\n\n_(${i + 1}/${parts.length})_`);
}

/** Mensagem do bot: marca + texto. */
const withMark = text => (String(text).startsWith('\n') ? `${MARK}${text}` : `${MARK} ${text}`).trim();

/** A mensagem foi escrita pelo bot? (as do bot começam com a marca) */
const isBotText = text => String(text || '').trimStart().startsWith(MARK);

module.exports = { MARK, styleInstruction, SHORT_REMINDER, toWhatsApp, split, withMark, isBotText, convertTables };
