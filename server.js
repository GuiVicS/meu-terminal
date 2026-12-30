require('dotenv').config();
const express = require('express');
const session = require('express-session');
const crypto = require('crypto');
const path = require('path');
const cookieParser = require('cookie-parser');
const cors = require('cors');
const { WebSocketServer } = require('ws');
const http = require('http');
const os = require('os');
const fs = require('fs');
const { generatePWAManifest, generateNotesManifest } = require("./scripts/pwa-manifest-generator");
const { originValidationMiddleware, getCorsOptions, validateOrigin } = require('./scripts/cors');
const { TotpVerifier } = require('./scripts/totp');
const { Integrations } = require('./scripts/integrations');
const { HtmlPreview, SANDBOX: HTML_SANDBOX, HTML_RE, withExternalLinks } = require('./scripts/html-preview');
const { safeEqual, verifyPin, createTokenSigner, AttemptLimiter, isSameOrigin: isSameOriginWith, isPublicPath } = require('./scripts/auth');
const { childEnv } = require('./scripts/child-env');
const SessionStore = require('./scripts/session-store');
const SessionManager = require('./scripts/session-manager');
const CommandStore = require('./scripts/command-store');
const NotesStore = require('./scripts/notes-store');
const NotesAttachments = require('./scripts/notes-attachments');
const BackupStore = require('./scripts/backup-store');
const BackupRunner = require('./scripts/backup-runner');
const WebhookStore = require('./scripts/webhook-store');
const WebhookRunner = require('./scripts/webhook-runner');
const webhookPresets = require('./scripts/webhook-presets');
const { resolveInputs } = require('./scripts/webhook-inputs');
const { verifyHmacSignature } = require('./scripts/webhook-crypto');
const { BrowserManager, listPorts, normalizeUrl } = require('./scripts/browser-manager');
const { createMcpHandler, createMcpTools, mcpToken } = require('./scripts/mcp-server');
const { registerRemote, REMOTE_PUBLIC_PATHS, REMOTE_CROSS_ORIGIN_PATHS } = require('./routes/remote');
const { FileManager, FileError } = require('./scripts/file-manager');
const { LiveServers } = require('./scripts/live-server');
const { PushNotifier } = require('./scripts/push');
const { WhatsAppBot } = require('./scripts/whatsapp/bot');
const { AiApiStore } = require('./scripts/ai-api/store');
const { registerAiApi } = require('./scripts/ai-api/routes');
const QRCode = require('qrcode');
const AgentStore = require('./scripts/agents/agent-store');
const { AgentGateway, GatewayError } = require('./scripts/agents/gateway');
const { AgentLauncher } = require('./scripts/agents/launch');
const { writeShims, writeRcFile } = require('./scripts/agents/shims');
const { execFile } = require('child_process');
const { Addons, SERVICES } = require('./scripts/addons');
const { deleteConversation, canDelete: canDeleteConversation, startedInTerminal, hasConversationFile } = require('./scripts/agents/history-files');
const { detectAgents, searchDirs, which } = require('./scripts/agents/detect');
const { ClaudeAccounts } = require('./scripts/claude-accounts');
const { CodexAccounts, OpenCodeAccounts, AgyAccounts } = require('./scripts/agent-accounts');
const { listOpenCodeModels } = require('./scripts/opencode-login');
const { readTranscript, listOnDisk, transcriptStamp } = require('./scripts/agents/transcript');
const { turnRange, compactEvents, sideSummary, STATE_ONLY } = require('./scripts/agents/history');
const conversationLock = require('./scripts/agents/conversation-lock');
const { ServiceManager, ROUTES, DEFAULT_ROUTE, RouteError, routeEnv, normalizeRoute } = require('./scripts/addon-services');
const { OmniRouteBridge, ClaudeMemBridge, HeadroomBridge, BridgeError, DEFAULT_ON } = require('./scripts/addon-bridges');

const app = express();
const server = http.createServer(app);

const PORT = process.env.PORT || 3000;
const DEBUG = process.env.DEBUG === 'TRUE';
const NODE_ENV = process.env.NODE_ENV || 'production';
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;
const DEMO_MODE = process.env.DEMO_MODE === 'true';
const SITE_TITLE = DEMO_MODE ? `${process.env.SITE_TITLE || 'MeuTerminal'} (DEMO)` : (process.env.SITE_TITLE || 'MeuTerminal');
const APP_VERSION = require('./package.json').version;
const PUBLIC_DIR = path.join(__dirname, 'public');
// node-pty is a native module: only load it when a real shell is needed, so demo mode
// runs on machines without a C++ toolchain
const ptyModule = DEMO_MODE ? require('./scripts/demo/terminal') : require('node-pty');
const ASSETS_DIR = path.join(PUBLIC_DIR, 'assets');
const CACHE_NAME = `MEUTERMINAL_CACHE_V${APP_VERSION}`;
// SQLite file with the sessions (tabs). Mount its folder as a volume to keep it across deploys.
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'meuterminal.db');
// Agent UI: "claude", "codex", "opencode" shims put first on the shells' PATH (bash only)
const AGENT_UI_ENABLED = !DEMO_MODE && process.platform !== 'win32' && process.env.AGENT_UI !== 'off';
const AGENT_SHIM_DIR = path.join(path.dirname(DB_PATH), 'agent-bin');
const SHELL = process.env.SHELL || (os.platform() === 'win32' ? 'powershell.exe' : 'bash');
const HOME_DIR = DEMO_MODE ? '/home/demo' : (process.env.HOME || os.homedir());

generatePWAManifest(SITE_TITLE);
generateNotesManifest(SITE_TITLE);

function debugLog(...args) {
    if (DEBUG) {
        console.log('[DEBUG]', ...args);
    }
}

// Base URL configuration
const BASE_PATH = (() => {
    if (!BASE_URL) {
        debugLog('No BASE_URL set, using empty base path');
        return '';
    }
    try {
        const url = new URL(BASE_URL);
        const path = url.pathname.replace(/\/$/, ''); // Remove trailing slash
        debugLog('Base URL Configuration:', {
            originalUrl: BASE_URL,
            extractedPath: path,
            protocol: url.protocol,
            hostname: url.hostname
        });
        return path;
    } catch {
        // If BASE_URL is just a path (e.g. /app)
        const path = BASE_URL.replace(/\/$/, '');
        debugLog('Using direct path as BASE_URL:', path);
        return path;
    }
})();

// Get the project name from package.json to use for the PIN environment variable
const projectName = require('./package.json').name.toUpperCase().replace(/-/g, '_');

// Email + password login (preferred). When both are set they replace the PIN.
const AUTH_EMAIL = (process.env.AUTH_EMAIL || '').trim().toLowerCase();
const AUTH_PASSWORD = process.env.AUTH_PASSWORD || '';
const isEmailAuth = AUTH_EMAIL !== '' && AUTH_PASSWORD !== '';
const AUTH_COOKIE = `${projectName}_AUTH`;

// Optional two-factor login (TOTP authenticator app). Only active with email login.
// An invalid secret stops the server instead of silently turning 2FA off.
const TOTP_SECRET = (process.env.AUTH_TOTP_SECRET || '').trim();
const totp = isEmailAuth && TOTP_SECRET ? new TotpVerifier(TOTP_SECRET) : null;
if (TOTP_SECRET && !isEmailAuth) {
    console.warn('AUTH_TOTP_SECRET ignorado: a verificação em duas etapas exige AUTH_EMAIL e AUTH_PASSWORD.');
}

// Legacy PIN login, only used when email login is not configured
const PIN = isEmailAuth ? '' : process.env[`${projectName}_PIN`];
const isPinRequired = !!(PIN && PIN.trim() !== '');
const AUTH_MODE = isEmailAuth ? 'email' : (isPinRequired ? 'pin' : 'none');
const isAuthRequired = AUTH_MODE !== 'none';

// No login at all is only allowed on purpose: a terminal open to anyone who finds the address
// is root on the machine. Demo mode has nothing to protect.
if (!isAuthRequired && !DEMO_MODE && process.env.ALLOW_NO_LOGIN !== 'true') {
    console.error('Nenhum login configurado. Defina AUTH_EMAIL e AUTH_PASSWORD (recomendado) ou '
        + `${projectName}_PIN. Para rodar sem login de propósito (ex.: só na sua máquina), use ALLOW_NO_LOGIN=true.`);
    process.exit(1);
}

// Claude bridge (routes/remote.js, docs/PLANO-MCP-REMOTO.md): claude.ai drives this server through
// /mcp/remote. Off by default, and only with email + password (its consent page asks for them).
const REMOTE_MCP_REQUESTED = process.env.REMOTE_MCP_ENABLED === 'true';
const REMOTE_MCP_ENABLED = REMOTE_MCP_REQUESTED && AUTH_MODE === 'email' && !DEMO_MODE;
const REMOTE_MCP_DISABLED_REASON = !REMOTE_MCP_REQUESTED ? 'REMOTE_MCP_ENABLED não está como true.'
    : DEMO_MODE ? 'Indisponível no modo demonstração.'
    : 'A ponte exige login com email e senha (AUTH_EMAIL e AUTH_PASSWORD); com PIN ou sem login ela não liga.';
if (REMOTE_MCP_REQUESTED && !REMOTE_MCP_ENABLED) console.warn(`Ponte com o Claude não ligada: ${REMOTE_MCP_DISABLED_REASON}`);

// Log which protection is enabled
if (isEmailAuth) {
    debugLog('Email/password login is enabled for:', AUTH_EMAIL, totp ? '(with 2FA)' : '');
} else if (isPinRequired) {
    debugLog('PIN protection is enabled, PIN length:', PIN.length);
} else {
    debugLog('Authentication is disabled');
}

// ---- Email login tokens (scripts/auth.js) ----
// Signed expiry, never the password; changing the password or 2FA in .env logs everyone out.
const tokens = createTokenSigner({ email: AUTH_EMAIL, password: AUTH_PASSWORD, totpSecret: totp ? TOTP_SECRET : '' });
const MAX_SESSION_AGE = (process.env.MAX_SESSION_AGE || 24) * 60 * 60 * 1000; // default 24 hours

function createAuthToken() {
    return tokens.create(MAX_SESSION_AGE);
}

function verifyAuthToken(token) {
    return isEmailAuth && tokens.verify(token);
}

/** True if the request/handshake carries valid credentials for the active auth mode. */
function hasValidAuthCookie(cookies) {
    if (AUTH_MODE === 'email') return verifyAuthToken(cookies[AUTH_COOKIE]);
    if (AUTH_MODE === 'pin') return verifyPin(PIN, cookies[`${projectName}_PIN`]);
    return true;
}

// Brute force protection
const MAX_ATTEMPTS = 5;
const LOCKOUT_TIME = (process.env.LOCKOUT_TIME || 15) * 60 * 1000; // default 15 minutes in milliseconds
const loginLimiter = new AttemptLimiter({ max: MAX_ATTEMPTS, lockoutMs: LOCKOUT_TIME });

// ---- Step-up re-authentication ----
// A handful of actions (creating a webhook, editing its script, issuing a token - see
// docs/PLANO-WEBHOOKS.md section 3.6.2) ask for the password/PIN again even from an already
// logged-in session, so a device left unlocked isn't enough to do them. POST /api/reauth (below,
// next to /verify-pin) checks the credential for whichever AUTH_MODE is active and stamps
// req.session.reauthAt; requireReauth() here is what the sensitive routes check.
const REAUTH_MAX_AGE = 5 * 60 * 1000; // how long a step-up check is good for
function hasRecentReauth(req) {
    return !isAuthRequired || (!!req.session.reauthAt && Date.now() - req.session.reauthAt < REAUTH_MAX_AGE);
}
function requireReauth(req, res) {
    if (hasRecentReauth(req)) return true;
    res.status(401).json({ error: 'reauth_necessario' });
    return false;
}

// Security middleware
app.set('trust proxy', 1);
app.disable('x-powered-by');
// Headers de segurança em toda resposta. Sem CSP completa (o app usa estilos e scripts inline),
// mas nenhuma página pode ser embutida por outro site (clickjacking num terminal com root).
app.use((req, res, next) => {
    res.set({
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'SAMEORIGIN',
        'Content-Security-Policy': "frame-ancestors 'self'",
        'Referrer-Policy': 'same-origin',
        'Permissions-Policy': 'camera=(), geolocation=(), payment=(), usb=(), microphone=(self), clipboard-read=(self), clipboard-write=(self)',
        'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
    });
    if (req.secure) res.set('Strict-Transport-Security', 'max-age=15552000');
    next();
});
app.use(cors(getCorsOptions(BASE_URL)));
// File editor saves text through JSON (5 MB); agent prompts carry base64 images (up to 40 MB)
const jsonSmall = express.json({ limit: '5mb' });
const jsonAgentPrompt = express.json({ limit: '40mb' });
// API da IA (/v1, compatível com OpenAI/Anthropic): conversas longas, e erro de JSON no formato da API
const jsonAiApi = express.json({ limit: '20mb' });
// Public webhook triggers (section 3.6.6 of the plan): capped at 64 KB, and the exact raw bytes
// are kept on req.rawBody - needed to verify an HMAC signature (phase 5), which is computed over
// the body as sent, not a re-serialization of the parsed JSON.
const captureRawBody = (req, res, buf) => { req.rawBody = buf; };
const jsonWebhook = express.json({ limit: '64kb', verify: captureRawBody });
const urlencodedWebhook = express.urlencoded({ extended: false, limit: '64kb', verify: captureRawBody });
const HOOK_PATH_RE = /\/hooks\/[^/]+$/;
// OAuth endpoints of the Claude bridge: clients send application/x-www-form-urlencoded (RFC 6749)
const OAUTH_FORM_RE = /\/oauth\/(token|revoke|register)$/;
const urlencodedOAuth = express.urlencoded({ extended: false, limit: '16kb' });
app.use((req, res, next) => {
    if (req.method === 'POST' && OAUTH_FORM_RE.test(req.path) && String(req.headers['content-type'] || '').includes('urlencoded')) {
        return urlencodedOAuth(req, res, next);
    }
    if (/\/api\/agent-sessions\/[^/]+\/prompt$/.test(req.path)) return jsonAgentPrompt(req, res, next);
    if (req.path.startsWith(BASE_PATH + '/v1/')) {
        return jsonAiApi(req, res, err => {
            if (!err) return next();
            const status = err.status === 413 ? 413 : 400;
            res.status(status).json({ error: { message: status === 413 ? 'Corpo grande demais (máx. 20 MB).' : 'JSON inválido no corpo.', type: 'invalid_request_error', param: null, code: null } });
        });
    }
    if (req.method === 'POST' && HOOK_PATH_RE.test(req.path)) {
        const parser = String(req.headers['content-type'] || '').includes('urlencoded') ? urlencodedWebhook : jsonWebhook;
        return parser(req, res, err => {
            if (!err) return next();
            res.status(400).json({ error: 'corpo_invalido' });
        });
    }
    return jsonSmall(req, res, next);
});
app.use(cookieParser());

// Session configuration with secure settings
app.use(session({
    secret: crypto.randomBytes(32).toString('hex'),
    resave: false,
    saveUninitialized: false,
    cookie: {
        secure: (BASE_URL.startsWith('https') && NODE_ENV === 'production'),
        httpOnly: true,
        sameSite: 'strict',
        maxAge: MAX_SESSION_AGE
    }
}));

// Authentication middleware
const authMiddleware = (req, res, next) => {
    debugLog('Auth check for path:', req.path, 'Method:', req.method);
    
    // No login configured: bypass authentication completely
    if (!isAuthRequired) {
        debugLog('Auth bypassed - No login configured');
        req.session.authenticated = true; // Set session as authenticated
        return next();
    }

    // First check if user is authenticated via session
    if (req.session.authenticated) {
        debugLog('Auth successful - Valid session found');
        return next();
    }

    // If not authenticated via session, check the auth cookie (token or PIN)
    if (hasValidAuthCookie(req.cookies)) {
        debugLog('Auth successful - Valid auth cookie found, restoring session');
        req.session.authenticated = true;
        return next();
    }

    // No valid session or PIN cookie found
    debugLog('Auth failed - No valid session or PIN cookie, redirecting to login');
    return res.redirect(BASE_PATH + '/login');
};

// ---------- Cross-site protection (CSRF / cross-site WebSocket) ----------
// Independent of ALLOWED_ORIGINS (often "*"): anything that changes state, and every
// WebSocket, must come from this app's own pages. Browsers always send Origin on those
// requests; calls without it (curl, agents on the server) are not browser attacks.
// Needed because "same-site" is wider than "same-origin": other apps under the same
// domain (e.g. *.easypanel.host, other subdomains) would otherwise get the login cookie.
const EXTRA_ORIGINS = new Set((process.env.ALLOWED_ORIGINS || '').split(',').map(o => o.trim())
    .filter(o => o && o !== '*').map(o => { try { return new URL(o).origin; } catch { return null; } }).filter(Boolean));
const isSameOrigin = req => isSameOriginWith(req, EXTRA_ORIGINS);
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// Global middleware for origin validation and authentication
app.use(BASE_PATH, (req, res, next) => {
    // /mcp and /api/agent-launch: server-local + token (and /mcp refuses any Origin)
    const remoteCrossOrigin = REMOTE_MCP_ENABLED && REMOTE_CROSS_ORIGIN_PATHS.includes(req.path); // own credentials, no cookies
    if (!SAFE_METHODS.has(req.method) && req.path !== '/mcp' && req.path !== '/api/agent-launch' && !req.path.startsWith('/hooks/')
        && !req.path.startsWith('/v1/') // API da IA: só a chave, chamada de outros servidores
        && !remoteCrossOrigin && !isSameOrigin(req)) {
        console.warn('Blocked cross-site request:', req.method, req.path, 'from', req.headers.origin);
        return res.status(403).json({ error: 'Origem não permitida.' });
    }

    // Paths that skip the login: exact match, or prefix only for entries ending in "/"
    const publicPaths = [
        '/login',
        '/login/pair', // the phone redeeming a QR code (rate-limited like the login)
        '/auth-mode',
        '/login.js',
        '/pin-length',
        '/verify-pin',
        '/config.js',
        '/assets/',
        '/fonts/',
        '/styles.css',
        '/manifest.json',
        '/notas/manifest.json',
        // The browser fetches the worker script on its own to check for updates; if that
        // hits the login redirect the update fails silently and the PWA stays on old code.
        '/service-worker.js',
        // HTML shown in the chat viewer: its own check (temporary token, scripts/html-preview.js)
        '/preview/',
        // Agents' MCP endpoint: has its own check (local only + bearer token)
        '/mcp',
        // Public webhook triggers: own check (bearer token or HMAC signature), not the app login
        '/hooks/',
        '/v1/', // API da IA (scripts/ai-api): autenticada pela própria chave
        // Claude bridge (only while on): OAuth endpoints, /mcp/remote (OAuth token), /dl/ links
        ...(REMOTE_MCP_ENABLED ? REMOTE_PUBLIC_PATHS : []),
    ];

    // Check if the current path matches any of the public paths
    if (isPublicPath(req.path, publicPaths)) {
        return next();
    }
    // Agent shims (terminal "usar o modo UI?"): own check like /mcp (local + bearer token).
    // Exact match only: /api/agent-launch/answer comes from the app and needs the login.
    if (req.path === '/api/agent-launch') {
        return next();
    }

    // For all other paths, apply both origin validation and auth middleware
    originValidationMiddleware(req, res, () => {
        authMiddleware(req, res, next);
    });
});

// Routes start here...
// Páginas do app (com login): nunca guardadas por CDN, proxy ou navegador
const noStore = { headers: { 'Cache-Control': 'private, no-store' } };
app.get(BASE_PATH + '/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'), noStore);
});

// Step-by-step guide: turning on the authenticator app (2FA)
app.get(BASE_PATH + '/guia', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'guia.html'));
});

// Admin page (settings as a full page instead of the popup; opens in its own tab).
// Not in publicPaths, so it goes through the same login as everything else.
app.get(BASE_PATH + '/admin', (req, res) => {
    // A página antiga saiu: links salvos (/admin#secao; o navegador mantém o #) abrem a tela nova
    res.redirect(302, BASE_PATH + '/?config');
});

// Standalone notes-only app: its own page, its own installable PWA (manifest.json below, own icon),
// same login and the exact same notes as the main app's Anotações tab - just without the rest of
// MeuTerminal around it. Behind the normal login, like /admin; the page itself checks
// notesAvailable (via config.js) and explains when it's off, same as every other optional feature.
// Registered here (before express.static below) because public/notas/ is a real directory - static
// would otherwise 301-redirect /notas to /notas/ on its own before this ever ran.
app.get(BASE_PATH + '/notas', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'notas', 'index.html'), noStore);
});
app.get(BASE_PATH + '/notas/manifest.json', (req, res) => {
    res.sendFile(path.join(ASSETS_DIR, 'notes-manifest.json'), { headers: { 'Cache-Control': 'no-cache' } });
});

// Serve config.js for frontend
app.get(BASE_PATH + '/config.js', (req, res) => {
    debugLog('Serving config.js with basePath:', BASE_PATH);
    const appConfig = {
        basePath: BASE_PATH,
        debug: DEBUG,
        siteTitle: SITE_TITLE,
        isPinRequired: isAuthRequired, // kept name: "a login is required" (shows logout)
        authMode: AUTH_MODE,
        isDemoMode: DEMO_MODE,
        browserAvailable: browsers.available, // Chromium installed: browser tabs enabled
        filesAvailable: FILES_ENABLED, // file manager tabs
        notesAvailable: NOTES_ENABLED, // notes tabs
        webhooksAvailable: WEBHOOKS_ENABLED, // /admin/webhooks
        viewerLibs, // visualizador universal: onde estão pdf.js, SheetJS e docx-preview
        hljsVersion: HLJS_VERSION, // syntax highlighting in the agent chat (vendor/hljs/<version>/)
        version: APP_VERSION,
        cacheName: CACHE_NAME,
        // Bolinha do rodapé da lista de conversas: só para quem já entrou
        userInitials: AUTH_EMAIL && (req.session?.authenticated || hasValidAuthCookie(req.cookies))
            ? AUTH_EMAIL.split('@')[0].replace(/[^a-z]/g, '').slice(0, 2).toUpperCase() : null,
    }

    // Never cached by proxies/CDNs (Cloudflare): it says which version and features are on
    res.set('Cache-Control', 'no-store');
    res.type('application/javascript').send(`
        window.appConfig = ${JSON.stringify(appConfig)};
    `);
});

// App code (html/js/css/json) must be revalidated on every load, or a CDN in front of the
// app keeps serving the previous version after a deploy. Fonts and images can be cached.
const revalidateAppCode = res => {
    if (/\.(html|js|mjs|css|json|webmanifest)$/i.test(res.req.path)) res.set('Cache-Control', 'no-cache');
};

// Serve static files for public assets
app.use(BASE_PATH + '/', express.static(path.join(PUBLIC_DIR), { setHeaders: revalidateAppCode }));
app.get(BASE_PATH + "/manifest.json", (req, res) => {
    res.sendFile(path.join(ASSETS_DIR, "manifest.json"), { headers: { "Cache-Control": "no-cache" } });
});
// Serve font files
app.use('/fonts', express.static(path.join(PUBLIC_DIR, 'fonts')));
app.use('/node_modules/@xterm/', express.static(
    path.join(__dirname, 'node_modules/@xterm/')
));
// Syntax highlighting for code in the agent chat (ES modules, loaded on demand per language).
// The version is in the URL, so the files can be cached for good.
const HLJS_VERSION = require('@highlightjs/cdn-assets/package.json').version;
app.use(`${BASE_PATH}/vendor/hljs/${HLJS_VERSION}/`, express.static(
    path.join(__dirname, 'node_modules/@highlightjs/cdn-assets/es/'),
    { immutable: true, maxAge: '365d' },
));
// Visualizador universal (public/viewer): leitores de PDF, planilha e Word, baixados só quando um
// arquivo desses é aberto. Versão no endereço: cache para sempre.
const VIEWER_LIBS = {
    pdfjs: ['pdfjs-dist', 'build'],
    xlsx: ['xlsx', 'dist'],
    docx: ['docx-preview', 'dist'],
    jszip: ['jszip', 'dist'],
};
const viewerLibs = {};
for (const [name, [pkg, dir]] of Object.entries(VIEWER_LIBS)) {
    const version = JSON.parse(fs.readFileSync(path.join(__dirname, 'node_modules', pkg, 'package.json'), 'utf8')).version;
    viewerLibs[name] = `${BASE_PATH}/vendor/${name}/${version}`;
    app.use(`${viewerLibs[name]}/`, express.static(path.join(__dirname, 'node_modules', pkg, dir), { immutable: true, maxAge: '365d' }));
}

// Routes
app.get(BASE_PATH + '/login', (req, res) => {
    // No login configured
    if (!isAuthRequired) {
        return res.redirect(BASE_PATH + '/');
    }

    // Already authenticated (session or valid cookie)
    if (req.session.authenticated || hasValidAuthCookie(req.cookies)) {
        return res.redirect(BASE_PATH + '/');
    }

    res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

// Tells the login page which form to show
app.get(BASE_PATH + '/auth-mode', (req, res) => {
    res.json({ mode: AUTH_MODE, twoFactor: !!totp });
});

// Email + password login
app.post(BASE_PATH + '/login', (req, res) => {
    if (AUTH_MODE !== 'email') {
        return res.status(404).json({ error: 'Email login is not enabled' });
    }

    const ip = req.ip;
    if (loginLimiter.isLockedOut(ip)) {
        return res.status(429).json({
            error: `Muitas tentativas. Tente novamente em ${loginLimiter.minutesLeft(ip)} minuto(s).`
        });
    }

    const { email, password, code } = req.body || {};
    if (typeof email !== 'string' || typeof password !== 'string') {
        return res.status(400).json({ error: 'Informe email e senha.' });
    }

    // Always compare both fields (no early exit) so timing doesn't reveal which one was wrong
    const emailOk = safeEqual(email.trim().toLowerCase(), AUTH_EMAIL);
    const passwordOk = safeEqual(password, AUTH_PASSWORD);

    setTimeout(() => {
        if (emailOk && passwordOk && totp) {
            // Second step: the authenticator code. Asking for it isn't a failed attempt;
            // a wrong code is (counts toward the lockout like a wrong password).
            if (typeof code !== 'string' || !code.trim()) {
                return res.status(401).json({ needCode: true });
            }
            if (!totp.verify(code)) {
                debugLog('2FA code rejected');
                loginLimiter.record(ip);
                const left = loginLimiter.attemptsLeft(ip);
                return res.status(401).json({ needCode: true, error: 'Código inválido ou já usado.', attemptsLeft: left });
            }
        }
        if (emailOk && passwordOk) {
            debugLog('Email login successful');
            loginLimiter.reset(ip);
            req.session.authenticated = true;
            res.cookie(AUTH_COOKIE, createAuthToken(), {
                httpOnly: true,
                secure: req.secure || (BASE_URL.startsWith('https') && NODE_ENV === 'production'),
                sameSite: 'strict',
                maxAge: MAX_SESSION_AGE
            });
            return res.json({ success: true, redirect: BASE_PATH + '/' });
        }

        debugLog('Email login failed');
        loginLimiter.record(ip);
        const attemptsLeft = loginLimiter.attemptsLeft(ip);
        res.status(401).json({ error: 'Email ou senha incorretos.', attemptsLeft });
    }, crypto.randomInt(50, 150));
});

// ---------- Pairing another device by QR code ----------
// A logged-in device shows a QR code; the phone scans it and is logged in without typing
// the password. Codes are random, single-use and expire in 2 minutes. 2FA isn't asked
// again: the device that created the code already passed it.
const PAIR_TTL_MS = 2 * 60 * 1000;
const pairCodes = new Map(); // code -> expiresAt

function cookieOptions(req) {
    return {
        httpOnly: true,
        secure: req.secure || (BASE_URL.startsWith('https') && NODE_ENV === 'production'),
        sameSite: 'strict',
        maxAge: MAX_SESSION_AGE,
    };
}

/** Logs this browser in (same cookie as a password login). */
function grantLogin(req, res) {
    req.session.authenticated = true;
    if (AUTH_MODE === 'email') res.cookie(AUTH_COOKIE, createAuthToken(), cookieOptions(req));
    else if (PIN) res.cookie(`${projectName}_PIN`, PIN, cookieOptions(req));
}

app.post(BASE_PATH + '/api/pair', async (req, res) => {
    if (!isAuthRequired) return res.status(400).json({ error: 'Sem login configurado: o app já abre direto.' });
    const now = Date.now();
    pairCodes.forEach((expiresAt, code) => { if (expiresAt < now) pairCodes.delete(code); });
    if (pairCodes.size > 20) return res.status(429).json({ error: 'Códigos demais ativos. Espere 2 minutos.' });
    const code = crypto.randomBytes(24).toString('base64url');
    pairCodes.set(code, now + PAIR_TTL_MS);
    // The address this device is using (the phone must reach the same one)
    const base = (req.headers.origin && isSameOrigin(req) ? req.headers.origin : BASE_URL).replace(/\/+$/, '');
    const url = `${base}${BASE_PATH}/login?pair=${code}`;
    const svg = await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    res.json({ url, svg, expiresIn: PAIR_TTL_MS / 1000 });
});

// The phone that scanned the QR code redeems it (public route, rate-limited like the login)
app.post(BASE_PATH + '/login/pair', (req, res) => {
    const ip = req.ip;
    if (loginLimiter.isLockedOut(ip)) return res.status(429).json({ error: 'Muitas tentativas. Tente mais tarde.' });
    const code = String((req.body || {}).code || '');
    const expiresAt = pairCodes.get(code);
    if (!expiresAt || expiresAt < Date.now()) {
        loginLimiter.record(ip);
        return res.status(401).json({ error: 'Código inválido ou expirado. Gere um novo QR code.' });
    }
    pairCodes.delete(code); // single use
    loginLimiter.reset(ip);
    grantLogin(req, res);
    debugLog('Device paired by QR code');
    res.json({ success: true, redirect: BASE_PATH + '/' });
});

app.get(BASE_PATH + '/pin-length', (req, res) => {
    // If no PIN is set, return 0 length
    if (!PIN || PIN.trim() === '') {
        return res.json({ length: 0 });
    }
    res.json({ length: PIN.length });
});

app.post(BASE_PATH + '/verify-pin', (req, res) => {
    debugLog('PIN verification attempt from IP:', req.ip);

    // Email login replaces the PIN: this route must never authenticate in that mode
    if (AUTH_MODE === 'email') {
        return res.status(404).json({ error: 'PIN login is not enabled' });
    }

    // If no PIN is set, authentication is successful
    if (!PIN || PIN.trim() === '') {
        debugLog('PIN verification bypassed - No PIN configured');
        req.session.authenticated = true;
        return res.status(200).json({ success: true });
    }

    const ip = req.ip;
    
    // Check if IP is locked out
    if (loginLimiter.isLockedOut(ip)) {
        debugLog('PIN verification blocked - IP is locked out:', ip);
        return res.status(429).json({ 
            error: `Too many attempts. Please try again in ${loginLimiter.minutesLeft(ip)} minutes.`
        });
    }

    const { pin } = req.body;
    
    if (!pin || typeof pin !== 'string') {
        debugLog('PIN verification failed - Invalid PIN format');
        return res.status(400).json({ error: 'Invalid PIN format' });
    }

    // Verify PIN first
    const isPinValid = verifyPin(PIN, pin);
    
    if (isPinValid) {
        debugLog('PIN verification successful');
        // Reset attempts on successful login
        loginLimiter.reset(ip);
        
        // Set authentication in session immediately
        req.session.authenticated = true;
        
        // Set secure cookie
        res.cookie(`${projectName}_PIN`, pin, {
            httpOnly: true,
            secure: req.secure || (BASE_URL.startsWith('https') && NODE_ENV === 'production'),
            sameSite: 'strict',
            maxAge: MAX_SESSION_AGE
        });
        
        // Add artificial delay before sending response
        setTimeout(() => {
            // Redirect to main page on success
            res.redirect(BASE_PATH + '/');
        }, crypto.randomInt(50, 150));
    } else {
        debugLog('PIN verification failed - Invalid PIN');
        // Record failed attempt
        loginLimiter.record(ip);
        
        const attemptsLeft = loginLimiter.attemptsLeft(ip);
        
        // Add artificial delay before sending error response
        setTimeout(() => {
            res.status(401).json({ 
                error: 'Invalid PIN',
                attemptsLeft: Math.max(0, attemptsLeft)
            });
        }, crypto.randomInt(50, 150));
    }
});

// Step-up check: same credential as the normal login (password+2FA code, or PIN), but only
// stamps req.session.reauthAt instead of logging in - the session was already authenticated to
// even reach this route. Shares the login's brute-force counters (same risk, same protection).
app.post(BASE_PATH + '/api/reauth', (req, res) => {
    if (!isAuthRequired) return res.json({ success: true });
    const ip = req.ip;
    if (loginLimiter.isLockedOut(ip)) {
        return res.status(429).json({ error: `Muitas tentativas. Tente de novo em ${loginLimiter.minutesLeft(ip)} minuto(s).` });
    }

    if (AUTH_MODE === 'email') {
        const { password, code } = req.body || {};
        if (typeof password !== 'string') return res.status(400).json({ error: 'Informe a senha.' });
        const passwordOk = safeEqual(password, AUTH_PASSWORD);
        if (passwordOk && totp) {
            if (typeof code !== 'string' || !code.trim()) return res.status(401).json({ needCode: true });
            if (!totp.verify(code)) {
                loginLimiter.record(ip);
                return res.status(401).json({ needCode: true, error: 'Código inválido ou já usado.' });
            }
        }
        if (!passwordOk) {
            loginLimiter.record(ip);
            return res.status(401).json({ error: 'Senha incorreta.' });
        }
    } else if (AUTH_MODE === 'pin') {
        const { pin } = req.body || {};
        if (typeof pin !== 'string' || !verifyPin(PIN, pin)) {
            loginLimiter.record(ip);
            return res.status(401).json({ error: 'PIN incorreto.' });
        }
    }

    loginLimiter.reset(ip);
    req.session.reauthAt = Date.now();
    res.json({ success: true });
});

app.get(BASE_PATH + '/api/require-pin', (req, res) => {
    // No login configured
    if (!isAuthRequired) {
        return res.json({ success: true, required: false, mode: AUTH_MODE });
    }

    // Valid auth cookie (token or PIN, depending on the mode)?
    return res.json({ success: hasValidAuthCookie(req.cookies), required: true, mode: AUTH_MODE });
});

// ---------- Terminal sessions (tabs) stored on the server ----------
// All /api routes sit behind the global auth + origin middleware above.
const sessionStore = new SessionStore(DB_PATH);
const sessions = new SessionManager({
    store: sessionStore,
    spawnShell,
    shellInfo,
    getProcessInfo,
    defaultCwd: HOME_DIR,
    log: debugLog,
});

// Browser tabs: pages of one headless Chromium on this server (images streamed to the tab)
const browsers = new BrowserManager({
    // Cookies/logins of the pages live next to the database (same volume)
    profileDir: path.join(path.dirname(DB_PATH), 'chromium-profile'),
    onUrlChange: (id, url) => {
        sessionStore.update(id, { url });
        sessions.changed(); // other devices update the tab's subtitle
    },
    hiddenPorts: [Number(PORT)],
    log: (...args) => console.log('[navegador]', ...args),
});

// File manager tabs: this server's folders + rclone remotes (Google Drive...) when installed.
// Off in the public demo (it would expose the host); DEMO_FILES=true turns it on for tests.
const FILES_ENABLED = !DEMO_MODE || process.env.DEMO_FILES === 'true';
const NOTES_ENABLED = process.env.NOTES_ENABLED !== 'false'; // notes tabs (on by default)
// Webhooks that run a script on the server: off by default (see docs/PLANO-WEBHOOKS.md). The
// public /hooks/:slug route doesn't exist yet (phases 4-5) - this only gates /admin/webhooks
// and its API, same as every other optional feature here.
const WEBHOOKS_ENABLED = process.env.WEBHOOKS_ENABLED === 'true';
// FILES_HOME: the folder the file manager opens at (default: the shell's home)
const files = new FileManager({ home: process.env.FILES_HOME || (DEMO_MODE ? os.homedir() : HOME_DIR), log: debugLog });

// ---------- Live preview (like VS Code's Live Server) ----------
// Project folders served on 127.0.0.1 for the server's Chromium; browser tabs with a
// watched folder (stored in the row's cwd) reload when a file is saved.
const live = new LiveServers({ store: sessionStore, log: debugLog });
browsers.extraHiddenPorts = () => live.ports;
const liveWatches = new Map(); // browser tab id -> unwatch()

async function setLiveReload(id, folder) {
    const row = sessionStore.get(id);
    if (!row || row.kind !== 'browser') return null;
    liveWatches.get(id)?.();
    liveWatches.delete(id);
    let resolved = null;
    if (folder) {
        resolved = path.resolve(files.home, String(folder).replace(/^~(?=$|[\\/])/, files.home));
        const st = await fs.promises.stat(resolved).catch(() => null);
        if (!st || !st.isDirectory()) throw new Error(`Pasta não encontrada: ${resolved}`);
        liveWatches.set(id, live.watch(resolved, file => browsers.reloadTab(id, file).catch(() => {})));
    }
    sessionStore.update(id, { cwd: resolved });
    browsers.setLive(id, resolved);
    return resolved;
}
browsers.onLive = (id, folder) => setLiveReload(id, folder).catch(e => debugLog('Live reload:', e.message));

// After a restart: live servers of saved preview tabs come back, and so do their watchers
(async () => {
    for (const row of sessionStore.listOpen().filter(r => r.kind === 'browser')) {
        const port = /^http:\/\/127\.0\.0\.1:(\d+)\//.exec(row.url || '')?.[1];
        const folder = port && live.folderForPort(port);
        if (folder) await live.serve(folder).catch(e => debugLog('Live server restore:', e.message));
        if (row.cwd) await setLiveReload(row.id, row.cwd).catch(() => {});
    }
})();

/** The terminal tab an agent runs in: given id, else the last terminal the user focused. */
let lastFocusedTerminal = null;
function agentTerminal(tabId) {
    const valid = id => {
        const row = id && sessionStore.get(id);
        return row && row.status === 'open' && (!row.kind || row.kind === 'terminal') ? row.id : null;
    };
    return valid(tabId) || valid(lastFocusedTerminal)
        || sessionStore.listOpen().find(r => !r.kind || r.kind === 'terminal')?.id || null;
}

app.get(BASE_PATH + '/api/sessions', (req, res) => {
    res.json(sessions.list());
});

app.post(BASE_PATH + '/api/sessions', (req, res) => {
    const { name, cwd, color, afterId, reopenId, kind, url } = req.body || {};
    if (kind === 'browser' && !browsers.available) {
        return res.status(503).json({ error: 'Chromium não está instalado no servidor.' });
    }
    if (kind === 'files' && !FILES_ENABLED) {
        return res.status(503).json({ error: 'Gerenciador de arquivos desligado.' });
    }
    if (kind === 'notes' && !NOTES_ENABLED) {
        return res.status(503).json({ error: 'Anotações desligadas.' });
    }
    // "localhost:5173" -> "http://localhost:5173" (same rules as the address bar)
    const pageUrl = kind === 'browser' && url ? normalizeUrl(url) : url;
    res.status(201).json(sessions.create({ name, cwd, color, afterId, reopenId, kind, url: pageUrl }));
});

// Ports listening on the server ("localhost:5173 detectado" in the new tab page)
app.get(BASE_PATH + '/api/ports', async (req, res) => {
    res.json(await listPorts([Number(PORT), ...live.ports]));
});

// ---------- MCP server for agents running inside the terminals ----------
// Every shell gets MEUTERMINAL_MCP_URL / MEUTERMINAL_MCP_TOKEN (see spawnShell).
const MCP_TOKEN = mcpToken(sessionStore);
const MCP_URL = `http://127.0.0.1:${PORT}${BASE_PATH}/mcp`;

// The agent UI gateway needs MCP_URL/MCP_TOKEN above and the MCP handler just below needs the
// gateway - they have to sit in this exact order.
const AGENT_MEDIA_DIR = path.join(path.dirname(DB_PATH), 'agent-media');
// Complementos: plugins do Claude Code que já vêm instalados (scripts/addons.js) e os serviços
// Headroom/OmniRoute com as rotas do Claude Code (scripts/addon-services.js)
const addons = new Addons({
    stateFile: path.join(path.dirname(DB_PATH), 'addons.json'),
    home: HOME_DIR,
    env: childEnv(),
    log: (...a) => console.log(...a),
});
const addonServices = new ServiceManager({ defs: SERVICES, home: HOME_DIR, env: childEnv(), secrets: id => addons.serviceSecrets(id), log: (...a) => console.log(...a) });

/** Env da rota para um agente; liga o serviço se precisar. Só o Claude Code fala o protocolo da Anthropic. */
async function agentRouteEnv({ agent, route, routeModel = null, account = null }) {
    await integrations.syncSoon(); // o agente já abre com os MCPs e skills instalados
    route = normalizeRoute(route);
    if (agent !== 'claude') return account && agentAccounts[agent] ? agentAccounts[agent].env(account) : {};
    // Conta extra do Claude Code (a rota do OmniRoute não usa a assinatura, então não precisa)
    const acct = account && route !== 'omniroute' ? claudeAccounts.env(account) : {};
    if (route === DEFAULT_ROUTE) return acct;
    const prefs = addons.prefs();
    const service = ROUTES[route].service;
    if (!prefs.services[service]?.enabled) {
        throw new RouteError(`Ligue o ${SERVICES[service].label} em Configurações → Complementos para usar "${ROUTES[route].label}".`);
    }
    if (service === 'omniroute') await ensureOmniKey();
    const env = routeEnv(route, addons.prefs(), SERVICES, { model: routeModel }); // valida a chave antes de ligar o serviço
    await addonServices.ensure(service);
    return { ...env, ...acct };
}

/** Rota padrão do terminal, valendo só se o serviço dela estiver ligado. */
function terminalRoute() {
    const prefs = addons.prefs();
    const route = normalizeRoute(prefs.terminalRoute);
    return route !== DEFAULT_ROUTE && prefs.services[ROUTES[route].service]?.enabled ? route : DEFAULT_ROUTE;
}

/** Env da rota padrão do terminal (síncrono: os serviços ligados já estão rodando). */
function terminalRouteEnv() {
    try { return routeEnv(terminalRoute(), addons.prefs(), SERVICES); } catch { return {}; }
}

/**
 * Troca automática: o limite do Claude acabou numa conversa do Modo UI. Se estiver ligada
 * (Configurações → Complementos), a conversa passa para o OmniRoute com o modelo escolhido, é
 * retomada e a mensagem que falhou é reenviada. A assinatura do Claude nunca passa pelo OmniRoute.
 */
/**
 * Modelos do OmniRoute no seletor do Claude Code no Modo UI (Codex, GPT, Gemini... conectados lá):
 * escolher um passa a conversa para a rota "Outros modelos" com aquele modelo. Cache curto, para
 * não consultar o OmniRoute a cada conversa aberta.
 */
let omniModelsCache = { at: 0, list: [] };
async function extraAgentModels({ agent }) {
    if (agent !== 'claude' || !addons.prefs().services.omniroute?.enabled) return [];
    if (Date.now() - omniModelsCache.at > 60000) {
        const models = await bridges.omniroute.allModels();
        omniModelsCache = { at: Date.now(), list: models };
    }
    return omniModelsCache.list.map(m => ({
        value: `omniroute:${m.id}`, name: m.name || m.id, model: m.id, route: 'omniroute',
        group: `OmniRoute${m.provider ? ` · ${m.provider}` : ''}`,
    }));
}

/** Contas do Claude Code que bateram o limite (chave '' = principal) -> até quando evitar. */
const limitedAccounts = new Map();
const LIMIT_COOLDOWN_MS = 30 * 60 * 1000;

/**
 * Troca automática ao acabar o limite: a conversa vai para o primeiro item da lista de prioridade
 * (Configurações → Complementos) que não seja o atual e esteja disponível: outra conta do Claude
 * Code ou um modelo do OmniRoute. Se esse também estiver no limite, o próximo aviso move de novo.
 */
async function usageLimitFallback({ sessionId, row, text, images, partial = false }) {
    const prefs = addons.prefs();
    if (!prefs.fallback.enabled || row.agent !== 'claude' || normalizeRoute(row.route) === 'omniroute') return;
    const now = Date.now();
    const current = row.account || '';
    limitedAccounts.set(current, now + LIMIT_COOLDOWN_MS);
    const known = new Set(claudeAccounts.ids());
    const skipped = [];
    let target = null;
    for (const item of prefs.fallback.chain) {
        if (item.startsWith('conta:')) {
            const id = item.slice(6);
            if (id === current || (limitedAccounts.get(id) || 0) > now) continue;
            if (id && !known.has(id)) { skipped.push(`conta ${id} (não existe mais)`); continue; }
            if (!(await claudeAccounts.status(id || null)).loggedIn) { skipped.push(`conta ${id || 'principal'} (sem login)`); continue; }
            target = { account: id || null, label: `pela conta ${id || 'principal'}` };
        } else {
            if (!prefs.services.omniroute?.enabled) { skipped.push('OmniRoute (desligado)'); continue; }
            const model = item.slice(7);
            target = { model, label: `pelo OmniRoute com ${model}` };
        }
        break;
    }
    if (!target) {
        const why = prefs.fallback.chain.length ? 'nenhuma opção da lista de troca está disponível' : 'a lista de troca automática está vazia';
        agentGateway.emitEvent(sessionId, 'notice', { text: `O limite do Claude acabou e ${why}${skipped.length ? ` (${skipped.join(', ')})` : ''}. Configure em Configurações → Complementos.` });
        return;
    }
    agentGateway.emitEvent(sessionId, 'notice', { text: `O limite do Claude acabou: continuando ${target.label}…` });
    if (target.model) await agentGateway.setRoute(sessionId, 'omniroute', target.model);
    else await agentGateway.setAccount(sessionId, target.account);
    // Parou no meio do trabalho: continua de onde estava (reenviar repetiria o que já foi feito)
    if (partial) await agentGateway.prompt(sessionId, 'O limite de uso interrompeu a sua resposta anterior. Continue de onde parou, sem refazer o que já foi concluído.');
    else if (text && text.trim() || (images && images.length)) await agentGateway.prompt(sessionId, text, { images });
}

const claudeAccounts = new ClaudeAccounts({ home: HOME_DIR, env: childEnv({ HOME: HOME_DIR }) });
const agentAccounts = {
    claude: claudeAccounts,
    codex: new CodexAccounts({ home: HOME_DIR }),
    opencode: new OpenCodeAccounts({ home: HOME_DIR }),
    agy: new AgyAccounts({ home: HOME_DIR, env: childEnv({ HOME: HOME_DIR }) }),
};

const integrations = new Integrations({ home: HOME_DIR, accounts: agentAccounts, env: childEnv({ HOME: HOME_DIR }) });
integrations.env.PATH = searchDirs(integrations.env, HOME_DIR).join(path.delimiter);
integrations.sync().catch(e => debugLog(`Skills e MCPs: ${e.message}`));

const agentGateway = new AgentGateway({
    store: new AgentStore(DB_PATH),
    // Images/files produced by agents (or attached to prompts), next to the database (same volume)
    mediaDir: AGENT_MEDIA_DIR,
    // Agents never get the popup themselves (their shells are not TTYs anyway)
    // (without the app's own secrets - scripts/child-env.js)
    env: childEnv({ MT_NO_INTERCEPT: '1', MEUTERMINAL_MCP_URL: MCP_URL, MEUTERMINAL_MCP_TOKEN: MCP_TOKEN }),
    // Agents in the UI can use MeuTerminal's own tools (open_url, screenshot, notify...)
    mcpServers: [{ type: 'http', name: 'meuterminal', url: MCP_URL, headers: [{ name: 'Authorization', value: `Bearer ${MCP_TOKEN}` }] }],
    routeEnv: agentRouteEnv,
    onUsageLimit: usageLimitFallback,
    extraModels: extraAgentModels,
    isUserStarted: (agent, id) => startedInTerminal(agent, id, HOME_DIR),
    idleMs: 15 * 60 * 1000, // agente sem trabalho há 15 min é desligado (volta ao enviar)
    log: debugLog,
});
// Os agentes acham os programas instalados nas pastas do usuário (~/.local/bin, ~/.opencode/bin...)
agentGateway.env.PATH = searchDirs(agentGateway.env, HOME_DIR).join(path.delimiter);

/**
 * IAs de terminal instaladas (scripts/agents/detect.js): as que falam ACP entram no Modo UI
 * sozinhas. Refeito no máximo a cada 20 s, quando o menu de agentes é aberto.
 */
const BUILTIN_AGENTS = new Set(Object.keys(agentGateway.agents));
let agentScan = { at: 0, running: null };
function refreshAgents() {
    if (Date.now() - agentScan.at < 20000) return Promise.resolve();
    agentScan.running ||= detectAgents({ known: Object.fromEntries([...BUILTIN_AGENTS].map(id => [id, agentGateway.agents[id]])), env: agentGateway.env, home: HOME_DIR })
        .then(({ found }) => {
            // Some quem foi desinstalado (e não tem conversa aberta); entra quem apareceu
            for (const id of Object.keys(agentGateway.agents)) {
                if (!BUILTIN_AGENTS.has(id) && !found[id]) delete agentGateway.agents[id];
            }
            Object.assign(agentGateway.agents, found);
            agentScan.at = Date.now();
        })
        .catch(e => debugLog(`detectAgents: ${e.message}`))
        .finally(() => { agentScan.running = null; });
    return agentScan.running;
}
refreshAgents();
const agentLauncher = new AgentLauncher({
    gateway: agentGateway,
    sessions,
    prefs: { get: key => sessionStore.getMeta(key), set: (key, value) => sessionStore.setMeta(key, value) },
    commandExists,
    // Conversa aberta pelo terminal: a mesma rota do terminal
    defaultRoute: agent => (agent === 'claude' && terminalRoute() !== DEFAULT_ROUTE ? terminalRoute() : null),
    log: debugLog,
});
// Agente no WhatsApp (Configurações → WhatsApp): um grupo controla os agentes pela Evolution API
const whatsappBot = new WhatsAppBot({
    gateway: agentGateway,
    accounts: agentAccounts,
    meta: { get: key => sessionStore.getMeta(key), set: (key, value) => sessionStore.setMeta(key, value) },
    dataDir: path.join(HOME_DIR, '.meuterminal', 'whatsapp'),
    home: HOME_DIR,
    // Python com faster-whisper, pypdf, python-docx, openpyxl e python-pptx (transcrição e documentos)
    pythonCandidates: [process.env.MT_WA_PYTHON, path.join(HOME_DIR, 'claude', 'venvs', 'whisper', 'bin', 'python')].filter(Boolean),
    log: (...a) => console.log(...a),
});
whatsappBot.start();

const mcpDeps = {
    sessions, store: sessionStore, browsers, files: FILES_ENABLED ? files : null,
    listPorts: exclude => listPorts([...exclude, ...live.ports]), normalizeUrl, port: Number(PORT),
    live, setLiveReload, agentTerminal, notifier: () => notifier, whatsapp: () => whatsappBot,
};
const mcpHandler = createMcpHandler(mcpDeps);

/**
 * Agents run on this machine: only loopback connections with the token are accepted.
 * Requests carrying an Origin come from a web page (DNS rebinding etc.) and are refused.
 */
function mcpAuth(req, res, next) {
    const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
    const header = req.get('authorization') || '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!local || req.get('origin') || !safeEqual(token, MCP_TOKEN)) {
        return res.status(401).json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized' } });
    }
    next();
}

app.post(BASE_PATH + '/mcp', mcpAuth, (req, res) => {
    mcpHandler(req, res).catch(e => {
        console.error('MCP error:', e);
        res.status(500).json({ jsonrpc: '2.0', id: null, error: { code: -32603, message: e.message } });
    });
});
// No server-initiated stream (GET) or session teardown (DELETE): POST only
app.all(BASE_PATH + '/mcp', (req, res) => res.status(405).set('Allow', 'POST').end());

// Settings screen: how to register the MCP in an agent (behind the normal login)
app.get(BASE_PATH + '/api/mcp-info', (req, res) => {
    res.json({
        url: MCP_URL,
        token: MCP_TOKEN,
        claude: 'claude mcp add --transport http --scope user meuterminal "$MEUTERMINAL_MCP_URL" '
            + '--header "Authorization: Bearer $MEUTERMINAL_MCP_TOKEN"',
    });
});

// ---------- Agent UI (scripts/agents/) ----------

/** Is `command` an executable on the server's PATH (or an absolute path)? */
function commandExists(command) {
    if (!command) return false;
    const candidates = path.isAbsolute(command)
        ? [command]
        : searchDirs(process.env, HOME_DIR).map(dir => path.join(dir, command));
    return candidates.some(file => {
        try {
            fs.accessSync(file, fs.constants.X_OK);
            return fs.statSync(file).isFile();
        } catch {
            return false;
        }
    });
}

let agentRcFile = null; // bash --rcfile for MeuTerminal shells (scripts/agents/shims.js)
// The agent UI runs code on this server: it needs a login (AUTH_EMAIL/AUTH_PASSWORD or PIN)
if (AGENT_UI_ENABLED && isAuthRequired) {
    try {
        writeShims(AGENT_SHIM_DIR, agentGateway.listAgents().filter(a => !a.terminalOnly).map(a => a.id));
        // bash reads ~/.bashrc, which may put another folder before the shims: fix PATH after it
        if (path.basename(SHELL) === 'bash') agentRcFile = writeRcFile(AGENT_SHIM_DIR);
    } catch (e) {
        console.error('Could not write agent shims:', e.message);
    }
}

// Without a login anyone reaching the app could run agents: refuse (shims fall back to the terminal)
app.use(BASE_PATH + '/api', (req, res, next) => {
    if (isAuthRequired || !/^\/agent/.test(req.path) || req.path === '/agents') return next();
    res.status(403).json({ error: 'O modo UI de agentes precisa de login: defina AUTH_EMAIL e AUTH_PASSWORD.' });
});

/** Runs an agent route: GatewayError -> its status; anything else -> 500. */
function agentRoute(handler) {
    return async (req, res) => {
        try {
            await handler(req, res);
        } catch (e) {
            const status = e instanceof GatewayError ? e.status : 500;
            if (status >= 500) console.error('Agent route error:', e);
            res.status(status).json({ error: e.message });
        }
    };
}

// The shim in a terminal asks "open this agent in the UI?" (loopback + token, like the MCP).
// The request stays open until someone answers the popup (or it times out -> terminal).
app.post(BASE_PATH + '/api/agent-launch', mcpAuth, agentRoute(async (req, res) => {
    const { agent, cwd, tabId, prompt } = req.body || {};
    res.json(await agentLauncher.launch({
        agent: String(agent || ''),
        cwd: typeof cwd === 'string' ? cwd : '',
        tabId: typeof tabId === 'string' ? tabId : null,
        prompt: typeof prompt === 'string' && prompt.trim() ? prompt.slice(0, 20000) : null,
    }));
}));

// Popup answered in a window ([Sim] / [Não], optionally "lembrar minha escolha")
app.post(BASE_PATH + '/api/agent-launch/answer', (req, res) => {
    const { requestId, choice, remember } = req.body || {};
    if (!agentLauncher.answer(String(requestId || ''), { choice, remember: !!remember })) {
        return res.status(410).json({ error: 'Essa pergunta já foi respondida ou expirou.' });
    }
    res.json({ success: true });
});

app.get(BASE_PATH + '/api/agent-prefs', (req, res) => res.json(agentLauncher.getPrefs()));
app.put(BASE_PATH + '/api/agent-prefs', (req, res) => res.json(agentLauncher.setPrefs(req.body || {})));

// Complementos: status, ligar/desligar serviços, chave/modelo do OmniRoute e rota do terminal
app.get(BASE_PATH + '/api/addons', async (req, res) => {
    const prefs = addons.prefs();
    res.json({
        enabled: !DEMO_MODE,
        routes: Object.entries(ROUTES).map(([id, r]) => ({ id, label: r.label, service: r.service })),
        terminalRoute: normalizeRoute(prefs.terminalRoute),
        fallback: prefs.fallback,
        addons: await addons.status({ services: addonServices }),
    });
});
app.put(BASE_PATH + '/api/addons', async (req, res) => {
    if (DEMO_MODE) return res.status(403).json({ error: 'Indisponível no modo demo.' });
    const body = req.body || {};
    if (body.terminalRoute !== undefined && !ROUTES[body.terminalRoute]) return res.status(400).json({ error: 'Rota desconhecida.' });
    const prefs = addons.setPrefs(body);
    try {
        await addonServices.apply(prefs);
        await ensureOmniKey();
        enforceOmniPolicy().catch(e => debugLog(`OmniRoute: política de provedores: ${e.message}`));
    } catch (e) {
        return res.status(e.status || 500).json({ error: e.message });
    }
    res.json({ terminalRoute: normalizeRoute(addons.prefs().terminalRoute), fallback: addons.prefs().fallback, addons: await addons.status({ services: addonServices }) });
});

// Telas dos complementos dentro das Configurações (scripts/addon-bridges.js): o servidor fala com
// cada serviço em 127.0.0.1; o usuário não abre painel no navegador nem faz outro login.
const bridges = {
    omniroute: new OmniRouteBridge({ port: SERVICES.omniroute.port, password: () => addons.serviceSecrets('omniroute').INITIAL_PASSWORD, home: HOME_DIR,
        openCodeModels: () => listOpenCodeModels({ env: { ...agentGateway.env } }) }),
    'claude-mem': new ClaudeMemBridge(),
    headroom: new HeadroomBridge({ port: SERVICES.headroom.port }),
};

/** Com o OmniRoute ligado e sem chave salva, cria a chave da rota "Outros modelos". */
// O OpenCode renova o próprio token: a conexão do OmniRoute acompanha (só lê, a cada hora).
// A política vai junto: atualizar o OmniRoute não pode religar o que está desligado
const omniChoices = () => {
    const o = addons.prefs().services.omniroute || {};
    return { on: o.providersOn || [], off: o.providersOff || [] };
};
async function enforceOmniPolicy() {
    if (!addons.prefs().services.omniroute?.enabled) return false;
    await bridges.omniroute.applyPolicy(HOME_DIR, omniChoices());
    return true;
}
/** Salva a escolha da pessoa, que vale mais que o padrão, e aplica. */
async function chooseProvider(id, on) {
    if (!/^[\w.-]{1,100}$/.test(id)) throw new BridgeError('Provedor inválido.', 400);
    const c = omniChoices();
    const providersOn = c.on.filter(x => x !== id);
    const providersOff = c.off.filter(x => x !== id);
    (on ? providersOn : providersOff).push(id);
    addons.setPrefs({ services: { omniroute: { providersOn, providersOff } } });
    await enforceOmniPolicy();
}
setInterval(() => {
    if (!addons.prefs().services.omniroute?.enabled) return;
    bridges.omniroute.syncOpenCode(HOME_DIR).catch(() => { /* OmniRoute parado: tenta na próxima */ });
    enforceOmniPolicy().catch(e => debugLog(`OmniRoute: política de provedores: ${e.message}`));
}, 60 * 60 * 1000).unref?.();
// Logo ao subir: o OmniRoute leva um tempo para responder, então tenta algumas vezes
(function enforceAtStart(left = 12) {
    setTimeout(() => {
        enforceOmniPolicy().catch(e => {
            debugLog(`OmniRoute: política de provedores: ${e.message}`);
            if (left > 1) enforceAtStart(left - 1);
        });
    }, 15000).unref?.();
})();

async function ensureOmniKey() {
    const omni = addons.prefs().services.omniroute || {};
    if (!omni.enabled || omni.apiKey) return;
    const key = await bridges.omniroute.createKey();
    addons.setPrefs({ services: { omniroute: { apiKey: key } } });
}

/** O trabalhador do Claude Mem sobe com as sessões do Claude; para a tela, sobe agora se precisar. */
let memStarting = null;
function startClaudeMem() {
    memStarting ||= new Promise(resolve => {
        execFile('claude-mem', ['start'], { cwd: HOME_DIR, env: childEnv({ HOME: HOME_DIR }), timeout: 90000 }, () => resolve());
    }).finally(() => { memStarting = null; });
    return memStarting;
}

async function bridgeFor(id) {
    const bridge = bridges[id];
    if (!bridge) throw new BridgeError('Complemento sem tela.', 404);
    if (SERVICES[id]) {
        if (!addons.prefs().services[id]?.enabled) throw new BridgeError(`Ligue o ${SERVICES[id].label} para usar a tela dele.`, 409);
        await addonServices.ensure(id);
        if (id === 'omniroute') await ensureOmniKey();
    }
    return bridge;
}

async function withMem(fn) {
    try {
        return await fn();
    } catch (e) {
        if (e.status !== 503) throw e;
        await startClaudeMem();
        if (!await bridges['claude-mem'].waitReady(60000)) throw new BridgeError('O Claude Mem não respondeu depois de iniciar. Tente de novo em instantes.', 503);
        return fn();
    }
}

app.get(BASE_PATH + '/api/addons/:id/panel', async (req, res) => {
    if (DEMO_MODE) return res.status(403).json({ error: 'Indisponível no modo demo.' });
    try {
        const bridge = await bridgeFor(req.params.id);
        const data = req.params.id === 'claude-mem' ? await withMem(() => bridge.panel()) : await bridge.panel();
        if (req.params.id === 'omniroute') {
            data.model = addons.prefs().services.omniroute?.model || null;
            data.codexLogin = OmniRouteBridge.hasCodexLogin(HOME_DIR);
            data.openCodeLogin = OmniRouteBridge.openCodeLoginInfo(HOME_DIR);
        }
        res.json(data);
    } catch (e) {
        res.status(e.status || 500).json({ error: e.message });
    }
});

// Painel completo de cada complemento: endereço local e como entrar sem login
const ADDON_PANELS = {
    omniroute: {
        url: `http://localhost:${SERVICES.omniroute.port}/dashboard`,
        prepare: async () => browsers.setCookie({ url: `http://localhost:${SERVICES.omniroute.port}`, name: 'auth_token', value: await bridges.omniroute.sessionToken() }),
    },
    'claude-mem': { url: 'http://localhost:37700/viewer', prepare: () => withMem(() => bridges['claude-mem'].panel()) },
    headroom: { url: `http://localhost:${SERVICES.headroom.port}/dashboard` },
};

async function attachAddonPanel(ws, id, params) {
    const def = ADDON_PANELS[id];
    if (!def) throw new BridgeError('Complemento sem painel completo.', 404);
    if (!browsers.available) throw new BridgeError('O navegador interno não está instalado no servidor.', 503);
    await bridgeFor(id); // ligado? sobe o serviço se preciso
    await def.prepare?.();
    browsers.attach(ws, { id: `addon-panel-${id}`, url: def.url, cwd: null }, {
        width: params.get('width'), height: params.get('height'), dpr: params.get('dpr'),
        mobile: params.get('mobile') === '1', quality: params.get('quality'), visible: params.get('visible') !== '0',
    });
}

// Só as ações que as telas usam (nada de repassar rotas arbitrárias)
const BRIDGE_ACTIONS = {
    omniroute: {
        catalog: b => b.catalog(),
        // Colar a chave é pedir para usar: já entra ligado
        addProvider: async (b, a) => {
            const r = await b.addProvider(a);
            await chooseProvider(String(a.provider || ''), true);
            return r;
        },
        removeProvider: (b, a) => b.removeProvider(String(a.id || '')),
        testProvider: (b, a) => b.testProvider(String(a.id || '')),
        models: (b, a) => b.models(String(a.id || '')),
        allModels: b => b.allModels(),
        importCodex: async b => { const r = await b.importCodex(HOME_DIR); await chooseProvider('codex', true); return r; },
        importOpenCode: async b => { const r = await b.importOpenCode(HOME_DIR); await chooseProvider('opencode-zen', true); return r; },
        // Ligar e desligar um provedor (a escolha fica salva e vale mais que o padrão)
        providers: b => {
            const { on, off } = omniChoices();
            const allowed = id => !off.includes(id) && (on.includes(id) || DEFAULT_ON.has(id));
            return { noAuth: b.noAuthProviders().map(p => ({ ...p, on: allowed(p.id) })), off, on };
        },
        setProvider: async (b, a) => {
            await chooseProvider(String(a.id || ''), !!a.on);
            return { ok: true };
        },
        setModel: (b, a) => {
            const model = typeof a.model === 'string' ? a.model : '';
            addons.setPrefs({ services: { omniroute: { model } } });
            return { model: addons.prefs().services.omniroute?.model || null };
        },
    },
    'claude-mem': {
        observations: (b, a) => withMem(() => b.observations(a)),
        search: (b, a) => withMem(() => b.search(a.query)),
        deleteObservation: (b, a) => withMem(() => b.deleteObservation(String(a.id || ''))),
    },
};
app.post(BASE_PATH + '/api/addons/:id/call', async (req, res) => {
    if (DEMO_MODE) return res.status(403).json({ error: 'Indisponível no modo demo.' });
    const { action, ...args } = req.body || {};
    const fn = BRIDGE_ACTIONS[req.params.id]?.[action];
    if (!fn) return res.status(404).json({ error: 'Ação desconhecida.' });
    try {
        res.json(await fn(await bridgeFor(req.params.id), args) ?? { ok: true });
    } catch (e) {
        res.status(e.status || 500).json({ error: e.message });
    }
});

// Conversas fixadas na lista lateral do Modo UI (ids de sessão do agente), iguais em todo aparelho
const MAX_PINS = 50;
const readPins = () => { try { const v = JSON.parse(sessionStore.getMeta('agent-pins') || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } };
app.get(BASE_PATH + '/api/agent-pins', (req, res) => res.json({ pins: readPins() }));
app.put(BASE_PATH + '/api/agent-pins', (req, res) => {
    const pins = Array.isArray(req.body?.pins) ? req.body.pins : null;
    if (!pins) return res.status(400).json({ error: 'pins deve ser uma lista.' });
    const clean = [...new Set(pins.filter(p => typeof p === 'string' && /^[\w.:-]{1,120}$/.test(p)))].slice(0, MAX_PINS);
    sessionStore.setMeta('agent-pins', JSON.stringify(clean));
    res.json({ pins: clean });
});

// Contas do Claude Code (troca automática): a principal (~/.claude) + as extras
app.get(BASE_PATH + '/api/claude-accounts', async (req, res) => {
    const ids = ['', ...claudeAccounts.ids()];
    const list = await Promise.all(ids.map(async id => ({
        id, name: id || 'Principal', ...(await claudeAccounts.status(id || null)),
        limitedUntil: (limitedAccounts.get(id) || 0) > Date.now() ? limitedAccounts.get(id) : null,
    })));
    res.json({ accounts: list });
});

// Nova conta: cria a pasta e abre um terminal com o login do próprio Claude Code
app.post(BASE_PATH + '/api/claude-accounts', (req, res) => {
    try {
        const id = req.body?.id && claudeAccounts.ids().includes(req.body.id) ? req.body.id : claudeAccounts.create(req.body?.name);
        const tab = sessions.create({ kind: 'terminal', name: `Login Claude: ${id}`, cwd: HOME_DIR });
        sessions.runCommand(tab.id, claudeAccounts.loginCommand(id));
        res.status(201).json({ id, tab });
    } catch (e) {
        res.status(e.status || 500).json({ error: e.message });
    }
});

app.delete(BASE_PATH + '/api/claude-accounts/:id', (req, res) => {
    try {
        if (!claudeAccounts.remove(req.params.id)) return res.status(404).json({ error: 'Conta não encontrada.' });
        const prefs = addons.prefs();
        addons.setPrefs({ fallback: { chain: prefs.fallback.chain.filter(x => x !== `conta:${req.params.id}`) } });
        res.json({ ok: true });
    } catch (e) {
        res.status(e.status || 500).json({ error: e.message });
    }
});

// Trocar a conta do Claude Code de uma conversa (null/'' = principal)
// Contas de cada agente. A conta principal é o id ''. A padrão é a das conversas novas
const readDefaultAccounts = () => {
    try { return JSON.parse(sessionStore.getMeta('agent-default-accounts') || '{}') || {}; } catch { return {}; }
};
const accountsOf = agent => {
    const accounts = agentAccounts[agent];
    if (!accounts) throw Object.assign(new Error('Agente desconhecido.'), { status: 400 });
    return accounts;
};
const defaultAccount = agent => {
    const id = readDefaultAccounts()[agent];
    return id && agentAccounts[agent]?.ids().includes(id) ? id : null;
};
const accountRoute = fn => async (req, res) => {
    try {
        await fn(req, res);
    } catch (e) {
        res.status(e.status || 500).json({ error: e.message });
    }
};
// API da IA (Configurações → API da IA): /v1 compatível com OpenAI e Anthropic, respondida por um
// agente de terminal (claude, opencode, agy ou aleatório). Autenticação só pela chave.
const aiApiStore = new AiApiStore(sessionStore.db);
const aiApiLimiter = new AttemptLimiter({ max: 20, lockoutMs: LOCKOUT_TIME });
registerAiApi({
    app,
    basePath: BASE_PATH,
    store: aiApiStore,
    env: () => {
        const env = childEnv({ HOME: HOME_DIR, MT_NO_INTERCEPT: '1' });
        env.PATH = searchDirs(env, HOME_DIR).join(path.delimiter);
        return env;
    },
    home: HOME_DIR,
    which: cmd => {
        const env = childEnv({ HOME: HOME_DIR });
        return which(cmd, searchDirs(env, HOME_DIR));
    },
    accounts: agentAccounts,
    adminRoute: accountRoute,
    limiter: aiApiLimiter,
    limits: {
        timeoutMs: (Number(process.env.MT_IA_TIMEOUT_SEC) || 300) * 1000,
        perKey: Number(process.env.MT_IA_MAX_POR_CHAVE) || 2,
        global: Number(process.env.MT_IA_MAX_GLOBAL) || 4,
    },
    log: debugLog,
});

// Skills e MCPs em todos os agentes e contas (scripts/integrations.js)
const integrationRoute = accountRoute;
app.get(BASE_PATH + '/api/integrations', integrationRoute(async (req, res) => res.json(await integrations.overview())));
app.post(BASE_PATH + '/api/integrations/mcp', integrationRoute(async (req, res) => res.json(await integrations.addServer(req.body?.name, req.body?.spec))));
app.post(BASE_PATH + '/api/integrations/mcp/:name/adopt', integrationRoute(async (req, res) => res.json(await integrations.adoptServer(req.params.name, req.body?.from))));
app.post(BASE_PATH + '/api/integrations/mcp/:name/replace', integrationRoute(async (req, res) => res.json(await integrations.replaceIn(req.params.name, req.body?.target))));
app.delete(BASE_PATH + '/api/integrations/mcp/:name', integrationRoute(async (req, res) => res.json(await integrations.removeServer(req.params.name))));
app.post(BASE_PATH + '/api/integrations/skills/install', integrationRoute(async (req, res) => res.json(await integrations.installSkill(req.body?.path))));
app.post(BASE_PATH + '/api/integrations/skills/:name/spread', integrationRoute(async (req, res) => res.json(await integrations.spreadSkill(req.params.name))));
app.delete(BASE_PATH + '/api/integrations/skills/:name', integrationRoute(async (req, res) => res.json(await integrations.removeSkill(req.params.name))));

// Agente no WhatsApp: conector da Evolution (endereço, chave, instância, grupo) e teste
app.get(BASE_PATH + '/api/whatsapp', accountRoute(async (req, res) => res.json(whatsappBot.publicConfig())));
app.put(BASE_PATH + '/api/whatsapp', accountRoute(async (req, res) => res.json(whatsappBot.updateConfig(req.body || {}))));
// Grupos da instância (com os valores do formulário, mesmo antes de salvar)
app.post(BASE_PATH + '/api/whatsapp/groups', accountRoute(async (req, res) => res.json(await whatsappBot.client(req.body || {}).groups())));
app.post(BASE_PATH + '/api/whatsapp/test', accountRoute(async (req, res) => {
    const client = whatsappBot.client(req.body || {});
    const state = await client.connectionState();
    const connection = state?.instance?.state || 'desconhecido';
    whatsappBot.status.connection = connection;
    let sent = false;
    if (req.body?.send && whatsappBot.config().groupId) sent = !!(await whatsappBot.reply('👋 Conexão com o MeuTerminal ok. Mande *-help* para ver os comandos.'));
    res.json({ connection, sent });
}));

app.get(BASE_PATH + '/api/agent-accounts', accountRoute(async (req, res) => {
    const agent = String(req.query.agent || '');
    const accounts = accountsOf(agent);
    const ids = ['', ...accounts.ids()];
    const list = await Promise.all(ids.map(async id => ({
        id, name: id || 'Principal', ...(await accounts.status(id || null)),
        limitedUntil: agent === 'claude' && (limitedAccounts.get(id) || 0) > Date.now() ? limitedAccounts.get(id) : null,
    })));
    res.json({ accounts: list, shared: !!accounts.shared, default: defaultAccount(agent) || '' });
}));
app.post(BASE_PATH + '/api/agent-accounts', accountRoute(async (req, res) => {
    const agent = String(req.body?.agent || '');
    const accounts = accountsOf(agent);
    // id '' = entrar na conta principal; sem id = conta nova
    const id = req.body?.id === '' ? '' : (req.body?.id && accounts.ids().includes(req.body.id) ? req.body.id : accounts.create(req.body?.name));
    const label = agentGateway.agents[agent]?.label || agent;
    const tab = sessions.create({ kind: 'terminal', name: `Login ${label}: ${id || 'principal'}`, cwd: HOME_DIR });
    sessions.runCommand(tab.id, accounts.loginCommand(id || null));
    res.status(201).json({ id, tab });
}));
app.put(BASE_PATH + '/api/agent-accounts/default', accountRoute(async (req, res) => {
    const agent = String(req.body?.agent || '');
    const accounts = accountsOf(agent);
    const id = String(req.body?.id || '');
    if (id && !accounts.ids().includes(id)) return res.status(400).json({ error: 'Conta não encontrada.' });
    sessionStore.setMeta('agent-default-accounts', JSON.stringify({ ...readDefaultAccounts(), [agent]: id }));
    res.json({ default: id });
}));
app.delete(BASE_PATH + '/api/agent-accounts/:agent/:id', accountRoute(async (req, res) => {
    if (!accountsOf(req.params.agent).remove(req.params.id)) return res.status(404).json({ error: 'Conta não encontrada.' });
    res.json({ ok: true });
}));

// ---------- conversa trancada com senha (scripts/agents/conversation-lock.js) ----------
// A tela manda a chave recebida ao acertar a senha neste cabeçalho (ou em ?unlock= no socket)
const LOCK_HEADER = 'x-conversa-chave';
const lockOf = (agent, acp) => agentGateway.store.getLock(agent, acp);
// Uma senha só para todas as trancadas (o cofre): o hash fica no meta, a conversa guarda só 'cofre'
const VAULT_META = 'conversation-vault';
const vaultHash = () => sessionStore.getMeta(VAULT_META) || null;
const vaultOpen = key => conversationLock.vaultKeyValid(vaultHash(), key);
const conversationOpen = (agent, acp, key) => conversationLock.keyValid(agent, acp, lockOf(agent, acp), key, vaultHash());

/**
 * Trancadas no formato antigo (senha própria) que usam esta mesma senha passam para o cofre.
 * Só depois de a senha do cofre ter sido conferida ou criada.
 */
function adoptLegacyLocks(password) {
    for (const c of agentGateway.store.legacyLocks()) {
        if (conversationLock.checkPassword(password, c.lock_hash)) agentGateway.store.setLock(c.agent, c.acp_session_id, conversationLock.VAULT);
    }
}
const agentTabSockets = new Set(); // { ws, row, key }: fechados quando a conversa deles é trancada

function lockedReply(res, agent, acp) {
    return res.status(423).json({ error: 'Conversa trancada. Digite a senha para abrir.', locked: true, agent, acpSessionId: acp });
}

// Tudo o que mostra ou mexe numa conversa trancada pede a chave; desligar o agente, não
app.use(BASE_PATH + '/api/agent-sessions/:id', (req, res, next) => {
    const s = agentGateway.get(req.params.id);
    if (!s || !s.acpSessionId || /^\/stop\/?$/.test(req.path)) return next();
    if (conversationOpen(s.agent, s.acpSessionId, req.get(LOCK_HEADER))) return next();
    return lockedReply(res, s.agent, s.acpSessionId);
});

/** Fecha quem está vendo a conversa sem chave válida (acabou de ser trancada ou a senha mudou). */
function closeLockedViewers(agent, acp) {
    for (const t of agentTabSockets) {
        const s = agentGateway.get(t.row.url);
        if (!s || s.agent !== agent || s.acpSessionId !== acp || conversationOpen(agent, acp, t.key)) continue;
        try {
            t.ws.send(JSON.stringify({ type: 'agent-locked', agent, acpSessionId: acp }));
            t.ws.close(4423, 'locked');
        } catch { /* já fechou */ }
    }
}

function lockRoute(fn) {
    return agentRoute(async (req, res) => {
        const { agent, acp } = req.params;
        const conv = agentGateway.store.getConversation(agent, acp);
        if (!conv || conv.deleted_at) return res.status(404).json({ error: 'Conversa não encontrada.' });
        try {
            await fn(req, res, { agent, acp, conv, stored: conv.lock_hash || null });
        } catch (e) {
            if (e.status === 401 || e.status === 429) return res.status(e.status).json({ error: e.message });
            throw e;
        }
        return undefined;
    });
}

// O cofre: tem senha? quantas trancadas? (não mostra nada delas)
app.get(BASE_PATH + '/api/conversation-vault', agentRoute(async (req, res) => {
    res.json({ hasPassword: !!vaultHash(), open: vaultOpen(req.get(LOCK_HEADER)) });
}));

// Abrir o cofre: senha certa -> uma chave para todas as trancadas
app.post(BASE_PATH + '/api/conversation-vault/unlock', agentRoute(async (req, res) => {
    const stored = vaultHash();
    if (!stored) return res.status(409).json({ error: 'Ainda não há senha. Tranque uma conversa para criar.', noPassword: true });
    const password = String((req.body || {}).password || '');
    try {
        conversationLock.verifyVaultOrThrow(stored, password);
    } catch (e) {
        return res.status(e.status || 401).json({ error: e.message });
    }
    adoptLegacyLocks(password);
    return res.json({ ok: true, ...conversationLock.issueVaultKey(stored) });
}));

// Trocar a senha de todas (pede a atual). As chaves antigas param de valer em todo aparelho.
app.post(BASE_PATH + '/api/conversation-vault/password', agentRoute(async (req, res) => {
    const { password, current } = req.body || {};
    const bad = conversationLock.badPassword(password);
    if (bad) return res.status(400).json({ error: bad });
    const stored = vaultHash();
    if (stored) {
        try {
            conversationLock.verifyVaultOrThrow(stored, String(current || ''));
        } catch (e) {
            return res.status(e.status || 401).json({ error: e.message });
        }
    }
    const hash = conversationLock.hashPassword(password);
    sessionStore.setMeta(VAULT_META, hash);
    adoptLegacyLocks(password);
    for (const t of [...agentTabSockets]) {
        const s = agentGateway.get(t.row.url);
        if (s?.acpSessionId) closeLockedViewers(s.agent, s.acpSessionId);
    }
    return res.json({ ok: true, ...conversationLock.issueVaultKey(hash) });
}));

// Trancar: a conversa vai para as trancadas (some da lista). Usa a senha única: cria na primeira vez;
// depois basta o cofre estar aberto nesta página, ou digitar a senha
app.post(BASE_PATH + '/api/conversations/:agent/:acp/lock', lockRoute(async (req, res, { agent, acp }) => {
    let stored = vaultHash();
    const password = (req.body || {}).password;
    if (!stored) {
        const bad = conversationLock.badPassword(password);
        if (bad) return res.status(400).json({ error: bad, noPassword: true });
        stored = conversationLock.hashPassword(password);
        sessionStore.setMeta(VAULT_META, stored);
        adoptLegacyLocks(password);
    } else if (!vaultOpen(req.get(LOCK_HEADER))) {
        if (!password) return res.status(401).json({ error: 'Digite a senha das conversas trancadas.', needPassword: true });
        conversationLock.verifyVaultOrThrow(stored, String(password));
        adoptLegacyLocks(String(password));
    }
    agentGateway.store.setLock(agent, acp, conversationLock.VAULT);
    closeLockedViewers(agent, acp);
    // Quem trancou continua vendo: já recebe a chave do cofre
    return res.json({ ok: true, locked: true, ...conversationLock.issueVaultKey(stored) });
}));

// Abrir uma conversa: a senha do cofre (ou a própria, se ainda for do formato antigo)
app.post(BASE_PATH + '/api/conversations/:agent/:acp/unlock', lockRoute(async (req, res, { agent, acp, stored }) => {
    if (!stored) return res.json({ ok: true, locked: false });
    const password = String((req.body || {}).password || '');
    if (stored === conversationLock.VAULT) {
        conversationLock.verifyVaultOrThrow(vaultHash(), password);
        adoptLegacyLocks(password);
        return res.json({ ok: true, locked: true, ...conversationLock.issueVaultKey(vaultHash()) });
    }
    conversationLock.verifyOrThrow(agent, acp, stored, password);
    // Formato antigo: com o cofre aberto nesta página, ela entra no cofre (a pessoa provou as duas senhas)
    if (vaultOpen(req.get(LOCK_HEADER))) {
        agentGateway.store.setLock(agent, acp, conversationLock.VAULT);
        return res.json({ ok: true, locked: true, ...conversationLock.issueVaultKey(vaultHash()) });
    }
    return res.json({ ok: true, locked: true, ...conversationLock.issueKey(agent, acp, stored) });
}));

// Destrancar: a conversa volta para a lista normal (cofre aberto ou a senha)
app.post(BASE_PATH + '/api/conversations/:agent/:acp/lock/remove', lockRoute(async (req, res, { agent, acp, stored }) => {
    if (!stored) return res.json({ ok: true, locked: false });
    const key = req.get(LOCK_HEADER);
    if (!conversationOpen(agent, acp, key)) {
        const password = String((req.body || {}).password || '');
        if (stored === conversationLock.VAULT) conversationLock.verifyVaultOrThrow(vaultHash(), password);
        else conversationLock.verifyOrThrow(agent, acp, stored, password);
    }
    agentGateway.store.setLock(agent, acp, null);
    return res.json({ ok: true, locked: false });
}));

app.post(BASE_PATH + '/api/agent-sessions/:id/account', agentRoute(async (req, res) => {
    const id = String(req.body?.account || '');
    const row = agentGateway.get(req.params.id);
    if (!row) return res.status(404).json({ error: 'Sessão não encontrada.' });
    if (id && !agentAccounts[row.agent]?.ids().includes(id)) return res.status(400).json({ error: 'Conta não encontrada.' });
    res.json(await agentGateway.setAccount(req.params.id, id || null));
}));

app.get(BASE_PATH + '/api/agents', async (req, res) => {
    await refreshAgents();
    res.json({
        enabled: AGENT_UI_ENABLED && isAuthRequired,
        needsLogin: !isAuthRequired,
        agents: agentGateway.listAgents().map(a => ({
            ...a,
            installed: !a.terminalOnly && commandExists(agentGateway.agents[a.id].requires || agentGateway.agents[a.id].command),
            detected: !!agentGateway.agents[a.id].detected,
        })),
        // Rotas do Claude Code para trocar dentro da conversa: Direto + as dos complementos ligados
        claudeRoutes: Object.entries(ROUTES)
            .filter(([id, r]) => !r.service || addons.prefs().services[r.service]?.enabled)
            .map(([id, r]) => ({ id, label: r.label })),
    });
});

// Images/files an agent produced (or the user attached): /api/agent-media/<session>/<file>
app.get(BASE_PATH + '/api/agent-media/:session/:file', (req, res) => {
    const { session, file } = req.params;
    if (!/^[\w-]{1,80}$/.test(session) || !/^[a-f0-9]{16}\.[a-z0-9]{1,8}$/.test(file)) return res.status(404).end();
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Content-Security-Policy', 'sandbox'); // an SVG/HTML from an agent never runs as the app
    res.set('Cache-Control', 'private, max-age=31536000, immutable'); // name = content hash
    if (req.query.download === '1') res.attachment(file);
    res.sendFile(path.join(AGENT_MEDIA_DIR, session, file), err => {
        if (err && !res.headersSent) res.status(404).end();
    });
});
// New agent conversation in its own tab ("Nova conversa"), or an old one resumed ("Conversas")
app.post(BASE_PATH + '/api/agent-sessions', agentRoute(async (req, res) => {
    const { agent, cwd, resumeAcpSessionId, title, afterId, route, intoTab, account } = req.body || {};
    if (typeof cwd !== 'string' || !cwd.trim()) return res.status(400).json({ error: 'Pasta inválida.' });
    let folder = path.resolve(HOME_DIR, cwd.replace(/^~(?=$|[\\/])/, HOME_DIR));
    if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) {
        // Conversa antiga de uma pasta que não existe mais: ainda dá para ler
        if (!resumeAcpSessionId) return res.status(400).json({ error: 'Pasta não encontrada.' });
        folder = HOME_DIR;
    }
    // Só abre para ver: o agente sobe ao enviar a primeira mensagem
    const session = await agentGateway.openSession({
        agent: String(agent || ''),
        cwd: folder,
        title: typeof title === 'string' ? title.slice(0, 120) : null,
        resumeAcpSessionId: typeof resumeAcpSessionId === 'string' ? resumeAcpSessionId : null,
        // Sem rota pedida: a rota padrão do Claude Code (Configurações → Complementos)
        route: ROUTES[route] ? (route !== DEFAULT_ROUTE ? route : null)
            : (String(agent) === 'claude' && terminalRoute() !== DEFAULT_ROUTE ? terminalRoute() : null),
    });
    // Conversa nova: na conta pedida, ou na padrão deste agente
    if (!resumeAcpSessionId) {
        const pick = typeof account === 'string' && agentAccounts[session.agent]?.ids().includes(account) ? account : (account === '' ? null : defaultAccount(session.agent));
        if (pick) {
            agentGateway.store.updateSession(session.id, { account: pick });
            session.account = pick;
        }
    }
    const def = agentGateway.agents[session.agent];
    // Lista lateral: a conversa nova abre na aba do mesmo agente, em vez de uma aba a mais
    const host = typeof intoTab === 'string' ? sessionStore.get(intoTab) : null;
    const hostSession = host && host.kind === 'agent' && host.status === 'open' ? agentGateway.get(host.url) : null;
    const tab = hostSession && hostSession.agent === session.agent
        ? sessions.update(host.id, { agentSession: session.id })
        : sessions.create({ kind: 'agent', url: session.id, cwd: folder, name: def.uiName, afterId: typeof afterId === 'string' ? afterId : undefined });
    res.status(201).json({ tab, session });
}));

// Conversas abertas de um agente (lista lateral): estado de cada uma (online / trabalhando)
app.get(BASE_PATH + '/api/agent-sessions', agentRoute(async (req, res) => {
    const agent = String(req.query.agent || '');
    res.json({
        sessions: agentGateway.list().filter(s => !agent || s.agent === agent).map(s => ({
            id: s.id, agent: s.agent, title: s.acpSessionId && lockOf(s.agent, s.acpSessionId) ? 'Conversa trancada' : s.title,
            cwd: s.cwd, status: s.status, route: s.route || null,
            acpSessionId: s.acpSessionId || null, updatedAt: s.updatedAt,
        })),
        canDelete: canDeleteConversation(agent),
    });
}));

// A lista de conversas vem do SQL: uma consulta, sem ligar agente. O índice do disco acrescenta o que
// foi aberto fora do app (no máximo a cada 30 s; só relê arquivo que mudou).
const conversationIndex = { at: 0, seen: new Map() };
function refreshConversationIndex() {
    if (Date.now() - conversationIndex.at < 30000) return;
    conversationIndex.at = Date.now();
    for (const c of listOnDisk(HOME_DIR, conversationIndex.seen)) agentGateway.store.indexConversation(c);
    if (!conversationIndex.checked) { // só na primeira vez: as antigas, de antes deste índice
        conversationIndex.checked = true;
        for (const c of agentGateway.store.conversationsWithoutMessages()) {
            if (!hasConversationFile(c.agent, c.acp_session_id, HOME_DIR)) continue;
            const first = readTranscript(c.agent, c.acp_session_id, HOME_DIR, { limit: 100000 }).find(e => e.type === 'message.user');
            if (first) agentGateway.store.touchConversation(c.agent, c.acp_session_id, first.data.text);
        }
    }
}

function historyRows(agent, cwd) {
    refreshConversationIndex();
    return agentGateway.store.listConversations({ agent, cwd }).map(c => ({ sessionId: c.acp_session_id, cwd: c.cwd, title: c.title, updatedAt: c.updated_at, locked: !!c.lock_hash }));
}

// Pastas recentes para o seletor da conversa nova (só as que ainda existem)
app.get(BASE_PATH + '/api/agent-folders', agentRoute(async (req, res) => {
    refreshConversationIndex();
    const folders = agentGateway.store.recentFolders({ agent: String(req.query.agent || '') })
        .filter(f => { try { return fs.statSync(f).isDirectory(); } catch { return false; } });
    res.json({ folders: folders.slice(0, 8) });
}));

app.get(BASE_PATH + '/api/conversations', agentRoute(async (req, res) => {
    refreshConversationIndex();
    const agent = String(req.query.agent || '');
    const cwd = req.query.cwd ? path.resolve(HOME_DIR, String(req.query.cwd).replace(/^~(?=$|[\\/])/, HOME_DIR)) : null;
    const open = new Map(agentGateway.list().filter(s => s.agent === agent && s.acpSessionId).map(s => [s.acpSessionId, s]));
    // As trancadas ficam fora da lista; ?locked=1 lista só elas e pede o cofre aberto
    const wantLocked = req.query.locked === '1';
    if (wantLocked && !vaultOpen(req.get(LOCK_HEADER))) return res.status(423).json({ error: 'Digite a senha das conversas trancadas.', locked: true });
    const listed = agentGateway.store.listConversations({ agent, cwd, archived: req.query.archived === '1', locked: wantLocked });
    res.json({
        conversations: listed.map(c => {
            const s = open.get(c.acp_session_id);
            const locked = !!c.lock_hash;
            // Cofre aberto: as trancadas com a senha única mostram o nome de verdade
            const title = locked && c.lock_hash === conversationLock.VAULT ? c.realTitle : c.title;
            return { acpSessionId: c.acp_session_id, title, cwd: c.cwd,
                updatedAt: c.updated_at, origin: c.origin, unread: !!c.unread, archived: !!c.archived_at, locked,
                sessionId: s?.id || null, status: s && s.status !== 'stopped' ? s.status : null };
        }),
    });
}));

// Mudar o nome, arquivar, marcar como lida ou não lida
app.patch(BASE_PATH + '/api/conversations/:agent/:acp', agentRoute(async (req, res) => {
    const { agent, acp } = req.params;
    if (!agentGateway.store.getConversation(agent, acp)) return res.status(404).json({ error: 'Conversa não encontrada.' });
    const { title, archived, unread } = req.body || {};
    // Lida/não lida não mostra nada da conversa: vale sem a senha
    const onlyUnread = title === undefined && archived === undefined;
    if (!onlyUnread && !conversationOpen(agent, acp, req.get(LOCK_HEADER))) return lockedReply(res, agent, acp);
    if (typeof title === 'string') {
        const clean = title.trim().slice(0, 120);
        if (!clean) return res.status(400).json({ error: 'Nome vazio.' });
        agentGateway.renameConversation(agent, acp, clean);
    }
    agentGateway.store.updateConversation(agent, acp, {
        ...(typeof archived === 'boolean' ? { archived } : {}),
        ...(typeof unread === 'boolean' ? { unread } : {}),
    });
    res.json({ ok: true });
}));

// Desligar o agente; a conversa continua na lista e sobe de novo ao enviar
app.post(BASE_PATH + '/api/agent-sessions/:id/stop', agentRoute(async (req, res) => {
    agentGateway.requireSession(req.params.id);
    await agentGateway.stopAgent(req.params.id);
    res.json({ ok: true });
}));

// Apagar uma conversa do histórico do agente (vai para a lixeira); fecha se estiver aberta
app.delete(BASE_PATH + '/api/agent-history/:agent/:acpId', agentRoute(async (req, res) => {
    const { agent, acpId } = req.params;
    if (!conversationOpen(agent, acpId, req.get(LOCK_HEADER))) return lockedReply(res, agent, acpId);
    for (const s of agentGateway.list().filter(x => x.agent === agent && x.acpSessionId === acpId)) {
        await agentGateway.closeSession(s.id).catch(() => {});
    }
    // Some da lista para qualquer agente; o arquivo vai para a lixeira quando o agente usa arquivos
    if (!/^[\w-]{4,120}$/.test(acpId)) return res.status(400).json({ error: 'Conversa inválida.' });
    agentGateway.store.deleteConversation(agent, acpId);
    let trashed = null;
    try {
        trashed = deleteConversation(agent, acpId, HOME_DIR).trashed;
    } catch (e) {
        if (e.status !== 404 && e.status !== 501 && e.status !== 400) return res.status(e.status || 500).json({ error: e.message });
    }
    res.json({ ok: true, trashed });
}));

app.get(BASE_PATH + '/api/agent-sessions/:id', agentRoute(async (req, res) => {
    const session = agentGateway.get(req.params.id);
    if (!session) return res.status(404).json({ error: 'Sessão não encontrada.' });
    res.json(session);
}));

// Conversas anteriores de um agente numa pasta, sem abrir conversa (tela de escolha do menu Agente)
app.get(BASE_PATH + '/api/agent-history', agentRoute(async (req, res) => {
    const agent = String(req.query.agent || '');
    const def = agentGateway.agents[agent];
    if (!def || def.terminalOnly) return res.status(400).json({ error: 'Agente desconhecido.' });
    const cwd = path.resolve(HOME_DIR, String(req.query.cwd || '~').replace(/^~(?=$|[\\/])/, HOME_DIR));
    let isDir = false;
    try { isDir = fs.statSync(cwd).isDirectory(); } catch { /* não existe */ }
    if (!isDir) return res.status(400).json({ error: 'Pasta não encontrada.' });
    res.json({ sessions: historyRows(agent, cwd) });
}));

// Os turnos anteriores a `before` (a conversa sobe aos poucos)
app.get(BASE_PATH + '/api/agent-sessions/:id/older', agentRoute(async (req, res) => {
    const session = agentGateway.get(req.params.id);
    if (!session) return res.status(404).json({ error: 'Sessão não encontrada.' });
    const before = Math.max(0, Number(req.query.before) || 0);
    const transcript = transcriptOf(session);
    const events = transcript.length
        ? (() => { const r = turnRange(userStarts(transcript), before); return { r, list: transcript.slice(r.from ?? 0, r.to ?? undefined) }; })()
        : (() => { const r = turnRange(agentGateway.store.turnStarts(session.id), before); return { r, list: agentGateway.store.eventsRange(session.id, r.from, r.to) }; })();
    res.json({ events: compactEvents(events.list.filter(e => !STATE_ONLY.test(e.type)), { keepState: false }), firstTurn: events.r.firstTurn });
}));

app.get(BASE_PATH + '/api/agent-sessions/:id/history', agentRoute(async (req, res) => {
    const session = agentGateway.get(req.params.id);
    if (!session) return res.status(404).json({ error: 'Sessão não encontrada.' });
    res.json({ sessions: historyRows(session.agent, session.cwd) });
}));

// The turn runs in the background: its progress arrives as events on the tab's socket
app.post(BASE_PATH + '/api/agent-sessions/:id/prompt', agentRoute(async (req, res) => {
    const body = req.body || {};
    const text = String(body.text || '');
    // Pasted/attached images (base64); the body of this route may have up to 40 MB
    const images = Array.isArray(body.images) ? body.images.slice(0, 5).map(i => ({ mimeType: String(i && i.mimeType), data: String(i && i.data) })) : [];
    if (!text.trim() && !images.length) return res.status(400).json({ error: 'Mensagem vazia.' });
    await agentGateway.ensureRuntime(req.params.id); // é aqui que o agente sobe
    // Agent busy: the message waits in the session queue (sent when the turn ends)
    const result = agentGateway.enqueue(req.params.id, text, { images });
    res.status(202).json({ success: true, ...result });
}));

app.delete(BASE_PATH + '/api/agent-sessions/:id/queue/:item', agentRoute(async (req, res) => {
    res.json({ removed: agentGateway.dequeue(req.params.id, req.params.item) });
}));

app.post(BASE_PATH + '/api/agent-sessions/:id/cancel', agentRoute(async (req, res) => {
    agentGateway.cancel(req.params.id);
    res.json({ success: true });
}));

// Troca a rota da conversa (Direto / Economia / Outros modelos), retomando a mesma conversa
app.post(BASE_PATH + '/api/agent-sessions/:id/route', agentRoute(async (req, res) => {
    const route = String((req.body || {}).route || '');
    if (!ROUTES[route]) return res.status(400).json({ error: 'Rota desconhecida.' });
    res.json(await agentGateway.setRoute(req.params.id, route));
}));

app.post(BASE_PATH + '/api/agent-sessions/:id/mode', agentRoute(async (req, res) => {
    await agentGateway.setMode(req.params.id, String((req.body || {}).modeId || ''));
    res.json(agentGateway.get(req.params.id));
}));

app.post(BASE_PATH + '/api/agent-sessions/:id/config', agentRoute(async (req, res) => {
    const { configId, value } = req.body || {};
    await agentGateway.setConfigOption(req.params.id, String(configId || ''), value);
    res.json(agentGateway.get(req.params.id));
}));

app.post(BASE_PATH + '/api/agent-sessions/:id/permission', agentRoute(async (req, res) => {
    const { permissionId, optionId } = req.body || {};
    const ok = agentGateway.respondPermission(req.params.id, String(permissionId || ''), {
        optionId: optionId ? String(optionId) : null,
        answeredBy: req.ip || null,
    });
    if (!ok) return res.status(410).json({ error: 'Essa permissão já foi respondida.' });
    res.json({ success: true });
}));

app.post(BASE_PATH + '/api/agent-sessions/:id/resume', agentRoute(async (req, res) => {
    res.json(await agentGateway.resumeSession(req.params.id));
}));

/**
 * Agent tab socket: replays the session's events after ?since=<seq>, then streams new ones.
 * Actions (prompt, permission...) go through the REST routes above.
 */
/**
 * O conteúdo de uma conversa de fora do app: a cópia no SQL enquanto o original não mudar. Se o
 * original sumir, a cópia continua valendo: a conversa segue visível.
 */
function conversationContent(agent, acp) {
    const store = agentGateway.store;
    const saved = store.getTranscript(agent, acp);
    const stamp = transcriptStamp(agent, acp, HOME_DIR);
    if (saved && (stamp === null || saved.stamp === stamp)) return saved.events;
    const events = readTranscript(agent, acp, HOME_DIR, { limit: 20000 });
    if (events.length) store.saveTranscript(agent, acp, stamp, events);
    return events.length ? events : (saved?.events || []);
}

/** Copia para o SQL as conversas antigas da lista, uma a uma, sem travar o servidor. */
function archiveOldConversations() {
    refreshConversationIndex();
    const queue = agentGateway.store.conversationsToArchive();
    let saved = 0;
    const next = () => {
        const c = queue.shift();
        if (!c) return debugLog(`Conversas antigas no SQL: ${saved} atualizadas.`);
        const before = agentGateway.store.getTranscript(c.agent, c.acp_session_id)?.stamp;
        try {
            conversationContent(c.agent, c.acp_session_id);
            if (agentGateway.store.getTranscript(c.agent, c.acp_session_id)?.stamp !== before) saved++;
        } catch (e) {
            debugLog(`Conversa antiga ${c.acp_session_id}: ${e.message}`);
        }
        setImmediate(next);
    };
    next();
}
setTimeout(archiveOldConversations, 5000).unref?.();

/** Conversa de fora do app: o texto vem do agente (ele escreve no mesmo arquivo ao continuar). */
function transcriptOf(session) {
    const stored = agentGateway.store.getSession(session.id);
    if (!session.acpSessionId || !(stored.from_disk || !agentGateway.store.hasUserMessages(session.id))) return [];
    return conversationContent(session.agent, session.acpSessionId);
}

const userStarts = events => events.reduce((all, e, i) => (e.type === 'message.user' && all.push(i), all), []);

/** O fim da conversa, que é o que aparece ao abrir; o painel lateral recebe o resumo da conversa toda. */
function openingHistory(session) {
    const store = agentGateway.store;
    const lastSeq = store.lastSeq(session.id);
    const transcript = transcriptOf(session);
    if (transcript.length) {
        const { from, firstTurn } = turnRange(userStarts(transcript));
        return {
            history: { transcript: true, meta: store.latestState(session.id), events: compactEvents(transcript.slice(from ?? 0), { keepState: false }), firstTurn, lastSeq },
            side: sideSummary(transcript),
        };
    }
    const starts = store.turnStarts(session.id);
    const { from, firstTurn } = turnRange(starts);
    return {
        history: {
            transcript: false,
            title: from !== null && !session.title ? String(store.eventsRange(session.id, starts[0], starts[0] + 1)[0]?.data?.text || '').slice(0, 60) : null,
            meta: from === null ? [] : store.latestState(session.id, from),
            events: compactEvents(store.eventsRange(session.id, from)),
            firstTurn,
            lastSeq,
        },
        side: sideSummary(store.sideEvents(session.id)),
    };
}

const EVENT_PAGE = 5000; // o tamanho do bloco de AgentStore.eventsSince

/**
 * Conversa aberta para ver, que continua fora do app (no terminal): o que o agente grava no arquivo
 * dele chega a esta tela. Enquanto o agente daqui trabalha, os eventos já cuidam disso.
 */
function watchTranscript(ws, row, send) {
    const read = () => {
        const s = agentGateway.get(row.url);
        return s?.acpSessionId ? transcriptStamp(s.agent, s.acpSessionId, HOME_DIR) : null;
    };
    let stamp = read();
    const timer = setInterval(() => {
        const session = agentGateway.get(row.url);
        if (!session || session.status === 'thinking' || session.status === 'waiting_permission') return;
        const now = read();
        if (now === null || now === stamp) return;
        stamp = now;
        try {
            const { history, side } = openingHistory(session);
            if (!history.transcript) return;
            send({ type: 'agent-history', ...history, reset: true });
            send({ type: 'agent-side', events: side });
        } catch (e) {
            debugLog(`Conversa ${row.url}: ${e.message}`);
        }
    }, 4000);
    timer.unref?.();
    ws.on('close', () => clearInterval(timer));
}

function attachAgentTab(ws, row, since, key = '') {
    const send = message => {
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
    };
    // Conversa trancada: nada do conteúdo sai sem a chave (a tela pede a senha e reconecta com ela)
    const locked = agentGateway.get(row.url);
    if (locked?.acpSessionId && !conversationOpen(locked.agent, locked.acpSessionId, key)) {
        const conv = agentGateway.store.getConversation(locked.agent, locked.acpSessionId);
        send({ type: 'agent-locked', agent: locked.agent, acpSessionId: locked.acpSessionId, title: conv?.custom_title || null });
        ws.close(4423, 'locked');
        return;
    }
    const tracked = { ws, row, key };
    agentTabSockets.add(tracked);
    sessions.sockets.add(ws);
    const onEvent = event => {
        if (event.sessionId === row.url) send({ type: 'agent-event', event });
    };
    agentGateway.on('event', onEvent);
    ws.on('close', () => {
        sessions.sockets.delete(ws);
        agentTabSockets.delete(tracked);
        agentGateway.off('event', onEvent);
    });
    const session = agentGateway.get(row.url);
    if (!session) {
        send({ type: 'agent-missing' });
        return;
    }
    send({ type: 'agent-session', session });
    // O navegador não enxerga a conexão morta (celular que dormiu): ele pergunta, e daqui responde
    ws.on('message', data => {
        try {
            if (JSON.parse(data).type === 'app-ping') send({ type: 'app-pong' });
        } catch { /* não é para cá */ }
    });
    if (since) {
        // Em blocos: quem ficou muito tempo fora recebe tudo, não só o primeiro bloco
        for (let from = since, list; (list = agentGateway.events(row.url, from)).length;) {
            for (const event of list) send({ type: 'agent-event', event });
            from = list[list.length - 1].seq;
            if (list.length < EVENT_PAGE) break;
        }
    } else {
        const { history, side } = openingHistory(session);
        send({ type: 'agent-history', ...history });
        send({ type: 'agent-side', events: side });
        if (history.transcript) watchTranscript(ws, row, send);
    }
    send({ type: 'ready' });
}

// Declared before "/:id" so "order" isn't taken for an id
app.put(BASE_PATH + '/api/sessions/order', (req, res) => {
    sessions.setOrder((req.body || {}).ids);
    res.json({ success: true });
});

app.patch(BASE_PATH + '/api/sessions/:id', (req, res) => {
    const body = req.body || {};
    if (body.agentSession !== undefined) {
        // Só outra conversa do MESMO agente, e que exista
        const tab = sessionStore.get(req.params.id);
        const from = tab && tab.kind === 'agent' ? agentGateway.get(tab.url) : null;
        const to = agentGateway.get(String(body.agentSession));
        if (!tab || tab.kind !== 'agent' || !to || to.status === 'closed' || (from && from.agent !== to.agent)) {
            return res.status(400).json({ error: 'Conversa inválida para esta aba.' });
        }
    }
    const updated = sessions.update(req.params.id, body);
    if (!updated) return res.status(404).json({ error: 'Session not found' });
    res.json(updated);
});

// Closing a tab: the only action that kills its shell (or closes its browser page)
app.delete(BASE_PATH + '/api/sessions/:id', (req, res) => {
    const row = sessionStore.get(req.params.id);
    if (row && row.kind === 'browser') {
        browsers.closePage(row.id);
        liveWatches.get(row.id)?.();
        liveWatches.delete(row.id);
    }
    if (row && row.kind === 'agent' && row.url) {
        agentGateway.stopAgent(row.url).catch(e => debugLog('Stopping agent:', e.message));
    }
    if (!sessions.close(req.params.id)) return res.status(404).json({ error: 'Session not found' });
    res.json({ success: true });
});

// Removes a closed session from "recent"
app.delete(BASE_PATH + '/api/recent/:id', (req, res) => {
    sessions.forget(req.params.id);
    res.json({ success: true });
});

// ---------- Files (the "Arquivos" tabs) ----------
const one = value => (Array.isArray(value) ? value[0] : value);
const many = value => (value === undefined ? [] : Array.isArray(value) ? value : [value]);

/** Wraps a files route: disabled check + errors as { error } with the right status. */
function filesRoute(handler) {
    return async (req, res) => {
        if (!FILES_ENABLED) return res.status(404).json({ error: 'Gerenciador de arquivos desligado.' });
        try {
            await handler(req, res);
        } catch (e) {
            const status = e instanceof FileError ? e.status : 500;
            if (status >= 500) console.error('Files error:', e);
            if (!res.headersSent) res.status(status).json({ error: e.message || 'Erro' });
            else res.destroy();
        }
    };
}

app.get(BASE_PATH + '/api/files/sources', filesRoute(async (req, res) => {
    res.json(await files.sources());
}));

app.get(BASE_PATH + '/api/files/list', filesRoute(async (req, res) => {
    res.json(await files.list(one(req.query.source), one(req.query.path)));
}));

app.get(BASE_PATH + '/api/files/stat', filesRoute(async (req, res) => {
    res.json(await files.stat(one(req.query.source), one(req.query.path)));
}));

app.get(BASE_PATH + '/api/files/size', filesRoute(async (req, res) => {
    res.json(await files.folderSize(one(req.query.source), one(req.query.path)));
}));

app.get(BASE_PATH + '/api/files/search', filesRoute(async (req, res) => {
    res.json(await files.search(one(req.query.source), one(req.query.path), one(req.query.q)));
}));

// Raw file (preview, <img>/<video> sources, download with ?download=1)
app.get(BASE_PATH + '/api/files/raw', filesRoute(async (req, res) => {
    await files.send(req, res, one(req.query.source), one(req.query.path), { download: one(req.query.download) === '1' });
}));

// Folder or several items as .tar.gz (?path=<folder>&names=a&names=b)
app.get(BASE_PATH + '/api/files/archive', filesRoute(async (req, res) => {
    await files.sendArchive(res, one(req.query.source), one(req.query.path), many(req.query.names));
}));

// Temporary address to run an HTML file in the chat viewer (sandboxed: scripts/html-preview.js)
const htmlPreview = new HtmlPreview({ home: HOME_DIR });
app.post(BASE_PATH + '/api/files/preview-link', filesRoute(async (req, res) => {
    const target = files.resolve('local', String(req.body?.path || ''));
    const { token, name } = htmlPreview.create(target);
    res.json({ url: `${BASE_PATH}/preview/${token}/${encodeURIComponent(name)}` });
}));
app.get(BASE_PATH + '/preview/:token/{*rest}', (req, res) => {
    const rest = Array.isArray(req.params.rest) ? req.params.rest.join('/') : String(req.params.rest || '');
    const found = FILES_ENABLED ? htmlPreview.resolve(req.params.token, rest) : null;
    if (!found) return res.status(404).end();
    res.set('Content-Security-Policy', HTML_SANDBOX);
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'no-referrer');
    res.set('Cache-Control', 'no-store');
    if (HTML_RE.test(found.rel)) {
        return fs.promises.readFile(path.join(found.root, found.rel), 'utf8')
            .then(html => res.type('html').send(withExternalLinks(html)))
            .catch(() => res.status(404).end());
    }
    res.sendFile(found.rel, { root: found.root, dotfiles: 'allow' }, err => {
        if (err && !res.headersSent) res.status(404).end();
    });
});

app.get(BASE_PATH + '/api/files/text', filesRoute(async (req, res) => {
    res.json(await files.readText(one(req.query.source), one(req.query.path)));
}));

app.put(BASE_PATH + '/api/files/text', filesRoute(async (req, res) => {
    const { source, path: filePath, text, expectMtime, force } = req.body || {};
    res.json(await files.writeText(source, filePath, text, { expectMtime, force: !!force }));
}));

// Upload: the request body is the file itself (no multipart), streamed to disk/rclone
app.post(BASE_PATH + '/api/files/upload', filesRoute(async (req, res) => {
    const result = await files.upload(req, one(req.query.source), one(req.query.path), one(req.query.name), {
        overwrite: one(req.query.overwrite) === '1',
    });
    res.status(201).json(result);
}));

app.post(BASE_PATH + '/api/files/op', filesRoute(async (req, res) => {
    const b = req.body || {};
    switch (b.op) {
        case 'mkdir': return res.json(await files.mkdir(b.source, b.path, b.name));
        case 'touch': return res.json(await files.touch(b.source, b.path, b.name));
        case 'rename': return res.json(await files.rename(b.source, b.path, b.name));
        case 'delete': return res.json(await files.remove(b.source, many(b.paths)));
        case 'copy':
        case 'move':
            return res.json(await files.transfer(many(b.items), b.dest || {}, { move: b.op === 'move' }));
        default:
            return res.status(400).json({ error: 'Operação desconhecida.' });
    }
}));

// Favorite folders (sidebar), shared by every device
app.get(BASE_PATH + '/api/files/favorites', filesRoute(async (req, res) => {
    const row = sessionStore.db.prepare(`SELECT value FROM meta WHERE key = 'files_favorites'`).get();
    let list = [];
    try {
        list = row ? JSON.parse(row.value) : [];
    } catch { /* reset */ }
    res.json(Array.isArray(list) ? list : []);
}));

app.put(BASE_PATH + '/api/files/favorites', filesRoute(async (req, res) => {
    const list = (Array.isArray(req.body) ? req.body : []).slice(0, 100)
        .filter(f => f && typeof f.path === 'string' && f.path.length <= 4096)
        .map(f => ({
            source: typeof f.source === 'string' ? f.source.slice(0, 200) : 'local',
            path: f.path,
            name: typeof f.name === 'string' ? f.name.slice(0, 100) : '',
        }));
    sessionStore.db.prepare(`INSERT INTO meta (key, value) VALUES ('files_favorites', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(JSON.stringify(list));
    res.json(list);
}));

// Which terminal the user is looking at (agents without MEUTERMINAL_TAB_ID open things beside it)
app.post(BASE_PATH + '/api/focus', (req, res) => {
    const row = sessionStore.get(String((req.body || {}).id || ''));
    if (row && row.status === 'open' && (!row.kind || row.kind === 'terminal')) lastFocusedTerminal = row.id;
    res.json({ success: true });
});

// ---------- Push notifications (with sound) ----------
const notifier = new PushNotifier({
    store: sessionStore,
    // VAPID contact: the app's HTTPS address (push services only accept https: or mailto:)
    subject: /^https:\/\//.test(BASE_URL) ? BASE_URL : 'mailto:noreply@meuterminal.app',
    log: (...args) => console.warn('[push]', ...args),
});

// Push (phone/desktop, even with the app closed): an agent is waiting for a permission.
agentGateway.on('event', (event) => {
    if (event.type !== 'permission.request') return;
    const session = agentGateway.get(event.sessionId);
    // Tapping the push opens this conversation's tab, not just the app (public/index.js reads ?tab=)
    const tab = sessionStore.listOpen().find(r => r.kind === 'agent' && r.url === event.sessionId);
    notifier.send({
        title: `${session ? session.agentLabel : 'Agente'} aguardando permissão`,
        body: event.data.title || 'Aprovar ação',
        tag: `agent-permission-${event.sessionId}`,
        url: tab ? `${BASE_PATH}/?tab=${encodeURIComponent(tab.id)}` : `${BASE_PATH}/`,
    }).catch(e => debugLog('Push (agent permission):', e.message));
});

app.get(BASE_PATH + '/api/push', (req, res) => {
    res.json({ publicKey: notifier.publicKey, devices: notifier.subscriptions().length });
});

app.post(BASE_PATH + '/api/push/subscribe', (req, res) => {
    try {
        const devices = notifier.subscribe((req.body || {}).subscription, req.get('user-agent'));
        res.json({ success: true, devices });
    } catch (e) {
        res.status(400).json({ error: e.message });
    }
});

app.post(BASE_PATH + '/api/push/unsubscribe', (req, res) => {
    notifier.unsubscribe(String((req.body || {}).endpoint || ''));
    res.json({ success: true, devices: notifier.subscriptions().length });
});

app.post(BASE_PATH + '/api/push/test', async (req, res) => {
    const result = await notifier.send({ title: 'MeuTerminal', body: 'Notificações funcionando neste aparelho.', url: BASE_PATH + '/' });
    res.json(result);
});

// ---------- Quick commands (managed in Settings, used from the shortcut bar) ----------
const commands = new CommandStore(sessionStore.db);

app.get(BASE_PATH + '/api/commands', (req, res) => {
    res.json(commands.list());
});

app.post(BASE_PATH + '/api/commands', (req, res) => {
    const created = commands.create(req.body || {});
    if (!created) return res.status(400).json({ error: 'Informe o comando.' });
    res.status(201).json(created);
});

app.patch(BASE_PATH + '/api/commands/:id', (req, res) => {
    const updated = commands.update(req.params.id, req.body || {});
    if (!updated) return res.status(404).json({ error: 'Command not found or empty' });
    res.json(updated);
});

app.delete(BASE_PATH + '/api/commands/:id', (req, res) => {
    if (!commands.remove(req.params.id)) return res.status(404).json({ error: 'Command not found' });
    res.json({ success: true });
});

// ---------- Backup (periodic snapshot of the database + configured folders, sent via rclone) ----------
const backupStore = new BackupStore(sessionStore.db);
const backupRunner = new BackupRunner({ store: backupStore, db: sessionStore.db, log: debugLog });
backupRunner.start();

app.get(BASE_PATH + '/api/backup', (req, res) => {
    res.json({ ...backupStore.get(), running: backupRunner.running });
});

app.put(BASE_PATH + '/api/backup', (req, res) => {
    res.json(backupStore.update(req.body || {}));
});

app.post(BASE_PATH + '/api/backup/run', async (req, res) => {
    try {
        res.json(await backupRunner.run('manual'));
    } catch (e) {
        res.status(400).json({ error: e.message });
    }
});

app.get(BASE_PATH + '/api/backup/history', (req, res) => {
    res.json(backupStore.history(Number(req.query.limit) || 20));
});

// ---------- Notes (the notes tab; every device reads and writes the same notes) ----------
const NOTES_DIR = NotesStore.resolveNotesDir({ dbPath: DB_PATH, home: os.homedir() });
const notes = new NotesStore(NOTES_DIR);
const notesFiles = new NotesAttachments(NOTES_DIR);
// One-time import from the old SQLite-backed notes (pre file-storage): see migrateFromSqlite()'s
// own comment for why this is safe to call on every boot.
const notesMigrated = NotesStore.migrateFromSqlite(sessionStore.db, notes);
if (notesMigrated) debugLog(`Migradas ${notesMigrated} anotações do SQLite antigo para arquivos .md em ${NOTES_DIR}`);

const notesRoute = handler => (req, res) => {
    if (!NOTES_ENABLED) return res.status(404).json({ error: 'Anotações desligadas.' });
    return handler(req, res);
};
// Tell the other devices (their notes tabs listen on the workspace socket) that something changed.
const notesChanged = id => sessions.broadcast({ type: 'notes', id });

app.get(BASE_PATH + '/api/notes', notesRoute((req, res) => {
    const trash = req.query.trash === '1';
    res.json({
        notes: notes.list({ q: req.query.q, tag: req.query.tag, trash }),
        tags: notes.tags(),
        trashCount: notes.trashCount(),
    });
}));

app.post(BASE_PATH + '/api/notes', notesRoute((req, res) => {
    const created = notes.create(req.body || {});
    notesChanged(created.id);
    res.status(201).json(created);
}));

// Must come before /api/notes/:id so "trash" is not read as an id
app.delete(BASE_PATH + '/api/notes/trash', notesRoute((req, res) => {
    const ids = notes.list({ trash: true }).map(n => n.id);
    const removed = notes.emptyTrash();
    ids.forEach(id => notesFiles.removeAll(id));
    if (removed) notesChanged(null);
    res.json({ success: true, removed });
}));

// Upload: the request body is the file itself (no multipart), streamed to disk - same convention as /api/files/upload
app.post(BASE_PATH + '/api/notes/:id/attachments', notesRoute(async (req, res) => {
    if (!notes.get(req.params.id)) return res.status(404).json({ error: 'Anotação não encontrada.' });
    try {
        const { name } = await notesFiles.save(req, req.params.id, String(one(req.query.name) || 'arquivo'));
        res.status(201).json({ name, url: `${BASE_PATH}/api/notes/${encodeURIComponent(req.params.id)}/attachments/${encodeURIComponent(name)}` });
    } catch (e) {
        res.status(e.status || 400).json({ error: e.message });
    }
}));

// Raw attachment (an <img src>, a download link...)
app.get(BASE_PATH + '/api/notes/:id/attachments/:name', notesRoute((req, res) => {
    const file = notesFiles.resolve(req.params.id, req.params.name);
    if (!file) return res.status(404).json({ error: 'Arquivo não encontrado.' });
    res.setHeader('Content-Type', notesFiles.mimeFor(req.params.name));
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    fs.createReadStream(file).pipe(res);
}));

app.get(BASE_PATH + '/api/notes/:id', notesRoute((req, res) => {
    const note = notes.get(req.params.id);
    if (!note) return res.status(404).json({ error: 'Anotação não encontrada.' });
    res.json(note);
}));

app.patch(BASE_PATH + '/api/notes/:id', notesRoute((req, res) => {
    const { baseUpdatedAt, ...patch } = req.body || {};
    const base = Number.isFinite(baseUpdatedAt) ? baseUpdatedAt : undefined;
    const result = notes.update(req.params.id, patch, base);
    if (!result) return res.status(404).json({ error: 'Anotação não encontrada.' });
    if (result.conflict) {
        return res.status(409).json({ error: 'Esta anotação foi alterada em outro aparelho.', note: result.note });
    }
    notesChanged(req.params.id);
    res.json(result.note);
}));

app.post(BASE_PATH + '/api/notes/:id/restore', notesRoute((req, res) => {
    if (!notes.restore(req.params.id)) return res.status(404).json({ error: 'Anotação não está na lixeira.' });
    notesChanged(req.params.id);
    res.json(notes.get(req.params.id));
}));

// Live note -> trash; note already in the trash -> deleted for good
app.delete(BASE_PATH + '/api/notes/:id', notesRoute((req, res) => {
    const id = req.params.id;
    if (!notes.trash(id)) {
        if (!notes.purge(id)) return res.status(404).json({ error: 'Anotação não encontrada.' });
        notesFiles.removeAll(id);
    }
    notesChanged(id);
    res.json({ success: true });
}));

// ---------- Webhooks (internal CRUD + manual run; the public /hooks/:slug route is phase 4-5) ----------
const webhooks = new WebhookStore(sessionStore.db);
const webhookRunner = new WebhookRunner({ store: webhooks, log: debugLog });

const webhooksRoute = handler => (req, res) => {
    if (!WEBHOOKS_ENABLED) return res.status(404).json({ error: 'Webhooks desligados.' });
    return handler(req, res);
};

app.get(BASE_PATH + '/api/webhooks/presets', webhooksRoute((req, res) => {
    res.json(webhookPresets.list());
}));

app.get(BASE_PATH + '/api/webhooks', webhooksRoute((req, res) => {
    res.json(webhooks.list());
}));

app.post(BASE_PATH + '/api/webhooks', webhooksRoute((req, res) => {
    if (!requireReauth(req, res)) return;
    let body = req.body || {};
    if (body.preset) {
        const p = webhookPresets.get(body.preset);
        if (p) body = { name: p.label, script: p.script, inputs: p.inputs, ...body };
    }
    const r = webhooks.create(body);
    if (!r.ok) return res.status(400).json({ error: r.error });
    res.status(201).json(r.webhook);
}));

app.get(BASE_PATH + '/api/webhooks/:id', webhooksRoute((req, res) => {
    const wh = webhooks.get(req.params.id);
    if (!wh) return res.status(404).json({ error: 'Webhook não encontrado.' });
    res.json(wh);
}));

app.put(BASE_PATH + '/api/webhooks/:id', webhooksRoute((req, res) => {
    // Only editing the script/inputs needs the step-up check (section 3.6.2) - toggling
    // enabled, renaming, changing the timeout etc. doesn't touch what the webhook runs.
    const touchesScript = req.body?.script !== undefined || req.body?.inputs !== undefined;
    if (touchesScript && !requireReauth(req, res)) return;
    const r = webhooks.update(req.params.id, req.body || {});
    if (!r.ok) return res.status(400).json({ error: r.error });
    res.json(r.webhook);
}));

app.delete(BASE_PATH + '/api/webhooks/:id', webhooksRoute((req, res) => {
    if (!webhooks.remove(req.params.id)) return res.status(404).json({ error: 'Webhook não encontrado.' });
    res.json({ success: true });
}));

app.post(BASE_PATH + '/api/webhooks/:id/duplicate', webhooksRoute((req, res) => {
    const r = webhooks.duplicate(req.params.id);
    if (!r) return res.status(404).json({ error: 'Webhook não encontrado.' });
    if (!r.ok) return res.status(400).json({ error: r.error });
    res.status(201).json(r.webhook);
}));

app.post(BASE_PATH + '/api/webhooks/:id/preview', webhooksRoute((req, res) => {
    const wh = webhooks.get(req.params.id);
    if (!wh) return res.status(404).json({ error: 'Webhook não encontrado.' });
    const result = resolveInputs(wh.inputs, { manual: req.body?.values || {} });
    if (!result.ok) return res.status(400).json({ error: result.error, input: result.input });
    const secretResult = webhooks.resolveSecrets(wh.id, wh.inputs, result.values);
    if (!secretResult.ok) return res.status(400).json({ error: secretResult.error, input: secretResult.input });
    res.json({ script: wh.script, cwd: wh.cwd, env: { ...result.values, MT_WEBHOOK_ID: wh.id, MT_TRIGGER: 'manual' } });
}));

app.post(BASE_PATH + '/api/webhooks/:id/run', webhooksRoute(async (req, res) => {
    const wh = webhooks.get(req.params.id);
    if (!wh) return res.status(404).json({ error: 'Webhook não encontrado.' });
    const result = resolveInputs(wh.inputs, { manual: req.body?.values || {} });
    if (!result.ok) return res.status(400).json({ error: result.error, input: result.input });
    const secretResult = webhooks.resolveSecrets(wh.id, wh.inputs, result.values);
    if (!secretResult.ok) return res.status(400).json({ error: secretResult.error, input: secretResult.input });
    const secretValues = wh.inputs.filter(i => i.type === 'secret').map(i => result.values[i.name]).filter(Boolean);
    try {
        res.json(await webhookRunner.run(wh, { trigger: 'manual', values: result.values, secretValues }));
    } catch (e) {
        res.status(400).json({ error: e.message });
    }
}));

app.get(BASE_PATH + '/api/webhooks/:id/runs', webhooksRoute((req, res) => {
    res.json(webhooks.runs(req.params.id, Number(req.query.limit) || 20));
}));

app.get(BASE_PATH + '/api/webhooks/:id/runs/:run', webhooksRoute((req, res) => {
    const run = webhooks.getRun(req.params.id, req.params.run);
    if (!run) return res.status(404).json({ error: 'Execução não encontrada.' });
    res.json(run);
}));

app.post(BASE_PATH + '/api/webhooks/:id/runs/:run/cancel', webhooksRoute((req, res) => {
    res.json({ success: webhookRunner.cancelActive(req.params.id) });
}));

app.get(BASE_PATH + '/api/webhooks/:id/tokens', webhooksRoute((req, res) => {
    if (!requireReauth(req, res)) return;
    if (!webhooks.get(req.params.id)) return res.status(404).json({ error: 'Webhook não encontrado.' });
    res.json(webhooks.listTokens(req.params.id));
}));

app.post(BASE_PATH + '/api/webhooks/:id/tokens', webhooksRoute((req, res) => {
    if (!requireReauth(req, res)) return;
    if (!webhooks.get(req.params.id)) return res.status(404).json({ error: 'Webhook não encontrado.' });
    res.status(201).json(webhooks.createToken(req.params.id, req.body?.name));
}));

app.delete(BASE_PATH + '/api/webhooks/:id/tokens/:tokenId', webhooksRoute((req, res) => {
    if (!webhooks.revokeToken(req.params.id, req.params.tokenId)) return res.status(404).json({ error: 'Token não encontrado.' });
    res.json({ success: true });
}));

app.put(BASE_PATH + '/api/webhooks/:id/hmac', webhooksRoute((req, res) => {
    if (!requireReauth(req, res)) return;
    if (!webhooks.get(req.params.id)) return res.status(404).json({ error: 'Webhook não encontrado.' });
    try {
        webhooks.setHmacSecret(req.params.id, req.body?.secret ? String(req.body.secret).slice(0, 500) : null);
        res.json({ success: true });
    } catch (e) {
        res.status(400).json({ error: e.message });
    }
}));

app.put(BASE_PATH + '/api/webhooks/:id/secrets/:name', webhooksRoute((req, res) => {
    if (!requireReauth(req, res)) return;
    if (!webhooks.get(req.params.id)) return res.status(404).json({ error: 'Webhook não encontrado.' });
    if (!/^[A-Z_][A-Z0-9_]*$/.test(req.params.name)) return res.status(400).json({ error: 'Nome de input inválido.' });
    try {
        webhooks.setSecretInput(req.params.id, req.params.name, String(req.body?.value ?? '').slice(0, 1000));
        res.json({ success: true });
    } catch (e) {
        res.status(400).json({ error: e.message });
    }
}));

app.get(BASE_PATH + '/api/webhooks/:id/versions', webhooksRoute((req, res) => {
    res.json(webhooks.versions(req.params.id));
}));

// ---------- Webhooks: public trigger route (phases 4-5) ----------
// Bearer token (default) or HMAC signature (opt-in per webhook, section 3.5). Everything here
// answers the same generic 404 for "wrong token" and "webhook doesn't exist" (section 3.7), so a
// failed call can't be used to discover which slugs are registered.
// Separate counters from the login (same shape: 5 failures -> locked for LOCKOUT_TIME)
const webhookLimiter = new AttemptLimiter({ max: 5, lockoutMs: LOCKOUT_TIME });

// HMAC mode replay protection (section 3.5): an X-Request-Id/Idempotency-Key seen in the last
// 24h is treated as a repeat and ignored (still answered 202, so retries by the sender are safe).
const webhookSeenRequestIds = new Map(); // id -> firstSeenAt
const REPLAY_WINDOW_MS = 24 * 60 * 60 * 1000;

// Per-webhook rate limit (ratePerMin). Checked and recorded synchronously here, in memory - not
// via webhook_runs/recentRunCount(), because a run is only written to that table once its turn in
// webhookRunner's queue comes up (webhookRunner.enqueue() defers the actual store.createRun() call
// to a microtask), so two requests arriving close together could both read the same stale count
// before either one's run had landed. A plain timestamp array has no such lag.
const webhookRunWindows = new Map(); // webhookId -> timestamps (ms) of triggers in the last 60s
function checkAndRecordRate(webhookId, limit) {
    const windowStart = Date.now() - 60000;
    const arr = (webhookRunWindows.get(webhookId) || []).filter(t => t > windowStart);
    if (arr.length >= limit) {
        webhookRunWindows.set(webhookId, arr);
        return false;
    }
    arr.push(Date.now());
    webhookRunWindows.set(webhookId, arr);
    return true;
}

function tailLines(text, n = 20) {
    return String(text || '').split('\n').slice(-n).join('\n');
}

app.post(BASE_PATH + '/hooks/:slug', async (req, res) => {
    if (!WEBHOOKS_ENABLED) return res.status(404).json({ error: 'nao_encontrado' });
    const ip = req.ip;
    if (webhookLimiter.isLockedOut(ip)) return res.status(429).json({ error: 'limite' });

    const fail = () => { webhookLimiter.record(ip); return res.status(404).json({ error: 'nao_encontrado' }); };

    const wh = webhooks.getBySlug(String(req.params.slug || '').toLowerCase());
    if (!wh || !wh.enabled) return fail();

    if (wh.allowedIps?.length && !wh.allowedIps.includes(ip)) return fail();

    let tokenId = null;
    if (wh.authMode === 'hmac') {
        const secret = webhooks.getHmacSecret(wh.id);
        const sigHeader = req.get('X-Hub-Signature-256') || req.get('X-Signature-256');
        if (!secret || !req.rawBody || !verifyHmacSignature(req.rawBody, sigHeader, secret)) return fail();
        const requestId = req.get('X-Request-Id') || req.get('Idempotency-Key');
        if (requestId) {
            const now = Date.now();
            const seenAt = webhookSeenRequestIds.get(requestId);
            if (seenAt && now - seenAt < REPLAY_WINDOW_MS) return res.status(202).json({ run_id: null, status: 'duplicado' });
            webhookSeenRequestIds.set(requestId, now);
        }
    } else {
        const m = /^Bearer\s+(\S+)$/.exec(req.get('Authorization') || '');
        if (!m) return fail();
        const found = webhooks.findByToken(wh.slug, m[1]);
        if (!found) return fail();
        tokenId = found.tokenId;
    }
    webhookLimiter.reset(ip);

    if (!checkAndRecordRate(wh.id, wh.ratePerMin || 6)) return res.status(429).json({ error: 'limite' });

    const result = resolveInputs(wh.inputs, { body: req.body || {}, query: req.query, headers: req.headers });
    if (!result.ok) return res.status(400).json({ error: 'input_invalido', input: result.input });
    const secretResult = webhooks.resolveSecrets(wh.id, wh.inputs, result.values);
    if (!secretResult.ok) return res.status(500).json({ error: 'webhook_mal_configurado' });
    const secretValues = wh.inputs.filter(i => i.type === 'secret').map(i => result.values[i.name]).filter(Boolean);

    let queued;
    try {
        queued = webhookRunner.enqueue(wh, { trigger: 'http', sourceIp: ip, tokenId, values: result.values, secretValues });
    } catch (e) {
        return res.status(429).json({ error: 'limite' });
    }

    const waitSec = Math.min(Math.max(0, Number(req.query.wait) || 0), 30);
    if (waitSec > 0) {
        const timeout = new Promise(resolve => setTimeout(() => resolve(null), waitSec * 1000));
        const finished = await Promise.race([queued.done, timeout]).catch(() => null);
        if (finished) {
            return res.json({ run_id: queued.runId, status: finished.status, exit_code: finished.exitCode, output: tailLines(finished.output) });
        }
    }
    res.status(202).json({ run_id: queued.runId, status: 'queued' });
});

// Logout endpoint
app.post(BASE_PATH + '/logout', (req, res) => {
    debugLog('Logout request received');
    
    const cookieOptions = {
        httpOnly: true,
        secure: req.secure || (BASE_URL.startsWith('https') && NODE_ENV === 'production'),
        sameSite: 'strict',
        path: BASE_PATH || '/',  // Match the path used when setting cookies
        expires: new Date(0),    // Immediately expire the cookie
        maxAge: 0               // Belt and suspenders - also set maxAge to 0
    };
    
    // Clear all auth cookies with consistent options
    res.clearCookie(`${projectName}_PIN`, cookieOptions);
    res.clearCookie(AUTH_COOKIE, cookieOptions);
    res.clearCookie('connect.sid', cookieOptions);
    
    // Destroy the session and wait for it to be destroyed before sending response
    req.session.destroy((err) => {
        if (err) {
            debugLog('Error destroying session:', err);
            return res.status(500).json({ success: false, error: 'Failed to logout properly' });
        }
        debugLog('Session and cookies cleared successfully');
        res.json({ success: true });
    });
});

// WebSocket server configuration
// ---------- Claude bridge (routes/remote.js) ----------

/** Email + password (+ 2FA) check for the bridge's consent page: same rules as POST /login. */
function verifyLoginCredentials({ email, password, code }) {
    if (AUTH_MODE !== 'email') return { error: 'Login por email desligado.' };
    const emailOk = typeof email === 'string' && safeEqual(email.trim().toLowerCase(), AUTH_EMAIL);
    const passwordOk = typeof password === 'string' && safeEqual(password, AUTH_PASSWORD);
    if (!emailOk || !passwordOk) return { error: 'Email ou senha incorretos.' };
    if (totp) {
        if (typeof code !== 'string' || !code.trim()) return { needCode: true };
        if (!totp.verify(code)) return { needCode: true, error: 'Código inválido ou já usado.' };
    }
    return { ok: true };
}

registerRemote(app, {
    enabled: REMOTE_MCP_ENABLED,
    disabledReason: REMOTE_MCP_DISABLED_REASON,
    basePath: BASE_PATH,
    baseUrl: BASE_URL,
    db: sessionStore.db,
    fingerprint: tokens.fingerprint,
    verifyCredentials: verifyLoginCredentials,
    twoFactor: !!totp,
    requireReauth,
    lockoutMs: LOCKOUT_TIME,
    sessions,
    notes: NOTES_ENABLED ? notes : null,
    notesChanged,
    notifier: () => notifier,
    localTools: REMOTE_MCP_ENABLED ? createMcpTools(mcpDeps) : null,
    browserAvailable: browsers.available,
    prefs: {
        get: key => { const v = sessionStore.getMeta(key); try { return JSON.parse(v); } catch { return v; } },
        set: (key, value) => sessionStore.setMeta(key, JSON.stringify(value)),
    },
    dataDir: path.dirname(DB_PATH),
    publicDir: PUBLIC_DIR,
    version: APP_VERSION,
    env: process.env,
    log: debugLog,
});

const wss = new WebSocketServer({ 
    server,
    verifyClient: (info, callback) => {
        debugLog('Verifying WebSocket connection from:', info.req.headers.origin);
        
        const origin = info.req.headers.origin;
        // Same origin as the app (cross-site WebSocket hijacking) and the configured list
        const isOriginValid = isSameOrigin(info.req) && validateOrigin(origin);
        if (isOriginValid) callback(true); // allow the connection
        else {
            console.warn("Blocked connection from origin:", {origin});
            callback(false, 403, 'Forbidden'); // reject the connection
        }
    }
});

// WebSocket connection handling
wss.on('connection', (ws, req) => {
    debugLog('New WebSocket connection attempt');
    
    // Keep track of connection status
    ws.isAlive = true;
    
    // Setup ping/pong heartbeat
    ws.on('pong', () => {
        ws.isAlive = true;
        debugLog('Received pong from client');
    });

    // Handle connection errors
    ws.on('error', (error) => {
        debugLog('WebSocket error:', error);
        ws.terminate();
    });

    // Optional starting directory requested by the client (?cwd=...)
    const requestedCwd = getRequestedCwd(req);

    // ?session=<id>: attach to a persistent server-side session (current client).
    // Without it: legacy one-shot terminal, kept for pages still cached by old versions.
    const connect = () => {
        const params = new URL(req.url, 'http://localhost').searchParams;
        const sessionId = params.get('session');
        const row = sessionId ? sessionStore.get(sessionId) : null;
        const panel = params.get('panel');
        if (panel) {
            // Painel completo de um complemento (Configurações → Complementos): o Chromium do
            // servidor abre o painel do serviço local já com a sessão feita; não vira aba.
            attachAddonPanel(ws, panel, params).catch(e => {
                if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'status', message: e.message }));
                ws.close(1011, 'Painel indisponível');
            });
            return;
        }
        if (row && row.status === 'open' && row.kind === 'browser') {
            debugLog('Attaching to browser tab', sessionId);
            // Also receives "tab list changed" notices, like terminal tabs
            sessions.sockets.add(ws);
            ws.on('close', () => sessions.sockets.delete(ws));
            browsers.attach(ws, row, {
                width: params.get('width'),
                height: params.get('height'),
                dpr: params.get('dpr'),
                mobile: params.get('mobile') === '1',
                quality: params.get('quality'),
                visible: params.get('visible') !== '0',
            });
        } else if (row && row.status === 'open' && row.kind === 'agent') {
            attachAgentTab(ws, row, Math.max(0, Number(params.get('since')) || 0), String(params.get('unlock') || ''));
        } else if (row && row.status === 'open' && (row.kind === 'files' || row.kind === 'notes')) {
            // File and notes tabs use HTTP; the socket only carries notices (MCP open-tab, notes changed...)
            sessions.sockets.add(ws);
            ws.on('close', () => sessions.sockets.delete(ws));
            ws.send(JSON.stringify({ type: 'ready' }));
        } else if (sessionId) {
            debugLog('Attaching to session', sessionId);
            sessions.attach(ws, sessionId, { cols: params.get('cols'), rows: params.get('rows') });
        } else {
            createTerminal(ws, requestedCwd);
        }
    };

    // No login configured: allow the connection
    if (!isAuthRequired) {
        debugLog('No login required, connecting');
        connect();
        return;
    }

    if (!req.headers.cookie) {
        debugLog('No cookies found, closing connection');
        ws.close(1008, 'Authentication required'); // Use 1008 for policy violation
        return;
    }

    // Parse the cookies (split on the first "=" only: values may contain "=")
    const parsedCookies = {};
    req.headers.cookie.split(';').forEach(cookie => {
        const index = cookie.indexOf('=');
        if (index === -1) return;
        const name = cookie.slice(0, index).trim();
        try {
            parsedCookies[name] = decodeURIComponent(cookie.slice(index + 1).trim());
        } catch {
            parsedCookies[name] = cookie.slice(index + 1).trim();
        }
    });

    // Check the auth cookie for the active mode (signed token or PIN)
    if (!hasValidAuthCookie(parsedCookies)) {
        debugLog('Invalid auth cookie, closing connection');
        ws.close(1008, 'Authentication required'); // Use 1008 for policy violation
        return;
    }

    debugLog('Authentication successful, connecting');
    connect();
});

/** Spawns a shell process (real PTY, or the simulated one in demo mode). */
function spawnShell({ id, cwd, cols = 80, rows = 24 }) {
    return ptyModule.spawn(SHELL, agentRcFile && !DEMO_MODE ? ['--rcfile', agentRcFile] : [], {
        name: 'xterm-256color',
        cols,
        rows,
        cwd: DEMO_MODE ? '/home/demo' : cwd,
        // The app's own secrets (login, webhook key...) never reach the shell: scripts/child-env.js
        env: childEnv({
            TERM: 'xterm-256color',
            COLORTERM: 'truecolor',
            LANG: 'en_US.UTF-8',
            // Force buffer flushing for better alternate buffer handling
            STDBUF: 'L',
            // Ensure proper handling of alternate buffer in applications
            TERM_PROGRAM: 'xterm-256color',
            // Rota padrão do terminal (Configurações → Complementos): Headroom ou OmniRoute
            ...terminalRouteEnv(),
            // Agents in this shell can call MeuTerminal's MCP (open_url, screenshot...)
            MEUTERMINAL_MCP_URL: MCP_URL,
            MEUTERMINAL_MCP_TOKEN: MCP_TOKEN,
            // Which tab this shell is (agents pass it to the MCP to open things beside it)
            ...(id ? { MEUTERMINAL_TAB_ID: id } : {}),
            // Agent UI: shims first on PATH + where they ask "usar o modo UI?" (scripts/agents/)
            ...(AGENT_UI_ENABLED ? {
                PATH: `${AGENT_SHIM_DIR}${path.delimiter}${process.env.PATH || ''}`,
                MEUTERMINAL_API_URL: `http://127.0.0.1:${PORT}${BASE_PATH}/api`,
            } : {})
        })
    });
}

/** Static facts about a shell, shown in the status bar. */
function shellInfo(pty, cwd) {
    return {
        shell: DEMO_MODE ? 'demo' : path.basename(SHELL).replace(/\.exe$/i, ''),
        pid: pty.pid,
        cwd: DEMO_MODE ? '/home/demo' : cwd,
        home: HOME_DIR,
        platform: DEMO_MODE ? 'demo' : os.platform()
    };
}

/**
 * Reads the optional ?cwd= query parameter from the WebSocket upgrade request.
 * The client is already authenticated and gets a full shell, so this grants no
 * extra access - it only saves the user a `cd`. Invalid paths fall back to HOME.
 */
function getRequestedCwd(req) {
    try {
        const url = new URL(req.url, 'http://localhost');
        const cwd = url.searchParams.get('cwd');
        if (!cwd || cwd.length > 4096) return null;
        const resolved = path.resolve(cwd.replace(/^~(?=$|\/)/, os.homedir()));
        return fs.statSync(resolved).isDirectory() ? resolved : null;
    } catch {
        return null;
    }
}

/**
 * Best-effort lookup of the shell's current directory and foreground process.
 * Only possible on Linux (via /proc) - elsewhere returns nulls so the UI can
 * simply hide the information instead of showing something wrong.
 */
function getProcessInfo(term) {
    if (DEMO_MODE) {
        return { cwd: term.currentDirectory || null, process: null };
    }
    if (os.platform() !== 'linux') {
        return { cwd: null, process: null };
    }
    const info = { cwd: null, process: null };
    try {
        info.cwd = fs.readlinkSync(`/proc/${term.pid}/cwd`);
    } catch { /* process may have exited */ }
    try {
        // Field 8 of /proc/<pid>/stat is the foreground process group of the tty.
        // The command name can contain spaces, so split after the last ')'.
        const stat = fs.readFileSync(`/proc/${term.pid}/stat`, 'utf8');
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        const tpgid = parseInt(fields[5], 10);
        if (tpgid > 0 && tpgid !== term.pid) {
            info.process = fs.readFileSync(`/proc/${tpgid}/comm`, 'utf8').trim();
        }
    } catch { /* not critical */ }
    info.branch = info.cwd ? getGitBranch(info.cwd) : null;
    return info;
}

/**
 * Finds the git branch for a directory by reading .git/HEAD walking up the tree.
 * Plain file reads - no git binary needed, cheap enough to run after each command.
 */
function getGitBranch(dir) {
    let current = dir;
    for (let i = 0; i < 40; i++) {
        const gitPath = path.join(current, '.git');
        try {
            let gitDir = gitPath;
            if (fs.statSync(gitPath).isFile()) {
                // worktrees/submodules: ".git" is a file pointing at the real git dir
                const match = fs.readFileSync(gitPath, 'utf8').match(/^gitdir:\s*(.+)$/m);
                if (!match) return null;
                gitDir = path.resolve(current, match[1].trim());
            }
            const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
            const ref = head.match(/^ref: refs\/heads\/(.+)$/);
            return ref ? ref[1] : head.slice(0, 7); // detached HEAD -> short sha
        } catch { /* no .git here, keep walking up */ }
        const parent = path.dirname(current);
        if (parent === current) return null;
        current = parent;
    }
    return null;
}

// Heartbeat check interval with more frequent checks
const heartbeatInterval = setInterval(() => {
    wss.clients.forEach((ws) => {
        if (ws.isAlive === false) {
            debugLog('Terminating inactive WebSocket connection');
            return ws.terminate();
        }
        ws.isAlive = false;
        try {
            ws.ping();
        } catch (err) {
            debugLog('Error sending ping:', err);
            ws.terminate();
        }
    });
}, 15000); // Check every 15 seconds

// Graceful shutdown: save every session's screen so tabs come back after a deploy
function shutdown() {
    clearInterval(heartbeatInterval);
    try {
        sessions.persistAll();
    } catch (e) {
        console.error('Failed to save sessions on shutdown:', e);
    }
    browsers.shutdown();
    live.shutdown();
    addonServices.shutdown();
    wss.close();
    // Give agent processes a moment to exit cleanly (they are resumable after the restart)
    Promise.race([agentGateway.shutdown(), new Promise(resolve => setTimeout(resolve, 2000))])
        .finally(() => process.exit(0));
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

// Legacy one-shot terminal (no ?session=): killed when its socket closes, as before
function createTerminal(ws, requestedCwd = null) {
    const cwd = DEMO_MODE ? '/home/demo' : (requestedCwd || HOME_DIR);
    const term = spawnShell({ cwd });

    debugLog(`Terminal created with PID: ${term.pid}${DEMO_MODE ? ' (Demo Mode)' : ''}`);

    // Tell the client which shell it got (shown in the status bar)
    ws.send(JSON.stringify({ type: 'info', ...shellInfo(term, cwd) }));

    // Handle incoming data from client
    ws.on('message', (data) => {
        try {
            const message = JSON.parse(data);
            switch(message.type) {
                case 'input':
                    term.write(message.data);
                    break;
                case 'resize':
                    term.resize(message.cols, message.rows);
                    break;
                case 'process-info':
                    ws.send(JSON.stringify({ type: 'process-info', ...getProcessInfo(term) }));
                    break;
            }
        } catch (error) {
            debugLog('Error processing WebSocket message:', error);
        }
    });

    // Handle terminal data with control sequence filtering
    term.on('data', (data) => {
        if (ws.readyState === ws.OPEN) {
            // Raw send without any filtering - let the client handle buffer switches
            ws.send(JSON.stringify({ 
                type: 'output',
                data: data
            }));
        }
    });

    // Clean up on close
    ws.on('close', () => {
        debugLog('WebSocket closed, killing terminal process:', term.pid);
        term.kill();
    });

    // Handle terminal exit
    term.on('exit', (code) => {
        debugLog('Terminal process exited with code:', code);
        if (ws.readyState === ws.OPEN) {
            ws.close();
        }
    });
}

// Cleanup old lockouts periodically
setInterval(() => {
    const now = Date.now();
    loginLimiter.sweep();
    webhookLimiter.sweep();
    aiApiLimiter.sweep();
    for (const [id, seenAt] of webhookSeenRequestIds.entries()) {
        if (now - seenAt >= REPLAY_WINDOW_MS) {
            webhookSeenRequestIds.delete(id);
        }
    }
    for (const [webhookId, timestamps] of webhookRunWindows.entries()) {
        const fresh = timestamps.filter(t => now - t < 60000);
        if (fresh.length) webhookRunWindows.set(webhookId, fresh);
        else webhookRunWindows.delete(webhookId);
    }
}, 60000); // Clean up every minute

// Update server.listen to use the http server
server.listen(PORT, () => {
    debugLog('Server Configuration:', {
        port: PORT,
        basePath: BASE_PATH,
        authMode: AUTH_MODE,
        nodeEnv: NODE_ENV,
        debug: DEBUG,
        demoMode: DEMO_MODE,
        version: APP_VERSION,
        cacheName: CACHE_NAME
    });
    console.log(`Server running on: ${BASE_URL}`);
    // Em segundo plano: a primeira instalação baixa os plugins e não deve atrasar o app
    if (!DEMO_MODE) {
        addons.bootstrap().catch(e => console.error('Complementos:', e.message));
        addonServices.apply(addons.prefs()).catch(e => console.error('Complementos:', e.message));
    }
});