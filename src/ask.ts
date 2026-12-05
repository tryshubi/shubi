// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Shubi (https://tryshubi.com). Part of shubi: https://github.com/tryshubi/shubi
// Keep this notice and the attributions listed in NOTICE (AGPL-3.0 section 7 terms).
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'parse5';
import { groundingQueries, urlKey } from './citations.ts';
import { DEFAULT_UA, UA_TOKEN } from './crawl.ts';
import type { SiteInfo } from './crawl.ts';
import { FetchError, bodyText, safeFetch } from './net/fetch.ts';
import { isAllowed, parseRobots, robotsPath } from './robots.ts';
import type { Robots } from './robots.ts';
import { Store } from './store.ts';
import { spinner } from './ui.ts';

// "Which of your passages would an AI search engine retrieve for this question?"
// A local simulation of the retrieval step only: pages are split into passages the way
// answer engines chunk them, and ranked with BM25 (plus an optional local embedding model).
// Real engines use their own index, chunking, rankers and the rest of the web; this shows
// whether the site has a passage that clearly answers a question, not whether it will be cited.

const e = (s: unknown): string => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export const PASSAGE_SCHEMA = `
create table if not exists passage_pages (url text primary key, url_id integer, status text not null, passages integer not null default 0, fetched_at text not null);
create table if not exists passages (id integer primary key, url_id integer, url text not null, ord integer not null, heading text, text text not null, words integer not null);
create index if not exists passages_url on passages (url);
create table if not exists passage_vectors (passage_id integer not null, model text not null, vec blob not null, primary key (passage_id, model));
`;

// ---------- Passage extraction ----------

type Node = { nodeName: string; tagName?: string; value?: string; attrs?: { name: string; value: string }[]; childNodes?: Node[] };
const attr = (node: Node, name: string): string | null => node.attrs?.find((a) => a.name === name)?.value ?? null;
const DROP = new Set(['script', 'style', 'noscript', 'template', 'svg', 'iframe', 'nav', 'aside', 'footer', 'form', 'button', 'select', 'head', 'dialog']);
const DROP_ROLES = new Set(['navigation', 'banner', 'contentinfo', 'complementary', 'search', 'dialog']);
const BLOCK = new Set(['p', 'div', 'li', 'ul', 'ol', 'dl', 'dt', 'dd', 'blockquote', 'pre', 'table', 'tr', 'td', 'th', 'thead', 'tbody', 'section', 'article', 'main', 'figure', 'figcaption', 'br', 'hr', 'details', 'summary', 'address', 'header', 'caption']);
const HEADING = /^h([1-6])$/;
export const MIN_WORDS = 120;
export const MAX_WORDS = 300;
export const LONG_WORDS = 400;

export type Passage = { heading: string; text: string; words: number };

const squash = (s: string) => s.replace(/\s+/g, ' ').trim();
const wordsOf = (s: string) => (s ? s.split(' ').length : 0);

function textOf(root: Node): string {
  let out = '';
  const stack = [root];
  while (stack.length) {
    const n = stack.pop()!;
    if (n.nodeName === '#text') out += n.value ?? '';
    else if (n.tagName === 'img') out += ` ${attr(n, 'alt') ?? ''} `;
    else if (!(n.tagName && DROP.has(n.tagName))) for (let i = (n.childNodes ?? []).length - 1; i >= 0; i--) stack.push(n.childNodes![i]);
  }
  return squash(out);
}

function findAll(root: Node, test: (n: Node) => boolean, limit = 50): Node[] {
  const out: Node[] = [];
  const stack = [root];
  while (stack.length && out.length < limit) {
    const n = stack.pop()!;
    if (test(n)) out.push(n);
    else for (let i = (n.childNodes ?? []).length - 1; i >= 0; i--) stack.push(n.childNodes![i]);
  }
  return out;
}

/** The main content as a list of blocks: headings and paragraphs, in document order. */
export function contentBlocks(html: string): { level: number; text: string }[] {
  const doc = parse(html) as unknown as Node;
  const mains = findAll(doc, (n) => n.tagName === 'main' || (attr(n, 'role') ?? '').toLowerCase() === 'main');
  const articles = mains.length ? [] : findAll(doc, (n) => n.tagName === 'article');
  const body = findAll(doc, (n) => n.tagName === 'body', 1)[0] ?? doc;
  const root = mains[0] ?? (articles.length === 1 ? articles[0] : body);
  const insideRoot = root !== body;
  const blocks: { level: number; text: string }[] = [];
  let buf = '';
  const flush = () => {
    const t = squash(buf);
    if (t) blocks.push({ level: 0, text: t });
    buf = '';
  };
  type Frame = { node: Node } | { end: true };
  const stack: Frame[] = [{ node: root }];
  while (stack.length) {
    const f = stack.pop()!;
    if ('end' in f) {
      flush();
      continue;
    }
    const n = f.node;
    if (n.nodeName === '#text') {
      buf += n.value ?? '';
      continue;
    }
    const tag = n.tagName;
    if (!tag) {
      for (let i = (n.childNodes ?? []).length - 1; i >= 0; i--) stack.push({ node: n.childNodes![i] });
      continue;
    }
    const role = (attr(n, 'role') ?? '').toLowerCase();
    // The page header is site chrome; a header inside the article usually holds its h1, so it stays.
    if (DROP.has(tag) || DROP_ROLES.has(role) || (tag === 'header' && !insideRoot) || attr(n, 'hidden') !== null || attr(n, 'aria-hidden') === 'true') continue;
    const h = HEADING.exec(tag);
    if (h) {
      flush();
      const t = textOf(n);
      if (t) blocks.push({ level: Number(h[1]), text: t.slice(0, 200) });
      continue;
    }
    if (tag === 'img') {
      buf += ` ${attr(n, 'alt') ?? ''} `;
      continue;
    }
    const block = BLOCK.has(tag);
    if (block) {
      flush();
      stack.push({ end: true });
    }
    for (let i = (n.childNodes ?? []).length - 1; i >= 0; i--) stack.push({ node: n.childNodes![i] });
  }
  flush();
  return blocks;
}

function splitLong(text: string, max: number): string[] {
  const sentences = text.match(/[^.!?]+[.!?]+["')\]]*\s*|[^.!?]+$/g) ?? [text];
  const out: string[] = [];
  let cur = '';
  for (const s of sentences) {
    if (cur && wordsOf(squash(cur + s)) > max) {
      out.push(squash(cur));
      cur = '';
    }
    cur += s;
  }
  if (squash(cur)) out.push(squash(cur));
  // A run with no sentence breaks at all is cut by words.
  return out.flatMap((p) => {
    const w = p.split(' ');
    if (w.length <= max * 2) return [p];
    const parts: string[] = [];
    for (let i = 0; i < w.length; i += max) parts.push(w.slice(i, i + max).join(' '));
    return parts;
  });
}

/**
 * Passages: sections under each heading, cut into chunks of about 120 to 300 words at paragraph
 * boundaries. A single paragraph is kept whole up to 1,000 words, so a wall of text stays visible
 * as one long passage (it buries its answer); only longer runs are cut by sentence.
 */
export function splitPassages(html: string, title: string | null = null): Passage[] {
  const blocks = contentBlocks(html);
  const trail: string[] = [];
  const out: Passage[] = [];
  let section: string[] = [];
  const emit = (chunk: string[]) => {
    const text = squash(chunk.join(' '));
    if (wordsOf(text) < 8) return;
    const heading = trail.filter(Boolean).join(' > ') || title || '';
    out.push({ heading, text, words: wordsOf(text) });
  };
  const flushSection = () => {
    const paras = section.flatMap((p) => (wordsOf(p) > 1000 ? splitLong(p, MAX_WORDS) : [p]));
    section = [];
    const chunks: string[][] = [];
    let cur: string[] = [];
    let n = 0;
    for (const p of paras) {
      const w = wordsOf(p);
      if (cur.length && n >= MIN_WORDS && n + w > MAX_WORDS) {
        chunks.push(cur);
        cur = [];
        n = 0;
      }
      cur.push(p);
      n += w;
    }
    if (cur.length) {
      // A short tail joins the chunk before it rather than standing alone.
      if (chunks.length && n < 60 && wordsOf(chunks[chunks.length - 1].join(' ')) + n <= LONG_WORDS) chunks[chunks.length - 1].push(...cur);
      else chunks.push(cur);
    }
    for (const c of chunks) emit(c);
  };
  for (const b of blocks) {
    if (b.level) {
      flushSection();
      trail.length = b.level - 1;
      for (let i = 0; i < trail.length; i++) trail[i] ??= '';
      trail[b.level - 1] = b.text;
    } else section.push(b.text);
  }
  flushSection();
  return out;
}

// ---------- Text processing and BM25 ----------

const STOP = new Set(
  'a about above after again against all am an and any are as at be because been before being below between both but by can could did do does doing down during each few for from further had has have having he her here hers herself him himself his how i if in into is it its itself just me more most my myself no nor not now of off on once only or other our ours ourselves out over own same she should so some such than that the their theirs them themselves then there these they this those through to too under until up very was we were what when where which while who whom why will with would you your yours yourself yourselves i\'m it\'s don\'t can\'t get got also may might must shall us via per etc'.split(' '),
);

/** Light English stemming: plurals and common verb endings, enough to match "prices" with "price". */
export function stem(w: string): string {
  if (w.length <= 3 || /\d/.test(w)) return w;
  if (w.endsWith('ies') && w.length > 4) return `${w.slice(0, -3)}y`;
  if (w.endsWith('sses')) return w.slice(0, -2);
  if (w.endsWith('ss') || w.endsWith('us') || w.endsWith('is')) return w;
  if (w.endsWith('ing') && w.length > 5) return w.slice(0, -3).replace(/(.)\1$/, '$1');
  if (w.endsWith('ed') && w.length > 4) return w.slice(0, -2).replace(/(.)\1$/, '$1');
  if (w.endsWith('es') && /(ch|sh|x|z)es$/.test(w)) return w.slice(0, -2);
  if (w.endsWith('s')) return w.slice(0, -1);
  return w;
}

export function tokenize(text: string): string[] {
  return (text.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().match(/[a-z0-9]+(?:'[a-z]+)?/g) ?? [])
    .filter((w) => !STOP.has(w) && (w.length > 1 || /\d/.test(w)))
    .map((w) => stem(w.replace(/'s$/, '')));
}

export class Bm25 {
  readonly k1 = 1.2;
  readonly b = 0.75;
  private docs: Map<string, number>[] = [];
  private lengths: number[] = [];
  private df = new Map<string, number>();
  private avg = 0;
  constructor(texts: string[]) {
    for (const t of texts) {
      const tf = new Map<string, number>();
      const toks = tokenize(t);
      for (const w of toks) tf.set(w, (tf.get(w) ?? 0) + 1);
      for (const w of tf.keys()) this.df.set(w, (this.df.get(w) ?? 0) + 1);
      this.docs.push(tf);
      this.lengths.push(toks.length);
    }
    this.avg = this.lengths.reduce((s, n) => s + n, 0) / Math.max(1, this.lengths.length);
  }
  idf(term: string): number {
    const n = this.docs.length;
    const df = this.df.get(term) ?? 0;
    return Math.log(1 + (n - df + 0.5) / (df + 0.5));
  }
  /**
   * Scores for every document, plus for each the share of the query's IDF weight it contains.
   * Coverage counts only words the site uses somewhere; words it never uses are returned as missing,
   * so "how long" phrasing does not sink a passage that says "takes four days".
   */
  score(query: string): { scores: number[]; coverage: number[]; terms: string[]; missing: string[] } {
    const terms = [...new Set(tokenize(query))];
    const missing = terms.filter((t) => !this.df.has(t));
    const idfs = terms.map((t) => this.idf(t));
    const total = idfs.reduce((s, x, i) => s + (this.df.has(terms[i]) ? x : 0), 0);
    const scores = new Array<number>(this.docs.length).fill(0);
    const coverage = new Array<number>(this.docs.length).fill(0);
    this.docs.forEach((tf, d) => {
      let s = 0;
      let c = 0;
      terms.forEach((t, i) => {
        const f = tf.get(t);
        if (!f) return;
        s += idfs[i] * ((f * (this.k1 + 1)) / (f + this.k1 * (1 - this.b + (this.b * this.lengths[d]) / (this.avg || 1))));
        c += idfs[i];
      });
      scores[d] = s;
      coverage[d] = total ? c / total : 0;
    });
    return { scores, coverage, terms, missing };
  }
}

// ---------- Fetching and caching passages ----------

export type BuildOptions = { maxPages: number; refresh: boolean; concurrency?: number; onProgress?: (done: number, total: number, url: string) => void };

/** Fetches indexable pages again (the crawl keeps no page text) and caches their passages. Only pages not yet cached are fetched unless refresh is set. */
export async function buildPassages(store: Store, opts: BuildOptions): Promise<{ fetched: number; cached: number; failed: number; blocked: number }> {
  store.db.exec(PASSAGE_SCHEMA);
  const site = store.getMeta<SiteInfo>('site');
  if (!site) throw new Error('This audit has no site record. Run the crawl first.');
  if (opts.refresh) store.db.exec('delete from passages; delete from passage_pages; delete from passage_vectors;');
  const pages = store.all<{ id: number; url: string; title: string | null }>("select id, url, title from urls where internal = 1 and kind = 'page' and indexable = 1 order by depth is null, depth, id limit ?", opts.maxPages);
  const done = new Set(store.all<{ url: string }>('select url from passage_pages').map((r) => r.url));
  const todo = pages.filter((p) => !done.has(p.url));
  const result = { fetched: 0, cached: pages.length - todo.length, failed: 0, blocked: 0 };
  if (!todo.length) return result;

  let robots: Robots | null = null;
  const obey = site.options?.obeyRobots !== false;
  if (store.getMeta<boolean>('robotsUnreachable')) robots = parseRobots('User-agent: *\nDisallow: /\n');
  else {
    const text = store.getMeta<string>('robotsText');
    robots = text ? parseRobots(text) : null;
  }
  const userAgent = site.options?.userAgent || DEFAULT_UA;
  const allowPrivate = Boolean(site.options?.allowPrivate);
  const delayMs = Math.max(site.options?.delayMs ?? 150, 100);
  let nextSlot = 0;
  const politely = async <T>(fn: () => Promise<T>): Promise<T> => {
    const now = Date.now();
    const at = Math.max(now, nextSlot);
    nextSlot = at + delayMs;
    if (at > now) await new Promise((r) => setTimeout(r, at - now));
    return fn();
  };
  const savePage = store.db.prepare('insert into passage_pages (url, url_id, status, passages, fetched_at) values (?, ?, ?, ?, ?) on conflict (url) do update set status = excluded.status, passages = excluded.passages, fetched_at = excluded.fetched_at');
  const insert = store.db.prepare('insert into passages (url_id, url, ord, heading, text, words) values (?, ?, ?, ?, ?, ?)');
  let i = 0;
  let count = 0;
  const worker = async () => {
    for (;;) {
      const page = todo[i++];
      if (!page) return;
      const now = new Date().toISOString();
      let status = 'ok';
      let list: Passage[] = [];
      if (obey && robots && !isAllowed(robots, UA_TOKEN, robotsPath(new URL(page.url))).allowed) {
        status = 'robots';
        result.blocked += 1;
      } else {
        try {
          const res = await politely(() => safeFetch(page.url, { userAgent, allowPrivate, allowAnyPort: allowPrivate, timeoutMs: 20_000, maxRedirects: 10, maxBytes: 3_000_000 }));
          if (res.status !== 200 || !(res.headers['content-type'] ?? '').toLowerCase().includes('html')) {
            status = `HTTP ${res.status}`;
            result.failed += 1;
          } else {
            list = splitPassages(bodyText(res), page.title);
            result.fetched += 1;
          }
        } catch (err) {
          status = err instanceof FetchError ? err.code : 'ERROR';
          result.failed += 1;
        }
      }
      store.db.exec('begin');
      try {
        store.run('delete from passages where url = ?', page.url);
        list.forEach((p, ord) => insert.run(page.id, page.url, ord, p.heading, p.text, p.words));
        savePage.run(page.url, page.id, status, list.length, now);
        store.db.exec('commit');
      } catch (err) {
        store.db.exec('rollback');
        throw err;
      }
      opts.onProgress?.(++count, todo.length, page.url);
    }
  };
  await Promise.all(Array.from({ length: opts.concurrency ?? 4 }, worker));
  return result;
}

// ---------- Optional semantic re-rank through a local Ollama ----------

export const OLLAMA_URL = process.env.SHUBI_OLLAMA_URL ?? 'http://127.0.0.1:11434';

/** The embedding model's full name when an Ollama server answers and has it, else null. Never throws. */
export async function detectOllama(base: string, model: string): Promise<string | null> {
  try {
    const res = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    const data = (await res.json()) as { models?: { name?: string; model?: string }[] };
    const names = (data.models ?? []).map((m) => m.name ?? m.model ?? '').filter(Boolean);
    return names.find((n) => n === model || n === `${model}:latest` || n.split(':')[0] === model) ?? null;
  } catch {
    return null;
  }
}

async function embed(base: string, model: string, inputs: string[]): Promise<number[][]> {
  const res = await fetch(`${base}/api/embed`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model, input: inputs, truncate: true }), signal: AbortSignal.timeout(300_000) });
  if (!res.ok) throw new Error(`Ollama answered HTTP ${res.status}`);
  const data = (await res.json()) as { embeddings?: number[][] };
  if (!data.embeddings || data.embeddings.length !== inputs.length) throw new Error('Ollama returned no embeddings');
  return data.embeddings;
}

const unit = (v: number[] | Float32Array): Float32Array => {
  const out = Float32Array.from(v);
  let n = 0;
  for (const x of out) n += x * x;
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < out.length; i++) out[i] /= n;
  return out;
};
const dot = (a: Float32Array, b: Float32Array) => {
  let s = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) s += a[i] * b[i];
  return s;
};
// nomic-embed-text is trained with task prefixes.
const prefix = (model: string, kind: 'query' | 'doc') => (/nomic/.test(model) ? (kind === 'query' ? 'search_query: ' : 'search_document: ') : '');

// ---------- Asking ----------

export type PassageRow = { id: number; url: string; heading: string | null; text: string; words: number };
export type Hit = { passage: PassageRow; score: number; bm25: number; cosine: number | null };
export type Flag = 'no strong match' | 'two pages compete' | 'passage depends on context' | 'answer buried in a long passage';
export type QueryResult = { query: string; hits: Hit[]; flags: Flag[]; coverage: number; missing: string[]; competing: { url: string; score: number } | null; citedPages?: string[]; citedInTop3?: boolean | null };
export type AskRun = { at: string; mode: 'bm25' | 'bm25+embeddings'; model: string | null; passages: number; pages: number; results: QueryResult[]; calibration: { checked: number; hits: number; skipped: number } | null };
export type AskOptions = { top: number; embedModel?: string; embed?: boolean; ollamaUrl?: string; log?: (line: string) => void };

export const STRONG_COVERAGE = 0.5;
/** Share of the question's words the site never uses above which a question counts as a gap. */
export const MISSING_SHARE = 0.5;
export const RELATIVE_FLOOR = 0.35;
export const COMPETE_RATIO = 0.9;
const CONTEXT_OPENER = /^(This|It|They|These|That|Those|He|She|Its|Their|Such)\b/;

export async function ask(store: Store, queries: { query: string; pages?: string[] }[], opts: AskOptions): Promise<AskRun> {
  store.db.exec(PASSAGE_SCHEMA);
  const log = opts.log ?? (() => {});
  const passages = store.all<PassageRow>('select id, url, heading, text, words from passages order by url, ord');
  if (!passages.length) throw new Error('No passages to search. The pages could not be fetched, or none are indexable.');
  const index = new Bm25(passages.map((p) => `${p.heading ?? ''} ${p.text}`));
  let mode: AskRun['mode'] = 'bm25';
  let model: string | null = null;
  let vectors: Float32Array[] | null = null;
  const base = opts.ollamaUrl ?? OLLAMA_URL;
  if (opts.embed !== false) {
    model = await detectOllama(base, opts.embedModel ?? 'nomic-embed-text');
    if (model) {
      try {
        const have = new Map(store.all<{ passage_id: number; vec: Uint8Array }>('select passage_id, vec from passage_vectors where model = ?', model).map((r) => [r.passage_id, new Float32Array(r.vec.buffer.slice(r.vec.byteOffset, r.vec.byteOffset + r.vec.byteLength))]));
        const missing = passages.filter((p) => !have.has(p.id));
        if (missing.length) log(`Embedding ${missing.length} passages with ${model} (cached for next time)...`);
        const put = store.db.prepare('insert or replace into passage_vectors (passage_id, model, vec) values (?, ?, ?)');
        for (let i = 0; i < missing.length; i += 32) {
          const batch = missing.slice(i, i + 32);
          const out = await embed(base, model, batch.map((p) => `${prefix(model!, 'doc')}${p.heading ?? ''}\n${p.text}`));
          batch.forEach((p, j) => {
            const v = unit(out[j]);
            have.set(p.id, v);
            put.run(p.id, model!, new Uint8Array(v.buffer));
          });
        }
        vectors = passages.map((p) => have.get(p.id)!);
        mode = 'bm25+embeddings';
      } catch (err) {
        log(`Embeddings failed (${(err as Error).message}); ranking with BM25 only.`);
        model = null;
        vectors = null;
      }
    }
  }
  const queryVecs = vectors && model ? (await embed(base, model, queries.map((q) => `${prefix(model!, 'query')}${q.query}`))).map(unit) : null;

  const results: QueryResult[] = queries.map((q, qi) => {
    const { scores, coverage, terms, missing } = index.score(q.query);
    const max = Math.max(...scores);
    let final = scores.slice();
    let cos: number[] | null = null;
    if (vectors && queryVecs) {
      cos = vectors.map((v) => dot(v, queryVecs[qi]));
      const lo = Math.min(...cos);
      const hi = Math.max(...cos);
      final = scores.map((s, i) => 0.6 * (max ? s / max : 0) + 0.4 * (hi > lo ? (cos![i] - lo) / (hi - lo) : 0));
    }
    const order = final.map((s, i) => i).sort((a, b) => final[b] - final[a]);
    const hits: Hit[] = order.slice(0, Math.max(opts.top, 3)).filter((i) => final[i] > 0).map((i) => ({ passage: passages[i], score: final[i], bm25: scores[i], cosine: cos ? cos[i] : null }));
    const flags: Flag[] = [];
    const topCoverage = hits.length ? coverage[order[0]] : 0;
    if (!hits.length || topCoverage < STRONG_COVERAGE || (terms.length && missing.length / terms.length > MISSING_SHARE)) flags.push('no strong match');
    let competing: QueryResult['competing'] = null;
    if (hits.length) {
      const other = order.find((i) => passages[i].url !== hits[0].passage.url && final[i] > 0);
      if (other !== undefined && final[other] >= COMPETE_RATIO * hits[0].score) {
        competing = { url: passages[other].url, score: final[other] };
        flags.push('two pages compete');
      }
      const shown = hits.slice(0, opts.top);
      if (shown.some((h) => CONTEXT_OPENER.test(h.passage.text))) flags.push('passage depends on context');
      if (shown.some((h) => h.passage.words > LONG_WORDS)) flags.push('answer buried in a long passage');
    }
    let citedInTop3: boolean | null = null;
    if (q.pages?.length) {
      const want = new Set(q.pages.map((u) => urlKey(u)).filter(Boolean));
      citedInTop3 = hits.slice(0, 3).some((h) => want.has(urlKey(h.passage.url)));
    }
    return { query: q.query, hits: hits.slice(0, opts.top), flags, coverage: topCoverage, missing, competing, citedPages: q.pages, citedInTop3, _bm25Top: hits[0]?.bm25 ?? 0 } as QueryResult & { _bm25Top: number };
  });

  // Relative to the run: a best score far below what this site usually reaches is weak even when the words are there.
  const tops = (results as (QueryResult & { _bm25Top: number })[]).map((r) => r._bm25Top).filter((x) => x > 0).sort((a, b) => a - b);
  if (tops.length >= 5) {
    const med = tops[tops.length >> 1];
    for (const r of results as (QueryResult & { _bm25Top: number })[]) if (r._bm25Top < RELATIVE_FLOOR * med && !r.flags.includes('no strong match')) r.flags.unshift('no strong match');
  }
  for (const r of results as (QueryResult & { _bm25Top?: number })[]) delete r._bm25Top;

  let calibration: AskRun['calibration'] = null;
  const withPages = results.filter((r) => r.citedPages?.length);
  if (withPages.length) {
    const indexed = new Set(passages.map((p) => urlKey(p.url)));
    const checkable = withPages.filter((r) => r.citedPages!.some((u) => indexed.has(urlKey(u))));
    for (const r of withPages) if (!checkable.includes(r)) r.citedInTop3 = null;
    calibration = { checked: checkable.length, hits: checkable.filter((r) => r.citedInTop3).length, skipped: withPages.length - checkable.length };
  }
  const run: AskRun = { at: new Date().toISOString(), mode, model, passages: passages.length, pages: new Set(passages.map((p) => p.url)).size, results, calibration };
  store.setMeta('askRun', run);
  return run;
}

// ---------- Outputs ----------

const snippet = (s: string, n = 200) => (s.length > n ? `${s.slice(0, n).replace(/\s+\S*$/, '')}...` : s);
const HONEST = 'This is a simulation of the retrieval step only. Real AI engines use their own index, chunking and ranking, weigh the rest of the web, and differ from each other. Use it to find questions the site has no clear passage for, not to predict citations.';

export function askMarkdown(run: AskRun, host: string): string {
  const lines = [`# Passage retrieval: ${host}`, '', `${run.results.length} questions against ${run.passages} passages from ${run.pages} pages. Ranking: ${run.mode === 'bm25' ? 'BM25 (keyword)' : `BM25 blended with ${run.model} embeddings`}.`, '', `> ${HONEST}`, ''];
  if (run.calibration) lines.push(`**Calibration:** for ${run.calibration.hits} of ${run.calibration.checked} real grounding queries, the page the engine actually cited was in the local top 3.${run.calibration.skipped ? ` ${run.calibration.skipped} queries were skipped because their cited page is not in the local passage index.` : ''}`, '');
  const flagged = run.results.filter((r) => r.flags.includes('no strong match'));
  if (flagged.length) lines.push(`**Possible content gaps (${flagged.length}):** ${flagged.map((r) => `"${r.query}"`).join(', ')}`, '');
  for (const r of run.results) {
    lines.push(`## ${r.query}`, '');
    if (r.flags.length) lines.push(`Flags: ${r.flags.join('; ')}`, '');
    if (r.missing?.length) lines.push(`Words in the question the site never uses: ${r.missing.join(', ')}`, '');
    if (r.competing) lines.push(`Competing page: ${r.competing.url}`, '');
    if (r.citedPages?.length) lines.push(`Actually cited: ${r.citedPages.join(', ')}${r.citedInTop3 === null ? ' (not in the local index)' : r.citedInTop3 ? ' (in local top 3)' : ' (not in local top 3)'}`, '');
    if (!r.hits.length) lines.push('No passage shares a word with this question.', '');
    r.hits.forEach((h, i) => {
      lines.push(`${i + 1}. **${h.passage.url}** ${h.passage.heading ? `> ${h.passage.heading} ` : ''}(score ${h.score.toFixed(run.mode === 'bm25' ? 1 : 3)}, ${h.passage.words} words)`, `   ${snippet(h.passage.text).replace(/\n/g, ' ')}`);
    });
    lines.push('');
  }
  lines.push('## What the flags mean', '', `- **no strong match**: more than ${MISSING_SHARE * 100}% of the question's words appear nowhere on the site, or the best passage holds less than ${STRONG_COVERAGE * 100}% of the remaining words (weighted by rarity on this site), or its score is under ${RELATIVE_FLOOR * 100}% of the median best score in this run. A likely content gap.`, `- **two pages compete**: a passage from a different page scores within ${Math.round((1 - COMPETE_RATIO) * 100)}% of the best. The engine may pick either; consider merging or differentiating.`, '- **passage depends on context**: a shown passage opens with This, It, They and similar words, so quoted alone it does not say what it is about.', `- **answer buried in a long passage**: a shown passage runs over ${LONG_WORDS} words with no subheading, so the answer is hard to lift out.`, '');
  return `${lines.join('\n')}\n`;
}

export function askSection(store: Store): string {
  const run = store.getMeta<AskRun>('askRun');
  if (!run?.results?.length) return '';
  const rows = run.results
    .slice(0, 60)
    .map((r) => {
      const h = r.hits[0];
      return `<tr><td><b>${e(r.query)}</b>${r.citedInTop3 === false ? '<br><span class="note">cited page not in local top 3</span>' : ''}</td><td class="u">${h ? `${e(h.passage.url)}${h.passage.heading ? `<br><span class="note">${e(h.passage.heading)}</span>` : ''}` : '–'}</td><td>${h ? e(snippet(h.passage.text, 160)) : 'No passage matches'}</td><td class="${r.flags.includes('no strong match') ? 'tb' : r.flags.length ? 'tw' : 'tg'}">${r.flags.length ? r.flags.map(e).join('<br>') : 'clear match'}</td></tr>`;
    })
    .join('');
  const c = run.calibration;
  return `<h2>Which passage would an AI engine retrieve?</h2><div class="card"><p>${run.results.length} questions were run against ${run.passages} passages from ${run.pages} pages, ranked with ${run.mode === 'bm25' ? 'BM25 keyword scoring' : `BM25 blended with ${e(run.model)} embeddings`}.${c ? ` For <b>${c.hits} of ${c.checked}</b> real grounding queries, the page the engine actually cited was in the local top 3.` : ''}</p><table><thead><tr><th>Question</th><th>Best passage</th><th>Opens with</th><th>Flags</th></tr></thead><tbody>${rows}</tbody></table><p class="note">${e(HONEST)} Full results are in ask.md.</p></div>`;
}

// ---------- Command ----------

export const ASK_HELP = `Usage: shubi ask --audit <folder> [--queries file.txt | "question" ...] [options]

  Simulates the retrieval step of an AI search engine on your own pages: which passage
  would it pull for each question? Without questions, uses the grounding queries from
  an earlier "shubi citations" import and checks how often the cited page ranks top 3.
  --top <n>            Passages shown per question (default 3)
  --max-pages <n>      Indexable pages to fetch and split (default 500)
  --limit <n>          Imported grounding queries to use (default 50)
  --refresh            Fetch the pages again instead of using cached passages
  --embed-model <name> Ollama embedding model (default nomic-embed-text)
  --no-embed           BM25 only, even when Ollama is running`;

export async function runAsk(args: string[]): Promise<void> {
  let folder: string | null = null;
  let queriesFile: string | null = null;
  const inline: string[] = [];
  let top = 3;
  let maxPages = 500;
  let limit = 50;
  let refresh = false;
  let embedModel = 'nomic-embed-text';
  let useEmbed = true;
  const int = (name: string, v: string | undefined, min: number, max: number) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be a whole number from ${min} to ${max}`);
    return n;
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--audit') folder = args[++i] ?? null;
    else if (a === '--queries') queriesFile = args[++i] ?? null;
    else if (a === '--top') top = int(a, args[++i], 1, 20);
    else if (a === '--max-pages') maxPages = int(a, args[++i], 1, 100_000);
    else if (a === '--limit') limit = int(a, args[++i], 1, 10_000);
    else if (a === '--refresh') refresh = true;
    else if (a === '--embed-model') embedModel = args[++i] ?? embedModel;
    else if (a === '--no-embed') useEmbed = false;
    else if (a === '-h' || a === '--help') {
      console.log(ASK_HELP);
      return;
    } else if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
    else inline.push(a);
  }
  if (!folder) throw new Error('give the audit folder with --audit <folder>');
  const dbFile = folder.endsWith('.db') ? folder : path.join(folder, 'crawl.db');
  if (!existsSync(dbFile)) throw new Error(`no crawl found at ${dbFile}`);
  const store = new Store(dbFile);
  try {
    let queries: { query: string; pages?: string[] }[] = inline.map((q) => ({ query: q }));
    if (queriesFile) {
      if (!existsSync(queriesFile)) throw new Error(`file not found: ${queriesFile}`);
      queries.push(...readFileSync(queriesFile, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((q) => ({ query: q })));
    }
    let fromImport = false;
    if (!queries.length) {
      queries = groundingQueries(store).slice(0, limit).map((q) => ({ query: q.query, pages: q.pages.length ? q.pages : undefined }));
      fromImport = queries.length > 0;
    }
    if (!queries.length) throw new Error('give questions inline or with --queries file.txt, or import grounding queries first with: shubi citations <export> --audit <folder>');
    if (fromImport) console.error(`Using ${queries.length} grounding queries from the citations import.`);

    // On a terminal a spinner shows the page reading and the ranking; elsewhere the plain progress lines.
    const spin = process.stderr.isTTY ? spinner('Reading pages') : null;
    let run: AskRun;
    try {
      const built = await buildPassages(store, {
        maxPages,
        refresh,
        onProgress: (done, total, url) => {
          if (spin) spin.update(`Reading pages: ${done} of ${total}  ${url.slice(0, 70)}`);
          else if (done === total || done % 25 === 0) console.error(`Reading pages: ${done} of ${total}`);
        },
      });
      spin?.update('Ranking passages');
      if (built.fetched || built.failed || built.blocked) console.error(`Pages read: ${built.fetched} new, ${built.cached} cached${built.failed ? `, ${built.failed} failed` : ''}${built.blocked ? `, ${built.blocked} blocked by robots.txt` : ''}.`);
      run = await ask(store, queries, { top, embedModel, embed: useEmbed, log: (l) => console.error(l) });
    } finally {
      spin?.stop();
    }
    const host = store.getMeta<SiteInfo>('site')?.host ?? 'site';
    const out = path.join(path.dirname(dbFile), 'ask.md');
    writeFileSync(out, askMarkdown(run, host));

    console.log(`\nRanking: ${run.mode === 'bm25' ? `BM25 only${useEmbed ? ` (no Ollama with ${embedModel} at ${OLLAMA_URL})` : ''}` : `BM25 + ${run.model} embeddings`}. ${run.passages} passages from ${run.pages} pages.`);
    for (const r of run.results) {
      const h = r.hits[0];
      console.log(`\n? ${r.query}${r.flags.length ? `\n  [${r.flags.join('] [')}]` : ''}`);
      if (!h) console.log('  no passage matches');
      for (const [i, x] of r.hits.entries()) console.log(`  ${i + 1}. ${x.score.toFixed(run.mode === 'bm25' ? 1 : 3)}  ${x.passage.url}${x.passage.heading ? `  > ${x.passage.heading.slice(0, 60)}` : ''}${i === 0 ? `\n     ${snippet(x.passage.text, 140)}` : ''}`);
      if (r.citedInTop3 === false) console.log(`  actually cited: ${r.citedPages!.slice(0, 3).join(', ')}`);
    }
    if (run.calibration) console.log(`\nCalibration: the actually cited page was in the local top 3 for ${run.calibration.hits} of ${run.calibration.checked} grounding queries${run.calibration.skipped ? ` (${run.calibration.skipped} skipped: cited page not in the local index)` : ''}.`);
    console.log(`\nSimulation of the retrieval step; real AI engines differ.\nSaved ${out}`);
  } finally {
    store.close();
  }
}
