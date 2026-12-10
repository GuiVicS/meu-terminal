/**
 * index.js
 * App shell: wires the workspace (tabs + terminals) to the header, status bar,
 * mobile shortcut bar, fullscreen/focus mode, menus and the service worker.
 */
import { startLiquidGlass } from './ui/liquidGlass.js';
import { watchScrollAreas, watchTopbarHeight } from './ui/edgeFade.js';
import { watchEdgeBlur } from './ui/edgeBlur.js';
import { hasTextSelection } from './ui/textSelection.js';
import TerminalManager from './managers/terminal.js';
import ServiceWorkerManager from './managers/serviceWorker.js';
import SettingsManager from './managers/settings.js';
import StorageManager from './managers/storage.js';
import CommandsManager from './managers/commands.js';
import ClipboardHistory from './managers/clipboard.js';
import { openPopover } from './ui/listPopover.js';
import { relativeTime } from './ui/newSession.js';
import ViewportManager from './ui/viewport.js';
import StatusBar from './ui/statusBar.js';
import ShortcutBar from './ui/shortcutBar.js';
import { createSettingsDialog, createShortcutsDialog } from './ui/dialogs.js';
import { showMenu } from './ui/contextMenu.js';
import { icon } from './ui/icons.js';
import { sessionIcon } from './ui/sessionSheet.js';
import ConversationDrawer, { MENU_ICON } from './ui/conversationDrawer.js';
import DesktopSidebar from './ui/desktopSidebar.js';
import { openCommandPalette } from './ui/commandPalette.js';
import VibeForm from './ui/vibeForm.js';
import { autoEnhanceSelects } from './ui/select.js';
import AgentLaunch from './ui/agentLaunch.js';
import { isHandset, isIphonePortrait, isPhoneScreen } from './ui/device.js';
import { openSettingsSheet } from './ui/settingsSheet.js';
import { toast } from './ui/toast.js';
import { haptic } from './ui/haptics.js';
import { offerPermissionsOnce } from './ui/permissions.js';

const STATE_LABELS = {
    connecting: 'Conectando',
    connected: 'Conectado',
    reconnecting: 'Reconectando',
    disconnected: 'Desconectado',
    exited: 'Encerrado',
    error: 'Erro',
};

function joinPath(path) {
    const basePath = window.appConfig?.basePath || '';
    const cleanPath = path.replace(/^\/+/, '');
    const cleanBase = basePath.replace(/\/+$/, '');
    return cleanBase ? `${cleanBase}/${cleanPath}` : cleanPath;
}

/** xterm measures glyphs once at startup, so the terminal font must be ready first. */
async function waitForFonts() {
    try {
        await Promise.all([
            document.fonts.load('400 15px "JetBrains Mono"'),
            document.fonts.load('700 15px "JetBrains Mono"'),
            document.fonts.load('400 15px "FiraCode Nerd Font"'),
        ]);
    } catch (e) {
        console.warn('Font loading error:', e);
    }
}

document.addEventListener('DOMContentLoaded', async () => {
    const config = window.appConfig || {};
    // iPhones say "like Mac OS X" too: they'd get ⌘ shortcut hints (a glyph their font lacks)
    const isMacOS = /Macintosh|Mac OS X/i.test(navigator.userAgent) && !/iPhone|iPad|iPod/.test(navigator.userAgent);
    const root = document.documentElement;
    const uiStorage = new StorageManager('meuterminal-');

    // Every <select> in the app gets the themed list (now and when rendered later)
    autoEnhanceSelects();
    const settings = new SettingsManager();
    const viewport = new ViewportManager();

    // ---------- static header content ----------
    const siteTitle = config.siteTitle || 'MeuTerminal';
    document.getElementById('pageTitle').textContent = siteTitle;
    document.getElementById('siteTitle').textContent = siteTitle;
    if (config.isDemoMode) document.getElementById('demo-banner').hidden = false;

    const fullscreenBtn = document.getElementById('fullscreenBtn');
    const menuBtn = document.getElementById('menuBtn');
    const brandConn = document.getElementById('brandConn');
    menuBtn.innerHTML = icon('more', 18);

    await waitForFonts();

    // ---------- quick commands & clipboard ----------
    let workspace;
    let sidebar = null; // desktop: barra lateral (criada quando a tela é de desktop)
    let settingsDialog;
    const commands = new CommandsManager();
    commands.load().catch(e => console.warn('Could not load quick commands:', e));
    const clipboard = new ClipboardHistory();

    /** Types a quick command into the active terminal (Enter only if it's set to run). */
    const runCommand = item => {
        const session = workspace?.active;
        if (!session) return;
        // Multi-line commands: each line is a line of shell input
        const text = item.command.replace(/\r?\n/g, '\r');
        session.sendInput(item.run ? text + '\r' : text);
        session.focus?.();
    };

    const openCommands = async anchor => {
        try {
            await commands.load(); // may have been edited on another device
        } catch { /* show the cached list */ }
        openPopover({
            title: 'Comandos rápidos',
            anchor,
            empty: 'Nenhum comando ainda. Cadastre em Configurações.',
            items: commands.items.map(item => ({
                primary: item.label,
                secondary: item.command.split('\n')[0],
                badge: item.run ? 'Enter' : '',
                onSelect: () => runCommand(item),
            })),
            actions: [{ label: 'Gerenciar comandos', onClick: () => (document.documentElement.hasAttribute('data-desktop') ? openSettings('comandos') : settingsDialog.open()) }],
        });
    };

    const pasteText = text => {
        const session = workspace?.active;
        if (!session || !text) return;
        // Browser tab: typed into the page. Terminal: xterm's paste() applies paste rules.
        if (session.kind !== 'terminal') session.sendText(text);
        else session.terminal.paste(text);
    };

    /** Pastes what is currently copied on the device. */
    const pasteFromDevice = async () => {
        const status = await clipboard.captureDeviceClipboard();
        if (status === 'ok') pasteText(clipboard.items[0].text);
        else if (status === 'empty') toast('A área de transferência está vazia.');
        else if (status === 'denied') toast('Permita o acesso à área de transferência para colar.', { tone: 'error' });
        else toast('Colar por botão exige HTTPS. Use colar do teclado ou segure o botão para o histórico.', {
            tone: 'error', duration: 6000,
        });
    };

    const openClipboardHistory = anchor => {
        openPopover({
            title: 'Copiados recentemente',
            note: 'Fica só neste aparelho. Toque para colar.',
            anchor,
            empty: 'Nada copiado ainda. O que você copiar no terminal ou colar pelo botão aparece aqui.',
            items: clipboard.items.map(entry => {
                const lines = entry.text.split('\n').length;
                const firstLine = entry.text.split('\n')[0];
                return {
                    primary: firstLine.length > 80 ? firstLine.slice(0, 80) + '…' : firstLine,
                    secondary: relativeTime(entry.at),
                    badge: lines > 1 ? `${lines} linhas` : '',
                    onSelect: () => pasteText(entry.text),
                    onRemove: () => clipboard.remove(entry.text),
                    removeLabel: 'Remover do histórico',
                };
            }),
            actions: [
                { label: 'Colar do aparelho', onClick: pasteFromDevice },
                { label: 'Limpar histórico', tone: 'danger', onClick: () => clipboard.clear() },
            ],
        });
    };

    // Everything copied inside the app goes to the history
    document.addEventListener('copy', () => {
        const term = workspace?.active?.terminal;
        const text = term?.hasSelection() ? term.getSelection() : String(window.getSelection() || '');
        clipboard.add(text);
    });

    // ---------- mobile shortcut bar ----------
    const shortcutBar = new ShortcutBar(document.getElementById('shortcutBar'), {
        keys: settings.get('shortcutKeys'),
        getSession: () => workspace?.active,
        onAction: (name, button) => {
            if (name === 'commands') openCommands(button);
            else if (name === 'paste') pasteFromDevice();
            else if (name === 'clipboard-history') openClipboardHistory(button);
        },
    });
    let terminalFocused = false;
    let blurTimer;
    const updateShortcutBar = () => {
        const mode = settings.get('shortcutBar');
        // ESC, TAB, setas...: só no celular e só em aba de terminal. No computador há o teclado de
        // verdade, e as outras abas têm os próprios botões
        const phone = document.documentElement.hasAttribute('data-iphone') || isHandset();
        const visible = phone && workspace?.active?.kind === 'terminal' && (mode === 'always'
            || (mode === 'auto' && viewport.keyboardOpen && terminalFocused));
        shortcutBar.setVisible(visible);
    };
    viewport.onKeyboardChange(updateShortcutBar);

    // ---------- status bar ----------
    const statusBar = new StatusBar(document.getElementById('statusBar'), {
        onSessions: anchor => workspace.openSessionList(anchor),
    });
    // iPhone session pill (top of the screen): icon, name and color of the current session
    const sessionPill = document.getElementById('sessionPill');
    // ☰ da lista de conversas (só em aba de agente no celular); ligado mais abaixo, junto da lista
    const convBtn = document.getElementById('convBtn');
    let syncConvBtn = () => {};
    sessionPill.querySelector('.session-pill-chevron').innerHTML = icon('chevronDown', 18);
    // Swiping the pill left/right goes to the next/previous open session (iPhone, 4.6).
    // The click that the browser fires after the drag must not open the session sheet.
    let pillGesture = null;
    let pillSwipedAt = 0;
    sessionPill.addEventListener('pointerdown', e => {
        if (e.pointerType === 'mouse' || !root.hasAttribute('data-iphone') || hasTextSelection()) return;
        pillGesture = { id: e.pointerId, x: e.clientX, y: e.clientY };
        try { sessionPill.setPointerCapture(e.pointerId); } catch { /* pointerup still bubbles */ }
    });
    const endPillGesture = e => {
        const start = pillGesture;
        pillGesture = null;
        if (!start || start.id !== e.pointerId) return;
        const dx = e.clientX - start.x;
        const dy = e.clientY - start.y;
        // Mostly horizontal and long enough, like a page swipe
        if (Math.abs(dx) < 40 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
        pillSwipedAt = performance.now();
        workspace.cycle(dx < 0 ? 1 : -1);
        const name = sessionPill.querySelector('.session-pill-name');
        name.classList.remove('swipe-next', 'swipe-prev');
        void name.offsetWidth; // restart the short entrance animation
        name.classList.add(dx < 0 ? 'swipe-next' : 'swipe-prev');
    };
    sessionPill.addEventListener('pointerup', endPillGesture);
    sessionPill.addEventListener('pointercancel', () => { pillGesture = null; });
    sessionPill.addEventListener('click', e => {
        if (performance.now() - pillSwipedAt < 600) {
            e.preventDefault();
            e.stopPropagation();
            return;
        }
        workspace?.openSessionList(sessionPill);
    });
    const renderPill = session => {
        if (!session) return;
        sessionPill.querySelector('.session-pill-icon').innerHTML = icon(sessionIcon(session), 20);
        sessionPill.querySelector('.session-pill-name').textContent = session.name;
        sessionPill.style.setProperty('--c', `var(--c-${session.color || 'green'})`);
        sessionPill.dataset.state = session.state;
        sessionPill.setAttribute('aria-label', `Sessão atual: ${session.name}. Toque para ver as sessões abertas`);
    };

    // Desktop: comandos rápidos numa bolinha flutuante (no celular ficam na barra de atalhos)
    const quickBtn = document.createElement('button');
    quickBtn.type = 'button';
    quickBtn.className = 'dk-cmds';
    quickBtn.hidden = true;
    quickBtn.setAttribute('aria-label', 'Comandos rápidos');
    quickBtn.title = 'Comandos rápidos';
    quickBtn.innerHTML = icon('bolt', 20);
    quickBtn.addEventListener('click', () => openCommands(quickBtn));
    document.body.appendChild(quickBtn);

    const renderActive = session => {
        renderPill(session);
        syncConvBtn();
        quickBtn.hidden = session?.kind !== 'terminal'; // a bolinha só faz sentido onde dá para digitar
        sidebar?.syncActive();
        statusBar.render(session);
        if (typeof updateShortcutBar === 'function') updateShortcutBar();
        brandConn.dataset.state = session.state;
        brandConn.setAttribute('aria-label', STATE_LABELS[session.state] || session.state);
    };

    // ---------- fullscreen & focus mode ----------
    // Two concepts: "focus mode" hides chrome inside the page; "fullscreen" also uses
    // the Fullscreen API when the browser has it (iPhone Safari doesn't -> focus mode only).
    let focusMode = !!uiStorage.get('ui', {}).focusMode;
    const canFullscreen = !!(document.fullscreenEnabled || document.webkitFullscreenEnabled);
    const fullscreenElement = () => document.fullscreenElement || document.webkitFullscreenElement;

    const syncExpanded = () => {
        const native = !!fullscreenElement();
        const expanded = native || focusMode;
        root.toggleAttribute('data-expanded', expanded);
        fullscreenBtn.innerHTML = icon(expanded ? 'minimize' : 'maximize', 18);
        fullscreenBtn.setAttribute('aria-pressed', String(expanded));
        fullscreenBtn.setAttribute('aria-label', expanded ? 'Sair da tela cheia' : 'Tela cheia');
        fullscreenBtn.title = expanded ? 'Sair da tela cheia' : 'Tela cheia';
    };

    const setFocusMode = on => {
        focusMode = on;
        uiStorage.set('ui', { ...uiStorage.get('ui', {}), focusMode: on });
        syncExpanded();
    };

    const toggleFullscreen = async () => {
        if (fullscreenElement()) {
            await (document.exitFullscreen || document.webkitExitFullscreen).call(document);
            return;
        }
        if (focusMode) {
            setFocusMode(false);
            return;
        }
        if (canFullscreen) {
            try {
                const el = document.documentElement;
                await (el.requestFullscreen || el.webkitRequestFullscreen).call(el, { navigationUI: 'hide' });
                return;
            } catch (e) {
                console.warn('Fullscreen request failed, using focus mode:', e);
            }
        }
        setFocusMode(true);
    };

    // ESC exits native fullscreen through the browser; this keeps the UI in sync
    document.addEventListener('fullscreenchange', syncExpanded);
    document.addEventListener('webkitfullscreenchange', syncExpanded);
    fullscreenBtn.addEventListener('click', toggleFullscreen);
    syncExpanded();

    // ---------- dialogs ----------
    settingsDialog = createSettingsDialog(settings, () => workspace?.active, commands);
    /**
     * Configurações. Phones (glass layout, portrait): a sheet inside the app (ui/settingsSheet.js),
     * optionally straight at a section - going to /admin would reload every tab. Desktop: /admin.
     */
    function openSettings(section, source = menuBtn) {
        // Celular: página inteira; desktop: janela estilo Ajustes do macOS (a mesma tela, CSS diferente)
        if (isIphonePortrait() || document.documentElement.hasAttribute('data-desktop')) {
            openSettingsSheet({ settings, getSession: () => workspace?.active, commands, section, source });
            return;
        }
        window.location.href = joinPath(section ? `admin#${section}` : 'admin');
    }
    const vibeForm = new VibeForm();
    const agentLaunch = new AgentLaunch();

    // ---------- workspace ----------
    workspace = new TerminalManager({
        isMacOS,
        settings,
        tabList: document.getElementById('tabList'),
        workspace: document.getElementById('workspace'),
        events: {
            onActiveChange: renderActive,
            onSessionChange: renderActive,
            onFocusChange: focused => {
                clearTimeout(blurTimer);
                if (focused) {
                    terminalFocused = true;
                    updateShortcutBar();
                } else {
                    // Brief delay: focus may bounce while the keyboard animates
                    blurTimer = setTimeout(() => {
                        terminalFocused = false;
                        updateShortcutBar();
                    }, 150);
                }
            },
            transformInput: data => shortcutBar.transform(data),
            // Two-finger tap on the terminal (when the program doesn't use the mouse)
            onTerminalMenu: (session, x, y) => {
                const term = session.terminal;
                // Popups anchor to a visible button: the bar's paste key, or the ⋮ menu
                const anchor = () => {
                    const key = document.querySelector('#shortcutBar:not([hidden]) [data-key="clip"]');
                    return key || menuBtn;
                };
                showMenu([
                    { label: 'Colar', icon: 'clipboard', run: pasteFromDevice },
                    { label: 'Copiar tudo', icon: 'copy', run: async () => {
                        term.selectAll();
                        const text = term.getSelection();
                        term.clearSelection();
                        const ok = await clipboard.copy(text);
                        toast(ok ? 'Conteúdo do terminal copiado.' : 'Salvo em "Copiados recentemente".');
                    } },
                    'separator',
                    { label: 'Comandos rápidos', icon: 'bolt', run: () => openCommands(anchor()) },
                    { label: 'Copiados recentemente', icon: 'history', run: () => openClipboardHistory(anchor()) },
                ], { x, y, label: 'Terminal' });
            },
            // Vibecoding form requested by an agent (MCP start_vibecoding), or answered elsewhere
            onVibeForm: m => {
                if (m.type === 'vibe-form') vibeForm.open({ defaults: m.defaults, requestId: m.requestId });
                else vibeForm.closeRequest(m.requestId);
            },
            // "Deseja usar o modo Claude Code UI?" (an agent was typed in a terminal)
            onAgentLaunch: m => {
                if (m.type === 'agent-launch') agentLaunch.open(m);
                else agentLaunch.closeRequest(m.requestId);
            },
            onAction: action => {
                if (action === 'fullscreen') toggleFullscreen();
                else if (action === 'settings') openSettings();
                else if (action === 'vibecode') vibeForm.open();
            },
        },
    });

    const shortcutsDialog = createShortcutsDialog(workspace.shortcutList());

    settings.onChange(key => {
        if (key === 'shortcutBar') updateShortcutBar();
        if (key === 'shortcutKeys') shortcutBar.setKeys(settings.get('shortcutKeys'));
    });
    updateShortcutBar();

    document.getElementById('newTabBtn').innerHTML = icon('plus', 18);
    document.getElementById('newTabBtn').addEventListener('click', () => {
        // De novo no "+": fecha a página (se houver aba para onde voltar)
        if (workspace.newSessionPage.isOpen && workspace.sessions.size > 0) workspace.closeNewSessionPage();
        else workspace.openNewSessionPage();
    });
    // Celular, aba de agente: lista lateral de conversas (arrastar da esquerda ou o ☰ no topo).
    // App novo: só pelo "+" da folha de sessões (sem gesto para a página de apps).
    const drawer = new ConversationDrawer({
        app: document.getElementById('app'),
        getAgent: () => (workspace.active?.kind === 'agent' ? workspace.active : null),
        getOpenAgents: () => [...workspace.sessions.values()].filter(s => s.kind === 'agent'),
        activate: id => workspace.activate(id, { focus: true }),
        switchTo: (tabId, agentSessionId) => workspace.switchAgentTab(tabId, agentSessionId),
    });
    convBtn.innerHTML = MENU_ICON;
    convBtn.addEventListener('click', () => drawer.toggle());
    syncConvBtn = () => {
        convBtn.hidden = !drawer.available();
        drawer.sync();
    };
    syncConvBtn();

    // ---------- desktop: barra lateral e atalhos (docs/PLANO-DESKTOP.md) ----------
    const isDesktopNow = () => !document.documentElement.hasAttribute('data-iphone')
        && window.innerWidth >= 900 && !window.matchMedia('(pointer: coarse)').matches;
    const ensureSidebar = () => {
        const on = isDesktopNow();
        document.documentElement.toggleAttribute('data-desktop', on);
        setTimeout(startLiquidGlass, 0); // depois da tela abrir (só vale onde há suporte)
        watchTopbarHeight();
        watchScrollAreas();
        watchEdgeBlur();
        if (on && !sidebar) sidebar = new DesktopSidebar({ workspace, openSettings: () => openSettings() });
    };
    ensureSidebar();
    window.addEventListener('resize', () => requestAnimationFrame(ensureSidebar));
    const mac = /Mac|iPhone|iPad/.test(navigator.platform);
    const openPalette = () => openCommandPalette(() => {
        const actions = [
            { group: 'Ações', label: 'Nova conversa', icon: 'plus', hint: mac ? '⌘⇧O' : 'Ctrl+Alt+J', run: () => sidebar.newConversation() },
            { group: 'Ações', label: 'Configurações', icon: 'settings', run: () => openSettings() },
            { group: 'Ações', label: 'Mostrar/recolher a barra lateral', icon: 'panelLeft', hint: mac ? '⌘B' : 'Ctrl+Alt+L', run: () => sidebar.toggle() },
            { group: 'Ações', label: 'Atalhos de teclado', icon: 'keyboard', run: () => shortcutsDialog.open() },
        ];
        const tabs = [...workspace.sessions.values()].map(x => ({
            group: 'Abas abertas', label: x.name, hint: x.cwd || '', icon: x.kind === 'agent' ? sessionIcon(x) : x.kind === 'files' ? 'folder' : x.kind === 'notes' ? 'notes' : x.kind === 'browser' ? 'globe' : 'terminal',
            run: () => workspace.activate(x.id, { focus: true }),
        }));
        return [...actions, ...tabs, ...sidebar.paletteItems()];
    });
    document.addEventListener('keydown', e => {
        if (!sidebar || !document.documentElement.hasAttribute('data-desktop')) return;
        // Mac: ⌘B, ⌘⇧O, ⌘K, ⌘\ · Windows/Linux: Ctrl+Alt+L/J/K/\ (Ctrl+B sozinho é do terminal)
        const mod = mac ? e.metaKey && !e.ctrlKey && !e.altKey : e.ctrlKey && e.altKey && !e.metaKey;
        if (!mod) return;
        const k = e.key.toLowerCase();
        let run = null;
        if ((mac && k === 'b' && !e.shiftKey) || (!mac && k === 'l')) run = () => sidebar.toggle();
        else if ((mac && k === 'o' && e.shiftKey) || (!mac && k === 'j')) run = () => sidebar.newConversation();
        else if (k === 'k') run = openPalette;
        else if (e.key === '\\') run = () => workspace.active?.togglePanel?.();
        else if ((mac && k === 'l') || (!mac && k === 'm')) run = () => workspace.active?.focusComposer?.();
        else if ((mac && k === 'c' && e.shiftKey) || (!mac && k === 'c' && e.shiftKey)) {
            run = () => {
                const text = workspace.active?.lastAnswerText?.();
                if (!text) return;
                navigator.clipboard?.writeText(text).then(() => toast('Resposta copiada.')).catch(() => {});
            };
        }
        if (!run) return;
        e.preventDefault();
        e.stopPropagation();
        run();
    }, true);

    // ---------- overflow menu ----------
    const logout = () => {
        fetch(joinPath('logout'), { method: 'POST', credentials: 'same-origin' })
            .then(response => response.json())
            .then(data => {
                if (data.success) {
                    // O histórico de copiados é deste aparelho: não fica para quem usar depois
                    try { localStorage.removeItem('meuterminal-clipboard'); } catch { /* sem storage */ }
                    window.location.href = joinPath('login');
                }
            })
            .catch(error => {
                console.error('Logout failed:', error);
                toast('Não foi possível sair. Tente novamente.', { tone: 'error' });
            });
    };

    const appItems = () => [
        { label: 'Configurações', icon: 'settings', run: () => openSettings() },
        { label: 'Guia do app', icon: 'info', run: () => window.open(joinPath('guia'), '_blank', 'noopener') },
        ...(config.isPinRequired ? [{ label: 'Sair', icon: 'logout', danger: true, run: logout }] : []),
    ];

    menuBtn.addEventListener('click', () => {
        // Phones: the ⋮ is about the tab on screen (docs/ANALISE-UX.md, section 5) - its actions
        // first, then the app's. Nothing is lost: creating tabs is on the apps page, reopening in
        // the session sheet's history, quick commands and copied text on the shortcut bar, theme
        // in Configurações, and a phone is already fullscreen (no focus mode). This is the same
        // menu on every phone, not just the iPhone; the glass look stays iPhone-only.
        if (isHandset()) {
            const own = workspace.tabActions(workspace.activeId, menuBtn);
            showMenu([...own, ...(own.length ? ['separator'] : []), ...appItems()],
                { anchor: menuBtn, label: workspace.active ? `Ações de ${workspace.active.name}` : 'Mais ações' });
            return;
        }
        const k = workspace.shortcutLabels();
        const c = isMacOS ? '⌘' : 'Ctrl';
        const dark = settings.resolvedTheme() === 'dark';
        const items = [
            { label: 'Nova sessão', icon: 'plus', hint: k.newTab, run: () => workspace.create() },
            { label: 'Nova aba de navegador', icon: 'globe', hint: `${k.mod}+B`, run: () => workspace.createBrowser() },
            ...(config.filesAvailable ? [{ label: 'Gerenciador de arquivos', icon: 'folder', hint: `${k.mod}+E`,
                run: () => workspace.createFiles() }] : []),
            ...(config.notesAvailable ? [{ label: 'Anotações', icon: 'notes', hint: `${k.mod}+O`,
                run: () => workspace.createNotes() }] : []),
            { label: 'Nova sessão com opções…', icon: 'terminal', run: () => workspace.openNewSessionPage({ advanced: true }) },
            { label: 'Nova conversa com agente', icon: 'bot', run: () => workspace.openAgentMenu(menuBtn) },
            { label: 'Novo projeto (vibecoding)', icon: 'zap', run: () => vibeForm.open() },
            ...(workspace.activeId && !isPhoneScreen() ? [workspace.split && workspace.visiblePair()
                ? { label: 'Desfazer divisão da tela', icon: 'panelLeft', run: () => workspace.clearSplit({ keep: workspace.activeId }) }
                : { label: 'Dividir tela…', icon: 'panelLeft', run: () => workspace.openSplitMenu(workspace.activeId, { anchor: menuBtn }) }] : []),
            { label: 'Reabrir sessão fechada', icon: 'restore', disabled: workspace.recents.length === 0,
                run: () => workspace.restoreLastClosed() },
            'separator',
            { label: 'Buscar no terminal', icon: 'search', hint: `${c}+F`, run: () => workspace.run('search') },
            { label: 'Comandos rápidos', icon: 'bolt', run: () => openCommands(menuBtn) },
            { label: 'Copiados recentemente', icon: 'clipboard', run: () => openClipboardHistory(menuBtn) },
            { label: 'Modo foco', icon: 'focus', checked: focusMode, run: () => setFocusMode(!focusMode) },
            { label: dark ? 'Tema claro' : 'Tema escuro', icon: dark ? 'sun' : 'moon',
                run: () => settings.set('theme', dark ? 'light' : 'dark') },
            'separator',
            { label: 'Configurações', icon: 'settings', hint: `${c}+,`, run: () => openSettings() },
            { label: 'Guia do app', icon: 'info', run: () => window.open(joinPath('guia'), '_blank', 'noopener') },
        ];
        if (!window.matchMedia('(pointer: coarse)').matches) {
            items.push({ label: 'Atalhos de teclado', icon: 'keyboard', run: () => shortcutsDialog.open() });
        }
        if (config.isPinRequired) {
            items.push('separator', { label: 'Sair', icon: 'logout', danger: true, run: logout });
        }
        showMenu(items, { anchor: menuBtn, label: 'Mais ações' });
    });

    // A push tapped while the app was already open (service-worker.js): go to the tab it points at
    navigator.serviceWorker?.addEventListener('message', e => {
        if (e.data?.type !== 'notification-click') return;
        const id = new URL(e.data.url, window.location.href).searchParams.get('tab');
        if (id) workspace.showTab(id);
    });

    // ---------- service worker (silent updates) ----------
    const serviceWorkerManager = new ServiceWorkerManager();
    serviceWorkerManager.initialize(() => {});
});

// Interruptores: toque tátil (como no iPhone); permissões oferecidas uma vez no app instalado
document.addEventListener('change', e => { if (e.target.matches?.('input.switch')) haptic('select'); }, true);
setTimeout(() => { try { offerPermissionsOnce(); } catch { /* sem armazenamento */ } }, 2500);
