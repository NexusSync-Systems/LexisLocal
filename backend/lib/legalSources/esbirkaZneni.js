/**
 * legalSources/esbirkaZneni.js — ŽIVÉ dohledání znění JEDNOHO paragrafu K DATU
 * z oficiální e-Sbírky (čl. 3 autorského zákona — úřední dílo, bez ochrany).
 *
 * Doplňuje k vyhledávání (LawGPT) to, co advokát u minulých sporů potřebuje:
 * jak § zněl k danému datu, která novela to znění přinesla a odkaz na oficiální
 * zdroj. Dotaz nese jen ODKAZ NA PŘEDPIS (č./rok/§/datum) — žádná klientská data,
 * tedy mimo režim mlčenlivosti (na rozdíl od rešerše faktů případu v cloudu).
 *
 * Zdroj a přístup (shodně s scripts/fetch-esbirka.js):
 *   • s klíčem:  https://api.e-sbirka.gov.cz   (hlavička esel-api-access-key; klíč
 *                přiděluje MV ČR datovou schránkou, esel@spcss.cz) — rychlé,
 *   • bez klíče: https://e-sbirka.gov.cz/sbr-cache  (cache portálu — pomalá).
 * Běží na stroji advokáta (EU): open data e-Sbírky blokují servery mimo EU.
 *
 * Čisté parsery (staleUrl, fragmentsToParagraphs) sdílíme se scripts/fetch-esbirka.js
 * — jeho require je bez vedlejších účinků (main je pod require.main guardem), takže
 * logika rozpadu na paragrafy má jediný zdroj pravdy a jednu sadu testů.
 */
'use strict';

const ES = require('../../scripts/fetch-esbirka');

const API_BASE = 'https://api.e-sbirka.gov.cz';
const CACHE_BASE = 'https://e-sbirka.gov.cz/sbr-cache';
// Lidský permalink: staleUrl z e-Sbírky je přímo cesta portálu (/sb/{rok}/{cislo}/{datum}).
// Host je přepsatelný přes LEXIS_ESBIRKA_PORTAL (viz handoff — potvrdit jednou otevřením webu).
const PORTAL_BASE = 'https://www.e-sbirka.cz';
const UA = 'LexisLocal-esbirka/1.0 (+https://nexusstack.eu)';

// Test seam: injektovatelný fetch (jinak globální fetch Node 18+).
let _fetch = (...a) => (typeof globalThis.fetch === 'function'
    ? globalThis.fetch(...a)
    : Promise.reject(new Error('fetch není k dispozici')));
function _setFetchForTests(fn) { _fetch = fn; }

function _cfg() {
    const key = (process.env.ESBIRKA_API_KEY || '').trim() || null;
    return {
        key,
        base: key ? API_BASE : CACHE_BASE,
        portal: String(process.env.LEXIS_ESBIRKA_PORTAL || PORTAL_BASE).replace(/\/+$/, ''),
        timeoutMs: Number(process.env.LEXIS_LEGALSOURCES_TIMEOUT_MS || 8000),
        maxPages: Math.max(1, Number(process.env.LEXIS_ESBIRKA_MAX_PAGES || 40))
    };
}

function _lawParts(law) {
    const m = String(law || '').trim().match(/^(\d{1,4})\/(\d{4})$/);
    if (!m) throw new Error('Číslo předpisu musí být ve tvaru 89/2012.');
    return { cislo: m[1], rok: m[2] };
}

// „§ 580" / "580" / "310a" → "580" / "310a" (malými, bez §/mezer).
function _normPar(p) {
    return String(p || '').trim().toLowerCase().replace(/^§\s*/, '').replace(/\s+/g, '');
}

// Porovnání čísel paragrafů v pořadí dokumentu: 10 > 9; 580a > 580; 580 < 581.
function _parCmp(a, b) {
    const pa = String(a).match(/^(\d+)([a-z]*)$/) || [0, '0', ''];
    const pb = String(b).match(/^(\d+)([a-z]*)$/) || [0, '0', ''];
    const na = parseInt(pa[1], 10), nb = parseInt(pb[1], 10);
    if (na !== nb) return na < nb ? -1 : 1;
    if (pa[2] === pb[2]) return 0;
    return pa[2] < pb[2] ? -1 : 1;
}

async function _getJson(base, pathPart, cfg) {
    const headers = { Accept: 'application/json', 'User-Agent': UA };
    if (cfg.key) headers['esel-api-access-key'] = cfg.key;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), cfg.timeoutMs);
    try {
        const res = await _fetch(base + pathPart, { headers, signal: ac.signal });
        let body = null;
        try { body = await res.json(); } catch (e) { body = null; }
        if (!res || !res.ok) {
            const ch = body && Array.isArray(body.chyby) && body.chyby[0];
            const err = new Error(ch ? (ch.kod + ': ' + (ch.popis || '')).trim() : ('HTTP ' + (res && res.status)));
            err.status = res && res.status; err.code = ch && ch.kod;
            throw err;
        }
        return body;
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Vrátí znění jednoho § k datu, nebo vyhodí chybu (nedostupné / nenalezeno).
 * arg: { law:'89/2012', paragraph:'580', datum:'2021-01-01' (výchozí dnes) }
 * → {
 *     law, paragraph, datum, citace, zneniOd, zneniDo, typZneni,
 *     nadpis, struktura, text, novely:[string], odkaz, zdroj:'api'|'cache'
 *   }
 */
async function fetchProvisionAtDate(arg) {
    const law = (arg && arg.law) || '';
    _lawParts(law); // validace tvaru (vyhodí při nesprávném)
    const want = _normPar(arg && arg.paragraph);
    if (!want) throw new Error('Chybí číslo paragrafu.');
    const datum = /^\d{4}-\d{2}-\d{2}$/.test((arg && arg.datum) || '')
        ? arg.datum
        : new Date().toISOString().slice(0, 10);

    const cfg = _cfg();
    const su = ES.staleUrl(law, datum); // zakóduje /sb/{rok}/{cislo}/{datum}

    const meta = await _getJson(cfg.base, '/dokumenty-sbirky/' + su, cfg);
    const zneniOd = String((meta && meta.datumUcinnostiZneniOd) || '').slice(0, 10) || datum;
    const zneniDo = String((meta && meta.datumUcinnostiZneniDo) || '').slice(0, 10) || null;
    const citace = (meta && (meta.uplnaCitace || meta.zkracenaCitace)) || ('Zákon č. ' + law + ' Sb.');
    const novely = Array.isArray(meta && meta.novely)
        ? meta.novely.map(n => n && n.kodDokumentuSbirky).filter(Boolean)
        : [];
    const portalPath = (meta && meta.staleUrl) || ('/sb/' + _lawParts(law).rok + '/' + _lawParts(law).cislo + '/' + zneniOd);

    // Stránkované fragmenty; brzké zastavení, jakmile máme hledaný § nebo přejedeme vyšší.
    const acc = [];
    let found = null;
    for (let page = 0; page < cfg.maxPages; page++) {
        const j = await _getJson(cfg.base, '/dokumenty-sbirky/' + su + '/fragmenty?cisloStranky=' + page, cfg);
        const list = (j && Array.isArray(j.seznam)) ? j.seznam : [];
        acc.push(...list);
        const paras = ES.fragmentsToParagraphs(acc);
        found = paras.find(p => p.num === want) || null;
        const passed = paras.some(p => _parCmp(p.num, want) > 0);
        const total = j && Number.isFinite(j.pocetStranek) ? j.pocetStranek : (list.length >= 1000 ? page + 2 : page + 1);
        if (found || passed || page + 1 >= total || !list.length) break;
    }
    if (!found) {
        const e = new Error('§ ' + want + ' nebyl v předpisu č. ' + law + ' Sb. k datu ' + zneniOd + ' nalezen.');
        e.code = 'PARAGRAF_NENALEZEN';
        throw e;
    }

    return {
        law,
        paragraph: want,
        datum,
        citace,
        zneniOd,
        zneniDo,
        typZneni: (meta && meta.typZneni) || null,
        nadpis: found.title || '',
        struktura: found.struct || '',
        text: found.text,
        novely,
        odkaz: cfg.portal + portalPath + '#par_' + want,
        zdroj: cfg.key ? 'api' : 'cache'
    };
}

module.exports = { fetchProvisionAtDate, _setFetchForTests, _parCmp, _normPar };
