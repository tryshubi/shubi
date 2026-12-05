// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Shubi (https://tryshubi.com). Part of shubi: https://github.com/tryshubi/shubi
// Keep this notice and the attributions listed in NOTICE (AGPL-3.0 section 7 terms).
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { aiSource, botFor, expandInputs, ingestLogs, ipInRanges, ledgerFindings, loadRanges, logsSection, parseCidr, parseLogLine, rangesFrom, verdictFor, writeLedgerCsv } from '../src/logs.ts';
import type { Cidr, Findings } from '../src/logs.ts';
import { Store } from '../src/store.ts';

const dir = mkdtempSync(path.join(os.tmpdir(), 'shubi-logs-'));
const dbFile = path.join(dir, 'crawl.db');
const ORIGIN = 'https://www.example.com';

const UA = {
  search: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot)',
  chatgpt: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ChatGPT-User/1.0; +https://openai.com/bot)',
  claudeSearch: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-SearchBot/1.0; +https://www.anthropic.com)',
  claudeBot: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)',
  perplexity: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)',
  applebot: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/13.1.1 Safari/605.1.15 (Applebot/0.1; +http://www.apple.com/go/applebot)',
  googlebot: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
  browser: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
};

const RANGES = rangesFrom({
  'openai-gptbot': ['20.171.206.0/24'],
  'openai-searchbot': ['20.0.0.0/24'],
  'openai-chatgpt-user': ['23.98.0.0/16', '2603:1030::/32'],
  'perplexity-bot': ['18.97.9.96/29'],
  'perplexity-user': ['18.97.43.80/29'],
  anthropic: ['216.73.216.0/22'],
  'google-googlebot': ['66.249.64.0/19', '2001:4860:4801:10::/64'],
  'google-special': ['66.249.90.0/24'],
  'google-user-triggered': ['74.125.0.0/16'],
  bingbot: ['157.55.39.0/24'],
});

const clf = (ip: string, time: string, target: string, status: number, referer: string, ua: string) => `${ip} - - [${time}] "GET ${target} HTTP/1.1" ${status} 1234 "${referer}" "${ua}"`;

let findings: Findings;

beforeAll(async () => {
  const store = new Store(dbFile);
  store.setMeta('site', { host: 'www.example.com', home: `${ORIGIN}/`, target: `${ORIGIN}/` });
  const page = (p: string, fields: Record<string, string | number | null> = {}) => {
    const id = store.addUrl(`${ORIGIN}${p}`, 'page', true, 1, 'link');
    store.update(id, { state: 'done', status: 200, is_html: 1, word_count: 400, ...fields });
    return id;
  };
  page('/', { depth: 0 });
  page('/pricing');
  page('/blog/post', { rendered: 1, raw_word_count: 20, word_count: 500 });
  page('/old', { status: 301, is_html: 0, final_url: `${ORIGIN}/pricing` });
  page('/secret', { meta_robots: 'noindex, follow' });
  page('/dup', { canonical: `${ORIGIN}/pricing` });
  page('/hidden');
  store.close();

  const combined = [
    clf('20.0.0.5', '01/Dec/2026:10:00:00 +0000', '/pricing', 200, '-', UA.search),
    clf('1.2.3.4', '01/Dec/2026:10:01:00 +0000', '/pricing', 200, '-', UA.search), // claims OpenAI, is not
    clf('2603:1030:abcd::1', '01/Dec/2026:10:05:00 +0000', '/blog/post', 200, '-', UA.chatgpt),
    clf('198.51.100.7', '01/Dec/2026:10:08:00 +0000', '/blog/post?utm_source=chatgpt.com', 200, 'https://chatgpt.com/', UA.browser),
    clf('198.51.100.8', '01/Dec/2026:10:40:00 +0000', '/blog/post', 200, 'https://chatgpt.com/', UA.browser), // too late for a citation
    clf('198.51.100.9', '01/Dec/2026:11:00:00 +0000', '/pricing', 200, 'https://www.perplexity.ai/search?q=x', UA.browser),
    clf('216.73.216.10', '01/Dec/2026:11:10:00 +0000', '/', 403, '-', UA.claudeSearch), // firewall turns a real crawler away
    clf('216.73.216.11', '01/Dec/2026:11:11:00 +0000', '/old', 301, '-', UA.claudeSearch),
    clf('216.73.216.12', '01/Dec/2026:11:12:00 +0000', '/secret#top', 200, '-', UA.claudeSearch),
    clf('17.58.101.1', '01/Dec/2026:11:13:00 +0000', '/pricing', 200, '-', UA.applebot),
    'www.example.com:443 18.97.9.97 - - [01/Dec/2026:12:00:00 +0100] "GET /dup HTTP/1.1" 200 99 "-" "PerplexityBot/1.0"',
    '198.51.100.2 - - [01/Dec/2026:12:00:00 +0000] "GET /pricing HTTP/1.1" 200 99', // common log format, no user agent
    'this is not a log line',
  ].join('\n');
  writeFileSync(path.join(dir, 'access.log'), `${combined}\n`);

  const ns = BigInt(Date.UTC(2026, 11, 2, 9, 0, 0)) * 1_000_000n;
  const json = [
    `{"ClientIP":"216.73.216.20","ClientRequestHost":"www.example.com","ClientRequestMethod":"GET","ClientRequestURI":"/missing","ClientRequestUserAgent":${JSON.stringify(UA.claudeBot)},"EdgeResponseStatus":404,"EdgeStartTimestamp":${ns}}`,
    `{"ClientIP":"216.73.216.21","ClientRequestHost":"other.example.org","ClientRequestURI":"/","ClientRequestUserAgent":${JSON.stringify(UA.claudeBot)},"EdgeResponseStatus":200,"EdgeStartTimestamp":"2026-12-02T09:01:00Z"}`,
    `{"timestamp":${Date.UTC(2026, 11, 2, 9, 2, 0)},"proxy":{"clientIp":"2001:4860:4801:10::5","host":"example.com","method":"GET","path":"/pricing","userAgent":[${JSON.stringify(UA.googlebot)}],"statusCode":200}}`,
  ].join('\n');
  writeFileSync(path.join(dir, 'cf.json'), `${json}\n`);
  writeFileSync(path.join(dir, 'old.log.gz'), zlib.gzipSync(`${clf('20.0.0.6', '30/Nov/2026:08:00:00 +0000', '/blog/post', 200, '-', UA.search)}\n`));

  const s = new Store(dbFile);
  await ingestLogs(s, [path.join(dir, 'access.log'), path.join(dir, 'cf.json'), path.join(dir, 'old.log.gz')], { ranges: RANGES });
  findings = ledgerFindings(s)!;
  s.close();
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('CIDR matching', () => {
  const r = (...c: string[]) => c.map(parseCidr).filter((x): x is Cidr => x !== null);
  it('matches IPv4 prefixes at their boundaries', () => {
    expect(ipInRanges('10.1.2.3', r('10.0.0.0/8'))).toBe(true);
    expect(ipInRanges('11.0.0.1', r('10.0.0.0/8'))).toBe(false);
    expect(ipInRanges('192.0.2.7', r('192.0.2.0/29'))).toBe(true);
    expect(ipInRanges('192.0.2.8', r('192.0.2.0/29'))).toBe(false);
    expect(ipInRanges('203.0.113.5', r('203.0.113.5/32'))).toBe(true);
    expect(ipInRanges('8.8.8.8', r('0.0.0.0/0'))).toBe(true);
    expect(ipInRanges('[::ffff:10.0.0.1]:443', r('10.0.0.0/8'))).toBe(true);
    expect(ipInRanges('10.0.0.1:8080', r('10.0.0.0/8'))).toBe(true);
  });
  it('matches IPv6 prefixes, including ones not on a 16-bit boundary', () => {
    expect(ipInRanges('2001:db8::1', r('2001:db8::/32'))).toBe(true);
    expect(ipInRanges('2001:db9::1', r('2001:db8::/32'))).toBe(false);
    expect(ipInRanges('2001:4860:4801:10:ffff::1', r('2001:4860:4801:10::/64'))).toBe(true);
    expect(ipInRanges('2001:4860:4801:11::1', r('2001:4860:4801:10::/64'))).toBe(false);
    expect(ipInRanges('2001:db8:8000::1', r('2001:db8::/33'))).toBe(false);
    expect(ipInRanges('2001:db8:7fff::1', r('2001:db8::/33'))).toBe(true);
    expect(ipInRanges('10.0.0.1', r('2001:db8::/32'))).toBe(false);
  });
  it('rejects malformed prefixes and addresses', () => {
    expect(parseCidr('10.0.0.0/33')).toBeNull();
    expect(parseCidr('300.0.0.0/8')).toBeNull();
    expect(parseCidr('2001:db8::/129')).toBeNull();
    expect(parseCidr('nonsense')).toBeNull();
    expect(ipInRanges('-', r('0.0.0.0/0'))).toBe(false);
  });
});

describe('log lines', () => {
  it('reads combined, vhost and common formats', () => {
    const hit = parseLogLine(clf('20.0.0.5', '01/Dec/2026:10:00:00 +0200', '/a?b=1', 200, 'https://x.example/', 'UA \\"quoted\\"'))!;
    expect(hit).toMatchObject({ ip: '20.0.0.5', method: 'GET', target: '/a?b=1', status: 200, referer: 'https://x.example/', ua: 'UA "quoted"', host: null });
    expect(new Date(hit.time!).toISOString()).toBe('2026-12-01T08:00:00.000Z');
    expect(parseLogLine('example.com:443 1.2.3.4 - - [01/Dec/2026:10:00:00 +0000] "GET / HTTP/2.0" 404 0 "-" "x"')).toMatchObject({ host: 'example.com', ip: '1.2.3.4', status: 404 });
    expect(parseLogLine('1.2.3.4 - frank [10/Oct/2000:13:55:36 -0700] "GET /apache_pb.gif HTTP/1.0" 200 2326')).toMatchObject({ ua: null, target: '/apache_pb.gif' });
    expect(parseLogLine('garbage')).toBeNull();
  });
  it('reads JSON lines with Cloudflare and Vercel style keys', () => {
    const cf = parseLogLine('{"ClientIP":"1.2.3.4","ClientRequestHost":"Example.com","ClientRequestURI":"/p?q=1","ClientRequestUserAgent":"GPTBot/1.2","EdgeResponseStatus":200,"EdgeStartTimestamp":1764583200000000000,"ClientRequestReferer":"https://chatgpt.com/"}')!;
    expect(cf).toMatchObject({ ip: '1.2.3.4', host: 'example.com', target: '/p?q=1', ua: 'GPTBot/1.2', status: 200, referer: 'https://chatgpt.com/' });
    expect(new Date(cf.time!).toISOString()).toBe('2025-12-01T10:00:00.000Z');
    const v = parseLogLine('{"timestamp":"2026-12-01T10:00:00Z","proxy":{"clientIp":"::1","path":"/x","userAgent":["Claude-User/1.0"],"statusCode":403,"host":"www.example.com"}}')!;
    expect(v).toMatchObject({ ip: '::1', target: '/x', ua: 'Claude-User/1.0', status: 403, host: 'www.example.com' });
    expect(parseLogLine('{"x-forwarded-for":"9.9.9.9, 10.0.0.1","request":"GET /r HTTP/1.1","status":"301","http_user_agent":"curl/8"}')).toMatchObject({ ip: '9.9.9.9', target: '/r', status: 301 });
  });
  it('names crawlers and AI referrers', () => {
    expect(botFor(UA.claudeSearch)?.token).toBe('Claude-SearchBot');
    expect(botFor(UA.claudeBot)?.token).toBe('ClaudeBot');
    expect(botFor('Mozilla/5.0 (Linux; Android 6.0.1) Chrome/131 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)')?.token).toBe('Googlebot');
    expect(botFor('Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)')?.token).toBe('Bingbot');
    expect(botFor(UA.browser)).toBeNull();
    expect(aiSource('https://chat.openai.com/c/1', null)).toBe('ChatGPT');
    expect(aiSource(null, new URLSearchParams('utm_source=perplexity'))).toBe('Perplexity');
    expect(aiSource('https://gemini.google.com/', null)).toBe('Gemini');
    expect(aiSource('https://www.google.com/', null)).toBeNull();
  });
  it('expands file patterns the shell left alone', () => {
    const { files, missing } = expandInputs([path.join(dir, '*.log'), path.join(dir, 'nope.log')]);
    expect(files.map((f) => path.basename(f))).toEqual(['access.log']);
    expect(missing).toEqual([path.join(dir, 'nope.log')]);
  });
});

describe('verification', () => {
  const searchBot = botFor(UA.search)!;
  it('verifies, flags spoofing and leaves unpublished crawlers unverified', () => {
    expect(verdictFor(searchBot, '20.0.0.9', RANGES)).toBe('verified');
    expect(verdictFor(searchBot, '1.2.3.4', RANGES)).toBe('spoofed');
    expect(verdictFor(searchBot, null, RANGES)).toBe('not-verified');
    expect(verdictFor(botFor(UA.applebot)!, '17.58.101.1', RANGES)).toBe('unverified');
  });
  it('does not call a crawler spoofed when its range list is missing', async () => {
    const empty = mkdtempSync(path.join(os.tmpdir(), 'shubi-ranges-'));
    const ranges = await loadRanges({ offline: true, dir: empty });
    expect(ranges.status.every((r) => r.state === 'unavailable')).toBe(true);
    expect(verdictFor(searchBot, '1.2.3.4', ranges)).toBe('not-verified');
    // A saved copy younger than a day is used without the network.
    mkdirSync(path.join(empty, 'ip-ranges'), { recursive: true });
    writeFileSync(path.join(empty, 'ip-ranges', 'openai-searchbot.json'), JSON.stringify({ creationTime: 'x', prefixes: [{ ipv4Prefix: '20.0.0.0/24' }, { ipv6Prefix: '2001:db8::/32' }] }));
    const cached = await loadRanges({ offline: true, dir: empty });
    expect(cached.status.find((r) => r.id === 'openai-searchbot')).toMatchObject({ state: 'cached', prefixes: 2 });
    expect(verdictFor(searchBot, '20.0.0.1', cached)).toBe('verified');
    expect(verdictFor(searchBot, '1.2.3.4', cached)).toBe('spoofed');
    rmSync(empty, { recursive: true, force: true });
  });
});

describe('ledger joined to a crawl', () => {
  const bot = (token: string) => findings.bots.find((b) => b.bot === token);
  const rel = (u: string) => u.replace(ORIGIN, '');

  it('counts verified and spoofed hits per crawler across plain, JSON and gz files', () => {
    expect(findings.meta.files.map((f) => f.lines)).toEqual([13, 3, 1]);
    expect(findings.meta.otherHost).toBe(1);
    expect(findings.meta.unparsed).toBe(1);
    expect(bot('OAI-SearchBot')).toMatchObject({ verified: 2, spoofed: 1, urls: 2, first: '2026-11-30T08:00:00.000Z' });
    expect(bot('ChatGPT-User')).toMatchObject({ verified: 1, spoofed: 0 });
    expect(bot('Claude-SearchBot')).toMatchObject({ verified: 3 });
    expect(bot('ClaudeBot')).toMatchObject({ verified: 1, statusMix: '4xx 1' });
    expect(bot('PerplexityBot')).toMatchObject({ verified: 1 });
    expect(bot('Applebot')).toMatchObject({ unverified: 1, ai: 0 });
    expect(bot('Googlebot')).toMatchObject({ verified: 1, ai: 0 });
  });

  it('finds indexable pages no AI search or user crawler fetched', () => {
    expect(findings.indexable).toBe(4);
    // "/" was only refused (403), "/hidden" never asked for; /pricing and /blog/post were fetched.
    expect(findings.invisible.map((p) => rel(p.url))).toEqual(['/', '/hidden']);
  });

  it('finds fetches wasted on missing, redirected, noindex and canonicalised URLs', () => {
    const w = Object.fromEntries(findings.wasted.map((x) => [rel(x.url), x.reason]));
    expect(w).toEqual({ '/missing': 'not found (404)', '/old': 'redirect (301)', '/secret': 'noindex page', '/dup': 'canonical points elsewhere' });
  });

  it('finds AI crawlers refused where the crawl got 200', () => {
    expect(findings.blocked.map((b) => [rel(b.url), b.bot, b.status])).toEqual([['/', 'Claude-SearchBot', 403]]);
  });

  it('flags pages fetched for users whose text needs JavaScript', () => {
    expect(findings.jsDependent?.map((j) => rel(j.url))).toEqual(['/blog/post']);
  });

  it('infers citation clicks and counts AI referrals per landing page', () => {
    expect(findings.citations.map((c) => [rel(c.url), c.bot, c.source, c.clicks, c.gap])).toEqual([['/blog/post', 'ChatGPT-User', 'ChatGPT', 1, 180]]);
    expect(findings.referrals.map((r) => [rel(r.url), r.sources, r.visits])).toEqual([['/blog/post', 'ChatGPT', 2], ['/pricing', 'Perplexity', 1]]);
  });

  it('keeps client addresses out of the crawl file, the CSV and the report', () => {
    const s = new Store(dbFile);
    const csv = readFileSync(writeLedgerCsv(s, dir), 'utf8');
    const html = logsSection(s);
    const dump = ['ai_fetches', 'ai_referrals', 'ai_citations', 'meta'].map((t) => JSON.stringify(s.all(`select * from ${t}`))).join('\n');
    s.close();
    for (const ip of ['20.0.0.5', '1.2.3.4', '2603:1030:abcd', '198.51.100.7', '216.73.216.10', '18.97.9.97', '2001:4860:4801:10::5']) {
      expect(dump).not.toContain(ip);
      expect(csv).not.toContain(ip);
      expect(html).not.toContain(ip);
    }
    expect(csv.split('\n')[0]).toContain('day,url,in_crawl');
    expect(html).toContain('AI fetch ledger');
    expect(html).toContain('inference, not proof');
    expect(html).not.toContain('<script');
  });

  it('replaces the ledger on a second run and adds to it with append', async () => {
    const s = new Store(dbFile);
    const sum = () => s.one<{ n: number }>('select sum(hits) as n from ai_fetches')!.n;
    const before = sum();
    await ingestLogs(s, [path.join(dir, 'old.log.gz')], { ranges: RANGES });
    expect(sum()).toBe(1);
    await ingestLogs(s, [path.join(dir, 'old.log.gz')], { ranges: RANGES, append: true });
    expect(sum()).toBe(2);
    expect(before).toBeGreaterThan(2);
    s.close();
  });

  it('returns an empty section for a crawl without logs', () => {
    const s = new Store(path.join(dir, 'empty.db'));
    expect(logsSection(s)).toBe('');
    s.close();
  });
});
