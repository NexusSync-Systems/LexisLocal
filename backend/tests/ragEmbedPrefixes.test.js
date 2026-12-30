/**
 * Testy opt-in embedding prefixů (RAG_EMBED_PREFIXES / RAG_EMBED_*_PREFIX) a
 * diagnostiky GET /api/rag/status (reálný EMBEDDING_MODEL místo natvrdo nomic).
 * Všechny embeddingy jsou mockované (žádná síť ani Ollama).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const express = require('express');
const request = require('supertest');

const tmp = path.join(os.tmpdir(), `lexis_rag_prefix_${Date.now()}`);
if (!fs.existsSync(tmp)) fs.mkdirSync(tmp, { recursive: true });
process.env.WATCH_DIR = tmp;

const mockEmbeddings = jest.fn(async () => ({ embedding: [1, 0, 0] }));
jest.mock('../lib/ai_provider', () => ({
    embeddings: (...args) => mockEmbeddings(...args),
    chat: jest.fn()
}));

const rag = require('../lib/rag');
const ragRouter = require('../routes/rag');

const ENV_KEYS = [
    'EMBEDDING_MODEL',
    'RAG_EMBED_PREFIXES',
    'RAG_EMBED_QUERY_PREFIX',
    'RAG_EMBED_DOC_PREFIX',
    'RAG_HYBRID',
    'RAG_RRF',
    'EMBED_CACHE_FILE'
];

describe('RAG embedding prefixes & status diagnostics', () => {
    const savedEnv = {};

    beforeEach(() => {
        for (const k of ENV_KEYS) {
            savedEnv[k] = process.env[k];
            delete process.env[k];
        }
        mockEmbeddings.mockClear();
        rag._resetPartitionCache();
    });

    afterEach(() => {
        for (const k of ENV_KEYS) {
            if (savedEnv[k] === undefined) delete process.env[k];
            else process.env[k] = savedEnv[k];
        }
    });

    afterAll(() => {
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
    });

    test('výchozí stav (vypnuto): text se nemění pro žádný model (zpětná kompatibilita)', () => {
        expect(rag.getEmbedPrefixInfo('nomic-embed-text')).toMatchObject({
            enabled: false,
            source: 'none',
            queryPrefix: '',
            documentPrefix: ''
        });
        expect(rag.formatEmbeddingInput('nájemní smlouva', 'query', { model: 'nomic-embed-text' })).toBe('nájemní smlouva');
        expect(rag.formatEmbeddingInput('obsah smlouvy', 'document', { model: 'nomic-embed-text' })).toBe('obsah smlouvy');
    });

    test('RAG_EMBED_PREFIXES=1 přidá search_query:/search_document: jen pro nomic-embed-text(:*)', () => {
        process.env.RAG_EMBED_PREFIXES = '1';

        expect(rag.getEmbedPrefixInfo('nomic-embed-text')).toMatchObject({
            enabled: true,
            source: 'nomic-auto',
            queryPrefix: 'search_query: ',
            documentPrefix: 'search_document: '
        });
        expect(rag.formatEmbeddingInput('promlčení', 'query', { model: 'nomic-embed-text' }))
            .toBe('search_query: promlčení');
        expect(rag.formatEmbeddingInput('§ 629 OZ', 'document', { model: 'nomic-embed-text:latest' }))
            .toBe('search_document: § 629 OZ');

        // Model-specifické: pro bge-m3 se nomic prefixy NEPŘIDÁVAJÍ.
        expect(rag.getEmbedPrefixInfo('bge-m3')).toMatchObject({
            enabled: false,
            source: 'none',
            queryPrefix: '',
            documentPrefix: ''
        });
        expect(rag.formatEmbeddingInput('promlčení', 'query', { model: 'bge-m3' })).toBe('promlčení');
        expect(rag.formatEmbeddingInput('§ 629 OZ', 'document', { model: 'bge-m3' })).toBe('§ 629 OZ');
    });

    test('vlastní RAG_EMBED_QUERY_PREFIX / RAG_EMBED_DOC_PREFIX fungují pro jakýkoli model a nezdvojují prefix', () => {
        process.env.RAG_EMBED_QUERY_PREFIX = 'query: ';
        process.env.RAG_EMBED_DOC_PREFIX = 'passage: ';

        expect(rag.getEmbedPrefixInfo('multilingual-e5-large')).toMatchObject({
            enabled: true,
            source: 'custom',
            queryPrefix: 'query: ',
            documentPrefix: 'passage: '
        });
        expect(rag.formatEmbeddingInput('smluvní pokuta', 'query', { model: 'multilingual-e5-large' }))
            .toBe('query: smluvní pokuta');
        expect(rag.formatEmbeddingInput('query: už má prefix', 'query', { model: 'multilingual-e5-large' }))
            .toBe('query: už má prefix');
        expect(rag.formatEmbeddingInput('passage: dokument', 'document', { model: 'multilingual-e5-large' }))
            .toBe('passage: dokument');
    });

    test('indexDocument používá roli document a searchSimilar roli query', async () => {
        process.env.EMBEDDING_MODEL = 'nomic-embed-text';
        process.env.RAG_EMBED_PREFIXES = '1';
        fs.mkdirSync(path.join(tmp, 'klient'), { recursive: true });

        await rag.indexDocument('klient/smlouva.txt', 'Nájemní smlouva na dobu určitou.');
        expect(mockEmbeddings).toHaveBeenCalledWith({
            model: 'nomic-embed-text',
            prompt: 'search_document: Nájemní smlouva na dobu určitou.'
        });

        mockEmbeddings.mockClear();
        const hits = await rag.searchSimilar('doba nájmu', 3, null, { aclBypass: true });
        expect(mockEmbeddings).toHaveBeenCalledWith({
            model: 'nomic-embed-text',
            prompt: 'search_query: doba nájmu'
        });
        expect(hits.length).toBeGreaterThan(0);
    });

    test('embed_cache rozlišuje prefixovaný a neprefixovaný vstup', async () => {
        const cacheFile = path.join(tmp, 'embed_cache.jsonl');
        process.env.EMBED_CACHE_FILE = cacheFile;
        process.env.EMBEDDING_MODEL = 'nomic-embed-text';
        const embedCache = require('../lib/embed_cache');
        embedCache._reset();

        mockEmbeddings.mockResolvedValueOnce({ embedding: [1, 0, 0] });
        const v1 = await rag.getEmbedding('shodný text', 'document');
        expect(v1).toEqual([1, 0, 0]);

        process.env.RAG_EMBED_PREFIXES = '1';
        mockEmbeddings.mockResolvedValueOnce({ embedding: [0, 1, 0] });
        const v2 = await rag.getEmbedding('shodný text', 'query');
        expect(v2).toEqual([0, 1, 0]);
        expect(mockEmbeddings).toHaveBeenCalledTimes(2);
        expect(mockEmbeddings).toHaveBeenLastCalledWith({
            model: 'nomic-embed-text',
            prompt: 'search_query: shodný text'
        });
        embedCache._reset();
    });

    test('GET /api/rag/status vrací skutečný EMBEDDING_MODEL a přehled RAG konfigurace', async () => {
        process.env.EMBEDDING_MODEL = 'bge-m3';
        process.env.RAG_HYBRID = '1';
        process.env.RAG_EMBED_PREFIXES = '1';

        const app = express();
        app.use('/api/rag', ragRouter);

        const res = await request(app).get('/api/rag/status');
        expect(res.status).toBe(200);
        expect(res.body.embeddingModel).toBe('bge-m3');
        expect(res.body.config).toMatchObject({
            chunkMaxChars: rag.CHUNK_MAX,
            chunkOverlapChars: rag.CHUNK_OVERLAP,
            kbChunkMaxChars: rag.kbChunkMaxChars(),
            hybrid: true,
            rrf: false,
            embedPrefixes: {
                enabled: false,
                source: 'none'
            }
        });
    });

    test('GET /api/rag/status hlásí aktivní nomic prefixy při EMBEDDING_MODEL=nomic-embed-text a RAG_EMBED_PREFIXES=1', async () => {
        process.env.EMBEDDING_MODEL = 'nomic-embed-text';
        process.env.RAG_EMBED_PREFIXES = '1';

        const app = express();
        app.use('/api/rag', ragRouter);

        const res = await request(app).get('/api/rag/status');
        expect(res.status).toBe(200);
        expect(res.body.embeddingModel).toBe('nomic-embed-text');
        expect(res.body.config.embedPrefixes).toEqual({
            enabled: true,
            source: 'nomic-auto'
        });
    });
});
