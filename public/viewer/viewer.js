/**
 * viewer.js
 * O visualizador universal: uma janela só para todo arquivo, igual no chat, nos Arquivos e em
 * qualquer tela. Abrir outro arquivo troca o conteúdo (não empilha); o X fecha; a seta ← volta ao
 * arquivo anterior quando um foi aberto de dentro do outro; Esc e o "voltar" do sistema fecham.
 *
 * Os tipos leves (texto, código, Markdown, HTML, imagem, vídeo, áudio) estão aqui. PDF, planilha e
 * Word ficam em readers/*.js e só são baixados quando um desses é aberto (com as bibliotecas deles).
 */
import { icon } from '../ui/icons.js';
import { toast } from '../ui/toast.js';
import { askConfirm } from '../ui/prompt.js';
import { showMenu } from '../ui/contextMenu.js';
import { openActionSheet } from '../ui/actionSheet.js';
import { renderMarkdown } from '../agent/markdown.js';
import { highlightIn, highlightFile, onCodeClick, copyText, flashCopied } from '../agent/codeblock.js';
import { linkifyFiles } from '../agent/fileMentions.js';
import { extOf, categoryOf, typeLabel, fileIcon, TEXT_CATEGORIES, MEDIA_CATEGORIES } from '../managers/fileTypes.js';

const base = () => (window.appConfig?.basePath || '').replace(/\/+$/, '');
const coarse = () => window.matchMedia('(pointer: coarse)').matches;
const narrow = () => window.matchMedia('(max-width: 640px)').matches;
const CODE_LINES_MAX = 50000;
const SANDBOX_ATTR = 'allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads';
const EXTERNAL_LINKS = '<script>addEventListener("click",function(e){var a=e.target.closest&&e.target.closest("a[href]");if(a&&/^https?:/i.test(a.href)&&a.host!==location.host)a.target="_blank"},true)</script>';

/** Leitores carregados sob demanda (readers/<nome>.js) por tipo. */
const LAZY = {
    pdf: () => import('./readers/pdf.js'),
    sheet: () => import('./readers/sheet.js'),
    docx: () => import('./readers/docx.js'),
};

function esc(text) {
    return String(text ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const query = params => new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null)).toString();
export const rawUrl = (file, extra = {}) => `${base()}/api/files/raw?${query({ source: file.source || 'local', path: file.path, ...extra })}`;

async function api(method, route, { params, body } = {}) {
    const r = await fetch(`${base()}/api/files/${route}${params ? `?${query(params)}` : ''}`, {
        method, credentials: 'same-origin', cache: 'no-store',
        headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await r.json().catch(() => null);
    if (!r.ok) throw Object.assign(new Error(data?.error || `Erro ${r.status}`), { status: r.status });
    return data;
}

const sizeFormat = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 1 });
export function formatSize(bytes) {
    if (bytes == null) return '';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let n = bytes;
    let i = 0;
    while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
    return `${i === 0 ? n : sizeFormat.format(n)} ${units[i]}`;
}
function formatDate(ms) {
    if (!ms) return '';
    const d = new Date(ms);
    const now = new Date();
    if (d.toDateString() === now.toDateString()) return `hoje ${d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}`;
    return d.toLocaleDateString('pt-BR', { day: '2-digit', month: 'short', ...(d.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) }).replace('.', '');
}
function formatDuration(sec) {
    if (!Number.isFinite(sec)) return '';
    const s = Math.round(sec);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = String(s % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`;
}

/** Divide o HTML do highlight.js em linhas, fechando e reabrindo os <span> em cada quebra. */
function splitHighlighted(html) {
    const lines = [];
    const stack = [];
    let cur = '';
    html.replace(/(<span[^>]*>)|(<\/span>)|([^<]+)/g, (m, open, close, text) => {
        if (open) { stack.push(open); cur += open; } else if (close) { stack.pop(); cur += close; } else {
            text.split('\n').forEach((part, i) => {
                if (i > 0) { lines.push(cur + '</span>'.repeat(stack.length)); cur = stack.join(''); }
                cur += part;
            });
        }
        return '';
    });
    lines.push(cur);
    return lines;
}

const dirOf = path => (path ? path.slice(0, path.lastIndexOf('/')) || '/' : '');

/** Imagens com caminho relativo ou absoluto num Markdown vêm do servidor. */
function withLocalImages(text, file) {
    const dir = dirOf(file.path);
    return text.replace(/!\[([^\]\n]*)\]\(([^)\s]+)\)/g, (m, alt, url) => {
        if (/^[a-z][a-z0-9+.-]*:|^\/\//i.test(url) || !dir) return m;
        const full = url.startsWith('/') ? url : `${dir === '/' ? '' : dir}/${url.replace(/^\.\//, '')}`;
        const src = rawUrl({ source: file.source, path: full }, { render: extOf(url) === 'svg' ? 1 : undefined });
        return `![${alt}](${src.replace(/_/g, '%5F').replace(/\*/g, '%2A')})`;
    });
}

/**
 * Como este arquivo é mostrado.
 * @returns {'html'|'markdown'|'text'|'image'|'video'|'audio'|'pdf'|'sheet'|'docx'|'cover'}
 */
export function kindOf(file) {
    const name = file.name || String(file.path || '').split('/').pop();
    const ext = extOf(name);
    if (file.kind) return file.kind === 'code' ? 'text' : file.kind;
    if (ext === 'html' || ext === 'htm') return 'html';
    if (ext === 'docx') return 'docx';
    if (['xlsx', 'xlsm', 'xls', 'ods', 'csv', 'tsv'].includes(ext)) return 'sheet';
    const cat = categoryOf({ name });
    if (cat === 'markdown' && ['md', 'markdown', 'mdx'].includes(ext)) return 'markdown';
    if (cat === 'pdf') return 'pdf';
    if (MEDIA_CATEGORIES.has(cat)) return cat;
    if (TEXT_CATEGORIES.has(cat) || cat === 'unknown') return 'text';
    return 'cover';
}

// ---------- a janela (uma só) ----------

let current = null; // o estado da janela aberta
let pushUntil = 0; // um arquivo citado dentro do atual foi pedido a quem abriu: entra no histórico

/**
 * Abre um arquivo. Se já houver um aberto, troca (pergunta antes se houver edição não salva).
 * @param {object} file - { path?, name?, source?, size?, mtime?, text?, kind? }
 * @param {object} [opts]
 * @param {'run'|'code'|'preview'} [opts.view]
 * @param {boolean} [opts.asText] - mostrar como texto, seja qual for o tipo
 * @param {boolean} [opts.edit] - já abrir editando
 * @param {object[]} [opts.siblings] - arquivos para anterior/próximo (mídias da pasta)
 * @param {object} [opts.host] - { openInFiles(path), openFile(target, dir) -> boolean, menu(file) -> itens, onSaved(file), onClose(file) }
 * @param {boolean} [opts.push] - aberto de dentro do arquivo atual: entra no histórico (seta ←)
 */
export async function openViewer(file, opts = {}) {
    file = { source: 'local', ...file, name: file.name || String(file.path || 'arquivo').split('/').pop() };
    if (current) {
        if (!(await confirmLeave())) return false;
        const push = opts.push || Date.now() < pushUntil;
        pushUntil = 0;
        const stack = push ? [...current.stack, { file: current.file, opts: current.opts }] : [];
        unmount();
        current.file = file;
        current.opts = { ...current.opts, ...opts, host: opts.host || current.opts.host };
        current.stack = stack;
    } else {
        current = { file, opts, stack: [] };
        buildShell();
    }
    await render();
    return true;
}

/** Fecha a janela (pergunta se há edição não salva). @returns {Promise<boolean>} fechou */
export async function closeViewer({ fromHistory = false } = {}) {
    if (!current) return true;
    if (!(await confirmLeave())) {
        if (fromHistory) history.pushState({ mtViewer: true }, '');
        return false;
    }
    const s = current;
    unmount();
    current = null;
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('popstate', onPop);
    if (!fromHistory && history.state?.mtViewer) history.back();
    s.el.remove();
    s.opts.host?.onClose?.(s.file);
    s.previously?.focus?.({ preventScroll: true });
    return true;
}

export const isViewerOpen = () => !!current;

async function confirmLeave() {
    if (!current?.dirty) return true;
    const ok = await askConfirm({ title: 'Alterações não salvas', message: `Descartar as alterações em "${current.file.name}"?`, confirm: 'Descartar', danger: true });
    if (ok) setDirty(false);
    return ok;
}

function onPop() {
    if (!current) return;
    // "Voltar" do sistema: primeiro volta ao arquivo anterior, depois fecha
    if (current.stack.length) {
        history.pushState({ mtViewer: true }, '');
        goBack();
        return;
    }
    closeViewer({ fromHistory: true });
}

function buildShell() {
    const el = document.createElement('div');
    el.className = 'uv';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-modal', 'true');
    if ('showPopover' in HTMLElement.prototype) el.setAttribute('popover', 'manual');
    el.innerHTML = `
        <header class="uv-bar">
            <button type="button" class="icon-btn uv-back" data-uv="back" aria-label="Voltar ao arquivo anterior" title="Voltar" hidden>${icon('arrowLeft', 20)}</button>
            <span class="uv-ic"></span>
            <div class="uv-title"><span class="uv-name"></span><small class="uv-meta"></small></div>
            <span class="uv-tabs" role="group" aria-label="Modo de ver" hidden></span>
            <span class="uv-actions">
                <button type="button" class="btn btn-primary btn-sm uv-save" data-uv="save" hidden>${icon('save', 15)}<span>Salvar</span></button>
                <button type="button" class="btn-x uv-edit" data-uv="edit" hidden aria-pressed="false" title="Editar o arquivo">${icon('pencil', 15)}<span>Editar</span></button>
                <button type="button" class="icon-btn" data-uv="wrap" hidden aria-label="Quebrar linhas longas" title="Quebrar linhas longas">${icon('wrapText', 18)}</button>
                <button type="button" class="icon-btn uv-wide" data-uv="reload" hidden aria-label="Executar de novo" title="Executar de novo">${icon('rotate-cw', 18)}</button>
                <button type="button" class="icon-btn uv-wide" data-uv="copy" hidden aria-label="Copiar conteúdo" title="Copiar conteúdo">${icon('copy', 18)}</button>
                <button type="button" class="icon-btn uv-wide" data-uv="download" hidden aria-label="Baixar" title="Baixar">${icon('download', 18)}</button>
                <button type="button" class="icon-btn uv-wide" data-uv="files" hidden aria-label="Abrir nos Arquivos" title="Abrir nos Arquivos">${icon('folder', 18)}</button>
                <button type="button" class="icon-btn uv-wide" data-uv="tab" hidden aria-label="Abrir em nova aba" title="Abrir em nova aba">${icon('externalLink', 18)}</button>
                <button type="button" class="icon-btn" data-uv="more" aria-label="Mais ações" title="Mais ações">${icon('more', 18)}</button>
                <button type="button" class="icon-btn uv-close" data-uv="close" aria-label="Fechar" title="Fechar (Esc)">${icon('x', 22)}</button>
            </span>
        </header>
        <div class="uv-body" tabindex="-1"></div>
        <button type="button" class="uv-nav prev" data-uv="prev" aria-label="Anterior" title="Anterior (←)" hidden>${icon('chevronLeft', 26)}</button>
        <button type="button" class="uv-nav next" data-uv="next" aria-label="Próximo" title="Próximo (→)" hidden>${icon('chevronRight', 26)}</button>`;
    current.el = el;
    current.body = el.querySelector('.uv-body');
    current.previously = document.activeElement;
    el.addEventListener('click', onClick);
    // Um quadro (PDF, página) pega o foco e as teclas param de chegar: devolve o foco ao corpo
    current.body.addEventListener('load', e => { if (e.target.tagName === 'IFRAME' && current) current.body.focus({ preventScroll: true }); }, true);
    bindPullToClose(el.querySelector('.uv-bar'));
    document.body.appendChild(el);
    if (el.showPopover) el.showPopover();
    document.addEventListener('keydown', onKey, true);
    history.pushState({ mtViewer: true }, '');
    window.addEventListener('popstate', onPop);
}

const $ = sel => current.el.querySelector(sel);
const show = (sel, on) => { const b = $(sel); if (b) b.hidden = !on; };

/** Desmonta o leitor atual: para a página, o vídeo, os workers; solta a memória. */
function unmount() {
    if (!current) return;
    current.seq = (current.seq || 0) + 1;
    try { current.cleanup?.(); } catch { /* já liberado */ }
    current.cleanup = null;
    current.body?.querySelectorAll('video, audio').forEach(m => { m.pause(); m.removeAttribute('src'); m.load(); });
    if (current.body) { current.body.replaceChildren(); current.body.className = 'uv-body'; }
    current.text = null;
    current.editor = null;
    current.editing = false;
    current.dirty = false;
    current.zoomed = false;
    current.extraMeta = '';
}

async function render() {
    const s = current;
    const { file, opts } = s;
    const kind = opts.asText ? 'text' : kindOf(file);
    s.kind = kind;
    s.seq = (s.seq || 0) + 1;
    s.wrap = localStorage.getItem('meuterminal-viewer-wrap') !== '0';
    const local = (file.source || 'local') === 'local';
    const canRun = kind === 'html' && (file.text != null || (local && file.path));
    s.views = kind === 'html' ? (canRun ? [['run', 'play', 'Executar'], ['code', 'codeXml', 'Código']] : null)
        : kind === 'markdown' ? [['preview', 'eye', 'Prévia'], ['code', 'codeXml', 'Código']]
            : kind === 'sheet' && ['csv', 'tsv'].includes(extOf(file.name)) ? [['preview', 'table', 'Tabela'], ['code', 'codeXml', 'Texto']] : null;
    s.view = opts.view && s.views?.some(([k]) => k === opts.view) ? opts.view : s.views ? s.views[0][0] : 'code';
    if (kind === 'html' && !canRun) s.view = 'code';
    if (kind === 'html' && opts.view === undefined && file.text == null && opts.run === false) s.view = 'code';

    const fi = fileIcon({ name: file.name }, { size: 18 });
    s.el.setAttribute('aria-label', file.name);
    s.el.dataset.kind = kind;
    $('.uv-ic').className = `uv-ic ${fi.cls}`;
    $('.uv-ic').innerHTML = fi.svg;
    $('.uv-name').textContent = file.name;
    $('.uv-name').title = file.path || file.name;
    const tabs = $('.uv-tabs');
    tabs.hidden = !s.views;
    tabs.innerHTML = (s.views || []).map(([k, ic, label]) => `<button type="button" data-view="${k}" aria-pressed="${s.view === k}">${icon(ic, 14)}<span>${label}</span></button>`).join('');
    show('[data-uv="back"]', s.stack.length > 0);
    show('[data-uv="download"]', !!file.path);
    show('[data-uv="tab"]', !!file.path && !coarse());
    show('[data-uv="files"]', !!file.path && !!opts.host?.openInFiles);
    show('[data-uv="copy"]', ['text', 'markdown', 'html'].includes(kind) || (kind === 'sheet' && !!s.views && s.view === 'code'));
    show('[data-uv="reload"]', kind === 'html' && canRun);
    show('[data-uv="edit"]', false);
    show('[data-uv="save"]', false);
    show('[data-uv="wrap"]', false);
    $('[data-uv="edit"]').setAttribute('aria-pressed', 'false');
    s.el.classList.remove('dirty');
    const siblings = (opts.siblings || []).filter(f => f.path);
    s.siblings = siblings.length > 1 && siblings.some(f => f.path === file.path) ? siblings : [];
    show('[data-uv="prev"]', s.siblings.length > 1);
    show('[data-uv="next"]', s.siblings.length > 1);
    updateMeta();
    s.body.focus({ preventScroll: true });
    await showBody();
    if (opts.edit && s.text != null) toggleEdit(true);
}

function updateMeta() {
    const s = current;
    if (!s) return;
    const lines = s.editor ? s.editor.value.split('\n').length : s.text != null ? s.text.split('\n').length : 0;
    $('.uv-meta').textContent = [s.file.path ? dirOf(s.file.path) : '', formatSize(s.file.size), formatDate(s.file.mtime),
        lines && s.kind !== 'sheet' ? `${lines} linha${lines === 1 ? '' : 's'}` : '', s.extraMeta || '', s.dirty ? 'não salvo' : '']
        .filter(Boolean).join(' · ');
}

/** O "pedaço" da tela que muda conforme o tipo e a aba. */
async function showBody() {
    const s = current;
    const mine = s.seq;
    const stale = () => !current || current !== s || s.seq !== mine;
    const { file, kind, body } = s;
    try { s.cleanup?.(); } catch { /* */ }
    s.cleanup = null;
    s.extraMeta = '';
    body.className = 'uv-body';
    show('[data-uv="wrap"]', false);
    if (kind === 'image') return showImage(body, file);
    if (kind === 'video' || kind === 'audio') return showMedia(body, file, kind);
    if (kind === 'cover') return cover(body, file, 'Sem prévia para este tipo de arquivo.', [
        { label: 'Baixar', icon: 'download', primary: true, run: () => download(file) },
        { label: 'Abrir como texto', icon: 'fileText', run: () => openViewer(file, { ...s.opts, asText: true }) },
    ]);
    if (LAZY[kind] && !(s.views && s.view === 'code')) {
        loading(body, 'Abrindo…');
        try {
            const reader = (await LAZY[kind]()).default;
            if (stale()) return;
            body.replaceChildren();
            s.cleanup = await reader.mount(body, {
                file, url: rawUrl(file), libs: window.appConfig?.viewerLibs || {}, isStale: stale,
                setMeta: text => { s.extraMeta = text; updateMeta(); },
                fail: msg => !stale() && cover(body, file, msg, [{ label: 'Baixar', icon: 'download', primary: true, run: () => download(file) }]),
            }) || null;
        } catch (e) {
            if (!stale()) cover(body, file, `Não deu para abrir: ${e.message}`, [{ label: 'Baixar', icon: 'download', primary: true, run: () => download(file) }]);
        }
        return;
    }
    if (kind === 'html' && s.view === 'run') {
        body.classList.add('is-frame');
        if (file.text != null && !file.path) return frame(body, { html: EXTERNAL_LINKS + file.text });
        loading(body, 'Abrindo a página…');
        try {
            const r = await fetch(`${base()}/api/files/preview-link`, {
                method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: file.path }),
            });
            const data = await r.json().catch(() => ({}));
            if (!r.ok) throw new Error(data.error || `Erro ${r.status}`);
            if (stale()) return;
            if (s.dirty) toast('Mostrando a última versão salva. Salve para ver as mudanças.');
            frame(body, { url: data.url });
        } catch (e) {
            if (!stale()) cover(body, file, `Não deu para executar: ${e.message}`);
        }
        return;
    }
    // Texto (código, Markdown, HTML como código, CSV como texto)
    if (s.text == null) {
        if (file.text != null) s.text = file.text;
        else {
            loading(body, 'Abrindo…');
            let data;
            try {
                data = await api('GET', 'text', { params: { source: file.source, path: file.path } });
            } catch (e) {
                if (!stale()) cover(body, file, e.message, [{ label: 'Baixar', icon: 'download', run: () => download(file) }]);
                return;
            }
            if (stale()) return;
            if (data.text == null) {
                cover(body, file, data.reason === 'big' ? `Arquivo grande demais para abrir como texto (${formatSize(data.size)}; limite 2 MB).`
                    : s.opts.asText ? 'Este arquivo é binário (não é texto).' : 'Sem prévia para este tipo de arquivo.', [
                    { label: 'Baixar', icon: 'download', primary: true, run: () => download(file) },
                ]);
                return;
            }
            s.text = data.text;
            s.mtime = data.mtime;
        }
        show('[data-uv="edit"]', !!file.path);
        updateMeta();
    }
    if (s.editing) return;
    if (kind === 'markdown' && s.view === 'preview') {
        body.innerHTML = `<article class="uv-doc md">${renderMarkdown(withLocalImages(s.text, file))}</article>`;
        linkifyFiles(body);
        highlightIn(body);
        return;
    }
    show('[data-uv="wrap"]', true);
    $('[data-uv="wrap"]').setAttribute('aria-pressed', String(s.wrap));
    const lines = s.text.split('\n');
    if (lines.length > 1 && lines.at(-1) === '') lines.pop();
    if (lines.length > CODE_LINES_MAX) {
        body.innerHTML = '<pre class="uv-plain"></pre>';
        body.firstChild.textContent = s.text;
        return;
    }
    body.innerHTML = `<div class="uv-code${s.wrap ? ' wrap' : ''}" style="--ln-w:${String(lines.length).length + 1}ch"><ol>${lines.map(l => `<li><code>${esc(l) || ' '}</code></li>`).join('')}</ol></div>`;
    const html = await highlightFile(s.text, kind === 'html' ? `${file.name.replace(/\.\w+$/, '')}.html` : file.name);
    if (!html || stale() || s.editing) return;
    const colored = splitHighlighted(html);
    if (colored.length === lines.length + 1 && colored.at(-1) === '') colored.pop();
    const ol = body.querySelector('.uv-code ol');
    if (ol && colored.length === lines.length) ol.innerHTML = colored.map(l => `<li><code class="hljs">${l || ' '}</code></li>`).join('');
}

function loading(body, text) {
    body.className = 'uv-body';
    body.innerHTML = `<div class="uv-cover">${icon('loader', 26)}<p class="uv-cover-text">${esc(text)}</p></div>`;
}

function frame(body, { url, html }) {
    const f = document.createElement('iframe');
    f.className = 'uv-frame';
    f.title = current.file.name;
    f.setAttribute('sandbox', SANDBOX_ATTR);
    f.setAttribute('referrerpolicy', 'no-referrer');
    if (url) f.src = url;
    else f.srcdoc = html;
    body.replaceChildren(f);
}

/** Capa: ícone grande, nome, tipo e tamanho, e as ações possíveis. */
function cover(body, file, text, buttons = []) {
    const fi = fileIcon({ name: file.name }, { size: 72 });
    body.className = 'uv-body';
    body.innerHTML = `<div class="uv-cover"><span class="uv-cover-art ${fi.cls}">${fi.svg}</span>
        <h3></h3><p class="uv-cover-meta">${esc([typeLabel({ name: file.name }), formatSize(file.size)].filter(Boolean).join(' · '))}</p>
        ${text ? `<p class="uv-cover-text">${esc(text)}</p>` : ''}<div class="uv-cover-actions"></div></div>`;
    body.querySelector('h3').textContent = file.name;
    const row = body.querySelector('.uv-cover-actions');
    buttons.forEach(b => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `btn ${b.primary ? 'btn-primary' : 'btn-ghost'}`;
        btn.innerHTML = `${b.icon ? icon(b.icon, 16) : ''}<span></span>`;
        btn.querySelector('span').textContent = b.label;
        btn.addEventListener('click', b.run);
        row.appendChild(btn);
    });
}

function download(file) {
    const a = document.createElement('a');
    a.href = rawUrl(file, { download: 1 });
    a.download = '';
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
}

// ---------- imagem ----------

function showImage(body, file) {
    const s = current;
    const alpha = ['png', 'svg', 'gif', 'webp', 'avif', 'ico'].includes(extOf(file.name));
    body.innerHTML = `<div class="uv-stage${alpha ? ' checker' : ''}"><img alt="" draggable="false"></div>
        <div class="uv-zoombar" role="group" aria-label="Zoom">
            <button type="button" class="icon-btn" data-z="out" aria-label="Diminuir zoom">${icon('minus', 16)}</button>
            <button type="button" class="uv-zoom-pct" data-z="fit" aria-label="Ajustar à tela">100%</button>
            <button type="button" class="icon-btn" data-z="in" aria-label="Aumentar zoom">${icon('plus', 16)}</button>
        </div>`;
    const stage = body.querySelector('.uv-stage');
    const img = stage.querySelector('img');
    const pct = body.querySelector('.uv-zoom-pct');
    img.alt = file.name;
    const z = { s: 1, x: 0, y: 0, fit: 1, fitted: true };
    const apply = () => {
        img.style.transform = `translate(${z.x}px, ${z.y}px) scale(${z.s})`;
        pct.textContent = `${Math.round(z.s * 100)}%`;
        stage.classList.toggle('zoomed', !z.fitted);
        s.zoomed = !z.fitted;
    };
    const fit = () => {
        const w = img.naturalWidth || 1;
        const h = img.naturalHeight || 1;
        const W = stage.clientWidth;
        const H = stage.clientHeight;
        z.fit = Math.min(1, W / w, H / h);
        z.s = z.fit;
        z.x = (W - w * z.s) / 2;
        z.y = (H - h * z.s) / 2;
        z.fitted = true;
        apply();
    };
    const zoomAt = (factor, cx = stage.clientWidth / 2, cy = stage.clientHeight / 2) => {
        const next = Math.min(16, Math.max(z.fit * 0.5, z.s * factor));
        z.x = cx - ((cx - z.x) * next) / z.s;
        z.y = cy - ((cy - z.y) * next) / z.s;
        z.s = next;
        z.fitted = Math.abs(z.s - z.fit) < 0.001;
        if (z.fitted) fit(); else apply();
    };
    img.addEventListener('load', () => {
        fit();
        s.extraMeta = `${img.naturalWidth} × ${img.naturalHeight}`;
        updateMeta();
    });
    img.addEventListener('error', () => cover(body, file, 'Não foi possível mostrar esta imagem.', [{ label: 'Baixar', icon: 'download', primary: true, run: () => download(file) }]));
    img.src = rawUrl(file, { render: extOf(file.name) === 'svg' ? 1 : undefined });
    const ro = new ResizeObserver(() => { if (z.fitted && img.naturalWidth) fit(); });
    ro.observe(stage);
    s.cleanup = () => ro.disconnect();
    body.querySelector('.uv-zoombar').addEventListener('click', e => {
        const b = e.target.closest('[data-z]');
        if (!b) return;
        if (b.dataset.z === 'fit') { if (z.fitted) zoomAt(1 / z.s); else fit(); return; }
        zoomAt(b.dataset.z === 'in' ? 1.4 : 1 / 1.4);
    });
    stage.addEventListener('wheel', e => {
        e.preventDefault();
        const r = stage.getBoundingClientRect();
        zoomAt(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0025)), e.clientX - r.left, e.clientY - r.top);
    }, { passive: false });
    stage.addEventListener('dblclick', e => {
        const r = stage.getBoundingClientRect();
        if (z.fitted) zoomAt(Math.max(2, 1 / z.s), e.clientX - r.left, e.clientY - r.top); else fit();
    });
    const pts = new Map();
    let last = null;
    stage.addEventListener('pointerdown', e => {
        stage.setPointerCapture(e.pointerId);
        pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
        last = null;
    });
    stage.addEventListener('pointermove', e => {
        if (!pts.has(e.pointerId)) return;
        const prev = pts.get(e.pointerId);
        pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (pts.size === 2) {
            const [a, b] = [...pts.values()];
            const d = Math.hypot(a.x - b.x, a.y - b.y);
            const r = stage.getBoundingClientRect();
            if (last) zoomAt(d / last, (a.x + b.x) / 2 - r.left, (a.y + b.y) / 2 - r.top);
            last = d;
        } else if (!z.fitted) {
            z.x += e.clientX - prev.x;
            z.y += e.clientY - prev.y;
            apply();
        }
    });
    const up = e => { pts.delete(e.pointerId); if (pts.size < 2) last = null; };
    stage.addEventListener('pointerup', up);
    stage.addEventListener('pointercancel', up);
    bindSwipe(stage, () => z.fitted);
}

// ---------- áudio e vídeo ----------

function showMedia(body, file, kind) {
    const fi = fileIcon({ name: file.name }, { size: 64 });
    const speeds = `<span class="uv-speed" role="group" aria-label="Velocidade">${[1, 1.5, 2].map(sp => `<button type="button" data-speed="${sp}" aria-pressed="${sp === 1}">${String(sp).replace('.', ',')}x</button>`).join('')}</span>`;
    if (kind === 'video') {
        body.innerHTML = `<div class="uv-video"><video controls playsinline preload="metadata"></video><div class="uv-media-bar">${speeds}</div></div>`;
    } else {
        body.innerHTML = `<div class="uv-player">
            <span class="uv-player-art ${fi.cls}">${fi.svg}</span>
            <h3 class="uv-player-name"></h3>
            <p class="uv-player-meta">${esc(typeLabel({ name: file.name }))}${file.size != null ? ` · ${esc(formatSize(file.size))}` : ''}<span class="uv-player-dur"></span></p>
            <audio preload="metadata"></audio>
            <input type="range" class="uv-seek" min="0" max="1000" value="0" step="1" aria-label="Posição">
            <div class="uv-player-times"><span class="uv-t-cur">0:00</span><span class="uv-t-dur">–:––</span></div>
            <div class="uv-player-controls">
                <button type="button" class="icon-btn" data-p="back" aria-label="Voltar 10 segundos">${icon('undo-2', 20)}</button>
                <button type="button" class="uv-play-btn" data-p="play" aria-label="Tocar">${icon('play', 26)}</button>
                <button type="button" class="icon-btn uv-fwd" data-p="fwd" aria-label="Avançar 10 segundos">${icon('undo-2', 20)}</button>
            </div>
            ${speeds}
        </div>`;
        body.querySelector('.uv-player-name').textContent = file.name;
    }
    const media = body.querySelector(kind);
    media.src = rawUrl(file);
    media.addEventListener('error', () => {
        if (media.getAttribute('src')) cover(body, file, 'O navegador não consegue tocar este formato. Baixe o arquivo.', [{ label: 'Baixar', icon: 'download', primary: true, run: () => download(file) }]);
    });
    body.addEventListener('click', e => {
        const sp = e.target.closest('[data-speed]');
        if (sp) {
            media.playbackRate = Number(sp.dataset.speed);
            body.querySelectorAll('[data-speed]').forEach(b => b.setAttribute('aria-pressed', String(b === sp)));
            return;
        }
        const p = e.target.closest('[data-p]');
        if (!p) return;
        if (p.dataset.p === 'play') { if (media.paused) media.play().catch(() => {}); else media.pause(); } else media.currentTime = Math.max(0, Math.min(media.duration || 0, media.currentTime + (p.dataset.p === 'fwd' ? 10 : -10)));
    });
    if (kind === 'audio') {
        const seek = body.querySelector('.uv-seek');
        const play = body.querySelector('[data-p="play"]');
        const sync = () => {
            play.innerHTML = icon(media.paused ? 'play' : 'pause', 26);
            play.setAttribute('aria-label', media.paused ? 'Tocar' : 'Pausar');
        };
        media.addEventListener('loadedmetadata', () => {
            body.querySelector('.uv-t-dur').textContent = formatDuration(media.duration);
            body.querySelector('.uv-player-dur').textContent = ` · ${formatDuration(media.duration)}`;
        });
        media.addEventListener('timeupdate', () => {
            body.querySelector('.uv-t-cur').textContent = formatDuration(media.currentTime);
            if (media.duration && !seek.matches(':active')) seek.value = String(Math.round((media.currentTime / media.duration) * 1000));
            seek.style.setProperty('--p', `${(seek.value / 10).toFixed(1)}%`);
        });
        seek.addEventListener('input', () => {
            if (media.duration) media.currentTime = (seek.value / 1000) * media.duration;
            seek.style.setProperty('--p', `${(seek.value / 10).toFixed(1)}%`);
        });
        media.addEventListener('play', sync);
        media.addEventListener('pause', sync);
    }
    bindSwipe(body);
}

// ---------- edição de texto ----------

function toggleEdit(force) {
    const s = current;
    if (!s || s.text == null || !s.file.path) return;
    const btn = $('[data-uv="edit"]');
    const on = force ?? !s.editing;
    if (!on) {
        (s.dirty ? askConfirm({ title: 'Alterações não salvas', message: `Descartar as alterações em "${s.file.name}"?`, confirm: 'Descartar', danger: true }) : Promise.resolve(true))
            .then(ok => {
                if (!ok || current !== s) return;
                setDirty(false);
                s.editing = false;
                s.editor = null;
                btn.setAttribute('aria-pressed', 'false');
                showBody();
            });
        return;
    }
    s.editing = true;
    btn.setAttribute('aria-pressed', 'true');
    const body = s.body;
    body.className = 'uv-body';
    const editor = document.createElement('textarea');
    editor.className = 'uv-editor mono';
    editor.spellcheck = false;
    editor.setAttribute('autocapitalize', 'off');
    editor.setAttribute('autocorrect', 'off');
    editor.setAttribute('aria-label', `Conteúdo de ${s.file.name}`);
    editor.wrap = s.wrap ? 'soft' : 'off';
    editor.value = s.text;
    editor.addEventListener('input', () => setDirty(true));
    editor.addEventListener('keydown', e => {
        if (e.key === 'Tab' && !e.ctrlKey && !e.altKey && !e.metaKey) {
            e.preventDefault();
            document.execCommand('insertText', false, '    ');
        }
    });
    body.replaceChildren(editor);
    s.editor = editor;
    if (s.views) {
        s.view = s.views.some(([k]) => k === 'code') ? 'code' : s.view;
        s.el.querySelectorAll('[data-view]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.view === s.view)));
    }
    show('[data-uv="wrap"]', true);
    updateMeta();
    if (!coarse()) editor.focus({ preventScroll: true });
    editor.setSelectionRange(0, 0);
}

function setDirty(dirty) {
    const s = current;
    if (!s) return;
    s.dirty = dirty;
    show('[data-uv="save"]', dirty);
    s.el.classList.toggle('dirty', dirty);
    updateMeta();
}

async function save({ force = false } = {}) {
    const s = current;
    if (!s?.editor) return false;
    const btn = $('[data-uv="save"]');
    btn.disabled = true;
    try {
        const info = await api('PUT', 'text', { body: { source: s.file.source, path: s.file.path, text: s.editor.value, expectMtime: s.mtime, force } });
        s.mtime = info.mtime;
        s.text = s.editor.value;
        setDirty(false);
        toast(`"${s.file.name}" salvo.`);
        s.opts.host?.onSaved?.(s.file);
        return true;
    } catch (e) {
        if (e.status === 409) {
            const overwrite = await askConfirm({ title: 'O arquivo mudou', message: `${e.message} Salvar por cima mesmo assim?`, confirm: 'Salvar por cima', danger: true });
            if (overwrite) return save({ force: true });
        } else toast(e.message, { tone: 'error' });
        return false;
    } finally {
        btn.disabled = false;
    }
}

// ---------- navegação ----------

function setView(view) {
    const s = current;
    if (!s || s.view === view) return;
    if (s.editing) {
        s.text = s.editor.value;
        s.editing = false;
        s.editor = null;
        $('[data-uv="edit"]').setAttribute('aria-pressed', 'false');
    }
    s.view = view;
    s.el.querySelectorAll('[data-view]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.view === view)));
    show('[data-uv="copy"]', ['text', 'markdown', 'html'].includes(s.kind) || (s.kind === 'sheet' && view === 'code'));
    showBody();
}

async function goBack() {
    const s = current;
    if (!s?.stack.length || !(await confirmLeave())) return;
    const prev = s.stack.pop();
    const stack = s.stack;
    unmount();
    s.file = prev.file;
    s.opts = prev.opts;
    s.stack = stack;
    render();
}

function step(delta) {
    const s = current;
    if (!s?.siblings.length) return;
    const i = s.siblings.findIndex(f => f.path === s.file.path);
    if (i < 0) return;
    openViewer(s.siblings[(i + delta + s.siblings.length) % s.siblings.length], { ...s.opts, push: false, view: undefined, asText: false, edit: false });
}

function bindSwipe(el, allowed = () => true) {
    let start = null;
    el.addEventListener('touchstart', e => {
        start = e.touches.length === 1 && allowed() ? { x: e.touches[0].clientX, y: e.touches[0].clientY, t: Date.now() } : null;
    }, { passive: true });
    el.addEventListener('touchend', e => {
        if (!start) return;
        const t = e.changedTouches[0];
        const dx = t.clientX - start.x;
        const dy = t.clientY - start.y;
        if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5 && Date.now() - start.t < 600) step(dx < 0 ? 1 : -1);
        start = null;
    }, { passive: true });
}

/** Celular: puxar a barra de cima para baixo fecha. */
function bindPullToClose(bar) {
    let start = null;
    bar.addEventListener('touchstart', e => {
        if (e.touches.length !== 1 || e.target.closest('button')) { start = null; return; }
        start = { y: e.touches[0].clientY, t: Date.now() };
    }, { passive: true });
    bar.addEventListener('touchend', e => {
        if (!start) return;
        const dy = e.changedTouches[0].clientY - start.y;
        if (dy > 80 && Date.now() - start.t < 700) closeViewer();
        start = null;
    }, { passive: true });
}

function moreItems() {
    const s = current;
    const { file } = s;
    const small = narrow();
    const items = [];
    if (s.editor) items.push({ label: 'Salvar', icon: 'save', hint: small ? '' : 'Ctrl+S', disabled: !s.dirty, run: () => save() }, 'separator');
    if (small || coarse()) {
        if (!$('[data-uv="reload"]').hidden) items.push({ label: 'Executar de novo', icon: 'rotate-cw', run: () => act('reload') });
        if (!$('[data-uv="copy"]').hidden) items.push({ label: 'Copiar conteúdo', icon: 'copy', run: () => act('copy') });
        if (file.path) items.push({ label: 'Baixar', icon: 'download', run: () => download(file) });
        if (file.path && s.opts.host?.openInFiles) items.push({ label: 'Abrir nos Arquivos', icon: 'folder', run: () => act('files') });
        if (file.path) items.push({ label: 'Abrir em nova aba', icon: 'externalLink', run: () => window.open(rawUrl(file), '_blank', 'noopener') });
    }
    if (file.path) items.push({ label: 'Copiar caminho', icon: 'link', run: () => copyText(file.path).then(ok => toast(ok ? 'Caminho copiado.' : 'Não deu para copiar.')) });
    if (file.path && s.text == null && !['image', 'video', 'audio'].includes(s.kind)) {
        items.push({ label: 'Abrir como texto', icon: 'fileText', run: () => openViewer(file, { ...s.opts, asText: true, push: false }) });
    }
    const extra = s.opts.host?.menu?.(file) || [];
    if (extra.length) items.push('separator', ...extra);
    return items.filter((it, i, all) => it !== 'separator' || (i > 0 && all[i - 1] !== 'separator' && i < all.length - 1));
}

function act(name, btn) {
    const s = current;
    if (!s) return;
    const { file } = s;
    if (name === 'close') closeViewer();
    else if (name === 'back') goBack();
    else if (name === 'save') save();
    else if (name === 'edit') toggleEdit();
    else if (name === 'wrap') {
        s.wrap = !s.wrap;
        localStorage.setItem('meuterminal-viewer-wrap', s.wrap ? '1' : '0');
        $('[data-uv="wrap"]').setAttribute('aria-pressed', String(s.wrap));
        if (s.editor) s.editor.wrap = s.wrap ? 'soft' : 'off';
        s.body.querySelector('.uv-code')?.classList.toggle('wrap', s.wrap);
    } else if (name === 'reload') {
        s.text = null;
        if (s.view !== 'run') setView('run'); else showBody();
    } else if (name === 'copy') {
        const text = s.editor ? s.editor.value : s.text ?? file.text;
        (text != null ? copyText(text) : api('GET', 'text', { params: { source: file.source, path: file.path } }).then(d => copyText(d.text)))
            .then(ok => (btn ? flashCopied(btn, ok) : toast(ok ? 'Copiado.' : 'Não deu para copiar.'))).catch(e => toast(e.message, { tone: 'error' }));
    } else if (name === 'download') download(file);
    else if (name === 'tab') window.open(rawUrl(file), '_blank', 'noopener');
    else if (name === 'files') {
        const host = s.opts.host;
        closeViewer().then(ok => ok && host?.openInFiles?.(file.path));
    } else if (name === 'more') {
        const items = moreItems();
        if (coarse()) openActionSheet(items.map(it => (it === 'separator' ? it : { ...it, hint: undefined })), { title: file.name, source: btn });
        else showMenu(items, { anchor: btn, label: 'Ações do arquivo' });
    } else if (name === 'prev' || name === 'next') step(name === 'next' ? 1 : -1);
}

function onClick(e) {
    if (onCodeClick(e)) return;
    const mention = e.target.closest('[data-open-file]');
    if (mention && current.body.contains(mention)) {
        // Um arquivo citado no documento: abre aqui mesmo, a partir da pasta dele (seta ← volta)
        const target = mention.dataset.openFile;
        const dir = dirOf(current.file.path);
        pushUntil = Date.now() + 5000;
        if (current.opts.host?.openFile?.(target, dir || undefined)) return;
        pushUntil = 0;
        const full = /^[/~]/.test(target) ? target : `${dir === '/' ? '' : dir}/${target.replace(/^\.\//, '')}`;
        openViewer({ path: full, source: current.file.source }, { host: current.opts.host, push: true });
        return;
    }
    const tab = e.target.closest('[data-view]');
    if (tab) { setView(tab.dataset.view); return; }
    const btn = e.target.closest('[data-uv]');
    if (btn) act(btn.dataset.uv, btn);
}

function onKey(e) {
    if (!current) return;
    // Menus e diálogos por cima cuidam das próprias teclas
    if (document.querySelector('.menu, .action-sheet, dialog[open]')) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 's' && current.editor) {
        e.preventDefault();
        e.stopPropagation();
        save();
        return;
    }
    if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (current.zoomed) { current.body.querySelector('[data-z="fit"]')?.click(); return; }
        closeViewer();
        return;
    }
    if (e.target.closest?.('textarea, input, video, audio, [contenteditable="true"]')) return;
    if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && current.siblings?.length && !current.zoomed && !mod) {
        e.preventDefault();
        e.stopPropagation();
        step(e.key === 'ArrowRight' ? 1 : -1);
    } else if (e.key === 'Backspace' && e.altKey === false && current.stack.length && !mod) {
        e.preventDefault();
        goBack();
    }
}
