// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Shubi (https://tryshubi.com). Part of shubi: https://github.com/tryshubi/shubi
// Keep this notice and the attributions listed in NOTICE (AGPL-3.0 section 7 terms).
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { page, serve } from './server.ts';
import type { Fixture } from './server.ts';
import { Bm25, ask, askMarkdown, askSection, buildPassages, contentBlocks, detectOllama, splitPassages, stem, tokenize } from '../src/ask.ts';
import { importCitations } from '../src/citations.ts';
import { crawl } from '../src/crawl.ts';
import { analyse } from '../src/issues.ts';
import { Store } from '../src/store.ts';

const dir = mkdtempSync(path.join(os.tmpdir(), 'shubi-ask-'));
// Nothing listens on port 1: stands in for "Ollama is not running" without leaving the machine.
const NO_OLLAMA = 'http://127.0.0.1:1';
const words = (n: number, word = 'filler') => Array.from({ length: n }, (_, i) => `${word}${i % 7}`).join(' ');

describe('text processing', () => {
  it('tokenises with stopwords and light stemming', () => {
    expect(tokenize('How do I ship hampers to Singapore?')).toEqual(['ship', 'hamper', 'singapore']);
    expect(stem('companies')).toBe('company');
    expect(stem('shipping')).toBe('ship');
    expect(stem('business')).toBe('business');
    expect(tokenize('Café prices')).toEqual(['cafe', 'price']);
  });

  it('ranks the passage that answers the question first (BM25)', () => {
    const docs = [
      'Our hampers ship across Malaysia within two working days. Delivery to Singapore takes four days.',
      'We were founded in 2015 by two friends who loved baking cookies.',
      'Corporate gifting: bulk hamper orders for companies with custom branding.',
      'Delivery delivery delivery news and updates from our blog.',
    ];
    const index = new Bm25(docs);
    const { scores, coverage, missing } = index.score('How long does delivery to Singapore take?');
    const best = scores.indexOf(Math.max(...scores));
    expect(best).toBe(0);
    // "long" appears nowhere on the site: reported as missing, not held against the passage.
    expect(missing).toEqual(['long']);
    expect(coverage[0]).toBe(1);
    expect(scores[1]).toBe(0);
    // Rare terms weigh more than common ones.
    expect(index.idf('founded')).toBeGreaterThan(index.idf('delivery'));
  });
});

describe('passage splitting', () => {
  it('reads the main content only and keeps the heading path', () => {
    const html = page({
      title: 'Guide',
      body: `<header><nav><a href="/">Home</a> Menu items</nav></header><main><article><header><h1>Shipping guide</h1></header><p>${words(50, 'intro')}</p><h2>Delivery times</h2><p>${words(80, 'time')}</p><h3>Singapore</h3><p>${words(30, 'sg')}</p><aside>Related posts</aside><script>var x = 1;</script></article></main><footer>Copyright footer text here</footer>`,
    });
    const blocks = contentBlocks(html);
    const all = blocks.map((b) => b.text).join(' ');
    expect(all).not.toContain('Menu items');
    expect(all).not.toContain('Copyright');
    expect(all).not.toContain('Related posts');
    expect(all).not.toContain('var x');
    expect(blocks[0]).toEqual({ level: 1, text: 'Shipping guide' });
    const passages = splitPassages(html, 'Guide');
    expect(passages.map((p) => p.heading)).toEqual(['Shipping guide', 'Shipping guide > Delivery times', 'Shipping guide > Delivery times > Singapore']);
    expect(passages[1].words).toBe(80);
  });

  it('cuts long sections into 120 to 300 word chunks at paragraph breaks, and keeps a wall of text whole', () => {
    const paras = Array.from({ length: 8 }, (_, i) => `<p>${words(90, `p${i}x`)}</p>`).join('');
    const chunks = splitPassages(`<html><body><h2>Long section</h2>${paras}<h2>Wall</h2><p>${words(500, 'wall')}</p></body></html>`);
    const section = chunks.filter((c) => c.heading === 'Long section');
    expect(section.map((c) => c.words)).toEqual([270, 270, 180]);
    for (const c of section) {
      expect(c.words).toBeGreaterThanOrEqual(120);
      expect(c.words).toBeLessThanOrEqual(300);
    }
    expect(chunks.find((c) => c.heading === 'Wall')!.words).toBe(500);
    // Without <main>, page chrome outside it is still dropped.
    expect(splitPassages('<html><body><header>Site name</header><p>' + words(20) + '</p><footer>foot</footer></body></html>')[0].text).not.toContain('Site name');
  });
});

describe('ask on a crawled site', () => {
  let site: Fixture;
  let dbFile: string;
  const body = (title: string, content: string) => page({ title, body: `<nav>Home Shop About Contact</nav><main><h1>${title}</h1>${content}</main>` });
  beforeAll(async () => {
    site = await serve({
      '/': { body: body('Gift hampers in Kuala Lumpur', `<p>${words(40, 'home')} Hampers for every occasion.</p><a href="/delivery">Delivery</a><a href="/corporate">Corporate</a><a href="/about">About</a><a href="/faq">FAQ</a>`) },
      '/delivery': { body: body('Delivery information', `<h2>Delivery to Singapore</h2><p>Hampers ordered before noon ship the same day. Delivery to Singapore takes three to four working days by courier, and tracking is sent by email. ${words(60, 'ship')}</p>`) },
      '/corporate': { body: body('Corporate gifts', `<h2>Bulk orders</h2><p>This is ideal for teams. Companies order bulk hampers with their own logo and a message card. ${words(60, 'corp')}</p>`) },
      '/about': { body: body('About us', `<p>We started in 2015 in a small kitchen. ${words(500, 'story')}</p>`) },
      '/faq': { body: body('FAQ', `<h2>Delivery to Singapore</h2><p>Delivery to Singapore takes three to four working days by courier. ${words(30, 'faq')}</p>`) },
      '/robots.txt': { headers: { 'content-type': 'text/plain' }, body: 'User-agent: *\nAllow: /\n' },
    });
    dbFile = path.join(dir, 'crawl.db');
    const store = new Store(dbFile);
    await crawl(site.origin, store, { allowPrivate: true, delayMs: 0, checkExternal: false });
    analyse(store);
    store.close();
  });
  afterAll(async () => {
    await site.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('fetches pages once, respects robots.txt, and caches passages', async () => {
    const store = new Store(dbFile);
    // robots.txt now disallows /about: it must not be fetched again.
    store.setMeta('robotsText', 'User-agent: *\nDisallow: /about\n');
    const before = site.hits.length;
    const first = await buildPassages(store, { maxPages: 500, refresh: false });
    expect(first).toMatchObject({ fetched: 4, blocked: 1, failed: 0 });
    expect(site.hits.slice(before)).not.toContain('/about');
    expect([...site.userAgents].every((ua) => ua.includes('shubi'))).toBe(true);
    const hitsAfter = site.hits.length;
    const second = await buildPassages(store, { maxPages: 500, refresh: false });
    expect(second).toMatchObject({ fetched: 0, cached: 5 });
    expect(site.hits.length).toBe(hitsAfter);
    // Navigation is not part of any passage.
    expect(store.all<{ text: string }>('select text from passages').some((p) => p.text.includes('Home Shop About'))).toBe(false);
    store.setMeta('robotsText', 'User-agent: *\nAllow: /\n');
    await buildPassages(store, { maxPages: 500, refresh: true });
    expect(store.one<{ n: number }>("select count(*) as n from passages where url like '%/about'")!.n).toBe(1);
    store.close();
  });

  it('ranks with BM25 only when Ollama is absent, and flags gaps, competition, context and long passages', async () => {
    expect(await detectOllama(NO_OLLAMA, 'nomic-embed-text')).toBeNull();
    const store = new Store(dbFile);
    const run = await ask(store, [{ query: 'How long does delivery to Singapore take?' }, { query: 'Do you offer vegan halal chocolate?' }, { query: 'bulk hampers with company logo' }, { query: 'When did you start in 2015?' }], { top: 3, ollamaUrl: NO_OLLAMA });
    expect(run.mode).toBe('bm25');
    expect(run.model).toBeNull();
    const [delivery, vegan, corporate, story] = run.results;
    expect(delivery.hits[0].passage.heading).toContain('Delivery to Singapore');
    expect(delivery.flags).toContain('two pages compete');
    expect(vegan.flags).toContain('no strong match');
    expect(corporate.hits[0].passage.url).toMatch(/\/corporate$/);
    expect(corporate.flags).toContain('passage depends on context');
    expect(story.hits[0].passage.url).toMatch(/\/about$/);
    expect(story.flags).toContain('answer buried in a long passage');
    expect(askSection(store)).toContain('Which passage would an AI engine retrieve?');
    const md = askMarkdown(run, 'fixture');
    expect(md).toContain('simulation of the retrieval step');
    expect(md).toContain('## How long does delivery to Singapore take?');
    store.close();
  });

  it('uses imported grounding queries and reports calibration', async () => {
    const store = new Store(dbFile);
    const csv = path.join(dir, 'mapping.csv');
    writeFileSync(csv, `Page URL,Page Citations,Grounding Query,Query Citations\n${site.origin}/faq,4,singapore delivery time,4\n${site.origin}/corporate/,2,corporate hamper logo,2\n${site.origin}/missing,1,gift wrapping,1\n`);
    importCitations(store, [csv]);
    const { groundingQueries } = await import('../src/citations.ts');
    const queries = groundingQueries(store).map((q) => ({ query: q.query, pages: q.pages }));
    const run = await ask(store, queries, { top: 3, ollamaUrl: NO_OLLAMA });
    expect(run.calibration).toEqual({ checked: 2, hits: 2, skipped: 1 });
    expect(readFileSync(csv, 'utf8')).toContain('Grounding Query');
    store.close();
  });
});
