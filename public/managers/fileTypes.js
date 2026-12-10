/**
 * fileTypes.js
 * Uma fonte só para o tipo de cada arquivo no explorador: categoria, ícone, cor (token CSS) e o
 * rótulo em pt-BR. Lista, grade, detalhes, gaveta e visualizadores usam estas funções, então o
 * mesmo arquivo tem o mesmo ícone em todas as telas. Também corta nomes longos no meio, sem
 * perder a extensão ("PROMPT-MEUTE…COMPLETO.md").
 */

/** Categoria por extensão. */
const CATEGORY_EXT = {
    image: 'png jpg jpeg gif webp svg ico bmp avif heic heif tif tiff',
    video: 'mp4 webm mov mkv m4v ogv avi wmv 3gp',
    audio: 'mp3 wav ogg oga m4a flac opus aac wma amr mid midi',
    pdf: 'pdf',
    archive: 'zip gz tgz tar rar 7z bz2 xz zst lz4 tbz2 txz jar war apk deb rpm dmg iso',
    sheet: 'xls xlsx ods csv tsv numbers',
    slides: 'ppt pptx odp key',
    doc: 'doc docx odt rtf pages epub',
    markdown: 'md markdown mdx rst adoc',
    script: 'sh bash zsh fish ps1 bat cmd command',
    font: 'ttf otf woff woff2 eot',
    key: 'pem key crt cer pub gpg asc p12 pfx csr',
    json: 'json jsonc json5 ndjson geojson',
    code: 'js mjs cjs ts tsx jsx vue svelte py rb php go rs java kt kts c h cc cpp hpp cs swift '
        + 'sql graphql gql html htm css scss sass less xml yaml yml toml ini conf cfg lua pl dart ex exs erl hs clj '
        + 'scala tf hcl prisma astro r gradle dockerfile makefile mk nix zig',
    text: 'txt log env gitignore gitattributes dockerignore editorconfig properties lock srt vtt nfo diff patch',
};
const EXT_CATEGORY = {};
Object.entries(CATEGORY_EXT).forEach(([cat, list]) => list.split(' ').forEach(ext => { EXT_CATEGORY[ext] = cat; }));
const TEXT_NAMES = /^(license|licence|readme|changelog|procfile|gemfile|rakefile|vagrantfile|config|authorized_keys|known_hosts|\.env(\..*)?|\.[\w.-]*rc|\.profile|\.bash_\w+|\.gitconfig|\.npmrc)$/i;
const CODE_NAMES = /^(dockerfile|makefile|containerfile|justfile|jenkinsfile)$/i;

/** Rótulos de tipo em pt-BR; o resto vira "Arquivo XYZ". */
const LABELS = {
    // imagens
    png: 'Imagem PNG', jpg: 'Imagem JPEG', jpeg: 'Imagem JPEG', gif: 'Imagem GIF', webp: 'Imagem WebP', svg: 'Imagem SVG',
    ico: 'Ícone', bmp: 'Imagem BMP', avif: 'Imagem AVIF', heic: 'Imagem HEIC', heif: 'Imagem HEIF', tif: 'Imagem TIFF', tiff: 'Imagem TIFF',
    // vídeo e áudio
    mp4: 'Vídeo MP4', webm: 'Vídeo WebM', mov: 'Vídeo QuickTime', mkv: 'Vídeo MKV', m4v: 'Vídeo M4V', avi: 'Vídeo AVI', ogv: 'Vídeo OGG',
    mp3: 'Áudio MP3', wav: 'Áudio WAV', ogg: 'Áudio OGG', oga: 'Áudio OGG', opus: 'Áudio Opus', m4a: 'Áudio M4A', flac: 'Áudio FLAC', aac: 'Áudio AAC',
    // documentos
    pdf: 'Documento PDF', doc: 'Documento Word', docx: 'Documento Word', odt: 'Documento ODT', rtf: 'Documento RTF', epub: 'Livro EPUB',
    xls: 'Planilha Excel', xlsx: 'Planilha Excel', ods: 'Planilha ODS', csv: 'Planilha CSV', tsv: 'Planilha TSV',
    ppt: 'Apresentação PowerPoint', pptx: 'Apresentação PowerPoint', odp: 'Apresentação ODP', key: 'Chave',
    md: 'Markdown', markdown: 'Markdown', mdx: 'MDX', rst: 'reStructuredText', txt: 'Texto', log: 'Registro (log)',
    // compactados
    zip: 'Arquivo ZIP', gz: 'Arquivo GZip', tgz: 'Arquivo TAR.GZ', tar: 'Arquivo TAR', rar: 'Arquivo RAR', '7z': 'Arquivo 7-Zip',
    bz2: 'Arquivo BZip2', xz: 'Arquivo XZ', zst: 'Arquivo Zstandard', jar: 'Pacote Java', apk: 'Pacote Android', deb: 'Pacote Debian',
    rpm: 'Pacote RPM', iso: 'Imagem de disco', dmg: 'Imagem de disco',
    // código
    js: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript', ts: 'TypeScript', tsx: 'TypeScript JSX', jsx: 'JavaScript JSX',
    py: 'Python', rb: 'Ruby', php: 'PHP', go: 'Go', rs: 'Rust', java: 'Java', kt: 'Kotlin', c: 'Código C', h: 'Cabeçalho C',
    cpp: 'C++', hpp: 'Cabeçalho C++', cs: 'C#', swift: 'Swift', sql: 'SQL', html: 'Página HTML', htm: 'Página HTML',
    css: 'Folha de estilo CSS', scss: 'SCSS', sass: 'Sass', less: 'Less', xml: 'XML', yaml: 'YAML', yml: 'YAML', toml: 'TOML',
    ini: 'Configuração INI', conf: 'Configuração', cfg: 'Configuração', env: 'Variáveis de ambiente', lua: 'Lua', vue: 'Vue', svelte: 'Svelte',
    json: 'JSON', jsonc: 'JSON', json5: 'JSON5', ndjson: 'JSON (linhas)', lock: 'Arquivo de trava', diff: 'Diferenças', patch: 'Patch',
    // scripts, fontes, chaves
    sh: 'Script Shell', bash: 'Script Bash', zsh: 'Script Zsh', fish: 'Script Fish', ps1: 'Script PowerShell', bat: 'Script em lote', cmd: 'Script em lote',
    ttf: 'Fonte TrueType', otf: 'Fonte OpenType', woff: 'Fonte WOFF', woff2: 'Fonte WOFF2',
    pem: 'Certificado PEM', crt: 'Certificado', cer: 'Certificado', pub: 'Chave pública', gpg: 'Chave GPG', asc: 'Assinatura', p12: 'Certificado PKCS#12',
};

const DOC = '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/>';
/** Ícones (traço de 24 px, no estilo Lucide). Uma categoria, um desenho. */
const ICONS = {
    folder: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
    folderLink: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/><path d="m8 16 3-3-3-3"/><path d="M2 16v-1a2 2 0 0 1 2-2h7"/>',
    code: `${DOC}<path d="m10 12.5-2 2 2 2"/><path d="m14 16.5 2-2-2-2"/>`,
    json: `${DOC}<path d="M10 12a1 1 0 0 0-1 1v1a1 1 0 0 1-1 1 1 1 0 0 1 1 1v1a1 1 0 0 0 1 1"/><path d="M14 18a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1 1 1 0 0 1-1-1v-1a1 1 0 0 0-1-1"/>`,
    markdown: `${DOC}<path d="M7 18v-5l2.5 2.5L12 13v5"/><path d="M16 13v5"/><path d="m14.5 16.5 1.5 1.5 1.5-1.5"/>`,
    text: `${DOC}<path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/>`,
    doc: `${DOC}<path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/>`,
    pdf: `${DOC}<rect x="6.5" y="12.5" width="11" height="6" rx="1.2"/><path d="M9 17v-2.5h1a.9.9 0 0 1 0 1.8H9"/><path d="M13.5 14.5v2.5"/>`,
    image: `${DOC}<circle cx="10" cy="12" r="2"/><path d="m20 17-1.1-1.1a2 2 0 0 0-2.8 0L10 22"/>`,
    audio: `${DOC}<circle cx="10" cy="17" r="2"/><path d="M12 17v-6.5l3 1"/>`,
    video: `${DOC}<path d="m10 11 5 3-5 3v-6Z"/>`,
    archive: `${DOC}<path d="M10 9V7"/><path d="M10 13v-2"/><rect x="8.5" y="13" width="3" height="4" rx="1"/>`,
    sheet: `${DOC}<path d="M8 13h8"/><path d="M8 17h8"/><path d="M12 11v8"/>`,
    slides: `${DOC}<rect x="7.5" y="11.5" width="9" height="6" rx="1"/><path d="M12 17.5v2"/>`,
    script: `${DOC}<path d="m8 16 2-2-2-2"/><path d="M12 18h4"/>`,
    font: `${DOC}<path d="m9 18 3-7 3 7"/><path d="M10.2 15.5h3.6"/>`,
    key: `${DOC}<circle cx="10" cy="16" r="2"/><path d="m11.5 14.5 4-4"/><path d="m14.5 11.5 1 1"/>`,
    unknown: DOC,
};

/** Nome da categoria para quem lê (painel de detalhes, propriedades). */
export const CATEGORY_LABEL = {
    folder: 'Pasta', code: 'Código', json: 'Dados JSON', markdown: 'Markdown', text: 'Texto', doc: 'Documento', pdf: 'PDF',
    image: 'Imagem', audio: 'Áudio', video: 'Vídeo', archive: 'Arquivo compactado', sheet: 'Planilha', slides: 'Apresentação',
    script: 'Script', font: 'Fonte', key: 'Chave ou certificado', unknown: 'Arquivo',
};

export function extOf(name) {
    const base = String(name || '');
    const dot = base.lastIndexOf('.');
    return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

/** Categoria do item: 'folder' | 'code' | ... | 'unknown'. */
export function categoryOf(entry) {
    if (!entry) return 'unknown';
    if (entry.type === 'dir') return 'folder';
    const ext = extOf(entry.name);
    if (EXT_CATEGORY[ext]) return EXT_CATEGORY[ext];
    if (CODE_NAMES.test(entry.name)) return 'code';
    if (TEXT_NAMES.test(entry.name)) return 'text';
    return 'unknown';
}

/** Rótulo do tipo em pt-BR ("Áudio OGG", "Script Shell", "Arquivo XYZ"). */
export function typeLabel(entry) {
    if (entry?.type === 'dir') return entry.link ? 'Atalho de pasta' : 'Pasta';
    const ext = extOf(entry?.name);
    if (LABELS[ext]) return LABELS[ext];
    if (CODE_NAMES.test(entry?.name || '')) return 'Código';
    if (ext) return `Arquivo ${ext.toUpperCase()}`;
    return TEXT_NAMES.test(entry?.name || '') ? 'Texto' : 'Arquivo';
}

/**
 * Ícone do item: o SVG (decorativo) e a classe de cor (ft-<categoria>, tokens em styles.css).
 * @returns {{ category: string, cls: string, svg: string }}
 */
export function fileIcon(entry, { size = 24 } = {}) {
    const category = categoryOf(entry);
    const paths = category === 'folder' && entry?.link ? ICONS.folderLink : ICONS[category] || ICONS.unknown;
    return {
        category,
        cls: `ft-${category}`,
        svg: `<svg class="ft" width="${size}" height="${size}" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${paths}</svg>`,
    };
}

/** Quanto do fim do nome fica sempre à vista: os últimos caracteres antes da extensão + a extensão. */
export function splitName(name, keep = 5) {
    const text = String(name || '');
    const dot = text.lastIndexOf('.');
    const hasExt = dot > 0 && text.length - dot <= 12;
    const stem = hasExt ? text.slice(0, dot) : text;
    const ext = hasExt ? text.slice(dot) : '';
    const tailStem = stem.length > keep + 3 ? stem.slice(-keep) : '';
    return [stem.slice(0, stem.length - tailStem.length), tailStem + ext];
}

/**
 * Corta no meio, preservando a extensão e os últimos caracteres antes dela:
 * truncateMiddle('PROMPT-MEUTERMINAL-COMPLETO.md', 20) -> 'PROMPT-MEUT…PLETO.md'
 */
export function truncateMiddle(name, maxChars) {
    const text = String(name || '');
    if (!maxChars || text.length <= maxChars) return text;
    const [, tail] = splitName(text, 5);
    const end = tail.length >= maxChars - 2 ? tail.slice(-(maxChars - 2)) : tail;
    const headLen = Math.max(1, maxChars - end.length - 1);
    return `${text.slice(0, headLen)}…${end}`;
}

/** Categorias que o visualizador mostra como mídia (anterior / próximo). */
export const MEDIA_CATEGORIES = new Set(['image', 'video', 'audio']);
/** Categorias que abrem como texto. */
export const TEXT_CATEGORIES = new Set(['code', 'json', 'markdown', 'text', 'script', 'key']);
