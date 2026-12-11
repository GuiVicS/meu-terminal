/**
 * pdf.js (leitor)
 * PDF desenhado pelo pdf.js em qualquer aparelho, inclusive no iPhone (que não mostra PDF dentro
 * da página). Só as páginas perto da tela são desenhadas; as que se afastam voltam a ser só um
 * espaço do mesmo tamanho, então PDFs grandes não pesam. A leitura roda no worker do pdf.js.
 */
import { icon } from '../../ui/icons.js';

const KEEP = 8; // páginas desenhadas ao mesmo tempo, no máximo

export default {
    async mount(body, { url, libs, isStale, setMeta }) {
        const lib = await import(`${libs.pdfjs}/pdf.min.mjs`);
        lib.GlobalWorkerOptions.workerSrc = `${libs.pdfjs}/pdf.worker.min.mjs`;
        const task = lib.getDocument({ url, withCredentials: true, isEvalSupported: false });
        const doc = await task.promise;
        if (isStale()) { doc.destroy(); return null; }
        body.classList.add('uv-pdf-body');
        body.innerHTML = `<div class="uv-pdf" tabindex="-1"></div>
            <div class="uv-zoombar" role="group" aria-label="Zoom">
                <button type="button" class="icon-btn" data-pz="out" aria-label="Diminuir zoom">${icon('minus', 16)}</button>
                <button type="button" class="uv-zoom-pct" data-pz="fit" aria-label="Ajustar à largura">100%</button>
                <button type="button" class="icon-btn" data-pz="in" aria-label="Aumentar zoom">${icon('plus', 16)}</button>
            </div>`;
        const box = body.querySelector('.uv-pdf');
        const pct = body.querySelector('.uv-zoom-pct');
        const first = await doc.getPage(1);
        const base = first.getViewport({ scale: 1 });
        const sizes = new Map([[1, base]]); // página -> viewport em escala 1 (as outras usam a da 1ª até serem lidas)
        let zoom = 1; // 1 = largura da tela
        const fitScale = () => Math.min(2.5, (box.clientWidth - 24) / base.width);
        const pages = [];
        for (let n = 1; n <= doc.numPages; n++) {
            const el = document.createElement('div');
            el.className = 'uv-pdf-page';
            el.dataset.n = String(n);
            box.appendChild(el);
            pages.push(el);
        }
        const drawn = new Map(); // n -> { task, canvas }
        const layout = () => {
            const s = fitScale() * zoom;
            pages.forEach((el, i) => {
                const v = sizes.get(i + 1) || base;
                el.style.width = `${Math.floor(v.width * s)}px`;
                el.style.height = `${Math.floor(v.height * s)}px`;
            });
            pct.textContent = `${Math.round(zoom * 100)}%`;
        };
        const undraw = n => {
            const d = drawn.get(n);
            if (!d) return;
            d.task?.cancel();
            d.canvas.width = 0;
            d.canvas.remove();
            drawn.delete(n);
        };
        const draw = async n => {
            if (drawn.has(n) || isStale()) return;
            const canvas = document.createElement('canvas');
            const d = { canvas, task: null };
            drawn.set(n, d);
            try {
                const page = n === 1 ? first : await doc.getPage(n);
                if (!sizes.has(n)) { sizes.set(n, page.getViewport({ scale: 1 })); layout(); }
                if (drawn.get(n) !== d) return;
                const dpr = Math.min(window.devicePixelRatio || 1, 2);
                const view = page.getViewport({ scale: fitScale() * zoom * dpr });
                canvas.width = Math.floor(view.width);
                canvas.height = Math.floor(view.height);
                pages[n - 1].replaceChildren(canvas);
                d.task = page.render({ canvas, canvasContext: canvas.getContext('2d'), viewport: view });
                await d.task.promise;
            } catch (e) {
                if (e?.name !== 'RenderingCancelledException') drawn.delete(n);
            }
            // Longe da tela: libera as mais distantes
            if (drawn.size > KEEP) {
                const cur = visibleNow();
                [...drawn.keys()].sort((a, b) => Math.abs(b - cur) - Math.abs(a - cur)).slice(0, drawn.size - KEEP).forEach(undraw);
            }
        };
        const near = new Set();
        const io = new IntersectionObserver(entries => {
            entries.forEach(en => {
                const n = Number(en.target.dataset.n);
                if (en.isIntersecting) { near.add(n); draw(n); } else near.delete(n);
            });
        }, { root: box, rootMargin: '800px 0px' });
        pages.forEach(el => io.observe(el));
        const visibleNow = () => {
            const mid = box.scrollTop + box.clientHeight / 2;
            const i = pages.findIndex(el => el.offsetTop + el.offsetHeight > mid);
            return i < 0 ? pages.length : i + 1;
        };
        let raf = 0;
        const onScroll = () => {
            if (raf) return;
            raf = requestAnimationFrame(() => { raf = 0; setMeta(`página ${visibleNow()} de ${doc.numPages}`); });
        };
        box.addEventListener('scroll', onScroll, { passive: true });
        const redraw = () => {
            const keep = box.scrollTop / Math.max(1, box.scrollHeight);
            [...drawn.keys()].forEach(undraw);
            layout();
            box.scrollTop = keep * box.scrollHeight;
            near.forEach(draw);
        };
        body.querySelector('.uv-zoombar').addEventListener('click', e => {
            const b = e.target.closest('[data-pz]');
            if (!b) return;
            zoom = b.dataset.pz === 'fit' ? 1 : Math.min(4, Math.max(0.4, zoom * (b.dataset.pz === 'in' ? 1.25 : 0.8)));
            redraw();
        });
        let lastW = 0;
        const ro = new ResizeObserver(() => {
            if (Math.abs(box.clientWidth - lastW) < 8) return;
            lastW = box.clientWidth;
            redraw();
        });
        layout();
        ro.observe(box);
        setMeta(`${doc.numPages} página${doc.numPages === 1 ? '' : 's'}`);
        return () => {
            io.disconnect();
            ro.disconnect();
            cancelAnimationFrame(raf);
            [...drawn.keys()].forEach(undraw);
            doc.destroy();
        };
    },
};
