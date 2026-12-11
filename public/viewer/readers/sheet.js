/**
 * sheet.js (leitor)
 * Planilhas (xlsx, xlsm, xls, ods, csv, tsv) pelo SheetJS, lidas num Web Worker: o app não trava
 * com arquivo grande. A tabela é virtual: só as linhas e colunas à vista existem na página, então
 * 100 mil linhas rolam liso. Cabeçalho (A, B, C…) e números de linha ficam fixos. Uma aba por folha.
 */
import { fetchBytes } from './load.js';

const ROW_H = 28;
const NUM_W = 56;
const MAX_COLS = 500;

function workerSource(xlsxUrl) {
    return `importScripts(${JSON.stringify(xlsxUrl)});
let wb = null;
const rowsOf = name => {
    const ws = wb.Sheets[name];
    const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: '', blankrows: true });
    return rows;
};
onmessage = e => {
    const m = e.data;
    try {
        if (m.type === 'open') {
            wb = XLSX.read(m.data, { type: 'array', cellDates: true, dense: true, ...(m.csv ? { raw: true, codepage: 65001 } : {}) });
            postMessage({ type: 'opened', names: wb.SheetNames, rows: rowsOf(wb.SheetNames[0]) });
        } else if (m.type === 'sheet') {
            postMessage({ type: 'sheet', name: m.name, rows: rowsOf(m.name) });
        }
    } catch (err) {
        postMessage({ type: 'error', message: String(err && err.message || err) });
    }
};`;
}

const colName = i => {
    let s = '';
    for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
    return s;
};

export default {
    async mount(body, { file, url, libs, isStale, setMeta, fail }) {
        let data;
        try {
            data = await fetchBytes(url, { max: 50 * 1024 * 1024 });
        } catch (e) {
            if (e.big) return fail('Planilha grande demais para abrir aqui (mais de 50 MB). Baixe o arquivo.'), null;
            throw e;
        }
        if (isStale()) return null;
        const xlsxUrl = new URL(`${libs.xlsx}/xlsx.full.min.js`, location.href).href;
        const blobUrl = URL.createObjectURL(new Blob([workerSource(xlsxUrl)], { type: 'text/javascript' }));
        const worker = new Worker(blobUrl);
        URL.revokeObjectURL(blobUrl);
        const ask = msg => new Promise((resolve, reject) => {
            worker.onmessage = e => (e.data.type === 'error' ? reject(new Error(e.data.message)) : resolve(e.data));
            worker.onerror = e => reject(new Error(e.message || 'Falha ao ler a planilha.'));
            worker.postMessage(msg, msg.data ? [msg.data] : []);
        });
        const csv = /\.(csv|tsv)$/i.test(file.name);
        const opened = await ask({ type: 'open', data, csv });
        if (isStale()) { worker.terminate(); return null; }

        body.classList.add('uv-sheet-body');
        body.innerHTML = `<div class="uv-sheet" tabindex="0" aria-label="Planilha"><div class="uv-sheet-space"></div><div class="uv-sheet-head"></div><div class="uv-sheet-nums"></div><div class="uv-sheet-cells"></div><div class="uv-sheet-corner"></div></div>
            <nav class="uv-sheet-tabs" aria-label="Folhas"${opened.names.length > 1 ? '' : ' hidden'}>${opened.names.map((n, i) => `<button type="button" data-sheet="${i}" aria-pressed="${i === 0}"></button>`).join('')}</nav>`;
        body.querySelectorAll('[data-sheet]').forEach((b, i) => { b.textContent = opened.names[i]; });
        const box = body.querySelector('.uv-sheet');
        const space = box.querySelector('.uv-sheet-space');
        const head = box.querySelector('.uv-sheet-head');
        const nums = box.querySelector('.uv-sheet-nums');
        const cells = box.querySelector('.uv-sheet-cells');
        let rows = [];
        let widths = [];
        let lefts = [];
        let cols = 0;

        const measure = () => {
            cols = Math.min(MAX_COLS, rows.reduce((m, r) => Math.max(m, r.length), 0));
            widths = Array.from({ length: cols }, (_, c) => {
                let len = colName(c).length;
                for (let r = 0; r < Math.min(rows.length, 300); r++) len = Math.max(len, String(rows[r][c] ?? '').length);
                return Math.round(Math.min(320, Math.max(64, len * 7.5 + 20)));
            });
            lefts = [];
            let x = NUM_W;
            widths.forEach(w => { lefts.push(x); x += w; });
            space.style.width = `${x}px`;
            space.style.height = `${(rows.length + 1) * ROW_H}px`;
            const n = rows.length;
            setMeta(`${n.toLocaleString('pt-BR')} linha${n === 1 ? '' : 's'} · ${cols} coluna${cols === 1 ? '' : 's'}${cols === MAX_COLS ? ' (primeiras)' : ''}`);
        };
        const esc = t => String(t).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
        let raf = 0;
        const paint = () => {
            raf = 0;
            const top = box.scrollTop;
            const left = box.scrollLeft;
            const r0 = Math.max(0, Math.floor(top / ROW_H) - 5);
            const r1 = Math.min(rows.length, Math.ceil((top + box.clientHeight) / ROW_H) + 5);
            let c0 = lefts.findIndex((x, i) => x + widths[i] > left + NUM_W);
            if (c0 < 0) c0 = 0;
            let c1 = c0;
            while (c1 < cols && lefts[c1] < left + box.clientWidth) c1++;
            c0 = Math.max(0, c0 - 2);
            c1 = Math.min(cols, c1 + 2);
            let h = '';
            for (let c = c0; c < c1; c++) h += `<div class="uv-hc" style="left:${lefts[c]}px;width:${widths[c]}px">${colName(c)}</div>`;
            head.innerHTML = h;
            let nh = '';
            let ch = '';
            for (let r = r0; r < r1; r++) {
                const y = (r + 1) * ROW_H;
                nh += `<div class="uv-rn" style="top:${y}px">${r + 1}</div>`;
                const row = rows[r] || [];
                for (let c = c0; c < c1; c++) {
                    const v = row[c];
                    if (v === '' || v == null) continue;
                    const num = typeof v === 'number' || /^-?[\d.,]+%?$/.test(v);
                    ch += `<div class="uv-c${num ? ' num' : ''}" style="top:${y}px;left:${lefts[c]}px;width:${widths[c]}px" title="${esc(v).replace(/"/g, '&quot;')}">${esc(v)}</div>`;
                }
            }
            nums.innerHTML = nh;
            cells.innerHTML = ch;
            head.style.transform = `translateY(${top}px)`;
            nums.style.transform = `translateX(${left}px)`;
            box.querySelector('.uv-sheet-corner').style.transform = `translate(${left}px, ${top}px)`;
        };
        const schedule = () => { if (!raf) raf = requestAnimationFrame(paint); };
        const showRows = r => {
            rows = r;
            measure();
            box.scrollTop = 0;
            box.scrollLeft = 0;
            paint();
        };
        box.addEventListener('scroll', schedule, { passive: true });
        const ro = new ResizeObserver(schedule);
        ro.observe(box);
        body.querySelector('.uv-sheet-tabs').addEventListener('click', async e => {
            const b = e.target.closest('[data-sheet]');
            if (!b || b.getAttribute('aria-pressed') === 'true') return;
            body.querySelectorAll('[data-sheet]').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
            const res = await ask({ type: 'sheet', name: opened.names[Number(b.dataset.sheet)] }).catch(err => ({ error: err.message }));
            if (isStale() || res.error) return;
            showRows(res.rows);
        });
        showRows(opened.rows);
        return () => {
            ro.disconnect();
            cancelAnimationFrame(raf);
            worker.terminate();
            rows = [];
        };
    },
};
