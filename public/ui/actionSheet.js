/**
 * actionSheet.js
 * Menu do celular: uma folha que sobe de baixo (ui/sheet.js) com as ações em grupos, alvos de
 * toque de 52 px e rolagem própria. Recebe os mesmos itens de showMenu (contextMenu.js), então
 * quem chama decide só onde mostrar: menu suspenso com mouse, folha com toque.
 * Atalhos de teclado (hint) não aparecem aqui: no toque não há teclado.
 */
import { icon } from './icons.js';
import { openSheet } from './sheet.js';
import { haptic } from './haptics.js';

const esc = text => String(text ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/**
 * @param {Array<object|'separator'>} items - { label, icon, run, disabled, danger, checked, sub }
 * @param {object} opts
 * @param {string} opts.title
 * @param {string} [opts.header] - HTML do cabeçalho (ícone, nome, detalhes do item)
 * @param {HTMLElement} [opts.source] - o botão que abriu
 */
export function openActionSheet(items, { title, header = '', source = null } = {}) {
    const sheet = openSheet({ title, className: 'action-sheet', source });
    const groups = [[]];
    items.forEach(item => {
        if (item === 'separator') {
            if (groups[groups.length - 1].length) groups.push([]);
        } else if (item) groups[groups.length - 1].push(item);
    });
    const flat = [];
    sheet.body.innerHTML = (header ? `<div class="as-header">${header}</div>` : '')
        + groups.filter(g => g.length).map(group => `<div class="as-group" role="group">${group.map(item => {
            flat.push(item);
            const i = flat.length - 1;
            const checked = item.checked !== undefined;
            return `<button type="button" class="as-item${item.danger ? ' danger' : ''}" data-i="${i}"
                role="${checked ? 'menuitemcheckbox' : 'menuitem'}"${checked ? ` aria-checked="${!!item.checked}"` : ''}${item.disabled ? ' disabled' : ''}>
                <span class="as-icon">${item.icon ? icon(item.icon, 20) : ''}</span>
                <span class="as-label">${esc(item.label)}${item.sub ? `<small>${esc(item.sub)}</small>` : ''}</span>
                ${checked && item.checked ? `<span class="as-check">${icon('check', 18)}</span>` : ''}
            </button>`;
        }).join('')}</div>`).join('');
    sheet.body.setAttribute('role', 'menu');
    sheet.body.addEventListener('click', e => {
        const btn = e.target.closest('.as-item');
        if (!btn || btn.disabled) return;
        const item = flat[Number(btn.dataset.i)];
        sheet.close();
        try {
            haptic('select');
        } catch { /* needs a user gesture on some browsers */ }
        item?.run?.();
    });
    // Teclado (iPad com teclado, leitor de tela): setas andam entre as ações
    sheet.body.addEventListener('keydown', e => {
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
        const list = [...sheet.body.querySelectorAll('.as-item:not(:disabled)')];
        const i = list.indexOf(document.activeElement);
        e.preventDefault();
        list[(i + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length]?.focus();
    });
    return sheet;
}
