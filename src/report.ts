// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Shubi (https://tryshubi.com). Part of shubi: https://github.com/tryshubi/shubi
// Keep this notice and the attributions listed in NOTICE (AGPL-3.0 section 7 terms).
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { ISSUES, summarise } from './issues.ts';
import type { SpeedRow } from './pagespeed.ts';
import type { IssueDef, Severity, Summary } from './issues.ts';
import { Store } from './store.ts';
import { AUDIT_VERSION } from './crawl.ts';
import { logsSection, writeLedgerCsv } from './logs.ts';
import { citationsSection } from './citations.ts';
import { askSection } from './ask.ts';

// Outputs of one crawl: a single-file HTML report for reading and CSV files for working.

const e = (s: unknown): string => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const num = (n: number): string => n.toLocaleString('en-US');
const SEVERITY_LABEL: Record<Severity, string> = { error: 'Error', warning: 'Warning', notice: 'Notice' };
const URLS_PER_ISSUE = 200;

function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? '' : String(v);
  // Cells from a crawled site must never run as spreadsheet formulas.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function writeCsv(file: string, header: string[], rows: Record<string, unknown>[]): void {
  writeFileSync(file, `﻿${[header.join(','), ...rows.map((r) => header.map((h) => csvCell(r[h])).join(','))].join('\n')}\n`);
}

export function writeCsvs(store: Store, dir: string): string[] {
  const pageCols = ['url', 'status', 'indexable', 'index_reason', 'depth', 'inlinks', 'in_sitemap', 'title', 'title_length', 'description', 'description_length', 'h1', 'h1_count', 'h2_count', 'canonical', 'meta_robots', 'x_robots', 'lang', 'word_count', 'bytes', 'ms', 'encoding', 'jsonld_types', 'link_count', 'img_no_alt', 'final_url', 'error', 'content_type', 'source'];
  writeCsv(
    path.join(dir, 'pages.csv'),
    pageCols,
    store.all(`select u.*, length(u.title) as title_length, length(u.description) as description_length, (select count(distinct l.from_id) from links l where l.to_id = u.id and l.type = 'a') as inlinks from urls u where u.internal = 1 and u.kind = 'page' and u.state != 'queued' order by u.depth is null, u.depth, u.url`),
  );
  const severity = new Map(ISSUES.map((i) => [i.id, i]));
  writeCsv(
    path.join(dir, 'issues.csv'),
    ['severity', 'group', 'issue', 'url', 'detail', 'how_to_fix'],
    store.all<{ issue: string; url: string | null; detail: string | null }>('select i.issue, u.url, i.detail from issues i left join urls u on u.id = i.url_id order by i.issue, u.url').map((r) => {
      const d = severity.get(r.issue);
      return { severity: d?.severity, group: d?.group, issue: d?.title ?? r.issue, url: r.url ?? '(whole site)', detail: r.detail, how_to_fix: d?.fix };
    }),
  );
  writeCsv(
    path.join(dir, 'links.csv'),
    ['from', 'to', 'type', 'anchor', 'nofollow', 'target_internal', 'target_status', 'target_error'],
    store.all("select f.url as 'from', t.url as 'to', l.type, l.anchor, l.nofollow, t.internal as target_internal, t.status as target_status, t.error as target_error from links l join urls f on f.id = l.from_id join urls t on t.id = l.to_id order by f.url"),
  );
  writeCsv(
    path.join(dir, 'redirects.csv'),
    ['url', 'status', 'hops', 'final_url', 'final_status', 'chain'],
    store.all("select u.url, u.status, json_array_length(u.redirect_chain) as hops, u.final_url, (select t.status from urls t where t.url = u.final_url) as final_status, u.redirect_chain as chain from urls u where u.redirect_chain is not null and u.internal = 1 order by hops desc, u.url"),
  );
  writeCsv(
    path.join(dir, 'resources.csv'),
    ['url', 'kind', 'internal', 'status', 'error', 'bytes', 'encoding', 'cache_control', 'used_on_pages'],
    store.all("select u.url, u.kind, u.internal, u.status, u.error, u.bytes, u.encoding, u.cache_control, (select count(distinct l.from_id) from links l where l.to_id = u.id) as used_on_pages from urls u where u.kind != 'page' and u.state = 'done' order by u.kind, u.url"),
  );
  const files = ['pages.csv', 'issues.csv', 'links.csv', 'redirects.csv', 'resources.csv'];
  if (store.one("select 1 from sqlite_master where type = 'table' and name = 'ai_fetches'")) files.push(path.basename(writeLedgerCsv(store, dir)));
  return files;
}

function bars(rows: { label: string; n: number; tone?: string }[]): string {
  const max = Math.max(1, ...rows.map((r) => r.n));
  return `<div class="bars">${rows.map((r) => `<div class="bar"><span class="bl">${e(r.label)}</span><span class="bt"><i class="${r.tone ?? ''}" style="width:${Math.max(1, Math.round((r.n / max) * 100))}%"></i></span><span class="bn">${num(r.n)}</span></div>`).join('')}</div>`;
}

function issueBlock(store: Store, def: IssueDef, urls: number): string {
  const rows = store.all<{ url: string | null; detail: string | null }>('select u.url, i.detail from issues i left join urls u on u.id = i.url_id where i.issue = ? order by u.url limit ?', def.id, URLS_PER_ISSUE);
  const total = store.one<{ n: number }>('select count(*) as n from issues where issue = ?', def.id)!.n;
  const siteWide = rows.every((r) => r.url === null);
  const list = siteWide
    ? rows.filter((r) => r.detail).map((r) => `<p class="detail">${e(r.detail)}</p>`).join('')
    : `<table><thead><tr><th>Page</th><th>What was found</th></tr></thead><tbody>${rows.map((r) => `<tr><td class="u">${e(r.url ?? '(whole site)')}</td><td>${e(r.detail ?? '')}</td></tr>`).join('')}</tbody></table>${total > rows.length ? `<p class="more">Showing ${rows.length} of ${num(total)}. The full list is in issues.csv.</p>` : ''}`;
  return `<details class="issue ${def.severity}"><summary><span class="sev">${SEVERITY_LABEL[def.severity]}</span><span class="it">${e(def.title)}</span><span class="grp">${e(def.group)}</span><span class="cnt">${siteWide ? 'Site' : `${num(urls)} ${urls === 1 ? 'page' : 'pages'}`}</span></summary><div class="body"><p><b>Why it matters.</b> ${e(def.why)}</p><p><b>How to fix.</b> ${e(def.fix)}</p>${list}</div></details>`;
}

function ring(value: number | null, label: string, unit: string): string {
  const v = value ?? 0;
  return `<div class="ring" style="--p:${v};--c:${v >= 80 ? 'var(--good)' : v >= 50 ? 'var(--warn)' : 'var(--bad)'}"><div><div><b>${value ?? '–'}${value === null || unit !== '%' ? '' : '%'}</b><span>${e(label)}</span></div></div></div>`;
}

function aiSection(summary: Summary): string {
  const { ai } = summary;
  const rows = ai.parts.map((p) => `<tr><td><b>${e(p.issue.title)}</b><br><span class="note">${e(p.issue.fix)}</span></td><td>${e(p.affected)}</td><td class="tb">−${p.lost}</td></tr>`).join('');
  return `<h2>AI readiness${ai.score === null ? '' : `: ${ai.score} out of 100`}</h2><div class="card">${rows ? `<table><thead><tr><th>What holds the score back</th><th>Where</th><th>Points</th></tr></thead><tbody>${rows}</tbody></table>` : '<p class="none">Nothing in the tested checks holds the score back.</p>'}${ai.notTested.length ? `<p class="note"><b>Not tested in this run:</b> ${ai.notTested.map(e).join('; ')}.</p>` : ''}<p class="note">AI readiness measures whether AI assistants and their crawlers can reach, read and make sense of the site: crawler access, content in the HTML, identity, structured data and page structure. It does not measure whether any assistant actually mentions or recommends the brand; that needs real answers from those assistants. The weights are choices made by this tool, not ranking factors of any AI product.</p></div>`;
}

function speedSection(store: Store): string {
  if (!store.one("select 1 from sqlite_master where type = 'table' and name = 'pagespeed'")) return '';
  const rows = store.all<SpeedRow>('select * from pagespeed order by performance is null, performance');
  if (!rows.length) return '';
  const tone = (v: number | null, good: number, poor: number, higherIsBetter = false) => (v === null ? '' : (higherIsBetter ? v >= good : v <= good) ? 'tg' : (higherIsBetter ? v < poor : v > poor) ? 'tb' : 'tw');
  const s = (ms: number | null) => (ms === null ? '–' : `${(ms / 1000).toFixed(1)} s`);
  const body = rows
    .map((r) =>
      r.error
        ? `<tr><td class="u">${e(r.url)}</td><td colspan="5">Not measured: ${e(r.error)}</td></tr>`
        : `<tr><td class="u">${e(r.url)}</td><td class="${tone(r.performance, 90, 50, true)}"><b>${r.performance ?? '–'}</b></td><td class="${tone(r.lcp_ms, 2500, 4000)}">${s(r.lcp_ms)}</td><td class="${tone(r.cls, 0.1, 0.25)}">${r.cls ?? '–'}</td><td class="${tone(r.tbt_ms, 200, 600)}">${r.tbt_ms ?? '–'} ms</td><td>${r.field_verdict ? e(r.field_verdict.toLowerCase()) : r.source?.startsWith('Lighthouse') ? 'not collected' : 'not enough visitors'}</td></tr>`,
    )
    .join('');
  return `<h2>Page speed on a phone</h2><div class="card"><table class="speed"><thead><tr><th>Page</th><th>Score</th><th>LCP</th><th>CLS</th><th>Blocking time</th><th>Real visitors</th></tr></thead><tbody>${body}</tbody></table><p class="note">Measured with ${e([...new Set(rows.map((r) => r.source ?? 'Lighthouse'))].join(' and '))} (Lighthouse, phone emulation) for ${rows.length} sample page${rows.length === 1 ? '' : 's'}: the homepage and the most linked pages. Lab scores vary a few points between runs${rows.some((r) => r.source?.startsWith('Lighthouse')) ? ', and those from this machine depend on its speed and connection' : ''}. "Real visitors" is Google's data from Chrome users; it needs the PageSpeed Insights route and enough traffic on the page.</p></div>`;
}

export function reportHtml(store: Store, summary: Summary, preparedFor: string | null): string {
  const { site, totals, bySeverity } = summary;
  const date = new Date(site.finishedAt ?? site.startedAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
  const tone = (label: string) => (label.startsWith('2') ? 'good' : label.startsWith('3') ? 'warn' : 'bad');
  const passed = ISSUES.filter((i) => !summary.counts.some((c) => c.issue.id === i.id));
  const tile = (value: string, label: string, cls = '') => `<div class="tile ${cls}"><b>${value}</b><span>${label}</span></div>`;
  const section = (sev: Severity) => summary.counts.filter((c) => c.issue.severity === sev).map((c) => issueBlock(store, c.issue, c.urls)).join('') || `<p class="none">None found.</p>`;
  const facts: [string, string][] = [
    ['robots.txt', site.robots.found ? `Found. ${site.robots.sitemaps.length} sitemap${site.robots.sitemaps.length === 1 ? '' : 's'} named.` : `Not found${site.robots.status ? ` (HTTP ${site.robots.status})` : ''}`],
    ['Sitemaps', site.sitemaps.length ? site.sitemaps.map((m) => `${m.url} (${m.status === 200 ? `${num(m.urls)} ${m.type === 'index' ? 'files' : 'URLs'}` : m.status ? `HTTP ${m.status}` : 'no response'})`).slice(0, 8).join('; ') : 'None found'],
    ['http to https', site.httpVariant ? (site.httpVariant.redirectsToHttps ? 'Redirects to https' : `Does not redirect (HTTP ${site.httpVariant.status ?? 'none'})`) : 'Not tested'],
    ['www and non-www', site.wwwVariant ? (site.wwwVariant.sameSite ? 'Both lead to the same site' : `${site.wwwVariant.url} does not lead to the site`) : 'Not tested'],
    ['Certificate', site.certificate ? `Expires ${site.certificate.validTo.slice(0, 10)} (${site.certificate.daysLeft} days), ${site.certificate.protocol ?? 'protocol unknown'}` : 'Not tested'],
    ['AI crawlers in robots.txt', site.robots.bots.filter((b) => !b.allowed).length ? `Blocked: ${site.robots.bots.filter((b) => !b.allowed).map((b) => b.token).join(', ')}` : 'All known crawlers allowed'],
    ['Firewall or CDN', site.protection.length ? site.protection.join(', ') : 'None detected'],
    ['AI crawler probe', site.botProbe ? site.botProbe.map((b) => `${b.token}: ${b.verdict}`).join(', ') : 'Not run (--probe-bots)'],
    ['llms.txt', site.llms.found ? 'Found' : 'Not found'],
    ['Average response', summary.avgMs === null ? 'Not measured' : `${num(summary.avgMs)} ms for the HTML, from this machine`],
  ];
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="generator" content="shubi ${AUDIT_VERSION} by Shubi (https://github.com/tryshubi/shubi)"><title>AI visibility audit: ${e(site.host)}</title><style>
:root{--bg:#f7f6f3;--surface:#fff;--ink:#0a0a0a;--muted:#6b6b6b;--line:#e6e4df;--blue:#0a62ff;--good:#2fa84f;--warn:#e8930c;--bad:#e03a3a}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 Inter,-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif}
.wrap{max-width:1040px;margin:0 auto;padding:32px 20px 64px}.eyebrow{font:600 11px/1 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.12em;text-transform:uppercase;color:var(--muted)}
h1{font-size:34px;line-height:1.1;margin:10px 0 6px;letter-spacing:-.02em}h2{font-size:20px;margin:40px 0 12px;letter-spacing:-.01em}.sub{color:var(--muted);margin:0}
.rings{display:flex;gap:16px;flex-wrap:wrap}
.hero{display:grid;grid-template-columns:auto 1fr;gap:28px;align-items:center;background:linear-gradient(135deg,#0b1220,#10224a);color:#fff;border-radius:20px;padding:28px;margin-top:24px}
.ring{width:132px;height:132px;border-radius:50%;display:grid;place-items:center;background:conic-gradient(var(--c) calc(var(--p)*1%),rgba(255,255,255,.14) 0)}.ring>div{width:104px;height:104px;border-radius:50%;background:#0d1a36;display:grid;place-items:center;text-align:center}
.ring b{font-size:34px;line-height:1}.ring span{display:block;font-size:10px;line-height:1.2;opacity:.7;padding:0 8px}.hero p{margin:0 0 6px;opacity:.85}.hero strong{font-size:20px}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-top:16px}.tile{background:var(--surface);border:1px solid var(--line);border-radius:14px;padding:14px 16px}
.tile b{display:block;font-size:26px;letter-spacing:-.02em}.tile span{color:var(--muted);font-size:13px}.tile.error b{color:var(--bad)}.tile.warning b{color:var(--warn)}.tile.notice b{color:var(--blue)}
.card{background:var(--surface);border:1px solid var(--line);border-radius:14px;padding:18px}.two{display:grid;grid-template-columns:1fr 1fr;gap:12px}
.bar{display:grid;grid-template-columns:150px 1fr 70px;gap:10px;align-items:center;margin:7px 0;font-size:14px}.bt{background:#efede8;border-radius:6px;height:12px;overflow:hidden}.bt i{display:block;height:100%;background:var(--blue);border-radius:6px}
.bt i.good{background:var(--good)}.bt i.warn{background:var(--warn)}.bt i.bad{background:var(--bad)}.bn{text-align:right;font-variant-numeric:tabular-nums}
dl{display:grid;grid-template-columns:170px 1fr;gap:8px 16px;margin:0}dt{color:var(--muted)}dd{margin:0;word-break:break-word}
details.issue{background:var(--surface);border:1px solid var(--line);border-left:4px solid var(--line);border-radius:12px;margin:8px 0}details.error{border-left-color:var(--bad)}details.warning{border-left-color:var(--warn)}details.notice{border-left-color:var(--blue)}
summary{display:grid;grid-template-columns:76px 1fr auto auto;gap:12px;align-items:center;padding:13px 16px;cursor:pointer;list-style:none}summary::-webkit-details-marker{display:none}
.sev{font:600 10px/1 ui-monospace,Menlo,monospace;letter-spacing:.08em;text-transform:uppercase}.error .sev{color:var(--bad)}.warning .sev{color:var(--warn)}.notice .sev{color:var(--blue)}
.it{font-weight:600}.grp{color:var(--muted);font-size:13px}.cnt{font-variant-numeric:tabular-nums;font-weight:600;white-space:nowrap}.body{padding:0 16px 16px;border-top:1px solid var(--line)}
table{width:100%;border-collapse:collapse;font-size:13px;margin-top:8px}th{text-align:left;color:var(--muted);font-weight:500;border-bottom:1px solid var(--line);padding:6px 8px 6px 0}td{padding:6px 8px 6px 0;border-bottom:1px solid #f1efea;vertical-align:top;word-break:break-word}td.u{width:46%;font-family:ui-monospace,Menlo,monospace;font-size:12px}
.tg{color:var(--good)}.tw{color:var(--warn)}.tb{color:var(--bad)}table.speed td.u{width:44%}
.more,.none,.note{color:var(--muted);font-size:13px}.detail{font-family:ui-monospace,Menlo,monospace;font-size:13px}.pass{columns:2;font-size:13px;color:var(--muted);padding-left:18px}
@media(max-width:720px){.hero,.two{grid-template-columns:1fr}summary{grid-template-columns:70px 1fr auto}.grp{display:none}.bar{grid-template-columns:110px 1fr 54px}dl{grid-template-columns:1fr}.pass{columns:1}}
@media print{body{background:#fff}details.issue{break-inside:avoid}.hero{-webkit-print-color-adjust:exact;print-color-adjust:exact}}
</style></head><body><div class="wrap">
<div class="eyebrow">Shubi · AI visibility and site audit</div><h1>${e(site.host)}</h1><p class="sub">${preparedFor ? `Prepared for ${e(preparedFor)}. ` : ''}Crawled ${e(date)}. ${num(totals.pages)} pages read${site.stoppedAtLimit ? `, stopped at the page limit with ${num(totals.notCrawled)} more found` : ''}.</p>${(site.notes ?? []).map((n) => `<p class="sub"><strong>Note:</strong> ${e(n)}</p>`).join('')}
<div class="hero"><div class="rings">${ring(summary.ai.score, 'AI readiness', '/100')}${ring(summary.health.pct, 'pages without errors', '%')}</div>
<div><p><strong>${summary.ai.score === null ? 'AI readiness could not be scored.' : summary.ai.score >= 80 ? 'AI assistants can read and understand most of this site.' : summary.ai.score >= 50 ? 'AI assistants can read this site, with gaps that hold it back.' : 'AI assistants will struggle to read, understand or trust this site.'}</strong></p><p>${num(summary.health.pagesWithoutErrors)} of ${num(totals.pages)} pages have no technical errors. ${bySeverity.error.issues} kinds of error, ${bySeverity.warning.issues} kinds of warning and ${bySeverity.notice.issues} notices were found.</p><p>${num(totals.indexable)} pages can be indexed.</p></div></div>
<div class="tiles">${tile(num(totals.pages), 'Pages crawled')}${tile(num(totals.indexable), 'Indexable pages')}${tile(String(bySeverity.error.issues), 'Error types', 'error')}${tile(String(bySeverity.warning.issues), 'Warning types', 'warning')}${tile(String(bySeverity.notice.issues), 'Notices', 'notice')}${tile(num(totals.images + totals.resources), 'Images and files checked')}${tile(num(totals.external), 'Outside links checked')}</div>
${aiSection(summary)}${logsSection(store)}${citationsSection(store)}${askSection(store)}<h2>Crawl overview</h2><div class="two"><div class="card"><div class="eyebrow">Page responses</div>${bars(summary.status.map((s) => ({ label: s.label, n: s.n, tone: tone(s.label) })))}${totals.blocked ? `<p class="note">${num(totals.blocked)} pages were blocked by robots.txt and not read.</p>` : ''}</div>
<div class="card"><div class="eyebrow">Clicks from the homepage</div>${summary.depth.length ? bars(summary.depth.map((d) => ({ label: d.depth === 0 ? 'Homepage' : `${d.depth} click${d.depth === 1 ? '' : 's'}`, n: d.n }))) : '<p class="none">No pages.</p>'}</div></div>
<h2>Site-wide facts</h2><div class="card"><dl>${facts.map(([k, v]) => `<dt>${e(k)}</dt><dd>${e(v)}</dd>`).join('')}</dl></div>
${speedSection(store)}<h2>Errors</h2>${section('error')}<h2>Warnings</h2>${section('warning')}<h2>Notices</h2>${section('notice')}
<h2>Checks with nothing found (${passed.length})</h2><div class="card"><ul class="pass">${passed.map((i) => `<li>${e(i.title)}</li>`).join('')}</ul></div>
<h2>How this audit was made</h2><div class="card"><p class="note">Crawler: ${e(site.options.userAgent)}. ${site.options.render ? 'Each page was opened in Chrome and judged on its content after JavaScript ran.' : 'It read the HTML each page serves and did not run JavaScript, so content added by scripts is not seen.'} It ${site.options.obeyRobots ? 'obeyed' : 'ignored'} robots.txt, read at most ${num(site.options.maxPages)} pages and went at most ${site.options.maxDepth} clicks deep. Response times are single measurements from the machine that ran the crawl, not a speed test. ${ISSUES.length} checks were run. Full data: pages.csv, issues.csv, links.csv, redirects.csv and resources.csv in the same folder.</p></div>
<p class="note credit">Made with <a href="https://github.com/tryshubi/shubi">shubi</a> ${AUDIT_VERSION}, an open-source AI visibility and SEO audit tool by <a href="https://tryshubi.com">Shubi</a>. Licensed under AGPL-3.0.</p>
</div></body></html>`;
}

export function writeReport(dbFile: string, preparedFor: string | null): { dir: string; summary: Summary; files: string[] } {
  const dir = path.dirname(dbFile);
  const store = new Store(dbFile);
  try {
    const summary = summarise(store);
    writeFileSync(path.join(dir, 'report.html'), reportHtml(store, summary, preparedFor));
    writeFileSync(path.join(dir, 'summary.json'), `${JSON.stringify({ generator: { name: 'shubi', version: AUDIT_VERSION, by: 'Shubi', url: 'https://github.com/tryshubi/shubi' }, site: summary.site, totals: summary.totals, aiReadiness: { score: summary.ai.score, notTested: summary.ai.notTested, lost: summary.ai.parts.map((p) => ({ id: p.issue.id, title: p.issue.title, points: p.lost, affected: p.affected })) }, health: summary.health, issues: summary.counts.map((c) => ({ id: c.issue.id, severity: c.issue.severity, title: c.issue.title, urls: c.urls })) }, null, 2)}\n`);
    return { dir, summary, files: ['report.html', 'summary.json', ...writeCsvs(store, dir)] };
  } finally {
    store.close();
  }
}

/** What changed between two crawls of the same site: issues fixed, issues new, per URL. */
export function compare(oldDb: string, newDb: string): string {
  const read = (file: string) => {
    const store = new Store(file);
    try {
      const site = summarise(store);
      const set = new Set(store.all<{ issue: string; url: string | null }>('select i.issue, u.url from issues i left join urls u on u.id = i.url_id').map((r) => `${r.issue}\u0000${r.url ?? ''}`));
      return { site, set };
    } finally {
      store.close();
    }
  };
  const a = read(oldDb);
  const b = read(newDb);
  const lines: string[] = [`# Audit comparison: ${b.site.site.host}`, '', `Earlier crawl: ${a.site.site.startedAt.slice(0, 10)} (${a.site.totals.pages} pages, ${a.site.health.pct}% without errors)`, `Later crawl: ${b.site.site.startedAt.slice(0, 10)} (${b.site.totals.pages} pages, ${b.site.health.pct}% without errors)`, '', '| Issue | Severity | Before | After | Fixed | New |', '| --- | --- | ---: | ---: | ---: | ---: |'];
  const detail: string[] = [];
  for (const def of ISSUES) {
    const before = [...a.set].filter((k) => k.startsWith(`${def.id}\u0000`));
    const after = [...b.set].filter((k) => k.startsWith(`${def.id}\u0000`));
    if (!before.length && !after.length) continue;
    const fixed = before.filter((k) => !b.set.has(k));
    const added = after.filter((k) => !a.set.has(k));
    lines.push(`| ${def.title} | ${def.severity} | ${before.length} | ${after.length} | ${fixed.length} | ${added.length} |`);
    const urls = (keys: string[]) => keys.slice(0, 50).map((k) => `- ${k.split('\u0000')[1] || '(whole site)'}`);
    if (fixed.length) detail.push('', `## Fixed: ${def.title} (${fixed.length})`, ...urls(fixed));
    if (added.length) detail.push('', `## New: ${def.title} (${added.length})`, ...urls(added));
  }
  return `${[...lines, ...detail].join('\n')}\n`;
}
