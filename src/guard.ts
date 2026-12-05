// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Shubi (https://tryshubi.com). Part of shubi: https://github.com/tryshubi/shubi
// Keep this notice and the attributions listed in NOTICE (AGPL-3.0 section 7 terms).
import { readFileSync, writeFileSync } from 'node:fs';
import { BOTS, BROWSER_CONTROL_UA, probeBots } from './bots.ts';
import { DEFAULT_UA, UA_TOKEN } from './crawl.ts';
import { extractAuditPage } from './extract.ts';
import { detectProtection, probeVerdict, robotsMarkers } from './firewall.ts';
import type { ProbeVerdict } from './firewall.ts';
import { FetchError, bodyText, safeFetch } from './net/fetch.ts';
import type { FetchOptions, FetchResult } from './net/fetch.ts';
import { normalizeTarget } from './net/url.ts';
import { isAllowed, parseRobots, robotsPath } from './robots.ts';
import type { Robots } from './robots.ts';
import { orderChildSitemaps, parseSitemap, sitemapText } from './sitemap.ts';

// `shubi guard`: a fast AI-access regression check for CI and cron. It reads robots.txt,
// llms.txt and a handful of key pages (never crawls), prints PASS / WARN / FAIL, and with a
// baseline fails when something that used to let AI assistants in has stopped doing so.

export const GUARD_SNAPSHOT_VERSION = 1;
const DEFAULT_PAGES = 5;
const MAX_PAGES = 50;
/** Search engines verify themselves by IP; their robots.txt status is still checked. */
const CLASSIC_SEARCH = new Set(['Googlebot', 'Bingbot', 'Applebot']);
const ORG_TYPE = /^(Organization|Corporation|NGO|LocalBusiness|\w+(Organization|Business|Agency|Store|Shop|Restaurant|Service|Clinic))$/;

export type GuardBot = { token: string; vendor: string; purpose: 'search' | 'user-fetch' | 'training'; allowed: boolean };

export type GuardPage = {
  /** The address that was asked for. Baselines are matched on this. */
  url: string;
  status: number | null;
  finalUrl: string | null;
  error: string | null;
  /** Not fetched because robots.txt disallows the shubi crawler there. */
  skipped: 'robots' | null;
  noindex: boolean;
  /** meta robots and X-Robots-Tag as read, for the report. */
  robotsDirectives: string | null;
  canonical: string | null;
  jsonLdTypes: string[];
  organization: string | null;
  title: string | null;
  wordCount: number | null;
  /** The answer was a firewall challenge or block page. */
  challenge: boolean;
  /** AI search and user-request crawlers that robots.txt keeps off this path. */
  blockedFor: string[];
};

export type GuardProbe = { token: string; vendor: string; purpose: string; status: number | null; verdict: ProbeVerdict | 'skipped' };

export type GuardSnapshot = {
  version: number;
  tool: 'shubi guard';
  target: string;
  home: string;
  checkedAt: string;
  robots: { url: string; status: number | null; found: boolean; unreachable: boolean; cloudflareManaged: boolean; contentSignals: string[]; bots: GuardBot[] };
  protection: string[];
  llms: { status: number | null; found: boolean };
  pages: GuardPage[];
  botProbe: GuardProbe[] | null;
};

export type CheckStatus = 'PASS' | 'WARN' | 'FAIL' | 'INFO';
export type GuardCheck = { status: CheckStatus; check: string; detail: string };
export type GuardChange = { kind: 'regression' | 'change' | 'improvement'; what: string; before: string; after: string };

export type GuardOptions = {
  allowPrivate: boolean;
  obeyRobots: boolean;
  probeBots: boolean;
  userAgent: string;
  /** Explicit key pages (URLs or paths), the homepage is always added first. */
  pages: string[] | null;
  /** Total pages including the homepage, when pages is not given. */
  pageCount: number;
  timeoutMs: number;
};

export const DEFAULT_GUARD_OPTIONS: GuardOptions = { allowPrivate: false, obeyRobots: true, probeBots: false, userAgent: DEFAULT_UA, pages: null, pageCount: DEFAULT_PAGES, timeoutMs: 15_000 };

const stripWww = (h: string) => h.replace(/^www\./i, '').toLowerCase();
const looksHtml = (text: string) => /<html[\s>]/i.test(text.slice(0, 2000));

/** Directives that apply to search and AI crawlers, from meta robots and X-Robots-Tag. Whole tokens only: "noindexed-gallery" is not noindex. */
export function robotsNoindex(metaRobots: string | null, xRobotsTag: string | null): boolean {
  const tokens = (s: string) => s.toLowerCase().split(/[\s,;]+/).filter(Boolean);
  if (metaRobots && tokens(metaRobots).some((t) => t === 'noindex' || t === 'none')) return true;
  if (!xRobotsTag) return false;
  // "googlebot: noindex, nofollow" applies to googlebot; a part without a prefix applies to everyone,
  // or to the last named crawler when it follows one. Rules for unknown crawlers are ignored.
  const known = new Set(BOTS.map((b) => b.token.toLowerCase()));
  const directiveNames = /^(unavailable_after|max-snippet|max-image-preview|max-video-preview|indexifembedded)$/i;
  let agent: string | null = null;
  for (const raw of xRobotsTag.split(',')) {
    let part = raw.trim();
    const m = /^([a-z0-9_-]+)\s*:\s*(.*)$/i.exec(part);
    if (m && !directiveNames.test(m[1])) {
      agent = m[1].toLowerCase();
      part = m[2];
    }
    if (agent !== null && !known.has(agent)) continue;
    if (tokens(part).some((t) => t === 'noindex' || t === 'none')) return true;
  }
  return false;
}

function canonicalFromLinkHeader(header: string | undefined, base: string): string | null {
  if (!header) return null;
  for (const part of header.split(/,(?=\s*<)/)) {
    const m = /<([^>]+)>\s*;(.*)$/.exec(part.trim());
    if (m && /rel\s*=\s*"?canonical"?/i.test(m[2])) {
      try {
        return new URL(m[1], base).href;
      } catch {
        return m[1];
      }
    }
  }
  return null;
}

/** Collect everything guard checks about the site, as one snapshot. */
export async function takeSnapshot(targetInput: string, optsIn: Partial<GuardOptions> = {}): Promise<GuardSnapshot> {
  const opts: GuardOptions = { ...DEFAULT_GUARD_OPTIONS, ...optsIn };
  const target = normalizeTarget(targetInput, { allowPrivate: opts.allowPrivate });
  const base: FetchOptions = { userAgent: opts.userAgent, allowPrivate: opts.allowPrivate, allowAnyPort: opts.allowPrivate, timeoutMs: opts.timeoutMs, maxRedirects: 10 };
  const get = async (url: string, maxBytes: number, userAgent = opts.userAgent): Promise<{ res: FetchResult | null; error: string | null }> => {
    try {
      return { res: await safeFetch(url, { ...base, userAgent, maxBytes }), error: null };
    } catch (e) {
      return { res: null, error: e instanceof FetchError ? e.code : 'NETWORK' };
    }
  };

  // robots.txt lives at the origin of the address given. Read it first: it decides which pages may be fetched.
  const origin = target.origin;
  const robotsUrl = `${origin}/robots.txt`;
  const r = await get(robotsUrl, 500_000);
  let robots: Robots = { groups: [], sitemaps: [] };
  const robotsInfo: GuardSnapshot['robots'] = { url: robotsUrl, status: r.res?.status ?? null, found: false, unreachable: false, cloudflareManaged: false, contentSignals: [], bots: [] };
  // RFC 9309: 4xx means no rules, 5xx or no answer means the whole site is off limits.
  if (!r.res || r.res.status >= 500 || r.res.status === 429) {
    robotsInfo.unreachable = true;
    robots = parseRobots('User-agent: *\nDisallow: /\n');
  } else if (r.res.status === 200 && !looksHtml(bodyText(r.res))) {
    const text = bodyText(r.res);
    robots = parseRobots(text);
    robotsInfo.found = true;
    Object.assign(robotsInfo, robotsMarkers(text));
  }
  const decide = (token: string, url: URL) => isAllowed(robots, token.toLowerCase(), robotsPath(url)).allowed;
  robotsInfo.bots = BOTS.map((b) => ({ token: b.token, vendor: b.vendor, purpose: b.purpose, allowed: decide(b.token, target) }));

  // Key pages: the homepage first, then the pages asked for, else sitemap URLs.
  const sameSite = (u: URL) => stripWww(u.hostname) === stripWww(target.hostname);
  let list: string[] = [target.href];
  if (opts.pages?.length) {
    for (const p of opts.pages) {
      let u: URL;
      try {
        u = new URL(p, target);
      } catch {
        throw new Error(`"${p}" is not a valid page address`);
      }
      if (!sameSite(u)) throw new Error(`${u.href} is not on ${target.hostname}. guard checks one site at a time.`);
      u.hash = '';
      if (!list.includes(u.href)) list.push(u.href);
    }
  } else if (opts.pageCount > 1) {
    list.push(...(await sitemapSample(robots.sitemaps.length ? robots.sitemaps : [`${origin}/sitemap.xml`], opts.pageCount - 1, target, get)));
  }
  list = list.slice(0, MAX_PAGES);

  const answerBots = BOTS.filter((b) => b.purpose !== 'training');
  const held: { home: FetchResult | null } = { home: null };
  const readPage = async (url: string, isHome: boolean): Promise<GuardPage> => {
    const u = new URL(url);
    const page: GuardPage = {
      url, status: null, finalUrl: null, error: null, skipped: null, noindex: false, robotsDirectives: null, canonical: null, jsonLdTypes: [], organization: null, title: null, wordCount: null, challenge: false,
      blockedFor: answerBots.filter((b) => !decide(b.token, u)).map((b) => b.token),
    };
    // The homepage is read once whatever robots.txt says, as the full audit does; other pages obey it.
    if (!isHome && opts.obeyRobots && !decide(UA_TOKEN, u)) {
      page.skipped = 'robots';
      return page;
    }
    const { res, error } = await get(url, 3_000_000);
    if (!res) {
      page.error = error;
      return page;
    }
    if (isHome) held.home = res;
    page.status = res.status;
    page.finalUrl = res.finalUrl;
    const xRobots = res.headers['x-robots-tag'] ?? null;
    const isHtml = (res.headers['content-type'] ?? '').toLowerCase().includes('html');
    const text = isHtml || res.status !== 200 ? bodyText(res) : '';
    page.challenge = detectProtection(res.status, res.headers, text).challenge;
    if (res.status === 200 && isHtml) {
      const p = extractAuditPage(text, res.finalUrl);
      page.noindex = robotsNoindex(p.metaRobots, xRobots);
      page.robotsDirectives = [p.metaRobots && `meta: ${p.metaRobots}`, xRobots && `X-Robots-Tag: ${xRobots.toLowerCase()}`].filter(Boolean).join('; ') || null;
      page.canonical = p.canonicals[0] ?? canonicalFromLinkHeader(res.headers.link, res.finalUrl);
      page.jsonLdTypes = p.jsonLdTypes;
      page.organization = p.organization?.name ?? (p.jsonLdTypes.some((t) => ORG_TYPE.test(t)) ? '(unnamed)' : null);
      page.title = p.title;
      page.wordCount = p.wordCount;
    } else {
      page.noindex = robotsNoindex(null, xRobots);
      page.robotsDirectives = xRobots ? `X-Robots-Tag: ${xRobots.toLowerCase()}` : null;
    }
    return page;
  };

  const pages: GuardPage[] = [await readPage(list[0], true)];
  // A few at a time: fast, without hammering the site.
  for (let i = 1; i < list.length; i += 3) pages.push(...(await Promise.all(list.slice(i, i + 3).map((u) => readPage(u, false)))));

  const home = held.home;
  const homeUrl = home?.finalUrl ?? target.href;
  const protection = home ? detectProtection(home.status, home.headers, bodyText(home)).vendors : [];

  const l = await get(`${new URL(homeUrl).origin}/llms.txt`, 200_000);
  const llms = { status: l.res?.status ?? null, found: l.res?.status === 200 && !looksHtml(bodyText(l.res)) };

  let botProbe: GuardProbe[] | null = null;
  if (opts.probeBots && home) {
    const textLength = (res: FetchResult) => (res.status === 200 && (res.headers['content-type'] ?? '').includes('html') ? extractAuditPage(bodyText(res), res.finalUrl).textLength : 0);
    const baseline = { status: home.status, textLength: textLength(home) };
    botProbe = [];
    for (const bot of [...probeBots.map((b) => ({ token: b.token, vendor: b.vendor, purpose: b.purpose as string, ua: b.probeUserAgent! })), { token: 'Browser', vendor: 'control', purpose: 'control', ua: BROWSER_CONTROL_UA }]) {
      const entry = { token: bot.token, vendor: bot.vendor, purpose: bot.purpose };
      // A crawler robots.txt turns away would not make this request, so neither does the probe.
      if (bot.purpose !== 'control' && robotsInfo.bots.some((b) => b.token === bot.token && !b.allowed)) {
        botProbe.push({ ...entry, status: null, verdict: 'skipped' });
        continue;
      }
      const { res } = await get(homeUrl, 2_000_000, bot.ua);
      if (!res) {
        botProbe.push({ ...entry, status: null, verdict: 'no-response' });
        continue;
      }
      const prot = detectProtection(res.status, res.headers, bodyText(res));
      botProbe.push({ ...entry, status: res.status, verdict: probeVerdict(baseline, { status: res.status, textLength: textLength(res), challenge: prot.challenge }) });
    }
  }

  return { version: GUARD_SNAPSHOT_VERSION, tool: 'shubi guard', target: target.href, home: homeUrl, checkedAt: new Date().toISOString(), robots: robotsInfo, protection, llms, pages, botProbe };
}

async function sitemapSample(
  sitemaps: string[],
  count: number,
  target: URL,
  get: (url: string, maxBytes: number) => Promise<{ res: FetchResult | null; error: string | null }>,
): Promise<string[]> {
  const out: string[] = [];
  const pending = sitemaps.slice(0, 5);
  let reads = 0;
  // A few reads at most: an index points at a child file, which lists the pages.
  while (pending.length && out.length < count && reads < 6) {
    const url = pending.shift()!;
    reads += 1;
    const { res } = await get(url, 20_000_000);
    if (res?.status !== 200) continue;
    const text = sitemapText(res.body, 20_000_000);
    if (!text) continue;
    const parsed = parseSitemap(text);
    if (parsed.type === 'index') pending.unshift(...orderChildSitemaps(parsed.locs).slice(0, 3));
    else if (parsed.type === 'urlset') {
      for (const loc of parsed.locs) {
        if (out.length >= count) break;
        try {
          const u = new URL(loc);
          u.hash = '';
          if (stripWww(u.hostname) !== stripWww(target.hostname)) continue;
          if (u.href === target.href || (u.pathname === '/' && !u.search)) continue;
          if (!out.includes(u.href)) out.push(u.href);
        } catch {
          // not an address
        }
      }
    }
  }
  return out;
}

const isAnswerBot = (b: { purpose: string }) => b.purpose === 'search' || b.purpose === 'user-fetch';
const ok2xx = (s: number | null) => s !== null && s >= 200 && s < 300;
const short = (u: string | null, home: string) => {
  if (!u) return '(none)';
  try {
    const x = new URL(u);
    return x.origin === new URL(home).origin ? `${x.pathname}${x.search}` : u;
  } catch {
    return u;
  }
};

/** PASS / WARN / FAIL for one snapshot. FAIL only for what blocks AI assistants outright. */
export function evaluate(s: GuardSnapshot): GuardCheck[] {
  const checks: GuardCheck[] = [];
  const add = (status: CheckStatus, check: string, detail: string) => checks.push({ status, check, detail });

  if (s.robots.unreachable) add('FAIL', 'robots.txt', `${s.robots.url} answered ${s.robots.status ? `HTTP ${s.robots.status}` : 'nothing'}. Crawlers then treat the whole site as disallowed (RFC 9309)`);
  else if (!s.robots.found) add('WARN', 'robots.txt', `not found${s.robots.status ? ` (HTTP ${s.robots.status})` : ''}: everything is allowed, but no sitemap is announced`);
  else add('PASS', 'robots.txt', 'found and readable');

  for (const b of s.robots.bots) {
    const label = `robots.txt: ${b.token}`;
    const role = b.purpose === 'training' ? 'model training' : b.purpose === 'user-fetch' ? 'fetches pages a person asks about' : CLASSIC_SEARCH.has(b.token) ? 'search engine' : 'AI search index';
    if (b.allowed) add('PASS', label, `allowed (${b.vendor}, ${role})`);
    else if (b.purpose === 'training') add('INFO', label, `blocked (${b.vendor}, ${role}). A policy choice; it does not affect AI answers`);
    else add('FAIL', label, `blocked on the homepage (${b.vendor}, ${role})`);
  }
  if (s.robots.cloudflareManaged) {
    const blockedAnswer = s.robots.bots.filter((b) => !b.allowed && isAnswerBot(b));
    add(blockedAnswer.length ? 'WARN' : 'INFO', 'Cloudflare managed robots.txt', `Cloudflare prepends its own rules to robots.txt${blockedAnswer.length ? '. Check its Search and Agent settings' : ''}`);
  }
  for (const sig of s.robots.contentSignals) {
    const negative = /\b(search|ai-input)\s*=\s*no\b/i.test(sig);
    add(negative ? 'WARN' : 'INFO', 'Content-Signal', `${sig}${negative ? ' (asks AI systems not to use the content in search or answers)' : ''}`);
  }
  add('INFO', 'Firewall or CDN', s.protection.length ? s.protection.join(', ') : 'none detected on the homepage');

  s.pages.forEach((p, i) => {
    const isHome = i === 0;
    const label = isHome ? `Homepage ${short(p.url, s.home)}` : `Page ${short(p.url, s.home)}`;
    if (p.skipped) return add('INFO', label, 'not read: robots.txt disallows the shubi crawler here (--ignore-robots on a site you own)');
    if (p.error) return add(isHome ? 'FAIL' : 'WARN', label, `no answer (${p.error})`);
    const fails: string[] = [];
    const warns: string[] = [];
    const facts: string[] = [`HTTP ${p.status}`];
    if (!ok2xx(p.status)) (isHome ? fails : warns).push(`HTTP ${p.status}`);
    if (p.challenge) (isHome ? fails : warns).push('firewall challenge page');
    if (p.finalUrl && p.finalUrl !== p.url) facts.push(`redirects to ${short(p.finalUrl, s.home)}`);
    if (p.noindex) (isHome ? fails : warns).push(`noindex (${p.robotsDirectives})`);
    // The homepage is covered by the robots.txt rows above.
    if (p.blockedFor.length && !isHome) warns.push(`robots.txt blocks ${p.blockedFor.join(', ')}`);
    if (p.status === 200 && p.wordCount !== null) {
      if (!p.title) warns.push('no title');
      if (!p.canonical) warns.push('no canonical');
      else if (p.finalUrl && p.canonical.replace(/\/$/, '') !== p.finalUrl.replace(/\/$/, '')) warns.push(`canonical points to ${short(p.canonical, s.home)}`);
      if (isHome && !p.organization) warns.push('no Organization structured data');
      if (p.wordCount < 50) warns.push(`only ${p.wordCount} words in the HTML`);
      facts.push(p.canonical ? 'canonical set' : '', p.jsonLdTypes.length ? `JSON-LD: ${p.jsonLdTypes.join(', ')}` : 'no JSON-LD', `${p.wordCount} words`);
    }
    const status: CheckStatus = fails.length ? 'FAIL' : warns.length ? 'WARN' : 'PASS';
    add(status, label, [...fails, ...warns, ...facts.filter(Boolean)].join('; '));
  });

  add(s.llms.found ? 'PASS' : 'INFO', 'llms.txt', s.llms.found ? 'found' : `not found${s.llms.status ? ` (HTTP ${s.llms.status})` : ''}. Optional; its effect is unproven`);

  if (s.botProbe) {
    const control = s.botProbe.find((b) => b.purpose === 'control');
    if (control?.verdict !== 'same') add('WARN', 'AI crawler probe', `a normal browser was not let in either (${control?.verdict ?? 'no control'}${control?.status ? `, HTTP ${control.status}` : ''}), so the probe cannot tell AI blocks apart`);
    else {
      for (const b of s.botProbe.filter((x) => x.purpose !== 'control')) {
        const bad = ['blocked', 'challenged', 'different', 'no-response'].includes(b.verdict);
        const st: CheckStatus = b.verdict === 'skipped' ? 'INFO' : !bad ? 'PASS' : b.purpose === 'training' ? 'INFO' : 'FAIL';
        add(st, `Probe as ${b.token}`, `${b.verdict}${b.status ? ` (HTTP ${b.status})` : ''}${b.verdict === 'skipped' ? ': robots.txt blocks it' : ''}`);
      }
    }
  }
  return checks;
}

/** What got worse (or better) since the baseline. Regressions fail the run. */
export function diffSnapshots(before: GuardSnapshot, after: GuardSnapshot): GuardChange[] {
  const out: GuardChange[] = [];
  const push = (kind: GuardChange['kind'], what: string, b: unknown, a: unknown) => out.push({ kind, what, before: String(b), after: String(a) });
  const ref = after.home;

  if (!before.robots.unreachable && after.robots.unreachable) push('regression', 'robots.txt', `HTTP ${before.robots.status ?? 'none'}`, `HTTP ${after.robots.status ?? 'none'} (whole site off limits)`);
  else if (before.robots.unreachable && !after.robots.unreachable) push('improvement', 'robots.txt', `HTTP ${before.robots.status ?? 'none'}`, `HTTP ${after.robots.status ?? 'none'}`);
  for (const b of after.robots.bots) {
    const old = before.robots.bots.find((x) => x.token === b.token);
    if (!old || old.allowed === b.allowed) continue;
    if (old.allowed && !b.allowed) push('regression', `robots.txt: ${b.token}${b.purpose === 'training' ? ' (training crawler)' : ''}`, 'allowed', 'blocked');
    else push('improvement', `robots.txt: ${b.token}`, 'blocked', 'allowed');
  }
  if (before.robots.cloudflareManaged !== after.robots.cloudflareManaged) push('change', 'Cloudflare managed robots.txt', before.robots.cloudflareManaged ? 'on' : 'off', after.robots.cloudflareManaged ? 'on' : 'off');
  if (before.robots.contentSignals.join(' | ') !== after.robots.contentSignals.join(' | ')) push('change', 'Content-Signal', before.robots.contentSignals.join(' | ') || '(none)', after.robots.contentSignals.join(' | ') || '(none)');
  const newVendors = after.protection.filter((v) => !before.protection.includes(v));
  if (newVendors.length) push('change', 'Firewall or CDN', before.protection.join(', ') || '(none)', after.protection.join(', '));
  if (before.llms.found && !after.llms.found) push('regression', 'llms.txt', 'found', `missing${after.llms.status ? ` (HTTP ${after.llms.status})` : ''}`);
  else if (!before.llms.found && after.llms.found) push('improvement', 'llms.txt', 'missing', 'found');

  for (const p of after.pages) {
    const o = before.pages.find((x) => x.url === p.url);
    if (!o) continue;
    const where = short(p.url, ref);
    if (o.skipped || p.skipped) {
      if (!o.skipped && p.skipped) push('change', `${where} read by guard`, 'yes', 'no (robots.txt disallows the shubi crawler)');
      continue;
    }
    const st = (x: GuardPage) => (x.error ? x.error : `HTTP ${x.status}`);
    if (ok2xx(o.status) && !ok2xx(p.status)) push('regression', `${where} status`, st(o), st(p));
    else if (st(o) !== st(p)) push(ok2xx(p.status) ? 'improvement' : 'change', `${where} status`, st(o), st(p));
    if (!o.challenge && p.challenge) push('regression', `${where} firewall`, 'normal page', 'challenge or block page');
    if (o.finalUrl && p.finalUrl && o.finalUrl !== p.finalUrl) push('change', `${where} final URL`, short(o.finalUrl, ref), short(p.finalUrl, ref));
    if (!o.noindex && p.noindex) push('regression', `${where} indexing`, 'indexable', `noindex (${p.robotsDirectives})`);
    else if (o.noindex && !p.noindex && ok2xx(p.status)) push('improvement', `${where} indexing`, 'noindex', 'indexable');
    if (p !== after.pages[0]) for (const t of p.blockedFor.filter((x) => !o.blockedFor.includes(x))) push('regression', `${where} robots.txt: ${t}`, 'allowed', 'blocked');
    // Content facts are only compared when both reads got the page.
    if (!(o.status === 200 && p.status === 200 && o.wordCount !== null && p.wordCount !== null)) continue;
    if ((o.canonical ?? '') !== (p.canonical ?? '')) push('regression', `${where} canonical`, short(o.canonical, ref), short(p.canonical, ref));
    for (const t of o.jsonLdTypes.filter((x) => !p.jsonLdTypes.includes(x))) push('regression', `${where} JSON-LD`, `${t} present`, `${t} gone`);
    if (o.organization && !p.organization) push('regression', `${where} Organization`, o.organization, '(none)');
    if (o.wordCount >= 20 && p.wordCount < o.wordCount * 0.5) push('regression', `${where} main text`, `${o.wordCount} words`, `${p.wordCount} words`);
    if ((o.title ?? '') !== (p.title ?? '')) push('change', `${where} title`, o.title ?? '(none)', p.title ?? '(none)');
  }

  if (before.botProbe && after.botProbe) {
    const ctrl = after.botProbe.find((b) => b.purpose === 'control');
    for (const b of after.botProbe) {
      const o = before.botProbe.find((x) => x.token === b.token);
      if (!o || o.verdict === b.verdict || b.purpose === 'control') continue;
      const worse = o.verdict === 'same' && ['blocked', 'challenged', 'different', 'no-response'].includes(b.verdict);
      push(worse && ctrl?.verdict === 'same' ? 'regression' : worse ? 'change' : b.verdict === 'same' ? 'improvement' : 'change', `Probe as ${b.token}`, o.verdict, `${b.verdict}${b.status ? ` (HTTP ${b.status})` : ''}`);
    }
  }
  return out;
}

export type GuardResult = { exitCode: number; snapshot: GuardSnapshot; checks: GuardCheck[]; changes: GuardChange[] | null; baselineSaved: string | null };

const pad = (s: string, n: number) => (s.length >= n ? s : s + ' '.repeat(n - s.length));

export function formatGuard(r: GuardResult): string {
  const lines: string[] = [`shubi guard: ${r.snapshot.home}  (${r.snapshot.checkedAt.slice(0, 16).replace('T', ' ')} UTC)`, ''];
  const w = Math.min(44, Math.max(...r.checks.map((c) => c.check.length)));
  for (const c of r.checks) lines.push(`${pad(c.status, 5)} ${pad(c.check, w)}  ${c.detail}`);
  if (r.changes) {
    lines.push('', 'Since the baseline:');
    if (!r.changes.length) lines.push('  nothing changed');
    const label = { regression: 'REGRESSION', change: 'changed', improvement: 'improved' } as const;
    for (const c of r.changes) lines.push(`  ${pad(label[c.kind], 10)} ${c.what}: ${c.before} → ${c.after}`);
  }
  const fails = r.checks.filter((c) => c.status === 'FAIL').length;
  const warns = r.checks.filter((c) => c.status === 'WARN').length;
  const regressions = r.changes?.filter((c) => c.kind === 'regression').length ?? 0;
  lines.push('', `${r.exitCode ? 'FAIL' : 'PASS'}: ${fails} failed, ${warns} warnings${r.changes ? `, ${regressions} regressions since the baseline` : ''}.`);
  if (regressions && r.changes?.some((c) => c.kind === 'regression')) lines.push('If a change was intended, save a new baseline with --save-baseline.');
  if (r.baselineSaved) lines.push(`Baseline saved to ${r.baselineSaved}`);
  return `${lines.join('\n')}\n`;
}

export const GUARD_HELP = `shubi guard <url> [options]: fast AI-access regression check for CI and cron

Reads robots.txt, llms.txt and a few key pages (no crawl) and checks that AI search
crawlers are allowed, key pages answer 200, are indexable and keep their canonical,
structured data and text. Exit code 1 when something blocks AI assistants, or with
--baseline when anything regressed since the baseline.

Options:
  --baseline <file.json>       Compare with a saved snapshot and fail on regressions
  --save-baseline <file.json>  Save this run as the snapshot to compare with later
  --pages <n | list>           n key pages in all, homepage included (default ${DEFAULT_PAGES}, taken
                               from the baseline or the sitemap), or a comma-separated
                               list of paths or URLs to check besides the homepage
  --probe-bots                 Also request the homepage as AI crawlers to find firewall
                               blocks. Only on sites you own or may test
  --json                       Print machine-readable JSON instead of the table
  --ignore-robots              Read key pages robots.txt disallows (sites you own)
  --user-agent <text>          Send a different User-Agent
  --timeout <ms>               Per-request time limit (default 15000)
`;

/** CLI entry: returns the process exit code. `print` receives stdout text. */
export async function runGuard(args: string[], print: (text: string) => void = (t) => process.stdout.write(t)): Promise<number> {
  let url: string | null = null;
  let baselineFile: string | null = null;
  let saveFile: string | null = null;
  let json = false;
  const opts: Partial<GuardOptions> = {};
  const fail = (m: string): number => {
    console.error(`Error: ${m}`);
    return 2;
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const value = (): string | null => args[++i] ?? null;
    if (a === '-h' || a === '--help') {
      print(GUARD_HELP);
      return 0;
    } else if (a === '--baseline') baselineFile = value() ?? '';
    else if (a === '--save-baseline') saveFile = value() ?? '';
    else if (a === '--json') json = true;
    else if (a === '--probe-bots') opts.probeBots = true;
    else if (a === '--ignore-robots') opts.obeyRobots = false;
    else if (a === '--allow-private') opts.allowPrivate = true; // hidden: localhost and staging, as the main command
    else if (a === '--user-agent') opts.userAgent = value() ?? '';
    else if (a === '--timeout') {
      const n = Number(value());
      if (!Number.isInteger(n) || n < 1000 || n > 120_000) return fail('--timeout must be a whole number of milliseconds from 1000 to 120000');
      opts.timeoutMs = n;
    } else if (a === '--pages') {
      const v = value();
      if (!v) return fail('--pages needs a number or a list');
      if (/^\d+$/.test(v)) {
        const n = Number(v);
        if (n < 1 || n > MAX_PAGES) return fail(`--pages must be from 1 to ${MAX_PAGES}`);
        opts.pageCount = n;
      } else opts.pages = v.split(',').map((s) => s.trim()).filter(Boolean);
    } else if (a.startsWith('-')) return fail(`unknown option ${a}`);
    else if (url === null) url = a;
    else return fail(`unexpected argument ${a}`);
  }
  if (!url) return fail('give the site address, for example: shubi guard https://example.com');
  if (baselineFile === '' || saveFile === '') return fail('--baseline and --save-baseline need a file name');
  if (opts.userAgent === '') return fail('--user-agent needs a value');

  let baseline: GuardSnapshot | null = null;
  if (baselineFile) {
    try {
      baseline = JSON.parse(readFileSync(baselineFile, 'utf8')) as GuardSnapshot;
    } catch (e) {
      return fail(`cannot read the baseline ${baselineFile}: ${(e as Error).message}`);
    }
    if (baseline?.tool !== 'shubi guard' || !Array.isArray(baseline.pages)) return fail(`${baselineFile} is not a shubi guard baseline`);
    // Same pages as last time, unless others were asked for.
    if (!opts.pages && opts.pageCount === undefined) opts.pages = baseline.pages.slice(1).map((p) => p.url);
  }

  let snapshot: GuardSnapshot;
  try {
    snapshot = await takeSnapshot(/^https?:\/\//i.test(url) ? url : `https://${url}`, opts);
  } catch (e) {
    return fail((e as Error).message);
  }
  const checks = evaluate(snapshot);
  const changes = baseline ? diffSnapshots(baseline, snapshot) : null;
  const critical = checks.some((c) => c.status === 'FAIL');
  const regressed = Boolean(changes?.some((c) => c.kind === 'regression'));
  const exitCode = critical || regressed ? 1 : 0;
  if (saveFile) writeFileSync(saveFile, `${JSON.stringify(snapshot, null, 2)}\n`);
  const result: GuardResult = { exitCode, snapshot, checks, changes, baselineSaved: saveFile };
  print(json ? `${JSON.stringify({ ok: exitCode === 0, ...result }, null, 2)}\n` : formatGuard(result));
  return exitCode;
}
