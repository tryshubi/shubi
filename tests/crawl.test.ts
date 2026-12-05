// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Shubi (https://tryshubi.com). Part of shubi: https://github.com/tryshubi/shubi
// Keep this notice and the attributions listed in NOTICE (AGPL-3.0 section 7 terms).
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { LOREM, page, serve } from './server.ts';
import type { Routes } from './server.ts';
import { certificateOf, crawl, wwwTwinApplies } from '../src/crawl.ts';
import { analyse } from '../src/issues.ts';
import type { CrawlOptions } from '../src/crawl.ts';
import { renderHtml } from '../src/render.ts';
import { conflictingAgents, isAllowed, matches, parseRobots } from '../src/robots.ts';
import { Store } from '../src/store.ts';

const dir = mkdtempSync(path.join(os.tmpdir(), 'shubi-crawl-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let n = 0;
/** Crawl a fixture site into a fresh store and return the store (open) with the server hits. */
async function crawlSite(routes: Routes, options: Partial<CrawlOptions> = {}) {
  const fx = await serve(routes);
  const store = new Store(path.join(dir, `crawl-${n++}.db`));
  const site = await crawl(fx.origin, store, { allowPrivate: true, delayMs: 0, concurrency: 3, ...options });
  return { fx, store, site };
}

const html = (title: string, body = '') => ({ body: page({ title, body: `<main><h1>${title}</h1><p>${LOREM}</p>${body}</main>` }) });
const state = (store: Store, url: string) => store.one<{ state: string; status: number | null; word_count: number | null }>('select state, status, word_count from urls where url = ?', url);

describe('robots matching', () => {
  it('matches many wildcards in linear time', () => {
    const robots = parseRobots(`User-agent: *\nDisallow: /${'*a'.repeat(8)}*b$\n`);
    const started = Date.now();
    expect(isAllowed(robots, 'shubi', `/${'a'.repeat(5000)}`).allowed).toBe(true);
    expect(Date.now() - started).toBeLessThan(500);
    expect(matches('/a*b*c$', '/axxbyyc')).toBe(true);
    expect(matches('/a*b*c$', '/axxbyycd')).toBe(false);
    expect(matches('/fish', '/fish.html')).toBe(true);
    expect(matches('/*.php$', '/x.php?y')).toBe(false);
  });

  it('matches a User-agent line by its product token', () => {
    const robots = parseRobots('User-agent: GPTBot/1.0\nDisallow: /\n\nUser-agent: *\nAllow: /\n');
    expect(isAllowed(robots, 'GPTBot', '/page')).toMatchObject({ allowed: false, group: 'named' });
    expect(isAllowed(robots, 'shubi', '/page')).toMatchObject({ allowed: true, group: 'wildcard' });
  });

  it('finds crawlers shut out by one group and let in by another', () => {
    const cf = 'User-agent: GPTBot\nDisallow: /\n\nUser-agent: ClaudeBot\nDisallow: /\n\nUser-agent: CCBot\nDisallow: /\n\n';
    const own = 'User-agent: GPTBot\nUser-agent: ClaudeBot\nAllow: /\n\nUser-agent: *\nAllow: /\n';
    const robots = parseRobots(cf + own);
    expect(conflictingAgents(robots)).toEqual(['gptbot', 'claudebot']);
    // Merged per RFC 9309, the Allow wins.
    expect(isAllowed(robots, 'GPTBot', '/').allowed).toBe(true);
    expect(conflictingAgents(parseRobots('User-agent: GPTBot\nDisallow: /\nAllow: /public\n'))).toEqual([]);
  });

  it('percent-encodes non-ASCII rule paths', () => {
    const robots = parseRobots('User-agent: *\nDisallow: /café\n');
    expect(isAllowed(robots, 'shubi', new URL('https://x.test/café/menu').pathname).allowed).toBe(false);
    expect(isAllowed(robots, 'shubi', '/caf%C3%A9').allowed).toBe(false);
    expect(isAllowed(robots, 'shubi', '/cafe').allowed).toBe(true);
  });
});

describe('crawl', () => {
  it('treats a robots.txt server error as disallow-all, also on resume', async () => {
    const routes: Routes = { '/': html('Home', '<a href="/a">A</a>'), '/a': html('A'), '/robots.txt': { status: 503, body: 'down' } };
    const { fx, store, site } = await crawlSite(routes);
    expect(site.robots.unreachable).toBe(true);
    expect(site.notes?.join(' ')).toMatch(/robots\.txt could not be read/);
    expect(store.getMeta<boolean>('robotsUnreachable')).toBe(true);
    expect(fx.hits).not.toContain('/a');
    expect(store.one<{ n: number }>("select count(*) as n from urls where robots_blocked = 1")!.n).toBeGreaterThan(0);
    // Resume: re-queue the homepage and crawl again with the same store.
    store.run("update urls set state = 'queued', robots_blocked = 0");
    const hits = fx.hits.length;
    await crawl(fx.origin, store, { allowPrivate: true, delayMs: 0 });
    expect(fx.hits.slice(hits).filter((h) => h === '/' || h === '/a')).toEqual([]);
    store.close();
    await fx.close();
  });

  it('keeps 4xx robots.txt as allow-all', async () => {
    const { fx, store, site } = await crawlSite({ '/': html('Home', '<a href="/a">A</a>'), '/a': html('A') });
    expect(site.robots.unreachable).toBeUndefined();
    expect(fx.hits).toContain('/a');
    store.close();
    await fx.close();
  });

  it('stores the whole robots.txt so resume parses the same rules', async () => {
    const robotsTxt = `${'# padding\n'.repeat(25_000)}User-agent: *\nDisallow: /late\n`;
    const { fx, store } = await crawlSite({ '/': html('Home', '<a href="/late">L</a>'), '/late': html('Late'), '/robots.txt': { headers: { 'content-type': 'text/plain' }, body: robotsTxt } });
    expect(store.getMeta<string>('robotsText')).toBe(robotsTxt);
    expect(fx.hits).not.toContain('/late');
    store.close();
    await fx.close();
  });

  it('applies --exclude, /cdn-cgi/ and the length limit to sitemap URLs', async () => {
    const long = `/long-${'x'.repeat(2100)}`;
    const { fx, store } = await crawlSite(
      {
        '/': html('Home'),
        '/ok': html('Ok'),
        '/private/a': html('Private'),
        '/cdn-cgi/l/email-protection': html('CF'),
        [long]: html('Long'),
        '/sitemap.xml': (req) => ({ headers: { 'content-type': 'application/xml' }, body: `<urlset>${['/ok', '/private/a', '/cdn-cgi/l/email-protection', long].map((p) => `<url><loc>http://${req.headers.host}${p}</loc></url>`).join('')}</urlset>` }),
      },
      { exclude: /\/private\// },
    );
    expect(fx.hits).toContain('/ok');
    for (const p of ['/private/a', '/cdn-cgi/l/email-protection', long]) {
      expect(fx.hits).not.toContain(p);
      expect(state(store, `${fx.origin}${p}`)?.state).toBe('skipped');
    }
    store.close();
    await fx.close();
  });

  it('reads a sitemap index with more entries than fit on the call stack', async () => {
    const { fx, store, site } = await crawlSite({
      '/': html('Home'),
      '/sitemap.xml': (req) => ({ headers: { 'content-type': 'application/xml' }, body: `<sitemapindex>${Array.from({ length: 150_000 }, (_, i) => `<sitemap><loc>http://${req.headers.host}/sm-${i}.xml</loc></sitemap>`).join('')}</sitemapindex>` }),
    }, { maxPages: 1, checkExternal: false });
    expect(site.sitemaps[0].urls).toBe(150_000);
    expect(site.sitemaps.length).toBeLessThanOrEqual(200);
    store.close();
    await fx.close();
  }, 30_000);

  it('counts every sitemap URL but stores a bounded number', async () => {
    const { fx, store, site } = await crawlSite({
      '/': html('Home'),
      '/sitemap.xml': (req) => ({ headers: { 'content-type': 'application/xml' }, body: `<urlset>${Array.from({ length: 60_000 }, (_, i) => `<url><loc>http://${req.headers.host}/p-${i}</loc></url>`).join('')}</urlset>` }),
    }, { maxPages: 1, checkExternal: false });
    expect(site.sitemapUrlTotal).toBe(60_000);
    // max(maxPages * 5, 1000) rows: in proportion to the crawl, with a floor.
    expect(store.one<{ n: number }>('select count(*) as n from urls where in_sitemap = 1')!.n).toBe(1000);
    expect(site.sitemapCapped).toBe(true);
    store.close();
    await fx.close();
  }, 30_000);

  it('bounds pages below a sitemap-only page by maxDepth', async () => {
    const { fx, store } = await crawlSite(
      {
        '/': html('Home'),
        '/orphan': html('Orphan', '<a href="/t1">1</a>'),
        '/t1': html('T1', '<a href="/t2">2</a>'),
        '/t2': html('T2', '<a href="/t3">3</a>'),
        '/t3': html('T3'),
        '/sitemap.xml': (req) => ({ headers: { 'content-type': 'application/xml' }, body: `<urlset><url><loc>http://${req.headers.host}/orphan</loc></url></urlset>` }),
      },
      { maxDepth: 2 },
    );
    expect(fx.hits).toContain('/t2');
    expect(fx.hits).not.toContain('/t3');
    // Sitemap pages keep their unknown depth in the data.
    expect(store.one<{ depth: number | null }>('select depth from urls where url = ?', `${fx.origin}/t1`)!.depth).toBeNull();
    store.close();
    await fx.close();
  });

  it('does not save a page from the first KB an outside link read', async () => {
    const port = (req: { headers: { host?: string } }) => (req.headers.host ?? '').split(':')[1];
    // localhost is a different host from 127.0.0.1, so the link counts as outside and is read only in its first KB.
    const { fx, store } = await crawlSite({
      '/': (req) => html('Home', `<a href="http://localhost:${port(req)}/ext">Out</a>`),
      '/ext': (req) => ({ status: 301, headers: { location: `http://127.0.0.1:${port(req)}/big` } }),
      '/big': html('Big page', `<p>${'word '.repeat(5000)}</p>`),
    });
    expect(fx.hits).toContain('/ext');
    const row = state(store, `${fx.origin}/big`);
    expect(row?.state).toBe('queued');
    expect(row?.word_count).toBeNull();
    store.close();
    await fx.close();
  });

  it('counts resources fetched, not polls', async () => {
    const imgs = Array.from({ length: 6 }, (_, i) => `<img src="/img-${i}.png" alt="">`).join('');
    const routes: Routes = { '/': html('Home', imgs) };
    for (let i = 0; i < 6; i++) routes[`/img-${i}.png`] = { headers: { 'content-type': 'image/png' }, body: 'x', delayMs: 30 };
    const { fx, store } = await crawlSite(routes, { maxResources: 4 });
    expect(fx.hits.filter((h) => h.startsWith('/img-')).length).toBe(4);
    store.close();
    await fx.close();
  });
});

describe('crawl field-test regressions', () => {
  const portOf = (req: { headers: { host?: string } }) => (req.headers.host ?? '').split(':')[1];

  it('records an outside page without reading its links or hreflang', async () => {
    // localhost is another host than 127.0.0.1, so /ext counts as an outside page.
    const { fx, store } = await crawlSite({
      '/': (req) => html('Home', `<a href="http://localhost:${portOf(req)}/ext">Out</a>`),
      '/ext': (req) => ({ body: page({ title: 'Outside', head: `<link rel="alternate" hreflang="de" href="http://localhost:${portOf(req)}/de">`, body: `<a href="/ext-child">child</a><a href="http://localhost:${portOf(req)}/gone">gone</a>` }) }),
    });
    expect(fx.hits).toContain('/ext');
    expect(fx.hits).not.toContain('/ext-child');
    expect(fx.hits).not.toContain('/gone');
    const ext = store.one<{ id: number; status: number; state: string }>('select id, status, state from urls where url = ?', `http://localhost:${fx.port}/ext`)!;
    expect(ext).toMatchObject({ status: 200, state: 'done' });
    expect(store.one<{ n: number }>('select count(*) as n from links where from_id = ?', ext.id)!.n).toBe(0);
    expect(store.one<{ n: number }>('select count(*) as n from hreflang where url_id = ?', ext.id)!.n).toBe(0);
    store.close();
    await fx.close();
  });

  it('follows a meta refresh homepage and judges the page it leads to', async () => {
    const org = '<script type="application/ld+json">{"@type":"Organization","name":"Docs","sameAs":["https://x.com/docs"]}</script>';
    const { fx, store, site } = await crawlSite({
      '/': { body: page({ title: 'Redirecting', head: '<meta http-equiv="refresh" content="0;url=/en/getting-started/">' }) },
      '/en/getting-started/': { body: page({ title: 'Getting started', head: org, body: `<main><h1>Start</h1><p>${LOREM}</p><a href="/en/guide/">Guide</a><a href="/about">About us</a><a href="/contact">Contact</a></main>` }) },
      '/en/guide/': html('Guide'),
    });
    expect(site.home).toBe(`${fx.origin}/en/getting-started/`);
    expect(fx.hits).toContain('/en/guide/');
    expect(store.one<{ depth: number }>('select depth from urls where url = ?', site.home)!.depth).toBe(0);
    analyse(store);
    const issues = store.all<{ issue: string }>('select issue from issues where url_id is null').map((r) => r.issue);
    expect(issues).not.toContain('org_schema_missing');
    expect(issues).not.toContain('about_contact_missing');
    // The forwarding page itself is still reported.
    expect(store.one('select 1 from issues i join urls u on u.id = i.url_id where i.issue = ? and u.url = ?', 'meta_refresh', `${fx.origin}/`)).toBeTruthy();
    store.close();
    await fx.close();
  });

  it('judges the origin root as the homepage when the crawl starts below it, without crawling from it', async () => {
    const org = '<script type="application/ld+json">{"@type":"Organization","name":"Site","sameAs":["https://x.com/site"]}</script>';
    const fx = await serve({
      '/': { body: page({ title: 'Site home', head: org, body: `<main><p>${LOREM}</p><a href="/about">About</a><a href="/contact">Contact</a><a href="/privacy">Privacy</a></main>` }) },
      '/news/': html('News', '<a href="/news/one">One</a>'),
      '/news/one': html('One'),
    });
    const store = new Store(path.join(dir, `crawl-${n++}.db`));
    const site = await crawl(`${fx.origin}/news/`, store, { allowPrivate: true, delayMs: 0 });
    expect(site.home).toBe(`${fx.origin}/news/`);
    expect(site.root?.status).toBe(200);
    expect(site.root?.orgName).toBe('Site');
    expect(fx.hits.filter((h) => h === '/').length).toBe(1);
    expect(fx.hits).not.toContain('/about');
    analyse(store);
    const issues = store.all<{ issue: string }>('select issue from issues where url_id is null').map((r) => r.issue);
    expect(issues).not.toContain('org_schema_missing');
    expect(issues).not.toContain('about_contact_missing');
    expect(issues).not.toContain('policies_missing');
    store.close();
    await fx.close();
  });

  it('checks downloads with HEAD, falling back to a one-byte GET', async () => {
    const methods: string[] = [];
    const { fx, store } = await crawlSite({
      '/': html('Home', '<a href="/setup.exe">Installer</a><a href="/old.zip">Zip</a>'),
      '/setup.exe': (req) => {
        methods.push(`${req.method} /setup.exe`);
        return { headers: { 'content-type': 'application/octet-stream' }, body: Buffer.alloc(200_000) };
      },
      '/old.zip': (req) => {
        methods.push(`${req.method} /old.zip ${req.headers.range ?? ''}`.trim());
        return req.method === 'HEAD' ? { status: 405 } : { headers: { 'content-type': 'application/zip' }, body: Buffer.alloc(200_000) };
      },
    });
    expect(methods).toEqual(expect.arrayContaining(['HEAD /setup.exe', 'HEAD /old.zip', 'GET /old.zip bytes=0-0']));
    expect(methods).not.toContain('GET /setup.exe');
    expect(state(store, `${fx.origin}/setup.exe`)?.status).toBe(200);
    store.close();
    await fx.close();
  });

  it('scales resource checks to the crawl size', async () => {
    const imgs = Array.from({ length: 120 }, (_, i) => `<img src="/i${i}.png" alt="">`).join('');
    const routes: Routes = { '/': html('Home', imgs) };
    for (let i = 0; i < 120; i++) routes[`/i${i}.png`] = { headers: { 'content-type': 'image/png' }, body: 'x' };
    const { fx, store } = await crawlSite(routes, { maxPages: 1 });
    expect(fx.hits.filter((h) => h.startsWith('/i')).length).toBe(100);
    store.close();
    await fx.close();
  });

  it('never counts more pages than --max-pages when a redirect lands on a page', async () => {
    const { fx, store } = await crawlSite(
      { '/': html('Home', '<a href="/r">R</a><a href="/a">A</a>'), '/r': { status: 301, headers: { location: '/t' } }, '/t': html('T'), '/a': html('A') },
      { maxPages: 2, concurrency: 1 },
    );
    expect(store.one<{ n: number }>("select count(*) as n from urls where internal = 1 and kind = 'page' and state = 'done'")!.n).toBe(2);
    expect(state(store, `${fx.origin}/t`)?.state).toBe('queued');
    store.close();
    await fx.close();
  });

  it('retries an outside link that answered 5xx once', async () => {
    let calls = 0;
    const { fx, store } = await crawlSite({
      '/': (req) => html('Home', `<a href="http://localhost:${portOf(req)}/flaky">Flaky</a>`),
      '/flaky': () => (++calls === 1 ? { status: 503, body: 'busy' } : html('Fine')),
    });
    expect(calls).toBe(2);
    expect(state(store, `http://localhost:${fx.port}/flaky`)?.status).toBe(200);
    store.close();
    await fx.close();
  }, 15_000);

  it('finds a sitemap at the usual WordPress addresses when robots.txt names none', async () => {
    const { fx, site, store } = await crawlSite({
      '/': html('Home'),
      '/wp-sitemap.xml': (req) => ({ headers: { 'content-type': 'application/xml' }, body: `<urlset><url><loc>http://${req.headers.host}/p</loc></url></urlset>` }),
      '/p': html('P'),
    });
    expect(site.sitemapTried?.map((u) => new URL(u).pathname)).toEqual(['/sitemap.xml', '/sitemap_index.xml', '/sitemap-index.xml', '/wp-sitemap.xml']);
    expect(site.sitemaps.map((m) => new URL(m.url).pathname)).toEqual(['/wp-sitemap.xml']);
    expect(fx.hits.filter((h) => h === '/wp-sitemap.xml').length).toBe(1);
    expect(fx.hits).toContain('/p');
    analyse(store);
    expect(store.all('select 1 from issues where issue = ?', 'sitemap_missing')).toEqual([]);
    store.close();
    await fx.close();
  });

  it('keeps working when the start address redirects to another host', async () => {
    const fx = await serve({ '/start': (req) => ({ status: 301, headers: { location: `http://127.0.0.1:${(req.headers.host ?? '').split(':')[1]}/` } }), '/': html('Home', '<a href="/a">A</a>'), '/a': html('A') });
    const store = new Store(path.join(dir, `crawl-${n++}.db`));
    const site = await crawl(`http://localhost:${fx.port}/start`, store, { allowPrivate: true, delayMs: 0 });
    expect(site.home).toBe(`${fx.origin}/`);
    expect(site.host).toBe('127.0.0.1');
    expect(fx.hits).toContain('/a');
    store.close();
    await fx.close();
  });

  it('tests the www twin only for a registrable domain', () => {
    expect(wwwTwinApplies('astro.build')).toBe(true);
    expect(wwwTwinApplies('www.tryshubi.com')).toBe(true);
    expect(wwwTwinApplies('example-shop.com.my')).toBe(true);
    expect(wwwTwinApplies('docs.astro.build')).toBe(false);
    expect(wwwTwinApplies('shop.example.com.my')).toBe(false);
    expect(wwwTwinApplies('127.0.0.1')).toBe(false);
  });
});

describe('certificateOf', () => {
  it('does not connect to private addresses, by name or literal', async () => {
    let connections = 0;
    const server = net.createServer((s) => {
      connections++;
      s.destroy();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as net.AddressInfo).port;
    expect(await certificateOf('localhost', false, port)).toBeNull();
    expect(await certificateOf('127.0.0.1', false, port)).toBeNull();
    expect(await certificateOf('[::1]', false, port)).toBeNull();
    expect(connections).toBe(0);
    await new Promise<void>((r) => server.close(() => r()));
  });
});

describe('renderHtml', () => {
  it('falls back to null and removes its profile when Chrome cannot start', async () => {
    const before = readdirSync(os.tmpdir()).filter((f) => f.startsWith('shubi-render-')).length;
    expect(await renderHtml(path.join(dir, 'no-such-chrome'), 'http://127.0.0.1/', 'test')).toBeNull();
    expect(readdirSync(os.tmpdir()).filter((f) => f.startsWith('shubi-render-')).length).toBeLessThanOrEqual(before);
  });
});

