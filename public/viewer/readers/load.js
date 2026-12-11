/**
 * load.js
 * Carrega uma vez só um script clássico (UMD) das bibliotecas do visualizador.
 */
const loaded = new Map();

export function loadScript(src) {
    if (!loaded.has(src)) {
        loaded.set(src, new Promise((resolve, reject) => {
            const s = document.createElement('script');
            s.src = src;
            s.async = true;
            s.onload = resolve;
            s.onerror = () => {
                loaded.delete(src);
                reject(new Error('Não deu para carregar o leitor deste tipo de arquivo.'));
            };
            document.head.appendChild(s);
        }));
    }
    return loaded.get(src);
}

/** Baixa o arquivo (com o login de sempre), com limite de tamanho. */
export async function fetchBytes(url, { max = 50 * 1024 * 1024, signal } = {}) {
    const r = await fetch(url, { credentials: 'same-origin', signal });
    if (!r.ok) throw new Error(`Erro ${r.status}`);
    const size = Number(r.headers.get('content-length') || 0);
    if (size > max) throw Object.assign(new Error('big'), { big: true, size });
    return r.arrayBuffer();
}
