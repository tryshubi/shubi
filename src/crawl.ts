// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Shubi (https://tryshubi.com). Part of shubi: https://github.com/tryshubi/shubi
// Keep this notice and the attributions listed in NOTICE (AGPL-3.0 section 7 terms).
import net from 'node:net';
import tls from 'node:tls';
import { FetchError, checkedLookup, safeFetch, bodyText } from './net/fetch.ts';
import { isPublicAddress } from './net/ip.ts';
import type { FetchOptions, FetchResult } from './net/fetch.ts';
import { normalizeTarget } from './net/url.ts';
import { isAllowed, parseRobots, robotsPath } from './robots.ts';
import type { Robots } from './robots.ts';
import { parseSitemap, sitemapText } from './sitemap.ts';
import { BROWSER_CONTROL_UA, BOTS, probeBots } from './bots.ts';
import { extractAuditPage } from './extract.ts';
import { detectProtection, probeVerdict, robotsMarkers } from './firewall.ts';
import type { ProbeVerdict } from './firewall.ts';
import { findChrome, renderHtml } from './render.ts';
import type { Store, UrlKind, UrlRow } from './store.ts';

// Full-site crawl. Breadth first from the homepage, then the sitemap URLs nothing
// linked to, then the images, scripts, stylesheets and outside links the pages use.
// State lives in the SQLite store, so a stopped crawl continues where it left off.

export const AUDIT_VERSION = '0.1.0';
/** Name matched against robots.txt rules. */
export const UA_TOKEN = 'shubi';
export const DEFAULT_UA = `Mozilla/5.0 (compatible; ${UA_TOKEN}/${AUDIT_VERSION}; +https://github.com/tryshubi/shubi)`;

export type CrawlOptions = {
  maxPages: number;
  maxDepth: number;
  concurrency: number;
  /** Minimum gap between any two request starts. */
  delayMs: number;
  checkExternal: boolean;
  maxExternal: number;
  maxResources: number;
  userAgent: string;
  obeyRobots: boolean;
  allowPrivate: boolean;
  exclude: RegExp | null;
  /** Open every page in local Chrome and audit the DOM after its scripts ran. */
  render: boolean;
  /** Also request the homepage under AI crawler user agents, to find firewall blocks. Only for sites whose owner agreed. */
  probeBots: boolean;
  onProgress?: (p: CrawlProgress) => void;
};

/**
 * Crawl progress. `phase` is the human label; the optional fields came later and are for live displays:
 * `stage` names the step, `errors` counts URLs of this step that failed (4xx, 5xx, no answer),
 * `remaining` is how many more this step may still visit (the page limit, or the resource and link caps).
 */
export type CrawlProgress = {
  phase: string; done: number; queued: number; url: string;
  stage?: 'start' | 'pages' | 'resources' | 'external'; errors?: number; remaining?: number;
};

/** What the homepage checks need from the origin root, when it is not a crawled page. */
export type RootPage = {
  url: string; finalUrl: string | null; status: number | null; error: string | null;
  title: string | null; jsonLdTypes: string | null; ogSiteName: string | null; orgName: string | null; orgSameAs: number | null;
  /** Internal links on the root page: path plus anchor text. */
  links: { url: string; anchor: string | null }[];
};

/** Status codes that mean an outside site refused the crawler rather than that the link is broken. */
export const REFUSED_STATUSES = [401, 403, 429, 999, 520, 521, 522, 523, 525, 526, 530];

/** Two-level public suffixes under which the registrable domain has three labels. A short list, not the full public suffix list. */
const TWO_LEVEL_SUFFIXES = new Set(['co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'com.my', 'net.my', 'org.my', 'edu.my', 'gov.my', 'com.sg', 'net.sg', 'org.sg', 'edu.sg', 'gov.sg', 'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au', 'co.nz', 'org.nz', 'co.jp', 'or.jp', 'ne.jp', 'co.kr', 'co.in', 'net.in', 'org.in', 'co.id', 'or.id', 'com.ph', 'com.vn', 'co.th', 'in.th', 'com.hk', 'com.tw', 'com.cn', 'com.br', 'com.mx', 'com.ar', 'co.za', 'com.tr', 'co.il', 'com.bd', 'com.pk']);

/** Whether a host is a registrable domain or its www name, the only hosts whose www twin is worth testing. */
export function wwwTwinApplies(hostname: string): boolean {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(hostname) || hostname.includes(':')) return false;
  const labels = hostname.toLowerCase().replace(/^www\./, '').split('.');
  if (labels.length === 2) return true;
  return labels.length === 3 && TWO_LEVEL_SUFFIXES.has(labels.slice(1).join('.'));
}

/** Errors from a certificate chain the server sent incomplete. Browsers usually complete it themselves. */
const TLS_CHAIN = /unable to verify the first certificate|unable to get (local )?issuer certificate|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT/i;

export const DEFAULT_OPTIONS: CrawlOptions = {
  maxPages: 2000, maxDepth: 25, concurrency: 4, delayMs: 150, checkExternal: true, maxExternal: 2000, maxResources: 3000,
  userAgent: DEFAULT_UA, obeyRobots: true, allowPrivate: false, exclude: null, render: false, probeBots: false,
};

export type SiteInfo = {
  target: string;
  home: string;
  host: string;
  startedAt: string;
  finishedAt: string | null;
  options: Omit<CrawlOptions, 'exclude' | 'onProgress'> & { exclude: string | null };
  robots: {
    url: string; status: number | null; found: boolean; sitemaps: string[]; unknownLines: number;
    /** What robots.txt says to each known crawler about the homepage. */
    bots: { token: string; vendor: string; purpose: 'search' | 'user-fetch' | 'training'; allowed: boolean }[];
    cloudflareManaged: boolean; contentSignals: string[];
    /** robots.txt answered with a server error or not at all. Crawlers then treat the whole site as disallowed (RFC 9309). */
    unreachable?: boolean;
  };
  /** Things about this crawl the reader should know, such as why few pages were read. */
  notes?: string[];
  /** Firewall, CDN or bot-protection vendors seen in the homepage response. */
  protection: string[];
  /** Result of the opt-in AI crawler probe. Null when it was not run. */
  botProbe: { token: string; vendor: string; purpose: string; status: number | null; verdict: ProbeVerdict | 'skipped'; signals: string[] }[] | null;
  sitemaps: { url: string; status: number | null; type: string; urls: number; bytes: number; error: string | null }[];
  sitemapUrlTotal: number;
  /** Addresses tried for a sitemap when robots.txt named none. */
  sitemapTried?: string[];
  /** More sitemap URLs were listed than were stored, so "missing from the sitemap" cannot be judged. */
  sitemapCapped?: boolean;
  /**
   * The site's homepage (the origin root, after redirects and a meta refresh) when the crawl started elsewhere,
   * for example at /news/. Site-wide homepage checks read it. Null or absent when the start page is the homepage.
   */
  root?: RootPage | null;
  httpVariant: { url: string; status: number | null; finalUrl: string | null; redirectsToHttps: boolean; error: string | null } | null;
  wwwVariant: { url: string; status: number | null; finalUrl: string | null; sameSite: boolean; error: string | null } | null;
  certificate: { validTo: string; daysLeft: number; protocol: string | null; authorized: boolean; error: string | null } | null;
  hsts: boolean;
  llms: { status: number | null; found: boolean };
  stoppedAtLimit: boolean;
};

const FILE_EXT = /\.(pdf|zip|rar|7z|gz|tar|docx?|xlsx?|pptx?|csv|mp4|mp3|mov|avi|webm|wav|exe|dmg|apk|ics|xml|json|txt|rss|atom)$/i;
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|avif|svg|ico|bmp|tiff?)$/i;
/** Usual sitemap addresses, tried in order when robots.txt names none. */
export const SITEMAP_CANDIDATES = ['/sitemap.xml', '/sitemap_index.xml', '/sitemap-index.xml', '/wp-sitemap.xml'];
const KNOWN_ROBOTS_LINE = /^(user-agent|allow|disallow|sitemap|crawl-delay|host|clean-param|request-rate|visit-time|noindex|content-signal)\s*:/i;

const stripWww = (host: string): string => host.replace(/^www\./i, '').toLowerCase();

/** A URL on this machine, a private network or a port other than 80 and 443: never contacted for an outside link. */
function privateTarget(url: URL): boolean {
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (url.port && !((url.protocol === 'http:' && url.port === '80') || (url.protocol === 'https:' && url.port === '443'))) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true;
  return net.isIP(host) !== 0 && !isPublicAddress(host);
}

function kindOfLink(url: string): UrlKind {
  const path = new URL(url).pathname;
  if (IMAGE_EXT.test(path)) return 'image';
  if (FILE_EXT.test(path)) return 'file';
  return 'page';
}

/** Robots used when robots.txt could not be read because of a server error or no answer. */
const DISALLOW_ALL = 'User-agent: *\nDisallow: /\n';
const ROBOTS_UNREACHABLE_NOTE = 'robots.txt could not be read (server error or no answer). Crawlers that follow the robots.txt standard then treat the whole site as off limits, so this crawl read no pages it was not allowed to. Fix robots.txt, or run again with --ignore-robots on a site you may test.';
/** Child sitemaps an index may add to the reading list. */
const MAX_CHILD_SITEMAPS = 1000;

/** The TLS certificate the site presents. Connects only to addresses the fetcher would allow, so DNS cannot redirect it inward. */
export function certificateOf(hostname: string, allowPrivate = false, port = 443): Promise<SiteInfo['certificate']> {
  const host = hostname.replace(/^\[|\]$/g, '');
  const policy = allowPrivate ? () => true : isPublicAddress;
  // tls.connect does not call the lookup for IP literals, so check them here.
  if (net.isIP(host) !== 0 && !policy(host)) return Promise.resolve(null);
  return new Promise((resolve) => {
    const socket = tls.connect({ host, port, servername: net.isIP(host) ? undefined : host, lookup: checkedLookup(policy, `https://${hostname}/`), rejectUnauthorized: false, timeout: 10_000 }, () => {
      const cert = socket.getPeerCertificate();
      const validTo = cert?.valid_to ? new Date(cert.valid_to) : null;
      const out = validTo
        ? { validTo: validTo.toISOString(), daysLeft: Math.floor((validTo.getTime() - Date.now()) / 86_400_000), protocol: socket.getProtocol(), authorized: socket.authorized, error: socket.authorized ? null : String(socket.authorizationError ?? 'not trusted') }
        : null;
      socket.destroy();
      resolve(out);
    });
    socket.on('error', () => resolve(null));
    socket.on('timeout', () => {
      socket.destroy();
      resolve(null);
    });
  });
}

export async function crawl(targetInput: string, store: Store, optionsIn: Partial<CrawlOptions> = {}): Promise<SiteInfo> {
  const opts: CrawlOptions = { ...DEFAULT_OPTIONS, ...optionsIn };
  const fetchBase: FetchOptions = { userAgent: opts.userAgent, allowPrivate: opts.allowPrivate, allowAnyPort: opts.allowPrivate, timeoutMs: 20_000, maxRedirects: 10 };

  // One request start per delayMs across all workers.
  let nextSlot = 0;
  const politely = async <T>(fn: () => Promise<T>): Promise<T> => {
    const now = Date.now();
    const at = Math.max(now, nextSlot);
    nextSlot = at + opts.delayMs;
    if (at > now) await new Promise((r) => setTimeout(r, at - now));
    return fn();
  };
  type Got = { result: FetchResult | null; error: FetchError | null };
  const get = async (url: string, maxBytes: number, extra: { retry5xx?: boolean; method?: 'GET' | 'HEAD'; range?: string } = {}): Promise<Got> => {
    let error: FetchError | null = null;
    let last: FetchResult | null = null;
    // One slow or dropped answer should not be reported as a broken page: try again once.
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, 2000));
      try {
        last = await politely(() => safeFetch(url, { ...fetchBase, maxBytes, method: extra.method, range: extra.range }));
        error = null;
        if (extra.retry5xx && last.status >= 500 && last.status <= 599 && !attempt) continue;
        return { result: last, error: null };
      } catch (e) {
        error = e instanceof FetchError ? e : new FetchError('NETWORK', url, (e as Error).message);
        if (error.code !== 'TIMEOUT' && error.code !== 'NETWORK') break;
      }
    }
    // A second 5xx, or a failure on the retry after a 5xx, reports the 5xx.
    return last ? { result: last, error: null } : { result: null, error };
  };
  /** Status and headers of a download without reading it: HEAD, or the first byte when the server refuses HEAD. */
  const probeFile = async (url: string): Promise<Got> => {
    const head = await get(url, 0, { method: 'HEAD' });
    if (head.result && head.result.status !== 405 && head.result.status !== 501) return head;
    return get(url, 1, { range: 'bytes=0-0' });
  };
  /** Fetches a page and, when it is HTML whose meta refresh sends visitors on within 5 seconds to the same site, the page it leads to. */
  const followRefresh = async (first: FetchResult, sameSite: (url: string) => boolean): Promise<FetchResult> => {
    let current = first;
    for (let hop = 0; hop < 3; hop++) {
      if (current.status !== 200 || !(current.headers['content-type'] ?? '').toLowerCase().includes('html')) break;
      const p = extractAuditPage(bodyText(current), current.finalUrl);
      if (!p.metaRefreshUrl || (p.metaRefreshDelay ?? 0) > 5 || !sameSite(p.metaRefreshUrl)) break;
      const next = await get(p.metaRefreshUrl, 3_000_000);
      if (!next.result) break;
      current = next.result;
    }
    return current;
  };

  // /cdn-cgi/ is Cloudflare's own plumbing (email protection, challenges). Its links are rewritten in the browser and are not site pages.
  const excludedUrl = (url: string): boolean => Boolean(opts.exclude?.test(url)) || url.length > 2000 || new URL(url).pathname.startsWith('/cdn-cgi/');

  let site = store.getMeta<SiteInfo>('site');
  let robots: Robots | null = null;

  if (!site) {
    const target = normalizeTarget(targetInput, { allowPrivate: opts.allowPrivate });
    opts.onProgress?.({ phase: 'Reading the homepage, robots.txt and sitemaps', done: 0, queued: 0, url: target.href, stage: 'start' });
    const first = await get(target.href, 3_000_000);
    if (!first.result) throw new Error(`The site did not answer: ${first.error?.message ?? 'unknown error'}`);
    // Where the start address lands after server redirects: the first page crawled.
    const landing = new URL(first.result.finalUrl);
    const sameSite = (url: string) => stripWww(new URL(url).hostname) === stripWww(landing.hostname);
    // A page that only forwards the visitor with a quick meta refresh is not the homepage: where it leads is.
    const homeResult = await followRefresh(first.result, sameSite);
    const home = new URL(homeResult.finalUrl);
    const origin = home.origin;

    site = {
      target: target.href, home: home.href, host: home.hostname, startedAt: new Date().toISOString(), finishedAt: null,
      options: { ...opts, exclude: opts.exclude?.source ?? null, onProgress: undefined } as SiteInfo['options'],
      robots: { url: `${origin}/robots.txt`, status: null, found: false, sitemaps: [], unknownLines: 0, bots: BOTS.map((b) => ({ token: b.token, vendor: b.vendor, purpose: b.purpose, allowed: true })), cloudflareManaged: false, contentSignals: [] },
      protection: detectProtection(first.result.status, first.result.headers, bodyText(first.result)).vendors, botProbe: null,
      sitemaps: [], sitemapUrlTotal: 0, httpVariant: null, wwwVariant: null, certificate: null,
      hsts: Boolean(first.result.headers['strict-transport-security']), llms: { status: null, found: false }, stoppedAtLimit: false,
    };

    const r = await get(site.robots.url, 500_000);
    site.robots.status = r.result?.status ?? null;
    // RFC 9309: a 4xx answer means no rules; a 5xx answer or none at all means the whole site is disallowed.
    // 429 Too Many Requests is a server-side refusal, treated like 5xx as Google does.
    if (!r.result || r.result.status >= 500 || r.result.status === 429) {
      site.robots.unreachable = true;
      site.notes = [...(site.notes ?? []), ROBOTS_UNREACHABLE_NOTE];
      store.setMeta('robotsUnreachable', true);
      robots = parseRobots(DISALLOW_ALL);
      if (opts.obeyRobots) console.error(`\n${ROBOTS_UNREACHABLE_NOTE}`);
    } else if (r.result.status === 200 && !/<html[\s>]/i.test(bodyText(r.result).slice(0, 2000))) {
      const text = bodyText(r.result);
      robots = parseRobots(text);
      site.robots.found = true;
      site.robots.sitemaps = robots.sitemaps;
      site.robots.unknownLines = text.split(/\r?\n/).map((l) => l.replace(/#.*/, '').trim()).filter((l) => l && !KNOWN_ROBOTS_LINE.test(l)).length;
      site.robots.bots = BOTS.map((b) => ({ token: b.token, vendor: b.vendor, purpose: b.purpose, allowed: isAllowed(robots!, b.token.toLowerCase(), robotsPath(home)).allowed }));
      Object.assign(site.robots, robotsMarkers(text));
      // Already capped by the fetch, so resume parses exactly what the first run did.
      store.setMeta('robotsText', text);
    }

    // Sitemaps: those named in robots.txt, otherwise the usual addresses, first one found. Index files are followed.
    const prefetched = new Map<string, Got>();
    let pending: string[];
    if (site.robots.sitemaps.length) pending = site.robots.sitemaps.slice(0, 20);
    else {
      const candidates = SITEMAP_CANDIDATES.map((p) => `${origin}${p}`);
      site.sitemapTried = [];
      pending = [candidates[0]];
      for (const candidate of candidates) {
        site.sitemapTried.push(candidate);
        const s = await get(candidate, 60_000_000);
        const text = s.result?.status === 200 ? sitemapText(s.result.body, 60_000_000) : null;
        if (text !== null && parseSitemap(text).type !== 'unknown') {
          prefetched.set(candidate, s);
          pending = [candidate];
          break;
        }
        // Only the usual address is reported when nothing is found; the others are listed as tried.
        if (candidate === candidates[0]) prefetched.set(candidate, s);
      }
    }
    const seen = new Set<string>();
    // The sitemap total is always counted; rows stop at a cap in proportion to the crawl, so a huge sitemap cannot fill the disk.
    const insertCap = Math.max(opts.maxPages * 5, 1000);
    let inserted = 0;
    let childSitemaps = 0;
    while (pending.length && site.sitemaps.length < 200) {
      const smUrl = pending.shift()!;
      if (seen.has(smUrl)) continue;
      seen.add(smUrl);
      const s = prefetched.get(smUrl) ?? (await get(smUrl, 60_000_000));
      prefetched.delete(smUrl);
      const entry = { url: smUrl, status: s.result?.status ?? null, type: 'unknown', urls: 0, bytes: s.result?.body.length ?? 0, error: (s.error?.code ?? null) as string | null };
      site.sitemaps.push(entry);
      if (s.result?.status !== 200) continue;
      const text = sitemapText(s.result.body, 60_000_000);
      if (text === null) {
        entry.error = 'UNREADABLE';
        continue;
      }
      const parsed = parseSitemap(text);
      entry.type = parsed.type;
      entry.urls = parsed.locs.length;
      if (parsed.type === 'index') {
        // One by one: spreading a list of 100k+ entries into push() overflows the call stack.
        for (const loc of parsed.locs) {
          if (childSitemaps >= MAX_CHILD_SITEMAPS) break;
          pending.push(loc);
          childSitemaps += 1;
        }
      } else if (parsed.type === 'urlset') {
        site.sitemapUrlTotal += parsed.locs.length;
        if (inserted + parsed.locs.length > insertCap) site.sitemapCapped = true;
        store.db.exec('begin');
        try {
          for (const loc of parsed.locs) {
            if (inserted >= insertCap) break;
            let u: URL;
            try {
              u = new URL(loc);
            } catch {
              continue;
            }
            u.hash = '';
            const internal = stripWww(u.hostname) === stripWww(site.host);
            const id = store.addUrl(u.href, internal ? kindOfLink(u.href) : 'page', internal, null, 'sitemap');
            inserted += 1;
            store.run('update urls set in_sitemap = 1 where id = ?', id);
            // Excluded addresses stay listed as in the sitemap but are not read.
            if (internal && excludedUrl(u.href)) store.run("update urls set state = 'skipped' where id = ? and state = 'queued'", id);
          }
          store.db.exec('commit');
        } catch (e) {
          store.db.exec('rollback');
          throw e;
        }
      }
    }

    // Does the plain http address send people to https? Does the www / non-www twin lead to the same site?
    if (home.protocol === 'https:') {
      const httpUrl = `http://${home.host}/`;
      const h = await get(httpUrl, 100_000);
      site.httpVariant = { url: httpUrl, status: h.result ? (h.result.redirects[0]?.status ?? h.result.status) : null, finalUrl: h.result?.finalUrl ?? null, redirectsToHttps: Boolean(h.result?.finalUrl.startsWith('https://')), error: h.error?.code ?? null };
      site.certificate = await certificateOf(home.hostname, opts.allowPrivate, opts.allowPrivate && home.port ? Number(home.port) : 443);
    }
    // Only a registrable domain (example.com, example.com.my) and its www name are expected to answer as twins.
    if (wwwTwinApplies(home.hostname)) {
      const twinHost = home.hostname.startsWith('www.') ? home.hostname.slice(4) : `www.${home.hostname}`;
      const twinUrl = `${home.protocol}//${twinHost}${home.port ? `:${home.port}` : ''}/`;
      const w = await get(twinUrl, 100_000);
      site.wwwVariant = { url: twinUrl, status: w.result ? (w.result.redirects[0]?.status ?? w.result.status) : null, finalUrl: w.result?.finalUrl ?? null, sameSite: w.result ? new URL(w.result.finalUrl).hostname === home.hostname : false, error: w.error?.code ?? null };
    }
    // Opt-in: ask for the homepage as each AI crawler would, and as a browser for comparison.
    if (opts.probeBots) {
      const textLength = (res: FetchResult) => (res.status === 200 && (res.headers['content-type'] ?? '').includes('html') ? extractAuditPage(bodyText(res), res.finalUrl).textLength : 0);
      const baseline = { status: homeResult.status, textLength: textLength(homeResult) };
      site.botProbe = [];
      for (const bot of [...probeBots.map((b) => ({ token: b.token, vendor: b.vendor, purpose: b.purpose as string, ua: b.probeUserAgent! })), { token: 'Browser', vendor: 'control', purpose: 'control', ua: BROWSER_CONTROL_UA }]) {
        const entry = { token: bot.token, vendor: bot.vendor, purpose: bot.purpose };
        // A crawler that robots.txt turns away would not make this request, so neither does the probe.
        if (bot.purpose !== 'control' && site.robots.bots.some((b) => b.token === bot.token && !b.allowed)) {
          site.botProbe.push({ ...entry, status: null, verdict: 'skipped', signals: [] });
          continue;
        }
        try {
          const res = await politely(() => safeFetch(home.href, { ...fetchBase, userAgent: bot.ua, maxBytes: 2_000_000 }));
          const protection = detectProtection(res.status, res.headers, bodyText(res));
          site.botProbe.push({ ...entry, status: res.status, verdict: probeVerdict(baseline, { status: res.status, textLength: textLength(res), challenge: protection.challenge }), signals: protection.challenge ? protection.signals : [] });
        } catch {
          site.botProbe.push({ ...entry, status: null, verdict: 'no-response', signals: [] });
        }
      }
    }
    const l = await get(`${origin}/llms.txt`, 200_000);
    site.llms = { status: l.result?.status ?? null, found: l.result?.status === 200 && !/<html[\s>]/i.test(bodyText(l.result).slice(0, 2000)) };

    // Started below the homepage (for example at /news/): the homepage checks still need the homepage itself.
    // It is read here and kept in the site record; the crawl itself still starts where it was asked to.
    if (home.pathname !== '/' || home.search) {
      const rootUrl = `${origin}/`;
      const r = await get(rootUrl, 3_000_000);
      const rootResult = r.result ? await followRefresh(r.result, sameSite) : null;
      if (!rootResult || rootResult.finalUrl !== home.href) {
        const root: RootPage = { url: rootUrl, finalUrl: rootResult?.finalUrl ?? null, status: rootResult?.status ?? null, error: r.error?.code ?? null, title: null, jsonLdTypes: null, ogSiteName: null, orgName: null, orgSameAs: null, links: [] };
        if (rootResult && rootResult.status === 200 && (rootResult.headers['content-type'] ?? '').toLowerCase().includes('html')) {
          const p = extractAuditPage(bodyText(rootResult), rootResult.finalUrl);
          Object.assign(root, {
            title: p.title, jsonLdTypes: p.jsonLdTypes.join(', ') || null, ogSiteName: p.ogSiteName, orgName: p.organization?.name ?? null, orgSameAs: p.organization ? p.organization.sameAs : null,
            links: p.links.filter((l) => sameSite(l.href)).slice(0, 1000).map((l) => ({ url: l.href, anchor: l.text || null })),
          });
        }
        site.root = root;
      }
    }

    if (target.href !== landing.href) {
      const fromId = store.addUrl(target.href, 'page', true, 0, 'seed');
      store.update(fromId, { state: 'done', status: first.result.redirects[0]?.status ?? null, final_url: landing.href, redirect_chain: JSON.stringify(first.result.redirects) });
      store.addLink(fromId, store.addUrl(landing.href, 'page', true, 0, 'seed'), 'redirect', null, false);
    } else store.addUrl(landing.href, 'page', true, 0, 'seed');
    // The page a meta refresh leads to is crawled as the homepage, at depth 0.
    if (home.href !== landing.href) store.addUrl(home.href, 'page', true, 0, 'seed');
    store.setMeta('site', site);
  } else {
    const text = store.getMeta<string>('robotsText');
    robots = text ? parseRobots(text) : null;
    // Resume treats an unreadable robots.txt the same way the first run did.
    if (store.getMeta<boolean>('robotsUnreachable')) {
      robots = parseRobots(DISALLOW_ALL);
      if (opts.obeyRobots) console.error(`\n${ROBOTS_UNREACHABLE_NOTE}`);
    }
  }

  const info = site;
  const isInternal = (url: string): boolean => stripWww(new URL(url).hostname) === stripWww(info.host);
  const excluded = excludedUrl;

  const chrome = opts.render ? findChrome() : null;
  if (opts.render && !chrome) throw new Error('--render needs Chrome, Chromium, Brave or Edge installed. Set SHUBI_CHROME to its path if it is somewhere unusual.');

  // Pages found only through the sitemap have no depth. Their distance from the nearest sitemap-only page is kept
  // in meta (one key per URL, so resume sees it) and bounded by maxDepth, so a link trap below an orphan ends too.
  const hopKey = (id: number) => `hop:${id}`;
  const hopsOf = (id: number): number => store.getMeta<number>(hopKey(id)) ?? 0;
  const setHops = (id: number, hops: number): void => {
    const known = store.getMeta<number>(hopKey(id));
    if (known === null || hops < known) store.setMeta(hopKey(id), hops);
  };

  /**
   * Records a fetched URL. Only a page of the audited site (`parse`) is read for its content, links and hreflang:
   * an outside page or a resource keeps its status and headers, so the crawl never wanders into other sites
   * and their problems are never reported as this site's.
   */
  const pagesDone = () => store.one<{ n: number }>("select count(*) as n from urls where internal = 1 and kind = 'page' and state in ('done', 'active')")!.n;

  const savePage = (row: { id: number; url: string; depth: number | null }, res: FetchResult, parse: boolean, rendered: string | null = null): void => {
    const type = (res.headers['content-type'] ?? '').toLowerCase();
    const isHtml = type.includes('html');
    const length = Number(res.headers['content-length']);
    const fields: Record<string, string | number | null> = {
      state: 'done', status: res.status, content_type: type.split(';')[0].trim() || null, bytes: res.body.length || (Number.isFinite(length) && length > 0 && res.status === 200 ? length : res.body.length), ms: res.ms,
      encoding: res.headers['content-encoding'] ?? null, cache_control: res.headers['cache-control'] ?? null, x_robots: res.headers['x-robots-tag']?.toLowerCase() ?? null, is_html: isHtml ? 1 : 0,
      truncated: res.truncated ? 1 : 0,
    };
    if (parse && isHtml && res.status === 200) {
      const html = bodyText(res);
      const raw = extractAuditPage(html, row.url);
      // With rendering on, the page is judged on what a browser ends up showing; the head tags that
      // only exist before scripts run are still compared through the raw word count.
      const p = rendered ? extractAuditPage(rendered, row.url) : raw;
      if (rendered) p.doctype = raw.doctype;
      // Pages found only in the sitemap have no known distance from the homepage, and neither do pages found through them.
      const next = row.depth === null ? null : row.depth + 1;
      const nextHops = row.depth === null ? hopsOf(row.id) + 1 : 0;
      Object.assign(fields, {
        title: p.title, title_count: p.titleCount, description: p.description, h1: p.h1[0] ?? null, h1_count: p.h1.length, h2_count: p.h2Count,
        canonical: p.canonicals[0] ?? null, canonical_count: new Set(p.canonicals).size, meta_robots: p.metaRobots, lang: p.lang, viewport: p.viewport,
        charset: p.charsetDeclared || /charset/i.test(type) ? 1 : 0, doctype: p.doctype ? 1 : 0, meta_refresh: p.metaRefresh, word_count: p.wordCount, text_len: p.textLength,
        content_hash: p.contentHash, frames: p.frames, insecure: p.insecureResources.length ? JSON.stringify(p.insecureResources.slice(0, 20)) : null, malformed_links: p.malformedLinks,
        jsonld_types: p.jsonLdTypes.join(', ') || null, jsonld_errors: p.jsonLdErrors, jsonld_problems: p.jsonLdProblems.join('; ') || null, simhash: p.simhash,
        raw_word_count: raw.wordCount, rendered: rendered ? 1 : 0, og_site_name: p.ogSiteName, is_article: p.isArticle ? 1 : 0, has_date: p.hasDate ? 1 : 0, has_author: p.hasAuthor ? 1 : 0,
        org_name: p.organization?.name ?? null, org_same_as: p.organization ? p.organization.sameAs : null, org_logo: p.organization ? (p.organization.logo ? 1 : 0) : null, open_graph: p.openGraph ? 1 : 0, semantic_tags: p.semanticTags,
        link_count: p.links.length, script_count: p.scripts.length, style_count: p.styles.length, img_no_alt: p.images.filter((i) => i.alt === null).length,
      });
      store.db.exec('begin');
      try {
        const followable = !/\bnofollow\b/.test(p.metaRobots ?? '');
        const linked = new Set<string>();
        const addLink = (href: string, type: string, text: string, nofollow: boolean) => {
          const internal = isInternal(href);
          // --exclude, /cdn-cgi/ and over-long addresses apply to outside links too.
          if (excluded(href)) return;
          const kind = internal ? kindOfLink(href) : 'page';
          const canQueue = internal ? followable && (next === null ? nextHops <= opts.maxDepth : next <= opts.maxDepth) : true;
          if (!canQueue && !store.one('select 1 from urls where url = ?', href)) return;
          const toId = store.addUrl(href, kind, internal, internal ? next : null, 'link');
          if (internal && next === null) setHops(toId, nextHops);
          store.addLink(row.id, toId, type, text || null, nofollow);
        };
        for (const link of p.links) {
          if (linked.has(`${link.href}\u0000${link.text}`)) continue;
          linked.add(`${link.href}\u0000${link.text}`);
          addLink(link.href, 'a', link.text, link.nofollow);
        }
        // A meta refresh sends visitors (and some crawlers) on to another page: that page is followed like a link.
        if (p.metaRefreshUrl) addLink(p.metaRefreshUrl, 'refresh', '', false);
        const once = (list: string[], kind: UrlKind, type: string) => {
          for (const u of new Set(list)) store.addLink(row.id, store.addUrl(u, kind, isInternal(u), null, 'resource'), type, null, false);
        };
        once(p.images.map((i) => i.src), 'image', 'img');
        once(p.scripts, 'script', 'script');
        once(p.styles, 'style', 'css');
        for (const h of p.hreflang) store.db.prepare('insert into hreflang (url_id, lang, href) values (?, ?, ?)').run(row.id, h.lang, h.href);
        store.db.exec('commit');
      } catch (e) {
        store.db.exec('rollback');
        throw e;
      }
    }
    store.update(row.id, fields);
  };

  const visit = async (row: { id: number; url: string; depth: number | null; kind: UrlKind; internal: number; source: string }, maxBytes: number): Promise<void> => {
    const u = new URL(row.url);
    // Outside links to this machine, a private network or an unusual port are not checked at all: a public scan never connects there.
    if (!row.internal && !opts.allowPrivate && privateTarget(u)) {
      store.update(row.id, { state: 'skipped' });
      return;
    }
    // Also covers sitemap URLs and queues saved by an earlier run, which never passed the link filter.
    if (row.internal && row.source !== 'resource' && row.source !== 'seed' && excluded(row.url)) {
      store.update(row.id, { state: 'skipped' });
      return;
    }
    if (opts.obeyRobots && robots && row.internal && !isAllowed(robots, UA_TOKEN.toLowerCase(), robotsPath(u)).allowed) {
      store.update(row.id, { state: 'skipped', robots_blocked: 1 });
      return;
    }
    // Downloads (archives, installers, media, documents) are checked by their headers only.
    const { result, error } = row.kind === 'file' ? await probeFile(row.url) : await get(row.url, maxBytes, { retry5xx: !row.internal });
    if (!result) {
      if (!row.internal && !opts.allowPrivate && (error!.code === 'BLOCKED_ADDRESS' || error!.code === 'BLOCKED_PORT')) store.update(row.id, { state: 'skipped' });
      else store.update(row.id, { state: 'done', error: error!.code === 'TLS' && TLS_CHAIN.test(error!.message) ? 'TLS_CHAIN' : error!.code });
      return;
    }
    const ownPage = row.kind === 'page' && row.internal === 1;
    const isPage = ownPage && result.status === 200 && (result.headers['content-type'] ?? '').toLowerCase().includes('html');
    const rendered = chrome && isPage ? await renderHtml(chrome, result.finalUrl, opts.userAgent) : null;
    if (!result.redirects.length) return savePage(row, result, ownPage, rendered);

    // A redirect: this URL keeps the redirect, the page it lands on gets the content.
    store.update(row.id, { state: 'done', status: result.redirects[0].status, final_url: result.finalUrl, redirect_chain: JSON.stringify(result.redirects), ms: result.ms });
    const internal = isInternal(result.finalUrl);
    const targetId = store.addUrl(result.finalUrl, row.kind, internal, row.depth, 'redirect');
    if (internal && row.depth === null && row.internal === 1) setHops(targetId, hopsOf(row.id));
    store.addLink(row.id, targetId, 'redirect', null, false);
    const target = store.one<UrlRow>('select * from urls where id = ?', targetId)!;
    if (target.state !== 'queued') return;
    if (target.kind === 'page' && target.internal === 1) {
      // A page of the site. An outside link or a resource is read only in its first few KB, so the page it lands on keeps
      // its queue place and is read in full later; so does one that would take the crawl past --max-pages.
      if (excluded(target.url)) store.update(targetId, { state: 'skipped' });
      else if (ownPage && !result.truncated && pagesDone() < opts.maxPages) savePage({ id: targetId, url: target.url, depth: target.depth }, result, true, rendered);
    } else if (target.kind !== 'page') savePage({ id: targetId, url: target.url, depth: target.depth }, result, false);
    else store.update(targetId, { state: 'done', status: result.status, content_type: (result.headers['content-type'] ?? '').split(';')[0] || null });
  };

  const pool = async (phase: string, next: (busy: boolean) => UrlRow | undefined, maxBytes: (row: UrlRow) => number, countWhere: string, stage: CrawlProgress['stage'], remaining: () => number): Promise<void> => {
    const active = new Set<number>();
    // Counting scans the table, so it runs at most once a second; progress in between reuses the last count.
    let counted = 0;
    let counts = { done: 0, queued: 0, errors: 0 };
    const worker = async (): Promise<void> => {
      for (;;) {
        const row = next(active.size > 0);
        if (!row) {
          if (active.size === 0) return;
          await new Promise((r) => setTimeout(r, 50));
          continue;
        }
        // Reserve the row so no other worker takes it; a crash leaves it marked and resume re-queues it.
        store.update(row.id, { state: 'active' });
        active.add(row.id);
        try {
          await visit(row, maxBytes(row));
        } catch (e) {
          store.update(row.id, { state: 'done', error: `INTERNAL: ${(e as Error).message.slice(0, 200)}` });
        } finally {
          active.delete(row.id);
        }
        if (!opts.onProgress) continue;
        if (Date.now() - counted >= 1000) {
          const c = store.one<{ done: number | null; queued: number | null; errors: number | null }>(`select sum(state in ('done','skipped')) as done, sum(state = 'queued') as queued, sum(state = 'done' and (error is not null or status >= 400)) as errors from urls where ${countWhere}`)!;
          counts = { done: c.done ?? 0, queued: c.queued ?? 0, errors: c.errors ?? 0 };
          counted = Date.now();
        }
        // Requests in flight are taken off the cap already but are not done yet: they still count towards the total.
        opts.onProgress({ phase, ...counts, url: row.url, stage, remaining: Math.max(0, remaining() + active.size) });
      }
    };
    await Promise.all(Array.from({ length: opts.concurrency }, worker));
  };

  store.run("update urls set state = 'queued' where state = 'active'");

  // 1. Pages, shallowest first. Sitemap URLs nothing links to have no depth and come last.
  await pool(
    'Crawling pages',
    (busy) => {
      if (pagesDone() >= opts.maxPages) return undefined;
      const linked = store.one<UrlRow>("select * from urls where state = 'queued' and internal = 1 and kind = 'page' and depth is not null order by depth, id limit 1");
      // Sitemap-only pages wait until every linked page is done, so a page that is linked gets its real depth first.
      return linked ?? (busy ? undefined : store.one<UrlRow>("select * from urls where state = 'queued' and internal = 1 and kind = 'page' order by id limit 1"));
    },
    () => 3_000_000,
    "internal = 1 and kind = 'page'",
    'pages',
    () => opts.maxPages - pagesDone(),
  );
  info.stoppedAtLimit = Boolean(store.one("select 1 from urls where state = 'queued' and internal = 1 and kind = 'page' limit 1"));

  // 2. Images, scripts, stylesheets and files on the site and elsewhere.
  // Resource and outside link checks grow with the crawl, so a small crawl stays small.
  const maxResources = Math.min(opts.maxResources, Math.max(opts.maxPages * 10, 100));
  const maxExternal = Math.min(opts.maxExternal, Math.max(opts.maxPages * 10, 100));
  let resources = 0;
  await pool(
    'Checking images, scripts and files',
    () => {
      if (resources >= maxResources) return undefined;
      // The site's own files first, and what pages need to display (images, scripts, styles) before downloads.
      const row = store.one<UrlRow>("select * from urls where state = 'queued' and kind != 'page' order by internal desc, kind = 'file', id limit 1");
      if (row) resources += 1;
      return row;
    },
    (row) => (row.kind === 'script' || row.kind === 'style' ? 600_000 : 4_000),
    "kind != 'page'",
    'resources',
    () => maxResources - resources,
  );

  // 3. Links that leave the site: only whether they still work.
  if (opts.checkExternal) {
    let external = 0;
    await pool(
      'Checking outside links',
      () => {
        if (external >= maxExternal) return undefined;
        const row = store.one<UrlRow>("select * from urls where state = 'queued' and internal = 0 and kind = 'page' order by id limit 1");
        if (row) external += 1;
        return row;
      },
      () => 4_000,
      "internal = 0 and kind = 'page'",
      'external',
      () => maxExternal - external,
    );
  }

  info.finishedAt = new Date().toISOString();
  store.setMeta('site', info);
  return info;
}
