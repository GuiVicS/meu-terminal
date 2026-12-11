/**
 * docx.js (leitor)
 * Documento do Word (docx) pelo docx-preview, desenhado dentro de um quadro isolado SEM scripts:
 * nada do arquivo roda na página do app. As bibliotecas só são baixadas quando um docx é aberto.
 */
import { loadScript, fetchBytes } from './load.js';

export default {
    async mount(body, { url, libs, isStale, setMeta, fail }) {
        let data;
        try {
            data = await fetchBytes(url, { max: 50 * 1024 * 1024 });
        } catch (e) {
            if (e.big) return fail('Documento grande demais para abrir aqui (mais de 50 MB). Baixe o arquivo.'), null;
            throw e;
        }
        await loadScript(`${libs.jszip}/jszip.min.js`);
        await loadScript(`${libs.docx}/docx-preview.min.js`);
        if (isStale()) return null;
        body.classList.add('is-frame');
        const frame = document.createElement('iframe');
        frame.className = 'uv-frame uv-docx';
        frame.title = 'Documento';
        frame.setAttribute('sandbox', 'allow-same-origin'); // sem allow-scripts: só desenho
        frame.srcdoc = '<!doctype html><html><head><meta name="viewport" content="width=device-width"><style>html,body{margin:0;background:#e8e8ea}.docx-wrapper{padding:16px 0!important;background:#e8e8ea!important}.docx-wrapper>section.docx{margin:0 auto 16px!important;box-shadow:0 1px 4px rgba(0,0,0,.18);min-width:min(794px,96vw);box-sizing:border-box;padding:56px 64px}@media(max-width:700px){.docx-wrapper{padding:0!important}.docx-wrapper>section.docx{margin:0 0 8px!important;padding:24px 18px!important;width:auto!important;min-height:0!important}}</style></head><body><div id="s"></div><div id="d"></div></body></html>';
        body.replaceChildren(frame);
        await new Promise(r => frame.addEventListener('load', r, { once: true }));
        if (isStale()) return null;
        const doc = frame.contentDocument;
        await window.docx.renderAsync(data, doc.getElementById('d'), doc.getElementById('s'), {
            inWrapper: true, ignoreLastRenderedPageBreak: true, breakPages: true, experimental: true, useBase64URL: true,
        });
        const pages = doc.querySelectorAll('section.docx').length;
        if (pages) setMeta(`${pages} página${pages === 1 ? '' : 's'}`);
        return () => { frame.remove(); };
    },
};
