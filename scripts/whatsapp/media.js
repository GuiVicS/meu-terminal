/**
 * media.js
 * Transforma uma mensagem recebida do WhatsApp no que o agente entende: texto, imagens (base64)
 * e arquivos salvos no servidor. Áudio e vídeo são transcritos; vídeo ganha uma folha de quadros;
 * PDF/Word/Excel/PowerPoint viram texto; ZIP é extraído.
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const MAX_BYTES = 100 * 1024 * 1024; // acima disso só salva, sem converter
const MAX_INLINE_TEXT = 20000; // texto de documento que vai junto na mensagem (o resto fica no .txt)

const EXT = {
    'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
    'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/3gpp': '3gp',
    'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/wav': 'wav',
    'application/pdf': 'pdf', 'application/zip': 'zip', 'text/plain': 'txt', 'text/csv': 'csv',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
};
const TEXT_EXT = new Set(['txt', 'csv', 'md', 'json', 'js', 'ts', 'tsx', 'jsx', 'py', 'html', 'css', 'xml', 'yml', 'yaml', 'sql', 'sh', 'log', 'env', 'toml', 'ini']);
const DOC_EXT = new Set(['pdf', 'docx', 'xlsx', 'xlsm', 'pptx']);

function run(cmd, args, { timeoutMs = 600000, env } = {}) {
    return new Promise((resolve, reject) => {
        execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, env: env || process.env }, (err, stdout, stderr) => {
            if (err) reject(new Error((String(stderr || '').trim().split('\n').pop() || err.message).slice(0, 300)));
            else resolve(String(stdout));
        });
    });
}

/** O que há na mensagem: { kind, text, media? } (media = o nó da Evolution com mimetype etc.). */
function describe(record) {
    const m = record.message || {};
    const doc = m.documentMessage || m.documentWithCaptionMessage?.message?.documentMessage;
    if (m.conversation) return { kind: 'text', text: m.conversation };
    if (m.extendedTextMessage) return { kind: 'text', text: m.extendedTextMessage.text || '' };
    if (m.imageMessage) return { kind: 'image', text: m.imageMessage.caption || '', media: m.imageMessage };
    if (m.stickerMessage) return { kind: 'image', text: '', media: { ...m.stickerMessage, mimetype: m.stickerMessage.mimetype || 'image/webp' } };
    if (m.videoMessage) return { kind: 'video', text: m.videoMessage.caption || '', media: m.videoMessage };
    if (m.ptvMessage) return { kind: 'video', text: '', media: m.ptvMessage };
    if (m.audioMessage) return { kind: 'audio', text: '', media: m.audioMessage };
    if (doc) return { kind: 'document', text: doc.caption || '', media: doc };
    if (m.locationMessage || m.liveLocationMessage) {
        const l = m.locationMessage || m.liveLocationMessage;
        const where = [l.name, l.address].filter(Boolean).join(' — ');
        return { kind: 'text', text: `[Localização] ${where ? `${where} · ` : ''}${l.degreesLatitude}, ${l.degreesLongitude}` };
    }
    if (m.contactMessage) return { kind: 'text', text: `[Contato] ${m.contactMessage.displayName || ''}\n${m.contactMessage.vcard || ''}` };
    if (m.contactsArrayMessage) {
        return { kind: 'text', text: `[Contatos]\n${(m.contactsArrayMessage.contacts || []).map(c => `${c.displayName}\n${c.vcard || ''}`).join('\n')}` };
    }
    return { kind: 'ignore', text: '' };
}

class MediaProcessor {
    /**
     * @param {{ dir: string, python: string, log?: Function }} opts
     *   dir: onde salvar o que chega (uma pasta por conversa);
     *   python: python com faster-whisper/pypdf/python-docx/openpyxl/python-pptx.
     */
    constructor({ dir, python, log = () => {} }) {
        this.dir = dir;
        this.python = python;
        this.tools = path.join(__dirname, 'media-tools.py');
        this.log = log;
    }

    async py(cmd, file) {
        if (!this.python || !fs.existsSync(this.python)) throw new Error('Python das ferramentas de mídia não encontrado (configure em WhatsApp).');
        return (await run(this.python, [this.tools, cmd, file])).trim();
    }

    transcribe(file) {
        return this.py('transcribe', file);
    }

    /** Salva a mídia da mensagem e devolve o caminho. */
    async save(client, record, info, folder) {
        const data = await client.downloadMedia(record.key.id);
        if (!data?.base64) throw new Error('A Evolution não entregou o arquivo.');
        const mimetype = String(data.mimetype || info.media.mimetype || 'application/octet-stream').split(';')[0];
        const given = info.media.fileName || data.fileName || '';
        const ext = path.extname(given).slice(1).toLowerCase() || EXT[mimetype] || 'bin';
        const base = given ? path.basename(given, path.extname(given)).replace(/[^\w.-]+/g, '_').slice(0, 60) : `${info.kind}-${record.key.id.slice(-8)}`;
        fs.mkdirSync(folder, { recursive: true });
        const file = path.join(folder, `${base}.${ext}`);
        const bytes = Buffer.from(data.base64, 'base64');
        fs.writeFileSync(file, bytes);
        return { file, mimetype, ext, bytes };
    }

    /**
     * Processa uma mensagem recebida.
     * @returns {Promise<{ kind, text, images: Array<{mimeType,data}>, files: string[], transcript: string|null, notes: string[] }>}
     */
    async process(client, record, folder) {
        const info = describe(record);
        const out = { kind: info.kind, text: info.text || '', images: [], files: [], transcript: null, notes: [] };
        if (!info.media) return out;
        const saved = await this.save(client, record, info, folder);
        out.files.push(saved.file);
        if (saved.bytes.length > MAX_BYTES) {
            out.notes.push(`Arquivo grande (${Math.round(saved.bytes.length / 1048576)} MB): salvo em ${saved.file}, sem conversão.`);
            return out;
        }
        try {
            if (info.kind === 'image') await this.image(saved, out);
            else if (info.kind === 'audio') await this.audio(saved, out);
            else if (info.kind === 'video') await this.video(saved, out);
            else await this.document(saved, out);
        } catch (e) {
            out.notes.push(`Não consegui converter ${path.basename(saved.file)}: ${e.message}`);
        }
        return out;
    }

    async image(saved, out) {
        let { file, mimetype } = saved;
        // O agente aceita PNG/JPEG/GIF/WebP; figurinha animada e outros formatos viram PNG
        if (!/^image\/(png|jpeg|gif|webp)$/.test(mimetype)) {
            const png = file.replace(/\.[^.]+$/, '.png');
            await run('ffmpeg', ['-y', '-loglevel', 'error', '-i', file, '-frames:v', '1', png]);
            file = png;
            mimetype = 'image/png';
        }
        out.images.push({ mimeType: mimetype, data: fs.readFileSync(file).toString('base64') });
        out.notes.push(`Imagem salva em ${saved.file}`);
    }

    async audio(saved, out) {
        out.transcript = await this.transcribe(saved.file);
        out.notes.push(`Áudio salvo em ${saved.file}`);
    }

    async video(saved, out) {
        const { file } = saved;
        const wav = file.replace(/\.[^.]+$/, '.wav');
        const sheet = file.replace(/\.[^.]+$/, '-quadros.jpg');
        // Áudio do vídeo -> transcrição (vídeo sem som: sem transcrição, sem erro)
        try {
            await run('ffmpeg', ['-y', '-loglevel', 'error', '-i', file, '-vn', '-ac', '1', '-ar', '16000', wav]);
            out.transcript = await this.transcribe(wav);
        } catch (e) {
            this.log('WhatsApp: vídeo sem áudio transcrito:', e.message);
        } finally {
            fs.rmSync(wav, { force: true });
        }
        // Folha com 12 quadros espalhados pelo vídeo (4x3)
        const dur = parseFloat(await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]).catch(() => '0')) || 0;
        const every = Math.max(dur / 12, 0.1);
        await run('ffmpeg', ['-y', '-loglevel', 'error', '-i', file, '-vf', `fps=1/${every.toFixed(3)},scale=360:-2,tile=4x3`, '-frames:v', '1', '-q:v', '4', sheet]);
        out.files.push(sheet);
        out.images.push({ mimeType: 'image/jpeg', data: fs.readFileSync(sheet).toString('base64') });
        out.notes.push(`Vídeo (${Math.round(dur)} s) salvo em ${file}; folha com 12 quadros em ${sheet}`);
    }

    async document(saved, out) {
        const { file, ext } = saved;
        let text = null;
        if (TEXT_EXT.has(ext)) text = fs.readFileSync(file, 'utf8');
        else if (DOC_EXT.has(ext)) text = await this.py('doc', file);
        else if (ext === 'zip') {
            const dest = file.replace(/\.zip$/i, '');
            await run('unzip', ['-o', '-q', file, '-d', dest]);
            const list = await run('find', [dest, '-type', 'f']);
            const lines = list.trim().split('\n').filter(Boolean);
            out.notes.push(`ZIP extraído em ${dest} (${lines.length} arquivos):\n${lines.slice(0, 80).join('\n')}${lines.length > 80 ? '\n…' : ''}`);
            return;
        } else if (['jpg', 'jpeg', 'png', 'webp', 'gif'].includes(ext)) {
            return this.image({ ...saved, mimetype: `image/${ext === 'jpg' ? 'jpeg' : ext}` }, out);
        } else if (['mp4', 'mov', 'webm', 'mkv', '3gp'].includes(ext)) {
            return this.video(saved, out);
        } else if (['mp3', 'ogg', 'm4a', 'wav', 'aac', 'opus'].includes(ext)) {
            return this.audio(saved, out);
        }
        if (text === null) {
            out.notes.push(`Arquivo salvo em ${file}`);
            return;
        }
        const txt = `${file}.txt`;
        if (!TEXT_EXT.has(ext)) fs.writeFileSync(txt, text);
        const inline = text.length > MAX_INLINE_TEXT ? `${text.slice(0, MAX_INLINE_TEXT)}\n[… cortado; texto completo em ${TEXT_EXT.has(ext) ? file : txt}]` : text;
        out.notes.push(`Documento salvo em ${file}. Conteúdo:\n"""\n${inline}\n"""`);
    }
}

module.exports = { MediaProcessor, describe };
