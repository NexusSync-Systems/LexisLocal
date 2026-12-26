/**
 * routes/esbirka.js — oficiální e-Sbírka: znění JEDNOHO paragrafu K DATU.
 * Montuje se v server.js na /api/esbirka. Chráněno globálním authenticate.
 *
 * GET /api/esbirka/provision?law=89/2012&paragraph=580&datum=2021-01-01
 *   → { success, law, paragraph, datum, citace, zneniOd, zneniDo, typZneni,
 *       nadpis, struktura, text, novely:[…], odkaz, zdroj }
 *
 * Dotaz nese jen odkaz na předpis (č./rok/§/datum) — žádná klientská data,
 * tedy mimo režim mlčenlivosti. Fail-closed: při nedostupnosti e-Sbírky nebo
 * nenalezení vrací chybu, nikdy nevymyšlené znění.
 */
'use strict';

const express = require('express');
const router = express.Router();
const zneni = require('../lib/legalSources/esbirkaZneni');

router.get('/provision', async (req, res) => {
    try {
        const q = req.query || {};
        const out = await zneni.fetchProvisionAtDate({ law: q.law, paragraph: q.paragraph, datum: q.datum });
        res.json(Object.assign({ success: true }, out));
    } catch (err) {
        const code = err && err.code;
        const msg = (err && err.message) || 'Dohledání znění selhalo.';
        const status = (code === 'PARAGRAF_NENALEZEN' || code === 'DOKUMENT_NENALEZEN') ? 404
            : /ve tvaru|Chybí/.test(msg) ? 400
                : 502; // síť / e-Sbírka nedostupná
        res.status(status).json({ success: false, error: msg, code: code || null });
    }
});

module.exports = router;
