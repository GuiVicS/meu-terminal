/**
 * fileViewer.js
 * Atalho do chat para o visualizador universal (public/viewer/viewer.js), que é o mesmo dos
 * Arquivos: uma janela só, com X, para qualquer arquivo. Aqui ficam só as funções que o chat usa
 * para saber se um texto parece um arquivo que dá para abrir.
 */
import { openViewer } from '../viewer/viewer.js';

const IMAGE = 'png jpg jpeg gif webp avif svg bmp ico';
const VIDEO = 'mp4 webm mov m4v';
const AUDIO = 'mp3 wav ogg m4a flac opus';
const CODE = 'txt log json jsonc yaml yml toml ini env xml js mjs cjs jsx ts tsx py sh bash zsh rb go rs java kt c h cpp hpp cs php sql css scss vue svelte lua dockerfile';

const KINDS = new Map([
    ...['md', 'markdown', 'mdx'].map(e => [e, 'markdown']),
    ...['html', 'htm'].map(e => [e, 'html']),
    ['pdf', 'pdf'],
    ['docx', 'docx'],
    ...['xlsx', 'xlsm', 'xls', 'ods', 'csv', 'tsv'].map(e => [e, 'sheet']),
    ...IMAGE.split(' ').map(e => [e, 'image']),
    ...VIDEO.split(' ').map(e => [e, 'video']),
    ...AUDIO.split(' ').map(e => [e, 'audio']),
    ...CODE.split(' ').map(e => [e, 'code']),
]);

export const fileExt = path => (String(path).split(/[\\/]/).pop().match(/\.([a-z0-9]+)$/i)?.[1] || '').toLowerCase();

/** O tipo, para arquivos citados no chat; null quando não parece um arquivo que abre direto. */
export function viewerKind(path) {
    return KINDS.get(fileExt(path)) || null;
}

/**
 * Abre no visualizador universal.
 * @param {object} opts - { path?, text?, name?, kind?, onOpenInFiles?, onOpenFile? }
 */
export function openFileViewer({ path = null, text = null, name = null, kind = null, onOpenInFiles = null, onOpenFile = null }) {
    return openViewer({ path, text, name: name || undefined, kind: kind || undefined }, {
        host: {
            ...(onOpenInFiles ? { openInFiles: onOpenInFiles } : {}),
            ...(onOpenFile ? { openFile: (target, dir) => { onOpenFile(target, dir); return true; } } : {}),
        },
    });
}
