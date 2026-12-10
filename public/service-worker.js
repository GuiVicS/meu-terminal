/**
 * service-worker.js
 * Rede primeiro, sempre. O app (HTML/JS/CSS) vem do servidor a cada carregamento; o cache só
 * serve quando não há conexão. Assim um deploy nunca mistura versões e nenhum arquivo velho
 * fica preso no aparelho (era a causa da tela em branco: o worker antigo servia um index.js
 * de semanas atrás e só o Ctrl+Shift+R funcionava).
 *
 * - Um cache só, com a versão no nome (service-worker.js?v=<versão>). Ao ativar, apaga todos
 *   os outros, inclusive os do worker antigo (MEUTERMINAL_CACHE_V*).
 * - Se o aparelho tinha o worker antigo, as janelas abertas recarregam uma vez sozinhas.
 * - Páginas (navegação), API, /admin e rotas com login próprio nunca vão para o cache.
 */
const VERSION = new URL(self.location.href).searchParams.get('v') || 'dev';
const CACHE_PREFIX = 'MT_RUNTIME_';
const CACHE_NAME = `${CACHE_PREFIX}${VERSION}`;
const LEGACY_PREFIX = 'MEUTERMINAL_CACHE_';
const SCOPE_PATH = new URL(self.registration.scope).pathname;

// Prefixos (relativos ao escopo) que nunca passam pelo cache
const NEVER_CACHE = ['api/', 'admin', 'mcp', 'hooks/', 'preview/', 'dl/', 'up/', 'oauth', 'login', 'logout',
    'auth-mode', 'pin-length', 'verify-pin', 'config.js', 'service-worker.js', 'asset-manifest.json', 'files/', 'notes-files/'];
const CACHEABLE = /\.(?:js|mjs|css|woff2?|ttf|png|jpe?g|webp|gif|svg|ico|webmanifest|json)$/i;

self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('activate', event => {
    event.waitUntil((async () => {
        const names = await caches.keys();
        const hadLegacy = names.some(n => n.startsWith(LEGACY_PREFIX));
        await Promise.all(names.filter(n => n !== CACHE_NAME).map(n => caches.delete(n)));
        await self.clients.claim();
        // Quem estava com o worker antigo pode estar numa tela em branco: recarrega uma vez
        if (hadLegacy) {
            const windows = await self.clients.matchAll({ type: 'window' });
            await Promise.all(windows.map(w => w.navigate(w.url).catch(() => {})));
        }
    })());
});

function cacheable(request, url) {
    if (request.method !== 'GET' || url.origin !== self.location.origin) return false;
    if (request.mode === 'navigate' || !url.pathname.startsWith(SCOPE_PATH)) return false;
    const rel = url.pathname.slice(SCOPE_PATH.length);
    if (NEVER_CACHE.some(p => rel.startsWith(p))) return false;
    return CACHEABLE.test(url.pathname);
}

self.addEventListener('fetch', event => {
    const { request } = event;
    const url = new URL(request.url);
    if (!cacheable(request, url)) return; // o navegador busca direto, como sem worker
    event.respondWith((async () => {
        try {
            // Código do app: sempre confere com o servidor (304 barato), mesmo que um CDN tenha
            // mandado max-age; fontes e imagens podem vir do cache HTTP
            const code = /\.(?:js|mjs|css|json|webmanifest)$/i.test(url.pathname);
            const response = await fetch(request, code ? { cache: 'no-cache' } : undefined);
            if (response.ok && response.type === 'basic') {
                const copy = response.clone();
                caches.open(CACHE_NAME).then(c => c.put(request, copy)).catch(() => {});
            }
            return response;
        } catch (error) {
            const cached = await caches.match(request, { cacheName: CACHE_NAME });
            if (cached) return cached;
            throw error;
        }
    })());
});

// Compatibilidade: páginas antigas ainda perguntam a versão
self.addEventListener('message', event => {
    const type = event.data && event.data.type;
    if (type === 'SKIP_WAITING') self.skipWaiting();
    if (event.ports && event.ports[0]) event.ports[0].postMessage({ type: 'CACHE_VERSION_INFO', currentVersion: VERSION, cacheName: CACHE_NAME });
});

// ---------- Push notifications (agents' MCP notify, with sound) ----------
self.addEventListener('push', event => {
    let data = {};
    try {
        data = event.data ? event.data.json() : {};
    } catch {
        data = { body: event.data ? event.data.text() : '' };
    }
    const title = data.title || 'MeuTerminal';
    const scope = self.registration.scope;
    event.waitUntil((async () => {
        // App open and visible: it already shows the notice with its own chime (unless the push
        // asks to always be shown, e.g. a Claude bridge approval with its Aprovar/Recusar buttons)
        const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        if (!data.always && windows.some(w => w.visibilityState === 'visible')) return;
        await self.registration.showNotification(title, {
            body: data.body || '',
            icon: new URL('assets/icon-192.png', scope).href,
            badge: new URL('assets/icon-192.png', scope).href,
            tag: data.tag || undefined,
            renotify: true,
            silent: data.sound === false,
            vibrate: data.sound === false ? undefined : [200, 100, 200],
            data: { url: data.url || scope, approvalId: data.approvalId || null },
            ...(Array.isArray(data.actions) ? { actions: data.actions, requireInteraction: true } : {}),
        });
    })());
});

self.addEventListener('notificationclick', event => {
    event.notification.close();
    const target = (event.notification.data && event.notification.data.url) || self.registration.scope;
    const approvalId = event.notification.data && event.notification.data.approvalId;
    // Claude bridge: "Aprovar"/"Recusar" answer right from the notification (logged-in device).
    // If that fails (session expired...), fall through to opening the page with the pending list.
    if (approvalId && (event.action === 'approve' || event.action === 'reject')) {
        event.waitUntil((async () => {
            try {
                const res = await fetch(new URL(`api/remote/approvals/${encodeURIComponent(approvalId)}`, self.registration.scope), {
                    method: 'POST',
                    credentials: 'same-origin',
                    redirect: 'manual',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ approve: event.action === 'approve' }),
                });
                if (res.ok) return;
            } catch { /* open the page below */ }
            await self.clients.openWindow(target);
        })());
        return;
    }
    event.waitUntil((async () => {
        const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        const open = windows.find(w => w.url.startsWith(self.registration.scope));
        if (open) {
            // App already running: tell it where the push leads (e.g. ?tab=<agent tab>) instead of
            // reloading it - index.js switches to that tab
            open.postMessage({ type: 'notification-click', url: target });
            return open.focus();
        }
        return self.clients.openWindow(target);
    })());
});