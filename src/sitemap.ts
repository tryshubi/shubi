// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Shubi (https://tryshubi.com). Part of shubi: https://github.com/tryshubi/shubi
// Keep this notice and the attributions listed in NOTICE (AGPL-3.0 section 7 terms).
import zlib from 'node:zlib';

// Minimal XML sitemap reader (sitemaps.org protocol): urlset and sitemapindex.

export type ParsedSitemap = { type: 'urlset' | 'index' | 'unknown'; locs: string[] };

function decodeEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, n: string) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&');
}

export function parseSitemap(xml: string): ParsedSitemap {
  const type: ParsedSitemap['type'] = /<sitemapindex[\s>]/i.test(xml) ? 'index' : /<urlset[\s>]/i.test(xml) ? 'urlset' : 'unknown';
  const locs: string[] = [];
  const re = /<loc>\s*(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?\s*<\/loc>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    const value = decodeEntities(m[1].trim());
    if (value) locs.push(value);
  }
  return { type, locs };
}

/** Sitemaps may be served as .gz files. Returns the text, or null if it cannot be read. */
export function sitemapText(body: Buffer, maxBytes: number): string | null {
  try {
    const isGzip = body.length > 2 && body[0] === 0x1f && body[1] === 0x8b;
    const raw = isGzip ? zlib.gunzipSync(body, { maxOutputLength: maxBytes }) : body;
    return new TextDecoder('utf-8').decode(raw);
  } catch {
    return null;
  }
}

const ARTICLE_FILE = /post|blog|news|article|insight|stor(y|ies)|guide/i;
const OFFER_FILE = /product|service|solution|shop|listing|package|tour|room|course|treatment/i;
const ARTICLE_PATH = /\/(blog|insights?|news|articles?|posts?|stories|resources|guides?|learn|journal)\/[^/]+/i;
const OFFER_PATH = /\/(products?|services?|solutions|shop|store|menu|rooms?|tours?|packages?|treatments?|courses?|collections?)\/[^/]+/i;

/** What kind of page a sitemap URL probably is. `file` is the sitemap file that listed it. */
export function sitemapKind(pageUrl: string, file: string): 'article' | 'offer' | null {
  let path = '';
  let name = '';
  try {
    path = new URL(pageUrl).pathname;
    name = new URL(file).pathname.split('/').pop() ?? '';
  } catch {
    return null;
  }
  if (ARTICLE_PATH.test(path)) return 'article';
  if (OFFER_PATH.test(path)) return 'offer';
  // WordPress-style child files (post-sitemap.xml, product-sitemap.xml) name the page type
  // even when the page URLs sit at the root of the site.
  if (ARTICLE_FILE.test(name)) return 'article';
  if (OFFER_FILE.test(name)) return 'offer';
  return null;
}

/** Child files of a sitemap index to read first: those that name content pages, then the rest in order. */
export function orderChildSitemaps(locs: string[]): string[] {
  const named = locs.filter((l) => ARTICLE_FILE.test(l) || OFFER_FILE.test(l) || /page/i.test(l.split('/').pop() ?? ''));
  return [...named, ...locs.filter((l) => !named.includes(l))];
}

/** Up to `count` items spread evenly over the list, first item included. Same input, same picks. */
export function spread<T>(items: T[], count: number): T[] {
  if (count <= 0 || !items.length) return [];
  if (items.length <= count) return [...items];
  const out: T[] = [];
  for (let i = 0; i < count; i += 1) out.push(items[Math.floor((i * items.length) / count)]);
  return out;
}
