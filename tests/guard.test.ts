// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Shubi (https://tryshubi.com). Part of shubi: https://github.com/tryshubi/shubi
// Keep this notice and the attributions listed in NOTICE (AGPL-3.0 section 7 terms).
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LOREM, page, serve } from './server.ts';
import type { Fixture } from './server.ts';
import { robotsNoindex, runGuard } from '../src/guard.ts';
import type { GuardResult } from '../src/guard.ts';

const dir = mkdtempSync(path.join(os.tmpdir(), 'shubi-guard-'));
const baselineFile = path.join(dir, 'baseline.json');

// Everything the fixture serves is driven by this state, so a test can break the site and check again.
const state = { blockSearch: false, noindexA: false, failB: false, dropOrg: false, shrink: false, dropLlms: false, canonicalB: '/b' };
let site: Fixture;

const org = '<script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"Organization","name":"Fixture Co","sameAs":["https://www.linkedin.com/company/fixture"]},{"@type":"WebSite","url":"/"}]}</script>';
const html = (title: string, head: string, text = LOREM) => page({ title, head, body: `<main><h1>${title}</h1><p>${text}</p></main>` });

async function guard(args: string[]): Promise<{ code: number; out: GuardResult & { ok: boolean } }> {
  let text = '';
  const code = await runGuard([site.origin, '--allow-private', '--json', ...args], (t) => (text += t));
  return { code, out: JSON.parse(text) };
}

beforeAll(async () => {
  site = await serve({
    '/': (req) => ({ body: html('Fixture Co home', `<link rel="canonical" href="http://${req.headers.host}/">${state.dropOrg ? '' : org}`) }),
    '/a': (req) => ({ body: html('Page A', `<link rel="canonical" href="http://${req.headers.host}/a">${state.noindexA ? '<meta name="robots" content="NOINDEX, follow">' : '<meta name="robots" content="noindexed-gallery-plugin">'}`, state.shrink ? 'Short now.' : LOREM) }),
    '/b': (req) => (state.failB ? { status: 500, body: 'oops' } : { body: html('Page B', `<link rel="canonical" href="http://${req.headers.host}${state.canonicalB}">`) }),
    '/secret': { body: html('Secret', '') },
    '/robots.txt': () => ({ headers: { 'content-type': 'text/plain' }, body: `User-agent: *\nDisallow: /secret\n\nUser-agent: GPTBot\nDisallow: /\n${state.blockSearch ? '\nUser-agent: OAI-SearchBot\nDisallow: /\n' : ''}\nContent-Signal: search=yes, ai-train=no\n` }),
    '/sitemap.xml': (req) => ({ headers: { 'content-type': 'application/xml' }, body: `<urlset><url><loc>http://${req.headers.host}/</loc></url><url><loc>http://${req.headers.host}/a</loc></url><url><loc>http://${req.headers.host}/b</loc></url><url><loc>http://${req.headers.host}/secret</loc></url></urlset>` }),
    '/llms.txt': () => (state.dropLlms ? { status: 404, body: 'no' } : { headers: { 'content-type': 'text/plain' }, body: '# Fixture Co\n' }),
  });
});

afterAll(async () => {
  await site.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('robotsNoindex', () => {
  it('matches whole tokens only and respects crawler prefixes', () => {
    expect(robotsNoindex('noindexed-gallery', null)).toBe(false);
    expect(robotsNoindex('NOINDEX, follow', null)).toBe(true);
    expect(robotsNoindex('none', null)).toBe(true);
    expect(robotsNoindex(null, 'otherbot: noindex')).toBe(false);
    expect(robotsNoindex(null, 'googlebot: noindex, nofollow')).toBe(true);
    expect(robotsNoindex(null, 'max-snippet: 50, noindex')).toBe(true);
    expect(robotsNoindex(null, 'max-snippet: 50')).toBe(false);
  });
});

describe('shubi guard', () => {
  it('refuses localhost without --allow-private', async () => {
    const code = await runGuard([site.origin, '--json'], () => {});
    expect(code).toBe(2);
  });

  it('passes a healthy site, reads sitemap pages, obeys robots and saves a baseline', async () => {
    const { code, out } = await guard(['--save-baseline', baselineFile, '--pages', '4']);
    expect(code).toBe(0);
    expect(out.ok).toBe(true);
    const urls = out.snapshot.pages.map((p) => new URL(p.url).pathname);
    expect(urls).toEqual(['/', '/a', '/b', '/secret']);
    expect(out.snapshot.pages[3].skipped).toBe('robots');
    expect(site.hits).not.toContain('/secret');
    expect(out.snapshot.pages[1].noindex).toBe(false);
    expect(out.snapshot.pages[0].jsonLdTypes).toEqual(['Organization', 'WebSite']);
    expect(out.snapshot.llms.found).toBe(true);
    expect(out.checks.find((c) => c.check === 'robots.txt: GPTBot')?.status).toBe('INFO');
    expect(out.checks.find((c) => c.check === 'robots.txt: OAI-SearchBot')?.status).toBe('PASS');
    expect(out.checks.filter((c) => c.status === 'FAIL')).toEqual([]);
    expect(JSON.parse(readFileSync(baselineFile, 'utf8')).tool).toBe('shubi guard');
  });

  it('prints a table without --json', async () => {
    let text = '';
    const code = await runGuard([site.origin, '--allow-private', '--pages', '1'], (t) => (text += t));
    expect(code).toBe(0);
    expect(text).toMatch(/^PASS  robots\.txt: OAI-SearchBot/m);
    expect(text).toContain('PASS: 0 failed');
  });

  it('fails on every regression against the baseline and says what changed', async () => {
    Object.assign(state, { blockSearch: true, noindexA: true, failB: true, dropOrg: true, dropLlms: true });
    try {
      const { code, out } = await guard(['--baseline', baselineFile]);
      expect(code).toBe(1);
      const reg = out.changes!.filter((c) => c.kind === 'regression').map((c) => `${c.what}: ${c.before} -> ${c.after}`);
      expect(reg).toEqual(
        expect.arrayContaining([
          'robots.txt: OAI-SearchBot: allowed -> blocked',
          'llms.txt: found -> missing (HTTP 404)',
          '/a indexing: indexable -> noindex (meta: noindex, follow)',
          '/b status: HTTP 200 -> HTTP 500',
          '/ JSON-LD: Organization present -> Organization gone',
          '/ Organization: Fixture Co -> (none)',
        ]),
      );
      // The baseline's page list is reused.
      expect(out.snapshot.pages.map((p) => new URL(p.url).pathname)).toEqual(['/', '/a', '/b', '/secret']);
    } finally {
      Object.assign(state, { blockSearch: false, noindexA: false, failB: false, dropOrg: false, dropLlms: false });
    }
  });

  it('fails when the main text shrinks or the canonical changes, and stays green when nothing changed', async () => {
    expect((await guard(['--baseline', baselineFile])).code).toBe(0);
    Object.assign(state, { shrink: true, canonicalB: '/other' });
    try {
      const { code, out } = await guard(['--baseline', baselineFile]);
      expect(code).toBe(1);
      const what = out.changes!.filter((c) => c.kind === 'regression').map((c) => c.what);
      expect(what).toEqual(expect.arrayContaining(['/a main text', '/b canonical']));
    } finally {
      Object.assign(state, { shrink: false, canonicalB: '/b' });
    }
  });

  it('fails without a baseline when the homepage is noindex or AI search is blocked', async () => {
    const bad = await serve({
      '/': { body: page({ title: 'Hidden', head: '<meta name="robots" content="none">' }) },
      '/robots.txt': { headers: { 'content-type': 'text/plain' }, body: 'User-agent: PerplexityBot\nDisallow: /\n' },
    });
    let text = '';
    const code = await runGuard([bad.origin, '--allow-private', '--pages', '1'], (t) => (text += t));
    await bad.close();
    expect(code).toBe(1);
    expect(text).toMatch(/^FAIL  robots\.txt: PerplexityBot/m);
    expect(text).toMatch(/^FAIL  Homepage \/ .*noindex/m);
  });

  it('finds a firewall that turns AI crawlers away with --probe-bots', async () => {
    const fw = await serve({
      '/': (req) => (/OAI-SearchBot/.test(req.headers['user-agent'] ?? '') ? { status: 403, body: 'Forbidden' } : { body: page({ title: 'Home', body: `<main>${LOREM}</main>` }) }),
      '/robots.txt': { headers: { 'content-type': 'text/plain' }, body: 'User-agent: *\nAllow: /\n' },
    });
    let text = '';
    const code = await runGuard([fw.origin, '--allow-private', '--pages', '1', '--probe-bots', '--json'], (t) => (text += t));
    await fw.close();
    const out = JSON.parse(text) as GuardResult;
    expect(code).toBe(1);
    expect(out.checks.find((c) => c.check === 'Probe as OAI-SearchBot')).toMatchObject({ status: 'FAIL', detail: 'blocked (HTTP 403)' });
    expect(out.checks.find((c) => c.check === 'Probe as Claude-SearchBot')?.status).toBe('PASS');
  });

  it('rejects pages on another site', async () => {
    const code = await runGuard([site.origin, '--allow-private', '--pages', 'https://example.org/x'], () => {});
    expect(code).toBe(2);
  });
});
