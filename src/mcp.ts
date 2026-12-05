// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Shubi (https://tryshubi.com). Part of shubi: https://github.com/tryshubi/shubi
// Keep this notice and the attributions listed in NOTICE (AGPL-3.0 section 7 terms).
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import type { SiteInfo } from './crawl.ts';
import { ISSUES, ISSUE_BY_ID, summarise } from './issues.ts';
import type { Severity, Summary } from './issues.ts';
import { compare } from './report.ts';
import { Store } from './store.ts';

// `shubi mcp`: a Model Context Protocol server over stdio, so AI assistants (Claude Code,
// Claude Desktop, Cursor and others) can read saved audits and start new ones.
// Newline-delimited JSON-RPC 2.0 on stdin and stdout. Nothing but protocol messages may
// reach stdout; every log line goes to stderr.

/** Newest first. 2026-07-28 is stateless (no initialize); the others use the initialize handshake. */
export const PROTOCOL_VERSIONS = ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const HANDSHAKE_VERSION = '2025-11-25';
const META_VERSION = 'io.modelcontextprotocol/protocolVersion';

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;
const UNSUPPORTED_VERSION = -32022;

const DEFAULT_MAX_PAGES = 200;
const MAX_PAGES_CAP = 2000;
const SQL_ROW_CAP = 500;
const SQL_TIMEOUT_MS = 15_000;
const MAX_TEXT = 200_000;

const VERSION = (() => {
  try {
    return (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;
  } catch {
    return '0.0.0';
  }
})();

const SERVER_INFO = { name: 'shubi', title: 'Shubi site audit', version: VERSION, websiteUrl: 'https://github.com/tryshubi/shubi' };
const CAPABILITIES = { tools: { listChanged: false } };
const INSTRUCTIONS =
  'Shubi audits websites for AI visibility and technical SEO. Each audit is a saved crawl, named by its folder. Start with list_audits, then audit_summary. ' +
  'Use list_issues and pages_with_issue for the affected URLs, page_details for one URL, ai_access for AI crawler access, compare_audits for progress between two crawls, ' +
  'and query_sql for anything else. run_audit crawls a site and can take minutes. The AI readiness score measures whether AI crawlers can reach and read the site; it does not measure whether any assistant mentions the brand.';

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type JsonRpcId = string | number;
export type JsonRpcResponse = { jsonrpc: '2.0'; id: JsonRpcId | null; result?: unknown; error?: { code: number; message: string; data?: unknown } };

export type CliResult = { code: number | null; stdout: string; stderr: string };
export type McpContext = {
  /** Folder that holds the audit folders. */
  dir: string;
  /** Path of the shubi CLI script run_audit spawns. Default: the script this process was started with. */
  cliPath?: string;
  /** Replaces the crawl subprocess (tests). */
  runCli?: (args: string[], signal: AbortSignal) => Promise<CliResult>;
  /** Sends a server-to-client notification (progress). */
  notify?: (message: unknown) => void;
  /** Requests in flight, so notifications/cancelled can stop them. Filled by handleMessage. */
  inflight?: Map<JsonRpcId, AbortController>;
  /** Crawl subprocesses still running. */
  children?: Set<ChildProcess>;
};

class ToolError extends Error {}

// ---------------------------------------------------------------------------
// Input schemas and a small validator for the subset of JSON Schema they use.

type Prop = { type: 'string' | 'integer' | 'boolean'; description: string; enum?: string[]; minimum?: number; maximum?: number; minLength?: number; default?: Json };
type InputSchema = { type: 'object'; properties: Record<string, Prop>; required?: string[]; additionalProperties: false };

function validate(args: Record<string, unknown>, schema: InputSchema): string | null {
  for (const key of schema.required ?? []) if (args[key] === undefined || args[key] === null) return `"${key}" is required`;
  for (const [key, value] of Object.entries(args)) {
    const prop = schema.properties[key];
    if (!prop) return `unknown argument "${key}". Allowed: ${Object.keys(schema.properties).join(', ')}`;
    if (value === undefined || value === null) continue;
    if (prop.type === 'string') {
      if (typeof value !== 'string') return `"${key}" must be a string`;
      if (prop.minLength && value.trim().length < prop.minLength) return `"${key}" must not be empty`;
      if (prop.enum && !prop.enum.includes(value)) return `"${key}" must be one of: ${prop.enum.join(', ')}`;
    } else if (prop.type === 'integer') {
      if (typeof value !== 'number' || !Number.isInteger(value)) return `"${key}" must be a whole number`;
      if (prop.minimum !== undefined && value < prop.minimum) return `"${key}" must be at least ${prop.minimum}`;
      if (prop.maximum !== undefined && value > prop.maximum) return `"${key}" must be at most ${prop.maximum}`;
    } else if (typeof value !== 'boolean') return `"${key}" must be true or false`;
  }
  return null;
}

const auditProp = (what = 'The audit'): Prop => ({ type: 'string', minLength: 1, description: `${what}: its folder name as list_audits returns it, for example "example.com-2026-12-01".` });
const SEVERITIES: Severity[] = ['error', 'warning', 'notice'];
const GROUPS = [...new Set(ISSUES.map((i) => i.group))].sort();

// ---------------------------------------------------------------------------
// Audits on disk.

type Audit = { id: string; folder: string; db: string };

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** Turns an audit id into its folder. Refuses anything that leaves the audits folder, also through symlinks. */
export function resolveAudit(dir: string, id: unknown): Audit {
  if (typeof id !== 'string' || !id.trim()) throw new ToolError('Give the audit id. list_audits shows them.');
  const root = path.resolve(dir);
  const target = path.resolve(root, id.trim());
  if (!isInside(root, target)) throw new ToolError(`"${id}" is not an audit inside ${root}. Use an id from list_audits.`);
  let real: string;
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
    real = realpathSync(target);
  } catch {
    throw new ToolError(`No audit "${id}" in ${root}. Use an id from list_audits.`);
  }
  if (!isInside(realRoot, real)) throw new ToolError(`"${id}" is not an audit inside ${root}. Use an id from list_audits.`);
  const db = path.join(real, 'crawl.db');
  if (!existsSync(db)) throw new ToolError(`"${id}" holds no crawl.db. Use an id from list_audits.`);
  return { id: path.relative(root, target).split(path.sep).join('/'), folder: real, db };
}

/** Audit folders (holding crawl.db) up to three levels below the audits folder. */
export function findAudits(dir: string): Audit[] {
  const root = path.resolve(dir);
  const found: Audit[] = [];
  const walk = (folder: string, depth: number) => {
    let entries;
    try {
      entries = readdirSync(folder, { withFileTypes: true });
    } catch {
      return;
    }
    if (folder !== root && entries.some((e) => e.isFile() && e.name === 'crawl.db')) {
      found.push({ id: path.relative(root, folder).split(path.sep).join('/'), folder, db: path.join(folder, 'crawl.db') });
      return;
    }
    if (depth >= 3) return;
    for (const e of entries) if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules') walk(path.join(folder, e.name), depth + 1);
  };
  walk(root, 0);
  return found;
}

/** A Store over a read-only connection. Store's own constructor opens for writing and migrates. */
function openReadOnly(file: string): Store {
  const store = Object.create(Store.prototype) as Store;
  store.db = new DatabaseSync(file, { readOnly: true });
  return store;
}

/** Runs fn on a read-only connection. A crawl file from an older version may lack newer columns; then it is opened normally once, which adds them. */
function withStore<T>(file: string, fn: (store: Store) => T): T {
  let store = openReadOnly(file);
  try {
    return fn(store);
  } catch (error) {
    if (!/no such column/i.test((error as Error).message)) throw error;
    store.close();
    store = new Store(file);
    return fn(store);
  } finally {
    store.close();
  }
}

function siteOf(store: Store): SiteInfo {
  const site = store.getMeta<SiteInfo>('site');
  if (!site) throw new ToolError('This crawl never reached the site (no site information saved). Run it again.');
  return site;
}

function preparedFor(audit: Audit): string | null {
  const file = path.join(audit.folder, 'client.txt');
  return existsSync(file) ? readFileSync(file, 'utf8').trim() || null : null;
}

const analysed = (store: Store): boolean => Boolean(store.one('select 1 from issues limit 1'));

function compactSummary(audit: Audit, store: Store): Record<string, unknown> {
  const site = siteOf(store);
  const s: Summary = summarise(store);
  return {
    audit: audit.id,
    host: site.host,
    target: site.target,
    preparedFor: preparedFor(audit),
    crawledAt: site.startedAt,
    finished: Boolean(site.finishedAt),
    analysed: analysed(store),
    stoppedAtLimit: site.stoppedAtLimit,
    settings: { maxPages: site.options.maxPages, maxDepth: site.options.maxDepth, render: site.options.render, obeyRobots: site.options.obeyRobots, probeBots: site.options.probeBots },
    notes: site.notes ?? [],
    aiReadiness: {
      score: s.ai.score,
      lostPoints: s.ai.parts.map((p) => ({ id: p.issue.id, title: p.issue.title, points: p.lost, of: p.weight, where: p.affected, fix: p.issue.fix })),
      notTested: s.ai.notTested,
    },
    health: { pagesWithoutErrorsPct: s.health.pct, pagesWithoutErrors: s.health.pagesWithoutErrors },
    totals: s.totals,
    issueTypes: { error: s.bySeverity.error.issues, warning: s.bySeverity.warning.issues, notice: s.bySeverity.notice.issues },
    topIssues: s.counts.slice(0, 25).map((c) => ({ id: c.issue.id, severity: c.issue.severity, group: c.issue.group, title: c.issue.title, urls: c.urls })),
    moreIssues: Math.max(0, s.counts.length - 25),
    statusCodes: Object.fromEntries(s.status.map((x) => [x.label, x.n])),
    pagesByDepth: Object.fromEntries(s.depth.map((x) => [x.depth, x.n])),
    avgResponseMs: s.avgMs,
  };
}

// ---------------------------------------------------------------------------
// Read-only SQL.

/** Accepts one SELECT or WITH statement. Strings, quoted names and comments are skipped when looking for a second statement. */
export function checkSql(sql: string): string {
  let firstWord = '';
  let end = -1;
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i];
    if (c === "'" || c === '"' || c === '`' || c === '[') {
      const close = c === '[' ? ']' : c;
      i++;
      while (i < n) {
        if (sql[i] === close) {
          if (close !== ']' && sql[i + 1] === close) {
            i += 2;
            continue;
          }
          break;
        }
        i++;
      }
      if (i >= n) throw new ToolError('The query has an unclosed quote.');
      i++;
    } else if (c === '-' && sql[i + 1] === '-') {
      while (i < n && sql[i] !== '\n') i++;
    } else if (c === '/' && sql[i + 1] === '*') {
      const close = sql.indexOf('*/', i + 2);
      i = close === -1 ? n : close + 2;
    } else if (c === ';') {
      if (end === -1) end = i;
      i++;
    } else {
      if (end !== -1 && !/\s/.test(c)) throw new ToolError('Send one statement only.');
      if (!firstWord && /[A-Za-z]/.test(c)) {
        const m = /^[A-Za-z]+/.exec(sql.slice(i))!;
        firstWord = m[0].toLowerCase();
        i += m[0].length;
        continue;
      }
      i++;
    }
  }
  if (firstWord !== 'select' && firstWord !== 'with') throw new ToolError('Only a SELECT (or WITH ... SELECT) query is allowed. The database is opened read-only.');
  return end === -1 ? sql : sql.slice(0, end);
}

const SQL_WORKER = `
const { parentPort, workerData } = process.getBuiltinModule('node:worker_threads');
const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
try {
  const db = new DatabaseSync(workerData.file, { readOnly: true });
  const stmt = db.prepare(workerData.sql);
  const rows = [];
  let truncated = false;
  let columns = null;
  for (const row of stmt.iterate()) {
    if (columns === null) columns = Object.keys(row);
    if (rows.length >= workerData.max) { truncated = true; break; }
    rows.push(columns.map((k) => row[k]));
  }
  if (columns === null) columns = typeof stmt.columns === 'function' ? stmt.columns().map((c) => c.name) : [];
  db.close();
  parentPort.postMessage({ columns, rows, truncated });
} catch (e) {
  parentPort.postMessage({ error: String((e && e.message) || e) });
}
`;

type SqlResult = { columns: string[]; rows: unknown[][]; truncated: boolean };

/** Runs the query in a worker so a runaway query can be stopped without blocking the server. */
function runSql(file: string, sql: string, signal: AbortSignal): Promise<SqlResult> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(SQL_WORKER, { eval: true, workerData: { file, sql, max: SQL_ROW_CAP } });
    let done = false;
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      void worker.terminate();
      fn();
    };
    const timer = setTimeout(() => finish(() => reject(new ToolError(`The query ran longer than ${SQL_TIMEOUT_MS / 1000} seconds and was stopped. Add a LIMIT or narrow it.`))), SQL_TIMEOUT_MS);
    const onAbort = () => finish(() => reject(new ToolError('Cancelled.')));
    signal.addEventListener('abort', onAbort);
    worker.on('message', (m: SqlResult & { error?: string }) => finish(() => (m.error ? reject(new ToolError(`SQL error: ${m.error}`)) : resolve(m))));
    worker.on('error', (e) => finish(() => reject(new ToolError(`SQL error: ${e.message}`))));
    worker.on('exit', () => finish(() => reject(new ToolError('The query stopped without a result.'))));
  });
}

const cell = (v: unknown): unknown => (v instanceof Uint8Array ? `<blob ${v.byteLength} bytes>` : typeof v === 'bigint' ? Number(v) : typeof v === 'string' && v.length > 2000 ? `${v.slice(0, 2000)}…` : v);

const SCHEMA_DOC = `Tables in crawl.db (SQLite):
- urls: one row per URL found. id, url, kind ('page'|'image'|'script'|'style'|'file'), internal (1 = same site), depth (clicks from homepage), state ('done'|'queued'|'skipped'|'active'), source, in_sitemap, robots_blocked, status (HTTP), final_url, redirect_chain (JSON array), error, content_type, bytes, ms (response time), encoding, cache_control, x_robots, is_html, title, title_count, description, h1, h1_count, h2_count, canonical, canonical_count, meta_robots, lang, viewport, charset, doctype, meta_refresh, word_count, raw_word_count (before JavaScript, with --render), text_len, content_hash, simhash, frames, insecure, malformed_links, jsonld_types (comma list), jsonld_errors, jsonld_problems, open_graph, og_site_name, semantic_tags, is_article, has_date, has_author, org_name, org_same_as, org_logo, rendered, link_count, script_count, style_count, img_no_alt, indexable (1/0), index_reason.
- links: from_id, to_id (both urls.id), type ('a', 'img', 'script', 'style', ...), anchor, nofollow.
- issues: issue (check id, see list_issues), url_id (urls.id, NULL for site-wide), detail.
- hreflang: url_id, lang, href.
- meta: key, value (JSON). key 'site' holds robots.txt, sitemaps, AI crawler and firewall results.
- pagespeed (only with --pagespeed): url, strategy, performance, lcp_ms, cls, tbt_ms, fcp_ms, speed_index_ms, field_lcp_ms, field_inp_ms, field_cls, field_verdict, error, source.
Site pages are: internal = 1 and kind = 'page'. Inlinks of a page: count(distinct from_id) from links where to_id = page id and type = 'a'.`;

// ---------------------------------------------------------------------------
// Crawling.

function defaultRunCli(ctx: McpContext): (args: string[], signal: AbortSignal) => Promise<CliResult> {
  return (args, signal) =>
    new Promise((resolve, reject) => {
      const cli = ctx.cliPath ?? process.argv[1];
      if (!cli) return reject(new ToolError('Cannot find the shubi CLI to run the crawl.'));
      const child = spawn(process.execPath, [cli, ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
      ctx.children ??= new Set();
      ctx.children.add(child);
      let stdout = '';
      let stderr = '';
      child.stdout!.on('data', (d: Buffer) => (stdout = (stdout + d.toString()).slice(-20_000)));
      child.stderr!.on('data', (d: Buffer) => (stderr = (stderr + d.toString()).slice(-20_000)));
      // SIGINT lets the CLI close its database cleanly; the crawl can be continued later.
      const onAbort = () => child.kill('SIGINT');
      signal.addEventListener('abort', onAbort);
      child.on('error', (e) => {
        ctx.children?.delete(child);
        reject(new ToolError(`Could not start the crawl: ${e.message}`));
      });
      child.on('close', (code) => {
        ctx.children?.delete(child);
        signal.removeEventListener('abort', onAbort);
        resolve({ code, stdout, stderr });
      });
    });
}

function auditFolderName(host: string, dir: string): string {
  const d = new Date();
  const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const base = `${host.replace(/^www\./, '').replace(/[^a-z0-9.-]+/gi, '_')}-${today}`;
  // Never write into an earlier audit: a second run on the same day gets its own folder.
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base}-${n}`;
    if (!existsSync(path.join(dir, name))) return name;
  }
}

// ---------------------------------------------------------------------------
// Tools.

type ToolExtra = { signal: AbortSignal; progress: (message: string) => void };
type Tool = {
  name: string;
  title: string;
  description: string;
  inputSchema: InputSchema;
  annotations: { readOnlyHint: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint: boolean };
  run: (args: Record<string, unknown>, ctx: McpContext, extra: ToolExtra) => unknown | Promise<unknown>;
};

const READ = { readOnlyHint: true, idempotentHint: true, openWorldHint: false } as const;

const TOOLS: Tool[] = [
  {
    name: 'list_audits',
    title: 'List audits',
    description: 'Lists the saved site audits: id (use it in the other tools), host, crawl date, pages crawled, AI readiness score (0-100) and the share of pages without technical errors. Newest first.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: READ,
    run: (_args, ctx) => {
      const audits = findAudits(ctx.dir).map((a): Record<string, unknown> => {
        try {
          return withStore(a.db, (store) => {
            const site = store.getMeta<SiteInfo>('site');
            if (!site) return { audit: a.id, host: null, crawledAt: null, finished: false, note: 'crawl never reached the site' };
            const s = summarise(store);
            return { audit: a.id, host: site.host, crawledAt: site.startedAt, finished: Boolean(site.finishedAt), analysed: analysed(store), pages: s.totals.pages, aiReadiness: s.ai.score, healthPct: s.health.pct, preparedFor: preparedFor(a) };
          });
        } catch (error) {
          return { audit: a.id, error: (error as Error).message };
        }
      });
      audits.sort((x, y) => String(y.crawledAt ?? '').localeCompare(String(x.crawledAt ?? '')));
      return { dir: path.resolve(ctx.dir), audits, ...(audits.length ? {} : { note: `No audits found in ${path.resolve(ctx.dir)}. Run one with run_audit, or start the server with --dir pointing at your audits folder.` }) };
    },
  },
  {
    name: 'audit_summary',
    title: 'Audit summary',
    description:
      'The headline results of one audit: AI readiness score with the checks that cost points (and how to fix each), checks not tested in this run, share of pages without technical errors, page totals, status codes, depth, and the top 25 issue types by severity with the number of URLs each. Start here.',
    inputSchema: { type: 'object', properties: { audit: auditProp() }, required: ['audit'], additionalProperties: false },
    annotations: READ,
    run: (args, ctx) => {
      const audit = resolveAudit(ctx.dir, args.audit);
      return withStore(audit.db, (store) => compactSummary(audit, store));
    },
  },
  {
    name: 'list_issues',
    title: 'List issues',
    description: 'Every issue type found in one audit, with severity, group, number of affected URLs (site-wide issues count as 1), why it matters and how to fix it. Filter by severity or group. Use pages_with_issue with the id to get the URLs.',
    inputSchema: {
      type: 'object',
      properties: {
        audit: auditProp(),
        severity: { type: 'string', enum: SEVERITIES, description: 'Only this severity.' },
        group: { type: 'string', enum: GROUPS, description: 'Only this group of checks.' },
      },
      required: ['audit'],
      additionalProperties: false,
    },
    annotations: READ,
    run: (args, ctx) => {
      const audit = resolveAudit(ctx.dir, args.audit);
      return withStore(audit.db, (store) => {
        const counts = store.all<{ issue: string; n: number; site: number }>('select issue, count(distinct coalesce(url_id, -1)) as n, max(url_id is null) as site from issues group by issue');
        const issues = counts
          .map((c) => ({ def: ISSUE_BY_ID.get(c.issue), n: c.n, site: c.site }))
          .filter((c) => c.def && (!args.severity || c.def.severity === args.severity) && (!args.group || c.def.group === args.group))
          .sort((a, b) => SEVERITIES.indexOf(a.def!.severity) - SEVERITIES.indexOf(b.def!.severity) || b.n - a.n)
          .map(({ def, n, site }) => ({ id: def!.id, severity: def!.severity, group: def!.group, title: def!.title, urls: site ? 'site-wide' : n, why: def!.why, fix: def!.fix }));
        return { audit: audit.id, analysed: analysed(store), count: issues.length, issues };
      });
    },
  },
  {
    name: 'pages_with_issue',
    title: 'Pages with an issue',
    description: 'The URLs affected by one issue type in one audit, with what was found on each (the detail). issue_id comes from list_issues or audit_summary. Site-wide issues return one row with url null.',
    inputSchema: {
      type: 'object',
      properties: {
        audit: auditProp(),
        issue_id: { type: 'string', minLength: 1, description: 'Issue id, for example "broken_internal_link" or "title_duplicate".' },
        limit: { type: 'integer', minimum: 1, maximum: 500, default: 50, description: 'Most rows to return (default 50, at most 500).' },
      },
      required: ['audit', 'issue_id'],
      additionalProperties: false,
    },
    annotations: READ,
    run: (args, ctx) => {
      const audit = resolveAudit(ctx.dir, args.audit);
      const def = ISSUE_BY_ID.get(args.issue_id as string);
      if (!def) throw new ToolError(`Unknown issue id "${args.issue_id}". list_issues shows the ids found in this audit.`);
      const limit = (args.limit as number | undefined) ?? 50;
      return withStore(audit.db, (store) => {
        const total = store.one<{ n: number }>('select count(*) as n from issues where issue = ?', def.id)!.n;
        const rows = store.all<{ url: string | null; detail: string | null }>('select u.url, i.detail from issues i left join urls u on u.id = i.url_id where i.issue = ? order by u.url limit ?', def.id, limit);
        return { audit: audit.id, issue: { id: def.id, severity: def.severity, group: def.group, title: def.title, why: def.why, fix: def.fix }, total, returned: rows.length, rows };
      });
    },
  },
  {
    name: 'page_details',
    title: 'Page details',
    description: 'Everything the audit stored for one URL: HTTP status, redirects, indexability and why, title, description, h1, canonical, robots directives, language, word count, JSON-LD types and problems, article and organization signals, internal links in and out, hreflang, page speed if measured, and every issue flagged on it.',
    inputSchema: {
      type: 'object',
      properties: { audit: auditProp(), url: { type: 'string', minLength: 1, description: 'The full URL as crawled, for example "https://example.com/pricing".' } },
      required: ['audit', 'url'],
      additionalProperties: false,
    },
    annotations: READ,
    run: (args, ctx) => {
      const audit = resolveAudit(ctx.dir, args.audit);
      const url = (args.url as string).trim();
      return withStore(audit.db, (store) => {
        const candidates = [url, url.endsWith('/') ? url.slice(0, -1) : `${url}/`];
        let row: Record<string, unknown> | undefined;
        for (const c of candidates) if (!row) row = store.one<Record<string, unknown>>('select * from urls where url = ?', c);
        if (!row) row = store.one<Record<string, unknown>>('select * from urls where final_url = ? order by id limit 1', url);
        if (!row) {
          let similar: string[] = [];
          try {
            const p = new URL(url).pathname;
            if (p.length > 1) similar = store.all<{ url: string }>("select url from urls where internal = 1 and kind = 'page' and url like ? limit 5", `%${p.replace(/[%_]/g, '')}%`).map((r) => r.url);
          } catch {
            // not a URL
          }
          throw new ToolError(`"${url}" is not in this audit.${similar.length ? ` Similar: ${similar.join(', ')}` : ''}`);
        }
        const id = row.id as number;
        const page: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(row)) if (v !== null && k !== 'id' && k !== 'content_hash' && k !== 'simhash') page[k] = v;
        if (typeof page.redirect_chain === 'string') {
          try {
            page.redirect_chain = JSON.parse(page.redirect_chain);
          } catch {
            // keep the text
          }
        }
        const issues = store.all<{ issue: string; detail: string | null }>('select issue, detail from issues where url_id = ? order by issue', id).map((i) => {
          const d = ISSUE_BY_ID.get(i.issue);
          return { id: i.issue, severity: d?.severity ?? null, title: d?.title ?? i.issue, detail: i.detail };
        });
        const inlinks = store.one<{ n: number }>("select count(distinct from_id) as n from links where to_id = ? and type = 'a'", id)!.n;
        const sampleInlinks = store.all<{ url: string; anchor: string | null }>("select distinct f.url, l.anchor from links l join urls f on f.id = l.from_id where l.to_id = ? and l.type = 'a' limit 10", id);
        const outlinks = store.one<{ internal: number | null; external: number | null }>("select sum(t.internal = 1) as internal, sum(t.internal = 0) as external from links l join urls t on t.id = l.to_id where l.from_id = ? and l.type = 'a'", id)!;
        const hreflang = store.all<{ lang: string; href: string }>('select lang, href from hreflang where url_id = ?', id);
        const speed = store.one("select 1 from sqlite_master where type = 'table' and name = 'pagespeed'") ? store.all('select * from pagespeed where url = ?', row.url as string) : [];
        return { audit: audit.id, page, inlinks, sampleInlinks, outlinks: { internal: outlinks.internal ?? 0, external: outlinks.external ?? 0 }, hreflang, pagespeed: speed, issues };
      });
    },
  },
  {
    name: 'ai_access',
    title: 'AI crawler access',
    description:
      'Whether AI crawlers can reach the site, from one audit: what robots.txt says to each known crawler (GPTBot, OAI-SearchBot, ChatGPT-User, ClaudeBot, Claude-SearchBot, PerplexityBot, Google-Extended and others, grouped as search, user-fetch and training), firewall or CDN detected, the AI crawler probe results if the audit ran with --probe-bots, llms.txt, Cloudflare content signals, and the AI search issues found.',
    inputSchema: { type: 'object', properties: { audit: auditProp() }, required: ['audit'], additionalProperties: false },
    annotations: READ,
    run: (args, ctx) => {
      const audit = resolveAudit(ctx.dir, args.audit);
      return withStore(audit.db, (store) => {
        const site = siteOf(store);
        const probe = new Map((site.botProbe ?? []).map((b) => [b.token, b]));
        const bots = site.robots.bots.map((b) => {
          const p = probe.get(b.token);
          return { token: b.token, vendor: b.vendor, purpose: b.purpose, robotsTxt: b.allowed ? 'allowed' : 'blocked', ...(p ? { probe: p.verdict, probeStatus: p.status, ...(p.signals.length ? { signals: p.signals } : {}) } : {}) };
        });
        const extraProbes = (site.botProbe ?? []).filter((b) => !site.robots.bots.some((r) => r.token === b.token));
        const aiIssues = store
          .all<{ issue: string; n: number; detail: string | null }>('select issue, count(distinct coalesce(url_id, -1)) as n, max(detail) as detail from issues group by issue')
          .filter((r) => ISSUE_BY_ID.get(r.issue)?.group === 'AI search')
          .map((r) => ({ id: r.issue, severity: ISSUE_BY_ID.get(r.issue)!.severity, title: ISSUE_BY_ID.get(r.issue)!.title, urls: r.n, detail: r.detail, fix: ISSUE_BY_ID.get(r.issue)!.fix }));
        return {
          audit: audit.id,
          host: site.host,
          robotsTxt: { url: site.robots.url, found: site.robots.found, status: site.robots.status, unreachable: site.robots.unreachable ?? false, cloudflareManaged: site.robots.cloudflareManaged, contentSignals: site.robots.contentSignals, sitemaps: site.robots.sitemaps },
          bots,
          firewallOrCdn: site.protection,
          probe: site.botProbe
            ? { ran: true, control: extraProbes.map((b) => ({ token: b.token, purpose: b.purpose, verdict: b.verdict, status: b.status })), meaning: "same = got the page a browser gets; blocked = refused; challenged = bot challenge page; different = a stripped page. Only meaningful when the 'control' (plain browser) row is 'same'. Real crawlers are verified by IP, so confirm in firewall logs." }
            : { ran: false, note: 'Not tested. The CLI can test it with --probe-bots, only on sites the user owns or may test.' },
          llmsTxt: site.llms,
          issues: aiIssues,
        };
      });
    },
  },
  {
    name: 'compare_audits',
    title: 'Compare two audits',
    description: 'What changed between an earlier and a later audit of the same site: per issue type the URL count before and after, how many were fixed and how many are new, then the fixed and new URLs (up to 50 per issue). Returns Markdown.',
    inputSchema: { type: 'object', properties: { old: auditProp('The earlier audit'), new: auditProp('The later audit') }, required: ['old', 'new'], additionalProperties: false },
    annotations: READ,
    run: (args, ctx) => {
      const a = resolveAudit(ctx.dir, args.old);
      const b = resolveAudit(ctx.dir, args.new);
      return { text: compare(a.db, b.db) };
    },
  },
  {
    name: 'query_sql',
    title: 'Query an audit with SQL',
    description: `Runs one read-only SQLite SELECT (or WITH ... SELECT) on an audit's crawl.db and returns columns and rows, at most ${SQL_ROW_CAP} rows, stopped after ${SQL_TIMEOUT_MS / 1000} seconds. Use it for questions the other tools do not answer.\n\n${SCHEMA_DOC}`,
    inputSchema: {
      type: 'object',
      properties: { audit: auditProp(), sql: { type: 'string', minLength: 1, description: "One SELECT statement, for example: select url, word_count from urls where internal = 1 and kind = 'page' and indexable = 1 order by word_count limit 20" } },
      required: ['audit', 'sql'],
      additionalProperties: false,
    },
    annotations: READ,
    run: async (args, ctx, extra) => {
      const audit = resolveAudit(ctx.dir, args.audit);
      const sql = checkSql(args.sql as string);
      const result = await runSql(audit.db, sql, extra.signal);
      let rows = result.rows.map((r) => r.map(cell));
      let truncated = result.truncated;
      // Keep the answer small enough for a model's context.
      while (rows.length > 1 && JSON.stringify(rows).length > MAX_TEXT) {
        rows = rows.slice(0, Math.floor(rows.length / 2));
        truncated = true;
      }
      return { audit: audit.id, columns: result.columns, rowCount: rows.length, truncated, rows };
    },
  },
  {
    name: 'run_audit',
    title: 'Run a new audit',
    description: `Crawls a website now, analyses it and saves a new audit, then returns its summary (the same as audit_summary). Takes from under a minute to many minutes depending on max_pages and the site. Obeys robots.txt and refuses private network addresses. Only crawl sites the user asked about. max_pages defaults to ${DEFAULT_MAX_PAGES}, at most ${MAX_PAGES_CAP}.`,
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', minLength: 1, description: 'The site address, for example "https://example.com" or "example.com".' },
        max_pages: { type: 'integer', minimum: 1, maximum: MAX_PAGES_CAP, default: DEFAULT_MAX_PAGES, description: `Pages to read (default ${DEFAULT_MAX_PAGES}, at most ${MAX_PAGES_CAP}).` },
        render: { type: 'boolean', default: false, description: 'Open every page in the local Chrome and audit it after JavaScript ran, to find content AI crawlers miss. Needs Chrome, Chromium, Brave or Edge installed. Much slower.' },
      },
      required: ['url'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    run: async (args, ctx, extra) => {
      const input = (args.url as string).trim();
      let target: URL;
      try {
        target = new URL(/^https?:\/\//i.test(input) ? input : `https://${input}`);
      } catch {
        throw new ToolError(`"${input}" is not a valid address.`);
      }
      if (!/^https?:$/.test(target.protocol) || !target.hostname.includes('.')) throw new ToolError(`"${input}" is not a website address.`);
      const maxPages = (args.max_pages as number | undefined) ?? DEFAULT_MAX_PAGES;
      const root = path.resolve(ctx.dir);
      mkdirSync(root, { recursive: true });
      const name = auditFolderName(target.hostname, root);
      const out = path.join(root, name);
      const cliArgs = [target.href, '--quiet', '--max-pages', String(maxPages), '--out', out];
      if (args.render) cliArgs.push('--render');
      const started = Date.now();
      const beat = setInterval(() => extra.progress(`Crawling ${target.hostname}: ${Math.round((Date.now() - started) / 1000)} s`), 10_000);
      let result: CliResult;
      try {
        result = await (ctx.runCli ?? defaultRunCli(ctx))(cliArgs, extra.signal);
      } finally {
        clearInterval(beat);
      }
      if (extra.signal.aborted) throw new ToolError('Cancelled. Run the same audit again to start over.');
      if (result.code !== 0) {
        const why = `${result.stderr}\n${result.stdout}`.trim().split('\n').slice(-8).join('\n');
        throw new ToolError(`The crawl failed (exit code ${result.code}).${why ? `\n${why}` : ''}`);
      }
      const audit = resolveAudit(root, name);
      return withStore(audit.db, (store) => ({ ...compactSummary(audit, store), seconds: Math.round((Date.now() - started) / 1000), reportHtml: path.join(audit.folder, 'report.html') }));
    },
  },
];

const TOOL_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

export function toolList(): { name: string; title: string; description: string; inputSchema: InputSchema; annotations: Tool['annotations'] }[] {
  return TOOLS.map(({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema, annotations }));
}

// ---------------------------------------------------------------------------
// JSON-RPC.

const ok = (id: JsonRpcId, result: unknown): JsonRpcResponse => ({ jsonrpc: '2.0', id, result });
const fail = (id: JsonRpcId | null, code: number, message: string, data?: unknown): JsonRpcResponse => ({ jsonrpc: '2.0', id, error: data === undefined ? { code, message } : { code, message, data } });
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (value: unknown) => ({ content: [{ type: 'text', text: typeof value === 'object' && value !== null && 'text' in value && Object.keys(value).length === 1 ? String((value as { text: string }).text) : JSON.stringify(value) }] });

async function callTool(id: JsonRpcId, params: Record<string, unknown>, ctx: McpContext, signal: AbortSignal): Promise<JsonRpcResponse | null> {
  if (typeof params.name !== 'string') return fail(id, INVALID_PARAMS, 'params.name must be the tool name');
  const tool = TOOL_BY_NAME.get(params.name);
  if (!tool) return fail(id, INVALID_PARAMS, `Unknown tool: ${params.name}`);
  if (params.arguments !== undefined && !isObject(params.arguments)) return fail(id, INVALID_PARAMS, 'params.arguments must be an object');
  const args = (params.arguments ?? {}) as Record<string, unknown>;
  const meta = isObject(params._meta) ? params._meta : {};
  const token = meta.progressToken;
  let step = 0;
  const progress = (message: string) => {
    if ((typeof token === 'string' || typeof token === 'number') && ctx.notify) ctx.notify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress: ++step, message } });
  };
  // Invalid arguments are tool execution errors, so the model can read them and try again.
  const invalid = validate(args, tool.inputSchema);
  if (invalid) return ok(id, { ...text(`Invalid arguments for ${tool.name}: ${invalid}`), isError: true });
  try {
    const value = await tool.run(args, ctx, { signal, progress });
    if (signal.aborted) return null;
    return ok(id, text(value));
  } catch (error) {
    if (signal.aborted) return null;
    const message = error instanceof ToolError ? error.message : `${tool.name} failed: ${(error as Error).message}`;
    if (!(error instanceof ToolError)) console.error(error);
    return ok(id, { ...text(message), isError: true });
  }
}

/**
 * Handles one parsed JSON-RPC message. Returns the response to send, or null for
 * notifications, client responses and cancelled requests.
 */
export async function handleMessage(msg: unknown, ctx: McpContext): Promise<JsonRpcResponse | null> {
  if (Array.isArray(msg)) return fail(null, INVALID_REQUEST, 'Batched requests are not supported');
  if (!isObject(msg) || msg.jsonrpc !== '2.0') return fail(isObject(msg) && (typeof msg.id === 'string' || typeof msg.id === 'number') ? msg.id : null, INVALID_REQUEST, 'Not a JSON-RPC 2.0 message');
  const hasId = 'id' in msg;
  const id = msg.id;
  if (typeof msg.method !== 'string') {
    // A response from the client. This server sends no requests, so there is nothing to match.
    if (hasId && ('result' in msg || 'error' in msg)) return null;
    return fail(typeof id === 'string' || typeof id === 'number' ? id : null, INVALID_REQUEST, 'method must be a string');
  }
  if (msg.params !== undefined && !isObject(msg.params)) {
    return hasId && (typeof id === 'string' || typeof id === 'number') ? fail(id, INVALID_PARAMS, 'params must be an object') : null;
  }
  const params = (msg.params ?? {}) as Record<string, unknown>;
  const method = msg.method;

  if (!hasId) {
    // Notifications get no response.
    if (method === 'notifications/cancelled' && (typeof params.requestId === 'string' || typeof params.requestId === 'number')) ctx.inflight?.get(params.requestId)?.abort();
    return null;
  }
  if (typeof id !== 'string' && typeof id !== 'number') return fail(null, INVALID_REQUEST, 'id must be a string or a number');

  // Stateless protocol (2026-07-28 and later): each request names its version in _meta.
  const meta = isObject(params._meta) ? params._meta : {};
  const requested = meta[META_VERSION];
  if (requested !== undefined && (typeof requested !== 'string' || !PROTOCOL_VERSIONS.includes(requested))) {
    return fail(id, UNSUPPORTED_VERSION, 'Unsupported protocol version', { supported: PROTOCOL_VERSIONS, requested });
  }
  const stateless = requested !== undefined;
  const wrap = (res: JsonRpcResponse | null): JsonRpcResponse | null => {
    if (!res || !stateless || !isObject(res.result)) return res;
    return { ...res, result: { resultType: 'complete', ...res.result, _meta: { ...(isObject(res.result._meta) ? res.result._meta : {}), 'io.modelcontextprotocol/serverInfo': SERVER_INFO } } };
  };

  switch (method) {
    case 'initialize': {
      const asked = params.protocolVersion;
      // Agree on the client's version when known; otherwise offer ours and let the client decide.
      const protocolVersion = typeof asked === 'string' && PROTOCOL_VERSIONS.includes(asked) ? asked : HANDSHAKE_VERSION;
      return ok(id, { protocolVersion, capabilities: CAPABILITIES, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS });
    }
    case 'server/discover':
      return wrap(ok(id, { supportedVersions: PROTOCOL_VERSIONS, capabilities: CAPABILITIES, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS }));
    case 'ping':
      return wrap(ok(id, {}));
    case 'tools/list':
      // One page holds every tool, so any cursor is the end of the list.
      return wrap(ok(id, { tools: toolList() }));
    case 'tools/call': {
      ctx.inflight ??= new Map();
      const controller = new AbortController();
      ctx.inflight.set(id, controller);
      try {
        return wrap(await callTool(id, params, ctx, controller.signal));
      } finally {
        ctx.inflight.delete(id);
      }
    }
    default:
      return fail(id, METHOD_NOT_FOUND, `Method not found: ${method}`);
  }
}

/** Parses one line from stdin and handles it. */
export async function handleLine(line: string, ctx: McpContext): Promise<JsonRpcResponse | null> {
  let msg: unknown;
  try {
    msg = JSON.parse(line);
  } catch {
    return fail(null, PARSE_ERROR, 'Parse error: each line must be one JSON-RPC message');
  }
  try {
    return await handleMessage(msg, ctx);
  } catch (error) {
    console.error(error);
    const id = isObject(msg) && (typeof msg.id === 'string' || typeof msg.id === 'number') ? msg.id : null;
    return fail(id, INTERNAL_ERROR, `Internal error: ${(error as Error).message}`);
  }
}

const MCP_HELP = `shubi mcp: Model Context Protocol server (stdio) for AI assistants

Usage:
  shubi mcp [--dir <folder>]

Options:
  --dir <folder>   Folder that holds the audits (default ./shubi-audits)

Add it to Claude Code:  claude mcp add shubi -- npx -y shubi mcp --dir /path/to/shubi-audits
`;

export async function runMcp(args: string[]): Promise<void> {
  let dir = 'shubi-audits';
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--dir') {
      const v = args[++i];
      if (!v) {
        console.error('Error: --dir needs a value');
        process.exit(1);
      }
      dir = v;
    } else if (a === '-h' || a === '--help') {
      process.stderr.write(MCP_HELP);
      return;
    } else {
      console.error(`Error: unknown option ${a}. Run shubi mcp --help`);
      process.exit(1);
    }
  }
  // stdout carries protocol messages only. Anything that logs goes to stderr instead.
  const toStderr = (...a: unknown[]) => console.error(...a);
  console.log = toStderr;
  console.info = toStderr;
  console.debug = toStderr;
  const send = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);
  process.stdout.on('error', () => process.exit(0));

  const ctx: McpContext = { dir: path.resolve(dir), notify: send, inflight: new Map(), children: new Set() };
  console.error(`shubi mcp ${VERSION}: serving audits from ${ctx.dir}`);
  const pending = new Set<Promise<void>>();
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    const p = handleLine(line, ctx)
      .then((res) => {
        if (res) send(res);
      })
      .catch((error) => console.error(error));
    pending.add(p);
    void p.finally(() => pending.delete(p));
  }
  // The client closed stdin: stop running crawls (they can be continued from the CLI) and finish.
  for (const c of ctx.inflight!.values()) c.abort();
  for (const child of ctx.children!) child.kill('SIGINT');
  await Promise.allSettled([...pending]);
}
