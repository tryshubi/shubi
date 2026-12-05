// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Shubi (https://tryshubi.com). Part of shubi: https://github.com/tryshubi/shubi
// Keep this notice and the attributions listed in NOTICE (AGPL-3.0 section 7 terms).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LOREM, page, serve } from './server.ts';
import { crawl } from '../src/crawl.ts';
import { runFix } from '../src/fixes.ts';
import { analyse } from '../src/issues.ts';
import { isAllowed, parseRobots } from '../src/robots.ts';
import { Store } from '../src/store.ts';

const dir = mkdtempSync(path.join(os.tmpdir(), 'shubi-fixes-'));
const read = (sub: string, f: string) => readFileSync(path.join(dir, sub, 'fixes', f), 'utf8');

const full = (title: string, body = '', head = '') =>
  page({ title, head: `<meta name="viewport" content="width=device-width"><meta name="description" content="${title}: a description long enough for the checks to pass easily here.">${head}`, body: `<main><h1>${title}</h1><p>${LOREM}</p>${body}</main>` });

const footer =
  '<footer><a href="https://www.facebook.com/fixtureco/">Facebook</a><a href="https://www.facebook.com/sharer/sharer.php?u=x">Share</a>' +
  '<a href="https://www.linkedin.com/company/fixture-co/about/">LinkedIn</a><a href="https://twitter.com/intent/tweet?text=x">Tweet</a>' +
  '<a href="https://www.instagram.com/p/abc123/">A post</a></footer>';

async function audit(sub: string, routes: Parameters<typeof serve>[0]): Promise<void> {
  const site = await serve(routes);
  mkdirp(path.join(dir, sub));
  const store = new Store(path.join(dir, sub, 'crawl.db'));
  try {
    await crawl(site.origin, store, { allowPrivate: true, delayMs: 0, concurrency: 3, checkExternal: false });
    analyse(store);
  } finally {
    store.close();
    await site.close();
  }
}
const mkdirp = (p: string) => mkdirSync(p, { recursive: true });

beforeAll(async () => {
  // Site 1: AI search crawlers blocked next to a training crawler, Cloudflare in front, no Organization, no llms.txt.
  await audit('one', {
    '/': { headers: { 'cf-ray': 'abc-SIN' }, body: full('Home | Fixture Co', `<img src="/img/fixture-logo.png" alt="Fixture Co"><a href="/about">About</a><a href="/blog/one">One</a><a href="/blog/two">Two</a><a href="/private/x">Private</a>${footer}`, '<meta property="og:site_name" content="Fixture Co">') },
    '/about': { body: full('About Fixture Co', footer) },
    '/blog/one': { body: full('First [post]', footer) },
    '/blog/two': { body: full('Second post', '') },
    '/img/fixture-logo.png': { headers: { 'content-type': 'image/png' }, body: 'x' },
    '/robots.txt': {
      headers: { 'content-type': 'text/plain' },
      body: '# Our rules\nUser-agent: *\nDisallow: /private/\n\nUser-agent: GPTBot\nUser-agent: OAI-SearchBot\nDisallow: /\n\nUser-agent: Claude-User\nDisallow: /\nAllow: /public/\n',
    },
  });
  // Site 2: everything blocked by the wildcard group, LocalBusiness without sameAs, llms.txt present.
  await audit('two', {
    '/': { body: full('Cafe Two', '<a href="/menu">Menu</a>', '<script type="application/ld+json">{"@type":"CafeOrCoffeeShop","name":"Cafe Two","logo":"/l.png"}</script>') },
    '/menu': { body: full('Menu', '') },
    '/llms.txt': { headers: { 'content-type': 'text/plain' }, body: '# Cafe Two\n' },
    '/robots.txt': { headers: { 'content-type': 'text/plain' }, body: 'User-agent: shubi\nAllow: /\n\nUser-agent: *\nDisallow: /\nDisallow: /admin/\n' },
  });
  for (const sub of ['one', 'two']) expect(runFix([path.join(dir, sub)], () => {})).toBe(0);
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('shubi fix', () => {
  it('unblocks AI search crawlers in robots.txt and keeps everything else', () => {
    const text = read('one', 'robots.txt.suggested');
    const r = parseRobots(text);
    for (const bot of ['oai-searchbot', 'claude-user']) {
      expect(isAllowed(r, bot, '/').allowed).toBe(true);
      expect(isAllowed(r, bot, '/private/x').allowed).toBe(true); // they had their own groups, which did not block /private/
    }
    expect(isAllowed(r, 'gptbot', '/').allowed).toBe(false); // training choice untouched
    expect(isAllowed(r, 'somebot', '/private/x').allowed).toBe(false);
    expect(text).toContain('# Our rules');
    expect(text).toContain('# shubi fix: OAI-SearchBot moved to the group at the end');
    expect(text).toContain('# User-agent: OAI-SearchBot');
    expect(text).toContain('Allow: /public/');
    expect(text).toContain('Decision for you: AI model training crawlers');
    expect(text).toContain('# Right now: blocked GPTBot;');
  });

  it('keeps wildcard restrictions when a crawler only had the * group', () => {
    const r = parseRobots(read('two', 'robots.txt.suggested'));
    expect(isAllowed(r, 'perplexitybot', '/').allowed).toBe(true);
    expect(isAllowed(r, 'perplexitybot', '/admin/x').allowed).toBe(false);
    expect(isAllowed(r, 'gptbot', '/').allowed).toBe(false);
  });

  it('writes Organization data from the crawl only, with TODOs for the rest', () => {
    const text = read('one', 'organization.jsonld');
    const json = JSON.parse(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(text)![1]);
    expect(json['@type']).toBe('Organization');
    expect(json.name).toBe('Fixture Co');
    expect(json.logo).toMatch(/\/img\/fixture-logo\.png$/);
    expect(json.sameAs).toEqual(['https://www.facebook.com/fixtureco', 'https://www.linkedin.com/company/fixture-co']);
    expect(json.address).toBeUndefined();

    const two = read('two', 'organization.jsonld');
    const j2 = JSON.parse(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(two)![1]);
    expect(j2['@type']).toBe('CafeOrCoffeeShop');
    expect(j2.sameAs[0]).toMatch(/^TODO:/);
    expect(j2.address.streetAddress).toMatch(/^TODO:/);
    expect(two).toContain('merge these properties');
  });

  it('writes llms.txt only when the site has none, grouped by section', () => {
    const text = read('one', 'llms.txt');
    expect(text.startsWith('# Fixture Co\n')).toBe(true);
    expect(text).toContain('## Blog');
    expect(text).toMatch(/- \[First \\\[post\\\]\]\(http:\/\/127\.0\.0\.1:\d+\/blog\/one\): First \[post\]: a description/);
    expect(text).toMatch(/## Pages\n\n- \[About Fixture Co\]/);
    expect(existsSync(path.join(dir, 'two', 'fixes', 'llms.txt'))).toBe(false);
  });

  it('writes Cloudflare steps only when Cloudflare is in front', () => {
    expect(read('one', 'cloudflare.md')).toContain('AI Crawl Control');
    expect(existsSync(path.join(dir, 'two', 'fixes', 'cloudflare.md'))).toBe(false);
  });

  it('writes a prioritised checklist that points at the files', () => {
    const text = read('one', 'FIXES.md');
    expect(text).toContain('| robots.txt.suggested |');
    const first = text.split('## Checklist, most important first')[1].split('\n').find((l) => /^\d+\. \[ \]/.test(l))!;
    expect(first).toContain('AI answer crawlers are blocked in robots.txt');
    expect(text).toContain('fixes/robots.txt.suggested');
    expect(text).toContain('fixes/organization.jsonld');
    expect(text).toContain('Name taken from og:site_name');
  });

  it('refuses a folder without a crawl', () => {
    expect(runFix([path.join(dir, 'nothing')], () => {})).toBe(2);
  });
});
