/**
 * filesSession.js
 * "Arquivos" tab: a file manager for the server's folders and, when rclone is installed,
 * its remotes (Google Drive...). Browse, preview, edit text, upload, download, copy/move,
 * rename, trash, search, favorites. Same interface as TerminalSession, so tabs, status bar
 * and menus work with it.
 *
 * Três jeitos de mostrar (data-mode no .fm, decidido pela tela e pelo ponteiro):
 * - desk  (PC, mouse): árvore à esquerda, barra de comandos, colunas, painel de detalhes.
 * - phone (celular): cabeçalho compacto (≤ 140 px), busca sempre à vista, folhas que sobem de
 *   baixo no lugar dos menus, botão + flutuante. Toque abre, toque longo seleciona.
 * - mid   (tablet, janela estreita): o cabeçalho do celular com o caminho inteiro.
 * Tipos, ícones e nomes cortados no meio vêm de fileTypes.js (uma fonte para todas as telas).
 */
import { viewerKind } from '../agent/fileViewer.js';
import { renderMarkdown } from '../agent/markdown.js';
import { highlightIn, highlightFile, onCodeClick } from '../agent/codeblock.js';
import { cleanPath, looksLikePath } from '../ui/pathInput.js';
import { STATE, SESSION_COLORS } from './session.js';
import StorageManager from './storage.js';
import { icon } from '../ui/icons.js';
import { showMenu } from '../ui/contextMenu.js';
import { openActionSheet } from '../ui/actionSheet.js';
import { toast } from '../ui/toast.js';
import { askText, askConfirm, showInfo } from '../ui/prompt.js';
import { haptic } from '../ui/haptics.js';
import {
    extOf, categoryOf, typeLabel, fileIcon, splitName, truncateMiddle, CATEGORY_LABEL, MEDIA_CATEGORIES, TEXT_CATEGORIES,
} from './fileTypes.js';

const prefs = new StorageManager('meuterminal-');
const coarse = () => window.matchMedia('(pointer: coarse)').matches;
const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const basePath = () => (window.appConfig?.basePath || '').replace(/\/+$/, '');
const LONG_PRESS = 450;
const UPLOAD_CONCURRENCY = 2;
const THUMB_MAX = 15 * 1024 * 1024;
const PREVIEW_TEXT_MAX = 100 * 1024;
const VIRTUAL_MIN = 500; // pastas maiores que isso só desenham as linhas à vista
const CODE_LINES_MAX = 50000;
const isDesktop = () => document.documentElement.hasAttribute('data-desktop');
const isIphone = () => document.documentElement.hasAttribute('data-iphone');
const WJ = '\u2060'; // word joiner: o nome não quebra no hífen
const TEXTLIKE_EXT = new Set(['csv', 'tsv']); // planilhas em texto abrem no visualizador de texto

/** desk | phone | mid */
function layoutMode() {
    if (isDesktop()) return 'desk';
    if (isIphone() || (coarse() && Math.min(window.innerWidth, window.innerHeight) < 600)) return 'phone';
    return window.innerWidth < 600 ? 'phone' : 'mid';
}

// ---------- helpers ----------

function esc(text) {
    return String(text ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** Texto com o termo buscado marcado (<mark>), já escapado. */
function marked(text, term) {
    const t = String(term || '').trim().toLowerCase();
    if (!t) return esc(text);
    const lower = String(text).toLowerCase();
    let out = '';
    let at = 0;
    for (let i = lower.indexOf(t); i >= 0; i = lower.indexOf(t, at)) {
        out += `${esc(text.slice(at, i))}<mark>${esc(text.slice(i, i + t.length))}</mark>`;
        at = i + t.length;
    }
    return out + esc(text.slice(at));
}

function query(params) {
    const q = new URLSearchParams();
    Object.entries(params).forEach(([k, v]) => {
        if (Array.isArray(v)) v.forEach(item => q.append(k, item));
        else if (v !== undefined && v !== null) q.append(k, String(v));
    });
    return q.toString();
}

function apiUrl(route, params) {
    return `${basePath()}/api/files/${route}${params ? `?${query(params)}` : ''}`;
}

async function request(method, route, { params, body } = {}) {
    const response = await fetch(apiUrl(route, params), {
        method,
        credentials: 'same-origin',
        cache: 'no-store',
        headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (response.redirected && /\/login$/.test(new URL(response.url).pathname)) {
        window.location.href = `${basePath()}/login`;
        throw new Error('Sua sessão expirou. Entre de novo.');
    }
    let data = null;
    try {
        data = await response.json();
    } catch { /* empty body */ }
    if (!response.ok) {
        const error = new Error(data?.error || `Erro ${response.status}`);
        error.status = response.status;
        throw error;
    }
    return data;
}

const sizeFormat = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 1 });
function formatSize(bytes) {
    if (bytes === null || bytes === undefined) return '';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let n = bytes;
    let i = 0;
    while (n >= 1024 && i < units.length - 1) {
        n /= 1024;
        i++;
    }
    return `${i === 0 ? n : sizeFormat.format(n)} ${units[i]}`;
}

const timeFormat = new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', minute: '2-digit' });
const dayFormat = new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: 'short' });
const fullDateFormat = new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric' });
const longFormat = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'long', timeStyle: 'short' });
function formatDate(ms) {
    if (!ms) return '';
    const d = new Date(ms);
    const now = new Date();
    if (d.toDateString() === now.toDateString()) return `hoje ${timeFormat.format(d)}`;
    if (d.getFullYear() === now.getFullYear()) return dayFormat.format(d).replace('.', '');
    return fullDateFormat.format(d);
}
const fullDate = ms => (ms ? new Date(ms).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');
function formatDuration(sec) {
    if (!Number.isFinite(sec)) return '';
    const s = Math.round(sec);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = String(s % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`;
}

const collator = new Intl.Collator('pt-BR', { numeric: true, sensitivity: 'base' });
const SORTS = [['name', 'Nome'], ['mtime', 'Data de modificação'], ['size', 'Tamanho'], ['type', 'Tipo']];
const SORT_SHORT = { name: 'Nome', mtime: 'Data', size: 'Tamanho', type: 'Tipo' };

/** Divide o HTML do highlight.js em linhas, fechando e reabrindo os <span> em cada quebra. */
function splitHighlighted(html) {
    const lines = [];
    const stack = [];
    let cur = '';
    html.replace(/(<span[^>]*>)|(<\/span>)|([^<]+)/g, (m, open, close, text) => {
        if (open) {
            stack.push(open);
            cur += open;
        } else if (close) {
            stack.pop();
            cur += close;
        } else {
            text.split('\n').forEach((part, i) => {
                if (i > 0) {
                    lines.push(cur + '</span>'.repeat(stack.length));
                    cur = stack.join('');
                }
                cur += part;
            });
        }
        return '';
    });
    lines.push(cur);
    return lines;
}

/** Shared by every files tab: copy/cut clipboard, favorites, sources. */
const shared = {
    clipboard: null, // { op: 'copy' | 'move', items: [{ source, path, name, type }] }
    listeners: new Set(),
    favorites: null,
    sources: null,
    setClipboard(value) {
        this.clipboard = value;
        this.listeners.forEach(fn => fn());
    },
    notify() {
        this.listeners.forEach(fn => fn());
    },
    async loadFavorites(force = false) {
        if (!this.favorites || force) {
            try {
                this.favorites = await request('GET', 'favorites');
            } catch {
                this.favorites = this.favorites || [];
            }
        }
        return this.favorites;
    },
    async saveFavorites(list) {
        this.favorites = list;
        this.notify();
        try {
            this.favorites = await request('PUT', 'favorites', { body: list });
        } catch (e) {
            toast(`Não foi possível salvar os favoritos: ${e.message}`, { tone: 'error' });
        }
        this.notify();
    },
    async loadSources(force = false) {
        if (!this.sources || force) {
            try {
                this.sources = await request('GET', 'sources');
            } catch {
                this.sources = this.sources || { home: '', rclone: false, sources: [{ id: 'local', name: 'Este servidor', type: 'local' }] };
            }
        }
        return this.sources;
    },
};

export default class FilesSession {
    /**
     * @param {object} opts
     * @param {object} opts.row - session from /api/sessions (kind 'files': url = source, cwd = folder)
     * @param {object} opts.settings - SettingsManager
     * @param {object} opts.hooks - callbacks into the workspace
     */
    constructor({ row, settings, hooks }) {
        this.kind = 'files';
        this.id = row.id;
        this.name = row.name;
        this.pinned = !!row.pinned;
        this.color = SESSION_COLORS.includes(row.color) ? row.color : 'blue';
        this.settings = settings;
        this.hooks = hooks;

        // Fields the rest of the app reads from terminal sessions
        this.state = STATE.CONNECTING;
        this.shell = 'arquivos';
        this.startCwd = row.startCwd || '';
        this.cwd = row.cwd || null;
        this.process = null;
        this.branch = null;
        this.pid = null;
        this.terminal = null;
        this.addons = null;
        this.hasActivity = false;

        this.source = row.url || 'local';
        this.path = row.cwd || '';
        this.sep = '/';
        this.parent = null;
        this.entries = [];
        this.visible = [];
        this.selection = new Set(); // paths
        this.selectMode = false; // celular: "Selecionar" no menu da pasta, antes de marcar o primeiro
        this.cursor = -1;
        this.anchor = -1;
        this.filter = '';
        this.results = null; // recursive search: { query, entries, truncated }
        this.back = [];
        this.forward = [];
        this.navSeq = 0;
        this.lastNav = 0;
        this.loading = false;
        this.skeleton = false;
        this.error = null;
        this.uploads = [];
        this.viewer = null;
        this.undoStack = [];
        this.trashCount = 0;
        this.detailSeq = 0;
        this.treeOpen = new Set();
        this.treeKids = new Map();
        this.win = null; // janela desenhada quando a lista é virtual: { start, end }

        const saved = prefs.get('files', {});
        this.prefs = {
            view: saved.view === 'grid' ? 'grid' : 'list',
            sort: ['name', 'size', 'mtime', 'type'].includes(saved.sort) ? saved.sort : 'name',
            desc: !!saved.desc,
            hidden: !!saved.hidden,
            side: saved.side !== false,
            details: saved.details !== false,
        };

        this.active = false;
        this.disposed = false;
        this.ws = null;
        this.reconnectAttempts = 0;
        this.timers = new Set();
        this.onShared = () => this.renderBars();
        shared.listeners.add(this.onShared);

        this.panel = document.createElement('div');
        this.panel.className = 'terminal-panel files-panel';
        this.panel.id = `panel-${this.id}`;
        this.panel.setAttribute('role', 'tabpanel');
        this.panel.setAttribute('aria-labelledby', `tab-${this.id}`);
    }

    get sizeLabel() {
        if (this.results) return `${this.results.entries.length} resultados`;
        return this.entries.length ? `${this.visible.length} ${this.visible.length === 1 ? 'item' : 'itens'}` : '';
    }

    get sourceName() {
        if (this.source === 'local') return 'Este servidor';
        return this.source;
    }

    get mode() {
        return this.el?.root.dataset.mode || layoutMode();
    }

    // ---------- paths ----------

    join(dir, name) {
        if (this.source !== 'local' || this.sep === '/') return dir.endsWith('/') ? dir + name : `${dir}/${name}`;
        return dir.endsWith(this.sep) ? dir + name : dir + this.sep + name;
    }

    parentOf(entry) {
        return entry.path.slice(0, Math.max(1, entry.path.length - entry.name.length - 1)) || this.sep;
    }

    /** Home shown as "~" (local), remote as "gdrive:/pasta". Só como texto técnico. */
    prettyPath(path = this.path, source = this.source) {
        if (source !== 'local') return `${source}:${path}`;
        const home = shared.sources?.home;
        if (home && (path === home || path.startsWith(home + this.sep))) return '~' + path.slice(home.length);
        return path;
    }

    /** O caminho para quem lê: "Início › Projetos › app". */
    friendlyPath(path = this.path, source = this.source) {
        if (source !== 'local') return [source, ...path.split('/').filter(Boolean)].join(' › ');
        const home = shared.sources?.home;
        if (home && (path === home || path.startsWith(home + '/'))) return ['Início', ...path.slice(home.length).split('/').filter(Boolean)].join(' › ');
        return ['Servidor', ...path.split('/').filter(Boolean)].join(' › ');
    }

    displayCwd() {
        return this.path ? this.prettyPath() : '';
    }

    crumbs() {
        if (!this.path) return [];
        if (this.source !== 'local' || this.sep === '/') {
            const parts = this.path.split('/').filter(Boolean);
            const list = [{ label: this.source === 'local' ? 'Servidor' : this.source, path: '/', root: true }];
            let acc = '';
            parts.forEach(part => {
                acc += `/${part}`;
                list.push({ label: part, path: acc });
            });
            // Local paths under home start at "Início"
            const home = this.source === 'local' ? shared.sources?.home : null;
            if (home && home !== '/' && (this.path === home || this.path.startsWith(home + '/'))) {
                const depth = home.split('/').filter(Boolean).length;
                return [{ label: 'Início', path: home, home: true }, ...list.slice(depth + 1)];
            }
            return list;
        }
        // Windows-style local path (development)
        const parts = this.path.split(this.sep).filter(Boolean);
        let acc = '';
        return parts.map((part, i) => {
            acc = i === 0 ? part + this.sep : acc + (acc.endsWith(this.sep) ? '' : this.sep) + part;
            return { label: part, path: acc };
        });
    }

    currentName() {
        if (this.results) return 'Resultados';
        if (this.inTrash() && this.path === this.trashDir()) return 'Lixeira';
        return this.crumbs().at(-1)?.label || this.path || 'Arquivos';
    }

    // ---------- view ----------

    mount(parent) {
        parent.appendChild(this.panel);
        this.panel.innerHTML = `
            <div class="fm" data-view="${this.prefs.view}" data-mode="${layoutMode()}">
                <aside class="fm-side" aria-label="Locais"></aside>
                <div class="fm-scrim" hidden></div>
                <div class="fm-main">
                    <header class="fm-top">
                        <div class="fm-toolbar">
                            <button type="button" class="icon-btn fm-not-desk" data-act="side" aria-label="Locais e favoritos" title="Locais e favoritos">${icon('panelLeft', 20)}</button>
                            <button type="button" class="icon-btn fm-not-phone" data-act="back" aria-label="Voltar" title="Voltar (Alt+←)" disabled>${icon('arrowLeft', 18)}</button>
                            <button type="button" class="icon-btn fm-not-phone" data-act="forward" aria-label="Avançar" title="Avançar (Alt+→)" disabled>${icon('arrowLeft', 18)}</button>
                            <button type="button" class="icon-btn" data-act="up" aria-label="Pasta acima" title="Pasta acima (Alt+↑)">${icon('arrowUp', 18)}</button>
                            <button type="button" class="icon-btn fm-only-desk" data-act="reload" aria-label="Atualizar" title="Atualizar (F5)">${icon('refresh', 17)}</button>
                            <button type="button" class="fm-where fm-only-phone" data-act="where" aria-label="Caminho da pasta"></button>
                            <nav class="fm-crumbs fm-not-phone" aria-label="Caminho"></nav>
                            <input type="text" class="fm-path-input" hidden aria-label="Caminho da pasta" placeholder="Cole ou digite o caminho" autocapitalize="off" autocorrect="off" spellcheck="false">
                            <button type="button" class="icon-btn fm-not-desk" data-act="more" aria-label="Mais ações da pasta">${icon('more', 20)}</button>
                        </div>
                        <div class="fm-cmdbar fm-only-desk" role="toolbar" aria-label="Comandos"></div>
                        <div class="fm-filterbar fm-not-desk">
                            <div class="fm-subbar">
                                <button type="button" class="fm-sort-btn" data-do="sort-menu" aria-haspopup="menu"></button>
                                <span class="fm-count" aria-hidden="true"></span>
                                <span class="fm-grow"></span>
                                <span class="fm-seg" role="group" aria-label="Visualização">
                                    <button type="button" data-do="view-list" aria-label="Ver em lista" title="Lista">${icon('listView', 18)}</button>
                                    <button type="button" data-do="view-grid" aria-label="Ver em grade" title="Grade">${icon('grid', 18)}</button>
                                </span>
                            </div>
                        </div>
                    </header>
                    <form class="fm-search" role="search">
                        ${icon('search', 17)}
                        <input type="search" enterkeyhint="search" autocapitalize="off" autocorrect="off" spellcheck="false"
                            placeholder="Buscar nesta pasta" aria-label="Buscar nesta pasta">
                        <kbd class="fm-kbd">Ctrl+F</kbd>
                        <button type="button" class="icon-btn fm-search-clear" data-act="search-clear" aria-label="Limpar busca" hidden>${icon('x', 15)}</button>
                    </form>
                    <div class="fm-progress" hidden></div>
                    <div class="fm-results-bar" hidden></div>
                    <div class="fm-head" role="presentation">
                        <button type="button" data-sort="name">Nome</button>
                        <button type="button" data-sort="mtime">Modificado</button>
                        <button type="button" data-sort="type">Tipo</button>
                        <button type="button" data-sort="size">Tamanho</button>
                    </div>
                    <div class="fm-list" role="listbox" aria-multiselectable="true" tabindex="0" aria-label="Arquivos"></div>
                    <div class="fm-bars">
                        <div class="fm-pastebar" hidden></div>
                        <div class="fm-selbar" role="toolbar" aria-label="Seleção" hidden></div>
                    </div>
                    <button type="button" class="fm-fab" aria-label="Novo: pasta, arquivo ou enviar">${icon('plus', 26)}</button>
                    <div class="fm-uploads" hidden></div>
                    <div class="fm-drop" hidden><div>${icon('cloudUpload', 34)}<strong></strong><span></span></div></div>
                    <div class="fm-status"></div>
                    <div class="fm-sr" role="status" aria-live="polite"></div>
                </div>
                <aside class="fm-details" aria-label="Detalhes"></aside>
                <div class="fm-viewer" hidden role="dialog" aria-modal="false"></div>
                <input type="file" class="fm-file-input" multiple hidden>
            </div>`;
        const q = sel => this.panel.querySelector(sel);
        this.el = {
            root: q('.fm'),
            side: q('.fm-side'),
            scrim: q('.fm-scrim'),
            main: q('.fm-main'),
            top: q('.fm-top'),
            toolbar: q('.fm-toolbar'),
            where: q('.fm-where'),
            crumbs: q('.fm-crumbs'),
            pathInput: q('.fm-path-input'),
            cmdbar: q('.fm-cmdbar'),
            filterbar: q('.fm-filterbar'),
            subbar: q('.fm-subbar'),
            count: q('.fm-count'),
            progress: q('.fm-progress'),
            search: q('.fm-search'),
            searchInput: q('.fm-search input'),
            searchClear: q('.fm-search-clear'),
            resultsBar: q('.fm-results-bar'),
            head: q('.fm-head'),
            list: q('.fm-list'),
            bars: q('.fm-bars'),
            pastebar: q('.fm-pastebar'),
            selbar: q('.fm-selbar'),
            fab: q('.fm-fab'),
            uploads: q('.fm-uploads'),
            drop: q('.fm-drop'),
            viewer: q('.fm-viewer'),
            status: q('.fm-status'),
            live: q('.fm-sr'),
            details: q('.fm-details'),
            fileInput: q('.fm-file-input'),
        };
        // "Avançar" é a seta de voltar espelhada (o mesmo desenho)
        this.el.toolbar.querySelector('[data-act="forward"] svg').style.transform = 'scaleX(-1)';
        this.applyMode();
        this.applySidePref();
        this.bindToolbar();
        this.bindList();
        this.bindKeyboard();
        this.bindDrop();
        this.onResize = () => {
            if (this.el.root.dataset.mode !== layoutMode()) {
                this.applyMode();
                this.render();
            } else if (this.win) this.renderList();
        };
        window.addEventListener('resize', this.onResize);
        this.connect();
        shared.loadSources().then(() => {
            this.refreshTrashCount();
            this.renderSide();
            this.renderCrumbs();
            this.hooks.onInfo(this);
        });
        shared.loadFavorites().then(() => this.renderSide());
        this.navigate(this.source, this.path, { push: false, persist: false, fallback: true });
    }

    /** Põe a busca no lugar do modo: na barra do PC, ou na linha própria no celular. */
    applyMode() {
        const mode = layoutMode();
        const { root, toolbar, filterbar, search, searchInput } = this.el;
        root.dataset.mode = mode;
        if (mode === 'desk') toolbar.appendChild(search);
        else filterbar.prepend(search);
        searchInput.placeholder = mode === 'desk' ? 'Buscar nesta pasta' : 'Buscar';
        if (mode !== 'desk') this.closeSideDrawer();
    }

    setActive(active) {
        this.active = active;
        this.panel.classList.toggle('active', active);
        this.panel.setAttribute('aria-hidden', String(!active));
        if (active && this.mountedOnce) this.refresh({ quiet: true });
        this.mountedOnce = true;
    }

    focus() {
        if (coarse() || !this.el) return;
        if (this.viewer?.editor) this.viewer.editor.focus({ preventScroll: true });
        else this.el.list.focus({ preventScroll: true });
    }

    applySettings() { /* uses the app theme via CSS */ }

    applyRow(row) {
        this.name = row.name;
        this.pinned = !!row.pinned;
        if (SESSION_COLORS.includes(row.color)) this.color = row.color;
        // Another device moved this tab to another folder: follow (not while we navigate)
        const source = row.url || 'local';
        if (this.el && row.cwd && (source !== this.source || row.cwd !== this.path)
            && Date.now() - this.lastNav > 3000 && !this.loading) {
            this.navigate(source, row.cwd, { persist: false });
        }
    }

    // ---------- connection (only for workspace notices) ----------

    connect() {
        if (this.disposed) return;
        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const ws = new WebSocket(`${protocol}//${window.location.host}${basePath()}/?${query({ session: this.id })}`);
        this.ws = ws;
        ws.onopen = () => {
            this.reconnectAttempts = 0;
            this.setState(STATE.CONNECTED);
        };
        ws.onmessage = event => {
            let m;
            try {
                m = JSON.parse(event.data);
            } catch {
                return;
            }
            if (m.type === 'workspace') this.hooks.onWorkspaceChanged();
            else if (m.nonce) this.hooks.onServerMessage(m); // app-wide notices (open-tab, notify, split...)
        };
        ws.onerror = () => ws.close();
        ws.onclose = event => {
            if (this.ws !== ws || this.disposed) return;
            if (event.code === 1008) {
                this.setState(STATE.ERROR);
                this.hooks.onAuthRequired();
                return;
            }
            if (event.code === 4404) {
                this.hooks.onRemoved(this);
                return;
            }
            if (this.reconnectAttempts < 6) {
                this.setState(STATE.RECONNECTING);
                this.later(() => this.connect(), 1000 * Math.pow(2, this.reconnectAttempts++));
            } else {
                this.setState(STATE.DISCONNECTED);
            }
        };
    }

    reconnectIfDropped() {
        if (this.state === STATE.DISCONNECTED) {
            this.reconnectAttempts = 0;
            this.connect();
        }
    }

    setState(state) {
        if (this.state === state) return;
        this.state = state;
        this.hooks.onStateChange(this);
    }

    // ---------- navigation ----------

    /**
     * Opens a folder. push = add to back history; persist = save the tab's location;
     * fallback = on error, go home instead of showing the error (saved folder was deleted).
     */
    async navigate(source, path, { push = true, persist = true, fallback = false, keepSearch = false } = {}) {
        const seq = ++this.navSeq;
        const moving = source !== this.source || path !== this.path || !this.entries.length;
        this.setLoading(true, { moving });
        let data;
        try {
            data = await request('GET', 'list', { params: { source, path } });
        } catch (e) {
            if (seq !== this.navSeq || this.disposed) return;
            this.setLoading(false);
            if (fallback && (source !== 'local' || path)) {
                toast(`Não deu para abrir ${path || source}: ${e.message}`, { tone: 'error' });
                return this.navigate('local', '', { push: false, persist: true });
            }
            if (!this.path || moving) {
                this.error = { message: e.message, status: e.status, source, path };
                this.renderList();
            } else {
                toast(e.message, { tone: 'error' });
            }
            return;
        }
        if (seq !== this.navSeq || this.disposed) return;
        const moved = data.source !== this.source || data.path !== this.path;
        if (push && moved && this.path) {
            this.back.push({ source: this.source, path: this.path });
            this.forward = [];
        }
        this.source = data.source;
        this.shell = data.source === 'local' ? 'arquivos' : `rclone · ${data.source}`;
        this.path = data.path;
        this.cwd = data.path;
        this.sep = data.sep || '/';
        this.parent = data.parent;
        this.entries = data.entries.map(e => ({ ...e, path: this.join(data.path, e.name), source: data.source }));
        this.truncated = data.truncated;
        this.error = null;
        if (moved) {
            this.selection.clear();
            this.selectMode = false;
            this.touchSelect = false;
            this.cursor = -1;
            this.anchor = -1;
            this.filter = '';
            this.el.searchInput.value = '';
            if (!keepSearch) this.closeResults();
        }
        this.setLoading(false);
        this.render();
        if (moved) this.el.list.scrollTop = 0;
        if (persist && moved) this.persistLocation();
        if (moved && this.mode !== 'desk') this.closeSideDrawer();
    }

    refresh({ quiet = false } = {}) {
        if (!this.path && !quiet) return this.navigate(this.source, '', { push: false });
        if (!this.path) return undefined;
        return this.navigate(this.source, this.path, { push: false, persist: false, keepSearch: true });
    }

    goUp() {
        if (this.results) return this.closeResults(true);
        if (this.parent) this.navigate(this.source, this.parent);
    }

    goBack() {
        const prev = this.back.pop();
        if (!prev) return;
        this.forward.push({ source: this.source, path: this.path });
        this.navigate(prev.source, prev.path, { push: false });
    }

    goForward() {
        const next = this.forward.pop();
        if (!next) return;
        this.back.push({ source: this.source, path: this.path });
        this.navigate(next.source, next.path, { push: false });
    }

    goHome() {
        this.navigate('local', shared.sources?.home || '');
    }

    persistLocation() {
        this.lastNav = Date.now();
        fetch(`${basePath()}/api/sessions/${encodeURIComponent(this.id)}`, {
            method: 'PATCH',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ location: { source: this.source, path: this.path } }),
        }).catch(() => { /* next navigation saves it */ });
    }

    /** A barra fina aparece logo; o esqueleto da lista só se abrir outra pasta demorar. */
    setLoading(on, { moving = false } = {}) {
        this.loading = on;
        clearTimeout(this.progressTimer);
        clearTimeout(this.skeletonTimer);
        if (on) {
            this.progressTimer = this.later(() => { this.el.progress.hidden = false; }, 150);
            if (moving) {
                this.skeletonTimer = this.later(() => {
                    if (!this.loading) return;
                    this.skeleton = true;
                    this.renderList();
                }, 300);
            }
        } else {
            this.el.progress.hidden = true;
            this.skeleton = false;
        }
    }

    // ---------- rendering ----------

    /** A pasta aberta acabou de ser lida: a árvore mostra o que há nela agora. */
    syncTreeWithList() {
        if (this.mode !== 'desk' || this.source !== 'local' || !this.treeKids.has(this.path)) return;
        const dirs = (this.entries || []).filter(e => e.type === 'dir' && !e.name.startsWith('.'))
            .sort((a, b) => collator.compare(a.name, b.name));
        const names = list => list.map(d => d.name).join('/');
        if (names(dirs) === names(this.treeKids.get(this.path))) return;
        this.treeKids.set(this.path, dirs);
    }

    render() {
        if (!this.el) return;
        this.syncTreeWithList();
        if (this.mode === 'desk' && this.source === 'local' && this.path && this.path !== this.treePath) {
            this.treePath = this.path;
            this.expandTreeTo(this.path);
        }
        this.computeVisible();
        this.renderCrumbs();
        this.renderList();
        this.renderBars(); // inclui a barra de comandos, o rodapé e o painel de detalhes
        this.renderSide();
        this.hooks.onInfo(this);
    }

    computeVisible() {
        const base = this.results ? this.results.entries : this.entries;
        const f = this.filter.trim().toLowerCase();
        const { sort, desc, hidden } = this.prefs;
        const list = base.filter(e => (hidden || this.results || !e.name.startsWith('.'))
            && (!f || e.name.toLowerCase().includes(f)));
        const dir = desc ? -1 : 1;
        list.sort((a, b) => {
            if (a.type !== b.type) return a.type === 'dir' ? -1 : 1; // folders first
            let r = 0;
            if (sort === 'size') r = (a.size || 0) - (b.size || 0);
            else if (sort === 'mtime') r = (a.mtime || 0) - (b.mtime || 0);
            else if (sort === 'type') r = collator.compare(typeLabel(a), typeLabel(b));
            return (r || collator.compare(a.name, b.name)) * dir;
        });
        this.visible = list;
        // Itens selecionados que a busca escondeu saem da seleção (e do painel de detalhes)
        const shown = new Set(list.map(e => e.path));
        [...this.selection].forEach(p => { if (!shown.has(p)) this.selection.delete(p); });
        if (this.cursor >= list.length) this.cursor = list.length - 1;
    }

    renderCrumbs() {
        const crumbs = this.crumbs();
        this.crumbList = crumbs;
        const { crumbs: nav, where } = this.el;
        nav.innerHTML = crumbs.map((c, i) => {
            const last = i === crumbs.length - 1;
            const lead = i === 0 ? icon(this.inTrash() ? 'trash' : this.source !== 'local' ? 'cloud' : c.home ? 'house' : 'hardDrive', 15) : '';
            return `${i ? `<span class="fm-crumb-sep" aria-hidden="true">${icon('chevronRight', 14)}</span>` : ''}`
                + `<button type="button" class="fm-crumb" data-i="${i}" ${last ? 'aria-current="page"' : ''} title="${esc(c.path)}">${lead}<span>${esc(c.label)}</span></button>`;
        }).join('');
        // Keep the current folder in view on narrow screens
        nav.scrollLeft = nav.scrollWidth;
        // Celular: só o nome da pasta, e o caminho curto em cima ("Início › … › pai")
        const parents = crumbs.slice(0, -1).map(c => c.label);
        const trail = parents.length > 2 ? [parents[0], '…', parents.at(-1)] : parents;
        where.innerHTML = `<small>${esc(this.results ? `Busca em ${this.currentNameOf(crumbs)}` : trail.join(' › ') || (this.source === 'local' ? 'Este servidor' : this.source))}</small>`
            + `<strong>${esc(this.currentName())}</strong>`;
        where.setAttribute('aria-label', `Caminho: ${this.friendlyPath()}. Toque para ver o caminho inteiro.`);
    }

    currentNameOf(crumbs) {
        return crumbs.at(-1)?.label || '';
    }

    renderToolbar() {
        const q = act => this.el.toolbar.querySelector(`[data-act="${act}"]`);
        q('back').disabled = !this.back.length;
        q('forward').disabled = !this.forward.length;
        q('up').disabled = !this.parent && !this.results;
        this.el.root.dataset.view = this.prefs.view;
        const desk = this.mode === 'desk';
        this.el.head.querySelectorAll('[data-sort]').forEach(b => {
            const on = b.dataset.sort === this.prefs.sort;
            const label = b.dataset.label || (b.dataset.label = b.textContent.trim());
            b.classList.toggle('sorted', on);
            b.setAttribute('aria-sort', on ? (this.prefs.desc ? 'descending' : 'ascending') : 'none');
            b.innerHTML = `<span>${esc(label)}</span>${on ? icon(this.prefs.desc ? 'chevronDown' : 'chevronUp', 13) : ''}`;
        });
        // Celular / tablet: ordenação e visualização na linha de baixo
        this.el.subbar.querySelector('[data-do="sort-menu"]').innerHTML = `${icon('sort', 15)}<span>${esc(SORT_SHORT[this.prefs.sort])}</span>${icon(this.prefs.desc ? 'chevronDown' : 'chevronUp', 14)}`;
        this.el.subbar.querySelector('[data-do="sort-menu"]').setAttribute('aria-label', `Ordenar: ${SORTS.find(([k]) => k === this.prefs.sort)[1]}, ${this.prefs.desc ? 'decrescente' : 'crescente'}`);
        this.el.subbar.querySelectorAll('.fm-seg [data-do]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.do === `view-${this.prefs.view}`)));
        const count = this.visible.length;
        this.el.count.textContent = this.path ? `${count} ${count === 1 ? 'item' : 'itens'}` : '';
        this.el.fab.hidden = !!this.results || this.inTrash();
        if (desk) this.renderCmdbar();
        this.renderStatus();
        this.renderDetails(this.selectedEntries());
    }

    /** PC: criar e enviar sempre; as ações de arquivo só com algo selecionado (com rótulo). */
    renderCmdbar() {
        const { cmdbar } = this.el;
        const selected = this.selectedEntries();
        const n = selected.length;
        const inTrash = this.inTrash();
        const clip = shared.clipboard;
        const btn = (act, ic, label, { title = '', primary = false, danger = false, disabled = false, sq = false, pressed } = {}) => `<button type="button" class="btn-x${primary ? ' primary' : ''}${danger ? ' danger' : ''}${sq ? ' sq' : ''}" data-do="${act}"`
            + `${title ? ` title="${esc(title)}"` : ''} aria-label="${esc(label)}"${pressed !== undefined ? ` aria-pressed="${pressed}"` : ''}${disabled ? ' disabled' : ''}>${icon(ic, 16)}${sq ? '' : `<span>${esc(label)}</span>`}</button>`;
        let left;
        if (n) {
            const one = n === 1 ? selected[0] : null;
            left = `<span class="fm-ctx-count">${n} selecionado${n > 1 ? 's' : ''}</span>`
                + (inTrash
                    ? btn('restore', 'undo-2', 'Restaurar', { title: 'Restaurar para a pasta de origem' })
                        + btn('delete', 'trash', 'Excluir permanentemente', { danger: true, title: 'Excluir permanentemente (Del)' })
                    : (one ? btn('open', one.type === 'dir' ? 'folderOpen' : 'eye', 'Abrir', { title: 'Abrir (Enter)' }) : '')
                        + btn('cut', 'scissors', 'Recortar', { title: 'Recortar (Ctrl+X)' })
                        + btn('copy', 'copy', 'Copiar', { title: 'Copiar (Ctrl+C)' })
                        + (one ? btn('rename', 'pencil', 'Renomear', { title: 'Renomear (F2)' }) : '')
                        + btn('download', 'download', 'Baixar', { title: 'Baixar' })
                        + btn('delete', 'trash', 'Mover para a Lixeira', { danger: true, title: 'Mover para a Lixeira (Del)' }))
                + btn('clear-sel', 'x', 'Limpar seleção', { sq: true, title: 'Limpar seleção (Esc)' });
        } else if (inTrash) {
            left = btn('empty-trash', 'trash', 'Esvaziar lixeira', { danger: true, disabled: !this.entries.length });
        } else {
            left = btn('new', 'plus', 'Novo', { primary: true, title: 'Nova pasta ou arquivo' })
                + btn('upload-menu', 'upload', 'Enviar', { title: 'Enviar arquivos ou uma pasta' });
        }
        const extra = (clip && !inTrash ? btn('paste', 'clipboard', clip.op === 'move' ? `Mover ${clip.items.length} para cá` : `Colar ${clip.items.length}`, { title: 'Colar (Ctrl+V)' }) : '')
            + (this.undoStack.length ? btn('undo', 'undo-2', 'Desfazer', { title: 'Desfazer (Ctrl+Z)' }) : '');
        const right = (this.prefs.view === 'grid' ? btn('sort-menu', 'sort', `Ordenar: ${SORT_SHORT[this.prefs.sort]}`, { title: 'Ordenar' }) : '')
            + `<span class="fm-seg" role="group" aria-label="Visualização">${btn('view-list', 'listView', 'Lista', { sq: true, pressed: this.prefs.view === 'list', title: 'Lista com detalhes' })}${btn('view-grid', 'grid', 'Grade', { sq: true, pressed: this.prefs.view === 'grid', title: 'Grade' })}</span>`
            + btn('details', 'panelLeft', 'Painel de prévia de mídia', { sq: true, pressed: this.prefs.details !== false, title: 'Prévia de imagens, vídeos e áudios' })
            + btn('folder-menu', 'more', 'Mais ações da pasta', { sq: true, title: 'Mais ações da pasta' });
        cmdbar.innerHTML = `<div class="fm-cmd-left${n ? ' has-sel' : ''}">${left}${extra ? `<span class="fm-sep"></span>${extra}` : ''}</div><span class="fm-grow"></span><div class="fm-cmd-right">${right}</div>`;
        const panelBtn = cmdbar.querySelector('[data-do="details"] svg');
        if (panelBtn) panelBtn.style.transform = 'scaleX(-1)'; // painel à direita
    }

    renderStatus() {
        const { status } = this.el;
        if (this.mode !== 'desk') return;
        const selected = this.selectedEntries();
        const size = selected.reduce((sum, e) => sum + (e.size || 0), 0);
        const clip = shared.clipboard;
        status.innerHTML = (selected.length ? `<span>${selected.length} selecionado${selected.length > 1 ? 's' : ''}${size ? ` · ${esc(formatSize(size))}` : ''}</span>` : '')
            + (clip ? `<span>${clip.items.length} na área de transferência (${clip.op === 'move' ? 'recortar' : 'copiar'})</span>` : '')
            + '<span class="fm-grow"></span><span class="fm-status-hint">Setas · Enter · F2 · Del · Ctrl+C/X/V/Z · digite para localizar</span>';
    }

    /** Painel do PC: prévia, propriedades e ações rápidas do item; sem seleção, a pasta atual. */
    renderDetails(selected) {
        const { details } = this.el;
        if (this.mode !== 'desk') return;
        // Só para mídia (imagem, vídeo, áudio) com um item selecionado; pastas e outros arquivos não abrem o painel
        const media = selected.length === 1 && selected[0].type !== 'dir' && MEDIA_CATEGORIES.has(categoryOf(selected[0]));
        const closed = this.prefs.details === false || !media;
        this.el.root.classList.toggle('details-closed', closed);
        if (closed) {
            this.detailSeq++;
            details.innerHTML = '';
            return;
        }
        const seq = ++this.detailSeq;
        if (selected.length > 1) {
            const size = selected.reduce((sum, e) => sum + (e.size || 0), 0);
            const dirs = selected.filter(e => e.type === 'dir').length;
            details.innerHTML = `<div class="fm-art fm-art-multi">${icon('files', 56)}</div><h3>${selected.length} itens selecionados</h3>
                <dl><dt>Pastas</dt><dd>${dirs}</dd><dt>Arquivos</dt><dd>${selected.length - dirs}</dd><dt>Tamanho</dt><dd>${esc(formatSize(size))}${dirs ? ' (sem as pastas)' : ''}</dd></dl>
                <div class="fm-det-actions">
                    <button type="button" class="btn-x" data-do="download">${icon('download', 15)}<span>Baixar</span></button>
                    <button type="button" class="btn-x" data-do="copy-paths">${icon('link', 15)}<span>Copiar caminhos</span></button>
                </div>`;
            return;
        }
        const entry = selected[0] || null;
        const item = entry || { type: 'dir', source: this.source, path: this.path, name: this.currentName() };
        const fi = fileIcon(item, { size: 64 });
        const cat = fi.category;
        const isDir = item.type === 'dir';
        const local = item.source === 'local';
        let art = `<div class="fm-art ${fi.cls}">${fi.svg}</div>`;
        if (entry && local && cat === 'image' && (entry.size || 0) < THUMB_MAX) {
            art = `<div class="fm-art fm-art-img${['png', 'svg', 'gif', 'webp', 'avif', 'ico'].includes(extOf(entry.name)) ? ' checker' : ''}"><img alt="" src="${esc(this.rawUrl(entry, { render: extOf(entry.name) === 'svg' ? 1 : undefined }))}"></div>`;
        } else if (entry && local && cat === 'video') {
            art = `<div class="fm-art fm-art-img"><video controls playsinline preload="metadata" src="${esc(this.rawUrl(entry))}#t=0.5"></video></div>`;
        } else if (entry && local && cat === 'audio') {
            art = `<div class="fm-art ${fi.cls}">${fi.svg}</div><audio class="fm-det-audio" controls preload="none" src="${esc(this.rawUrl(entry))}"></audio>`;
        }
        const where = entry ? this.parentOf(entry) : (this.parent || this.path);
        const count = (this.entries || []).filter(e => this.prefs.hidden || !e.name.startsWith('.')).length;
        details.innerHTML = `${art}
            <h3 class="fm-det-name"></h3>
            <p class="fm-det-type">${esc(entry ? typeLabel(entry) : (this.inTrash() ? 'Lixeira' : 'Pasta atual'))}</p>
            <div class="fm-det-actions">
                ${entry ? `<button type="button" class="btn-x primary" data-do="open">${icon(isDir ? 'folderOpen' : this.canRun(entry) ? 'play' : 'eye', 15)}<span>${isDir ? 'Abrir' : this.canRun(entry) ? 'Executar' : 'Abrir'}</span></button>` : ''}
                ${!isDir || local ? `<button type="button" class="btn-x" data-do="download" title="Baixar">${icon('download', 15)}<span>Baixar</span></button>` : ''}
                <button type="button" class="btn-x" data-do="copy-path" title="Copiar caminho">${icon('link', 15)}<span>Caminho</span></button>
            </div>
            <dl>
                ${entry ? '' : `<dt>Itens</dt><dd>${count}</dd>`}
                <dt>Tamanho</dt><dd class="fm-det-size">${isDir ? (local ? '<button type="button" class="fm-link-btn" data-do="calc-size">Calcular</button>' : '—') : esc(formatSize(item.size))}</dd>
                ${item.mtime ? `<dt>Modificado</dt><dd>${esc(fullDate(item.mtime))}</dd>` : ''}
                <dt class="fm-det-created" hidden>Criado</dt><dd class="fm-det-created" hidden></dd>
                ${item.mode ? `<dt>Permissões</dt><dd class="mono">${esc(item.mode)}</dd>` : ''}
                <dt class="fm-det-owner" hidden>Dono</dt><dd class="fm-det-owner mono" hidden></dd>
                <dt>Local</dt><dd>${esc(this.friendlyPath(where, item.source))}</dd>
                <dt>Caminho</dt><dd class="mono fm-det-path"><span></span></dd>
            </dl>
            ${entry ? '' : '<p class="fm-details-hint">Selecione um item para ver os detalhes dele.</p>'}`;
        details.querySelector('.fm-det-name').textContent = item.name;
        details.querySelector('.fm-det-path span').textContent = local ? item.path : `${item.source}:${item.path}`;
        // Dono e criação vêm do stat (não estão na listagem)
        if (local && item.path) {
            request('GET', 'stat', { params: { source: item.source, path: item.path } }).then(info => {
                if (seq !== this.detailSeq) return;
                if (info.btime) {
                    details.querySelectorAll('.fm-det-created').forEach(el => { el.hidden = false; });
                    details.querySelector('dd.fm-det-created').textContent = fullDate(info.btime);
                }
                if (info.owner) {
                    details.querySelectorAll('.fm-det-owner').forEach(el => { el.hidden = false; });
                    details.querySelector('dd.fm-det-owner').textContent = info.group ? `${info.owner}:${info.group}` : info.owner;
                }
            }).catch(() => {});
        }
        // Prévia de verdade: Markdown formatado, código colorido, texto
        if (entry && local && !isDir && TEXT_CATEGORIES.has(cat) && (entry.size || 0) < PREVIEW_TEXT_MAX) {
            request('GET', 'text', { params: { source: entry.source, path: entry.path } }).then(async data => {
                if (seq !== this.detailSeq || data.text == null) return;
                const box = details.querySelector('.fm-art');
                const snippet = data.text.slice(0, 2400);
                if (cat === 'markdown') {
                    box.className = 'fm-art is-doc';
                    box.innerHTML = `<div class="md">${renderMarkdown(snippet)}</div>`;
                    return;
                }
                box.className = 'fm-art is-text';
                const html = await highlightFile(snippet, entry.name);
                if (seq !== this.detailSeq) return;
                if (html) box.innerHTML = `<code class="hljs">${html}</code>`;
                else box.textContent = snippet;
            }).catch(() => {});
        }
    }

    async calcFolderSize(target) {
        const cell = this.el.details.querySelector('.fm-det-size');
        const seq = this.detailSeq;
        if (cell) cell.textContent = 'Calculando…';
        try {
            const r = await request('GET', 'size', { params: { source: target.source, path: target.path } });
            if (seq === this.detailSeq && cell) cell.textContent = `${formatSize(r.size)} em ${r.files} arquivo${r.files === 1 ? '' : 's'}${r.complete ? '' : ' (parcial)'}`;
        } catch {
            if (seq === this.detailSeq && cell) cell.textContent = '—';
        }
    }

    // ---------- lixeira e desfazer ----------

    trashDir() {
        const home = shared.sources?.home;
        return home ? `${home.replace(/\/+$/, '')}/.meuterminal/lixeira` : null;
    }

    inTrash() {
        const dir = this.trashDir();
        return !!dir && this.source === 'local' && (this.path === dir || this.path?.startsWith(`${dir}/`));
    }

    async trashNames() {
        const dir = this.trashDir();
        const data = await request('GET', 'list', { params: { source: 'local', path: dir } }).catch(() => null);
        return data ? (data.entries || []).map(e => e.name) : null;
    }

    async ensureTrash() {
        const dir = this.trashDir();
        if (await this.trashNames()) return dir;
        const home = shared.sources.home;
        await request('POST', 'op', { body: { op: 'mkdir', source: 'local', path: home, name: '.meuterminal' } }).catch(() => {});
        await request('POST', 'op', { body: { op: 'mkdir', source: 'local', path: `${home.replace(/\/+$/, '')}/.meuterminal`, name: 'lixeira' } }).catch(() => {});
        return dir;
    }

    async readOrigins() {
        const data = await request('GET', 'text', { params: { source: 'local', path: `${this.trashDir()}/.origens.json` } }).catch(() => null);
        try {
            return JSON.parse(data?.text || '{}');
        } catch {
            return {};
        }
    }

    async writeOrigins(map) {
        const path = `${this.trashDir()}/.origens.json`;
        await request('PUT', 'text', { body: { source: 'local', path, text: JSON.stringify(map), force: true } });
    }

    /** Move para a lixeira, guardando de onde cada item veio. @returns {Promise<Array<{name: string, from: string, name0: string, type: string}>>} */
    async moveToTrash(items) {
        const dir = await this.ensureTrash();
        const origins = await this.readOrigins();
        const moved = [];
        for (const item of items) {
            const before = new Set(await this.trashNames() || []);
            await request('POST', 'op', { body: { op: 'move', items: [{ source: 'local', path: item.path, name: item.name, type: item.type }], dest: { source: 'local', path: dir } } });
            const name = (await this.trashNames() || []).find(n => !before.has(n)) || item.name;
            const from = item.path.slice(0, Math.max(1, item.path.length - item.name.length - 1));
            origins[name] = { from, name: item.name };
            moved.push({ name, from, name0: item.name, type: item.type });
        }
        await this.writeOrigins(origins);
        return moved;
    }

    async restoreFromTrash(names) {
        const dir = this.trashDir();
        const origins = await this.readOrigins();
        for (const { name, type } of names) {
            const dest = origins[name]?.from || shared.sources.home;
            await request('POST', 'op', { body: { op: 'move', items: [{ source: 'local', path: `${dir}/${name}`, name, type }], dest: { source: 'local', path: dest } } });
            // Na lixeira ele pode ter ganhado outro nome: volta com o de antes, se ainda estiver livre
            const original = origins[name]?.name;
            if (original && original !== name) {
                await request('POST', 'op', { body: { op: 'rename', source: 'local', path: `${dest === '/' ? '' : dest}/${name}`, name: original } }).catch(() => {});
            }
            delete origins[name];
        }
        await this.writeOrigins(origins);
    }

    async restoreItems(items) {
        try {
            await this.restoreFromTrash(items.map(i => ({ name: i.name, type: i.type })));
            this.selection.clear();
            toast(items.length === 1 ? `"${items[0].name}" restaurado` : `${items.length} itens restaurados`);
        } catch (e) {
            toast(e.message, { tone: 'error' });
        }
        this.refresh();
        this.refreshTrashCount();
    }

    pushUndo(step) {
        this.undoStack.push(step);
        if (this.undoStack.length > 40) this.undoStack.shift();
    }

    async undo() {
        const step = this.undoStack.pop();
        if (!step) {
            toast('Nada para desfazer');
            return;
        }
        try {
            await step();
            toast('Ação desfeita');
        } catch (e) {
            toast(e.message, { tone: 'error' });
        }
        this.refresh();
        this.refreshTrashCount();
    }

    async refreshTrashCount() {
        const names = await this.trashNames();
        const count = (names || []).filter(n => !n.startsWith('.')).length;
        if (count === this.trashCount) return;
        this.trashCount = count;
        this.renderSide();
    }

    async emptyTrash() {
        const dir = this.trashDir();
        const names = ((await this.trashNames()) || []).filter(n => !n.startsWith('.'));
        if (!names.length) {
            toast('A lixeira já está vazia');
            return;
        }
        const ok = await askConfirm({ title: 'Esvaziar a lixeira?', message: `${names.length} ${names.length === 1 ? 'item será apagado' : 'itens serão apagados'} de vez. Isso não pode ser desfeito.`, confirm: 'Esvaziar', danger: true });
        if (!ok) return;
        await request('POST', 'op', { body: { op: 'delete', source: 'local', paths: names.map(n => `${dir}/${n}`) } });
        await this.writeOrigins({});
        this.selection.clear();
        this.undoStack.length = 0;
        toast('Lixeira esvaziada');
        this.refresh();
        this.refreshTrashCount();
    }

    // ---------- renomear na própria linha ----------

    startInlineRename(entry) {
        if (!entry) return;
        this.renaming = entry.path;
        this.renderList();
        const input = this.el.list.querySelector('.fm-ren');
        if (!input) return;
        input.focus();
        const dot = entry.name.lastIndexOf('.');
        input.setSelectionRange(0, entry.type === 'dir' || dot <= 0 ? entry.name.length : dot);
        let done = false;
        const finish = async commit => {
            if (done) return;
            done = true;
            this.renaming = null;
            const name = input.value.trim();
            const problem = name ? badName(name) : null;
            if (!commit || !name || name === entry.name) {
                this.renderList();
                this.el.list.focus();
                return;
            }
            if (problem) {
                toast(problem, { tone: 'error' });
                this.renderList();
                return;
            }
            try {
                await request('POST', 'op', { body: { op: 'rename', source: entry.source, path: entry.path, name } });
                const dir = this.parentOf(entry);
                const old = entry.name;
                const src = entry.source;
                this.pushUndo(() => request('POST', 'op', { body: { op: 'rename', source: src, path: `${dir === '/' ? '' : dir}/${name}`, name: old } }));
                await this.refresh();
                this.focusEntry(name);
            } catch (e) {
                toast(e.message, { tone: 'error' });
                this.renderList();
            }
        };
        input.addEventListener('keydown', e => {
            e.stopPropagation();
            if (e.key === 'Enter') finish(true);
            else if (e.key === 'Escape') finish(false);
        });
        input.addEventListener('blur', () => finish(true));
        ['mousedown', 'pointerdown', 'click', 'dblclick'].forEach(type => input.addEventListener(type, e => e.stopPropagation()));
    }

    freeNameHere(base) {
        const used = new Set((this.entries || []).map(e => e.name.toLowerCase()));
        if (!used.has(base.toLowerCase())) return base;
        const dot = base.lastIndexOf('.');
        const stem = dot > 0 ? base.slice(0, dot) : base;
        const ext = dot > 0 ? base.slice(dot) : '';
        let i = 2;
        while (used.has(`${stem} (${i})${ext}`.toLowerCase())) i++;
        return `${stem} (${i})${ext}`;
    }

    /** Pasta ou arquivo novo, como no explorador: nasce com um nome e já entra em edição. */
    async createHere(op, base) {
        const name = this.freeNameHere(base);
        try {
            await request('POST', 'op', { body: { op, source: this.source, path: this.path, name } });
            const path = `${this.path === '/' ? '' : this.path}/${name}`;
            const type = op === 'mkdir' ? 'dir' : 'file';
            if (this.source === 'local') this.pushUndo(() => this.moveToTrash([{ path, name, type }]));
            await this.refresh();
            const entry = this.entries.find(e => e.name === name);
            if (entry) {
                this.focusEntry(name);
                this.startInlineRename(entry);
            }
        } catch (e) {
            toast(e.message, { tone: 'error' });
        }
    }

    typeToFind(key) {
        this.findBuffer = (this.findBuffer || '') + key.toLowerCase();
        clearTimeout(this.findTimer);
        this.findTimer = setTimeout(() => { this.findBuffer = ''; }, 800);
        const i = this.visible.findIndex(e => e.name.toLowerCase().startsWith(this.findBuffer));
        if (i >= 0) {
            this.selectOnly(i);
            this.scrollToIndex(i);
        }
    }

    // ---------- árvore (PC) ----------

    async loadTree(path) {
        if (this.treeKids.has(path)) return;
        const data = await request('GET', 'list', { params: { source: 'local', path } });
        const dirs = (data.entries || []).filter(e => e.type === 'dir' && !e.name.startsWith('.'))
            .sort((a, b) => collator.compare(a.name, b.name));
        this.treeKids.set(path, dirs);
    }

    async toggleTree(path) {
        if (this.treeOpen.has(path)) this.treeOpen.delete(path);
        else {
            this.treeOpen.add(path);
            await this.loadTree(path).catch(() => this.treeKids.set(path, []));
        }
        this.renderSide();
    }

    /** Abre na árvore o caminho até a pasta atual: dentro do Início, a partir dele; senão, do Servidor. */
    async expandTreeTo(path) {
        const home = shared.sources?.home || (await shared.loadSources()).home;
        const underHome = home && home !== '/' && (path === home || path.startsWith(`${home}/`));
        const root = underHome ? home : '/';
        if (underHome && !this.treeOpen.has(home)) {
            this.treeOpen.add(home); // o Início já aparece aberto
            await this.loadTree(home).catch(() => this.treeKids.set(home, []));
        }
        const rest = path.slice(root.length).split('/').filter(Boolean);
        let at = root;
        for (const part of ['', ...rest]) {
            if (part) at = `${at === '/' ? '' : at}/${part}`;
            if (at === path) break;
            this.treeOpen.add(at);
            await this.loadTree(at).catch(() => this.treeKids.set(at, []));
        }
        this.treeScrollPending = true;
        this.renderSide();
    }

    treeHtml(path, label, iconName, depth = 0, { current: currentPath = null } = {}) {
        const open = this.treeOpen.has(path);
        const known = this.treeKids.get(path);
        const current = currentPath === path;
        const row = `<div class="fm-tree-row${current ? ' current' : ''}" style="--depth:${depth}" role="treeitem" aria-level="${depth + 1}"
                aria-expanded="${open}" aria-selected="${current}">
            <button type="button" class="fm-tree-toggle${known && !known.length ? ' empty' : ''}" data-tree="${esc(path)}" tabindex="-1" aria-label="${open ? 'Recolher' : 'Expandir'} ${esc(label)}">${icon('chevronRight', 13)}</button>
            <button type="button" class="fm-tree-item" data-go="local" data-path="${esc(path)}" title="${esc(path)}">${icon(iconName, 16)}<span>${esc(label)}</span></button>
        </div>`;
        if (!open || !known) return row;
        return row + `<div role="group">${known.map(d => this.treeHtml(d.path || `${path === '/' ? '' : path}/${d.name}`, d.name, 'folder', depth + 1, { current: currentPath })).join('')}</div>`;
    }

    renderSide() {
        if (!this.el) return;
        const src = shared.sources;
        const favs = shared.favorites || [];
        const home = src?.home || '';
        const trash = this.trashDir();
        const remotes = (src?.sources || []).filter(s => s.remote);
        const inTrash = this.inTrash();
        if (this.mode === 'desk') {
            // Um item ativo só: a pasta atual na árvore (Início ou Servidor); nuvem e lixeira fora dela
            const local = this.source === 'local' && !inTrash;
            const underHome = local && home && (this.path === home || this.path.startsWith(`${home}/`));
            const current = local ? this.path : null;
            const flat = (attrs, ic, label, on, extra = '') => `<div class="fm-tree-row fm-flat${on ? ' current' : ''}" role="treeitem" aria-selected="${on}">
                <button type="button" class="fm-tree-item" ${attrs}>${ic}<span>${esc(label)}</span></button>${extra}</div>`;
            const favRows = favs.map(f => flat(`data-go="${esc(f.source)}" data-path="${esc(f.path)}" title="${esc(this.prettyPath(f.path, f.source))}"`,
                icon('star', 15), f.name || f.path.split(/[\\/]/).filter(Boolean).pop() || f.path, false)).join('');
            this.el.side.innerHTML = `<div role="tree" aria-label="Pastas">
                ${home ? this.treeHtml(home, 'Início', 'house', 0, { current: underHome ? current : null }) : ''}
                ${favRows ? `<h6>Favoritos</h6>${favRows}` : ''}
                ${remotes.length ? `<h6>Nuvem</h6>${remotes.map(r => flat(`data-go="${esc(r.id)}" data-path="/"`, icon('cloud', 15), r.name, this.source === r.id)).join('')}` : ''}
                <h6>Servidor</h6>${this.treeHtml('/', 'Servidor (/)', 'hardDrive', 0, { current: local && !underHome ? current : null })}
                <h6>Sistema</h6>${flat(`data-go="local" data-path="${esc(trash || '')}"`, icon('trash', 15), 'Lixeira', inTrash, `<span class="fm-badge" aria-label="${this.trashCount || 0} itens">${this.trashCount || 0}</span>`)}
            </div>`;
            if (this.treeScrollPending) {
                this.treeScrollPending = false;
                this.el.side.querySelector('.fm-tree-row.current')?.scrollIntoView({ block: 'nearest' });
            }
            return;
        }
        const here = (source, path) => source === this.source && path === this.path;
        const item = (attrs, iconName, label, sub, current, extra = '') => `
            <li><button type="button" class="fm-side-item${current ? ' current' : ''}" ${attrs}${current ? ' aria-current="true"' : ''}>
                ${icon(iconName, 19)}<span class="fm-side-text"><span>${esc(label)}</span>${sub ? `<small>${esc(sub)}</small>` : ''}</span>
            </button>${extra}</li>`;
        let html = `<div class="fm-side-head"><h2>Locais</h2>
            <button type="button" class="icon-btn fm-side-close" data-side="close" aria-label="Fechar">${icon('x', 18)}</button></div>
            <div class="fm-side-scroll">
            <ul>${item(`data-go="local" data-path="${esc(home)}"`, 'house', 'Início', home ? '~' : '', here('local', home))}</ul>
            <h3 class="fm-side-label">Favoritos</h3>`;
        html += favs.length
            ? `<ul>${favs.map((f, i) => item(`data-go="${esc(f.source)}" data-path="${esc(f.path)}"`, 'star',
                f.name || f.path.split(/[\\/]/).filter(Boolean).pop() || f.path, this.prettyPath(f.path, f.source),
                here(f.source, f.path),
                `<button type="button" class="icon-btn fm-side-remove" data-unfav="${i}" aria-label="Remover ${esc(f.name || f.path)} dos favoritos">${icon('x', 15)}</button>`)).join('')}</ul>`
            : '<p class="fm-side-hint">Abra uma pasta e use ⋮ → "Adicionar aos favoritos".</p>';
        html += '<h3 class="fm-side-label">Nuvem</h3>';
        html += remotes.length
            ? `<ul>${remotes.map(r => item(`data-go="${esc(r.id)}" data-path="/"`, 'cloud', r.name, r.type === 'drive' ? 'Google Drive' : r.type, this.source === r.id)).join('')}</ul>`
            : `<p class="fm-side-hint">${src?.rclone ? 'Nenhum remote configurado. No terminal: <code>rclone config</code>' : 'Para ver o Google Drive, instale o rclone e rode <code>rclone config</code>.'}</p>`;
        html += `<h3 class="fm-side-label">Servidor</h3>
            <ul>${item('data-go="local" data-path="/"', 'hardDrive', 'Raiz do servidor', '/', here('local', '/'))}
            ${item(`data-go="local" data-path="${esc(trash || '')}"`, 'trash', 'Lixeira', this.trashCount ? `${this.trashCount} ${this.trashCount === 1 ? 'item' : 'itens'}` : 'vazia', inTrash)}</ul>
            </div>`;
        this.el.side.innerHTML = html;
    }

    applySidePref() {
        this.el.root.classList.toggle('side-closed', !this.prefs.side);
    }

    toggleSide() {
        if (this.mode !== 'desk') {
            const open = !this.el.root.classList.contains('side-open');
            this.el.root.classList.toggle('side-open', open);
            this.el.scrim.hidden = !open;
            if (open) this.el.side.querySelector('.fm-side-item.current, .fm-side-item')?.focus({ preventScroll: true });
            return;
        }
        this.prefs.side = !this.prefs.side;
        this.savePrefs();
        this.applySidePref();
    }

    closeSideDrawer() {
        if (!this.el) return;
        this.el.root.classList.remove('side-open');
        this.el.scrim.hidden = true;
    }

    savePrefs() {
        prefs.set('files', this.prefs);
    }

    setPref(key, value) {
        this.prefs[key] = value;
        this.savePrefs();
        this.render();
    }

    setSort(key, desc) {
        this.prefs.sort = key;
        this.prefs.desc = desc === undefined ? key !== 'name' : desc;
        this.savePrefs();
        this.render();
    }

    // ---------- lista e grade ----------

    /** Nome com corte no meio: lista em 1 linha, grade em até 2; a extensão nunca some. */
    nameHtml(e) {
        const term = this.results ? '' : this.filter;
        if (this.prefs.view === 'grid') {
            const shown = truncateMiddle(e.name, this.gridChars || 30);
            return `<span class="fm-title" title="${esc(e.name)}">${marked(shown, term).replace(/-/g, `-${WJ}`)}</span>`;
        }
        const [head, tail] = splitName(e.name, 6);
        return `<span class="fm-title" title="${esc(e.name)}"><span class="fm-n1">${marked(head, term)}</span>${tail ? `<span class="fm-n2">${marked(tail, term)}</span>` : ''}`
            + `${e.link ? `<span class="fm-link" title="Atalho (link simbólico)">${icon('link', 12)}</span>` : ''}</span>`;
    }

    thumbHtml(e) {
        const fi = fileIcon(e);
        const cat = fi.category;
        const local = e.source === 'local';
        if (local && cat === 'image' && (e.size || 0) < THUMB_MAX && (this.prefs.view === 'grid' || this.mode !== 'desk')) {
            const alpha = ['png', 'svg', 'gif', 'webp', 'avif', 'ico'].includes(extOf(e.name));
            return `<span class="fm-icon is-thumb${alpha ? ' checker' : ''}"><img loading="lazy" decoding="async" alt="" src="${esc(this.rawUrl(e, { render: extOf(e.name) === 'svg' ? 1 : undefined }))}"></span>`;
        }
        if (local && cat === 'video' && this.prefs.view === 'grid') {
            return `<span class="fm-icon is-thumb ${fi.cls}" data-video="${esc(this.rawUrl(e))}">${fi.svg}<span class="fm-play">${icon('play', 14)}</span></span>`;
        }
        return `<span class="fm-icon ${fi.cls}">${fi.svg}</span>`;
    }

    rowHtml(e, i) {
        const selected = this.selection.has(e.path);
        const cut = shared.clipboard?.op === 'move' && shared.clipboard.items.some(c => c.path === e.path && c.source === e.source);
        const isDir = e.type === 'dir';
        const sub = this.results
            ? this.friendlyPath(this.parentOf(e), e.source)
            : [isDir ? '' : formatSize(e.size), formatDate(e.mtime)].filter(Boolean).join(' · ');
        const renaming = this.renaming === e.path;
        return `<div class="fm-row${selected ? ' selected' : ''}${i === this.cursor ? ' cursor' : ''}${cut ? ' cut' : ''}`
            + `${e.name.startsWith('.') ? ' dotfile' : ''}" role="option" id="${this.id}-r${i}" data-i="${i}"`
            + ` aria-selected="${selected}" aria-label="${esc(e.name)}" data-kind="${categoryOf(e)}"${coarse() ? '' : ' draggable="true"'}>`
            + '<span class="fm-cell-name">'
            + `<span class="fm-check" aria-hidden="true">${icon(selected ? 'circleCheck' : 'circle', 20)}</span>`
            + this.thumbHtml(e)
            + '<span class="fm-name">'
            + (renaming ? `<input class="fm-ren" value="${esc(e.name)}" aria-label="Novo nome" spellcheck="false">` : this.nameHtml(e))
            + `<span class="fm-sub">${esc(sub)}</span></span></span>`
            + `<span class="fm-date">${esc(this.mode === 'desk' ? fullDate(e.mtime) : formatDate(e.mtime))}</span>`
            + `<span class="fm-type">${esc(typeLabel(e))}</span>`
            + `<span class="fm-size">${isDir ? '—' : esc(formatSize(e.size))}</span>`
            + `<button type="button" class="icon-btn fm-more" tabindex="-1" aria-label="Ações de ${esc(e.name)}">${icon('more', 18)}</button>`
            + '</div>';
    }

    /** Estado vazio: o que aconteceu e o que dá para fazer. */
    emptyHtml() {
        const box = (ic, title, text, buttons = '') => `<div class="fm-empty"><span class="fm-empty-art">${icon(ic, 34)}</span>`
            + `<h3>${esc(title)}</h3>${text ? `<p>${esc(text)}</p>` : ''}${buttons ? `<div class="fm-empty-actions">${buttons}</div>` : ''}</div>`;
        const b = (act, label, primary = false, ic = '') => `<button type="button" class="btn ${primary ? 'btn-primary' : 'btn-ghost'}" data-empty="${act}">${ic ? icon(ic, 16) : ''}${esc(label)}</button>`;
        if (this.error) {
            const denied = this.error.status === 403 || /permiss|EACCES|denied|negad/i.test(this.error.message);
            return denied
                ? box('shield', 'Sem permissão para abrir esta pasta', `O servidor não deixa ler ${this.error.path || 'esta pasta'}.`, b('up', 'Voltar') + b('home', 'Ir para o Início', true))
                : box('triangleAlert', 'Não deu para abrir', this.error.message, b('retry', 'Tentar de novo') + b('home', 'Ir para o Início', true));
        }
        if (this.results) return box('search', 'Nada encontrado', `Nenhum item com "${this.results.query}" em ${this.friendlyPath()}.`, b('close-results', 'Voltar à pasta'));
        if (this.filter) return box('search', 'Nenhum resultado', `Nenhum item com "${this.filter}" nesta pasta.`, b('deep', 'Buscar nas subpastas', true) + b('clear', 'Limpar busca'));
        if (this.entries.length) return box('eyeOff', 'Só há itens ocultos aqui', '', b('hidden', 'Mostrar ocultos', true));
        if (this.inTrash()) return box('trash', 'A lixeira está vazia', 'O que você mover para a Lixeira fica aqui até esvaziar.');
        return box('folderOpen', 'Esta pasta está vazia', 'Envie arquivos para cá ou crie uma pasta.', b('upload', 'Enviar', true, 'upload') + b('mkdir', 'Nova pasta', false, 'folderPlus'));
    }

    skeletonHtml() {
        const n = this.prefs.view === 'grid' ? 12 : 9;
        return Array.from({ length: n }, (_, i) => `<div class="fm-row fm-skel" aria-hidden="true" style="--i:${i}"><span class="fm-cell-name"><span class="fm-icon"></span><span class="fm-name"><span class="fm-title"></span><span class="fm-sub"></span></span></span></div>`).join('');
    }

    /** Medidas da grade para o corte do nome e a lista virtual. */
    measureGrid() {
        const cols = getComputedStyle(this.el.list).gridTemplateColumns.split(' ').filter(Boolean);
        const tileW = parseFloat(cols[0]) || 110;
        // ~7.2 px por caractere a 13 px: duas linhas, menos o "…"
        this.gridChars = Math.max(12, Math.floor((tileW - 16) / 7.2) * 2 - 1);
        return Math.max(1, cols.length);
    }

    renderList() {
        const { list } = this.el;
        list.classList.toggle('selecting', this.checkMode());
        list.setAttribute('aria-busy', String(!!this.skeleton));
        if (this.skeleton || (!this.path && this.loading)) {
            this.win = null;
            list.innerHTML = this.skeletonHtml();
            return;
        }
        if (this.error || !this.visible.length) {
            this.win = null;
            list.innerHTML = this.path || this.error ? this.emptyHtml() : this.skeletonHtml();
            return;
        }
        const grid = this.prefs.view === 'grid';
        const cols = grid ? this.measureGrid() : 1;
        const notes = (this.truncated && !this.results ? '<div class="fm-note">Pasta muito grande: mostrando os primeiros 5000 itens.</div>' : '')
            + (this.results?.truncated ? '<div class="fm-note">Muitos resultados: mostrando os primeiros. Refine a busca.</div>' : '');
        if (this.visible.length < VIRTUAL_MIN) {
            this.win = null;
            list.innerHTML = this.visible.map((e, i) => this.rowHtml(e, i)).join('') + notes;
        } else {
            // Lista virtual: só as linhas à vista (e uma folga), com espaçadores em cima e embaixo
            const cs = getComputedStyle(this.el.root);
            const rowH = grid ? parseFloat(cs.getPropertyValue('--fm-tile-h')) + parseFloat(getComputedStyle(list).rowGap || 0) : parseFloat(cs.getPropertyValue('--fm-row-h'));
            const rows = Math.ceil(this.visible.length / cols);
            const top = list.scrollTop;
            const first = Math.max(0, Math.floor(top / rowH) - 6);
            const last = Math.min(rows, Math.ceil((top + list.clientHeight) / rowH) + 6);
            const start = first * cols;
            const end = Math.min(this.visible.length, last * cols);
            this.win = { start, end, rowH, cols };
            // Na grade o espaçador também ganha o vão entre linhas: desconta um
            const gap = grid ? parseFloat(getComputedStyle(list).rowGap) || 0 : 0;
            const spacer = h => (h > 0 ? `<div class="fm-spacer" aria-hidden="true" style="height:${h}px"></div>` : '');
            list.innerHTML = spacer(first * rowH - gap)
                + this.visible.slice(start, end).map((e, k) => this.rowHtml(e, start + k)).join('')
                + spacer((rows - last) * rowH - gap) + notes;
        }
        if (this.cursor >= 0 && list.querySelector(`[data-i="${this.cursor}"]`)) list.setAttribute('aria-activedescendant', `${this.id}-r${this.cursor}`);
        else list.removeAttribute('aria-activedescendant');
        this.observeThumbs();
    }

    /** Miniatura de vídeo só quando o bloco aparece. */
    observeThumbs() {
        const boxes = this.el.list.querySelectorAll('[data-video]');
        if (!boxes.length) return;
        this.thumbObserver = this.thumbObserver || new IntersectionObserver(found => {
            found.forEach(({ isIntersecting, target }) => {
                if (!isIntersecting || !target.dataset.video) return;
                const video = document.createElement('video');
                video.muted = true;
                video.playsInline = true;
                video.preload = 'metadata';
                video.src = `${target.dataset.video}#t=0.5`;
                video.addEventListener('loadeddata', () => target.classList.add('loaded'), { once: true });
                target.prepend(video);
                delete target.dataset.video;
                this.thumbObserver.unobserve(target);
            });
        }, { root: this.el.list, rootMargin: '200px' });
        boxes.forEach(b => this.thumbObserver.observe(b));
    }

    scrollToIndex(i) {
        const { list } = this.el;
        const row = list.querySelector(`[data-i="${i}"]`);
        if (row) {
            row.scrollIntoView({ block: 'nearest' });
            return;
        }
        if (!this.win) return;
        const { rowH, cols } = this.win;
        const y = Math.floor(i / cols) * rowH;
        list.scrollTop = y < list.scrollTop ? y : y - list.clientHeight + rowH + 8;
        this.renderList();
    }

    /** Re-renders only selection classes (fast path for clicks). */
    renderSelection() {
        if (!this.selection.size && !this.selectMode) this.touchSelect = false; // desmarcou o último: sai do modo
        this.el.list.classList.toggle('selecting', this.checkMode());
        this.el.list.querySelectorAll('.fm-row:not(.fm-skel)').forEach(row => {
            const e = this.visible[Number(row.dataset.i)];
            const on = !!e && this.selection.has(e.path);
            if (row.classList.contains('selected') !== on) {
                row.classList.toggle('selected', on);
                row.setAttribute('aria-selected', String(on));
                row.querySelector('.fm-check').innerHTML = icon(on ? 'circleCheck' : 'circle', 20);
            }
            row.classList.toggle('cursor', Number(row.dataset.i) === this.cursor);
        });
        if (this.cursor >= 0) this.el.list.setAttribute('aria-activedescendant', `${this.id}-r${this.cursor}`);
        this.renderBars();
        this.announceSelection();
        this.hooks.onInfo(this);
    }

    announceSelection() {
        clearTimeout(this.liveTimer);
        const n = this.selection.size;
        this.liveTimer = setTimeout(() => {
            if (this.el) this.el.live.textContent = n ? `${n} ${n === 1 ? 'item selecionado' : 'itens selecionados'}` : '';
        }, 250);
    }

    renderBars() {
        if (!this.el) return;
        this.renderToolbar();
        const n = this.selection.size;
        this.process = n ? `${n} selecionado${n > 1 ? 's' : ''}` : null;
        const { selbar, pastebar } = this.el;
        const desk = this.mode === 'desk';
        selbar.hidden = desk || !this.checkMode();
        if (!selbar.hidden) {
            const items = this.selectedEntries();
            const one = items.length === 1 ? items[0] : null;
            const inTrash = this.inTrash();
            const b = (act, ic, label, { danger = false, disabled = false } = {}) => `<button type="button" class="icon-btn${danger ? ' danger' : ''}" data-sel="${act}" aria-label="${esc(label)}" title="${esc(label)}"${disabled ? ' disabled' : ''}>${icon(ic, 19)}</button>`;
            selbar.innerHTML = b('clear', 'x', 'Sair da seleção')
                + `<span class="fm-sel-count">${n ? `${n} selecionado${n > 1 ? 's' : ''}` : 'Toque nos itens'}</span>`
                + b('all', 'checkCheck', 'Selecionar tudo')
                + (inTrash
                    ? b('restore', 'undo-2', 'Restaurar', { disabled: !n }) + b('delete', 'trash', 'Excluir permanentemente', { danger: true, disabled: !n })
                    : b('copy', 'copy', 'Copiar', { disabled: !n }) + b('cut', 'scissors', 'Mover', { disabled: !n })
                        + (one ? b('rename', 'pencil', 'Renomear') : '')
                        + b('delete', 'trash', 'Mover para a Lixeira', { danger: true, disabled: !n })
                        + b('more', 'more', 'Mais ações', { disabled: !n }));
        }
        const clip = shared.clipboard;
        pastebar.hidden = desk || !clip || !!this.results || this.inTrash();
        if (!pastebar.hidden) {
            const count = clip.items.length;
            const what = count === 1 ? `"${clip.items[0].name}"` : `${count} itens`;
            pastebar.innerHTML = `
                ${icon(clip.op === 'move' ? 'scissors' : 'copy', 16)}
                <span class="fm-paste-text">${esc(what)} ${clip.op === 'move' ? 'para mover' : 'copiado' + (count > 1 ? 's' : '')}</span>
                <button type="button" class="btn btn-primary btn-sm" data-paste="here">${clip.op === 'move' ? 'Mover para cá' : 'Colar aqui'}</button>
                <button type="button" class="icon-btn" data-paste="cancel" aria-label="Cancelar">${icon('x', 16)}</button>`;
        }
        const has = !selbar.hidden || !pastebar.hidden;
        this.el.root.classList.toggle('has-bars', has);
        // A lista reserva o espaço das barras no fim: nada flutuante cobre o último item
        this.el.root.style.setProperty('--fm-bars-h', has ? `${this.el.bars.offsetHeight + 12}px` : '0px');
        this.renderResultsBar();
    }

    renderResultsBar() {
        const bar = this.el.resultsBar;
        const f = this.filter.trim();
        if (this.results) {
            const n = this.results.entries.length;
            bar.hidden = false;
            bar.innerHTML = `${icon('search', 15)}<span><strong>${n} resultado${n === 1 ? '' : 's'}</strong> para "${esc(this.results.query)}" em ${esc(this.friendlyPath())}</span>
                <button type="button" class="btn btn-ghost btn-sm" data-results="close">Voltar à pasta</button>`;
        } else if (f) {
            const n = this.visible.length;
            bar.hidden = false;
            bar.innerHTML = `${icon('search', 15)}<span><strong>${n} resultado${n === 1 ? '' : 's'}</strong> para "${esc(f)}"</span>
                <button type="button" class="btn btn-ghost btn-sm" data-results="deep">Buscar nas subpastas</button>
                <button type="button" class="btn btn-ghost btn-sm" data-results="clear">Limpar</button>`;
        } else {
            bar.hidden = true;
            bar.innerHTML = '';
        }
        this.el.searchClear.hidden = !this.el.searchInput.value;
    }

    // ---------- selection ----------

    /**
     * As bolinhas de marcar só aparecem no modo seleção do toque: "Selecionar" no menu da pasta ou
     * toque longo. Com mouse, a seleção é só a cor de fundo (como no Windows).
     */
    checkMode() {
        return this.selectMode || (this.touchSelect && this.selection.size > 0);
    }

    selectedEntries() {
        const all = this.results ? this.results.entries : this.entries;
        return all.filter(e => this.selection.has(e.path));
    }

    /** What an action applies to: the selection, or the item under the cursor. */
    targets(i) {
        const e = this.visible[i];
        if (e && !this.selection.has(e.path)) return [e];
        const sel = this.selectedEntries();
        return sel.length ? sel : (e ? [e] : []);
    }

    selectOnly(i) {
        this.selection.clear();
        const e = this.visible[i];
        if (e) this.selection.add(e.path);
        this.cursor = i;
        this.anchor = i;
        this.renderSelection();
    }

    toggle(i) {
        const e = this.visible[i];
        if (!e) return;
        if (this.selection.has(e.path)) this.selection.delete(e.path);
        else this.selection.add(e.path);
        this.cursor = i;
        this.anchor = i;
        this.renderSelection();
    }

    selectRange(i) {
        const from = this.anchor >= 0 ? this.anchor : i;
        const [a, b] = from < i ? [from, i] : [i, from];
        this.selection.clear();
        for (let k = a; k <= b; k++) this.selection.add(this.visible[k].path);
        this.cursor = i;
        this.renderSelection();
    }

    selectAll() {
        this.visible.forEach(e => this.selection.add(e.path));
        this.renderSelection();
    }

    clearSelection() {
        if (!this.selection.size && !this.selectMode) return;
        this.selection.clear();
        this.selectMode = false;
        this.touchSelect = false;
        this.renderSelection();
    }

    enterSelectMode() {
        this.selectMode = true;
        this.renderSelection();
    }

    moveCursor(delta, { extend = false } = {}) {
        if (!this.visible.length) return;
        const next = Math.max(0, Math.min(this.visible.length - 1, (this.cursor < 0 ? -1 : this.cursor) + delta));
        if (extend) this.selectRange(next);
        else {
            this.cursor = next;
            this.renderSelection();
        }
        this.scrollToIndex(next);
    }

    gridColumns() {
        return this.prefs.view === 'grid' ? this.measureGrid() : 1;
    }

    /** Quantos itens cabem numa página da lista (PageUp/PageDown). */
    pageSize() {
        const cs = getComputedStyle(this.el.root);
        const rowH = this.prefs.view === 'grid' ? parseFloat(cs.getPropertyValue('--fm-tile-h')) : parseFloat(cs.getPropertyValue('--fm-row-h'));
        return Math.max(1, Math.floor(this.el.list.clientHeight / (rowH || 40)) - 1) * this.gridColumns();
    }

    // ---------- toolbar & bars ----------

    /** Troca o caminho por um campo, para colar ou digitar. */
    editPath() {
        if (this.mode === 'phone') return this.askPath();
        const { pathInput, crumbs } = this.el;
        crumbs.hidden = true;
        pathInput.hidden = false;
        pathInput.value = this.path || '';
        pathInput.focus();
        pathInput.select();
        return undefined;
    }

    async askPath() {
        const text = await askText({ title: 'Ir para', label: 'Caminho da pasta ou do arquivo', value: this.path || '', confirm: 'Abrir' });
        if (text) this.goToPath(text);
    }

    closePathEdit() {
        this.el.pathInput.hidden = true;
        this.el.crumbs.hidden = false;
    }

    /** Vai para o caminho: pasta abre; arquivo abre a pasta dele, com ele selecionado. */
    async goToPath(text) {
        let path = cleanPath(text);
        if (!path) return false;
        if (!/^[/~]/.test(path) && this.path) path = `${this.path.replace(/\/+$/, '')}/${path}`;
        try {
            const data = await request('GET', 'list', { params: { source: this.source, path } });
            this.closeResults();
            await this.navigate(this.source, data.path || path);
            return true;
        } catch { /* pode ser um arquivo */ }
        try {
            const info = await request('GET', 'stat', { params: { source: this.source, path } });
            const full = info.path || path;
            this.closeResults();
            await this.navigate(this.source, full.slice(0, full.lastIndexOf('/')) || '/');
            this.selection.add(full);
            this.renderList();
            this.renderBars();
            return true;
        } catch {
            toast(`Não achei ${path}.`, { tone: 'error' });
            return false;
        }
    }

    /** Celular: o caminho inteiro numa folha, para pular para qualquer pasta acima. */
    openWhereSheet(anchor) {
        const crumbs = this.crumbs();
        const items = crumbs.map((c, i) => ({
            label: c.label,
            icon: i === 0 ? (this.source !== 'local' ? 'cloud' : c.home ? 'house' : 'hardDrive') : 'folder',
            sub: i === crumbs.length - 1 ? 'Você está aqui' : '',
            checked: i === crumbs.length - 1 ? true : undefined,
            run: () => {
                this.closeResults();
                this.navigate(this.source, c.path);
            },
        })).reverse();
        openActionSheet([
            ...items,
            'separator',
            { label: 'Digitar caminho', icon: 'pencil', run: () => this.askPath() },
            { label: 'Copiar caminho', icon: 'link', run: () => this.copyPath({ source: this.source, path: this.path }) },
        ], { title: 'Caminho', source: anchor, header: `<p class="as-path mono">${esc(this.prettyPath())}</p>` });
    }

    bindPathInput() {
        const { pathInput } = this.el;
        const submit = async () => {
            if (await this.goToPath(pathInput.value)) this.closePathEdit();
            else pathInput.select();
        };
        pathInput.addEventListener('keydown', e => {
            e.stopPropagation();
            if (e.key === 'Enter') {
                e.preventDefault();
                submit();
            } else if (e.key === 'Escape') {
                e.preventDefault();
                this.closePathEdit();
            }
        });
        // Colou um caminho inteiro no campo: já vai
        pathInput.addEventListener('paste', e => {
            const pasted = e.clipboardData?.getData('text') || '';
            const replacesAll = pathInput.selectionStart === 0 && pathInput.selectionEnd === pathInput.value.length;
            if (!replacesAll || !looksLikePath(pasted)) return;
            e.preventDefault();
            pathInput.value = cleanPath(pasted);
            submit();
        });
        pathInput.addEventListener('blur', () => {
            setTimeout(() => {
                if (document.activeElement !== pathInput && !pathInput.hidden) this.closePathEdit();
            }, 150);
        });
        // Ctrl+V na lista, sem nada copiado aqui dentro: se for um caminho, vai até ele
        this.panel.addEventListener('paste', e => {
            if (e.target.closest?.('input, textarea, dialog, [contenteditable]') || shared.clipboard) return;
            const pasted = e.clipboardData?.getData('text') || '';
            if (!looksLikePath(pasted)) return;
            e.preventDefault();
            this.goToPath(pasted);
        });
    }

    /** Os botões com data-do (barra de comandos, linha de baixo, painel de detalhes). */
    runCommand(btn) {
        const items = this.selectedEntries();
        const current = this.currentFolder();
        switch (btn.dataset.do) {
            case 'new': return this.menu(this.newItems(), { anchor: btn, title: 'Novo' });
            case 'upload-menu': return this.menu([
                { label: 'Enviar arquivos', icon: 'upload', run: () => this.pickUpload() },
                { label: 'Enviar pasta', icon: 'folderInput', run: () => this.folderInput.click() },
            ], { anchor: btn, title: 'Enviar' });
            case 'undo': return this.undo();
            case 'empty-trash': return this.emptyTrash();
            case 'restore': return this.restoreItems(items);
            case 'open': return items[0] && this.canRun(items[0]) ? this.openViewer(items[0], { run: true }) : this.open(items[0] || null);
            case 'cut': return this.copyItems(items, 'move');
            case 'copy': return this.copyItems(items, 'copy');
            case 'paste': return this.paste();
            case 'rename': return items[0] && this.rename(items[0]);
            case 'download': return this.download(items.length ? items : [current]);
            case 'delete': return this.remove(items);
            case 'clear-sel': return this.clearSelection();
            case 'copy-path': return this.copyPath(items[0] || current);
            case 'copy-paths': return this.copyPath(items);
            case 'calc-size': return this.calcFolderSize(items[0] || current);
            case 'view-list': return this.setPref('view', 'list');
            case 'view-grid': return this.setPref('view', 'grid');
            case 'details':
                this.prefs.details = this.prefs.details === false;
                this.savePrefs();
                return this.render();
            case 'folder-menu': return this.openFolderMenu(btn);
            case 'sort-menu': return this.openSortMenu(btn);
            default: return undefined;
        }
    }

    currentFolder() {
        return { source: this.source, path: this.path, name: this.currentName(), type: 'dir' };
    }

    openSortMenu(anchor) {
        this.menu([
            ...SORTS.map(([key, label]) => ({ label, checked: this.prefs.sort === key, run: () => this.setSort(key, this.prefs.sort === key ? !this.prefs.desc : undefined) })),
            'separator',
            { label: this.prefs.sort === 'name' || this.prefs.sort === 'type' ? 'Crescente (A–Z)' : this.prefs.sort === 'size' ? 'Menores primeiro' : 'Mais antigos primeiro', icon: 'chevronUp', checked: !this.prefs.desc, run: () => this.setSort(this.prefs.sort, false) },
            { label: this.prefs.sort === 'name' || this.prefs.sort === 'type' ? 'Decrescente (Z–A)' : this.prefs.sort === 'size' ? 'Maiores primeiro' : 'Mais recentes primeiro', icon: 'chevronDown', checked: this.prefs.desc, run: () => this.setSort(this.prefs.sort, true) },
        ], { anchor, title: 'Ordenar por' });
    }

    bindToolbar() {
        this.bindPathInput();
        const { toolbar, cmdbar, subbar, details, head, search, searchInput, resultsBar } = this.el;
        toolbar.addEventListener('click', e => {
            if (e.target === this.el.crumbs) return this.editPath(); // o vazio ao lado do caminho
            const crumb = e.target.closest('.fm-crumb');
            if (crumb) {
                const c = this.crumbList[Number(crumb.dataset.i)];
                if (c) {
                    this.closeResults();
                    this.navigate(this.source, c.path);
                }
                return undefined;
            }
            const btn = e.target.closest('[data-act]');
            if (!btn) return undefined;
            switch (btn.dataset.act) {
                case 'side': return this.toggleSide();
                case 'back': return this.goBack();
                case 'forward': return this.goForward();
                case 'up': return this.goUp();
                case 'reload': return this.refresh();
                case 'where': return this.openWhereSheet(btn);
                case 'more': return this.openFolderMenu(btn);
                default: return undefined;
            }
        });
        for (const box of [cmdbar, subbar, details]) {
            box.addEventListener('click', e => {
                const btn = e.target.closest('[data-do]');
                if (btn && !btn.disabled) this.runCommand(btn);
            });
        }
        head.addEventListener('click', e => {
            const btn = e.target.closest('[data-sort]');
            if (!btn) return;
            const key = btn.dataset.sort;
            this.setSort(key, this.prefs.sort === key ? !this.prefs.desc : undefined);
        });

        // Busca: digitar filtra esta pasta; Enter busca nas subpastas
        searchInput.addEventListener('input', () => {
            this.filter = searchInput.value;
            this.computeVisible();
            this.el.list.scrollTop = 0;
            this.renderList();
            this.renderBars(); // a seleção pode ter mudado: painel, barra e contagem juntos
            this.hooks.onInfo(this);
        });
        search.addEventListener('submit', e => {
            e.preventDefault();
            this.searchDeep(searchInput.value);
            if (coarse()) searchInput.blur();
        });
        this.el.searchClear.addEventListener('click', () => this.closeSearch());
        searchInput.addEventListener('keydown', e => {
            if (e.key === 'Escape') {
                e.preventDefault();
                this.closeSearch();
            } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                this.el.list.focus();
                this.moveCursor(this.cursor < 0 ? 1 : 0);
            }
        });
        resultsBar.addEventListener('click', e => {
            const btn = e.target.closest('[data-results]');
            if (!btn) return;
            if (btn.dataset.results === 'close') this.closeResults(true);
            else if (btn.dataset.results === 'deep') this.searchDeep(this.filter);
            else this.closeSearch();
        });

        this.el.selbar.addEventListener('click', e => {
            const btn = e.target.closest('[data-sel]');
            if (!btn || btn.disabled) return;
            const items = this.selectedEntries();
            switch (btn.dataset.sel) {
                case 'clear': return this.clearSelection();
                case 'all': return this.selectAll();
                case 'copy': return this.copyItems(items, 'copy');
                case 'cut': return this.copyItems(items, 'move');
                case 'rename': return this.rename(items[0]);
                case 'delete': return this.remove(items);
                case 'restore': return this.restoreItems(items);
                case 'more': return this.openItemMenu(items, { anchor: btn });
                default: return undefined;
            }
        });
        this.el.pastebar.addEventListener('click', e => {
            const btn = e.target.closest('[data-paste]');
            if (!btn) return;
            if (btn.dataset.paste === 'here') this.paste();
            else shared.setClipboard(null);
        });
        this.el.fab.addEventListener('click', () => this.menu(this.newItems(), { anchor: this.el.fab, title: 'Novo' }));
        this.el.fileInput.addEventListener('change', () => {
            const files = [...this.el.fileInput.files];
            this.el.fileInput.value = '';
            if (files.length) this.upload(files, { source: this.source, path: this.path });
        });
        // "Enviar pasta": the browser gives every file with its path inside the folder
        this.folderInput = document.createElement('input');
        this.folderInput.type = 'file';
        this.folderInput.hidden = true;
        this.folderInput.webkitdirectory = true;
        this.folderInput.multiple = true;
        this.panel.appendChild(this.folderInput);
        this.folderInput.addEventListener('change', () => {
            const items = [...this.folderInput.files].map(file => ({
                file,
                dir: (file.webkitRelativePath || file.name).split('/').slice(0, -1),
            }));
            this.folderInput.value = '';
            if (items.length) this.uploadTree(items, { source: this.source, path: this.path });
        });

        this.el.side.addEventListener('click', e => {
            const toggle = e.target.closest('[data-tree]');
            if (toggle) {
                e.stopPropagation();
                this.toggleTree(toggle.dataset.tree);
                return undefined;
            }
            const unfav = e.target.closest('[data-unfav]');
            if (unfav) {
                const list = [...(shared.favorites || [])];
                list.splice(Number(unfav.dataset.unfav), 1);
                shared.saveFavorites(list).then(() => this.renderSide());
                return undefined;
            }
            if (e.target.closest('[data-side="close"]')) return this.closeSideDrawer();
            const go = e.target.closest('[data-go]');
            if (go) {
                this.closeResults();
                this.navigate(go.dataset.go, go.dataset.path);
                this.closeSideDrawer();
            }
            return undefined;
        });
        // Árvore: setas abrem e fecham as pastas
        this.el.side.addEventListener('keydown', e => {
            const row = e.target.closest('.fm-tree-row');
            if (!row || !['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp'].includes(e.key)) return;
            e.preventDefault();
            const toggle = row.querySelector('[data-tree]');
            const open = row.getAttribute('aria-expanded') === 'true';
            if (e.key === 'ArrowRight' && toggle && !open) return void this.toggleTree(toggle.dataset.tree).then(() => this.focusTree(toggle.dataset.tree));
            if (e.key === 'ArrowLeft' && toggle && open) return void this.toggleTree(toggle.dataset.tree).then(() => this.focusTree(toggle.dataset.tree));
            const items = [...this.el.side.querySelectorAll('.fm-tree-item')];
            const i = items.indexOf(row.querySelector('.fm-tree-item'));
            items[i + (e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : -1)]?.focus();
        });
        this.el.scrim.addEventListener('click', () => this.closeSideDrawer());
        this.el.side.addEventListener('keydown', e => {
            if (e.key === 'Escape' && this.el.root.classList.contains('side-open')) {
                e.preventDefault();
                this.closeSideDrawer();
                this.el.toolbar.querySelector('[data-act="side"]').focus();
            }
        });
    }

    focusTree(path) {
        this.el.side.querySelector(`.fm-tree-item[data-path="${CSS.escape(path)}"]`)?.focus();
    }

    openSearch() {
        this.el.searchInput.focus();
        this.el.searchInput.select();
    }

    closeSearch() {
        this.filter = '';
        this.el.searchInput.value = '';
        this.closeResults();
        this.render();
        this.focus();
    }

    async searchDeep(text) {
        const q = String(text || '').trim();
        if (!q) return;
        this.setLoading(true);
        try {
            const data = await request('GET', 'search', { params: { source: this.source, path: this.path, q } });
            this.results = {
                query: q,
                truncated: data.truncated,
                entries: data.results.map(r => ({ ...r, source: this.source })),
            };
            this.filter = '';
            this.el.searchInput.value = '';
            this.selection.clear();
            this.cursor = -1;
        } catch (e) {
            toast(e.message, { tone: 'error' });
        } finally {
            this.setLoading(false);
            this.render();
        }
    }

    closeResults(rerender = false) {
        if (!this.results) return;
        this.results = null;
        this.selection.clear();
        this.cursor = -1;
        if (rerender) this.render();
    }

    // ---------- list interaction ----------

    bindList() {
        const { list } = this.el;
        let press = null;
        let lastPointer = 'mouse';
        let suppressClick = false;
        const rowIndex = target => {
            const row = target.closest?.('.fm-row:not(.fm-skel)');
            return row ? Number(row.dataset.i) : -1;
        };

        list.addEventListener('mousedown', e => {
            if (!this.marqueeArming) return;
            this.marqueeArming = false;
            e.preventDefault();
        });
        list.addEventListener('pointerdown', e => {
            lastPointer = e.pointerType;
            suppressClick = false;
            if (e.pointerType === 'mouse') {
                this.marqueeDone = false;
                this.startMarquee(e); // o clique que fecha o retângulo é ignorado (marqueeDone)
                return;
            }
            const i = rowIndex(e.target);
            if (i < 0 || e.target.closest('.fm-more')) return;
            press = { i, x: e.clientX, y: e.clientY };
            press.timer = setTimeout(() => {
                suppressClick = true;
                try {
                    haptic('medium');
                } catch { /* needs a user gesture on some browsers */ }
                const entry = this.visible[i];
                this.touchSelect = true;
                if (entry && !this.selection.has(entry.path)) this.toggle(i);
                press = null;
            }, LONG_PRESS);
        });
        const cancelPress = () => {
            if (press) clearTimeout(press.timer);
            press = null;
        };
        list.addEventListener('pointermove', e => {
            if (press && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 10) cancelPress();
        });
        list.addEventListener('pointerup', cancelPress);
        list.addEventListener('pointercancel', cancelPress);

        list.addEventListener('click', e => {
            const empty = e.target.closest('[data-empty]');
            if (empty) {
                switch (empty.dataset.empty) {
                    case 'retry': return void (this.error?.path !== undefined && this.error.path !== this.path ? this.navigate(this.error.source, this.error.path) : this.refresh());
                    case 'up': this.error = null; return void (this.path ? this.render() : this.goHome());
                    case 'home': return void this.goHome();
                    case 'close-results': return void this.closeResults(true);
                    case 'deep': return void this.searchDeep(this.filter);
                    case 'clear': return void this.closeSearch();
                    case 'hidden': return void this.setPref('hidden', true);
                    case 'upload': return void this.pickUpload();
                    case 'mkdir': return void this.newFolder();
                    default: return undefined;
                }
            }
            if (suppressClick) {
                suppressClick = false;
                return undefined;
            }
            if (this.marqueeDone) { // o clique que fecha o retângulo
                this.marqueeDone = false;
                return undefined;
            }
            const i = rowIndex(e.target);
            if (i < 0) {
                if (lastPointer === 'mouse' && !e.ctrlKey && !e.metaKey && !e.shiftKey) this.clearSelection();
                return undefined;
            }
            if (e.target.closest('.fm-more')) {
                this.cursor = i;
                this.openItemMenu(this.targets(i), { anchor: e.target.closest('.fm-more') });
                return undefined;
            }
            const touch = lastPointer !== 'mouse';
            if (touch) {
                // Modo seleção: toques marcam; senão, toque abre
                if (this.checkMode()) this.toggle(i);
                else this.open(this.visible[i]);
                return undefined;
            }
            if (e.shiftKey) this.selectRange(i);
            else if (e.ctrlKey || e.metaKey) this.toggle(i);
            else this.selectOnly(i);
            return undefined;
        });
        list.addEventListener('dblclick', e => {
            if (lastPointer !== 'mouse' || e.target.closest('.fm-more, .fm-check')) return;
            const i = rowIndex(e.target);
            if (i >= 0) this.open(this.visible[i]);
        });
        list.addEventListener('contextmenu', e => {
            e.preventDefault();
            if (lastPointer !== 'mouse') return; // long press handles touch
            const i = rowIndex(e.target);
            if (i < 0) {
                // Botão direito no vazio: a seleção sai, e o menu é o da pasta
                this.clearSelection();
                this.openFolderMenu(null, { x: e.clientX, y: e.clientY });
                return;
            }
            if (!this.selection.has(this.visible[i].path)) this.selectOnly(i);
            this.openItemMenu(this.targets(i), { x: e.clientX, y: e.clientY });
        });

        // Lista virtual: redesenha a janela ao rolar. Celular: o + some ao descer e volta ao subir
        let lastTop = 0;
        let frame = 0;
        list.addEventListener('scroll', () => {
            const top = list.scrollTop;
            if (this.mode !== 'desk' && Math.abs(top - lastTop) > 6) {
                this.el.root.classList.toggle('fab-away', top > lastTop && top > 40);
                lastTop = top;
            }
            if (!this.win || frame) return;
            frame = requestAnimationFrame(() => {
                frame = 0;
                const { rowH, cols, start, end } = this.win || {};
                if (!rowH) return;
                const first = Math.floor(list.scrollTop / rowH) * cols;
                const last = Math.ceil((list.scrollTop + list.clientHeight) / rowH) * cols;
                if (first < start || last > end) this.renderList();
            });
        }, { passive: true });

        // Drag rows onto folders / breadcrumbs to move (Ctrl or Alt = copy). Mouse only.
        list.addEventListener('dragstart', e => {
            const i = rowIndex(e.target);
            if (i < 0) return;
            if (!this.selection.has(this.visible[i].path)) this.selectOnly(i);
            const items = this.selectedEntries().map(({ source, path, name, type }) => ({ source, path, name, type }));
            this.dragItems = items;
            e.dataTransfer.effectAllowed = 'copyMove';
            e.dataTransfer.setData('application/x-meuterminal-files', JSON.stringify(items));
            e.dataTransfer.setData('text/plain', items.map(it => it.path).join('\n'));
        });
        list.addEventListener('dragend', () => {
            this.dragItems = null;
            this.panel.querySelectorAll('.drop-target').forEach(el => el.classList.remove('drop-target'));
        });
    }

    /**
     * Seleção com o mouse arrastando um retângulo, como no Windows: começa no vazio da lista (fora do
     * nome e do ícone, que arrastam o arquivo). Ctrl ou Shift somam à seleção que já havia.
     * @returns {boolean|Promise<boolean>} se virou retângulo (o clique do fim é ignorado)
     */
    startMarquee(e) {
        const { list } = this.el;
        if (e.button !== 0 || this.renaming || e.target.closest('input, button, .fm-empty, .fm-note')) return false;
        const row = e.target.closest('.fm-row');
        // Na grade o bloco inteiro é o item; na lista, o nome e o ícone arrastam o arquivo
        if (row && (this.prefs.view === 'grid' || e.target.closest('.fm-n1, .fm-n2, .fm-icon, .fm-link'))) return false;
        if (e.offsetX > list.clientWidth) return false; // barra de rolagem
        e.preventDefault(); // nem arrastar o arquivo nem selecionar texto
        this.marqueeArming = true; // o mousedown que vem junto também é cancelado (bindList)
        list.focus({ preventScroll: true });
        const box = list.getBoundingClientRect();
        const at = ev => ({ x: ev.clientX - box.left + list.scrollLeft, y: ev.clientY - box.top + list.scrollTop });
        const start = at(e);
        const base = e.ctrlKey || e.metaKey || e.shiftKey ? new Set(this.selection) : new Set();
        let rect = null;
        let last = e;
        let frame = 0;
        let scrollTimer = 0;
        const el = document.createElement('div');
        el.className = 'fm-marquee';
        const update = () => {
            frame = 0;
            const now = at(last);
            const x1 = Math.min(start.x, now.x);
            const y1 = Math.min(start.y, now.y);
            const x2 = Math.max(start.x, now.x);
            const y2 = Math.max(start.y, now.y);
            if (!rect && Math.hypot(x2 - x1, y2 - y1) < 5) return;
            if (!rect) list.appendChild(el);
            rect = { x1, y1, x2, y2 };
            Object.assign(el.style, { left: `${x1}px`, top: `${y1}px`, width: `${x2 - x1}px`, height: `${y2 - y1}px` });
            const next = new Set(base);
            let lastHit = -1;
            for (const r of list.querySelectorAll('.fm-row:not(.fm-skel)')) {
                const b = r.getBoundingClientRect();
                const rx1 = b.left - box.left + list.scrollLeft;
                const ry1 = b.top - box.top + list.scrollTop;
                if (rx1 < x2 && rx1 + b.width > x1 && ry1 < y2 && ry1 + b.height > y1) {
                    const i = Number(r.dataset.i);
                    const entry = this.visible[i];
                    if (entry) {
                        next.add(entry.path);
                        lastHit = i;
                    }
                }
            }
            this.selection = next;
            if (lastHit >= 0) this.cursor = lastHit;
            this.renderSelection();
        };
        const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
        // Perto da borda de cima ou de baixo, a lista rola sozinha
        const autoScroll = () => {
            const y = last.clientY;
            const step = y < box.top + 24 ? -14 : y > box.bottom - 24 ? 14 : 0;
            if (step && rect) {
                list.scrollTop += step;
                schedule();
            }
            scrollTimer = requestAnimationFrame(autoScroll);
        };
        scrollTimer = requestAnimationFrame(autoScroll);
        const move = ev => {
            last = ev;
            schedule();
        };
        const up = () => {
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerup', up);
            window.removeEventListener('pointercancel', up);
            cancelAnimationFrame(scrollTimer);
            if (frame) {
                cancelAnimationFrame(frame);
                update();
            }
            el.remove();
            if (rect) this.anchor = this.cursor;
            this.marqueeDone = !!rect;
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
        window.addEventListener('pointercancel', up);
        return false;
    }

    // ---------- keyboard ----------

    bindKeyboard() {
        this.panel.addEventListener('keydown', e => {
            if (this.viewer) return this.onViewerKey(e);
            if (e.target.closest('input, textarea, dialog, .fm-side')) return undefined;
            const mod = e.ctrlKey || e.metaKey;
            const i = this.cursor;
            const grid = this.prefs.view === 'grid';
            const handled = () => {
                e.preventDefault();
                e.stopPropagation();
            };
            if (e.key === 'ArrowDown') {
                handled();
                return this.moveCursor(grid ? this.gridColumns() : 1, { extend: e.shiftKey });
            }
            if (e.key === 'ArrowUp' && !e.altKey) {
                handled();
                return this.moveCursor(grid ? -this.gridColumns() : -1, { extend: e.shiftKey });
            }
            if (grid && (e.key === 'ArrowRight' || e.key === 'ArrowLeft') && !e.altKey) {
                handled();
                return this.moveCursor(e.key === 'ArrowRight' ? 1 : -1, { extend: e.shiftKey });
            }
            if (e.key === 'Home' || e.key === 'End') {
                handled();
                return this.moveCursor(e.key === 'Home' ? -Infinity : Infinity, { extend: e.shiftKey });
            }
            if (e.key === 'PageDown' || e.key === 'PageUp') {
                handled();
                return this.moveCursor((e.key === 'PageDown' ? 1 : -1) * this.pageSize(), { extend: e.shiftKey });
            }
            if (e.key === 'Enter' && i >= 0) {
                handled();
                return this.open(this.visible[i]);
            }
            if (e.key === ' ' && i >= 0) {
                handled();
                return this.toggle(i);
            }
            if (e.key === 'Backspace' || (e.altKey && e.key === 'ArrowUp')) {
                handled();
                return this.goUp();
            }
            if (e.altKey && e.key === 'ArrowLeft') {
                handled();
                return this.goBack();
            }
            if (e.altKey && e.key === 'ArrowRight') {
                handled();
                return this.goForward();
            }
            if (e.key === 'Escape') {
                if (this.selection.size || this.selectMode) {
                    handled();
                    return this.clearSelection();
                }
                if (this.filter || this.results) {
                    handled();
                    return this.closeSearch();
                }
                return undefined;
            }
            if (e.key === 'Delete' && this.targets(i).length) {
                handled();
                return this.remove(this.targets(i));
            }
            if (e.key === 'F2' && i >= 0) {
                handled();
                return this.rename(this.visible[i]);
            }
            if (e.key === 'F5') {
                handled();
                return this.refresh();
            }
            if (mod && !e.altKey) {
                const k = e.key.toLowerCase();
                if (k === 'l') {
                    handled();
                    return this.editPath();
                }
                if (k === 'a') {
                    handled();
                    return this.selectAll();
                }
                if ((k === 'c' || k === 'x') && this.targets(i).length) {
                    handled();
                    return this.copyItems(this.targets(i), k === 'x' ? 'move' : 'copy');
                }
                if (k === 'v' && shared.clipboard) {
                    handled();
                    return this.paste();
                }
                if (k === 'n' && e.shiftKey) {
                    handled();
                    return this.newFolder();
                }
                if (k === 'z') {
                    handled();
                    return this.undo();
                }
                if (k === 'f') {
                    handled();
                    return this.openSearch();
                }
            }
            if (this.mode === 'desk' && e.key.length === 1 && !mod && !e.altKey) {
                handled();
                return this.typeToFind(e.key);
            }
            return undefined;
        });
    }

    // ---------- drop to upload / move ----------

    bindDrop() {
        const { main, drop } = this.el;
        let depth = 0;
        const hasFiles = e => [...(e.dataTransfer?.types || [])].includes('Files');
        const internal = e => [...(e.dataTransfer?.types || [])].includes('application/x-meuterminal-files');
        const folderAt = target => {
            const row = target.closest?.('.fm-row[data-kind="folder"]');
            if (row) return this.visible[Number(row.dataset.i)];
            const tree = target.closest?.('.fm-tree-item');
            if (tree) return { source: tree.dataset.go, path: tree.dataset.path, name: tree.textContent.trim() };
            const crumb = target.closest?.('.fm-crumb');
            if (crumb) {
                const c = this.crumbList[Number(crumb.dataset.i)];
                return c ? { source: this.source, path: c.path, name: c.label } : null;
            }
            return null;
        };
        const mark = target => {
            this.panel.querySelectorAll('.drop-target').forEach(el => el.classList.remove('drop-target'));
            target?.classList.add('drop-target');
        };

        this.panel.addEventListener('dragover', e => {
            if (!hasFiles(e) && !internal(e)) return;
            const folder = folderAt(e.target);
            const dragged = this.dragItems || [];
            const bad = internal(e) && (!folder || dragged.some(d => d.path === folder.path));
            if (bad && !hasFiles(e)) {
                mark(null);
                return;
            }
            e.preventDefault();
            e.dataTransfer.dropEffect = internal(e) ? (e.ctrlKey || e.altKey ? 'copy' : 'move') : 'copy';
            mark(folder ? e.target.closest('.fm-row, .fm-crumb, .fm-tree-row') : null);
            if (hasFiles(e)) drop.querySelector('span').textContent = folder ? `em "${folder.name}"` : `em ${this.friendlyPath()}`;
        });
        main.addEventListener('dragenter', e => {
            if (!hasFiles(e)) return;
            depth++;
            drop.hidden = false;
            drop.querySelector('strong').textContent = 'Solte para enviar';
            drop.querySelector('span').textContent = `em ${this.friendlyPath()}`;
        });
        main.addEventListener('dragleave', e => {
            if (!hasFiles(e)) return;
            depth = Math.max(0, depth - 1);
            if (!depth) drop.hidden = true;
        });
        this.panel.addEventListener('drop', e => {
            depth = 0;
            drop.hidden = true;
            mark(null);
            const folder = folderAt(e.target);
            if (internal(e)) {
                e.preventDefault();
                if (!folder) return;
                let items = [];
                try {
                    items = JSON.parse(e.dataTransfer.getData('application/x-meuterminal-files'));
                } catch { /* ignore */ }
                items = items.filter(it => it.path !== folder.path);
                if (items.length) this.transfer(items, folder, e.ctrlKey || e.altKey ? 'copy' : 'move');
                return;
            }
            if (!hasFiles(e)) return;
            e.preventDefault();
            const dest = folder || { source: this.source, path: this.path };
            // Dropped folders: walk them (the entries must be taken now, during the drop event)
            const entries = [...(e.dataTransfer.items || [])]
                .filter(it => it.kind === 'file')
                .map(it => (it.webkitGetAsEntry ? it.webkitGetAsEntry() : null))
                .filter(Boolean);
            if (entries.some(en => en.isDirectory)) {
                this.uploadEntries(entries, dest);
                return;
            }
            const files = [...e.dataTransfer.files];
            if (files.length) this.upload(files, dest);
        });
    }

    // ---------- menus ----------

    /** Menu suspenso com mouse; folha que sobe de baixo com toque (sem atalhos de teclado). */
    menu(items, { anchor = null, x, y, title = 'Ações', header = '' } = {}) {
        if (coarse()) {
            openActionSheet(items.map(it => (it === 'separator' ? it : { ...it, hint: undefined })), { title, header, source: anchor });
            return;
        }
        showMenu(items, { anchor, x, y, label: title });
    }

    newItems() {
        const desk = this.mode === 'desk';
        return [
            { label: 'Nova pasta', icon: 'folderPlus', hint: desk ? 'Ctrl+Shift+N' : '', run: () => this.newFolder() },
            { label: 'Novo arquivo', icon: 'filePlus', run: () => this.newFile() },
            'separator',
            { label: 'Enviar arquivos', icon: 'upload', run: () => this.pickUpload() },
            { label: 'Enviar pasta', icon: 'folderInput', run: () => this.folderInput.click() },
            ...(shared.clipboard ? ['separator', { label: shared.clipboard.op === 'move' ? 'Mover para cá' : 'Colar aqui', icon: 'clipboard', hint: desk ? 'Ctrl+V' : '', run: () => this.paste() }] : []),
        ];
    }

    openFolderMenu(anchor, pos = {}) {
        const current = this.currentFolder();
        const fav = (shared.favorites || []).some(f => f.source === this.source && f.path === this.path);
        const local = this.source === 'local';
        const desk = this.mode === 'desk';
        const inTrash = this.inTrash();
        const items = [
            ...(inTrash ? [{ label: 'Esvaziar lixeira', icon: 'trash', danger: true, run: () => this.emptyTrash() }, 'separator'] : []),
            ...(desk && !inTrash ? [
                { label: 'Nova pasta', icon: 'folderPlus', hint: 'Ctrl+Shift+N', run: () => this.newFolder() },
                { label: 'Novo arquivo', icon: 'filePlus', run: () => this.newFile() },
                { label: shared.clipboard?.op === 'move' ? 'Mover para cá' : 'Colar', icon: 'clipboard', hint: 'Ctrl+V', disabled: !shared.clipboard, run: () => this.paste() },
                { label: 'Desfazer', icon: 'undo-2', hint: 'Ctrl+Z', disabled: !this.undoStack.length, run: () => this.undo() },
                'separator',
            ] : []),
            { label: desk ? 'Selecionar tudo' : 'Selecionar', icon: 'checkCheck', hint: desk ? 'Ctrl+A' : '', disabled: !this.visible.length, run: () => (desk ? this.selectAll() : this.enterSelectMode()) },
            { label: 'Mostrar ocultos', icon: this.prefs.hidden ? 'eye' : 'eyeOff', checked: this.prefs.hidden, run: () => this.setPref('hidden', !this.prefs.hidden) },
            { label: 'Copiar caminho', icon: 'link', run: () => this.copyPath(current) },
            ...(local ? [{ label: 'Abrir terminal aqui', icon: 'terminal', run: () => this.openTerminal(this.path) }] : []),
            ...(inTrash ? [] : [{ label: fav ? 'Remover dos favoritos' : 'Adicionar aos favoritos', icon: fav ? 'starOff' : 'star', run: () => this.toggleFavorite(current) }]),
            { label: 'Atualizar', icon: 'refresh', hint: desk ? 'F5' : '', run: () => this.refresh() },
            'separator',
            ...(local && !inTrash ? [{ label: 'Baixar pasta (.tar.gz)', icon: 'download', run: () => this.download([current]) }] : []),
            { label: 'Propriedades', icon: 'info', run: () => this.properties(current) },
        ];
        this.menu(items, { anchor, x: pos.x, y: pos.y, title: inTrash ? 'Lixeira' : 'Ações da pasta' });
    }

    itemHeader(e) {
        const fi = fileIcon(e, { size: 30 });
        const meta = [e.type === 'dir' ? typeLabel(e) : formatSize(e.size), fullDate(e.mtime)].filter(Boolean).join(' · ');
        return `<span class="as-art ${fi.cls}">${fi.svg}</span><span class="as-head-text"><strong>${esc(e.name)}</strong><small>${esc(meta)}</small></span>`;
    }

    openItemMenu(items, { anchor = null, x, y } = {}) {
        if (!items.length) return;
        const one = items.length === 1 ? items[0] : null;
        const desk = this.mode === 'desk';
        const hint = k => (desk ? k : '');
        const title = one ? one.name : `${items.length} itens`;
        if (this.inTrash()) {
            this.menu([
                { label: 'Restaurar', icon: 'undo-2', run: () => this.restoreItems(items) },
                'separator',
                { label: 'Excluir permanentemente', icon: 'trash', danger: true, hint: hint('Del'), run: () => this.remove(items) },
            ], { anchor, x, y, title: 'Lixeira', header: one ? this.itemHeader(one) : '' });
            return;
        }
        const local = items[0].source === 'local';
        const trashLabel = local ? 'Mover para a Lixeira' : 'Excluir';
        if (!one) {
            this.menu([
                { label: `Baixar ${items.length} itens`, icon: 'download', run: () => this.download(items) },
                { label: 'Copiar caminhos', icon: 'link', run: () => this.copyPath(items) },
                'separator',
                { label: 'Copiar', icon: 'copy', hint: hint('Ctrl+C'), run: () => this.copyItems(items, 'copy') },
                { label: desk ? 'Recortar' : 'Mover', icon: 'scissors', hint: hint('Ctrl+X'), run: () => this.copyItems(items, 'move') },
                'separator',
                { label: `${trashLabel} (${items.length})`, icon: 'trash', hint: hint('Del'), danger: true, run: () => this.remove(items) },
            ], { anchor, x, y, title });
            return;
        }
        const cat = categoryOf(one);
        const isDir = one.type === 'dir';
        const fav = isDir && (shared.favorites || []).some(f => f.source === one.source && f.path === one.path);
        const canShare = !desk && !isDir && typeof navigator.share === 'function';
        this.menu([
            { label: 'Abrir', icon: isDir ? 'folderOpen' : 'eye', hint: hint('Enter'), run: () => this.open(one) },
            ...(this.canRun(one) ? [{ label: 'Executar página', icon: 'play', run: () => this.openViewer(one, { run: true }) }] : []),
            ...(!isDir && !TEXT_CATEGORIES.has(cat) && cat !== 'image' && cat !== 'video' && cat !== 'audio'
                ? [{ label: 'Abrir como texto', icon: 'fileText', run: () => this.openViewer(one, { asText: true }) }] : []),
            ...(this.results ? [{ label: 'Abrir pasta do item', icon: 'folderInput', run: () => {
                this.closeResults();
                this.navigate(one.source, this.parentOf(one));
            } }] : []),
            canShare
                ? { label: 'Compartilhar ou baixar', icon: 'externalLink', run: () => this.share(one) }
                : { label: isDir && local ? 'Baixar (.tar.gz)' : 'Baixar', icon: 'download', disabled: isDir && !local, run: () => this.download([one]) },
            { label: 'Copiar caminho', icon: 'link', run: () => this.copyPath(one) },
            'separator',
            { label: 'Copiar', icon: 'copy', hint: hint('Ctrl+C'), run: () => this.copyItems([one], 'copy') },
            { label: desk ? 'Recortar' : 'Mover', icon: 'scissors', hint: hint('Ctrl+X'), run: () => this.copyItems([one], 'move') },
            { label: 'Duplicar', icon: 'files', run: () => this.duplicate(one) },
            { label: 'Renomear', icon: 'pencil', hint: hint('F2'), run: () => this.rename(one) },
            'separator',
            ...(isDir ? [{ label: fav ? 'Remover dos favoritos' : 'Adicionar aos favoritos', icon: fav ? 'starOff' : 'star', run: () => this.toggleFavorite(one) }] : []),
            ...(isDir && local ? [{ label: 'Abrir terminal aqui', icon: 'terminal', run: () => this.openTerminal(one.path) }] : []),
            { label: 'Propriedades', icon: 'info', run: () => this.properties(one) },
            'separator',
            { label: trashLabel, icon: 'trash', hint: hint('Del'), danger: true, run: () => this.remove([one]) },
        ], { anchor, x, y, title: 'Ações do item', header: this.itemHeader(one) });
    }

    // ---------- actions ----------

    open(entry) {
        if (!entry) return;
        if (entry.type === 'dir') {
            this.closeResults();
            this.navigate(entry.source, entry.path);
        } else {
            this.openViewer(entry);
        }
    }

    rawUrl(entry, extra = {}) {
        return apiUrl('raw', { source: entry.source, path: entry.path, ...extra });
    }

    triggerDownload(url) {
        const a = document.createElement('a');
        a.href = url;
        a.download = '';
        a.rel = 'noopener';
        document.body.appendChild(a);
        a.click();
        a.remove();
    }

    download(items) {
        if (!items.length) return;
        const local = items[0].source === 'local';
        if (items.length === 1 && items[0].type === 'file') {
            this.triggerDownload(this.rawUrl(items[0], { download: 1 }));
            return;
        }
        if (local) {
            // Folders / several items: one .tar.gz, grouped by parent folder
            const groups = new Map();
            items.forEach(e => {
                const dir = this.parentOf(e);
                if (!groups.has(dir)) groups.set(dir, []);
                groups.get(dir).push(e.name);
            });
            groups.forEach((names, dir) => this.triggerDownload(apiUrl('archive', { source: 'local', path: dir, names })));
            toast(items.some(e => e.type === 'dir') || items.length > 1 ? 'Preparando o .tar.gz…' : 'Baixando…');
            return;
        }
        const files = items.filter(e => e.type === 'file');
        if (files.length < items.length) toast('Pastas do rclone não podem ser baixadas de uma vez: baixando só os arquivos.');
        files.forEach((e, i) => setTimeout(() => this.triggerDownload(this.rawUrl(e, { download: 1 })), i * 500));
    }

    /** Celular: a folha de compartilhar do sistema (até 25 MB); se não der, baixa. */
    async share(entry) {
        if ((entry.size || 0) > 25 * 1024 * 1024) return this.download([entry]);
        try {
            const blob = await (await fetch(this.rawUrl(entry), { credentials: 'same-origin' })).blob();
            const file = new File([blob], entry.name, { type: blob.type || 'application/octet-stream' });
            if (navigator.canShare && !navigator.canShare({ files: [file] })) throw new Error('sem suporte');
            await navigator.share({ files: [file], title: entry.name });
        } catch (e) {
            if (e?.name !== 'AbortError') this.download([entry]);
        }
        return undefined;
    }

    copyItems(items, op) {
        if (!items.length) return;
        shared.setClipboard({ op, items: items.map(({ source, path, name, type }) => ({ source, path, name, type })) });
        if (this.mode === 'desk') {
            this.renderList();
            toast(`${items.length} ${op === 'move' ? `${items.length === 1 ? 'item recortado' : 'itens recortados'}` : `${items.length === 1 ? 'item copiado' : 'itens copiados'}`}`);
            return;
        }
        this.selection.clear();
        this.selectMode = false;
        this.renderList();
        this.renderBars();
        toast(op === 'move'
            ? `${items.length === 1 ? `"${items[0].name}"` : `${items.length} itens`} para mover: abra a pasta de destino e toque em "Mover para cá".`
            : `${items.length === 1 ? `"${items[0].name}" copiado` : `${items.length} itens copiados`}: abra a pasta de destino e toque em "Colar aqui".`,
        { duration: 5000 });
    }

    async paste() {
        const clip = shared.clipboard;
        if (!clip) return;
        const dest = { source: this.source, path: this.path };
        const ok = await this.transfer(clip.items, dest, clip.op);
        if (ok && clip.op === 'move' && clip.items.every(i => i.source === 'local') && dest.source === 'local') {
            const back = clip.items.map(i => ({ ...i, from: i.path.slice(0, Math.max(1, i.path.length - i.name.length - 1)) }));
            this.pushUndo(async () => {
                for (const i of back) {
                    await request('POST', 'op', { body: { op: 'move', items: [{ source: 'local', path: `${dest.path === '/' ? '' : dest.path}/${i.name}`, name: i.name, type: i.type }], dest: { source: 'local', path: i.from } } });
                }
            });
        }
        if (ok && clip.op === 'move') shared.setClipboard(null);
    }

    /** Copy/move items into a folder. Returns true on success. */
    async transfer(items, dest, op) {
        const label = items.length === 1 ? `"${items[0].name}"` : `${items.length} itens`;
        const slow = items.some(i => i.source !== 'local') || dest.source !== 'local';
        const status = toastWhile(`${op === 'move' ? 'Movendo' : 'Copiando'} ${label}…`, slow ? 800 : 400);
        try {
            await request('POST', 'op', { body: { op, items, dest: { source: dest.source, path: dest.path } } });
            status.done();
            toast(`${label} ${op === 'move' ? 'movido' : 'copiado'}${items.length > 1 ? 's' : ''} para ${this.friendlyPath(dest.path, dest.source)}.`);
            this.refresh();
            shared.notify();
            return true;
        } catch (e) {
            status.done();
            toast(e.message, { tone: 'error', duration: 6000 });
            this.refresh();
            return false;
        }
    }

    duplicate(entry) {
        this.transfer([entry], { source: entry.source, path: this.parentOf(entry) }, 'copy');
    }

    async newFolder() {
        if (this.mode === 'desk') return this.createHere('mkdir', 'Nova pasta');
        const name = await askText({ title: 'Nova pasta', label: 'Nome da pasta', value: 'Nova pasta', confirm: 'Criar', validate: badName });
        if (!name) return undefined;
        try {
            await request('POST', 'op', { body: { op: 'mkdir', source: this.source, path: this.path, name } });
            await this.refresh();
            this.focusEntry(name);
        } catch (e) {
            toast(e.message, { tone: 'error' });
        }
        return undefined;
    }

    async newFile() {
        if (this.mode === 'desk') return this.createHere('touch', 'Novo documento.txt');
        const name = await askText({ title: 'Novo arquivo', label: 'Nome do arquivo', value: 'novo.txt', confirm: 'Criar',
            selectStem: true, validate: badName });
        if (!name) return undefined;
        try {
            await request('POST', 'op', { body: { op: 'touch', source: this.source, path: this.path, name } });
            await this.refresh();
            const entry = this.entries.find(e => e.name === name);
            if (entry) this.openViewer(entry, { asText: true, edit: true });
        } catch (e) {
            toast(e.message, { tone: 'error' });
        }
        return undefined;
    }

    async rename(entry) {
        if (!entry) return undefined;
        if (this.mode === 'desk') return this.startInlineRename(entry);
        const name = await askText({ title: 'Renomear', label: 'Novo nome', value: entry.name, confirm: 'Renomear',
            selectStem: entry.type === 'file', validate: badName });
        if (!name || name === entry.name) return undefined;
        try {
            await request('POST', 'op', { body: { op: 'rename', source: entry.source, path: entry.path, name } });
            if (this.results) this.closeResults();
            await this.refresh();
            this.focusEntry(name);
        } catch (e) {
            toast(e.message, { tone: 'error' });
        }
        return undefined;
    }

    async remove(items) {
        if (!items.length) return;
        // No servidor, apagar vai para a lixeira. Na lixeira, excluir é de vez (pergunta abaixo)
        if (items[0].source === 'local' && this.trashDir() && !this.inTrash()) {
            try {
                const moved = await this.moveToTrash(items);
                this.pushUndo(() => this.restoreFromTrash(moved));
                this.selection.clear();
                this.selectMode = false;
                toast(`${items.length === 1 ? `"${items[0].name}" movido` : `${items.length} itens movidos`} para a Lixeira${this.mode === 'desk' ? ' (Ctrl+Z desfaz)' : ''}`);
            } catch (e) {
                toast(e.message, { tone: 'error', duration: 6000 });
            }
            this.refresh();
            this.refreshTrashCount();
            return;
        }
        const remote = items[0].source !== 'local';
        const dirs = items.filter(i => i.type === 'dir').length;
        const ok = await askConfirm({
            title: remote ? (items.length === 1 ? `Excluir "${items[0].name}"?` : `Excluir ${items.length} itens?`)
                : (items.length === 1 ? `Excluir "${items[0].name}" permanentemente?` : `Excluir ${items.length} itens permanentemente?`),
            message: (dirs ? 'Pastas são apagadas com tudo o que têm dentro. ' : '')
                + (remote ? 'No Google Drive, os arquivos vão para a lixeira do Drive (outros remotes podem apagar de vez).'
                    : 'Isso apaga de vez e não pode ser desfeito.'),
            details: items.length > 1 ? items.map(i => i.name + (i.type === 'dir' ? '/' : '')) : [],
            confirm: remote ? 'Excluir' : 'Excluir permanentemente',
            danger: true,
        });
        if (!ok) return;
        const status = toastWhile(`Excluindo ${items.length === 1 ? `"${items[0].name}"` : `${items.length} itens`}…`, 400);
        try {
            await request('POST', 'op', { body: { op: 'delete', source: items[0].source, paths: items.map(i => i.path) } });
            status.done();
            toast(items.length === 1 ? `"${items[0].name}" excluído.` : `${items.length} itens excluídos.`);
        } catch (e) {
            status.done();
            toast(e.message, { tone: 'error', duration: 6000 });
        }
        this.selection.clear();
        this.refreshTrashCount();
        if (this.results) {
            const gone = new Set(items.map(i => i.path));
            this.results.entries = this.results.entries.filter(e => !gone.has(e.path));
        }
        this.refresh();
    }

    async toggleFavorite(entry) {
        const list = [...(await shared.loadFavorites())];
        const i = list.findIndex(f => f.source === entry.source && f.path === entry.path);
        if (i >= 0) {
            list.splice(i, 1);
            toast('Removido dos favoritos.');
        } else {
            list.push({ source: entry.source, path: entry.path, name: entry.name });
            toast(`"${entry.name}" nos favoritos.`);
        }
        await shared.saveFavorites(list);
        this.renderSide();
    }

    openTerminal(dir) {
        this.hooks.openTab?.({ cwd: dir, name: dir.split(/[\\/]/).filter(Boolean).pop() || dir });
    }

    async copyPath(target) {
        const items = Array.isArray(target) ? target : [target];
        const text = items.map(e => (e.source === 'local' ? e.path : `${e.source}:${e.path.replace(/^\//, '')}`)).join('\n');
        let ok = false;
        try {
            await navigator.clipboard.writeText(text);
            ok = true;
        } catch {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.setAttribute('readonly', '');
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            try {
                ok = document.execCommand('copy');
            } catch { /* not allowed */ }
            ta.remove();
        }
        toast(ok ? (items.length > 1 ? 'Caminhos copiados.' : 'Caminho copiado.') : text, { duration: ok ? 3000 : 8000 });
    }

    async properties(entry) {
        let info = entry;
        try {
            info = await request('GET', 'stat', { params: { source: entry.source, path: entry.path } });
        } catch (e) {
            toast(e.message, { tone: 'error' });
            return;
        }
        const cat = categoryOf(info);
        const rows = [
            ['Nome', info.name || entry.name],
            ['Tipo', typeLabel(info) + (info.mime ? ` (${info.mime})` : '')],
            ['Local', this.friendlyPath(info.path.slice(0, Math.max(1, info.path.lastIndexOf('/'))) || '/', entry.source)],
            ['Caminho', entry.source === 'local' ? info.path : `${entry.source}:${info.path}`, { mono: true }],
        ];
        if (info.type === 'dir') {
            rows.push(['Tamanho', '—', {
                action: {
                    label: 'Calcular',
                    run: async () => {
                        const r = await request('GET', 'size', { params: { source: entry.source, path: info.path } });
                        return `${formatSize(r.size)} em ${r.files} arquivo${r.files === 1 ? '' : 's'}${r.complete ? '' : ' (parcial)'}`;
                    },
                },
            }]);
        } else {
            rows.push(['Tamanho', `${formatSize(info.size)} (${(info.size || 0).toLocaleString('pt-BR')} bytes)`]);
        }
        if (info.mtime) rows.push(['Modificado', longFormat.format(new Date(info.mtime))]);
        if (info.btime) rows.push(['Criado', longFormat.format(new Date(info.btime))]);
        if (info.mode) rows.push(['Permissões', info.mode, { mono: true }]);
        if (info.owner) rows.push(['Dono', info.group ? `${info.owner}:${info.group}` : info.owner, { mono: true }]);
        if (info.linkTarget) rows.push(['Aponta para', info.linkTarget, { mono: true }]);
        if (cat !== 'folder' && cat !== 'unknown') rows.push(['Categoria', CATEGORY_LABEL[cat]]);
        showInfo({ title: 'Propriedades', rows });
    }

    focusEntry(name) {
        const i = this.visible.findIndex(e => e.name === name);
        if (i < 0) return;
        this.selectOnly(i);
        this.scrollToIndex(i);
    }

    // ---------- upload ----------

    pickUpload() {
        this.el.fileInput.click();
    }

    /** Dropped files and folders (FileSystemEntry): reads the folders' contents, then uploadTree. */
    async uploadEntries(entries, dest) {
        const items = [];
        const readAll = reader => new Promise((resolve, reject) => {
            const out = [];
            // readEntries returns at most ~100 entries per call: call until it returns none
            const step = () => reader.readEntries(batch => {
                if (!batch.length) return resolve(out);
                out.push(...batch);
                step();
            }, reject);
            step();
        });
        const walk = async (entry, dir) => {
            if (entry.isFile) {
                const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
                items.push({ file, dir });
            } else if (entry.isDirectory) {
                const children = await readAll(entry.createReader());
                const sub = [...dir, entry.name];
                if (!children.length) items.push({ file: null, dir: sub }); // empty folder: still created
                for (const child of children) await walk(child, sub);
            }
        };
        try {
            for (const entry of entries) await walk(entry, []);
        } catch (e) {
            toast(`Não foi possível ler a pasta: ${e.message || e}`, { tone: 'error' });
            return;
        }
        this.uploadTree(items, dest);
    }

    /**
     * Uploads files keeping their folders: [{ file, dir: ['pasta', 'sub'] }] -> creates the
     * folders under dest (existing ones are reused), then queues each file into its folder.
     */
    async uploadTree(items, dest) {
        const dirs = new Map(); // 'pasta/sub' -> ['pasta', 'sub']
        for (const { dir } of items) {
            for (let i = 1; i <= dir.length; i++) dirs.set(dir.slice(0, i).join('/'), dir.slice(0, i));
        }
        const pathOf = parts => parts.reduce((acc, name) => this.join(acc, name), dest.path);
        if (dirs.size) toast(`Criando ${dirs.size} pasta${dirs.size > 1 ? 's' : ''}…`);
        // Parents first (shorter paths first); "already exists" is fine
        for (const parts of [...dirs.values()].sort((a, b) => a.length - b.length)) {
            try {
                await request('POST', 'op', { body: { op: 'mkdir', source: dest.source, path: pathOf(parts.slice(0, -1)), name: parts[parts.length - 1] } });
            } catch { /* exists already (or the upload below will say why) */ }
        }
        const groups = new Map();
        for (const { file, dir } of items) {
            if (!file) continue;
            const key = dir.join('/');
            if (!groups.has(key)) groups.set(key, { dest: { source: dest.source, path: pathOf(dir) }, files: [] });
            groups.get(key).files.push(file);
        }
        for (const { dest: d, files } of groups.values()) this.upload(files, d);
        this.refresh(); // the new folders show up right away
    }

    upload(files, dest) {
        files.forEach(file => this.uploads.push({ file, dest, loaded: 0, status: 'queued', xhr: null }));
        this.renderUploads();
        this.pumpUploads();
    }

    pumpUploads() {
        const running = this.uploads.filter(u => u.status === 'running').length;
        const next = this.uploads.filter(u => u.status === 'queued').slice(0, Math.max(0, UPLOAD_CONCURRENCY - running));
        next.forEach(u => this.startUpload(u));
        if (!this.uploads.some(u => u.status === 'queued' || u.status === 'running') && this.uploads.length) {
            const failed = this.uploads.filter(u => u.status === 'error').length;
            const okCount = this.uploads.filter(u => u.status === 'done').length;
            if (okCount) toast(`${okCount} arquivo${okCount > 1 ? 's' : ''} enviado${okCount > 1 ? 's' : ''}.`);
            clearTimeout(this.uploadsTimer);
            this.uploadsTimer = this.later(() => {
                if (this.uploads.some(u => u.status === 'queued' || u.status === 'running')) return;
                this.uploads = this.uploads.filter(u => u.status === 'error');
                this.renderUploads();
            }, failed ? 15000 : 2500);
        }
    }

    startUpload(u) {
        u.status = 'running';
        const xhr = new XMLHttpRequest();
        u.xhr = xhr;
        xhr.open('POST', apiUrl('upload', { source: u.dest.source, path: u.dest.path, name: u.file.name }));
        xhr.withCredentials = true;
        xhr.setRequestHeader('Content-Type', 'application/octet-stream');
        xhr.upload.onprogress = e => {
            u.loaded = e.loaded;
            this.renderUploadsSoon();
        };
        xhr.onload = () => {
            let data = null;
            try {
                data = JSON.parse(xhr.responseText);
            } catch { /* not JSON */ }
            if (xhr.status >= 200 && xhr.status < 300) {
                u.status = 'done';
                u.loaded = u.file.size;
                if (data?.name && data.name !== u.file.name) u.note = `salvo como "${data.name}"`;
            } else {
                u.status = 'error';
                u.note = data?.error || `Erro ${xhr.status}`;
            }
            this.afterUpload(u);
        };
        xhr.onerror = () => {
            u.status = 'error';
            u.note = 'Falha na conexão';
            this.afterUpload(u);
        };
        xhr.onabort = () => {
            u.status = 'error';
            u.note = 'Cancelado';
            this.afterUpload(u);
        };
        xhr.send(u.file);
        this.renderUploads();
    }

    afterUpload(u) {
        if (u.dest.source === this.source && u.dest.path === this.path) {
            clearTimeout(this.uploadRefresh);
            this.uploadRefresh = this.later(() => this.refresh(), 300);
        }
        this.renderUploads();
        this.pumpUploads();
    }

    renderUploadsSoon() {
        if (this.uploadFrame) return;
        this.uploadFrame = requestAnimationFrame(() => {
            this.uploadFrame = 0;
            this.renderUploads();
        });
    }

    renderUploads() {
        const box = this.el.uploads;
        if (!this.uploads.length) {
            box.hidden = true;
            box.innerHTML = '';
            return;
        }
        box.hidden = false;
        const active = this.uploads.filter(u => u.status === 'running' || u.status === 'queued').length;
        const total = this.uploads.reduce((s, u) => s + u.file.size, 0);
        const loaded = this.uploads.reduce((s, u) => s + Math.min(u.loaded, u.file.size), 0);
        const pct = total ? Math.round((loaded / total) * 100) : 100;
        box.innerHTML = `
            <div class="fm-up-head">
                ${icon(active ? 'loader' : 'check', 16)}
                <span>${active ? `Enviando ${this.uploads.length - active + 1} de ${this.uploads.length} · ${pct}%` : 'Envio concluído'}</span>
                <button type="button" class="icon-btn" data-up="close" aria-label="${active ? 'Cancelar envios' : 'Fechar'}">${icon('x', 15)}</button>
            </div>
            <ul class="fm-up-list">${this.uploads.map((u, i) => {
                const p = u.file.size ? Math.round((Math.min(u.loaded, u.file.size) / u.file.size) * 100) : (u.status === 'done' ? 100 : 0);
                return `<li class="fm-up ${u.status}">
                    <span class="fm-up-name">${esc(u.file.name)}</span>
                    <span class="fm-up-meta">${u.status === 'error' ? esc(u.note) : u.status === 'done' ? esc(u.note || formatSize(u.file.size))
                        : u.status === 'queued' ? 'na fila' : `${p}% de ${formatSize(u.file.size)}`}</span>
                    ${u.status === 'running' || u.status === 'queued'
                        ? `<button type="button" class="icon-btn" data-up-cancel="${i}" aria-label="Cancelar ${esc(u.file.name)}">${icon('x', 14)}</button>` : ''}
                    <span class="fm-up-bar"><span style="width:${p}%"></span></span>
                </li>`;
            }).join('')}</ul>`;
        box.querySelector('[data-up="close"]').onclick = () => {
            this.uploads.forEach(u => {
                if (u.status === 'queued') {
                    u.status = 'error';
                    u.note = 'Cancelado';
                }
                if (u.status === 'running') u.xhr?.abort();
            });
            this.uploads = [];
            this.renderUploads();
        };
        box.querySelectorAll('[data-up-cancel]').forEach(btn => {
            btn.onclick = () => {
                const u = this.uploads[Number(btn.dataset.upCancel)];
                if (!u) return;
                if (u.status === 'running') u.xhr?.abort();
                else {
                    u.status = 'error';
                    u.note = 'Cancelado';
                    this.renderUploads();
                    this.pumpUploads();
                }
            };
        });
    }

    // ---------- visualizadores ----------

    /** Media of this folder, for previous/next in the viewer. */
    mediaSiblings(entry) {
        if (!MEDIA_CATEGORIES.has(categoryOf(entry))) return [];
        return this.visible.filter(e => e.type === 'file' && MEDIA_CATEGORIES.has(categoryOf(e)));
    }

    /** Página HTML do servidor: roda isolada, na mesma barra dos outros tipos. */
    canRun(entry) {
        return entry?.type !== 'dir' && entry?.source === 'local' && viewerKind(entry.path) === 'html';
    }

    /**
     * Uma barra só para todos os tipos: ← nome (tamanho · data) [modo] [Editar/Salvar] [quebra]
     * Baixar · Nova aba · Copiar caminho · ⋮. Esc fecha.
     */
    async openViewer(entry, { asText = false, run = false, edit = false } = {}) {
        if (this.viewer && !(await this.closeViewer({ keepFocus: true }))) return;
        const cat = asText ? 'text' : categoryOf(entry);
        const textual = asText || TEXT_CATEGORIES.has(cat) || cat === 'unknown' || TEXTLIKE_EXT.has(extOf(entry.name));
        const isHtml = this.canRun(entry);
        const isMd = cat === 'markdown' && !asText;
        const v = {
            entry, cat, dirty: false, editor: null, text: null, wrap: prefs.get('files-wrap', true),
            view: isHtml ? (run ? 'run' : 'code') : isMd ? 'preview' : 'code', editing: false,
        };
        this.viewer = v;
        const el = this.el.viewer;
        const phone = this.mode === 'phone';
        el.hidden = false;
        el.setAttribute('aria-label', entry.name);
        el.dataset.cat = cat;
        this.el.root.classList.add('viewing');
        const tabs = isHtml ? [['run', 'play', 'Executar'], ['code', 'codeXml', 'Código']] : isMd ? [['preview', 'eye', 'Prévia'], ['code', 'codeXml', 'Código']] : null;
        const fi = fileIcon(entry, { size: 18 });
        el.innerHTML = `
            <div class="fm-viewer-bar">
                <button type="button" class="icon-btn" data-v="close" aria-label="Fechar (Esc)" title="Fechar (Esc)">${icon('arrowLeft', 20)}</button>
                <span class="fm-viewer-ic ${fi.cls}">${fi.svg}</span>
                <div class="fm-viewer-title"><span class="fm-viewer-name"></span><small class="fm-viewer-meta"></small></div>
                ${tabs ? `<span class="fm-viewer-tabs" role="group" aria-label="Modo de ver">${tabs.map(([k, ic, label]) => `<button type="button" data-view="${k}" aria-pressed="${v.view === k}">${icon(ic, 14)}<span>${label}</span></button>`).join('')}</span>` : ''}
                <span class="fm-viewer-actions">
                    <button type="button" class="btn btn-primary btn-sm fm-save" data-v="save" hidden>${icon('save', 15)} Salvar</button>
                    <button type="button" class="btn-x fm-edit" data-v="edit" hidden aria-pressed="false" title="Editar o arquivo">${icon('pencil', 15)}<span>Editar</span></button>
                    <button type="button" class="icon-btn" data-v="wrap" hidden aria-pressed="${v.wrap}" aria-label="Quebrar linhas longas" title="Quebrar linhas longas">${icon('wrapText', 18)}</button>
                    <button type="button" class="icon-btn" data-v="download" aria-label="Baixar" title="Baixar">${icon('download', 18)}</button>
                    ${phone ? '' : `<button type="button" class="icon-btn" data-v="tab" aria-label="Abrir em nova aba" title="Abrir em nova aba">${icon('externalLink', 18)}</button>
                    <button type="button" class="icon-btn" data-v="path" aria-label="Copiar caminho" title="Copiar caminho">${icon('link', 18)}</button>`}
                    <button type="button" class="icon-btn" data-v="more" aria-label="Mais ações" title="Mais ações">${icon('more', 18)}</button>
                </span>
            </div>
            <div class="fm-viewer-body" tabindex="-1"></div>
            <button type="button" class="fm-nav prev" data-v="prev" aria-label="Anterior" title="Anterior (←)" hidden>${icon('chevronLeft', 26)}</button>
            <button type="button" class="fm-nav next" data-v="next" aria-label="Próximo" title="Próximo (→)" hidden>${icon('chevronRight', 26)}</button>`;
        el.querySelector('.fm-viewer-name').textContent = entry.name;
        el.querySelector('.fm-viewer-name').title = entry.name;
        this.updateViewerMeta();
        el.onclick = e => {
            if (onCodeClick(e)) return;
            const tab = e.target.closest('[data-view]');
            if (tab) {
                this.setViewerView(tab.dataset.view);
                return;
            }
            const btn = e.target.closest('[data-v]');
            if (!btn) return;
            const act = btn.dataset.v;
            if (act === 'close') this.closeViewer().then(ok => ok && this.focus());
            else if (act === 'save') this.saveText();
            else if (act === 'edit') this.toggleEdit();
            else if (act === 'wrap') {
                v.wrap = !v.wrap;
                prefs.set('files-wrap', v.wrap);
                btn.setAttribute('aria-pressed', String(v.wrap));
                if (v.editor) v.editor.wrap = v.wrap ? 'soft' : 'off';
                el.querySelector('.fm-code')?.classList.toggle('wrap', v.wrap);
            } else if (act === 'download') this.download([entry]);
            else if (act === 'tab') window.open(this.rawUrl(entry), '_blank', 'noopener');
            else if (act === 'path') this.copyPath(entry);
            else if (act === 'more') this.openViewerMenu(btn);
            else if (act === 'prev' || act === 'next') this.stepViewer(act === 'next' ? 1 : -1);
        };

        const body = el.querySelector('.fm-viewer-body');
        const siblings = this.mediaSiblings(entry);
        if (siblings.length > 1) el.querySelectorAll('.fm-nav').forEach(b => { b.hidden = false; });
        const local = entry.source === 'local';

        if (cat === 'image') this.showImage(body, entry);
        else if (cat === 'video' || cat === 'audio') this.showMedia(body, entry, cat);
        else if (cat === 'pdf') {
            if (coarse() || !local) {
                this.showCover(body, entry, 'Celulares não mostram PDF dentro da página: abra no leitor do aparelho.', [
                    { label: 'Abrir o PDF', icon: 'externalLink', primary: true, run: () => window.open(this.rawUrl(entry), '_blank', 'noopener') },
                    { label: 'Baixar', icon: 'download', run: () => this.download([entry]) },
                ]);
            } else {
                // Sem a barra do leitor do navegador: a nossa já tem baixar, nova aba e o resto
                body.classList.add('is-frame');
                body.innerHTML = `<iframe class="fm-pdf" title="${esc(entry.name)}" src="${esc(this.rawUrl(entry))}#toolbar=0&navpanes=0&view=FitH"></iframe>`;
            }
        } else if (isHtml || textual) {
            await this.loadText(entry, { forced: asText, edit });
        } else {
            this.showCover(body, entry, 'Sem prévia para este tipo de arquivo.', [
                { label: 'Baixar', icon: 'download', primary: true, run: () => this.download([entry]) },
                { label: 'Abrir como texto', icon: 'fileText', run: () => this.openViewer(entry, { asText: true }) },
            ]);
        }
        if (!v.editor && !coarse()) el.querySelector('[data-v="close"]').focus({ preventScroll: true, focusVisible: false });
    }

    /** Capa: ícone grande, nome, tipo e tamanho, e as ações possíveis. */
    showCover(body, entry, text, buttons = []) {
        const fi = fileIcon(entry, { size: 72 });
        body.classList.remove('is-frame');
        body.innerHTML = `<div class="fm-cover"><span class="fm-cover-art ${fi.cls}">${fi.svg}</span>
            <h3></h3><p class="fm-cover-meta">${esc([typeLabel(entry), formatSize(entry.size)].filter(Boolean).join(' · '))}</p>
            ${text ? `<p class="fm-cover-text">${esc(text)}</p>` : ''}<div class="fm-empty-actions"></div></div>`;
        body.querySelector('h3').textContent = entry.name;
        const row = body.querySelector('.fm-empty-actions');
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

    viewerMessage(text, buttons = []) {
        const body = this.el.viewer.querySelector('.fm-viewer-body');
        if (!body || !this.viewer) return;
        this.showCover(body, this.viewer.entry, text, buttons);
    }

    /** Imagem: ajustar à tela, zoom (roda, pinça, botões, duplo clique), arrastar e fundo xadrez. */
    showImage(body, entry) {
        const alpha = ['png', 'svg', 'gif', 'webp', 'avif', 'ico'].includes(extOf(entry.name));
        body.innerHTML = `<div class="fm-stage${alpha ? ' checker' : ''}"><img alt="" draggable="false"></div>
            <div class="fm-zoombar" role="group" aria-label="Zoom">
                <button type="button" class="icon-btn" data-z="out" aria-label="Diminuir zoom">${icon('minus', 16)}</button>
                <button type="button" class="fm-zoom-pct" data-z="fit" aria-label="Ajustar à tela">100%</button>
                <button type="button" class="icon-btn" data-z="in" aria-label="Aumentar zoom">${icon('plus', 16)}</button>
            </div>`;
        const stage = body.querySelector('.fm-stage');
        const img = stage.querySelector('img');
        const pct = body.querySelector('.fm-zoom-pct');
        img.alt = entry.name;
        const z = { s: 1, x: 0, y: 0, fit: 1, fitted: true };
        const apply = () => {
            img.style.transform = `translate(${z.x}px, ${z.y}px) scale(${z.s})`;
            pct.textContent = `${Math.round(z.s * 100)}%`;
            stage.classList.toggle('zoomed', !z.fitted);
            this.viewer && (this.viewer.zoomed = !z.fitted);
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
            if (z.fitted) fit();
            else apply();
        };
        img.addEventListener('load', fit);
        img.addEventListener('error', () => this.viewerMessage('Não foi possível mostrar esta imagem.', [{ label: 'Baixar', icon: 'download', primary: true, run: () => this.download([entry]) }]));
        img.src = this.rawUrl(entry, { render: extOf(entry.name) === 'svg' ? 1 : undefined });
        const ro = new ResizeObserver(() => { if (z.fitted && img.naturalWidth) fit(); });
        ro.observe(stage);
        this.viewer.cleanup = () => ro.disconnect();
        body.querySelector('.fm-zoombar').addEventListener('click', e => {
            const b = e.target.closest('[data-z]');
            if (!b) return;
            if (b.dataset.z === 'fit') return z.fitted ? zoomAt(1 / z.s) : fit();
            zoomAt(b.dataset.z === 'in' ? 1.4 : 1 / 1.4);
            return undefined;
        });
        stage.addEventListener('wheel', e => {
            e.preventDefault();
            const r = stage.getBoundingClientRect();
            zoomAt(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0025)), e.clientX - r.left, e.clientY - r.top);
        }, { passive: false });
        stage.addEventListener('dblclick', e => {
            const r = stage.getBoundingClientRect();
            if (z.fitted) zoomAt(Math.max(2, 1 / z.s), e.clientX - r.left, e.clientY - r.top);
            else fit();
        });
        // Arrastar (um dedo / mouse) e pinça (dois dedos)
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
        const up = e => {
            pts.delete(e.pointerId);
            if (pts.size < 2) last = null;
        };
        stage.addEventListener('pointerup', up);
        stage.addEventListener('pointercancel', up);
        this.bindSwipe(stage, () => z.fitted);
    }

    /** Áudio com capa e player próprio; vídeo com os controles do navegador. Os dois com velocidade. */
    showMedia(body, entry, cat) {
        const fi = fileIcon(entry, { size: 64 });
        const speeds = `<span class="fm-speed" role="group" aria-label="Velocidade">${[1, 1.5, 2].map(s => `<button type="button" data-speed="${s}" aria-pressed="${s === 1}">${String(s).replace('.', ',')}x</button>`).join('')}</span>`;
        if (cat === 'video') {
            body.innerHTML = `<div class="fm-video"><video controls playsinline preload="metadata"></video><div class="fm-media-bar">${speeds}</div></div>`;
        } else {
            body.innerHTML = `<div class="fm-player">
                <span class="fm-player-art ${fi.cls}">${fi.svg}</span>
                <h3 class="fm-player-name"></h3>
                <p class="fm-player-meta">${esc(typeLabel(entry))} · ${esc(formatSize(entry.size))}<span class="fm-player-dur"></span></p>
                <audio preload="metadata"></audio>
                <input type="range" class="fm-seek" min="0" max="1000" value="0" step="1" aria-label="Posição">
                <div class="fm-player-times"><span class="fm-t-cur">0:00</span><span class="fm-t-dur">–:––</span></div>
                <div class="fm-player-controls">
                    <button type="button" class="icon-btn" data-p="back" aria-label="Voltar 10 segundos">${icon('undo-2', 20)}</button>
                    <button type="button" class="fm-play-btn" data-p="play" aria-label="Tocar">${icon('play', 26)}</button>
                    <button type="button" class="icon-btn" data-p="fwd" aria-label="Avançar 10 segundos">${icon('undo-2', 20)}</button>
                </div>
                ${speeds}
            </div>`;
            body.querySelector('.fm-player-name').textContent = entry.name;
            body.querySelector('[data-p="fwd"] svg').style.transform = 'scaleX(-1)';
        }
        const media = body.querySelector(cat);
        media.src = this.rawUrl(entry);
        media.addEventListener('error', () => this.viewerMessage('O navegador não consegue tocar este formato. Baixe o arquivo.', [{ label: 'Baixar', icon: 'download', primary: true, run: () => this.download([entry]) }]));
        body.addEventListener('click', e => {
            const sp = e.target.closest('[data-speed]');
            if (sp) {
                media.playbackRate = Number(sp.dataset.speed);
                body.querySelectorAll('[data-speed]').forEach(b => b.setAttribute('aria-pressed', String(b === sp)));
                return;
            }
            const p = e.target.closest('[data-p]');
            if (!p) return;
            if (p.dataset.p === 'play') {
                if (media.paused) media.play().catch(() => {});
                else media.pause();
            } else media.currentTime = Math.max(0, Math.min(media.duration || 0, media.currentTime + (p.dataset.p === 'fwd' ? 10 : -10)));
        });
        if (cat === 'audio') {
            const seek = body.querySelector('.fm-seek');
            const play = body.querySelector('[data-p="play"]');
            const sync = () => {
                play.innerHTML = icon(media.paused ? 'play' : 'pause', 26);
                play.setAttribute('aria-label', media.paused ? 'Tocar' : 'Pausar');
            };
            media.addEventListener('loadedmetadata', () => {
                body.querySelector('.fm-t-dur').textContent = formatDuration(media.duration);
                body.querySelector('.fm-player-dur').textContent = ` · ${formatDuration(media.duration)}`;
            });
            media.addEventListener('timeupdate', () => {
                body.querySelector('.fm-t-cur').textContent = formatDuration(media.currentTime);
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
        this.bindSwipe(body);
    }

    async loadText(entry, { forced = false, edit = false } = {}) {
        const v = this.viewer;
        const body = this.el.viewer.querySelector('.fm-viewer-body');
        body.innerHTML = `<div class="fm-cover">${icon('loader', 26)}<p class="fm-cover-text">Abrindo…</p></div>`;
        let data;
        try {
            data = await request('GET', 'text', { params: { source: entry.source, path: entry.path } });
        } catch (e) {
            if (this.viewer === v) this.viewerMessage(e.message, [{ label: 'Baixar', icon: 'download', run: () => this.download([entry]) }]);
            return;
        }
        if (this.viewer !== v) return;
        if (data.text === null) {
            this.viewerMessage(data.reason === 'big'
                ? `Arquivo grande demais para abrir aqui (${formatSize(data.size)}; limite 2 MB).`
                : forced ? 'Este arquivo é binário (não é texto).' : 'Sem prévia para este tipo de arquivo.', [
                { label: 'Baixar', icon: 'download', primary: true, run: () => this.download([entry]) },
            ]);
            return;
        }
        v.mtime = data.mtime;
        v.text = data.text;
        this.el.viewer.querySelector('[data-v="edit"]').hidden = false;
        if (edit) this.toggleEdit(true);
        else await this.showTextView();
    }

    setViewerView(view) {
        const v = this.viewer;
        if (!v || v.view === view) return;
        if (v.editing) {
            // Sai da edição para ver a prévia com o que foi digitado (ainda não salvo)
            v.text = v.editor.value;
            v.editing = false;
            v.editor = null;
            this.el.viewer.querySelector('[data-v="edit"]').setAttribute('aria-pressed', 'false');
        }
        v.view = view;
        this.el.viewer.querySelectorAll('[data-view]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.view === view)));
        this.showTextView();
    }

    /** Leitura: Markdown formatado, página rodando ou código colorido com números de linha. */
    async showTextView() {
        const v = this.viewer;
        if (!v) return;
        const el = this.el.viewer;
        const body = el.querySelector('.fm-viewer-body');
        const wrapBtn = el.querySelector('[data-v="wrap"]');
        body.classList.remove('is-frame');
        wrapBtn.hidden = v.view !== 'code';
        if (v.view === 'run') {
            body.classList.add('is-frame');
            body.innerHTML = `<div class="fm-cover">${icon('loader', 26)}<p class="fm-cover-text">Abrindo a página…</p></div>`;
            try {
                const r = await fetch(`${basePath()}/api/files/preview-link`, {
                    method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: v.entry.path }),
                });
                const data = await r.json().catch(() => ({}));
                if (!r.ok) throw new Error(data.error || `Erro ${r.status}`);
                if (this.viewer !== v || v.view !== 'run') return;
                if (v.dirty) toast('Mostrando a última versão salva. Salve para ver as mudanças.');
                body.innerHTML = `<iframe class="fm-pdf" title="${esc(v.entry.name)}" sandbox="allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads" referrerpolicy="no-referrer"></iframe>`;
                body.querySelector('iframe').src = data.url;
            } catch (e) {
                if (this.viewer === v) this.viewerMessage(`Não deu para executar: ${e.message}`);
            }
            return;
        }
        if (v.view === 'preview') {
            const dir = this.parentOf(v.entry);
            body.innerHTML = `<article class="ag-viewer-doc md fm-doc">${renderMarkdown(withLocalImages(v.text, dir, this))}</article>`;
            highlightIn(body);
            return;
        }
        const lines = v.text.split('\n');
        if (lines.length > 1 && lines.at(-1) === '') lines.pop(); // a quebra final não vira uma linha vazia
        if (lines.length > CODE_LINES_MAX) {
            body.innerHTML = '<pre class="fm-plain"></pre>';
            body.firstChild.textContent = v.text;
            return;
        }
        const plain = lines.map(esc);
        body.innerHTML = `<div class="fm-code${v.wrap ? ' wrap' : ''}" style="--ln-w:${String(lines.length).length + 1}ch"><ol>${plain.map(l => `<li><code>${l || ' '}</code></li>`).join('')}</ol></div>`;
        const html = await highlightFile(v.text, v.entry.name);
        if (!html || this.viewer !== v || v.view !== 'code' || v.editing) return;
        const colored = splitHighlighted(html);
        if (colored.length === lines.length + 1 && colored.at(-1) === '') colored.pop();
        const ol = body.querySelector('.fm-code ol');
        if (ol && colored.length === lines.length) {
            ol.innerHTML = colored.map(l => `<li><code class="hljs">${l || ' '}</code></li>`).join('');
        }
    }

    /** "Editar" é explícito: abre o editor; de novo, volta à leitura (pergunta se há algo não salvo). */
    async toggleEdit(force) {
        const v = this.viewer;
        if (!v || v.text == null) return;
        const btn = this.el.viewer.querySelector('[data-v="edit"]');
        const on = force ?? !v.editing;
        if (!on) {
            if (v.dirty) {
                const discard = await askConfirm({ title: 'Alterações não salvas', message: `Descartar as alterações em "${v.entry.name}"?`, confirm: 'Descartar', danger: true });
                if (!discard) return;
                this.setDirty(false);
            }
            v.editing = false;
            v.editor = null;
            btn.setAttribute('aria-pressed', 'false');
            await this.showTextView();
            return;
        }
        v.editing = true;
        btn.setAttribute('aria-pressed', 'true');
        const body = this.el.viewer.querySelector('.fm-viewer-body');
        body.classList.remove('is-frame');
        const editor = document.createElement('textarea');
        editor.className = 'fm-editor mono';
        editor.spellcheck = false;
        editor.setAttribute('autocapitalize', 'off');
        editor.setAttribute('autocorrect', 'off');
        editor.setAttribute('aria-label', `Conteúdo de ${v.entry.name}`);
        editor.wrap = v.wrap ? 'soft' : 'off';
        editor.value = v.text;
        editor.addEventListener('input', () => this.setDirty(true));
        editor.addEventListener('keydown', e => {
            // Tab indents instead of leaving the editor
            if (e.key === 'Tab' && !e.ctrlKey && !e.altKey && !e.metaKey) {
                e.preventDefault();
                document.execCommand('insertText', false, '    ');
            }
        });
        body.innerHTML = '';
        body.appendChild(editor);
        v.editor = editor;
        // Editar mostra o código: as abas de prévia ficam em "Código"
        v.view = 'code';
        this.el.viewer.querySelectorAll('[data-view]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.view === 'code')));
        const wrapBtn = this.el.viewer.querySelector('[data-v="wrap"]');
        wrapBtn.hidden = false;
        this.updateViewerMeta();
        if (!coarse()) editor.focus({ preventScroll: true });
        editor.setSelectionRange(0, 0);
        editor.scrollTop = 0;
    }

    updateViewerMeta() {
        const v = this.viewer;
        if (!v) return;
        const meta = this.el.viewer.querySelector('.fm-viewer-meta');
        const lines = v.editor ? v.editor.value.split('\n').length : v.text != null ? v.text.split('\n').length : 0;
        meta.textContent = [formatSize(v.entry.size), formatDate(v.entry.mtime), lines ? `${lines} linha${lines === 1 ? '' : 's'}` : '', v.dirty ? 'não salvo' : '']
            .filter(Boolean).join(' · ');
    }

    setDirty(dirty) {
        const v = this.viewer;
        if (!v) return;
        v.dirty = dirty;
        this.el.viewer.querySelector('[data-v="save"]').hidden = !dirty;
        this.el.viewer.classList.toggle('dirty', dirty);
        this.updateViewerMeta();
    }

    async saveText({ force = false } = {}) {
        const v = this.viewer;
        if (!v?.editor) return false;
        const btn = this.el.viewer.querySelector('[data-v="save"]');
        btn.disabled = true;
        try {
            const info = await request('PUT', 'text', {
                body: { source: v.entry.source, path: v.entry.path, text: v.editor.value, expectMtime: v.mtime, force },
            });
            v.mtime = info.mtime;
            v.text = v.editor.value;
            this.setDirty(false);
            toast(`"${v.entry.name}" salvo.`);
            this.refresh({ quiet: true });
            return true;
        } catch (e) {
            if (e.status === 409) {
                const overwrite = await askConfirm({
                    title: 'O arquivo mudou',
                    message: `${e.message} Salvar por cima mesmo assim?`,
                    confirm: 'Salvar por cima',
                    danger: true,
                });
                if (overwrite) return this.saveText({ force: true });
            } else {
                toast(e.message, { tone: 'error' });
            }
            return false;
        } finally {
            btn.disabled = false;
        }
    }

    openViewerMenu(anchor) {
        const v = this.viewer;
        if (!v) return;
        const e = v.entry;
        const phone = this.mode === 'phone';
        const local = e.source === 'local';
        this.menu([
            ...(v.editor ? [{ label: 'Salvar', icon: 'save', hint: phone ? '' : 'Ctrl+S', disabled: !v.dirty, run: () => this.saveText() }, 'separator'] : []),
            ...(phone ? [
                { label: 'Abrir em nova aba', icon: 'externalLink', run: () => window.open(this.rawUrl(e), '_blank', 'noopener') },
                { label: 'Copiar caminho', icon: 'link', run: () => this.copyPath(e) },
            ] : []),
            ...(v.text == null && !['image', 'video', 'audio'].includes(v.cat) ? [{ label: 'Abrir como texto', icon: 'fileText', run: () => this.openViewer(e, { asText: true }) }] : []),
            { label: 'Renomear', icon: 'pencil', run: async () => {
                if (await this.closeViewer()) this.rename(e);
            } },
            { label: 'Propriedades', icon: 'info', run: () => this.properties(e) },
            'separator',
            { label: local ? 'Mover para a Lixeira' : 'Excluir', icon: 'trash', danger: true, run: async () => {
                if (await this.closeViewer()) this.remove([e]);
            } },
        ], { anchor, title: 'Ações do arquivo', header: phone ? this.itemHeader(e) : '' });
    }

    stepViewer(delta) {
        const v = this.viewer;
        if (!v) return;
        const list = this.mediaSiblings(v.entry);
        const i = list.findIndex(e => e.path === v.entry.path);
        if (i < 0 || list.length < 2) return;
        this.openViewer(list[(i + delta + list.length) % list.length]);
    }

    bindSwipe(body, allowed = () => true) {
        let start = null;
        body.addEventListener('touchstart', e => {
            if (e.touches.length === 1 && allowed()) start = { x: e.touches[0].clientX, y: e.touches[0].clientY, t: Date.now() };
            else start = null;
        }, { passive: true });
        body.addEventListener('touchend', e => {
            if (!start) return;
            const t = e.changedTouches[0];
            const dx = t.clientX - start.x;
            const dy = t.clientY - start.y;
            if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5 && Date.now() - start.t < 600) this.stepViewer(dx < 0 ? 1 : -1);
            start = null;
        }, { passive: true });
    }

    /** Closes the viewer; asks first when there are unsaved changes. Returns false if kept open. */
    async closeViewer({ keepFocus = false } = {}) {
        const v = this.viewer;
        if (!v) return true;
        if (v.dirty) {
            const discard = await askConfirm({
                title: 'Alterações não salvas',
                message: `Descartar as alterações em "${v.entry.name}"?`,
                confirm: 'Descartar',
                danger: true,
            });
            if (!discard) return false;
        }
        if (this.viewer !== v) return true;
        this.viewer = null;
        v.cleanup?.();
        this.el.viewer.querySelectorAll('video, audio').forEach(m => m.pause());
        this.el.viewer.hidden = true;
        this.el.viewer.innerHTML = '';
        this.el.root.classList.remove('viewing');
        const i = this.visible.findIndex(e => e.path === v.entry.path);
        if (i >= 0 && !keepFocus) {
            this.cursor = i;
            this.renderSelection();
            this.scrollToIndex(i);
        }
        return true;
    }

    onViewerKey(e) {
        const mod = e.ctrlKey || e.metaKey;
        if (mod && e.key.toLowerCase() === 's') {
            e.preventDefault();
            e.stopPropagation();
            this.saveText();
            return;
        }
        if (e.target.closest('textarea, input')) {
            if (e.key === 'Escape' && !this.viewer?.dirty) {
                e.preventDefault();
                this.closeViewer().then(ok => ok && this.focus());
            }
            return;
        }
        if (e.key === 'Escape') {
            e.preventDefault();
            this.closeViewer().then(ok => ok && this.focus());
        } else if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && !this.viewer?.zoomed) {
            if (e.target.closest('video, audio')) return;
            e.preventDefault();
            this.stepViewer(e.key === 'ArrowRight' ? 1 : -1);
        }
    }

    // ---------- interface shared with terminals ----------

    /** Workspace "search" (Ctrl+F) on this tab. */
    openFind() {
        if (this.viewer?.editor) return;
        this.openSearch();
    }

    /** Dictation / clipboard paste: typed into the focused field of this tab, if any. */
    sendText(text) {
        const field = this.panel.querySelector('input:focus, textarea:focus');
        if (field) {
            field.focus();
            document.execCommand('insertText', false, text);
        } else {
            toast('Abra um arquivo de texto ou a busca para colar texto aqui.');
        }
    }

    sendInput(data) {
        if (data === '\r') {
            const field = this.panel.querySelector('input:focus, textarea:focus');
            if (field?.tagName === 'TEXTAREA') document.execCommand('insertText', false, '\n');
            else if (field) field.form?.requestSubmit();
            return;
        }
        if (/^[\x20-\x7e -￿]+$/.test(data)) this.sendText(data);
    }

    later(fn, ms) {
        const t = setTimeout(() => {
            this.timers.delete(t);
            fn();
        }, ms);
        this.timers.add(t);
        return t;
    }

    dispose() {
        this.disposed = true;
        this.timers.forEach(clearTimeout);
        this.timers.clear();
        shared.listeners.delete(this.onShared);
        window.removeEventListener('resize', this.onResize);
        this.thumbObserver?.disconnect();
        this.viewer?.cleanup?.();
        this.uploads.forEach(u => u.xhr?.abort());
        if (this.ws) {
            this.ws.onclose = null;
            this.ws.close();
        }
        this.panel.remove();
    }
}

/** Imagens com caminho relativo num Markdown: o app serve a partir da pasta do documento. */
function withLocalImages(text, dir, session) {
    return text.replace(/!\[([^\]\n]*)\]\(([^)\s]+)\)/g, (m, alt, url) => {
        if (/^[a-z][a-z0-9+.-]*:|^\/\//i.test(url)) return m;
        const full = url.startsWith('/') ? url : `${dir === '/' ? '' : dir}/${url.replace(/^\.\//, '')}`;
        const src = session.rawUrl({ source: session.source, path: full }, { render: extOf(url) === 'svg' ? 1 : undefined });
        return `![${alt}](${src.replace(/_/g, '%5F').replace(/\*/g, '%2A')})`;
    });
}

function badName(name) {
    if (name === '.' || name === '..') return 'Nome inválido.';
    if (/[/\\]/.test(name)) return 'O nome não pode ter / ou \\.';
    if (name.length > 255) return 'Nome muito longo.';
    return null;
}

/** Toast shown only if the operation takes longer than `delay` ms. */
function toastWhile(message, delay) {
    const timer = setTimeout(() => toast(message, { duration: 60000 }), delay);
    return { done: () => clearTimeout(timer) };
}
