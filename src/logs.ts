// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Shubi (https://tryshubi.com). Part of shubi: https://github.com/tryshubi/shubi
// Keep this notice and the attributions listed in NOTICE (AGPL-3.0 section 7 terms).
import { accessSync, closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, writeFileSync, createReadStream } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import zlib from 'node:zlib';
import type { Readable } from 'node:stream';
import { BOTS } from './bots.ts';
import type { BotPurpose } from './bots.ts';
import { DEFAULT_UA } from './crawl.ts';
import type { SiteInfo } from './crawl.ts';
import { safeFetch } from './net/fetch.ts';
import { expandIPv6 } from './net/ip.ts';
import { Store } from './store.ts';

// AI fetch ledger: server access logs joined to a saved crawl.
//
// The crawl says what the site serves. The logs say who actually came for it.
// A user agent is only a claim, so every hit from a crawler whose vendor
// publishes its IP ranges is checked against those ranges: a match is
// "verified", a miss is "spoofed". Crawlers without published ranges stay
// "unverified". When the range lists cannot be downloaded, hits are "not
// verified" and the report says so.
//
// Client IP addresses are used only in memory to decide that verdict. They are
// never written to the crawl file, the report or the CSV.

export type Verdict = 'verified' | 'spoofed' | 'unverified' | 'not-verified';

const VERDICT_LABEL: Record<Verdict, string> = {
  verified: 'verified',
  spoofed: 'spoofed',
  unverified: 'unverified (no published ranges)',
  'not-verified': 'not verified (ranges unavailable)',
};

// ---------------------------------------------------------------------------
// Published IP ranges

export type RangeSource = { id: string; vendor: string; url: string };

export const RANGE_SOURCES: RangeSource[] = [
  { id: 'openai-gptbot', vendor: 'OpenAI', url: 'https://openai.com/gptbot.json' },
  { id: 'openai-searchbot', vendor: 'OpenAI', url: 'https://openai.com/searchbot.json' },
  { id: 'openai-chatgpt-user', vendor: 'OpenAI', url: 'https://openai.com/chatgpt-user.json' },
  { id: 'perplexity-bot', vendor: 'Perplexity', url: 'https://www.perplexity.ai/perplexitybot.json' },
  { id: 'perplexity-user', vendor: 'Perplexity', url: 'https://www.perplexity.ai/perplexity-user.json' },
  { id: 'anthropic', vendor: 'Anthropic', url: 'https://claude.com/crawling/bots.json' },
  { id: 'google-googlebot', vendor: 'Google', url: 'https://developers.google.com/static/search/apis/ipranges/googlebot.json' },
  { id: 'google-special', vendor: 'Google', url: 'https://developers.google.com/static/search/apis/ipranges/special-crawlers.json' },
  { id: 'google-user-triggered', vendor: 'Google', url: 'https://developers.google.com/static/search/apis/ipranges/user-triggered-fetchers-google.json' },
  { id: 'bingbot', vendor: 'Microsoft', url: 'https://www.bing.com/toolbox/bingbot.json' },
];

/** Which range lists vouch for which crawler. Anthropic publishes one list for all its crawlers. */
const BOT_RANGES: Record<string, string[]> = {
  GPTBot: ['openai-gptbot'],
  'OAI-SearchBot': ['openai-searchbot'],
  'ChatGPT-User': ['openai-chatgpt-user'],
  PerplexityBot: ['perplexity-bot'],
  'Perplexity-User': ['perplexity-user'],
  ClaudeBot: ['anthropic'],
  'Claude-User': ['anthropic'],
  'Claude-SearchBot': ['anthropic'],
  // Googlebot proper is in the first list; the others cover Google crawlers that also say "Googlebot" in some variants.
  Googlebot: ['google-googlebot', 'google-special', 'google-user-triggered'],
  Bingbot: ['bingbot'],
};

export type Cidr = { v: 4; net: number; bits: number } | { v: 6; net: number[]; bits: number };
type Ip = { v: 4; n: number } | { v: 6; g: number[] };

function ipv4ToInt(s: string): number | null {
  const parts = s.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}

/** An address as written in a log: IPv4, IPv6, IPv4-mapped IPv6, with or without brackets or a port. */
export function parseIp(input: string): Ip | null {
  let s = input.trim();
  if (!s) return null;
  const bracket = /^\[([^\]]+)\](?::\d+)?$/.exec(s);
  if (bracket) s = bracket[1];
  if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(s)) s = s.slice(0, s.lastIndexOf(':'));
  if (s.includes('.') && !s.includes(':')) {
    const n = ipv4ToInt(s);
    return n === null ? null : { v: 4, n };
  }
  const g = expandIPv6(s);
  if (!g) return null;
  // IPv4-mapped (::ffff:a.b.c.d) is the IPv4 address.
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) return { v: 4, n: g[6] * 65536 + g[7] };
  return { v: 6, g };
}

export function parseCidr(input: string): Cidr | null {
  const [addr, bitsText, extra] = input.trim().split('/');
  if (extra !== undefined || !addr) return null;
  const ip = parseIp(addr);
  if (!ip) return null;
  const max = ip.v === 4 ? 32 : 128;
  const bits = bitsText === undefined ? max : /^\d{1,3}$/.test(bitsText) ? Number(bitsText) : -1;
  if (bits < 0 || bits > max) return null;
  return ip.v === 4 ? { v: 4, net: ip.n, bits } : { v: 6, net: ip.g, bits };
}

function inCidr(ip: Ip, c: Cidr): boolean {
  if (ip.v === 4 && c.v === 4) {
    if (c.bits === 0) return true;
    const mask = (0xffffffff << (32 - c.bits)) >>> 0;
    return ((ip.n & mask) >>> 0) === ((c.net & mask) >>> 0);
  }
  if (ip.v === 6 && c.v === 6) {
    let bits = c.bits;
    for (let i = 0; i < 8 && bits > 0; i++) {
      const take = Math.min(16, bits);
      const mask = (0xffff << (16 - take)) & 0xffff;
      if ((ip.g[i] & mask) !== (c.net[i] & mask)) return false;
      bits -= take;
    }
    return true;
  }
  return false;
}

/** True when the address is inside any of the ranges. */
export function ipInRanges(address: string, ranges: Cidr[]): boolean {
  const ip = parseIp(address);
  return ip !== null && ranges.some((c) => inCidr(ip, c));
}

/** Prefixes from one published list. All vendors use {"prefixes": [{"ipv4Prefix": ...} | {"ipv6Prefix": ...}]}. */
export function parseRangeJson(text: string): { prefixes: Cidr[]; created: string | null } | null {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object') return null;
  const obj = data as Record<string, unknown>;
  const list = Array.isArray(obj.prefixes) ? obj.prefixes : Array.isArray(data) ? (data as unknown[]) : [];
  const prefixes: Cidr[] = [];
  for (const item of list) {
    const values = typeof item === 'string' ? [item] : item && typeof item === 'object' ? Object.entries(item as Record<string, unknown>).filter(([k]) => /prefix|cidr|range/i.test(k)).map(([, v]) => v) : [];
    for (const v of values) {
      const c = typeof v === 'string' ? parseCidr(v) : null;
      if (c) prefixes.push(c);
    }
  }
  if (!prefixes.length) return null;
  return { prefixes, created: typeof obj.creationTime === 'string' ? obj.creationTime : null };
}

export type RangeStatus = { id: string; vendor: string; url: string; state: 'fresh' | 'cached' | 'stale' | 'unavailable'; fetchedAt: string | null; prefixes: number; error: string | null };
export type Ranges = { sets: Map<string, Cidr[]>; status: RangeStatus[] };

const DAY_MS = 86_400_000;

/** ~/.cache/shubi (or XDG_CACHE_HOME, or SHUBI_CACHE_DIR), else the system temp folder when that is not writable. */
export function cacheDir(): string {
  const wanted = process.env.SHUBI_CACHE_DIR || path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'shubi');
  for (const dir of [wanted, path.join(os.tmpdir(), 'shubi-cache')]) {
    try {
      mkdirSync(dir, { recursive: true });
      accessSync(dir, constants.W_OK);
      return dir;
    } catch {
      // try the next one
    }
  }
  return os.tmpdir();
}

/** Builds a range table from lists already in memory. For tests and for callers with their own copy. */
export function rangesFrom(lists: Record<string, string[]>): Ranges {
  const sets = new Map<string, Cidr[]>();
  const status: RangeStatus[] = [];
  for (const src of RANGE_SOURCES) {
    const list = lists[src.id];
    const prefixes = (list ?? []).map(parseCidr).filter((c): c is Cidr => c !== null);
    if (list) sets.set(src.id, prefixes);
    status.push({ ...src, state: list ? 'fresh' : 'unavailable', fetchedAt: null, prefixes: prefixes.length, error: list ? null : 'not supplied' });
  }
  return { sets, status };
}

/**
 * Downloads the vendor range lists, keeping a copy for 24 hours. A list that cannot be
 * downloaded falls back to an older copy; with no copy at all its crawlers are "not verified".
 * Never throws.
 */
export async function loadRanges(opts: { offline?: boolean; dir?: string; maxAgeMs?: number } = {}): Promise<Ranges> {
  const dir = path.join(opts.dir ?? cacheDir(), 'ip-ranges');
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    // reading still works without a cache
  }
  const maxAge = opts.maxAgeMs ?? DAY_MS;
  const sets = new Map<string, Cidr[]>();
  const status = await Promise.all(
    RANGE_SOURCES.map(async (src): Promise<RangeStatus> => {
      const file = path.join(dir, `${src.id}.json`);
      let cached: { prefixes: Cidr[]; at: Date } | null = null;
      try {
        const parsed = parseRangeJson(readFileSync(file, 'utf8'));
        if (parsed) cached = { prefixes: parsed.prefixes, at: statSync(file).mtime };
      } catch {
        // no copy yet
      }
      const done = (state: RangeStatus['state'], prefixes: Cidr[] | null, at: Date | null, error: string | null): RangeStatus => {
        if (prefixes) sets.set(src.id, prefixes);
        return { ...src, state, fetchedAt: at?.toISOString() ?? null, prefixes: prefixes?.length ?? 0, error };
      };
      if (cached && Date.now() - cached.at.getTime() < maxAge) return done('cached', cached.prefixes, cached.at, null);
      if (opts.offline) return cached ? done('stale', cached.prefixes, cached.at, 'offline') : done('unavailable', null, null, 'offline');
      let error: string;
      try {
        const res = await safeFetch(src.url, { userAgent: DEFAULT_UA, timeoutMs: 15_000, maxBytes: 5_000_000, maxRedirects: 5, accept: 'application/json' });
        const text = res.body.toString('utf8');
        const parsed = res.status === 200 ? parseRangeJson(text) : null;
        if (parsed) {
          try {
            writeFileSync(file, text);
          } catch {
            // cache is a convenience
          }
          return done('fresh', parsed.prefixes, new Date(), null);
        }
        error = res.status === 200 ? 'not a range list' : `HTTP ${res.status}`;
      } catch (e) {
        error = (e as Error).message;
      }
      return cached ? done('stale', cached.prefixes, cached.at, error) : done('unavailable', null, null, error);
    }),
  );
  return { sets, status };
}

// ---------------------------------------------------------------------------
// Crawlers seen in logs

export type LogBot = { token: string; vendor: string; purpose: BotPurpose; /** An AI product, as opposed to a classic search engine shown for context. */ ai: boolean; ranges: string[] | null; re: RegExp };

// Google-Extended and Applebot-Extended are robots.txt tokens only. They never appear in a User-Agent.
const ROBOTS_ONLY = new Set(['Google-Extended', 'Applebot-Extended']);
const CLASSIC_SEARCH = new Set(['Googlebot', 'Bingbot', 'Applebot']);

export const LOG_BOTS: LogBot[] = BOTS.filter((b) => !ROBOTS_ONLY.has(b.token))
  .map((b) => ({
    token: b.token, vendor: b.vendor, purpose: b.purpose, ai: !CLASSIC_SEARCH.has(b.token), ranges: BOT_RANGES[b.token] ?? null,
    re: new RegExp(`(?:^|[^a-z0-9-])${b.token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9])`, 'i'),
  }))
  // Longer names first, so a specific crawler wins over a shorter name inside it.
  .sort((a, b) => b.token.length - a.token.length);

export function botFor(userAgent: string | null): LogBot | null {
  if (!userAgent) return null;
  for (const b of LOG_BOTS) if (b.re.test(userAgent)) return b;
  return null;
}

/** Anything that announces itself as automated. Such hits are neither a known crawler nor a person. */
const GENERIC_BOT = /bot\b|bot\/|crawl|spider|slurp|fetch|scrape|curl\/|wget|python|java\/|go-http|okhttp|axios|node-fetch|headless|phantom|httpclient|libwww|monitor|uptime|preview/i;

export function verdictFor(bot: LogBot, address: string | null, ranges: Ranges): Verdict {
  if (!bot.ranges) return 'unverified';
  const sets = bot.ranges.map((id) => ranges.sets.get(id));
  const available = sets.filter((s): s is Cidr[] => s !== undefined);
  if (!available.length || !address) return 'not-verified';
  const ip = parseIp(address);
  if (!ip) return 'not-verified';
  if (available.some((list) => list.some((c) => inCidr(ip, c)))) return 'verified';
  // A miss only proves spoofing when every list for this crawler was checked.
  return available.length === sets.length ? 'spoofed' : 'not-verified';
}

// ---------------------------------------------------------------------------
// AI assistants as referrers

const AI_REFERRERS: [RegExp, string][] = [
  [/(^|\.)chatgpt\.com$|(^|\.)chat\.openai\.com$|(^|\.)openai\.com$/, 'ChatGPT'],
  [/(^|\.)perplexity\.ai$/, 'Perplexity'],
  [/(^|\.)claude\.ai$/, 'Claude'],
  [/(^|\.)gemini\.google\.com$|(^|\.)bard\.google\.com$/, 'Gemini'],
  [/(^|\.)copilot\.microsoft\.com$|(^|\.)copilot\.cloud\.microsoft$|(^|\.)edgeservices\.bing\.com$/, 'Copilot'],
  [/(^|\.)chat\.mistral\.ai$/, 'Mistral'],
  [/(^|\.)chat\.deepseek\.com$/, 'DeepSeek'],
  [/(^|\.)grok\.com$/, 'Grok'],
  [/(^|\.)meta\.ai$/, 'Meta AI'],
  [/(^|\.)you\.com$/, 'You.com'],
  [/(^|\.)phind\.com$/, 'Phind'],
  [/(^|\.)poe\.com$/, 'Poe'],
];

function aiSourceOfHost(host: string): string | null {
  const h = host.toLowerCase().replace(/\.$/, '');
  for (const [re, name] of AI_REFERRERS) if (re.test(h)) return name;
  return null;
}

/** The AI assistant a visit came from, by Referer or by utm_source. */
export function aiSource(referer: string | null, query: URLSearchParams | null): string | null {
  if (referer && referer !== '-') {
    try {
      const s = aiSourceOfHost(new URL(referer).hostname);
      if (s) return s;
    } catch {
      // not a URL
    }
  }
  const utm = query?.get('utm_source');
  if (utm) {
    const v = utm.toLowerCase().trim();
    const byHost = aiSourceOfHost(v.replace(/^https?:\/\//, '').split('/')[0]);
    if (byHost) return byHost;
    const byName: Record<string, string> = { chatgpt: 'ChatGPT', openai: 'ChatGPT', perplexity: 'Perplexity', claude: 'Claude', gemini: 'Gemini', copilot: 'Copilot' };
    if (byName[v]) return byName[v];
  }
  return null;
}

// ---------------------------------------------------------------------------
// Log lines

export type LogHit = { ip: string | null; time: number | null; method: string; target: string; status: number; referer: string | null; ua: string | null; host: string | null };

const MONTHS: Record<string, number> = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

/** 10/Oct/2000:13:55:36 -0700 */
function parseClfTime(s: string): number | null {
  const m = /^(\d{1,2})\/([A-Za-z]{3})\/(\d{4}):(\d{2}):(\d{2}):(\d{2})(?:\s+([+-])(\d{2}):?(\d{2}))?/.exec(s);
  if (!m) return null;
  const month = MONTHS[m[2].toLowerCase()];
  if (month === undefined) return null;
  const utc = Date.UTC(Number(m[3]), month, Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6]));
  const offset = m[7] ? (m[7] === '-' ? -1 : 1) * (Number(m[8]) * 60 + Number(m[9])) * 60_000 : 0;
  return utc - offset;
}

function parseAnyTime(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) {
    // Cloudflare can send unix seconds, milliseconds or nanoseconds.
    if (v > 1e17) return Math.floor(v / 1e6);
    if (v > 1e14) return Math.floor(v / 1e3);
    if (v > 1e11) return Math.floor(v);
    return Math.floor(v * 1000);
  }
  if (typeof v === 'string' && v.trim()) {
    const s = v.trim();
    if (/^\d+(\.\d+)?$/.test(s)) return parseAnyTime(Number(s));
    const clf = parseClfTime(s);
    if (clf !== null) return clf;
    const t = Date.parse(s);
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

const Q = '"((?:[^"\\\\]|\\\\.)*)"';
// ip ident user [time] "request" status bytes ["referer" "user agent"] ...anything after
const CLF = new RegExp(`^(\\S+) \\S+ \\S+ \\[([^\\]]+)\\] ${Q} (\\d{3}|-) (\\S+)(?: ${Q} ${Q})?`);
// Apache vhost_combined and nginx formats that put the host first.
const CLF_VHOST = new RegExp(`^(\\S+) (\\S+) \\S+ \\S+ \\[([^\\]]+)\\] ${Q} (\\d{3}|-) (\\S+)(?: ${Q} ${Q})?`);

const unescape = (s: string | undefined): string | null => {
  if (s === undefined || s === '' || s === '-') return null;
  return s.replace(/\\x([0-9a-fA-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16))).replace(/\\(["\\])/g, '$1');
};

function fromRequest(request: string): { method: string; target: string } | null {
  const parts = request.trim().split(/\s+/);
  if (parts.length < 2 || !/^[A-Z]+$/.test(parts[0])) return null;
  return { method: parts[0], target: parts[1] };
}

// JSON logs: field names differ by vendor (Cloudflare Logpush, Vercel log drains, Fastly, custom nginx
// json formats), so keys are matched loosely: lower case, letters and digits only, last path segment.
const KEYS = {
  ip: ['clientip', 'remoteaddr', 'remoteip', 'realip', 'clientaddress', 'clientaddr', 'sourceip', 'srcip', 'cip', 'cfconnectingip', 'xforwardedfor', 'httpxforwardedfor', 'forwardedfor', 'ipaddress', 'ip', 'remote'],
  uri: ['clientrequesturi', 'requesturi', 'requesturl', 'uri', 'url', 'path', 'clientrequestpath', 'requestpath', 'csuristem', 'pathname'],
  query: ['clientrequestquery', 'querystring', 'query', 'args', 'csuriquery', 'search'],
  method: ['clientrequestmethod', 'requestmethod', 'method', 'httpmethod', 'csmethod', 'verb'],
  request: ['request', 'requestline'],
  ua: ['clientrequestuseragent', 'useragent', 'httpuseragent', 'requestuseragent', 'ua', 'csuseragent', 'agent'],
  status: ['edgeresponsestatus', 'status', 'statuscode', 'responsestatus', 'httpstatus', 'responsestatuscode', 'scstatus', 'originresponsestatus'],
  time: ['edgestarttimestamp', 'timestamp', 'time', 'datetime', 'date', 'starttime', 'timelocal', 'timeiso8601', 'ts', 'requesttime', 'eventtime', 'edgeendtimestamp'],
  host: ['clientrequesthost', 'host', 'hostname', 'httphost', 'requesthost', 'domain', 'servername', 'vhost', 'cshost'],
  referer: ['clientrequestreferer', 'referer', 'referrer', 'httpreferer', 'httpreferrer', 'csreferer', 'requestreferer'],
};

const normKey = (k: string) => k.toLowerCase().replace(/[^a-z0-9]/g, '');

function flatten(value: unknown, out: Map<string, unknown>, depth = 0): void {
  if (!value || typeof value !== 'object' || Array.isArray(value) || depth > 4) return;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const key = normKey(k);
    if (v && typeof v === 'object' && !Array.isArray(v)) flatten(v, out, depth + 1);
    else if (!out.has(key)) out.set(key, v);
  }
}

function pick(fields: Map<string, unknown>, names: string[]): unknown {
  for (const n of names) {
    const v = fields.get(n);
    if (v === undefined || v === null || v === '' || v === '-') continue;
    return Array.isArray(v) ? v[0] : v;
  }
  return undefined;
}

function parseJsonLine(line: string): LogHit | null {
  let data: unknown;
  try {
    data = JSON.parse(line);
  } catch {
    return null;
  }
  const f = new Map<string, unknown>();
  flatten(data, f);
  if (!f.size) return null;
  const str = (v: unknown): string | null => (v === undefined || v === null ? null : String(v));
  let method = str(pick(f, KEYS.method))?.toUpperCase() ?? null;
  let target = str(pick(f, KEYS.uri));
  const request = str(pick(f, KEYS.request));
  if ((!target || !method) && request) {
    const r = fromRequest(request);
    if (r) {
      target ??= r.target;
      method ??= r.method;
    } else if (!target && request.startsWith('/')) target = request;
  }
  if (!target) return null;
  const query = str(pick(f, KEYS.query));
  if (query && !target.includes('?')) target = `${target}${query.startsWith('?') ? '' : '?'}${query}`;
  const ip = str(pick(f, KEYS.ip))?.split(',')[0].trim() ?? null;
  const statusRaw = Number(pick(f, KEYS.status));
  return {
    ip, time: parseAnyTime(pick(f, KEYS.time)), method: method ?? 'GET', target, status: Number.isInteger(statusRaw) && statusRaw > 0 ? statusRaw : 0,
    referer: str(pick(f, KEYS.referer)), ua: str(pick(f, KEYS.ua)), host: str(pick(f, KEYS.host))?.toLowerCase().replace(/:\d+$/, '') ?? null,
  };
}

/** One access log line: nginx or Apache combined, common, vhost-prefixed, or a JSON object. Null when it is none of those. */
export function parseLogLine(line: string): LogHit | null {
  const text = line.trim();
  if (!text) return null;
  if (text.startsWith('{')) return parseJsonLine(text);
  let host: string | null = null;
  const m = CLF.exec(text);
  let groups: (string | undefined)[] | null = m ? [m[1], m[2], m[3], m[4], m[5], m[6], m[7]] : null;
  if (!groups) {
    const v = CLF_VHOST.exec(text);
    if (!v) return null;
    host = v[1].toLowerCase().replace(/:\d+$/, '');
    groups = [v[2], v[3], v[4], v[5], v[6], v[7], v[8]];
  }
  const [ip, time, request, status, , referer, ua] = groups;
  const r = fromRequest(unescape(request) ?? '');
  if (!r) return null;
  return { ip: ip && ip !== '-' ? ip : null, time: time ? parseClfTime(time) : null, method: r.method, target: r.target, status: status === '-' ? 0 : Number(status), referer: unescape(referer), ua: unescape(ua), host };
}

// ---------------------------------------------------------------------------
// Reading files

/** Expands file arguments: plain files, folders (their files), and * ? patterns in the file name when the shell did not expand them. */
export function expandInputs(inputs: string[]): { files: string[]; missing: string[] } {
  const files: string[] = [];
  const missing: string[] = [];
  for (const input of inputs) {
    if (existsSync(input)) {
      if (statSync(input).isDirectory()) {
        for (const name of readdirSync(input).sort()) {
          const full = path.join(input, name);
          if (!name.startsWith('.') && statSync(full).isFile()) files.push(full);
        }
      } else files.push(input);
      continue;
    }
    const base = path.basename(input);
    if (/[*?]/.test(base)) {
      const dir = path.dirname(input);
      const re = new RegExp(`^${base.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
      const found = existsSync(dir) ? readdirSync(dir).filter((n) => re.test(n)).sort().map((n) => path.join(dir, n)).filter((f) => statSync(f).isFile()) : [];
      if (found.length) files.push(...found);
      else missing.push(input);
    } else missing.push(input);
  }
  return { files: [...new Set(files)], missing };
}

function isGzip(file: string): boolean {
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(2);
    return readSync(fd, buf, 0, 2, 0) === 2 && buf[0] === 0x1f && buf[1] === 0x8b;
  } finally {
    closeSync(fd);
  }
}

function openLog(file: string): Readable {
  const raw = createReadStream(file);
  if (!isGzip(file)) return raw;
  const gunzip = zlib.createGunzip();
  raw.on('error', (e) => gunzip.destroy(e));
  return raw.pipe(gunzip);
}

// ---------------------------------------------------------------------------
// Ingest

const SCHEMA = `
create table if not exists ai_fetches (
  day text not null, url text not null, url_id integer, bot text not null, vendor text not null, purpose text not null, ai integer not null,
  verdict text not null, status integer not null, hits integer not null, first_at text, last_at text,
  primary key (day, url, bot, verdict, status)
) without rowid;
create index if not exists ai_fetches_url on ai_fetches (url_id);
create table if not exists ai_referrals (
  day text not null, url text not null, url_id integer, source text not null, visits integer not null,
  primary key (day, url, source)
) without rowid;
create table if not exists ai_citations (
  url text not null, url_id integer, bot text not null, source text not null, clicks integer not null, min_gap_s integer, first_at text, last_at text,
  primary key (url, bot, source)
) without rowid;
`;

export function ensureLogTables(store: Store): void {
  store.db.exec(SCHEMA);
}

export type LedgerMeta = {
  generatedAt: string;
  host: string;
  hosts: string[];
  files: { name: string; lines: number; error: string | null }[];
  lines: number;
  requests: number;
  unparsed: number;
  otherHost: number;
  otherMethod: number;
  botHits: number;
  humanHits: number;
  aiReferrals: number;
  from: string | null;
  to: string | null;
  ranges: RangeStatus[];
  /** Crawlers whose hits were nearly all outside their published ranges: the log probably records a proxy address. */
  proxySuspect: string[];
  appended: boolean;
};

export type IngestOptions = { ranges: Ranges; hosts?: string[]; append?: boolean; onProgress?: (file: string, lines: number) => void };

const TRACKING_PARAM = /^(utm_[a-z]+|gclid|fbclid|msclkid|mc_cid|mc_eid|_ga|ref_src)$/i;
const ASSET = /\.(css|js|mjs|map|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|eot|mp4|webm|mp3|json|xml|txt)$/i;
const CITATION_WINDOW_MS = 10 * 60_000;
const MAX_EVENTS = 2_000_000;
const FLUSH_AT = 200_000;
const stripWww = (h: string) => h.toLowerCase().replace(/^www\./, '');
const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());

export function siteOf(store: Store): SiteInfo {
  const site = store.getMeta<SiteInfo>('site');
  if (!site) throw new Error('this crawl file has no site record; was the crawl started?');
  return site;
}

/** Reads the log files and writes the aggregated ledger into the crawl file. */
export async function ingestLogs(store: Store, files: string[], opts: IngestOptions): Promise<LedgerMeta> {
  const site = siteOf(store);
  const origin = new URL(site.home).origin;
  const accept = new Set([stripWww(site.host), ...(opts.hosts ?? []).map(stripWww)]);
  ensureLogTables(store);
  if (!opts.append) store.db.exec('delete from ai_fetches; delete from ai_referrals; delete from ai_citations;');

  const urlIds = new Map<string, number>();
  for (const r of store.all<{ id: number; url: string }>('select id, url from urls where internal = 1')) urlIds.set(r.url, r.id);

  const meta: LedgerMeta = {
    generatedAt: new Date().toISOString(), host: site.host, hosts: [...accept], files: [], lines: 0, requests: 0, unparsed: 0, otherHost: 0, otherMethod: 0,
    botHits: 0, humanHits: 0, aiReferrals: 0, from: null, to: null, ranges: opts.ranges.status, proxySuspect: [], appended: Boolean(opts.append),
  };
  let minT = Infinity;
  let maxT = -Infinity;

  type Agg = { day: string; url: string; bot: LogBot; verdict: Verdict; status: number; hits: number; first: number | null; last: number | null };
  const fetches = new Map<string, Agg>();
  const referrals = new Map<string, { day: string; url: string; source: string; visits: number }>();
  const userFetches = new Map<string, { t: number; bot: string }[]>();
  const clicks = new Map<string, { t: number; source: string }[]>();
  let events = 0;
  const verdicts = new Map<string, Verdict>();
  const perBot = new Map<string, { spoofed: number; checked: number }>();

  const upsertFetch = store.db.prepare(`insert into ai_fetches (day, url, url_id, bot, vendor, purpose, ai, verdict, status, hits, first_at, last_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    on conflict (day, url, bot, verdict, status) do update set hits = hits + excluded.hits,
    first_at = case when first_at is null or excluded.first_at < first_at then excluded.first_at else first_at end,
    last_at = case when last_at is null or excluded.last_at > last_at then excluded.last_at else last_at end`);
  const flush = () => {
    store.db.exec('begin');
    try {
      for (const a of fetches.values()) upsertFetch.run(a.day, a.url, urlIds.get(a.url) ?? null, a.bot.token, a.bot.vendor, a.bot.purpose, a.bot.ai ? 1 : 0, a.verdict, a.status, a.hits, iso(a.first), iso(a.last));
      store.db.exec('commit');
    } catch (e) {
      store.db.exec('rollback');
      throw e;
    }
    fetches.clear();
  };

  const handle = (hit: LogHit) => {
    if (hit.method !== 'GET' && hit.method !== 'HEAD') {
      meta.otherMethod += 1;
      return;
    }
    let target: URL;
    try {
      target = new URL(hit.target, origin);
    } catch {
      meta.unparsed += 1;
      return;
    }
    // Absolute request targets (proxies) and host fields: only this site counts.
    const host = hit.host ?? (/^https?:\/\//i.test(hit.target) ? target.hostname : null);
    if (host && !accept.has(stripWww(host))) {
      meta.otherHost += 1;
      return;
    }
    meta.requests += 1;
    const query = new URLSearchParams(target.search);
    const joined = new URL(`${target.pathname}${target.search}`, origin);
    joined.hash = '';
    for (const k of [...joined.searchParams.keys()]) if (TRACKING_PARAM.test(k)) joined.searchParams.delete(k);
    const url = joined.href.replace(/\?$/, '');
    const t = hit.time;
    if (t !== null) {
      if (t < minT) minT = t;
      if (t > maxT) maxT = t;
    }
    const day = t === null ? 'unknown' : new Date(t).toISOString().slice(0, 10);

    const bot = botFor(hit.ua);
    if (bot) {
      meta.botHits += 1;
      const cacheKey = `${bot.token}|${hit.ip ?? ''}`;
      let verdict = verdicts.get(cacheKey);
      if (!verdict) {
        verdict = verdictFor(bot, hit.ip, opts.ranges);
        if (verdicts.size > 200_000) verdicts.clear();
        verdicts.set(cacheKey, verdict);
      }
      if (bot.ranges) {
        const c = perBot.get(bot.token) ?? { spoofed: 0, checked: 0 };
        if (verdict === 'verified' || verdict === 'spoofed') c.checked += 1;
        if (verdict === 'spoofed') c.spoofed += 1;
        perBot.set(bot.token, c);
      }
      const key = `${day}\t${url}\t${bot.token}\t${verdict}\t${hit.status}`;
      const a = fetches.get(key);
      if (a) {
        a.hits += 1;
        if (t !== null) {
          if (a.first === null || t < a.first) a.first = t;
          if (a.last === null || t > a.last) a.last = t;
        }
      } else fetches.set(key, { day, url, bot, verdict, status: hit.status, hits: 1, first: t, last: t });
      if (fetches.size >= FLUSH_AT) flush();
      if (bot.ai && bot.purpose === 'user-fetch' && verdict !== 'spoofed' && t !== null && events < MAX_EVENTS) {
        const list = userFetches.get(url) ?? [];
        list.push({ t, bot: bot.token });
        userFetches.set(url, list);
        events += 1;
      }
      return;
    }
    if (!hit.ua || GENERIC_BOT.test(hit.ua)) return;
    meta.humanHits += 1;
    if (ASSET.test(target.pathname)) return;
    const source = aiSource(hit.referer, query);
    if (!source) return;
    meta.aiReferrals += 1;
    const rk = `${day}\t${url}\t${source}`;
    const r = referrals.get(rk);
    if (r) r.visits += 1;
    else referrals.set(rk, { day, url, source, visits: 1 });
    if (t !== null && events < MAX_EVENTS) {
      const list = clicks.get(url) ?? [];
      list.push({ t, source });
      clicks.set(url, list);
      events += 1;
    }
  };

  for (const file of files) {
    const entry = { name: path.basename(file), lines: 0, error: null as string | null };
    meta.files.push(entry);
    try {
      const rl = readline.createInterface({ input: openLog(file), crlfDelay: Infinity });
      for await (const line of rl) {
        entry.lines += 1;
        meta.lines += 1;
        if (opts.onProgress && entry.lines % 100_000 === 0) opts.onProgress(file, entry.lines);
        const hit = parseLogLine(line);
        if (!hit) {
          if (line.trim()) meta.unparsed += 1;
          continue;
        }
        handle(hit);
      }
    } catch (e) {
      entry.error = (e as Error).message;
    }
  }
  flush();

  const upsertRef = store.db.prepare('insert into ai_referrals (day, url, url_id, source, visits) values (?, ?, ?, ?, ?) on conflict (day, url, source) do update set visits = visits + excluded.visits');
  const upsertCite = store.db.prepare(`insert into ai_citations (url, url_id, bot, source, clicks, min_gap_s, first_at, last_at) values (?, ?, ?, ?, ?, ?, ?, ?)
    on conflict (url, bot, source) do update set clicks = clicks + excluded.clicks, min_gap_s = min(coalesce(min_gap_s, excluded.min_gap_s), excluded.min_gap_s),
    first_at = min(first_at, excluded.first_at), last_at = max(last_at, excluded.last_at)`);
  store.db.exec('begin');
  try {
    for (const r of referrals.values()) upsertRef.run(r.day, r.url, urlIds.get(r.url) ?? null, r.source, r.visits);
    // A person arriving from an assistant soon after that assistant fetched the page on a user's behalf.
    for (const [url, list] of clicks) {
      const fetched = userFetches.get(url);
      if (!fetched) continue;
      fetched.sort((a, b) => a.t - b.t);
      const found = new Map<string, { bot: string; source: string; clicks: number; gap: number; first: number; last: number }>();
      for (const c of list) {
        // Latest assistant fetch at or before the click.
        let lo = 0;
        let hi = fetched.length - 1;
        let idx = -1;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          if (fetched[mid].t <= c.t) {
            idx = mid;
            lo = mid + 1;
          } else hi = mid - 1;
        }
        if (idx < 0 || c.t - fetched[idx].t > CITATION_WINDOW_MS) continue;
        const f = fetched[idx];
        const key = `${f.bot}\t${c.source}`;
        const gap = Math.round((c.t - f.t) / 1000);
        const g = found.get(key);
        if (g) {
          g.clicks += 1;
          g.gap = Math.min(g.gap, gap);
          g.first = Math.min(g.first, c.t);
          g.last = Math.max(g.last, c.t);
        } else found.set(key, { bot: f.bot, source: c.source, clicks: 1, gap, first: c.t, last: c.t });
      }
      for (const g of found.values()) upsertCite.run(url, urlIds.get(url) ?? null, g.bot, g.source, g.clicks, g.gap, iso(g.first), iso(g.last));
    }
    store.db.exec('commit');
  } catch (e) {
    store.db.exec('rollback');
    throw e;
  }

  meta.from = Number.isFinite(minT) ? iso(minT) : null;
  meta.to = Number.isFinite(maxT) ? iso(maxT) : null;
  meta.proxySuspect = [...perBot].filter(([, c]) => c.checked >= 20 && c.spoofed / c.checked > 0.9).map(([token]) => token);
  store.setMeta('aiLogs', meta);
  return meta;
}

// ---------------------------------------------------------------------------
// Findings

export type BotRow = { bot: string; vendor: string; purpose: string; ai: number; verified: number; spoofed: number; unverified: number; notVerified: number; urls: number; first: string | null; last: string | null; statusMix: string };
export type Findings = {
  meta: LedgerMeta;
  bots: BotRow[];
  /** Indexable pages no AI search or user crawler fetched in the log window. */
  invisible: { url: string; depth: number | null }[];
  indexable: number;
  /** True when "fetched" had to fall back to unverified claims because the range lists were not available. */
  invisibleByClaim: boolean;
  wasted: { url: string; reason: string; bots: string; hits: number }[];
  wastedTotals: { reason: string; hits: number; urls: number }[];
  blocked: { url: string; bot: string; status: number; hits: number }[];
  jsDependent: { url: string; bots: string; hits: number; raw: number | null; rendered: number | null }[] | null;
  citations: { url: string; bot: string; source: string; clicks: number; gap: number | null }[];
  referrals: { url: string; sources: string; visits: number; inCrawl: number }[];
  referralTotal: number;
};

const tableExists = (store: Store, name: string) => Boolean(store.one("select 1 from sqlite_master where type = 'table' and name = ?", name));
const columnsOf = (store: Store, table: string) => new Set(store.all<{ name: string }>(`select name from pragma_table_info('${table}')`).map((c) => c.name));

const NOINDEX = "(coalesce(u.meta_robots, '') like '%noindex%' or coalesce(u.meta_robots, '') like '%none%' or coalesce(u.x_robots, '') like '%noindex%')";
const NONCANONICAL = "(u.canonical is not null and rtrim(u.canonical, '/') != rtrim(u.url, '/'))";
// indexable is set by the analysis; a crawl that was never analysed gets the same rule here.
const INDEXABLE = `coalesce(u.indexable, case when ${NOINDEX} or ${NONCANONICAL} then 0 else 1 end) = 1`;
const HTML_OK = "u.internal = 1 and u.kind = 'page' and u.state = 'done' and u.is_html = 1 and u.status = 200";
// Fetches that count as real: verified, or not checkable because the range lists were missing.
const TRUSTED = "f.verdict != 'spoofed'";

export function ledgerFindings(store: Store): Findings | null {
  if (!tableExists(store, 'ai_fetches')) return null;
  const meta = store.getMeta<LedgerMeta>('aiLogs');
  if (!meta) return null;

  const bots = store.all<BotRow>(`select bot, vendor, purpose, ai,
      sum(case when verdict = 'verified' then hits else 0 end) as verified, sum(case when verdict = 'spoofed' then hits else 0 end) as spoofed,
      sum(case when verdict = 'unverified' then hits else 0 end) as unverified, sum(case when verdict = 'not-verified' then hits else 0 end) as notVerified,
      count(distinct case when verdict != 'spoofed' then url end) as urls, min(case when verdict != 'spoofed' then first_at end) as first, max(case when verdict != 'spoofed' then last_at end) as last, '' as statusMix
    from ai_fetches group by bot order by ai desc, verified + unverified + notVerified desc, bot`);
  for (const b of bots) {
    const mix = store.all<{ s: string; n: number }>(`select case when status = 0 then '?' else (status / 100) || 'xx' end as s, sum(hits) as n from ai_fetches where bot = ? and verdict != 'spoofed' group by s order by s`, b.bot);
    b.statusMix = mix.map((m) => `${m.s} ${m.n}`).join(', ');
  }

  // "Fetched" means a verified hit. When a range list for an AI search or user crawler was missing, an unspoofed claim has to do.
  const needed = new Set(LOG_BOTS.filter((b) => b.ai && b.purpose !== 'training').flatMap((b) => b.ranges ?? []));
  const allVerifiable = meta.ranges.filter((r) => needed.has(r.id)).every((r) => r.state !== 'unavailable');
  const fetchedBy = allVerifiable ? "f.verdict = 'verified'" : TRUSTED;
  const indexable = store.one<{ n: number }>(`select count(*) as n from urls u where ${HTML_OK} and ${INDEXABLE}`)!.n;
  const invisible = store.all<{ url: string; depth: number | null }>(
    `select u.url, u.depth from urls u where ${HTML_OK} and ${INDEXABLE}
     and not exists (select 1 from ai_fetches f where f.url_id = u.id and f.ai = 1 and f.purpose in ('search', 'user-fetch') and ${fetchedBy} and (f.status between 200 and 299 or f.status in (0, 304)))
     order by u.depth is null, u.depth, u.url`,
  );

  const wasted = store.all<{ url: string; reason: string; bots: string; hits: number }>(
    `select url, reason, group_concat(distinct bot) as bots, sum(hits) as hits from (
       select f.url, f.bot, f.hits, case
         when f.status in (404, 410) then 'not found (' || f.status || ')'
         when f.status between 300 and 399 then 'redirect (' || f.status || ')'
         when f.status = 200 and ${NOINDEX} and u.is_html = 1 then 'noindex page'
         when f.status = 200 and ${NONCANONICAL} and u.is_html = 1 then 'canonical points elsewhere'
       end as reason
       from ai_fetches f left join urls u on u.id = f.url_id where f.ai = 1 and ${TRUSTED})
     where reason is not null group by url, reason order by hits desc, url`,
  );
  const totals = new Map<string, { reason: string; hits: number; urls: number }>();
  for (const w of wasted) {
    const kind = w.reason.replace(/ \(\d+\)$/, '');
    const t = totals.get(kind) ?? { reason: kind, hits: 0, urls: 0 };
    t.hits += w.hits;
    t.urls += 1;
    totals.set(kind, t);
  }

  const blocked = store.all<{ url: string; bot: string; status: number; hits: number }>(
    `select f.url, f.bot, f.status, sum(f.hits) as hits from ai_fetches f join urls u on u.id = f.url_id
     where f.ai = 1 and ${TRUSTED} and (f.status in (401, 403, 429) or f.status >= 500) and u.status = 200
     group by f.url, f.bot, f.status order by hits desc, f.url`,
  );

  let jsDependent: Findings['jsDependent'] = null;
  const cols = columnsOf(store, 'urls');
  if (cols.has('rendered') && cols.has('raw_word_count') && cols.has('word_count') && store.one('select 1 from urls where rendered = 1 limit 1')) {
    jsDependent = store.all(
      `select u.url, group_concat(distinct f.bot) as bots, sum(f.hits) as hits, u.raw_word_count as raw, u.word_count as rendered
       from ai_fetches f join urls u on u.id = f.url_id
       where f.ai = 1 and f.purpose = 'user-fetch' and ${TRUSTED} and u.rendered = 1 and u.word_count >= 100 and u.raw_word_count * 2 < u.word_count
       group by u.url order by hits desc, u.url`,
    );
  }

  const citations = store.all<{ url: string; bot: string; source: string; clicks: number; gap: number | null }>('select url, bot, source, clicks, min_gap_s as gap from ai_citations order by clicks desc, url');
  const referrals = store.all<{ url: string; sources: string; visits: number; inCrawl: number }>(
    `select r.url, group_concat(distinct r.source) as sources, sum(r.visits) as visits, max(r.url_id is not null) as inCrawl from ai_referrals r group by r.url order by visits desc, r.url`,
  );
  const referralTotal = referrals.reduce((s, r) => s + r.visits, 0);

  return { meta, bots, invisible, indexable, invisibleByClaim: !allVerifiable, wasted, wastedTotals: [...totals.values()].sort((a, b) => b.hits - a.hits), blocked, jsDependent, citations, referrals, referralTotal };
}

// ---------------------------------------------------------------------------
// Outputs

const e = (s: unknown): string => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const num = (n: number): string => n.toLocaleString('en-US');
const day = (s: string | null) => (s ? s.slice(0, 10) : '–');
const stamp = (s: string | null) => (s ? `${s.slice(0, 16).replace('T', ' ')} UTC` : '–');
const SHOW = 200;

function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? '' : String(v);
  // Cells from logs and crawled sites must never run as spreadsheet formulas.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** ai-fetches.csv: one row per URL, crawler, verdict, status and day. No client addresses. */
export function writeLedgerCsv(store: Store, dir: string): string {
  const header = ['day', 'url', 'in_crawl', 'crawl_status', 'indexable', 'bot', 'vendor', 'purpose', 'ai', 'verdict', 'log_status', 'hits', 'first_seen', 'last_seen'];
  const rows = tableExists(store, 'ai_fetches')
    ? store.all<Record<string, unknown>>(
        `select f.day, f.url, f.url_id is not null as in_crawl, u.status as crawl_status, u.indexable, f.bot, f.vendor, f.purpose, f.ai, f.verdict, f.status as log_status, f.hits, f.first_at as first_seen, f.last_at as last_seen
         from ai_fetches f left join urls u on u.id = f.url_id order by f.day, f.url, f.bot, f.verdict, f.status`,
      )
    : [];
  const file = path.join(dir, 'ai-fetches.csv');
  writeFileSync(file, `\uFEFF${[header.join(','), ...rows.map((r) => header.map((h) => csvCell(r[h])).join(','))].join('\n')}\n`);
  return file;
}

function rangeNote(meta: LedgerMeta): string {
  const missing = meta.ranges.filter((r) => r.state === 'unavailable');
  const stale = meta.ranges.filter((r) => r.state === 'stale');
  const parts: string[] = [];
  if (missing.length === meta.ranges.length) parts.push('No published IP range list was available (offline, or the downloads failed), so no crawler was verified. Hits are shown as "not verified" and counted as claimed.');
  else if (missing.length) parts.push(`Range lists not available: ${missing.map((r) => r.id).join(', ')}. Crawlers that depend on them are "not verified".`);
  if (stale.length) parts.push(`Older saved copies used for: ${stale.map((r) => `${r.id} (from ${day(r.fetchedAt)})`).join(', ')}.`);
  if (meta.proxySuspect.length) parts.push(`Almost every ${meta.proxySuspect.join(', ')} hit came from outside the published ranges. The log may record a proxy or CDN address instead of the visitor's: log the real client address (for example CF-Connecting-IP or X-Forwarded-For) before trusting the spoofed counts.`);
  return parts.join(' ');
}

/** HTML section for report.html. Empty when no logs were joined to this crawl. */
export function logsSection(store: Store): string {
  const f = ledgerFindings(store);
  if (!f) return '';
  const { meta } = f;
  const table = (head: string[], rows: string[]) => `<table><thead><tr>${head.map((h) => `<th>${e(h)}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table>`;
  const more = (shown: number, total: number, where = 'ai-fetches.csv') => (total > shown ? `<p class="more">Showing ${num(shown)} of ${num(total)}.${where ? ` Every fetch is in ${e(where)}.` : ''}</p>` : '');
  const none = (text: string) => `<p class="none">${e(text)}</p>`;
  const card = (title: string, body: string) => `<div class="card" style="margin-top:12px"><div class="eyebrow">${e(title)}</div>${body}</div>`;

  const aiBots = f.bots.filter((b) => b.ai);
  const verifiedAi = aiBots.reduce((s, b) => s + b.verified, 0);
  const spoofedAll = f.bots.reduce((s, b) => s + b.spoofed, 0);
  const tile = (value: string, label: string, cls = '') => `<div class="tile ${cls}"><b>${value}</b><span>${e(label)}</span></div>`;
  const tiles = `<div class="tiles">${tile(num(verifiedAi), 'Verified AI crawler fetches')}${tile(num(spoofedAll), 'Spoofed crawler hits', spoofedAll ? 'warning' : '')}${tile(`${num(f.indexable - f.invisible.length)} / ${num(f.indexable)}`, 'Indexable pages fetched by AI search or user bots')}${tile(num(f.referralTotal), 'Visits referred by AI assistants')}${tile(num(f.citations.reduce((s, c) => s + c.clicks, 0)), 'Probable citation clicks')}</div>`;

  const botRows = f.bots.map(
    (b) =>
      `<tr><td><b>${e(b.bot)}</b><br><span class="note">${e(b.vendor)}, ${e(b.purpose)}${b.ai ? '' : ', for context'}</span></td><td class="${b.verified ? 'tg' : ''}">${num(b.verified)}</td><td class="${b.spoofed ? 'tb' : ''}">${num(b.spoofed)}</td><td>${num(b.unverified + b.notVerified)}${b.unverified ? '<br><span class="note">no published ranges</span>' : b.notVerified ? '<br><span class="note">ranges unavailable</span>' : ''}</td><td>${num(b.urls)}</td><td>${e(day(b.first))}<br>${e(day(b.last))}</td><td>${e(b.statusMix || '–')}</td></tr>`,
  );
  const span = meta.from ? `${day(meta.from)} to ${day(meta.to)} (UTC)` : 'unknown dates';
  const intro = `<p>${num(meta.requests)} requests to ${e(meta.host)} in ${num(meta.files.length)} log file${meta.files.length === 1 ? '' : 's'}, ${e(span)}. ${num(meta.botHits)} came from known crawlers.${meta.otherHost ? ` ${num(meta.otherHost)} requests for other hosts were left out.` : ''}${meta.unparsed ? ` ${num(meta.unparsed)} lines were not understood.` : ''}</p>`;
  const files = meta.files.filter((x) => x.error);

  const invisibleRows = f.invisible.slice(0, SHOW).map((p) => `<tr><td class="u">${e(p.url)}</td><td>${p.depth ?? 'sitemap only'}</td></tr>`);
  const wastedRows = f.wasted.slice(0, SHOW).map((w) => `<tr><td class="u">${e(w.url)}</td><td>${e(w.reason)}</td><td>${e(w.bots)}</td><td>${num(w.hits)}</td></tr>`);
  const blockedRows = f.blocked.slice(0, SHOW).map((b) => `<tr><td class="u">${e(b.url)}</td><td>${e(b.bot)}</td><td class="tb">${e(b.status)}</td><td>${num(b.hits)}</td></tr>`);
  const citeRows = f.citations.slice(0, SHOW).map((c) => `<tr><td class="u">${e(c.url)}</td><td>${e(c.bot)}</td><td>${e(c.source)}</td><td>${num(c.clicks)}</td><td>${c.gap === null ? '–' : `${num(c.gap)} s`}</td></tr>`);
  const refRows = f.referrals.slice(0, SHOW).map((r) => `<tr><td class="u">${e(r.url)}${r.inCrawl ? '' : ' <span class="note">(not in crawl)</span>'}</td><td>${e(r.sources)}</td><td>${num(r.visits)}</td></tr>`);

  return `<h2>AI fetch ledger</h2><div class="card">${intro}${tiles}${rangeNote(meta) ? `<p class="note">${e(rangeNote(meta))}</p>` : ''}${files.length ? `<p class="note">Could not read: ${e(files.map((x) => `${x.name} (${x.error})`).join('; '))}.</p>` : ''}</div>
${card('Who fetched what', botRows.length ? table(['Crawler', 'Verified', 'Spoofed', 'Not checkable', 'URLs', 'First and last seen', 'Responses'], botRows) + `<p class="note">Verified: the address is inside the vendor's published IP ranges. Spoofed: the user agent names a crawler but the address is outside its ranges, so it is someone else. Spoofed hits are left out of every other count.</p>` : none('No known crawler appears in these logs.'))}
${card(`Indexable pages no AI search or user crawler fetched (${num(f.invisible.length)} of ${num(f.indexable)})`, (invisibleRows.length ? table(['Page', 'Clicks from homepage'], invisibleRows) + more(invisibleRows.length, f.invisible.length, '') : none('Every indexable page was fetched at least once.')) + `<p class="note">${f.invisibleByClaim ? 'The IP range lists were not available, so unverified claims were counted as fetches. ' : 'Only verified fetches count. '}A page missing here was not requested by OAI-SearchBot, ChatGPT-User, Claude-SearchBot, Claude-User, PerplexityBot or Perplexity-User in this log window. It may still be known to them from an earlier visit.</p>`)}
${card('AI crawler fetches spent on URLs that cannot be cited', (wastedRows.length ? `<p>${e(f.wastedTotals.map((t) => `${t.reason}: ${num(t.hits)} fetch${t.hits === 1 ? '' : 'es'} on ${num(t.urls)} URL${t.urls === 1 ? '' : 's'}`).join('; '))}.</p>` + table(['URL', 'Why', 'Crawlers', 'Fetches'], wastedRows) + more(wastedRows.length, f.wasted.length) : none('None. AI crawlers only fetched working, indexable URLs.')) + '<p class="note">Each fetch of a missing page, a redirect, a noindex page or a page whose canonical points elsewhere uses crawl attention that could have gone to a page that can be cited. Fix the links and sitemap entries that lead there.</p>')}
${card('Refused to AI crawlers while the audit crawler got the page', (blockedRows.length ? table(['URL', 'Crawler', 'Answer', 'Fetches'], blockedRows) + more(blockedRows.length, f.blocked.length) : none('None. No AI crawler got 401, 403, 429 or a server error on a page that works.')) + '<p class="note">A firewall, CDN bot rule or rate limit that turns away a genuine AI crawler keeps the page out of that assistant\'s answers. Allow the verified crawler in the firewall.</p>')}
${card('Pages fetched for a user whose text needs JavaScript', f.jsDependent === null ? none('Not tested: run the crawl with --render to see which pages hide their text behind JavaScript.') : (f.jsDependent.length ? table(['Page', 'Fetched by', 'Fetches', 'Words without / with JavaScript'], f.jsDependent.slice(0, SHOW).map((j) => `<tr><td class="u">${e(j.url)}</td><td>${e(j.bots)}</td><td>${num(j.hits)}</td><td>${e(j.raw ?? '–')} / ${e(j.rendered ?? '–')}</td></tr>`)) : none('None. Pages fetched on behalf of users have their text in the HTML.')) + '<p class="note">ChatGPT-User, Claude-User and Perplexity-User read the HTML as served. On these pages they get less than half the text a browser shows.</p>')}
${card('Probable citation clicks (inference, not proof)', (citeRows.length ? table(['Page', 'Fetched by', 'Visitor came from', 'Clicks', 'Shortest gap'], citeRows) + more(citeRows.length, f.citations.length, '') : none('None found in this log window.')) + '<p class="note">An assistant fetched the page for a user, and within 10 minutes a visitor arrived on the same page from that kind of assistant (by Referer or utm_source). That pattern fits a cited link being clicked, but the log cannot prove the two are connected.</p>')}
${card(`Visits referred by AI assistants (${num(f.referralTotal)})`, refRows.length ? table(['Landing page', 'From', 'Visits'], refRows) + more(refRows.length, f.referrals.length, '') : none('No visits with an AI assistant as Referer or utm_source.'))}
<div class="card" style="margin-top:12px"><p class="note">Client IP addresses were used only to check crawler claims while the logs were read. They are not stored in the crawl file, this report or ai-fetches.csv. URLs are joined to the crawl by path and query on ${e(meta.host)}; tracking parameters (utm_*, gclid, fbclid) are removed first.</p></div>`;
}

// ---------------------------------------------------------------------------
// Command

const HELP = `Usage:
  shubi logs <log files...> --audit <folder> [options]

Joins server access logs to a saved crawl and shows which AI crawlers really
fetched which pages. Reads nginx and Apache combined or common logs, JSON lines
(Cloudflare Logpush, Vercel and similar) and .gz files of either.

Options:
  --audit <folder>   The audit folder (or its crawl.db) to join the logs to. Required
  --host <name>      Also count requests logged for this host name. Repeatable
  --append           Add to the ledger already in this audit instead of replacing it
  --offline          Do not download IP range lists; use saved copies only
  --quiet            No progress lines

Client IP addresses are only used in memory to verify crawlers. They are never saved.
`;

function fail(message: string): never {
  console.error(`Error: ${message}`);
  process.exit(1);
}

export async function runLogs(args: string[]): Promise<void> {
  const inputs: string[] = [];
  const hosts: string[] = [];
  let audit: string | null = null;
  let append = false;
  let offline = false;
  let quiet = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const value = () => args[++i] ?? fail(`${a} needs a value`);
    if (a === '-h' || a === '--help') {
      console.log(HELP);
      return;
    } else if (a === '--audit') audit = value();
    else if (a === '--host') {
      const h = value().trim().toLowerCase();
      let name: string;
      try {
        name = new URL(/^https?:\/\//.test(h) ? h : `https://${h}`).hostname;
      } catch {
        fail(`--host "${h}" is not a host name`);
      }
      hosts.push(name);
    } else if (a === '--append') append = true;
    else if (a === '--offline') offline = true;
    else if (a === '--quiet') quiet = true;
    else if (a.startsWith('-')) fail(`unknown option ${a}`);
    else inputs.push(a);
  }
  if (!audit) fail('give the audit folder to join the logs to, for example: shubi logs access.log --audit shubi-audits/example.com-2026-11-29');
  if (!inputs.length) fail('give one or more access log files');
  const dbFile = audit.endsWith('.db') ? audit : path.join(audit, 'crawl.db');
  if (!existsSync(dbFile)) fail(`no crawl found at ${dbFile}`);
  const { files, missing } = expandInputs(inputs);
  if (missing.length) fail(`no such file: ${missing.join(', ')}`);
  if (!files.length) fail('no log files found');

  const store = new Store(dbFile);
  let findings: Findings | null = null;
  let csv = '';
  try {
    try {
      siteOf(store);
    } catch (err) {
      fail((err as Error).message);
    }
    if (!quiet) console.error(offline ? 'Using saved IP range lists' : 'Checking published crawler IP ranges');
    const ranges = await loadRanges({ offline });
    const tty = process.stderr.isTTY && !quiet;
    const meta = await ingestLogs(store, files, {
      ranges, hosts, append,
      onProgress: (file, lines) => {
        if (quiet) return;
        const line = `Reading ${path.basename(file)}: ${num(lines)} lines`;
        if (tty) process.stderr.write(`\r\x1b[K${line}`);
        else console.error(line);
      },
    });
    if (tty) process.stderr.write('\r\x1b[K');
    findings = ledgerFindings(store);
    csv = writeLedgerCsv(store, path.dirname(dbFile));
    if (!meta.requests) console.error(`No requests for ${meta.host} were found. ${meta.otherHost ? `${num(meta.otherHost)} were for other hosts: add --host <name> if the log names this site differently.` : 'Check the log format.'}`);
  } finally {
    store.close();
  }
  if (findings) printSummary(findings);
  console.log(`\nSaved ${csv}\nThe ledger is stored in ${dbFile}; rebuild the report to see it there.`);
}

function printSummary(f: Findings): void {
  const { meta } = f;
  const rel = (u: string) => {
    try {
      const x = new URL(u);
      return `${x.pathname}${x.search}`;
    } catch {
      return u;
    }
  };
  console.log(`\nAI fetch ledger: ${meta.host}`);
  console.log(`${num(meta.lines)} lines in ${meta.files.length} file${meta.files.length === 1 ? '' : 's'}, ${num(meta.requests)} requests to this site${meta.from ? `, ${day(meta.from)} to ${day(meta.to)} UTC` : ''}.${meta.otherHost ? ` ${num(meta.otherHost)} for other hosts skipped.` : ''}${meta.unparsed ? ` ${num(meta.unparsed)} lines not understood.` : ''}`);
  for (const x of meta.files.filter((x) => x.error)) console.log(`  Could not finish ${x.name}: ${x.error}`);
  const ok = meta.ranges.filter((r) => r.state !== 'unavailable').length;
  console.log(`IP range lists: ${ok} of ${meta.ranges.length} available.`);
  const note = rangeNote(meta);
  if (note) console.log(`  ${note}`);

  if (f.bots.length) {
    console.log('');
    console.log(`  ${'Crawler'.padEnd(17)} ${'Verified'.padStart(8)} ${'Spoofed'.padStart(8)} ${'Unchecked'.padStart(9)} ${'URLs'.padStart(6)}  ${'First'.padEnd(10)} ${'Last'.padEnd(10)}  Responses`);
    for (const b of f.bots) {
      console.log(`  ${`${b.bot}${b.ai ? '' : '*'}`.padEnd(17)} ${num(b.verified).padStart(8)} ${num(b.spoofed).padStart(8)} ${num(b.unverified + b.notVerified).padStart(9)} ${num(b.urls).padStart(6)}  ${day(b.first).padEnd(10)} ${day(b.last).padEnd(10)}  ${b.statusMix}`);
    }
    if (f.bots.some((b) => !b.ai)) console.log('  * search engine, shown for context');
  } else console.log('\nNo known crawler appears in these logs.');

  console.log(`\nIndexable pages no AI search or user crawler fetched: ${num(f.invisible.length)} of ${num(f.indexable)}${f.invisibleByClaim ? ' (unverified, range lists unavailable)' : ''}`);
  for (const p of f.invisible.slice(0, 5)) console.log(`  ${rel(p.url)}`);
  if (f.invisible.length > 5) console.log(`  ...and ${num(f.invisible.length - 5)} more in the report`);
  if (f.wastedTotals.length) {
    console.log(`AI fetches spent on URLs that cannot be cited: ${f.wastedTotals.map((t) => `${t.reason} ${num(t.hits)} (${num(t.urls)} URL${t.urls === 1 ? '' : 's'})`).join(', ')}`);
    for (const w of f.wasted.slice(0, 5)) console.log(`  ${String(w.hits).padStart(5)}  ${rel(w.url)}  ${w.reason}, ${w.bots}`);
  }
  if (f.blocked.length) {
    console.log(`Refused to AI crawlers but fine for the audit crawler: ${num(f.blocked.length)} URL and crawler pair${f.blocked.length === 1 ? '' : 's'}`);
    for (const b of f.blocked.slice(0, 5)) console.log(`  ${String(b.hits).padStart(5)}  ${rel(b.url)}  ${b.bot} got ${b.status}`);
  }
  if (f.jsDependent === null) console.log('JavaScript-only text on pages fetched for users: not tested (crawl without --render)');
  else console.log(`Pages fetched for users whose text needs JavaScript: ${num(f.jsDependent.length)}`);
  const clicks = f.citations.reduce((s, c) => s + c.clicks, 0);
  console.log(`Probable citation clicks (inference, not proof): ${num(clicks)}${clicks ? ` on ${num(new Set(f.citations.map((c) => c.url)).size)} pages` : ''}`);
  for (const c of f.citations.slice(0, 5)) console.log(`  ${String(c.clicks).padStart(5)}  ${rel(c.url)}  ${c.bot} fetch, then a visitor from ${c.source}${c.gap === null ? '' : ` ${c.gap}s later`}`);
  console.log(`Visits referred by AI assistants: ${num(f.referralTotal)}${f.referrals.length ? ` on ${num(f.referrals.length)} landing pages` : ''}`);
  for (const r of f.referrals.slice(0, 5)) console.log(`  ${String(r.visits).padStart(5)}  ${rel(r.url)}  ${r.sources}`);
}
