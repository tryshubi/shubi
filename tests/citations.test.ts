// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Shubi (https://tryshubi.com). Part of shubi: https://github.com/tryshubi/shubi
// Keep this notice and the attributions listed in NOTICE (AGPL-3.0 section 7 terms).
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterAll, describe, expect, it } from 'vitest';
import { analyseCitations, citationsSection, detect, groundingQueries, importCitations, parseCsv, parseNumber, readTables, readZip, runCitations, urlKey } from '../src/citations.ts';
import { Store } from '../src/store.ts';

const dir = mkdtempSync(path.join(os.tmpdir(), 'shubi-citations-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const file = (name: string, content: string | Buffer) => {
  const f = path.join(dir, name);
  writeFileSync(f, content);
  return f;
};

/** A crawl of 30 indexable pages, a redirect, a 404 and a noindex page, with known issues. */
function syntheticAudit(name: string): string {
  const folder = path.join(dir, name);
  const dbFile = path.join(folder, 'crawl.db');
  mkdirSync(folder, { recursive: true });
  const store = new Store(dbFile);
  store.setMeta('site', { host: 'www.example.com', home: 'https://www.example.com/' });
  const add = (url: string, fields: Record<string, string | number | null>) => {
    const id = store.addUrl(url, 'page', true, 1, 'link');
    store.update(id, { state: 'done', is_html: 1, status: 200, word_count: 500, h2_count: 3, ms: 200, ...fields });
    return id;
  };
  for (let i = 0; i < 30; i++) {
    const id = add(`https://www.example.com/p${i}/`, { indexable: 1, word_count: i < 12 ? 900 : 300 });
    // Pages 12-29 (never cited) lack an h1; one cited page does too.
    if (i >= 12 || i === 0) store.flag('h1_missing', id);
    if (i === 3) store.flag('title_duplicate', id, '2 pages share this title');
  }
  add('https://www.example.com/old', { status: 301, final_url: 'https://www.example.com/p5/', is_html: 0 });
  add('https://www.example.com/gone', { status: 404, is_html: 0 });
  add('https://www.example.com/hidden', { indexable: 0, index_reason: 'noindex' });
  store.flag('ai_search_bots_blocked', null, 'GPTBot');
  store.close();
  return folder;
}

describe('reading exports', () => {
  it('parses CSV with quotes, BOM, semicolons and UTF-16', () => {
    expect(parseCsv('﻿Page,Citations\n"https://a.com/x,y",3\r\n')).toEqual([['Page', 'Citations'], ['https://a.com/x,y', '3']]);
    expect(parseCsv('Page;Citations\nhttps://a.com/;1.234\n')).toEqual([['Page', 'Citations'], ['https://a.com/', '1.234']]);
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Page\tCitations\nhttps://a.com/\t2\n', 'utf16le')]);
    expect(readTables(file('u16.csv', utf16))[0].rows[1]).toEqual(['https://a.com/', '2']);
  });

  it('reads numbers in common spellings', () => {
    expect(parseNumber('1,234')).toBe(1234);
    expect(parseNumber('12.5%')).toBe(12.5);
    expect(parseNumber('1.234,5')).toBe(1234.5);
    expect(parseNumber('-')).toBeNull();
    expect(parseNumber('')).toBeNull();
  });

  it('normalises URLs for joining', () => {
    expect(urlKey('http://WWW.Example.com/a/')).toBe('example.com/a');
    expect(urlKey('https://example.com/a?utm_source=x#:~:text=hi')).toBe('example.com/a');
    expect(urlKey('example.com/a/b/')).toBe('example.com/a/b');
    expect(urlKey('/a/', 'https://www.example.com/')).toBe('example.com/a');
    expect(urlKey('https://example.com/caf%C3%A9')).toBe(urlKey('https://example.com/café'));
  });

  it('detects Bing, exporter and Search Console shapes', () => {
    const d = (rows: string[][], name = 'x.csv') => detect(name, { name, rows }).detected;
    expect(d([['Page', 'Citations'], ['https://a.com/', '4']])).toMatchObject({ source: 'bing', kind: 'pages' });
    expect(d([['Grounding Query', 'Intent', 'Topic', 'Citations', 'Citation Share'], ['best crm', 'Commercial', 'CRM', '5', '10%']])).toMatchObject({ source: 'bing', kind: 'queries', columns: { query: 'Grounding Query', citations: 'Citations', share: 'Citation Share' } });
    expect(d([['Date', 'Citations', 'Cited Pages'], ['2026-11-01', '10', '3']])).toMatchObject({ kind: 'timeseries' });
    expect(d([['query', 'intent', 'topic', 'citation_share', 'page', 'citations'], ['q', '', '', '', 'https://a.com/', '2']])).toMatchObject({ kind: 'mapping', columns: { url: 'page', query: 'query' } });
    expect(d([['Page URL', 'Page Citations', 'Grounding Query', 'Intent', 'Query Citations', 'Topic'], ['https://a.com/', '9', 'q', '', '3', '']])).toMatchObject({ kind: 'mapping', columns: { page_citations: 'Page Citations', citations: 'Query Citations' } });
    expect(d([['Top pages', 'Clicks', 'Impressions', 'CTR', 'Position'], ['https://a.com/', '1', '20', '5%', '3.1']], 'Pages.csv')).toMatchObject({ source: 'gsc', kind: 'pages' });
    expect(d([['Top pages', 'Clicks', 'Impressions'], ['https://a.com/', '1', '20']], 'Generative AI Pages.csv')).toMatchObject({ source: 'gsc-ai' });
    // A title row above the header, as some exports have.
    expect(d([['AI Performance export'], ['Page', 'Citations'], ['https://a.com/', '1']])).toMatchObject({ kind: 'pages', note: 'header found on row 2' });
    expect(d([['Country', 'Clicks'], ['MY', '3']])).toMatchObject({ kind: null });
  });

  it('reads a ZIP of CSVs (Search Console download)', () => {
    const entry = (name: string, text: string) => {
      const data = zlib.deflateRawSync(Buffer.from(text));
      const n = Buffer.from(name);
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(8, 8);
      local.writeUInt32LE(data.length, 18);
      local.writeUInt32LE(text.length, 22);
      local.writeUInt16LE(n.length, 26);
      return { name: n, data, local, size: text.length };
    };
    const items = [entry('Pages.csv', 'Top pages,Clicks,Impressions\nhttps://a.com/,1,2\n'), entry('Countries.csv', 'Country,Clicks\nMY,1\n')];
    const parts: Buffer[] = [];
    const central: Buffer[] = [];
    let offset = 0;
    for (const it of items) {
      const c = Buffer.alloc(46);
      c.writeUInt32LE(0x02014b50, 0);
      c.writeUInt16LE(8, 10);
      c.writeUInt32LE(it.data.length, 20);
      c.writeUInt32LE(it.size, 24);
      c.writeUInt16LE(it.name.length, 28);
      c.writeUInt32LE(offset, 42);
      central.push(c, it.name);
      parts.push(it.local, it.name, it.data);
      offset += 30 + it.name.length + it.data.length;
    }
    const cd = Buffer.concat(central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(items.length, 10);
    end.writeUInt32LE(cd.length, 12);
    end.writeUInt32LE(offset, 16);
    const zip = Buffer.concat([...parts, cd, end]);
    expect([...readZip(zip).keys()]).toEqual(['Pages.csv', 'Countries.csv']);
    const tables = readTables(file('gsc.zip', zip));
    expect(tables.map((t) => t.name)).toEqual(['Pages.csv', 'Countries.csv']);
    expect(tables[0].rows[1]).toEqual(['https://a.com/', '1', '2']);
  });
});

describe('cited against uncited pages', () => {
  it('joins cited URLs to the crawl and compares issues', async () => {
    const folder = syntheticAudit('a1');
    const pagesCsv = file('AIPageStatsReport.csv', ['Page,Citations', ...Array.from({ length: 12 }, (_, i) => `http://example.com/p${i},${20 - i}`), 'https://www.example.com/old,7', 'https://www.example.com/gone,6', 'https://www.example.com/hidden/,5', 'https://www.example.com/never-crawled,4', 'https://other.org/x,3', 'https://www.example.com/p20,0'].join('\n'));
    const mappingCsv = file('bing-aip_example_mapping.csv', 'query,intent,topic,citation_share,page,citations\nwhat is p1,,,,https://www.example.com/p1/,3\nbest p one,,,,https://www.example.com/p1/,2\n=cmd|evil,,,,https://www.example.com/p2/,1\n');
    const queriesCsv = file('AISearchQueriesReport.csv', 'Grounding Query,Intent,Topic,Citations,Citation Share\nhow to do p,Informational,P,9,12%\n');
    const store = new Store(path.join(folder, 'crawl.db'));
    const detected = importCitations(store, [pagesCsv, mappingCsv, queriesCsv]);
    expect(detected.map((d) => d.kind)).toEqual(['pages', 'mapping', 'queries']);
    const a = analyseCitations(store)!;
    store.close();

    expect(a.signal.source).toBe('bing');
    // 12 direct matches; /old redirects to /p5 (already cited). p20 has 0 citations: not cited.
    expect(a.citedIndexable).toBe(12);
    expect(a.uncitedIndexable).toBe(18);
    const h1 = a.comparisons.find((c) => c.id === 'h1_missing')!;
    expect(h1).toMatchObject({ citedWith: 1, citedN: 12, uncitedWith: 18, uncitedN: 18, comparable: true, weak: false });
    expect(Math.round(h1.diff)).toBe(-92);
    expect(a.comparisons[0].id).toBe('h1_missing');
    expect(a.siteWide).toEqual(['AI answer crawlers are blocked in robots.txt']);
    expect(a.numeric[0]).toMatchObject({ cited: 900, uncited: 300 });

    const status = Object.fromEntries(a.pages.map((p) => [p.url, p.status]));
    expect(status['https://www.example.com/old']).toBe('redirected');
    expect(status['https://www.example.com/gone']).toBe('broken');
    expect(status['https://www.example.com/hidden/']).toBe('not indexable');
    expect(status['https://www.example.com/never-crawled']).toBe('not in crawl');
    expect(status['https://other.org/x']).toBe('other site');
    expect(status['https://www.example.com/p20']).toBeUndefined();

    const regressions = a.regressions.map((r) => r.url);
    expect(regressions).toContain('https://www.example.com/gone');
    expect(regressions).toContain('https://www.example.com/hidden/');
    expect(regressions).toContain('https://www.example.com/p3/'); // title_duplicate is an error
    expect(a.outside.map((p) => p.status).sort()).toEqual(['not in crawl', 'other site', 'redirected']);
    expect(a.queries.find((q) => q.url.endsWith('/p1/'))!.queries.map((q) => q.query)).toEqual(['what is p1', 'best p one']);
    expect(a.queriesOnly).toEqual([{ query: 'how to do p', citations: 9 }]);
  });

  it('says when samples are too small, writes a guarded CSV and an escaped section', async () => {
    const folder = syntheticAudit('a2');
    const f = file('few.csv', 'Page,Citations\nhttps://www.example.com/p1/,2\nhttps://www.example.com/p2/,1\n');
    const m = file('map.csv', 'Page URL,Page Citations,Grounding Query,Query Citations\nhttps://www.example.com/p1/,2,<script>x</script>,2\nhttps://www.example.com/p2/,1,=HYPERLINK("x"),1\n');
    const logs: string[] = [];
    const orig = console.log;
    console.log = (...x: unknown[]) => logs.push(x.join(' '));
    try {
      await runCitations([f, m, '--audit', folder, '--reset']);
    } finally {
      console.log = orig;
    }
    const out = logs.join('\n');
    expect(out).toContain('bing pages, 2 rows (url="Page", citations="Citations")');
    expect(out).toContain('Too few pages on one side');
    const csv = readFileSync(path.join(folder, 'citations.csv'), 'utf8');
    expect(csv).toContain("'=HYPERLINK");
    const store = new Store(path.join(folder, 'crawl.db'));
    const html = citationsSection(store);
    expect(groundingQueries(store).map((q) => q.query)).toContain('<script>x</script>');
    store.close();
    expect(html).toContain('&lt;script&gt;x&lt;/script&gt;');
    expect(html).not.toContain('<script>');
    expect(html).toContain('correlation, not cause');
    expect(html).toContain('Too few pages on one side');
  });

  it('returns nothing for an audit without imports', async () => {
    const folder = syntheticAudit('a3');
    const store = new Store(path.join(folder, 'crawl.db'));
    expect(citationsSection(store)).toBe('');
    store.close();
  });
});
