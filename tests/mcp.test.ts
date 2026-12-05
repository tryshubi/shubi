// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Shubi (https://tryshubi.com). Part of shubi: https://github.com/tryshubi/shubi
// Keep this notice and the attributions listed in NOTICE (AGPL-3.0 section 7 terms).
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SiteInfo } from '../src/crawl.ts';
import { checkSql, handleLine, handleMessage, resolveAudit } from '../src/mcp.ts';
import type { JsonRpcResponse, McpContext } from '../src/mcp.ts';
import { Store } from '../src/store.ts';

const root = mkdtempSync(path.join(os.tmpdir(), 'shubi-mcp-'));
const dir = path.join(root, 'audits');
const ctx: McpContext = { dir };

function site(startedAt: string, probe: boolean): SiteInfo {
  return {
    target: 'https://example.com/', home: 'https://example.com/', host: 'example.com', startedAt, finishedAt: startedAt,
    options: { maxPages: 200, maxDepth: 25, concurrency: 4, delayMs: 150, checkExternal: true, maxExternal: 2000, maxResources: 3000, userAgent: 'shubi-test', obeyRobots: true, allowPrivate: false, exclude: null, render: false, probeBots: probe },
    robots: { url: 'https://example.com/robots.txt', status: 200, found: true, sitemaps: [], unknownLines: 0, cloudflareManaged: false, contentSignals: [], bots: [{ token: 'GPTBot', vendor: 'OpenAI', purpose: 'training', allowed: false }, { token: 'OAI-SearchBot', vendor: 'OpenAI', purpose: 'search', allowed: true }] },
    protection: ['Cloudflare'],
    botProbe: probe ? [{ token: 'Browser', vendor: '-', purpose: 'control', status: 200, verdict: 'same', signals: [] }, { token: 'OAI-SearchBot', vendor: 'OpenAI', purpose: 'search', status: 403, verdict: 'blocked', signals: [] }] : null,
    sitemaps: [], sitemapUrlTotal: 0, httpVariant: null, wwwVariant: null, certificate: null, hsts: true, llms: { status: 404, found: false }, stoppedAtLimit: false,
  };
}

/** A small crawl file written by hand: home, /about, a 404 and a link between them. */
function makeAudit(name: string, startedAt: string, fixed: boolean): void {
  const folder = path.join(dir, name);
  mkdirSync(folder, { recursive: true });
  const store = new Store(path.join(folder, 'crawl.db'));
  store.setMeta('site', site(startedAt, fixed));
  const page = (url: string, depth: number, fields: Record<string, string | number | null>) => {
    const id = store.addUrl(url, 'page', true, depth, 'link');
    store.update(id, { state: 'done', is_html: 1, indexable: 1, ...fields });
    return id;
  };
  const home = page('https://example.com/', 0, { status: 200, title: 'Example home', word_count: 400, jsonld_types: 'WebSite', ms: 120 });
  const about = page('https://example.com/about', 1, { status: 200, title: 'About Example', word_count: 90, ms: 80 });
  const gone = page('https://example.com/gone', 1, { status: 404, is_html: 0, indexable: 0, index_reason: 'HTTP 404' });
  store.addLink(home, about, 'a', 'About us', false);
  store.addLink(home, gone, 'a', 'Old page', false);
  store.addLink(about, home, 'a', 'Home', false);
  store.flag('llms_missing', null);
  store.flag('low_word_count', about, '90 words');
  if (!fixed) {
    store.flag('page_4xx', gone, 'HTTP 404');
    store.flag('broken_internal_link', home, 'links to https://example.com/gone (HTTP 404)');
  } else store.flag('ai_bot_firewalled', null, 'OAI-SearchBot: blocked (HTTP 403)');
  store.close();
}

let nextId = 1;
async function call(method: string, params?: unknown): Promise<JsonRpcResponse> {
  const res = await handleMessage({ jsonrpc: '2.0', id: nextId++, method, ...(params === undefined ? {} : { params }) }, ctx);
  return res!;
}
async function tool(name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; text: string; json: any }> {
  const res = await call('tools/call', { name, arguments: args });
  expect(res.error).toBeUndefined();
  const result = res.result as { content: { type: string; text: string }[]; isError?: boolean };
  const text = result.content[0].text;
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Markdown or an error message
  }
  return { isError: Boolean(result.isError), text, json };
}

beforeAll(() => {
  makeAudit('example.com-2026-11-01', '2026-11-01T10:00:00.000Z', false);
  makeAudit('example.com-2026-12-01', '2026-12-01T10:00:00.000Z', true);
  mkdirSync(path.join(root, 'outside'), { recursive: true });
  new Store(path.join(root, 'outside', 'crawl.db')).close();
  symlinkSync(path.join(root, 'outside'), path.join(dir, 'link-out'));
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('protocol', () => {
  it('negotiates the version on initialize', async () => {
    const res = await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    expect(res.result).toMatchObject({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'shubi' } });
    const unknown = await call('initialize', { protocolVersion: '1999-01-01', capabilities: {} });
    expect((unknown.result as { protocolVersion: string }).protocolVersion).toBe('2025-11-25');
  });

  it('answers notifications with nothing and pings with an empty result', async () => {
    expect(await handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, ctx)).toBeNull();
    expect((await call('ping')).result).toEqual({});
  });

  it('serves stateless requests and refuses unknown versions', async () => {
    const res = await call('tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } });
    expect(res.result).toMatchObject({ resultType: 'complete' });
    const bad = await call('tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '1900-01-01' } });
    expect(bad.error).toMatchObject({ code: -32022, data: { requested: '1900-01-01' } });
  });

  it('returns JSON-RPC errors for broken messages', async () => {
    expect((await handleLine('{not json', ctx))!.error!.code).toBe(-32700);
    expect((await handleMessage([{ jsonrpc: '2.0', id: 1, method: 'ping' }], ctx))!.error!.code).toBe(-32600);
    expect((await handleMessage({ id: 1, method: 'ping' }, ctx))!.error!.code).toBe(-32600);
    expect((await call('resources/list')).error!.code).toBe(-32601);
    expect((await call('tools/call', { name: 'nope', arguments: {} })).error!.code).toBe(-32602);
    expect((await call('tools/call', { name: 'list_audits', arguments: 'x' })).error!.code).toBe(-32602);
    expect((await call('tools/call', 5)).error!.code).toBe(-32602);
  });

  it('lists every tool with a JSON Schema', async () => {
    const { tools } = (await call('tools/list')).result as { tools: { name: string; description: string; inputSchema: { type: string } }[] };
    expect(tools.map((t) => t.name)).toEqual(['list_audits', 'audit_summary', 'list_issues', 'pages_with_issue', 'page_details', 'ai_access', 'compare_audits', 'query_sql', 'run_audit']);
    for (const t of tools) {
      expect(t.inputSchema.type).toBe('object');
      expect(t.description.length).toBeGreaterThan(40);
    }
  });
});

describe('tools', () => {
  it('lists audits newest first', async () => {
    const { json } = await tool('list_audits');
    const ids = json.audits.map((a: { audit: string }) => a.audit);
    expect(ids.slice(0, 2)).toEqual(['example.com-2026-12-01', 'example.com-2026-11-01']);
    expect(json.audits[1]).toMatchObject({ host: 'example.com', pages: 3, healthPct: 33 });
    expect(typeof json.audits[0].aiReadiness).toBe('number');
  });

  it('summarises an audit', async () => {
    const { json } = await tool('audit_summary', { audit: 'example.com-2026-11-01' });
    expect(json.totals.pages).toBe(3);
    expect(json.topIssues.map((i: { id: string }) => i.id)).toContain('broken_internal_link');
    expect(json.aiReadiness.notTested[0]).toContain('--probe-bots');
  });

  it('lists issues with filters and the pages behind one', async () => {
    const errors = await tool('list_issues', { audit: 'example.com-2026-11-01', severity: 'error' });
    expect(errors.json.issues.map((i: { id: string }) => i.id).sort()).toEqual(['broken_internal_link', 'page_4xx']);
    const pages = await tool('pages_with_issue', { audit: 'example.com-2026-11-01', issue_id: 'page_4xx' });
    expect(pages.json.rows).toEqual([{ url: 'https://example.com/gone', detail: 'HTTP 404' }]);
    expect((await tool('pages_with_issue', { audit: 'example.com-2026-11-01', issue_id: 'made_up' })).isError).toBe(true);
  });

  it('shows one page in full', async () => {
    const { json } = await tool('page_details', { audit: 'example.com-2026-11-01', url: 'https://example.com' });
    expect(json.page).toMatchObject({ url: 'https://example.com/', status: 200, title: 'Example home', jsonld_types: 'WebSite' });
    expect(json.inlinks).toBe(1);
    expect(json.issues.map((i: { id: string }) => i.id)).toEqual(['broken_internal_link']);
    expect((await tool('page_details', { audit: 'example.com-2026-11-01', url: 'https://example.com/nowhere' })).isError).toBe(true);
  });

  it('reports AI crawler access', async () => {
    const { json } = await tool('ai_access', { audit: 'example.com-2026-12-01' });
    expect(json.bots).toContainEqual({ token: 'OAI-SearchBot', vendor: 'OpenAI', purpose: 'search', robotsTxt: 'allowed', probe: 'blocked', probeStatus: 403 });
    expect(json.firewallOrCdn).toEqual(['Cloudflare']);
    expect(json.issues.map((i: { id: string }) => i.id)).toContain('ai_bot_firewalled');
    const old = await tool('ai_access', { audit: 'example.com-2026-11-01' });
    expect(old.json.probe.ran).toBe(false);
  });

  it('compares two audits', async () => {
    const { text } = await tool('compare_audits', { old: 'example.com-2026-11-01', new: 'example.com-2026-12-01' });
    expect(text).toContain('| Broken internal links | error | 1 | 0 | 1 | 0 |');
  });

  it('runs read-only SQL only', async () => {
    const ok = await tool('query_sql', { audit: 'example.com-2026-11-01', sql: "select url, status from urls where kind = 'page' order by url; " });
    expect(ok.json.columns).toEqual(['url', 'status']);
    expect(ok.json.rows[0]).toEqual(['https://example.com/', 200]);
    for (const sql of ['delete from urls', 'select 1; delete from urls', 'pragma table_info(urls)', "attach 'x' as y"]) {
      expect((await tool('query_sql', { audit: 'example.com-2026-11-01', sql })).isError).toBe(true);
    }
    // WITH can lead into a write; the read-only connection refuses it.
    const write = await tool('query_sql', { audit: 'example.com-2026-11-01', sql: 'with x as (select 1) delete from urls' });
    expect(write.isError).toBe(true);
    expect((await tool('query_sql', { audit: 'example.com-2026-11-01', sql: 'select count(*) as n from urls' })).json.rows).toEqual([[3]]);
    expect(checkSql("select ';' as semi -- ; trailing")).toContain("';'");
  });

  it('caps SQL results at 500 rows', async () => {
    const { json } = await tool('query_sql', { audit: 'example.com-2026-11-01', sql: 'with recursive n(i) as (select 1 union all select i + 1 from n where i < 900) select i from n' });
    expect(json.rowCount).toBe(500);
    expect(json.truncated).toBe(true);
  });

  it('refuses audit ids outside the folder', async () => {
    for (const audit of ['../outside', '/etc', 'link-out', 'missing']) {
      const r = await tool('audit_summary', { audit });
      expect(r.isError).toBe(true);
    }
    expect(() => resolveAudit(dir, '../outside')).toThrow();
  });

  it('reports invalid arguments as tool errors', async () => {
    expect((await tool('audit_summary', {})).isError).toBe(true);
    expect((await tool('list_issues', { audit: 'example.com-2026-11-01', severity: 'fatal' })).isError).toBe(true);
    expect((await tool('run_audit', { url: 'example.com', max_pages: 5000 })).isError).toBe(true);
    expect((await tool('run_audit', { url: 'example.com', ignore_robots: true })).isError).toBe(true);
  });

  it('runs a crawl through the CLI with safe options', async () => {
    const seen: string[][] = [];
    const runCtx: McpContext = {
      dir,
      runCli: async (args) => {
        seen.push(args);
        const out = args[args.indexOf('--out') + 1];
        mkdirSync(out, { recursive: true });
        const store = new Store(path.join(out, 'crawl.db'));
        store.setMeta('site', site(new Date().toISOString(), false));
        store.close();
        return { code: 0, stdout: '', stderr: '' };
      },
    };
    const res = await handleMessage({ jsonrpc: '2.0', id: 'run', method: 'tools/call', params: { name: 'run_audit', arguments: { url: 'example.com', render: true } } }, runCtx);
    const result = res!.result as { content: { text: string }[]; isError?: boolean };
    expect(result.isError).toBeFalsy();
    expect(seen[0].slice(0, 4)).toEqual(['https://example.com/', '--quiet', '--max-pages', '200']);
    expect(seen[0]).toContain('--render');
    expect(seen[0].some((a) => a === '--ignore-robots' || a === '--probe-bots')).toBe(false);
    expect(JSON.parse(result.content[0].text).host).toBe('example.com');

    const failing: McpContext = { dir, runCli: async () => ({ code: 1, stdout: '', stderr: 'Error: could not reach the site' }) };
    const bad = await handleMessage({ jsonrpc: '2.0', id: 'run2', method: 'tools/call', params: { name: 'run_audit', arguments: { url: 'https://example.org' } } }, failing);
    expect((bad!.result as { isError: boolean; content: { text: string }[] }).content[0].text).toContain('could not reach the site');
  });
});

describe('stdio server', () => {
  it('speaks newline-delimited JSON-RPC and keeps stdout clean', async () => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', "const { runMcp } = await import('./src/mcp.ts'); await runMcp(process.argv.slice(1));", '--', '--dir', dir], { cwd: path.resolve(import.meta.dirname, '..'), stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    const lines = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_audits', arguments: {} } },
    ];
    child.stdin.write(`${lines.map((l) => JSON.stringify(l)).join('\n')}\nnot json\n`);
    child.stdin.end();
    await new Promise((resolve) => child.on('close', resolve));
    const messages = out.trim().split('\n').map((l) => JSON.parse(l));
    expect(messages).toHaveLength(4);
    const byId = new Map(messages.map((m) => [m.id, m]));
    expect(byId.get(1).result.protocolVersion).toBe('2025-11-25');
    expect(byId.get(2).result.tools).toHaveLength(9);
    expect(JSON.parse(byId.get(3).result.content[0].text).audits.length).toBeGreaterThanOrEqual(2);
    expect(byId.get(null).error.code).toBe(-32700);
  }, 20_000);
});
