'use strict';
/**
 * esbirkaZneni.test.js — živé dohledání znění § k datu (lib/legalSources/esbirkaZneni).
 * Fetch je injektovaný; odpovědi jsou REÁLNÁ data z fixtures/esbirka-oz-par1.json
 * (OZ § 1–3, zachyceno probem proti ostré e-Sbírce), takže test ověřuje parsování
 * i mapování proti skutečnému schématu, ne proti hádanému tvaru.
 */
const Z = require('../lib/legalSources/esbirkaZneni');
const FX = require('./fixtures/esbirka-oz-par1.json');

function mkRes(obj, ok, status) { return { ok: ok !== false, status: status || 200, json: async () => obj }; }

// Výchozí fetch: meta na /dokumenty-sbirky/{su}, fragmenty na .../fragmenty; zaznamenává URL.
function fixtureFetch(seen) {
    return (url) => {
        if (seen) seen.push(url);
        if (/\/fragmenty\?/.test(url)) return Promise.resolve(mkRes(FX.page0));
        if (/\/dokumenty-sbirky\//.test(url)) return Promise.resolve(mkRes(FX.meta));
        return Promise.resolve(mkRes({}, false, 404));
    };
}

afterEach(() => { delete process.env.LEXIS_ESBIRKA_PORTAL; delete process.env.ESBIRKA_API_KEY; });

describe('e-Sbírka — znění § k datu (reálná fixtura OZ)', () => {
    test('§ 1 OZ: citace, okno znění, struktura, novely, odkaz, text', async () => {
        const seen = [];
        Z._setFetchForTests(fixtureFetch(seen));
        const r = await Z.fetchProvisionAtDate({ law: '89/2012', paragraph: '§ 1', datum: '2026-06-01' });
        expect(r.citace).toBe('Zákon č. 89/2012 Sb., občanský zákoník');
        expect(r.zneniOd).toBe('2026-01-01');
        expect(r.zneniDo).toBe('2026-12-31');
        expect(r.typZneni).toBe('AKTUALNI');
        expect(r.paragraph).toBe('1');
        expect(r.struktura).toContain('ČÁST PRVNÍ');
        expect(r.novely).toEqual(['176/2025 Sb.', '268/2025 Sb.', '270/2025 Sb.', '290/2025 Sb.', '333/2025 Sb.']);
        expect(r.odkaz).toBe('https://www.e-sbirka.cz/sb/2012/89/2026-01-01#par_1');
        expect(r.text).toMatch(/^\(1\) Ustanovení právního řádu/);
        expect(r.zdroj).toBe('cache'); // bez klíče
        // datum se zakóduje do staleUrl dotazu
        expect(seen.some(u => /%2Fsb%2F2012%2F89%2F2026-06-01/.test(u))).toBe(true);
    });

    test('paragraf lze zadat jako „1" i „§ 1"', async () => {
        Z._setFetchForTests(fixtureFetch());
        const a = await Z.fetchProvisionAtDate({ law: '89/2012', paragraph: '1' });
        const b = await Z.fetchProvisionAtDate({ law: '89/2012', paragraph: '§ 1' });
        expect(a.text).toBe(b.text);
    });

    test('§ 3 se také rozpozná', async () => {
        Z._setFetchForTests(fixtureFetch());
        const r = await Z.fetchProvisionAtDate({ law: '89/2012', paragraph: '3' });
        expect(r.paragraph).toBe('3');
        expect(r.odkaz).toBe('https://www.e-sbirka.cz/sb/2012/89/2026-01-01#par_3');
        expect(r.text.length).toBeGreaterThan(0);
    });

    test('nenalezený § → PARAGRAF_NENALEZEN', async () => {
        Z._setFetchForTests(fixtureFetch());
        await expect(Z.fetchProvisionAtDate({ law: '89/2012', paragraph: '9999', datum: '2026-06-01' }))
            .rejects.toMatchObject({ code: 'PARAGRAF_NENALEZEN' });
    });

    test('HTTP chyba e-Sbírky se propaguje s kódem i statusem', async () => {
        Z._setFetchForTests(() => Promise.resolve({
            ok: false, status: 404,
            json: async () => ({ chyby: [{ kod: 'DOKUMENT_NENALEZEN', popis: 'předpis k datu neexistuje' }] })
        }));
        await expect(Z.fetchProvisionAtDate({ law: '89/2012', paragraph: '1', datum: '1800-01-01' }))
            .rejects.toMatchObject({ code: 'DOKUMENT_NENALEZEN', status: 404 });
    });

    test('špatný tvar čísla předpisu → chyba (bez síťového volání)', async () => {
        let called = false;
        Z._setFetchForTests(() => { called = true; return Promise.resolve(mkRes({})); });
        await expect(Z.fetchProvisionAtDate({ law: '89-2012', paragraph: '1' })).rejects.toThrow(/ve tvaru/);
        expect(called).toBe(false);
    });

    test('chybějící paragraf → chyba', async () => {
        Z._setFetchForTests(fixtureFetch());
        await expect(Z.fetchProvisionAtDate({ law: '89/2012', paragraph: '' })).rejects.toThrow(/paragrafu/);
    });

    test('odkaz respektuje LEXIS_ESBIRKA_PORTAL', async () => {
        process.env.LEXIS_ESBIRKA_PORTAL = 'https://e-sbirka.gov.cz/';
        Z._setFetchForTests(fixtureFetch());
        const r = await Z.fetchProvisionAtDate({ law: '89/2012', paragraph: '1' });
        expect(r.odkaz).toBe('https://e-sbirka.gov.cz/sb/2012/89/2026-01-01#par_1');
    });

    test('s klíčem jde přes api host a zdroj=api', async () => {
        process.env.ESBIRKA_API_KEY = 'TEST-KEY';
        const seen = [];
        Z._setFetchForTests(fixtureFetch(seen));
        const r = await Z.fetchProvisionAtDate({ law: '89/2012', paragraph: '1' });
        expect(r.zdroj).toBe('api');
        expect(seen.every(u => u.startsWith('https://api.e-sbirka.gov.cz'))).toBe(true);
    });

    test('_parCmp řadí paragrafy v pořadí dokumentu', () => {
        expect(Z._parCmp('10', '9')).toBe(1);
        expect(Z._parCmp('580', '580a')).toBe(-1);
        expect(Z._parCmp('580a', '580')).toBe(1);
        expect(Z._parCmp('5', '5')).toBe(0);
    });
});
