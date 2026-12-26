const path = require('path');
// Nastavení: LEXIS_ENV_FILE → .env v pracovní složce → .env v datové složce aplikace (lib/env_load.js)
const _envSoubory = require('./lib/env_load').nacti({ cwd: path.join(__dirname, '..') }); // kořen projektu, ne náhodná pracovní složka (revize 2. 11.)
if (typeof process.env.JEST_WORKER_ID === 'undefined') console.log(`⚙️ Nastavení (.env): ${_envSoubory.length ? _envSoubory.join(', ') : 'žádný soubor — výchozí hodnoty'}`);
// Režim AI zvolený správcem v aplikaci má přednost před .env (lib/ai_rezim.js) — dřív, než se cokoli načte.
if (typeof process.env.JEST_WORKER_ID === 'undefined') require('./lib/ai_rezim').applyPersisted(console.log);

const express = require('express');
// keep-alive delší než u klientů — jinak ECONNRESET při vytížení (lib/http_timeouts.js)
const { applyHttpTimeouts } = require('./lib/http_timeouts');
const cors = require('cors');
const fs = require('fs');
// Doménová logika je vytažená do routes/*.js; server.js drží už jen bootstrap,
// autentizaci, montáž routerů, /api/status a background úlohy.
const { WATCH_DIR } = require('./lib/config');
const { loadAgents } = require('./lib/agents');
const HearingsWatcher = require('./lib/hearings');
const pairing = require('./lib/pairing'); // LexisLink párování (LAN)
const aiProvider = require('./lib/ai_provider'); // AI backend + pojistka mlčenlivosti (local-only)

// Preflight: varuj na nepodporovanou verzi Node.js (25+ opakovaně nativně padal).
// Jen varování, nikdy neblokuje běh.
require('./lib/node_check').warnIfUnsupported();

const app = express();
app.disable('x-powered-by'); // neprozrazovat technologii serveru
const PORT = process.env.PORT || 4000;
app.locals.port = PORT;
// Vazba na rozhraní: VÝCHOZÍ loopback (127.0.0.1) — bezpečné pro solo režim,
// nedostupné z LAN. Firemní/vícouživatelský režim vědomě nastaví BIND_HOST=0.0.0.0
// (nebo konkrétní IP) a MUSÍ zapnout vynucení tokenu + TLS.
const BIND_HOST = process.env.BIND_HOST || '127.0.0.1';

// API token je vždy k dispozici (z prostředí, jinak vygenerovaný a perzistovaný
// mimo datovou složku). VYNUCENÍ je nově ZAPNUTÉ VE VÝCHOZÍM STAVU — dashboard i editor
// si token berou automaticky, takže běžný uživatel nic nevkládá. Nouzový vypínač:
// spustit s LEXIS_ENFORCE_TOKEN=0 (jen pro lokální ladění).
const { resolveApiToken } = require('./lib/api_token');
const API_TOKEN = resolveApiToken();
const ENFORCE_TOKEN = process.env.LEXIS_ENFORCE_TOKEN !== '0';
if (ENFORCE_TOKEN && !process.env.API_TOKEN) {
    // Dashboard token dostane automaticky (vstřikuje se); editor si ho čte ze souboru.
    // Celý token do konzole nepíšeme (skončí ve screenshotech a logech) — editor i skripty ho čtou ze souboru.
    console.log(`🔑 Vynucení API tokenu ZAPNUTO (výchozí). Token …${String(API_TOKEN).slice(-6)} je v ${require('./lib/api_token').tokenFile()} (editor si ho čte sám; skripty: --token-file).`);
    console.log('   Nouzové vypnutí: spusťte backend s LEXIS_ENFORCE_TOKEN=0');
} else if (!ENFORCE_TOKEN) {
    console.warn('⚠️  Vynucení API tokenu VYPNUTO (LEXIS_ENFORCE_TOKEN=0) — API je bez tokenu, jen pro lokální ladění.');
}

// --- CORS allowlist + ochrana proti DNS-rebindingu -----------------------------
// Wildcard CORS je nebezpečný: cizí web v prohlížeči jede přes loopback, takže by
// mohl číst odpovědi (a při vloženém tokenu ho ukrást). Povolujeme jen same-origin,
// loopback originy a Electron (Origin 'null'); ostatní bez CORS hlaviček → prohlížeč
// zablokuje čtení. Další originy přes LEXIS_CORS_ORIGINS (čárkou oddělené).
const _extraCorsOrigins = String(process.env.LEXIS_CORS_ORIGINS || '').split(',').map(x => x.trim()).filter(Boolean);
function _isLoopbackHostname(h) { return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]' || (typeof h === 'string' && h.startsWith('127.')); }
function _corsOrigin(origin, cb) {
    if (!origin) return cb(null, true);            // same-origin / nativní fetch bez Origin
    if (origin === 'null') return cb(null, true);  // Electron file:// (editor)
    try { if (_isLoopbackHostname(new URL(origin).hostname)) return cb(null, true); } catch (e) {}
    if (_extraCorsOrigins.includes(origin)) return cb(null, true);
    return cb(null, false);                         // cizí origin → bez ACAO
}
app.use(cors({ origin: _corsOrigin }));

// Ochrana proti DNS-rebindingu: v loopback režimu (výchozí) přijmeme jen požadavky
// s Host = localhost/127.* ; rebinding cizí domény na 127.0.0.1 pošle cizí Host → 403.
// V síťovém režimu (BIND_HOST != loopback) Host neřešíme (řídí síť/proxy/allowlist).
const _bindIsLoopback = _isLoopbackHostname(BIND_HOST);
const _allowedHosts = String(process.env.LEXIS_ALLOWED_HOSTS || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
app.use((req, res, next) => {
    if (!_bindIsLoopback) return next();
    const host = String(req.headers.host || '').toLowerCase();
    const hostname = host.split(':')[0];
    if (_isLoopbackHostname(hostname) || _allowedHosts.includes(host) || _allowedHosts.includes(hostname)) return next();
    return res.status(403).json({ error: 'Neplatná hlavička Host (ochrana proti DNS-rebindingu).' });
});
// --- Bezpečnostní hlavičky (CSP + anti-clickjacking) ---------------------------
// Inline onclick/styly jsou v dashboardu všudypřítomné → script/style-src musí
// povolit 'unsafe-inline'. Zbytek ale zamykáme: connect-src omezuje, KAM může
// případné reziduální XSS odeslat data (jen self + lokální Ollama) → nelze token
// vyexfiltrovat na cizí server; object-src/base-uri/frame-ancestors = další obrana.
app.use((req, res, next) => {
    res.setHeader('Content-Security-Policy', [
        "default-src 'self'",
        "script-src 'self' 'unsafe-inline'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "font-src 'self' data:",
        "connect-src 'self' http://localhost:* http://127.0.0.1:* ws://localhost:* ws://127.0.0.1:*",
        "object-src 'none'",
        "base-uri 'none'",
        "frame-ancestors 'none'",
        "form-action 'self'"
    ].join('; '));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    // HSTS jen při HTTPS (na http://localhost by prohlížeč zbytečně vynucoval TLS).
    if (req.secure || process.env.USE_HTTPS === 'true') {
        res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    }
    next();
});
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));
// Chybné tělo požadavku (nevalidní JSON, příliš velké) → stručná JSON chyba. Dřív Express
// vrátil HTML se stack trace a cestami na serveru (test 2. 10. 2026).
app.use((err, req, res, next) => {
    if (err && (err.type === 'entity.parse.failed' || err.type === 'entity.too.large' || err instanceof SyntaxError)) {
        const tooLarge = err.type === 'entity.too.large';
        return res.status(tooLarge ? 413 : 400).json({ error: tooLarge ? 'Požadavek je příliš velký.' : 'Neplatný JSON v těle požadavku.' });
    }
    return next(err);
});
// Je požadavek z loopbacku (stejný stroj)? Jen tehdy je bezpečné vstříknout
// token přímo do HTML — přes LAN by to byl únik tokenu komukoli na síti.
// Pozn.: běžíme bez reverzní proxy, takže se díváme na skutečnou remoteAddress
// (ne na X-Forwarded-For, které lze podvrhnout). IPv4-mapped ::ffff:127.x počítáme taky.
const isLoopbackReq = (req) => {
    const a = (req.socket && req.socket.remoteAddress) || req.connection?.remoteAddress || '';
    return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1' || a.startsWith('127.');
};

// HTML shell + (jen na loopbacku) vstříknutý API token. Přes LAN se servíruje
// čistý statický soubor bez tokenu — telefon si token dodá přes ⚙ Připojení
// nebo LexisLink párování. Musí být PŘED express.static.
const serveWithToken = (fileRelPath) => (req, res, next) => {
    try {
        const html = fs.readFileSync(path.join(__dirname, 'public', fileRelPath), 'utf8');
        // Token vložíme jen z loopbacku A jen když požadavek NENÍ cross-origin
        // (cizí web přes fetch posílá Origin → nedostane token, i když jede z loopbacku).
        const _o = req.headers.origin;
        let _sameOrigin = !_o;
        if (_o) { try { _sameOrigin = _isLoopbackHostname(new URL(_o).hostname); } catch (e) { _sameOrigin = false; } }
        if (!isLoopbackReq(req) || !_sameOrigin) return next(); // LAN/cross-origin → statika bez tokenu
        const inject = `<script>window.LEXIS_API_TOKEN=${JSON.stringify(API_TOKEN)};</script>`;
        res.type('html').send(html.includes('</head>') ? html.replace('</head>', inject + '</head>') : inject + html);
    } catch (e) {
        next();
    }
};
app.get(['/', '/index.html'], serveWithToken('index.html'));
app.get(['/m', '/m/', '/m/index.html'], serveWithToken(path.join('m', 'index.html')));
// Párovací stránka (QR) — jen loopback dostane vstříknutý token, kterým si vyžádá kód.
app.get(['/pair', '/pair.html'], serveWithToken('pair.html'));
app.use(express.static(path.join(__dirname, 'public')));

// ─── LexisLink párování ──────────────────────────────────────────────────────
// claim MUSÍ být PŘED authenticate: telefon token teprve získává, takže tento
// bootstrap endpoint token nevyžaduje. Bezpečnost stojí na tom, že kód je
// jednorázový, krátkodobý a náhodný (viz lib/pairing.js).
app.post('/api/pair/claim', (req, res) => {
    const token = pairing.claim(req.body && req.body.code);
    if (!token) return res.status(404).json({ error: 'Neplatný nebo expirovaný párovací kód.' });
    res.json({ token });
});

// --- Ochrana proti path traversal (sdílený helper) ---
const { safePathInWatchDir, sanitizeFileName } = require('./lib/pathsafe');

// Secure API Token Middleware — rozhodovací logika je v lib/auth.js (čistá,
// bezstavová, pokrytá testy). Vynucení je opt-in (ENFORCE_TOKEN, viz výše).
const { checkAuth } = require('./lib/auth');
const { resolvePrincipal } = require('./lib/principal');
const requestContext = require('./lib/request_context');
const authz = require('./lib/authz');
const authenticate = (req, res, next) => {
    // Kdo volá: uživatel kanceláře (vlastní token na zařízení), hlavní token správce,
    // agent, nebo implicitní uživatel v solo režimu (bez vynucení tokenu).
    req.principal = resolvePrincipal(req, { apiToken: API_TOKEN, enforceToken: ENFORCE_TOKEN });
    // Role uživatele (čtení / zápis / správa) — jen pro principaly druhu 'user'.
    const az = authz.authorize(req.principal, req.method, req.path);
    if (!az.allowed) {
        return res.status(403).json({ error: authz.SCOPE_MSG[az.scope] || 'Přístup odepřen.', code: 'forbidden_role', requiredScope: az.scope });
    }
    const go = () => requestContext.run({ principal: req.principal }, next);
    if (!ENFORCE_TOKEN) return go();
    if (checkAuth(API_TOKEN, req).allowed) return go();
    // Uživatelé kanceláře mají vlastní tokeny (agentí tokeny bránou NEPROJDOU — mají jen své cesty).
    if (req.principal && req.principal.kind === 'user') return go();
    console.warn(`🔒 Nepovolený přístup k API: ${req.method} ${req.path}`);
    return res.status(401).json({ error: "Přístup odepřen: Neplatný nebo chybějící API token." });
};

app.use(authenticate);

// Vytvoření párovacího kódu — ZA authenticate, takže o kód smí požádat jen
// klient s tokenem (v praxi dashboard/pair na loopbacku). Vrací kód + hotové
// URL do QR (http://<LAN-IP>:PORT/m?pair=<kód>). Token v odpovědi NENÍ.
app.post('/api/pair/new', (req, res) => {
    // Párovací kód nese token TOHO, kdo páruje: uživatel kanceláře dostane nové zařízení
    // na svůj účet (nikdy hlavní token správce → žádné povýšení práv přes párování).
    let pairToken = API_TOKEN;
    const p = req.principal;
    if (p && p.kind === 'user') {
        try {
            const label = String((req.body && req.body.deviceLabel) || 'Spárované zařízení').slice(0, 60);
            pairToken = require('./lib/users').addDevice(p.userId, label).token;
        } catch (e) { return res.status(e.status || 500).json({ error: e.message }); }
    } else if (p && p.kind === 'agent') {
        return res.status(403).json({ error: 'Agent nemůže párovat zařízení.' });
    }
    const { code, ttl } = pairing.createCode(pairToken);
    const isHttps = req.secure || process.env.USE_HTTPS === 'true';
    // Pro LexisEditor: odkaz s otiskem klíče serveru (párování bez slepé důvěry v certifikát).
    const tlsPin = isHttps ? (app.locals.tlsPin || null) : null;
    const tlsId = require('./lib/tls_identity');
    res.json({ code, ttl, urls: pairing.buildUrls(PORT, code, { https: isHttps, host: req.headers.host }),
        dashboardUrls: pairing.buildUrls(PORT, code, { https: isHttps, host: req.headers.host, path: '/' }),
        editor: tlsPin ? { connectUrl: tlsId.buildConnectUrl({ host: req.headers.host, pin: tlsPin, code }), pin: tlsPin, pinShort: tlsId.shortPin(tlsPin) } : null });
});

// ─── Modulární routery (postupné rozbití monolitu) ───────────────────────────
// Domény se vytahují ze server.js do samostatných souborů v routes/.
app.use('/api/agents', require('./routes/agents'));
app.use('/api/document', require('./routes/document'));
app.use('/api/workflows', require('./routes/workflows'));
app.use('/api/audit', require('./routes/audit'));
app.use('/api/activity', require('./routes/activity'));
app.use('/api/conflicts', require('./routes/conflicts'));
app.use('/api/judikatura', require('./routes/judikatura'));
app.use('/api/esbirka', require('./routes/esbirka'));         // oficiální e-Sbírka: znění § k datu (veřejný text)
app.use('/api/managerial', require('./routes/managerial'));
app.use('/api/alerts', require('./routes/alerts'));
app.use('/api/rag', require('./routes/rag'));
app.use('/api/readiness', require('./routes/readiness'));
app.use('/api/watcher', require('./routes/watcher'));
app.use('/api/calendar', require('./routes/calendar'));
app.use('/api/models', require('./routes/models'));
app.use('/api/system', require('./routes/system'));
app.use('/api/registry', require('./routes/registry'));
app.use('/api/registries', require('./routes/registries'));
app.use('/api/paperless', require('./routes/paperless'));
app.use('/api/email', require('./routes/email'));
app.use('/api/case', require('./routes/case'));
app.use('/api/campaigns', require('./routes/campaigns'));
app.use('/api/inbox', require('./routes/inbox'));
app.use('/api/spisy', require('./routes/spisy'));
app.use('/api/ai-usage', require('./routes/aiUsage')); // spotřeba a rozpočet cloudové AI (jen správce)
app.use('/api/pilot-metriky', require('./routes/pilotMetriky')); // měření pilotu: počty chyb po typech úloh, bez obsahu
app.use('/api/drafts', require('./routes/drafts'));
app.use('/api/users', require('./routes/users').admin);   // správa uživatelů (jen správce, viz lib/authz.js)
app.use('/api/me', require('./routes/users').me);         // kdo jsem + moje zařízení // sdílené koncepty (webový LexisEditor Lite)
app.use('/api/citations', require('./routes/citations'));
app.use('/api/settings', require('./routes/settings'));
app.use('/api/lhutnik', require('./routes/lhutnik'));
app.use('/api/skartace', require('./routes/skartace'));
app.use('/api/fakturace', require('./routes/fakturace'));
app.use('/api/client-updates', require('./routes/clientUpdates'));
app.use('/api/codexis', require('./routes/codexis'));
app.use('/api/aml', require('./routes/aml'));
app.use('/api/agent', require('./routes/agent'));
app.use('/api/agent-swarm', require('./routes/agentSwarm'));
app.use('/api/agent-knowledge', require('./routes/agentKnowledge'));
app.use('/api/knowledge', require('./routes/knowledge')); // oborová báze (dělený RAG)

// Poslední záchranná síť: neošetřená chyba v routě → 500 bez stack trace a cest.
app.use((err, req, res, next) => {
    console.error(`❌ Neošetřená chyba ${req.method} ${req.path}:`, err && err.stack || err);
    if (res.headersSent) return next(err);
    res.status(500).json({ error: 'Interní chyba serveru.' });
});

// Root Status
app.get('/api/status', (req, res) => {
    const agents = loadAgents();
    res.json({
        status: "online",
        project: "LexisLocal AI Ecosystem",
        version: "1.2.0",
        watcherDir: WATCH_DIR,
        activeAgents: Object.keys(agents),
        aiProvider: aiProvider.providerInfo() // { chat, embed, localOnly, compliant } — indikátor mlčenlivosti v UI
    });
});

// Spouštět kontrolu změn soudních jednání na pozadí (každou hodinu).
// Pod testy (JEST_WORKER_ID) NEspouštět — jinak timer drží event loop a jest
// nemůže korektně skončit. V produkci timer .unref(), ať nikdy neblokuje ukončení.
if (typeof process.env.JEST_WORKER_ID === 'undefined') {
    // Hlídač: 1) ověř sledovaná jednání, 2) najdi nová jednání v aktivních spisech.
    // Interval LEXIS_HEARINGS_INTERVAL_MIN (výchozí 60). Při výpadku InfoJednání
    // eviduje lib/hearings_health.js a po LEXIS_HEARINGS_OUTAGE_ALERT_H upozorní.
    const _runHearings = () => HearingsWatcher.checkAllHearings(WATCH_DIR)
        .then(() => HearingsWatcher.checkSpisy(WATCH_DIR))
        // 3) insolvenční řízení (ISIR) u spisů se sp. zn. „… INS …“ — změna stavu → upozornění
        .then(() => require('./lib/isir_cases').checkInsolvencySpisy())
        .catch(err => console.error("⚠️ Background monitored hearings check error:", err.message));
    // Datová schránka: stažení doručených zpráv každých LEXIS_ISDS_INTERVAL_MIN (výchozí 15)
    // minut — jen když je přístup nastavený a stahování výslovně zapnuté (přihlášení = doručení).
    const _isdsTimer = setInterval(() => {
        const ib = require('./lib/isds_inbox');
        const c = ib.config();
        if (!c.enabled || !c.login || !c.password) return;
        ib.pollOnce().catch(err => console.error('⚠️ Datová schránka: chyba stahování:', err.message));
    }, (parseInt(process.env.LEXIS_ISDS_INTERVAL_MIN || '', 10) || 15) * 60 * 1000);
    if (_isdsTimer && typeof _isdsTimer.unref === 'function') _isdsTimer.unref();
    const _hearingsTimer = setInterval(_runHearings,
        (parseInt(process.env.LEXIS_HEARINGS_INTERVAL_MIN || '', 10) || 60) * 60 * 1000);
    // První kontrola krátce po startu (po obnovení serveru se nečeká hodinu).
    const _hearingsFirst = setTimeout(_runHearings, 2 * 60 * 1000);
    if (_hearingsFirst && typeof _hearingsFirst.unref === 'function') _hearingsFirst.unref();
    if (_hearingsTimer && typeof _hearingsTimer.unref === 'function') _hearingsTimer.unref();
    // Cloudová AI: večer porovnat odhad nákladů s fakturací AWS (lib/aws_billing.js) —
    // jen když je zapnutý Bedrock; LEXIS_AWS_SYNC_HOUR (výchozí 22), LEXIS_AWS_BILLING_SYNC=0 vypne.
    require('./lib/aws_billing').spustPlanovac();
}

const USE_HTTPS = process.env.USE_HTTPS === 'true';

let SSL_KEY_PATH = process.env.SSL_KEY_PATH || 'key.pem';
let SSL_CERT_PATH = process.env.SSL_CERT_PATH || 'cert.pem';

if (require.main === module) {
    // Pojistka mlčenlivosti: v lokálním/pilotním režimu (LEXIS_PILOT_LOCAL_ONLY)
    // NESMÍ běžet cloudový AI provider — jinak by klientská data (vč. RAG chunků)
    // odešla mimo stroj. Fail-fast: raději nenastartovat než tiše porušit mlčenlivost.
    const _aiComp = aiProvider.assertLocalCompliance();
    if (!_aiComp.compliant) {
        console.error('\n🛑 LOKÁLNÍ REŽIM (LEXIS_PILOT_LOCAL_ONLY) je zapnutý, ale AI je nastavené na CLOUD:');
        for (const v of _aiComp.violations) {
            console.error(`   • ${v.kind}: provider „${v.provider}" — klientská data by opustila stroj (mlčenlivost).`);
        }
        console.error('   Oprava: AI_CHAT_PROVIDER=ollama a AI_EMBED_PROVIDER=ollama (lokální model), nebo vypni LEXIS_PILOT_LOCAL_ONLY.');
        console.error('   Server se z bezpečnostních důvodů NESPUSTÍ.\n');
        process.exit(1);
    }
    if (_aiComp.localOnly) {
        console.log('🔒 Lokální režim mlčenlivosti AKTIVNÍ — AI běží jen lokálně (chat: ' + _aiComp.chat + ', embed: ' + _aiComp.embed + '). Klientská data neopouští stroj.');
    } else if (_aiComp.chat === 'bedrock' && (_aiComp.embed === 'ollama' || _aiComp.embed === 'onnx')) {
        // Claude přes Amazon Bedrock v EU = zamýšlený cloud pilotu; o každém dotazu rozhodují pravidla spisu
        // (lib/cloud_policy.js). Dřív tu stálo varování „zapni LEXIS_PILOT_LOCAL_ONLY“ — mátlo (generálka 5. 11. 2026).
        console.log('☁️  AI: Claude přes Amazon Bedrock (EU), vyhledávání lokálně (' + _aiComp.embed + '). Co smí do cloudu, rozhodují pravidla spisu' + (require('./lib/ai_provider').jenCloud() ? ' — režim jen cloud.' : '; jinak odpoví lokální model.'));
    } else if (_aiComp.chat !== 'ollama' || !(_aiComp.embed === 'ollama' || _aiComp.embed === 'onnx')) {
        console.warn('⚠️  AI běží přes CLOUD (chat: ' + _aiComp.chat + ', embed: ' + _aiComp.embed + '). Pro advokátní mlčenlivost bez smlouvy o zpracování zapni LEXIS_PILOT_LOCAL_ONLY=1 (vynutí lokální Ollamu).');
    }

    // #6: Preflight modelů — hlasitě varuj, když role-model není v Ollamě stažený
    // (jinak agenti tiše spadnou na simulovaný fallback). Best-effort, neblokuje start.
    try {
        if (!require('./lib/ai_provider').jenCloud()) require('./lib/model_preflight').preflightModels().catch(() => {});
        else console.log('☁️  Režim jen cloud: odpovídá Claude přes Bedrock v EU, lokální model (Ollama) se nepoužívá.');
    } catch (e) { console.warn('⚠️ Preflight modelů se nepodařilo spustit:', e.message); }

    // IMAP příjem e-mailů (jen při přímém spuštění serveru; nikdy pod testy).
    try {
        const db = require('./lib/database');
        const imapIntake = require('./lib/imapIntake');
        const _getEmailSettings = () => { const l = db.get('email_settings') || []; return l[0] || {}; };
        // interval v minutách (min. 1); dřív Math.max(60, …) → nejméně hodinu (revize 2. 11. 2026)
        const _pollMs = Math.max(1, parseInt((_getEmailSettings().imap_poll_minutes || 5), 10) || 5) * 60 * 1000;
        imapIntake.startPolling(_getEmailSettings, _pollMs);
    } catch (e) { console.error('⚠️ IMAP poller se nepodařilo spustit:', e.message); }

    // Bezpečnostní pojistka: vazba na síť (ne-loopback) BEZ ochrany je nebezpečná —
    // API s klientskými daty by bylo na LAN dostupné komukoli. Hlasitě varujeme.
    const _isLoopback = ['127.0.0.1', 'localhost', '::1'].includes(BIND_HOST);
    if (!_isLoopback) {
        if (!ENFORCE_TOKEN) {
            console.warn('\n🛑 NEBEZPEČNÁ KONFIGURACE: backend je vázán na ' + BIND_HOST + ' (dostupné ze sítě), ale VYNUCENÍ TOKENU JE VYPNUTÉ.');
            console.warn('   Kdokoli na síti může číst klientská data přes API. Nastavte LEXIS_ENFORCE_TOKEN=1 (a rozdejte token jen klientům).');
        }
        if (!USE_HTTPS) {
            console.warn('⚠️  Backend na síti BEZ TLS (USE_HTTPS != true) — data jdou po síti nešifrovaně. Pro firemní/LAN nasazení zapněte USE_HTTPS=true.');
        }
        if (ENFORCE_TOKEN && USE_HTTPS) {
            console.log('🔐 Síťové (LAN) nasazení s vynuceným tokenem i TLS — OK.');
        }
    }

    // HTTPS bez certifikátu: dřív tichý pád na HTTP. Teď si server vytvoří dlouhodobý
    // self-signed certifikát (adresář klíčů) a jeho otisk se použije pro párování editoru.
    if (USE_HTTPS && !(fs.existsSync(SSL_KEY_PATH) && fs.existsSync(SSL_CERT_PATH)) && !process.env.SSL_KEY_PATH) {
        const tlsId = require('./lib/tls_identity').ensureCertificate();
        if (tlsId.error) console.warn('⚠️ ' + tlsId.error);
        else {
            SSL_KEY_PATH = tlsId.keyPath; SSL_CERT_PATH = tlsId.certPath;
            if (tlsId.created) console.log(`🔐 Vytvořen certifikát serveru (${require('./lib/tls_identity').CERT_DAYS} dní): ${tlsId.certPath}`);
        }
    }
    if (USE_HTTPS && fs.existsSync(SSL_KEY_PATH) && fs.existsSync(SSL_CERT_PATH)) {
        try {
            const pin = require('./lib/tls_identity').spkiPin(fs.readFileSync(SSL_CERT_PATH));
            app.locals.tlsPin = pin;
            console.log(`🔑 Otisk klíče serveru (pro párování LexisEditoru): ${pin}`);
        } catch (e) { console.warn('⚠️ Otisk certifikátu nejde spočítat:', e.message); }
    }
    if (USE_HTTPS && fs.existsSync(SSL_KEY_PATH) && fs.existsSync(SSL_CERT_PATH)) {
        try {
            const https = require('https');
            const sslOptions = {
                key: fs.readFileSync(SSL_KEY_PATH),
                cert: fs.readFileSync(SSL_CERT_PATH)
            };
            applyHttpTimeouts(https.createServer(sslOptions, app).listen(PORT, BIND_HOST, () => {
                console.log(`🚀🔒 LexisLocal AI ZABEZPEČENÝ backend (HTTPS) běží na https://${BIND_HOST}:${PORT}`);
            }));
        } catch (httpsErr) {
            console.error("❌ Nepodařilo se spustit HTTPS server, padám zpět na HTTP:", httpsErr.message);
            applyHttpTimeouts(app.listen(PORT, BIND_HOST, () => {
                console.log(`🚀 LexisLocal AI backend běží na http://${BIND_HOST}:${PORT}`);
            }));
        }
    } else {
        if (USE_HTTPS) {
            console.warn(`⚠️ V konfiguraci je vyžadováno HTTPS, ale chybí soubory certifikátu (${SSL_KEY_PATH} / ${SSL_CERT_PATH}). Spouštím na HTTP.`);
        }
        applyHttpTimeouts(app.listen(PORT, BIND_HOST, () => {
            console.log(`🚀 LexisLocal AI backend běží na http://${BIND_HOST}:${PORT}`);
        }));
    }
    // Znalostní báze (zákony + judikatura) do paměti hned po startu, ne až při prvním dotazu.
    require('./lib/rag').warmKnowledgeBases().catch(e => console.warn('⚠️ RAG: předehřátí bází selhalo:', e.message));
    // Index sp. zn. judikatury v bázi (lib/kb_case_index.js) — na pozadí, po předehřátí.
    { const t = setTimeout(() => require('./lib/kb_case_index').obnov(), 20000); if (t.unref) t.unref(); }
    // Režim jen cloud: vyhledávací model v aplikaci (ONNX) načíst hned, ne až u prvního dotazu.
    if (String(process.env.AI_EMBED_PROVIDER || '').toLowerCase() === 'onnx') {
        const t = setTimeout(() => require('./lib/local_embed').warm(), 5000);
        if (t.unref) t.unref();
    }
    // Odložené zápisy bází (RAG_KB_SAVE_DEBOUNCE_MS) zapsat i při zastavení služby (systemd → SIGTERM, Ctrl+C).
    for (const sig of ['SIGTERM', 'SIGINT']) {
        process.once(sig, () => { try { require('./lib/rag').flushPendingSaves(); } catch (e) { /* best-effort */ } process.exit(0); });
    }
}

module.exports = app;
