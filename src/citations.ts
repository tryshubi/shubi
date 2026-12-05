// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Shubi (https://tryshubi.com). Part of shubi: https://github.com/tryshubi/shubi
// Keep this notice and the attributions listed in NOTICE (AGPL-3.0 section 7 terms).
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type { SiteInfo } from './crawl.ts';
import { ISSUES, ISSUE_BY_ID } from './issues.ts';
import type { Severity } from './issues.ts';
import { Store } from './store.ts';

// Which pages do AI answer engines actually cite, and how do they differ from the pages they do not?
// Reads Bing Webmaster Tools "AI Performance" exports (and Google Search Console performance exports),
// joins the cited URLs to the crawl and compares cited with uncited indexable pages across every check.
// Export formats are not versioned, so columns are detected by name and by what the values look like.

export type Source = 'bing' | 'gsc-ai' | 'gsc' | 'list';
export type Kind = 'pages' | 'queries' | 'mapping' | 'timeseries';
type Field = 'url' | 'query' | 'citations' | 'page_citations' | 'clicks' | 'impressions' | 'share' | 'intent' | 'topic' | 'date';
export type Table = { name: string; rows: string[][] };
export type Detected = { file: string; table: string; source: Source; kind: Kind | null; columns: Partial<Record<Field, string>>; rows: number; note: string | null };

const e = (s: unknown): string => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const num = (n: number): string => n.toLocaleString('en-US');

export const CITATION_SCHEMA = `
create table if not exists citation_imports (id integer primary key, file text not null, table_name text not null, source text not null, kind text not null, columns text not null, rows integer not null, date_from text, date_to text, imported_at text not null);
create table if not exists citations (import_id integer not null, url text, url_key text, query text, citations real, page_citations real, clicks real, impressions real, share real, intent text, topic text, date text);
create index if not exists citations_key on citations (url_key);
create index if not exists citations_import on citations (import_id);
`;

// ---------- Reading files: CSV (any common delimiter, UTF-8 or UTF-16), ZIP of CSVs (Search Console), XLSX ----------

export function parseCsv(text: string): string[][] {
  const clean = text.replace(/^﻿/, '');
  const firstLine = clean.slice(0, clean.search(/\r?\n/) === -1 ? clean.length : clean.search(/\r?\n/));
  const counts = [',', ';', '\t'].map((d) => ({ d, n: firstLine.split(d).length - 1 }));
  const delim = counts.sort((a, b) => b.n - a.n)[0].n > 0 ? counts[0].d : ',';
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i];
    if (quoted) {
      if (c === '"') {
        if (clean[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += c;
    } else if (c === '"' && cell === '') quoted = true;
    else if (c === delim) {
      row.push(cell);
      cell = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && clean[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += c;
  }
  if (cell !== '' || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

function decodeText(buf: Buffer): string {
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf.subarray(2));
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf.subarray(2));
  return new TextDecoder('utf-8').decode(buf);
}

const MAX_UNZIPPED = 200 * 1024 * 1024;

/** Minimal ZIP reader (stored and deflate entries), enough for Search Console exports and XLSX files. */
export function readZip(buf: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('not a readable ZIP file');
  const entries = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  let total = 0;
  for (let n = 0; n < entries && p + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10);
    const compressed = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/') || buf.readUInt32LE(local) !== 0x04034b50) continue;
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + compressed);
    const body = method === 0 ? data : method === 8 ? zlib.inflateRawSync(data, { maxOutputLength: MAX_UNZIPPED - total }) : null;
    if (!body) continue;
    total += body.length;
    out.set(name, body);
  }
  return out;
}

const xmlText = (s: string): string =>
  s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d))).replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&amp;/g, '&');

function colIndex(ref: string): number {
  const letters = /^[A-Z]+/.exec(ref)?.[0] ?? 'A';
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** Sheets of an XLSX workbook as rows of text. Formulas give their cached value. */
export function readXlsx(files: Map<string, Buffer>): Table[] {
  const get = (name: string) => files.get(name)?.toString('utf8') ?? '';
  const shared = [...get('xl/sharedStrings.xml').matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => xmlText([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join('')));
  const rels = new Map([...get('xl/_rels/workbook.xml.rels').matchAll(/<Relationship\b[^>]*>/g)].map((m) => [/Id="([^"]+)"/.exec(m[0])?.[1] ?? '', /Target="([^"]+)"/.exec(m[0])?.[1] ?? '']));
  const tables: Table[] = [];
  for (const m of get('xl/workbook.xml').matchAll(/<sheet\b[^>]*>/g)) {
    const name = xmlText(/name="([^"]*)"/.exec(m[0])?.[1] ?? 'Sheet');
    const rid = /r:id="([^"]+)"/.exec(m[0])?.[1] ?? '';
    let target = rels.get(rid) ?? '';
    target = target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`;
    const xml = get(target);
    const rows: string[][] = [];
    for (const r of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const row: string[] = [];
      for (const c of r[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = c[1];
        const inner = c[2] ?? '';
        const idx = colIndex(/r="([A-Z]+)\d*"/.exec(attrs)?.[1] ?? String.fromCharCode(65 + Math.min(row.length, 25)));
        const type = /t="([^"]+)"/.exec(attrs)?.[1];
        const v = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1];
        let value = '';
        if (type === 's' && v !== undefined) value = shared[Number(v)] ?? '';
        else if (type === 'inlineStr') value = xmlText([...inner.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join(''));
        else if (v !== undefined) value = xmlText(v);
        while (row.length < idx) row.push('');
        row[idx] = value;
      }
      if (row.some((x) => x.trim())) rows.push(row);
    }
    tables.push({ name, rows });
  }
  return tables;
}

export function readTables(file: string): Table[] {
  const buf = readFileSync(file);
  if (buf.length >= 4 && buf.readUInt32LE(0) === 0x04034b50) {
    const files = readZip(buf);
    if (files.has('xl/workbook.xml')) return readXlsx(files);
    return [...files].filter(([name]) => /\.(csv|tsv|txt)$/i.test(name)).map(([name, body]) => ({ name, rows: parseCsv(decodeText(body)) }));
  }
  if (/\.xls$/i.test(file)) throw new Error(`${path.basename(file)} is an old-style .xls workbook. Open it and save as CSV (UTF-8) or .xlsx.`);
  return [{ name: path.basename(file), rows: parseCsv(decodeText(buf)) }];
}

// ---------- Column detection ----------

const key = (h: string): string => h.toLowerCase().replace(/[^a-z0-9]+/g, '');
const NAMES: Record<Field, string[]> = {
  url: ['page', 'pageurl', 'pageurls', 'url', 'urls', 'toppages', 'pages', 'landingpage', 'address', 'aipage', 'citedpage', 'citedurl', 'citedurls', 'link', 'pageaddress'],
  query: ['groundingquery', 'groundingqueries', 'query', 'queries', 'topqueries', 'searchquery', 'prompt', 'question', 'keyword'],
  citations: ['citations', 'citationcount', 'citedcount', 'timescited', 'numberofcitations', 'aicitations', 'querycitations', 'totalcitations', 'cited'],
  page_citations: ['pagecitations'],
  clicks: ['clicks', 'urlclicks'],
  impressions: ['impressions'],
  share: ['citationshare', 'citationrate', 'share'],
  intent: ['intent'],
  topic: ['topic', 'topics', 'topicclusters'],
  date: ['date', 'day', 'week', 'month', 'period'],
};
const looksLikeUrl = (v: string): boolean => /^(https?:\/\/|www\.|\/)/i.test(v.trim()) || /^[a-z0-9-]+(\.[a-z0-9-]+)+(\/|$)/i.test(v.trim());

function detectHeader(header: string[], body: string[][]): Partial<Record<Field, number>> {
  const keys = header.map(key);
  const found: Partial<Record<Field, number>> = {};
  for (const field of Object.keys(NAMES) as Field[]) {
    for (const name of NAMES[field]) {
      const i = keys.indexOf(name);
      if (i >= 0 && !Object.values(found).includes(i)) {
        found[field] = i;
        break;
      }
    }
  }
  // Looser names when no exact one matched.
  const free = (i: number) => !Object.values(found).includes(i);
  keys.forEach((k, i) => {
    if (!free(i)) return;
    if (found.query === undefined && /query|queries|prompt/.test(k)) found.query = i;
    else if (found.citations === undefined && /citation|cited/.test(k) && !/share|rate|mapped|page|url|percent/.test(k)) found.citations = i;
    else if (found.url === undefined && /url|page/.test(k) && !/cited?pages|citation|count|num|total/.test(k)) found.url = i;
    else if (found.date === undefined && /date/.test(k)) found.date = i;
  });
  const sample = body.slice(0, 200);
  const urlShare = (i: number) => {
    const vals = sample.map((r) => (r[i] ?? '').trim()).filter(Boolean);
    return vals.length ? vals.filter(looksLikeUrl).length / vals.length : 0;
  };
  // A "page" column whose values are not addresses is something else (a count, a title).
  if (found.url !== undefined && urlShare(found.url) < 0.5) delete found.url;
  if (found.url === undefined) {
    for (let i = 0; i < header.length; i++) if (free(i) && urlShare(i) >= 0.6) found.url = i;
  }
  return found;
}

const GSC_AI_NAME = /generative|gen[\s_-]?ai|ai[\s_-]?(mode|overview|performance)|\bai\b/i;

export function detect(file: string, table: Table, as: Source | null = null): { detected: Detected; records: Partial<Record<Field, string>>[] } {
  const base: Detected = { file, table: table.name, source: as ?? 'bing', kind: null, columns: {}, rows: 0, note: null };
  for (let h = 0; h < Math.min(10, table.rows.length); h++) {
    const header = table.rows[h];
    const body = table.rows.slice(h + 1);
    const cols = detectHeader(header, body);
    const has = (f: Field) => cols[f] !== undefined;
    const kind: Kind | null = has('url') && has('query') ? 'mapping' : has('url') ? 'pages' : has('query') ? 'queries' : has('date') && (has('citations') || has('clicks') || has('impressions')) ? 'timeseries' : null;
    if (!kind) continue;
    const source: Source = as ?? (has('citations') || has('page_citations') || has('share') ? 'bing' : has('clicks') || has('impressions') ? (GSC_AI_NAME.test(`${path.basename(file)} ${table.name}`) ? 'gsc-ai' : 'gsc') : 'list');
    const columns: Partial<Record<Field, string>> = {};
    for (const [f, i] of Object.entries(cols)) columns[f as Field] = header[i as number];
    const records = body.map((r) => {
      const rec: Partial<Record<Field, string>> = {};
      for (const [f, i] of Object.entries(cols)) rec[f as Field] = (r[i as number] ?? '').trim();
      return rec;
    });
    return { detected: { ...base, source, kind, columns, rows: records.length, note: h ? `header found on row ${h + 1}` : null }, records };
  }
  return { detected: { ...base, note: 'skipped: no page, query or date column recognised' }, records: [] };
}

/** "1,234", "12.5%", "1.234,5" and "-" read as numbers; blank and "-" as null. */
export function parseNumber(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  let s = raw.trim().replace(/[\s% ]/g, '');
  if (!s || s === '-' || s === '~') return null;
  if (s.includes(',') && s.includes('.')) s = s.lastIndexOf(',') > s.lastIndexOf('.') ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  else if (/^\d{1,3}(,\d{3})+$/.test(s)) s = s.replace(/,/g, '');
  else s = s.replace(',', '.');
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** Comparable form of a URL: no protocol, no www, no trailing slash, no fragment, no tracking parameters. */
export function urlKey(raw: string, base?: string): string | null {
  let s = raw.trim();
  if (!s) return null;
  if (s.startsWith('/') && base) {
    try {
      s = new URL(s, base).href;
    } catch {
      return null;
    }
  } else if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  try {
    const u = new URL(s);
    let p = u.pathname.replace(/\/+$/, '');
    try {
      p = encodeURI(decodeURI(p));
    } catch {
      // keep as is
    }
    const params = [...u.searchParams].filter(([k]) => !/^(utm_|gclid$|fbclid$|msclkid$|srsltid$)/i.test(k)).sort(([a], [b]) => a.localeCompare(b));
    return `${u.hostname.toLowerCase().replace(/^www\./, '')}${p}${params.length ? `?${new URLSearchParams(params).toString()}` : ''}`;
  } catch {
    return null;
  }
}

export function importCitations(store: Store, files: string[], opts: { as?: Source | null; reset?: boolean } = {}): Detected[] {
  store.db.exec(CITATION_SCHEMA);
  const site = store.getMeta<SiteInfo>('site');
  const home = site?.home;
  const out: Detected[] = [];
  store.db.exec('begin');
  try {
    if (opts.reset) store.db.exec('delete from citations; delete from citation_imports;');
    for (const file of files) {
      for (const table of readTables(file)) {
        const { detected, records } = detect(file, table, opts.as ?? null);
        out.push(detected);
        if (!detected.kind) continue;
        for (const old of store.all<{ id: number }>('select id from citation_imports where file = ? and table_name = ?', path.basename(file), table.name)) {
          store.run('delete from citations where import_id = ?', old.id);
          store.run('delete from citation_imports where id = ?', old.id);
        }
        const dates = records.map((r) => r.date).filter((d): d is string => Boolean(d)).sort();
        const res = store.db
          .prepare('insert into citation_imports (file, table_name, source, kind, columns, rows, date_from, date_to, imported_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(path.basename(file), table.name, detected.source, detected.kind, JSON.stringify(detected.columns), records.length, dates[0] ?? null, dates[dates.length - 1] ?? null, new Date().toISOString());
        const id = Number(res.lastInsertRowid);
        const insert = store.db.prepare('insert into citations (import_id, url, url_key, query, citations, page_citations, clicks, impressions, share, intent, topic, date) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
        for (const r of records) {
          if (detected.kind !== 'timeseries' && !r.url && !r.query) continue;
          insert.run(id, r.url || null, r.url ? urlKey(r.url, home) : null, r.query || null, parseNumber(r.citations), parseNumber(r.page_citations), parseNumber(r.clicks), parseNumber(r.impressions), parseNumber(r.share), r.intent || null, r.topic || null, r.date || null);
        }
      }
    }
    store.db.exec('commit');
  } catch (err) {
    store.db.exec('rollback');
    throw err;
  }
  return out;
}

// ---------- Analysis ----------

export type CitedPage = {
  url: string;
  key: string;
  metric: number | null;
  status: 'indexable' | 'redirected' | 'not indexable' | 'broken' | 'not crawled' | 'not in crawl' | 'other site';
  detail: string | null;
  /** The crawled page the citation counts for (the redirect target for a redirected URL). */
  pageId: number | null;
  pageUrl: string | null;
};
export type IssueComparison = { id: string; title: string; severity: Severity; group: string; citedWith: number; citedN: number; uncitedWith: number; uncitedN: number; citedPct: number; uncitedPct: number; diff: number; comparable: boolean; weak: boolean };
export type CitationAnalysis = {
  signal: { source: Source; label: string; metric: string };
  imports: { file: string; table_name: string; source: string; kind: string; columns: string; rows: number; date_from: string | null; date_to: string | null }[];
  pages: CitedPage[];
  citedIndexable: number;
  uncitedIndexable: number;
  comparisons: IssueComparison[];
  siteWide: string[];
  numeric: { label: string; cited: number | null; uncited: number | null }[];
  regressions: { url: string; metric: number | null; status: string; problems: { title: string; detail: string | null }[] }[];
  outside: CitedPage[];
  queries: { url: string; queries: { query: string; citations: number | null }[] }[];
  queriesOnly: { query: string; citations: number | null }[];
};

export const MIN_SAMPLE = 10;
const SIGNALS: Record<Source, { label: string; metric: string; column: 'citations' | 'impressions' | 'clicks' | null }> = {
  bing: { label: 'cited in Bing AI answers (Copilot and partners)', metric: 'citations', column: 'citations' },
  'gsc-ai': { label: 'shown in Google AI Overviews or AI Mode', metric: 'impressions', column: 'impressions' },
  list: { label: 'on the imported list of cited pages', metric: 'listed', column: null },
  gsc: { label: 'clicked in Google Search (not an AI signal)', metric: 'clicks', column: 'clicks' },
};

function hasTable(store: Store, name: string): boolean {
  return Boolean(store.one("select 1 from sqlite_master where type = 'table' and name = ?", name));
}

const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

export function analyseCitations(store: Store): CitationAnalysis | null {
  if (!hasTable(store, 'citation_imports')) return null;
  const imports = store.all<CitationAnalysis['imports'][number] & { id: number }>('select * from citation_imports order by id');
  if (!imports.length) return null;
  const site = store.getMeta<SiteInfo>('site');
  const siteHost = (site?.host ?? '').toLowerCase().replace(/^www\./, '');
  const pageImports = imports.filter((i) => i.kind === 'pages' || i.kind === 'mapping');
  const source = (['bing', 'gsc-ai', 'list', 'gsc'] as Source[]).find((s) => pageImports.some((i) => i.source === s)) ?? 'bing';
  const sig = SIGNALS[source];

  // One figure per page and file, then the highest across files (the same period exported twice must not count twice).
  const perPage = new Map<string, { url: string; metric: number | null }>();
  for (const imp of pageImports.filter((i) => i.source === source)) {
    const rows = store.all<{ url: string; url_key: string; citations: number | null; page_citations: number | null; clicks: number | null; impressions: number | null }>('select url, url_key, citations, page_citations, clicks, impressions from citations where import_id = ? and url_key is not null', imp.id);
    const local = new Map<string, { url: string; sum: number | null; pageMax: number | null }>();
    for (const r of rows) {
      const v = sig.column ? r[sig.column] : null;
      const cur = local.get(r.url_key) ?? { url: r.url, sum: null, pageMax: null };
      if (v !== null) cur.sum = (cur.sum ?? 0) + v;
      if (r.page_citations !== null) cur.pageMax = Math.max(cur.pageMax ?? 0, r.page_citations);
      local.set(r.url_key, cur);
    }
    for (const [k, v] of local) {
      const m = v.pageMax ?? v.sum;
      const prev = perPage.get(k);
      if (!prev || (m ?? -1) > (prev.metric ?? -1)) perPage.set(k, { url: v.url, metric: m });
    }
  }

  type Row = { id: number; url: string; state: string; status: number | null; error: string | null; final_url: string | null; indexable: number | null; index_reason: string | null; robots_blocked: number };
  const crawled = store.all<Row>("select id, url, state, status, error, final_url, indexable, index_reason, robots_blocked from urls where internal = 1 and kind = 'page'");
  const byKey = new Map<string, Row>();
  const byLower = new Map<string, Row>();
  for (const r of crawled) {
    const k = urlKey(r.url);
    if (!k) continue;
    // Prefer the row that holds the page over a duplicate spelling that redirects.
    const prev = byKey.get(k);
    if (!prev || (prev.indexable !== 1 && r.indexable === 1)) byKey.set(k, r);
    if (!byLower.has(k.toLowerCase())) byLower.set(k.toLowerCase(), r);
  }
  const lookup = (k: string) => byKey.get(k) ?? byLower.get(k.toLowerCase());

  const pages: CitedPage[] = [];
  for (const [k, v] of perPage) {
    const cited = source === 'list' ? true : (v.metric ?? 0) > 0;
    if (!cited) continue;
    const host = k.split(/[/?]/)[0];
    const row = lookup(k);
    const page: CitedPage = { url: v.url, key: k, metric: v.metric, status: 'not in crawl', detail: null, pageId: null, pageUrl: null };
    if (!row) {
      if (siteHost && host !== siteHost) page.status = 'other site';
      else page.detail = 'not linked from the crawled pages, or beyond the crawl limits';
    } else if (row.state !== 'done') {
      page.status = 'not crawled';
      page.detail = row.robots_blocked ? 'blocked by robots.txt' : row.state === 'skipped' ? 'excluded from the crawl' : 'beyond the page limit';
    } else if (row.error || (row.status !== null && row.status >= 400)) {
      page.status = 'broken';
      page.detail = row.error ?? `HTTP ${row.status}`;
      page.pageId = row.id;
      page.pageUrl = row.url;
    } else if (row.status !== null && row.status >= 300 && row.status < 400) {
      const target = row.final_url ? lookup(urlKey(row.final_url) ?? '') : undefined;
      page.status = 'redirected';
      page.detail = `HTTP ${row.status} to ${row.final_url ?? '?'}`;
      if (target && target.indexable === 1) {
        page.pageId = target.id;
        page.pageUrl = target.url;
      }
    } else if (row.indexable === 1) {
      page.status = 'indexable';
      page.pageId = row.id;
      page.pageUrl = row.url;
    } else {
      page.status = 'not indexable';
      page.detail = row.index_reason ?? (row.status === 200 ? 'not an HTML page' : `HTTP ${row.status}`);
      page.pageId = row.id;
      page.pageUrl = row.url;
    }
    pages.push(page);
  }
  pages.sort((a, b) => (b.metric ?? 0) - (a.metric ?? 0) || a.url.localeCompare(b.url));

  // Cited and uncited indexable pages, compared across every check that marks individual pages.
  const indexable = store.all<{ id: number }>("select id from urls where internal = 1 and kind = 'page' and indexable = 1").map((r) => r.id);
  const citedIds = new Set(pages.filter((p) => p.pageId !== null && (p.status === 'indexable' || p.status === 'redirected')).map((p) => p.pageId!));
  const indexSet = new Set(indexable);
  for (const id of [...citedIds]) if (!indexSet.has(id)) citedIds.delete(id);
  const citedN = citedIds.size;
  const uncitedN = indexable.length - citedN;
  const hits = new Map<string, { cited: number; uncited: number }>();
  for (const r of store.all<{ issue: string; url_id: number }>('select distinct issue, url_id from issues where url_id is not null')) {
    if (!indexSet.has(r.url_id)) continue;
    const h = hits.get(r.issue) ?? { cited: 0, uncited: 0 };
    if (citedIds.has(r.url_id)) h.cited += 1;
    else h.uncited += 1;
    hits.set(r.issue, h);
  }
  const comparisons: IssueComparison[] = [];
  for (const [id, h] of hits) {
    const def = ISSUE_BY_ID.get(id);
    const citedPct = citedN ? (h.cited / citedN) * 100 : 0;
    const uncitedPct = uncitedN ? (h.uncited / uncitedN) * 100 : 0;
    const comparable = citedN >= MIN_SAMPLE && uncitedN >= MIN_SAMPLE;
    // Two-proportion z-test: below 1.96 the gap could easily be chance.
    const pool = (h.cited + h.uncited) / Math.max(1, citedN + uncitedN);
    const se = Math.sqrt(pool * (1 - pool) * (1 / Math.max(1, citedN) + 1 / Math.max(1, uncitedN)));
    const z = se ? Math.abs(citedPct - uncitedPct) / 100 / se : 0;
    comparisons.push({ id, title: def?.title ?? id, severity: def?.severity ?? 'notice', group: def?.group ?? '', citedWith: h.cited, citedN, uncitedWith: h.uncited, uncitedN, citedPct, uncitedPct, diff: citedPct - uncitedPct, comparable, weak: z < 1.96 });
  }
  comparisons.sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff) || a.title.localeCompare(b.title));
  const siteWide = [...new Set(store.all<{ issue: string }>('select distinct issue from issues where url_id is null').map((r) => r.issue))]
    .map((id) => ISSUE_BY_ID.get(id))
    .filter((d) => d && d.group === 'AI search')
    .map((d) => d!.title);

  const feature = (label: string, sql: string) => {
    const vals = store.all<{ id: number; v: number | null }>(sql);
    const pick = (inCited: boolean) => median(vals.filter((r) => indexSet.has(r.id) && citedIds.has(r.id) === inCited && r.v !== null).map((r) => r.v!));
    return { label, cited: pick(true), uncited: pick(false) };
  };
  const numeric = [
    feature('Words of main content', 'select id, word_count as v from urls where indexable = 1'),
    feature('h2 subheadings', 'select id, h2_count as v from urls where indexable = 1'),
    feature('Clicks from the homepage', 'select id, depth as v from urls where indexable = 1'),
    feature('Internal links pointing to the page', "select u.id, (select count(distinct l.from_id) from links l where l.to_id = u.id and l.type = 'a') as v from urls u where u.indexable = 1"),
    feature('HTML response time (ms)', 'select id, ms as v from urls where indexable = 1'),
  ];

  const errorIds = new Set(ISSUES.filter((i) => i.severity === 'error').map((i) => i.id));
  const regressions: CitationAnalysis['regressions'] = [];
  for (const p of pages) {
    if (p.status === 'broken' || p.status === 'not indexable') {
      regressions.push({ url: p.url, metric: p.metric, status: p.status, problems: [{ title: p.status === 'broken' ? 'The cited URL does not work' : 'The cited URL cannot be indexed', detail: p.detail }] });
      continue;
    }
    if (p.pageId === null) continue;
    const problems = store.all<{ issue: string; detail: string | null }>('select issue, detail from issues where url_id = ?', p.pageId).filter((r) => errorIds.has(r.issue));
    if (problems.length) regressions.push({ url: p.pageUrl ?? p.url, metric: p.metric, status: p.status, problems: problems.map((r) => ({ title: ISSUE_BY_ID.get(r.issue)?.title ?? r.issue, detail: r.detail })) });
  }

  const mapping = store.all<{ url_key: string; url: string; query: string; citations: number | null }>("select c.url_key, c.url, c.query, max(c.citations) as citations from citations c join citation_imports i on i.id = c.import_id where i.kind = 'mapping' and c.query is not null and c.url_key is not null group by c.url_key, c.query order by citations desc");
  const byPage = new Map<string, { url: string; queries: { query: string; citations: number | null }[] }>();
  for (const m of mapping) {
    const entry = byPage.get(m.url_key) ?? { url: m.url, queries: [] };
    entry.queries.push({ query: m.query, citations: m.citations });
    byPage.set(m.url_key, entry);
  }
  const queriesOnly = store.all<{ query: string; citations: number | null }>("select c.query, max(c.citations) as citations from citations c join citation_imports i on i.id = c.import_id where i.kind = 'queries' and c.query is not null group by c.query order by citations desc");

  return {
    signal: { source, label: sig.label, metric: sig.metric },
    imports,
    pages,
    citedIndexable: citedN,
    uncitedIndexable: uncitedN,
    comparisons,
    siteWide,
    numeric,
    regressions,
    outside: pages.filter((p) => p.status === 'not in crawl' || p.status === 'other site' || p.status === 'redirected' || p.status === 'not crawled'),
    queries: [...byPage.values()],
    queriesOnly,
  };
}

/** Grounding queries from imported exports, most cited first, with the pages cited for each when known. */
export function groundingQueries(store: Store): { query: string; citations: number | null; pages: string[] }[] {
  if (!hasTable(store, 'citations')) return [];
  const rows = store.all<{ query: string; url: string | null; citations: number | null }>("select c.query, c.url, c.citations from citations c join citation_imports i on i.id = c.import_id where i.kind in ('queries', 'mapping') and c.query is not null");
  const by = new Map<string, { query: string; citations: number | null; pages: Set<string> }>();
  for (const r of rows) {
    const k = r.query.trim().toLowerCase();
    const cur = by.get(k) ?? { query: r.query.trim(), citations: null, pages: new Set<string>() };
    if (r.citations !== null) cur.citations = Math.max(cur.citations ?? 0, r.citations);
    if (r.url) cur.pages.add(r.url);
    by.set(k, cur);
  }
  return [...by.values()].map((q) => ({ query: q.query, citations: q.citations, pages: [...q.pages] })).sort((a, b) => (b.citations ?? 0) - (a.citations ?? 0));
}

// ---------- Outputs ----------

function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? '' : String(v);
  // Cells from an export or a crawled site must never run as spreadsheet formulas.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function writeCitationsCsv(store: Store, a: CitationAnalysis, file: string): void {
  const header = ['url', 'status', 'detail', 'crawl_url', a.signal.metric, 'error_issues', 'all_issues', 'grounding_queries'];
  const queries = new Map(a.queries.map((q) => [urlKey(q.url) ?? q.url, q.queries]));
  const rows = a.pages.map((p) => {
    const issues = p.pageId === null ? [] : store.all<{ issue: string }>('select distinct issue from issues where url_id = ?', p.pageId).map((r) => ISSUE_BY_ID.get(r.issue));
    return {
      url: p.url, status: p.status, detail: p.detail, crawl_url: p.pageUrl, [a.signal.metric]: p.metric,
      error_issues: issues.filter((d) => d?.severity === 'error').map((d) => d!.title).join('; '),
      all_issues: issues.filter(Boolean).map((d) => d!.title).join('; '),
      grounding_queries: (queries.get(p.key) ?? []).slice(0, 20).map((q) => q.query).join(' | '),
    } as Record<string, unknown>;
  });
  writeFileSync(file, `﻿${[header.join(','), ...rows.map((r) => header.map((h) => csvCell(r[h])).join(','))].join('\n')}\n`);
}

const pct = (n: number) => `${Math.round(n)}%`;
const verdict = (c: IssueComparison) => (!c.comparable ? 'too few to compare' : c.weak ? 'could be chance' : c.diff > 0 ? 'more common on cited pages' : 'less common on cited pages');

export function citationsSection(store: Store): string {
  const a = analyseCitations(store);
  if (!a) return '';
  const comparable = a.comparisons.filter((c) => c.comparable);
  const compRows = (comparable.length ? comparable : a.comparisons)
    .slice(0, 25)
    .map((c) => `<tr><td>${e(c.title)}</td><td>${pct(c.citedPct)} <span class="note">(${num(c.citedWith)} of ${num(c.citedN)})</span></td><td>${pct(c.uncitedPct)} <span class="note">(${num(c.uncitedWith)} of ${num(c.uncitedN)})</span></td><td class="${!c.comparable || c.weak ? '' : c.diff > 0 ? 'tb' : 'tg'}">${c.diff > 0 ? '+' : ''}${Math.round(c.diff)} pts</td><td class="note">${e(verdict(c))}</td></tr>`)
    .join('');
  const small = a.citedIndexable < MIN_SAMPLE || a.uncitedIndexable < MIN_SAMPLE;
  const reg = a.regressions
    .slice(0, 50)
    .map((r) => `<tr><td class="u">${e(r.url)}</td><td>${r.metric ?? '–'}</td><td>${r.problems.map((p) => `${e(p.title)}${p.detail ? `: <span class="note">${e(p.detail)}</span>` : ''}`).join('<br>')}</td></tr>`)
    .join('');
  const out = a.outside
    .slice(0, 50)
    .map((p) => `<tr><td class="u">${e(p.url)}</td><td>${p.metric ?? '–'}</td><td>${e(p.status)}${p.detail ? `: ${e(p.detail)}` : ''}</td></tr>`)
    .join('');
  const q = a.queries
    .slice(0, 30)
    .map((p) => `<tr><td class="u">${e(p.url)}</td><td>${p.queries.slice(0, 8).map((x) => e(x.query)).join('<br>')}${p.queries.length > 8 ? `<br><span class="note">and ${p.queries.length - 8} more</span>` : ''}</td></tr>`)
    .join('');
  const nums = a.numeric.map((n) => `<tr><td>${e(n.label)}</td><td>${n.cited ?? '–'}</td><td>${n.uncited ?? '–'}</td></tr>`).join('');
  return `<h2>Which pages AI answers cite</h2><div class="card"><p><b>${num(a.pages.length)}</b> URLs ${e(a.signal.label)} were imported. <b>${num(a.citedIndexable)}</b> of them match an indexable page in this crawl; <b>${num(a.uncitedIndexable)}</b> indexable pages were not cited.</p>
<p class="note">Imported: ${a.imports.map((i) => `${e(i.file)}${i.table_name !== i.file ? ` (${e(i.table_name)})` : ''}: ${e(i.kind)}, ${num(i.rows)} rows${i.date_from ? `, ${e(i.date_from)} to ${e(i.date_to)}` : ''}`).join('; ')}.</p>
<div class="eyebrow">Cited compared with uncited indexable pages</div>${small ? `<p class="note">Too few pages on one side (fewer than ${MIN_SAMPLE}) to compare shares. The table shows the counts only.</p>` : ''}
${compRows ? `<table><thead><tr><th>Check</th><th>Cited pages with it</th><th>Uncited pages with it</th><th>Difference</th><th></th></tr></thead><tbody>${compRows}</tbody></table>` : '<p class="none">No page-level issues on indexable pages.</p>'}
<table><thead><tr><th>Median</th><th>Cited</th><th>Uncited</th></tr></thead><tbody>${nums}</tbody></table>
${a.siteWide.length ? `<p class="note">Site-wide AI checks apply to cited and uncited pages alike, so they cannot explain the difference: ${a.siteWide.map(e).join('; ')}.</p>` : ''}
<p class="note">This is correlation, not cause. Pages get cited for their topic, authority and demand far more than for any single check, and a gap marked "could be chance" fails a two-proportion test at 95%.</p></div>
<h2>Cited pages with errors (fix these first)</h2><div class="card">${reg ? `<table><thead><tr><th>Page</th><th>${e(a.signal.metric)}</th><th>Errors</th></tr></thead><tbody>${reg}</tbody></table>` : '<p class="none">No cited page has an error.</p>'}</div>
<h2>Cited URLs outside this crawl</h2><div class="card">${out ? `<table><thead><tr><th>URL</th><th>${e(a.signal.metric)}</th><th>Why</th></tr></thead><tbody>${out}</tbody></table>` : '<p class="none">Every cited URL was found in the crawl.</p>'}</div>
${q ? `<h2>Grounding queries per page</h2><div class="card"><table><thead><tr><th>Page</th><th>Queries the engine searched with when it cited the page</th></tr></thead><tbody>${q}</tbody></table></div>` : ''}`;
}

// ---------- Command ----------

function auditDb(folder: string): string {
  const file = folder.endsWith('.db') ? folder : path.join(folder, 'crawl.db');
  if (!existsSync(file)) throw new Error(`no crawl found at ${file}`);
  return file;
}

export const CITATIONS_HELP = `Usage: shubi citations <export files...> --audit <folder> [--as bing|gsc-ai|gsc] [--reset]

  Imports Bing Webmaster Tools "AI Performance" exports (Pages, Grounding queries, or a
  page-to-query mapping) or Google Search Console performance exports (CSV, the ZIP of
  CSVs, or XLSX), joins the cited URLs to the crawl and compares cited with uncited pages.
  --as      Force the source when detection guesses wrong
  --reset   Forget earlier imports for this audit first`;

export async function runCitations(args: string[]): Promise<void> {
  const files: string[] = [];
  let folder: string | null = null;
  let as: Source | null = null;
  let reset = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--audit') folder = args[++i] ?? null;
    else if (a === '--as') {
      const v = args[++i];
      if (!['bing', 'gsc-ai', 'gsc', 'list'].includes(v ?? '')) throw new Error('--as must be bing, gsc-ai, gsc or list');
      as = v as Source;
    } else if (a === '--reset') reset = true;
    else if (a === '-h' || a === '--help') {
      console.log(CITATIONS_HELP);
      return;
    } else if (a.startsWith('-')) throw new Error(`unknown option ${a}`);
    else files.push(a);
  }
  if (!folder) throw new Error('give the audit folder with --audit <folder>');
  if (!files.length) throw new Error('give at least one export file');
  for (const f of files) if (!existsSync(f)) throw new Error(`file not found: ${f}`);
  const dbFile = auditDb(folder);
  const store = new Store(dbFile);
  try {
    const detected = importCitations(store, files, { as, reset });
    console.log('Detected:');
    for (const d of detected) {
      const cols = Object.entries(d.columns).map(([f, h]) => `${f}="${h}"`).join(', ');
      console.log(`  ${d.file}${d.table !== path.basename(d.file) ? ` [${d.table}]` : ''}: ${d.kind ? `${d.source} ${d.kind}, ${d.rows} rows (${cols})` : d.note}${d.kind && d.note ? `, ${d.note}` : ''}`);
    }
    const a = analyseCitations(store);
    if (!a) {
      console.log('\nNothing usable was imported.');
      return;
    }
    const out = path.join(path.dirname(dbFile), 'citations.csv');
    writeCitationsCsv(store, a, out);
    console.log(`\nSignal: pages ${a.signal.label}.`);
    if (a.signal.source === 'gsc') console.log('  Note: a regular Search Console export measures search clicks, not AI citations. Use the Generative AI report export, or --as gsc-ai if this file is one.');
    console.log(`${a.pages.length} cited URLs; ${a.citedIndexable} match indexable crawled pages, ${a.uncitedIndexable} indexable pages are not cited.`);
    const comparable = a.comparisons.filter((c) => c.comparable);
    if (!a.comparisons.length) console.log('No page-level issues to compare.');
    else if (!comparable.length) console.log(`Too few pages on one side (fewer than ${MIN_SAMPLE}) to compare shares.`);
    else {
      console.log('\nCited vs uncited (correlation, not cause):');
      for (const c of comparable.slice(0, 10)) console.log(`  ${`${c.diff > 0 ? '+' : ''}${Math.round(c.diff)}`.padStart(4)} pts  ${pct(c.citedPct).padStart(4)} (${c.citedWith}/${c.citedN}) vs ${pct(c.uncitedPct).padStart(4)} (${c.uncitedWith}/${c.uncitedN})  ${c.title}${c.weak ? '  [could be chance]' : ''}`);
    }
    if (a.regressions.length) {
      console.log(`\nCited pages with errors (${a.regressions.length}), fix first:`);
      for (const r of a.regressions.slice(0, 10)) console.log(`  ${String(r.metric ?? '-').padStart(5)}  ${r.url}  ${r.problems.map((p) => p.title).join('; ')}`);
    }
    if (a.outside.length) {
      console.log(`\nCited URLs outside the crawl (${a.outside.length}):`);
      for (const p of a.outside.slice(0, 10)) console.log(`  ${String(p.metric ?? '-').padStart(5)}  ${p.url}  ${p.status}${p.detail ? `: ${p.detail}` : ''}`);
    }
    if (a.queries.length) console.log(`\nGrounding queries mapped to ${a.queries.length} pages (see citations.csv).`);
    else if (a.queriesOnly.length) console.log(`\n${a.queriesOnly.length} grounding queries imported without page mapping. Try: shubi ask --audit ${folder}`);
    console.log(`\nSaved ${out}`);
  } finally {
    store.close();
  }
}
