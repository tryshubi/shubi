// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Shubi (https://tryshubi.com). Part of shubi: https://github.com/tryshubi/shubi
// Keep this notice and the attributions listed in NOTICE (AGPL-3.0 section 7 terms).
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LOREM, page, serve } from './server.ts';
import type { Fixture } from './server.ts';
import { crawl } from '../src/crawl.ts';
import { extractAuditPage } from '../src/extract.ts';
import { analyse, robotsNoindex, summarise } from '../src/issues.ts';
import { compare, writeReport } from '../src/report.ts';
import { Store } from '../src/store.ts';

const dir = mkdtempSync(path.join(os.tmpdir(), 'shubi-audit-'));
const dbFile = path.join(dir, 'crawl.db');
let site: Fixture;
let flagged: (issue: string) => string[];

const full = (title: string, body: string, head = '') =>
  page({ title, head: `<meta name="viewport" content="width=device-width"><meta name="description" content="${title} described at enough length to pass the seventy character minimum easily.">${head}`, body: `<main><h1>${title} heading</h1><p>${LOREM}</p>${body}</main>` });

beforeAll(async () => {
  site = await serve({
    '/': { body: full('Home page of the fixture site', '<a href="/a">Page A</a><a href="/missing">Gone</a><a href="/old">Old</a><a href="/dup1">click here</a><a href="/dup2">Dup two</a><a href="/secret">Secret</a><a href="/private/x">Private</a><a href="/bare">Bare</a><img src="/img/none.png"><img src="/img/ok.png" alt="ok"><a href="http://[bad">bad</a><a href="/cdn-cgi/l/email-protection">[email protected]</a>') },
    '/a': { body: full('Page A of the fixture site', '<a href="/">Home</a><a href="/deep1">Deep</a>', '<link rel="canonical" href="/a"><script type="application/ld+json">{"@type":"Article"}</script>') },
    '/old': { status: 301, headers: { location: '/hop' } },
    '/hop': { status: 302, headers: { location: '/a' } },
    '/dup1': { body: full('Same title on two pages here', '<p>one</p>') },
    '/dup2': { body: full('Same title on two pages here', '<p>two</p>') },
    '/secret': { body: full('Secret page not for search', '', '<meta name="robots" content="noindex">') },
    '/bare': { body: '<html><body><p>hi</p><script type="application/ld+json">{broken</script></body></html>' },
    '/deep1': { body: full('Deep page number one here', '<a href="/deep2">2</a>') },
    '/deep2': { body: full('Deep page number two here', '<a href="/deep3">3</a>') },
    '/deep3': { body: full('Deep page number three here', '<a href="/deep4">4</a>') },
    '/deep4': { body: full('Deep page number four here', '') },
    '/orphan': { body: full('Orphan page only in sitemap', '') },
    '/img/ok.png': { headers: { 'content-type': 'image/png' }, body: 'x' },
    '/robots.txt': { headers: { 'content-type': 'text/plain' }, body: 'User-agent: *\nDisallow: /private/\nUser-agent: GPTBot\nDisallow: /\n' },
    '/sitemap.xml': (req) => ({ headers: { 'content-type': 'application/xml' }, body: `<urlset><url><loc>http://${req.headers.host}/a</loc></url><url><loc>http://${req.headers.host}/orphan</loc></url><url><loc>http://${req.headers.host}/secret</loc></url></urlset>` }),
  });
  const store = new Store(dbFile);
  await crawl(site.origin, store, { allowPrivate: true, delayMs: 0, concurrency: 3 });
  analyse(store);
  store.close();
  flagged = (issue) => {
    const read = new Store(dbFile);
    const rows = read.all<{ url: string | null }>('select u.url from issues i left join urls u on u.id = i.url_id where i.issue = ? order by u.url', issue).map((r) => (r.url ?? 'site').replace(site.origin, ''));
    read.close();
    return rows;
  };
});

afterAll(async () => {
  await site.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('audit crawl', () => {
  it('reads every reachable page once, including sitemap-only pages', () => {
    const store = new Store(dbFile);
    const s = summarise(store);
    store.close();
    expect(s.totals.html).toBe(11);
    expect(s.totals.pages).toBe(13);
    expect(site.hits).not.toContain('/private/x');
    expect(site.hits).not.toContain('/cdn-cgi/l/email-protection');
  });

  it('finds status, redirect and link problems', () => {
    expect(flagged('page_4xx')).toEqual(['/missing']);
    expect(flagged('broken_internal_link')).toEqual(['/']);
    expect(flagged('broken_internal_image')).toEqual(['/img/none.png']);
    expect(flagged('redirect_chain')).toEqual(['/old']);
    expect(flagged('robots_blocked')).toEqual(['/private/x']);
    expect(flagged('malformed_link')).toEqual(['/']);
    expect(flagged('anchor_generic')).toEqual(['/']);
  });

  it('finds content and indexability problems', () => {
    expect(flagged('title_duplicate')).toEqual(['/dup1', '/dup2']);
    expect(flagged('noindex')).toEqual(['/secret']);
    expect(flagged('noindex_in_sitemap')).toEqual(['/secret']);
    expect(flagged('title_missing')).toEqual(['/bare']);
    expect(flagged('jsonld_invalid')).toEqual(['/bare']);
    expect(flagged('doctype_missing')).toEqual(['/bare']);
    expect(flagged('viewport_missing')).toEqual(['/bare']);
    expect(flagged('deep_page')).toEqual(['/deep3', '/deep4']);
    expect(flagged('orphan_in_sitemap')).toEqual(['/orphan']);
    expect(flagged('img_alt_missing')).toEqual(['/']);
    expect(flagged('canonical_missing')).not.toContain('/a');
    expect(flagged('jsonld_missing_fields')).toEqual(['/a']);
    expect(flagged('content_near_duplicate')).toEqual(expect.arrayContaining(['/dup1', '/dup2']));
  });

  it('reports site-wide facts', () => {
    expect(flagged('ai_training_bots_blocked')).toEqual(['site']);
    expect(flagged('ai_search_bots_blocked')).toEqual([]);
    expect(flagged('about_contact_missing')).toEqual(['site']);
    expect(flagged('sitemap_not_in_robots')).toEqual(['site']);
    expect(flagged('llms_missing')).toEqual(['site']);
    expect(flagged('org_schema_missing')).toEqual(['site']);
    expect(flagged('robots_missing')).toEqual([]);
  });

  it('writes the report and exports, and compares two crawls', () => {
    const { files } = writeReport(dbFile, 'Test <Client>');
    expect(files).toContain('report.html');
    const html = readFileSync(path.join(dir, 'report.html'), 'utf8');
    expect(html).toContain('Test &lt;Client&gt;');
    expect(html).not.toContain('<script');
    expect(readFileSync(path.join(dir, 'issues.csv'), 'utf8')).toContain('Broken internal links');
    expect(compare(dbFile, dbFile)).toContain('| Broken internal links | error | 1 | 1 | 0 | 0 |');
  });
});

describe('extractAuditPage', () => {
  it('reads head tags, links, images and hreflang', () => {
    const p = extractAuditPage('<!doctype html><html lang="en"><head><title>T</title><link rel="canonical" href="/x"><link rel="alternate" hreflang="ms" href="/ms/"><meta name="viewport" content="width=device-width"></head><body><a href="/y" rel="nofollow"><img src="/i.png" alt="Pic"></a><a href="mailto:a@b.c">m</a><img src="http://insecure.example/i.png"></body></html>', 'https://example.com/');
    expect(p.canonicals).toEqual(['https://example.com/x']);
    expect(p.hreflang).toEqual([{ lang: 'ms', href: 'https://example.com/ms/' }]);
    expect(p.links).toEqual([{ href: 'https://example.com/y', text: 'Pic', nofollow: true }]);
    expect(p.images.filter((i) => i.alt === null).length).toBe(1);
    expect(p.insecureResources).toEqual(['http://insecure.example/i.png']);
    expect(p.doctype).toBe(true);
  });
});

describe('AI visibility checks', () => {
  it('finds a firewall that turns AI crawlers away, and article and entity gaps', async () => {
    const body = (ua: string | undefined, html: string) => (/OAI-SearchBot|PerplexityBot/.test(ua ?? '') ? { status: 403, body: 'Forbidden' } : { body: html });
    const org = '<script type="application/ld+json">{"@type":"Organization","name":"Fixture Co","url":"https://fixture.example"}</script>';
    const fw = await serve({
      '/': (req) => body(req.headers['user-agent'], full('Fixture Co home page title', '<a href="/about">About</a><a href="/contact">Contact</a><a href="/post">Post</a><a href="/post2">Post two</a>', org)),
      '/about': { body: full('About the fixture company', '') },
      '/contact': { body: full('Contact the fixture company', '') },
      '/post': { body: full('A post without schema or author', '', '<meta property="og:type" content="article"><meta property="article:published_time" content="2026-01-02T00:00:00Z">') },
      '/post2': { body: full('A post without date or author', '', '<script type="application/ld+json">{"@type":"BlogPosting","headline":"A post"}</script>') },
      '/robots.txt': { headers: { 'content-type': 'text/plain' }, body: 'User-agent: *\nAllow: /\n' },
    });
    const file = path.join(dir, 'ai.db');
    const store = new Store(file);
    const info = await crawl(fw.origin, store, { allowPrivate: true, delayMs: 0, probeBots: true, checkExternal: false });
    analyse(store);
    const has = (issue: string) => store.all<{ detail: string | null; url: string | null }>('select i.detail, u.url from issues i left join urls u on u.id = i.url_id where i.issue = ?', issue);
    const summary = summarise(store);
    await fw.close();

    expect(info.botProbe?.find((b) => b.token === 'Browser')?.verdict).toBe('same');
    expect(has('ai_bot_firewalled')[0].detail).toContain('OAI-SearchBot: blocked (HTTP 403)');
    expect(has('ai_bot_firewalled')[0].detail).toContain('PerplexityBot');
    expect(has('ai_bot_firewalled')[0].detail).not.toContain('Claude-SearchBot');
    expect(has('org_schema_missing')).toEqual([]);
    expect(has('org_same_as_missing').length).toBe(1);
    expect(has('about_contact_missing')).toEqual([]);
    expect(has('article_date_missing').map((r) => new URL(r.url!).pathname)).toEqual(['/post2']);
    expect(has('article_author_missing').length).toBe(2);
    expect(has('article_schema_missing').map((r) => new URL(r.url!).pathname)).toEqual(['/post']);
    expect(summary.ai.score).toBeLessThan(85);
    expect(summary.ai.parts[0].issue.id).toBe('ai_bot_firewalled');
    expect(summary.ai.notTested).toEqual(['Whether content needs JavaScript to appear (run with --render)']);
    store.close();
  });
});

describe('extractAuditPage regressions', () => {
  const doc = (head: string, body = '') => `<!doctype html><html><head>${head}</head><body>${body}</body></html>`;
  const ld = (json: unknown) => `<script type="application/ld+json">${JSON.stringify(json)}</script>`;

  it('does not treat every WordPress page as an article because of og:type', () => {
    const page = extractAuditPage(doc('<meta property="og:type" content="article"><meta property="article:modified_time" content="2026-01-01">'), 'https://example.com/about/');
    expect(page.isArticle).toBe(false);
    expect(page.hasDate).toBe(true);
    const post = extractAuditPage(doc('<meta property="og:type" content="article"><meta property="article:published_time" content="2026-01-01">'), 'https://example.com/post/');
    expect(post.isArticle).toBe(true);
    const graph = extractAuditPage(doc(ld({ '@graph': [{ '@type': 'WebPage', datePublished: '2026-01-01' }, { '@type': 'TechArticle', headline: 'h', author: { '@id': '#me' } }] })), 'https://example.com/p');
    expect(graph.isArticle).toBe(true);
    expect(graph.hasDate).toBe(true);
    expect(graph.hasAuthor).toBe(true);
  });

  it('finds the organization nested in other items, with prefixed types, subtypes and Brand last', () => {
    const nested = extractAuditPage(doc(ld({ '@type': 'WebSite', url: 'https://example.com/', publisher: { '@type': 'Organization', name: 'Ex', sameAs: ['https://x.com/ex', 'https://linkedin.com/ex'] } })), 'https://example.com/');
    expect(nested.organization).toEqual({ name: 'Ex', sameAs: 2, logo: false });
    expect(nested.jsonLdTypes).toEqual(['Organization', 'WebSite']);
    expect(nested.jsonLdProblems).toEqual([]);
    expect(extractAuditPage(doc(ld({ '@type': 'schema:Organization', name: 'A' })), 'https://example.com/').organization?.name).toBe('A');
    const dentist = extractAuditPage(doc(ld({ '@context': 'https://schema.org', '@type': 'http://schema.org/Dentist', name: 'Smile', address: 'x' })), 'https://example.com/');
    expect(dentist.organization?.name).toBe('Smile');
    expect(dentist.jsonLdTypes).toEqual(['Dentist']);
    for (const type of ['LegalService', 'RealEstateAgent', 'BeautySalon', 'Store', 'ClothingStore', 'Restaurant', 'HomeAndConstructionBusiness', 'Person']) {
      expect(extractAuditPage(doc(ld({ '@type': type, name: type })), 'https://example.com/').organization?.name).toBe(type);
    }
    const both = extractAuditPage(doc(ld({ '@graph': [{ '@type': 'Brand', name: 'B' }, { '@type': 'Organization', name: 'O', sameAs: 'https://x.com/o' }] })), 'https://example.com/');
    expect(both.organization).toEqual({ name: 'O', sameAs: 1, logo: false });
    // An article's author is not the site's identity.
    expect(extractAuditPage(doc(ld({ '@type': 'Article', headline: 'h', author: { '@type': 'Person', name: 'P' } })), 'https://example.com/').organization).toBeNull();
    // Google lists no required Organization properties.
    expect(extractAuditPage(doc(ld({ '@type': 'Organization', name: 'No url' })), 'https://example.com/').jsonLdProblems).toEqual([]);
  });

  it('names links by aria-label, aria-labelledby, title, image alt or SVG title', () => {
    const p = extractAuditPage(doc('', '<a href="/a" aria-label="Open menu"><svg></svg></a><a href="/b" title="Twitter"><i class="icon"></i></a><a href="/c"><svg><title>GitHub</title><path d=""></path></svg></a><a href="/d"><img src="/x.png" alt="Logo"></a><a href="/e" aria-labelledby="lbl"><span aria-hidden="true">→</span></a><span id="lbl">Next chapter</span><a href="/f"><i></i></a>'), 'https://example.com/');
    expect(p.links.map((l) => l.text)).toEqual(['Open menu', 'Twitter', 'GitHub', 'Logo', 'Next chapter', '']);
  });

  it('does not read feed alternates as hreflang, and reads where a meta refresh leads', () => {
    const p = extractAuditPage(doc('<link rel="alternate" type="application/rss+xml" hreflang="en" href="/feed"><link rel="alternate" type="text/html" hreflang="de" href="/de/"><link rel="alternate" hreflang="fr" href="/fr/"><meta http-equiv="refresh" content="0; URL=\'/en/getting-started/\'">'), 'https://example.com/');
    expect(p.hreflang.map((h) => h.lang)).toEqual(['de', 'fr']);
    expect(p.metaRefreshUrl).toBe('https://example.com/en/getting-started/');
    expect(p.metaRefreshDelay).toBe(0);
    const reload = extractAuditPage(doc('<meta http-equiv="refresh" content="30">'), 'https://example.com/');
    expect(reload.metaRefreshUrl).toBeNull();
    expect(reload.metaRefreshDelay).toBe(30);
  });

  it('ignores links with other parseable schemes and counts only unreadable hrefs as malformed', () => {
    const p = extractAuditPage(doc('', '<a href="ftp://f.example/x">f</a><a href="webcal://c.example/cal.ics">c</a><a href="itms-apps://app">a</a><a href="maps:?q=x">m</a><a href="geo:1,2">g</a><a href="waze://?ll=1,2">w</a><a href="zalo://x">z</a><a href="market://details?id=x">p</a><a href="http://[bad">bad</a><a href="/ok">ok</a>'), 'https://example.com/');
    expect(p.malformedLinks).toBe(1);
    expect(p.links.map((l) => l.href)).toEqual(['https://example.com/ok']);
  });

  it('measures the main content, not the navigation, header and footer', () => {
    const menu = `<header><nav>${Array.from({ length: 300 }, (_, i) => `<a href="/c${i}">Category number ${i}</a>`).join('')}</nav></header>`;
    const footer = `<footer>${'Shipping returns privacy terms contact us. '.repeat(40)}</footer>`;
    const a = extractAuditPage(doc('', `${menu}<main><h1>Red mug</h1><p>A short product text.</p></main>${footer}`), 'https://example.com/a');
    const b = extractAuditPage(doc('', `${menu}<main><h1>Blue plate</h1><p>Another short text.</p></main>${footer}`), 'https://example.com/b');
    expect(a.wordCount).toBe(6);
    expect(a.contentHash).toBeNull();
    expect(a.simhash).toBeNull();
    expect(a.textLength).toBeGreaterThan(1000);
    expect(b.wordCount).toBe(5);
    // Without <main> or <article>, everything outside nav/header/footer/aside counts.
    const plain = extractAuditPage(doc('', `${menu}<div><p>Only these five words count.</p></div>${footer}<aside>Related posts</aside>`), 'https://example.com/c');
    expect(plain.wordCount).toBe(5);
    const article = extractAuditPage(doc('', `${menu}<article><p>Article words here.</p></article>${footer}`), 'https://example.com/d');
    expect(article.wordCount).toBe(3);
  });

  it('survives very deep nesting and keeps document order', () => {
    const depth = 20_000;
    const html = doc('<title>Deep</title>', `<a href="/first">first</a>${'<div>'.repeat(depth)}<h1>Deep heading</h1><a href="/deep">deep <img alt="pic"></a>${'</div>'.repeat(depth)}<a href="/last">last</a>`);
    const p = extractAuditPage(html, 'https://example.com/');
    expect(p.links.map((l) => [l.href.replace('https://example.com', ''), l.text])).toEqual([['/first', 'first'], ['/deep', 'deep pic'], ['/last', 'last']]);
    expect(p.h1).toEqual(['Deep heading']);
    expect(p.title).toBe('Deep');
  });

  it('does not collect links, images, scripts or structured data inside <template>', () => {
    const p = extractAuditPage(doc('', `<template><a href="{{ product.url }}">x</a><img src="{{ product.image }}"><script src="/t.js"></script>${ld({ '@type': 'Product' })}</template><a href="/real">real</a>`), 'https://example.com/');
    expect(p.links.map((l) => l.href)).toEqual(['https://example.com/real']);
    expect(p.images).toEqual([]);
    expect(p.scripts).toEqual([]);
    expect(p.jsonLdTypes).toEqual([]);
  });

  it('reads wrapped JSON-LD, skips empty blocks and accepts an XML prolog', () => {
    const p = extractAuditPage(doc('<script type="application/ld+json">/*<![CDATA[*/{"@type":"WebSite","url":"https://example.com/"}/*]]>*/</script><script type="application/ld+json"><!-- {"@type":"BreadcrumbList","itemListElement":[]} --></script><script type="application/ld+json">  </script>'), 'https://example.com/');
    expect(p.jsonLdErrors).toBe(0);
    expect(p.jsonLdTypes).toEqual(['BreadcrumbList', 'WebSite']);
    expect(extractAuditPage('<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE html><html><body></body></html>', 'https://example.com/').doctype).toBe(true);
  });
});

describe('analyse regressions', () => {
  const ORIGIN = 'https://example.com';
  const siteRecord = (overrides: Record<string, unknown> = {}) => ({
    target: `${ORIGIN}/`, home: `${ORIGIN}/`, host: 'example.com', startedAt: '2026-01-01T00:00:00.000Z', finishedAt: null, options: {},
    robots: { url: `${ORIGIN}/robots.txt`, status: 200, found: true, sitemaps: [`${ORIGIN}/sitemap.xml`], unknownLines: 0, bots: [], cloudflareManaged: false, contentSignals: [] },
    protection: [], botProbe: null, sitemaps: [{ url: `${ORIGIN}/sitemap.xml`, status: 200, type: 'urlset', urls: 1, bytes: 10, error: null }], sitemapUrlTotal: 1,
    httpVariant: null, wwwVariant: null, certificate: null, hsts: true, llms: { status: 200, found: true }, stoppedAtLimit: false, ...overrides,
  });
  type Row = { url: string; source?: string } & Record<string, string | number | null>;
  let fakes = 0;
  // A crawl database written directly, so each check can be fed exactly the rows that tripped it.
  const fakeCrawl = (rows: Row[], opts: { site?: object; hreflang?: [string, string, string][]; before?: (store: Store) => void } = {}) => {
    const store = new Store(path.join(dir, `fake-${++fakes}.db`));
    store.setMeta('site', opts.site ?? siteRecord());
    const ids = new Map<string, number>();
    for (const { url, source, ...fields } of rows) {
      const id = store.addUrl(`${ORIGIN}${url}`, 'page', true, 1, source ?? 'link');
      ids.set(url, id);
      const htmlPage = (fields.status ?? 200) === 200 && fields.is_html !== 0;
      store.update(id, {
        state: 'done', status: 200, is_html: 1,
        ...(htmlPage ? { title: `Title for ${url} long enough`, title_count: 1, h1: `h1 ${url}`, h1_count: 1, h2_count: 2, word_count: 300, text_len: 2000, bytes: 4000, charset: 1, doctype: 1, lang: 'en', viewport: 'width=device-width', jsonld_errors: 0, semantic_tags: 1, open_graph: 1, is_article: 0, has_date: 0, has_author: 0, link_count: 1, script_count: 0, style_count: 0, img_no_alt: 0, malformed_links: 0, canonical_count: 0, frames: 0 } : {}),
        ...fields,
      });
    }
    for (const [from, lang, href] of opts.hreflang ?? []) store.run('insert into hreflang (url_id, lang, href) values (?, ?, ?)', ids.get(from)!, lang, `${ORIGIN}${href}`);
    opts.before?.(store);
    analyse(store);
    const flagged = (issue: string) => store.all<{ url: string | null; detail: string | null }>('select u.url, i.detail from issues i left join urls u on u.id = i.url_id where i.issue = ? order by u.url', issue).map((r) => ({ url: r.url ? r.url.replace(ORIGIN, '') : 'site', detail: r.detail }));
    const urls = (issue: string) => flagged(issue).map((r) => r.url);
    return { store, flagged, urls };
  };

  it('reads noindex as a whole directive, from meta robots and X-Robots-Tag', () => {
    expect(robotsNoindex('index, follow, max-image-preview:none')).toBe(false);
    expect(robotsNoindex('none')).toBe(true);
    expect(robotsNoindex('googlebot: noindex')).toBe(true);
    expect(robotsNoindex('otherbot: noindex, nofollow')).toBe(false);
    expect(robotsNoindex('max-snippet:-1, noindex')).toBe(true);
    const { flagged, store } = fakeCrawl([
      { url: '/' },
      { url: '/preview', meta_robots: 'index, follow, max-image-preview:none, max-snippet:-1' },
      { url: '/header-none', x_robots: 'none' },
      { url: '/googlebot', x_robots: 'googlebot: noindex' },
      { url: '/otherbot', x_robots: 'otherbot: noindex' },
      { url: '/meta', meta_robots: 'noindex, follow' },
    ]);
    expect(flagged('noindex')).toEqual([
      { url: '/googlebot', detail: 'X-Robots-Tag: googlebot: noindex' },
      { url: '/header-none', detail: 'X-Robots-Tag: none' },
      { url: '/meta', detail: 'meta robots: noindex, follow' },
    ]);
    store.close();
  });

  it('divides each AI readiness check by the pages it can be flagged on', () => {
    const missing = Array.from({ length: 20 }, (_, i) => ({ url: `/gone${i}`, status: 404, is_html: 0 }));
    const { store } = fakeCrawl([{ url: '/' }, { url: '/b', meta_robots: 'noindex' }, { url: '/c', meta_robots: 'noindex' }, ...missing]);
    const s = summarise(store);
    const part = s.ai.parts.find((p) => p.issue.id === 'page_4xx')!;
    expect(part.affected).toBe('20 of 23 pages');
    for (const p of s.ai.parts) {
      const [hit, base] = p.affected.match(/^(\d+) of (\d+)/)?.slice(1).map(Number) ?? [0, 1];
      expect(hit).toBeLessThanOrEqual(base);
    }
    expect(s.ai.score).toBeGreaterThanOrEqual(0);
    expect(s.ai.score).toBeLessThanOrEqual(100);
    store.close();
  });

  it('matches a canonical target exactly before trying the trailing-slash variant', () => {
    const { urls, flagged, store } = fakeCrawl([
      { url: '/' },
      { url: '/about/', status: 301, is_html: 0, final_url: `${ORIGIN}/about` },
      { url: '/about' },
      { url: '/about-us', canonical: `${ORIGIN}/about` },
      { url: '/gone' , status: 404, is_html: 0 },
      { url: '/old', canonical: `${ORIGIN}/gone/` },
    ]);
    expect(urls('canonical_broken')).toEqual(['/old']);
    expect(flagged('canonical_broken')[0].detail).toContain('HTTP 404');
    store.close();
  });

  it('treats an older crawl without entity columns or newer site fields as not tested', () => {
    const old = siteRecord();
    for (const key of ['protection', 'botProbe', 'llms', 'sitemapUrlTotal'] as const) delete (old as Record<string, unknown>)[key];
    delete (old.robots as Record<string, unknown>).bots;
    const { urls, store } = fakeCrawl([{ url: '/', is_article: null, has_date: null, has_author: null }, { url: '/post', is_article: null, has_date: null, has_author: null }], {
      site: old,
      before: (s) => s.run("delete from meta where key = 'schema'"),
    });
    expect(urls('org_schema_missing')).toEqual([]);
    expect(urls('org_same_as_missing')).toEqual([]);
    expect(urls('llms_missing')).toEqual([]);
    const s = summarise(store);
    expect(s.ai.notTested).toContain('Organization data and article dates, authors and schema (this crawl was made by an older version: crawl again)');
    // llms.txt carries no score weight, so it is not part of what the score could not test.
    expect(s.ai.notTested.join(' ')).not.toContain('llms.txt');
    expect(s.ai.parts.map((p) => p.issue.id)).not.toContain('org_schema_missing');
    store.close();
    // A crawl made now records the schema version, so a missing Organization is a finding.
    const fresh = fakeCrawl([{ url: '/' }]);
    expect(fresh.urls('org_schema_missing')).toEqual(['site']);
    fresh.store.close();
  });

  it('checks URL paths only, ignoring query strings and percent-encoding', () => {
    const { urls, store } = fakeCrawl([
      { url: '/' },
      { url: '/shop?utm_source=news_letter' },
      { url: '/caf%C3%A9' },
      { url: '/About' },
      { url: '/Shop?page=2' },
      { url: '/my_page' },
    ]);
    expect(urls('url_underscore')).toEqual(['/my_page']);
    expect(urls('url_uppercase')).toEqual(['/About', '/Shop?page=2']);
    store.close();
  });

  it('judges hreflang only on indexable pages and accepts the canonical as self', () => {
    const { urls, store } = fakeCrawl(
      [{ url: '/' }, { url: '/en' }, { url: '/ms' }, { url: '/en?ref=mail', canonical: `${ORIGIN}/en` }],
      { hreflang: [['/en', 'en', '/en'], ['/en', 'ms', '/ms'], ['/ms', 'ms', '/ms'], ['/ms', 'en', '/en'], ['/en?ref=mail', 'en', '/en'], ['/en?ref=mail', 'ms', '/ms']] },
    );
    expect(urls('hreflang_no_self')).toEqual([]);
    expect(urls('hreflang_no_return')).toEqual([]);
    store.close();
  });

  it('does not report the typed address redirecting to the homepage as a redirect on the site', () => {
    const chain = JSON.stringify([{ status: 301 }, { status: 302 }]);
    const { urls, store } = fakeCrawl([
      { url: '/start', source: 'seed', status: 302, is_html: 0, redirect_chain: chain, final_url: `${ORIGIN}/` },
      { url: '/', source: 'seed' },
      { url: '/hop', status: 302, is_html: 0, redirect_chain: chain, final_url: `${ORIGIN}/` },
    ]);
    expect(urls('redirect_chain')).toEqual(['/hop']);
    expect(urls('redirect_temporary')).toEqual(['/hop']);
    store.close();
  });

  // An outside row as the crawler stores it: status only.
  const outside = (store: Store, url: string, fields: Record<string, string | number | null>) => {
    const id = store.addUrl(url, 'page', false, null, 'link');
    store.update(id, { state: 'done', ...fields });
    return id;
  };
  const idOf = (store: Store, url: string) => store.one<{ id: number }>('select id from urls where url = ?', `${ORIGIN}${url}`)!.id;

  it('blames link problems only on pages of the audited site', () => {
    const { urls, store } = fakeCrawl([{ url: '/' }], {
      before: (st) => {
        // An older crawl parsed an outside page and stored its links.
        const ext = outside(st, 'https://buildbot.example/', { status: 200, is_html: 1 });
        const gone = outside(st, 'https://elsewhere.example/gone', { status: 404 });
        st.addLink(ext, gone, 'a', 'click here', false);
        st.addLink(idOf(st, '/'), outside(st, 'https://other.example/missing', { status: 404 }), 'a', 'Missing', false);
      },
    });
    expect(urls('broken_external_link')).toEqual(['/']);
    expect(urls('anchor_generic')).toEqual([]);
    store.close();
  });

  it('sorts outside link failures into refused, incomplete certificate chain and broken', () => {
    const { flagged, urls, store } = fakeCrawl([{ url: '/' }, { url: '/out', status: 301, is_html: 0, final_url: 'https://refuses.example/' }], {
      before: (st) => {
        const home = idOf(st, '/');
        const add = (url: string, fields: Record<string, string | number | null>) => st.addLink(home, outside(st, url, fields), 'a', 'x', false);
        add('https://cf.example/', { status: 522 });
        add('https://linkedin.example/', { status: 999 });
        add('https://chain.example/', { error: 'TLS_CHAIN' });
        add('https://dead.example/', { status: 404 });
        st.addLink(idOf(st, '/out'), outside(st, 'https://refuses.example/', { status: 403 }), 'redirect', null, false);
      },
    });
    expect(flagged('broken_external_link').map((r) => r.detail)).toEqual(['links to https://dead.example/ (HTTP 404)']);
    expect(flagged('external_forbidden').length).toBe(2);
    expect(flagged('external_tls_chain').map((r) => r.detail)).toEqual(['links to https://chain.example/']);
    expect(urls('redirect_broken')).toEqual([]);
    expect(summarise(store).totals.externalBroken).toBe(1);
    store.close();
  });

  it('does not verify hreflang return links on outside or cut-off pages', () => {
    const { urls, store } = fakeCrawl([{ url: '/' }, { url: '/en' }, { url: '/big', truncated: 1 }], {
      hreflang: [['/en', 'en', '/en'], ['/en', 'it', '/it-external'], ['/en', 'de', '/big']],
      before: (st) => {
        // The Italian version lives on a locale subdomain: an outside page, read in its first KB only.
        st.run("update hreflang set href = 'https://it.example.com/' where href like '%/it-external'");
        outside(st, 'https://it.example.com/', { status: 200, is_html: 1 });
      },
    });
    expect(urls('hreflang_no_return')).toEqual([]);
    expect(urls('hreflang_broken')).toEqual([]);
    store.close();
  });

  it('does not report hreflang alternates as duplicates of each other', () => {
    const same = { title: 'Shubi AI visibility agency', description: 'Same description for every market version of the homepage, long enough.', h1: 'Be the answer', content_hash: 'abc', simhash: '0000000000000000' };
    const { urls, store } = fakeCrawl(
      [{ url: '/' , ...same }, { url: '/my/', ...same }, { url: '/sg/', ...same }, { url: '/copy', ...same }],
      { hreflang: ['/', '/my/', '/sg/'].flatMap((from) => [['/', 'en'], ['/my/', 'en-MY'], ['/sg/', 'en-SG']].map(([href, lang]) => [from, lang, href] as [string, string, string])) },
    );
    for (const issue of ['title_duplicate', 'description_duplicate', 'h1_duplicate', 'content_duplicate']) expect(urls(issue)).toEqual(['/', '/copy', '/my/', '/sg/']);
    store.close();
    const alone = fakeCrawl(
      [{ url: '/', ...same }, { url: '/my/', ...same }, { url: '/sg/', ...same }],
      { hreflang: ['/', '/my/', '/sg/'].flatMap((from) => [['/', 'en'], ['/my/', 'en-MY'], ['/sg/', 'en-SG']].map(([href, lang]) => [from, lang, href] as [string, string, string])) },
    );
    for (const issue of ['title_duplicate', 'description_duplicate', 'h1_duplicate', 'content_duplicate', 'content_near_duplicate']) expect(alone.urls(issue)).toEqual([]);
    alone.store.close();
  });

  it('does not report a www twin that does not exist, or one of a subdomain', () => {
    const dns = fakeCrawl([{ url: '/' }], { site: siteRecord({ wwwVariant: { url: 'https://www.example.com/', status: null, finalUrl: null, sameSite: false, error: 'DNS' } }) });
    expect(dns.urls('www_not_resolved')).toEqual([]);
    dns.store.close();
    const sub = fakeCrawl([{ url: '/' }], { site: siteRecord({ home: 'https://docs.example.com/', host: 'docs.example.com', wwwVariant: { url: 'https://www.docs.example.com/', status: null, finalUrl: null, sameSite: false, error: 'TLS' } }) });
    expect(sub.urls('www_not_resolved')).toEqual([]);
    sub.store.close();
    const split = fakeCrawl([{ url: '/' }], { site: siteRecord({ wwwVariant: { url: 'https://www.example.com/', status: 200, finalUrl: 'https://www.example.com/', sameSite: false, error: null } }) });
    expect(split.urls('www_not_resolved')).toEqual(['site']);
    split.store.close();
  });

  it('warns about robots.txt groups that block and allow the same crawler', () => {
    const { flagged, store } = fakeCrawl([{ url: '/' }], { before: (st) => st.setMeta('robotsText', 'User-agent: GPTBot\nDisallow: /\n\nUser-agent: GPTBot\nAllow: /\n') });
    expect(flagged('robots_conflicting_groups')[0].detail).toMatch(/^GPTBot: /);
    store.close();
  });

  it('names the sitemap addresses tried, and skips "not in sitemap" when the sitemap was too big to store', () => {
    const none = fakeCrawl([{ url: '/' }], { site: siteRecord({ robots: { ...siteRecord().robots, sitemaps: [] }, sitemaps: [{ url: `${ORIGIN}/sitemap.xml`, status: 404, type: 'unknown', urls: 0, bytes: 0, error: null }], sitemapUrlTotal: 0, sitemapTried: ['/sitemap.xml', '/sitemap_index.xml', '/sitemap-index.xml', '/wp-sitemap.xml'].map((p) => `${ORIGIN}${p}`) }) });
    expect(none.flagged('sitemap_missing')[0].detail).toContain('Tried /sitemap.xml, /sitemap_index.xml, /sitemap-index.xml, /wp-sitemap.xml');
    none.store.close();
    const capped = fakeCrawl([{ url: '/' }, { url: '/a' }], { site: siteRecord({ sitemapUrlTotal: 900_000, sitemapCapped: true }) });
    expect(capped.urls('not_in_sitemap')).toEqual([]);
    capped.store.close();
  });

  it('lists homepage checks as not tested when the homepage did not return 200', () => {
    const { store } = fakeCrawl([{ url: '/', status: 503, is_html: 0 }, { url: '/a' }]);
    const s = summarise(store);
    expect(s.ai.notTested).toContain('Homepage identity and trust links (the homepage returned HTTP 503)');
    expect(s.ai.parts.map((p) => p.issue.id)).not.toContain('about_contact_missing');
    expect(s.ai.parts.map((p) => p.issue.id)).not.toContain('org_schema_missing');
    store.close();
  });
});
