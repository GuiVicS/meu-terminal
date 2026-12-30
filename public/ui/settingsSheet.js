/**
 * settingsSheet.js
 * Configurações, a única tela de ajustes do app (celular, tablet e PC): a list of sections, like
 * iOS Settings; on phones tapping one shows it and "‹ Configurações" goes back; on wide screens the
 * list stays on the left. Server-backed sections (public/settings/) are mounted on first open.
 */
import { icon } from './icons.js';
import { openSheet } from './sheet.js';
import { mountSettingsSections } from './dialogs.js';

const lazy = (file, name) => async el => (await import(`../settings/${file}.js`))[name](el);

const GROUPS = [
    [
        { slug: 'api-ia', label: 'API da IA', hint: 'Chaves e documentação', icon: 'codeXml', color: 'blue', mount: lazy('iaapi', 'mountIaApiSection') },
        { slug: 'ponte', label: 'Ponte com o Claude', icon: 'link', color: 'orange', mount: lazy('remote', 'mountRemoteSection') },
        { slug: 'whatsapp', label: 'WhatsApp', icon: 'smartphone', color: 'green', mount: lazy('whatsapp', 'mountWhatsAppSection') },
        { slug: 'webhooks', label: 'Webhooks', icon: 'webhook', color: 'pink', flag: 'webhooksAvailable', mount: lazy('webhooks', 'mountWebhooksSection') },
    ],
    [
        { slug: 'agentes', label: 'Agentes', icon: 'bot', color: 'purple' },
        { slug: 'complementos', label: 'Complementos', icon: 'grid', color: 'cyan', mount: lazy('addons', 'mountAddonsSection') },
        { slug: 'integracoes', label: 'Skills e MCPs', icon: 'plug', color: 'purple', mount: lazy('integrations', 'mountIntegrationsSection') },
    ],
    [
        { slug: 'interface', label: 'Interface', icon: 'monitor', color: 'blue' },
        { slug: 'terminal', label: 'Terminal', icon: 'terminal', color: 'green' },
        { slug: 'comandos', label: 'Comandos rápidos', icon: 'bolt', color: 'yellow' },
        { slug: 'sessoes', label: 'Sessão', icon: 'history', color: 'cyan' },
    ],
    [
        { slug: 'aparelhos', label: 'Aparelhos', icon: 'smartphone', color: 'orange' },
        { slug: 'permissoes', label: 'Permissões', icon: 'shield', color: 'green', mount: async el => (await import('./permissions.js')).mountPermissions(el) },
        { slug: 'notificacoes', label: 'Notificações', icon: 'bell', color: 'pink' },
        { slug: 'backup', label: 'Backup', icon: 'cloudUpload', color: 'blue', mount: lazy('backup', 'mountBackupSection') },
    ],
];

let current = null;

/**
 * @param {object} opts
 * @param {import('../managers/settings.js').default} opts.settings
 * @param {() => any} opts.getSession
 * @param {import('../managers/commands.js').default} opts.commands
 * @param {string} [opts.section] - open straight at this section (e.g. 'comandos')
 * @param {HTMLElement} [opts.source] - the button that opened it (the sheet grows out of it)
 */
export function openSettingsSheet({ settings, getSession, commands, section, source }) {
    current?.close();
    const groups = GROUPS.map(g => g.filter(m => !m.flag || window.appConfig?.[m.flag]));
    const all = groups.flat();
    let sections = null;
    const sheet = openSheet({
        title: 'Configurações',
        className: 'settings-sheet',
        source,
        page: true, // uma página inteira, não um popup (pedido do usuário)
        onClose: () => {
            sections?.stopPair();
            if (current?.sheet === sheet.sheet) current = null;
        },
    });
    current = sheet;

    sheet.body.innerHTML = `
        <nav class="st-index" aria-label="Seções">
            ${groups.map(list => `<ul class="st-list">
                ${list.map(s => `
                    <li><button type="button" class="st-row" data-slug="${s.slug}" style="--c: var(--c-${s.color})">
                        <span class="st-icon" aria-hidden="true">${icon(s.icon, 18)}</span>
                        <span class="st-label">${s.label}${s.hint ? `<small>${s.hint}</small>` : ''}</span>
                        <span class="st-chevron" aria-hidden="true">${icon('chevronRight', 18)}</span>
                    </button></li>`).join('')}
            </ul>`).join('')}
        </nav>
        <div class="st-page" hidden></div>`;
    const index = sheet.body.querySelector('.st-index');
    const page = sheet.body.querySelector('.st-page');
    sections = mountSettingsSections(page, { settings, getSession, commands });
    sections.refresh();

    // Tela larga: lista à esquerda sempre visível e a seção à direita (CSS em styles.css)
    const desktop = document.documentElement.hasAttribute('data-desktop') && window.matchMedia('(min-width: 700px)').matches;
    const showIndex = () => {
        if (desktop) return showSection('interface');
        page.hidden = true;
        index.hidden = false;
        sheet.setHead('Configurações');
        sheet.sheet.scrollTop = 0;
    };
    const showSection = slug => {
        const meta = all.find(s => s.slug === slug);
        if (!meta) return showIndex();
        if (meta.mount && !page.querySelector(`[data-page="${slug}"]`)) {
            const el = document.createElement('section');
            el.className = 'settings-section rm-section';
            el.dataset.page = slug;
            page.appendChild(el);
            meta.mount(el).then(api => api?.refresh && el.dataset.page === 'backup' && api.refresh()).catch(e => { el.textContent = e.message; });
        }
        page.querySelectorAll('[data-page]').forEach(el => { el.hidden = el.dataset.page !== slug; });
        index.hidden = !desktop;
        page.hidden = false;
        index.querySelectorAll('button.st-row').forEach(r => r.classList.toggle('is-current', r.dataset.slug === slug));
        sheet.setHead(desktop ? 'Configurações' : meta.label, desktop ? null : { label: 'Configurações', run: showIndex });
        sheet.sheet.scrollTop = 0;
    };
    index.addEventListener('click', e => {
        const row = e.target.closest('button.st-row');
        if (row) showSection(row.dataset.slug);
    });
    if (section) showSection(section);
    else if (desktop) showSection('interface');
    return sheet;
}
