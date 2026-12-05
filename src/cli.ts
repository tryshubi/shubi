#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Shubi (https://tryshubi.com). Part of shubi: https://github.com/tryshubi/shubi
// Keep this notice and the attributions listed in NOTICE (AGPL-3.0 section 7 terms).
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { AUDIT_VERSION, DEFAULT_OPTIONS, crawl } from './crawl.ts';
import type { CrawlOptions } from './crawl.ts';
import { ISSUES, analyse } from './issues.ts';
import { runPageSpeed } from './pagespeed.ts';
import { findChrome } from './render.ts';
import { compare, writeReport } from './report.ts';
import { Store } from './store.ts';
import { banner, canPrompt, formatElapsed, hardExit, styleFor, sym } from './ui.ts';
import { CrawlView, summaryPanel } from './views.ts';

// Optional keys (PAGESPEED_API_KEY) are read from .env and .env.local in the folder the command is run from.
// Variables already set in the shell win; .env.local wins over .env.
const fromFiles: Record<string, string> = {};
for (const name of ['.env', '.env.local']) {
  const file = path.resolve(name);
  if (existsSync(file)) Object.assign(fromFiles, parseEnv(readFileSync(file, 'utf8')));
}
for (const [k, v] of Object.entries(fromFiles)) if (process.env[k] === undefined) process.env[k] = v;

const HELP = `shubi ${AUDIT_VERSION}: AI visibility and technical SEO audit for any website

Usage:
  shubi <url> [options]            Crawl a site, analyse it and write the report
  shubi report <folder>            Re-run the analysis and rebuild the report (no crawling)
  shubi compare <old> <new>        What was fixed and what is new between two audits
  shubi checks                     List every check
  shubi guard <url> [--baseline f]  Seconds-fast check that AI assistants can still reach the site (CI, cron)
  shubi fix <folder>               Write ready-to-paste fixes: robots.txt, Organization JSON-LD, llms.txt, checklist
  shubi logs <files...> --audit <folder>
                                   Which AI crawlers really fetched your pages (verified by IP)
  shubi citations <exports...> --audit <folder>
                                   Import Bing AI Performance / Search Console exports: what AI cites, and why
  shubi ask --audit <folder> "question"
                                   Which of your passages an AI engine would retrieve for a question
  shubi mcp [--dir <folder>]       MCP server so Claude, Cursor and other assistants can read your audits

Options:
  --out <folder>         Where to save (default: ./shubi-audits/<host>-<date>)
  --for <name>           Name shown on the report (a client, a project)
  --max-pages <n>        Pages to read (default ${DEFAULT_OPTIONS.maxPages})
  --max-depth <n>        Clicks from the homepage to follow (default ${DEFAULT_OPTIONS.maxDepth})
  --concurrency <n>      Requests in flight at once (default ${DEFAULT_OPTIONS.concurrency})
  --delay <ms>           Gap between request starts (default ${DEFAULT_OPTIONS.delayMs})
  --exclude <regex>      Skip internal URLs that match
  --render               Open every page in a local Chrome and audit it after JavaScript ran.
                         Shows what AI crawlers miss on sites built in the browser. Slower
  --probe-bots           Request the homepage as each AI crawler (GPTBot, ClaudeBot, PerplexityBot
                         and others) to find firewall blocks. Only on sites you own or may test
  --pagespeed [n]        Mobile speed and Core Web Vitals for n sample pages (default 5) with
                         Lighthouse on this machine, or Google PageSpeed Insights when
                         PAGESPEED_API_KEY is set (in the shell, .env or .env.local)
  --no-external          Do not check links to other websites
  --ignore-robots        Read pages robots.txt disallows. Only on sites you own or may test
  --user-agent <text>    Send a different User-Agent
  --allow-private        Allow localhost and private network addresses (staging, local dev)
  --fresh                Start over even if the folder holds an unfinished crawl
  --open                 Open the report in the browser when done
  --quiet                No progress line

A crawl that is stopped (Ctrl+C) continues when the same command is run again.
Only GET requests are sent. No cookies are kept and no forms are submitted.

shubi is open source (AGPL-3.0) by Shubi: https://github.com/tryshubi/shubi
`;

function fail(message: string): never {
  console.error(`Error: ${message}`);
  process.exit(1);
}

function dbIn(folder: string): string {
  const file = folder.endsWith('.db') ? folder : path.join(folder, 'crawl.db');
  if (!existsSync(file)) fail(`no crawl found at ${file}`);
  return file;
}

function finish(dbFile: string, preparedFor: string | null, view: CrawlView | null = null): string {
  const store = new Store(dbFile);
  try {
    view?.step('analyse');
    analyse(store);
  } finally {
    store.close();
  }
  view?.step('report');
  const { dir, summary, files } = writeReport(dbFile, preparedFor);
  view?.stop(view.closingLine(summary.totals));
  // On a terminal: the boxed panel. Piped or in CI: the plain lines scripts read, unchanged.
  if (process.stdout.isTTY) {
    process.stdout.write(`\n${summaryPanel(summary, dir, files)}`);
    return dir;
  }
  const { totals, bySeverity, health } = summary;
  console.log(`\n${summary.site.host}: ${totals.pages} pages crawled, ${totals.indexable} indexable.`);
  console.log(`AI readiness: ${summary.ai.score ?? '-'} / 100${summary.ai.notTested.length ? `  (not tested: ${summary.ai.notTested.length} checks, see report)` : ''}`);
  for (const part of summary.ai.parts.slice(0, 5)) console.log(`  -${String(part.lost).padEnd(5)} ${part.issue.title} (${part.affected})`);
  console.log(`Pages without technical errors: ${health.pct ?? '-'}%`);
  console.log(`Found: ${bySeverity.error.issues} error types, ${bySeverity.warning.issues} warning types, ${bySeverity.notice.issues} notices.`);
  for (const c of summary.counts.filter((x) => x.issue.severity === 'error').slice(0, 8)) console.log(`  error  ${String(c.urls).padStart(5)}  ${c.issue.title}`);
  for (const note of summary.site.notes ?? []) console.log(`Note: ${note}`);
  if (summary.site.stoppedAtLimit) console.log(`Stopped at the page limit. ${totals.notCrawled} more pages were found. Raise --max-pages to read them.`);
  console.log(`\nSaved in ${dir}\n  ${files.join(', ')}`);
  return dir;
}

/** Rebuilds the report of a saved crawl: `shubi report <folder> [--for name]`. */
function runReport(rest: string[]): string {
  let folder: string | null = null;
  let preparedFor: string | null = null;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--for') preparedFor = rest[++i] ?? fail('--for needs a value');
    else if (a.startsWith('-')) fail(`unknown option ${a}`);
    else if (folder === null) folder = a;
    else fail(`unexpected argument ${a}`);
  }
  if (!folder) fail('give the audit folder');
  const dbFile = dbIn(folder);
  const saved = path.join(path.dirname(dbFile), 'client.txt');
  if (preparedFor === null && existsSync(saved)) preparedFor = readFileSync(saved, 'utf8').trim() || null;
  return finish(dbFile, preparedFor);
}

/** `shubi compare <old> <new>`. */
function runCompare(rest: string[]): void {
  if (!rest[0] || !rest[1]) fail('give the earlier and the later audit folder');
  const text = compare(dbIn(rest[0]), dbIn(rest[1]));
  const file = path.join(rest[1].endsWith('.db') ? path.dirname(rest[1]) : rest[1], 'compare.md');
  writeFileSync(file, text);
  console.log(text.split('\n## ')[0]);
  console.log(`Full comparison saved to ${file}`);
}

function openFile(file: string): void {
  const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  spawn(opener, [file], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
}

/** Crawls, analyses and writes the report. Returns the audit folder. */
async function runCrawl(args: string[]): Promise<string> {
  let url: string | null = null;
  let out: string | null = null;
  let preparedFor: string | null = null;
  let fresh = false;
  let quiet = false;
  let speedPages = 0;
  let open = false;
  const options: Partial<CrawlOptions> = {};
  const int = (name: string, v: string | undefined, min: number, max: number): number => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) fail(`${name} must be a whole number from ${min} to ${max}`);
    return n;
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const value = () => args[++i] ?? fail(`${a} needs a value`);
    if (a === '--out') out = value();
    else if (a === '--for') preparedFor = value();
    else if (a === '--max-pages') options.maxPages = int(a, value(), 1, 500_000);
    else if (a === '--max-depth') options.maxDepth = int(a, value(), 0, 100);
    else if (a === '--concurrency') options.concurrency = int(a, value(), 1, 20);
    else if (a === '--delay') options.delayMs = int(a, value(), 0, 60_000);
    else if (a === '--user-agent') options.userAgent = value();
    else if (a === '--exclude') {
      try {
        options.exclude = new RegExp(value());
      } catch {
        fail('--exclude is not a valid regular expression');
      }
    } else if (a === '--render') options.render = true;
    else if (a === '--pagespeed') speedPages = /^\d+$/.test(args[i + 1] ?? '') ? int(a, args[++i], 1, 100) : 5;
    else if (a === '--probe-bots') options.probeBots = true;
    else if (a === '--open') open = true;
    else if (a === '--no-external') options.checkExternal = false;
    else if (a === '--ignore-robots') options.obeyRobots = false;
    else if (a === '--allow-private') options.allowPrivate = true;
    else if (a === '--fresh') fresh = true;
    else if (a === '--quiet') quiet = true;
    else if (a.startsWith('-')) fail(`unknown option ${a}`);
    else if (url === null) url = a;
    else fail(`unexpected argument ${a}`);
  }
  if (!url) fail('give the site address, for example: shubi https://example.com');
  let host: string;
  try {
    host = new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`).hostname;
  } catch {
    fail(`"${url}" is not a valid address`);
  }
  if (speedPages && !process.env.PAGESPEED_API_KEY && !findChrome()) {
    fail('--pagespeed needs Google Chrome on this machine (or set SHUBI_CHROME to its path), or PAGESPEED_API_KEY in .env');
  }
  const d = new Date();
  const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const dir = path.resolve(out ?? path.join('shubi-audits', `${host.replace(/^www\./, '').replace(/[^a-z0-9.-]+/gi, '_')}-${today}`));
  mkdirSync(dir, { recursive: true });
  const dbFile = path.join(dir, 'crawl.db');
  if (fresh) for (const f of ['crawl.db', 'crawl.db-wal', 'crawl.db-shm']) rmSync(path.join(dir, f), { force: true });
  const resuming = existsSync(dbFile);
  if (preparedFor) writeFileSync(path.join(dir, 'client.txt'), `${preparedFor}\n`);

  const store = new Store(dbFile);
  const tty = process.stderr.isTTY && !quiet;
  // On a terminal: a live panel redrawn in place. Elsewhere: a plain line every 5 seconds, as before.
  let view: CrawlView | null = null;
  let last = 0;
  options.onProgress = (p) => {
    if (quiet) return;
    if (view) return view.progress(p);
    const now = Date.now();
    if (now - last < 5000) return;
    last = now;
    console.error(`${p.phase}: ${p.done} done, ${p.queued} waiting  ${p.url.slice(0, 70)}`);
  };
  let stopping = false;
  const started = Date.now();
  const onSigint = () => {
    if (stopping) hardExit(130);
    stopping = true;
    view?.stop();
    const st = styleFor(process.stderr);
    console.error(tty ? `\n${st.yellow(sym.warn)} Stopped after ${formatElapsed(Date.now() - started)}. Run the same command again to continue this crawl.` : '\nStopped. Run the same command again to continue this crawl.');
    store.close();
    hardExit(130);
  };
  process.on('SIGINT', onSigint);
  if (!quiet) {
    if (!tty) console.error(resuming ? `Continuing the crawl in ${dir}` : `Crawling ${url}`);
    else {
      const st = styleFor(process.stderr);
      const where = path.relative(process.cwd(), dir) || dir;
      console.error(`${st.accent(sym.dot)} ${resuming ? 'Continuing the crawl of' : 'Crawling'} ${st.bold(url)} ${st.gray(`${sym.arrow} ${where.startsWith('..') ? dir : where}`)}`);
    }
  }
  if (tty) view = new CrawlView({ pagespeed: speedPages > 0, external: options.checkExternal !== false });
  try {
    try {
      await crawl(/^https?:\/\//i.test(url) ? url : `https://${url}`, store, options);
    } catch (error) {
      view?.stop();
      store.close();
      fail((error as Error).message);
    }
    if (speedPages) {
      // Indexability decides which pages are sampled, so analyse once before measuring.
      view?.step('analyse');
      analyse(store);
      try {
        await runPageSpeed(store, speedPages, (done, total, page) => {
          if (view) view.step('speed', done, total, page);
          else if (!quiet) console.error(`Measuring page speed: ${done + 1} of ${total}  ${page.slice(0, 70)}`);
        });
      } catch (error) {
        console.error(`\nPage speed was skipped: ${(error as Error).message}`);
      }
    }
    store.close();
    finish(dbFile, preparedFor, view);
  } finally {
    view?.stop();
    process.off('SIGINT', onSigint);
  }
  if (open) openFile(path.join(dir, 'report.html'));
  return dir;
}

export type CliActions = {
  runCrawl: (args: string[]) => Promise<string>;
  runReport: (args: string[]) => string;
  runCompare: (args: string[]) => void;
  openFile: (file: string) => void;
  runGuard: (args: string[]) => Promise<number>;
  help: string;
};

/**
 * guard with colour and a spinner on a terminal. JSON, help and piped output go through untouched.
 */
async function runGuardPretty(runGuard: (args: string[], print?: (t: string) => void) => Promise<number>, args: string[]): Promise<number> {
  const plain = !process.stdout.isTTY || args.includes('--json') || args.includes('-h') || args.includes('--help');
  if (plain) return runGuard(args);
  const { colorGuard, spinner } = await import('./ui.ts');
  const spin = process.stderr.isTTY ? spinner('Checking robots.txt, llms.txt and key pages') : null;
  try {
    return await runGuard(args, (t) => {
      spin?.stop();
      process.stdout.write(colorGuard(t, styleFor(process.stdout)));
    });
  } finally {
    spin?.stop();
  }
}

const [command, ...rest] = process.argv.slice(2);
// Banner over the help only on a terminal; piped help stays the plain text.
const withBanner = (text: string) => (process.stdout.isTTY ? `${banner(AUDIT_VERSION)}\n${text}` : text);
if (!command && canPrompt()) {
  const { runGuard } = await import('./guard.ts');
  const actions: CliActions = { runCrawl, runReport, runCompare, openFile, runGuard: (args) => runGuardPretty(runGuard, args), help: HELP };
  process.exitCode = await (await import('./interactive.ts')).runInteractive(actions);
} else if (!command || command === '-h' || command === '--help') console.log(withBanner(HELP));
else if (command === '-v' || command === '--version') console.log(AUDIT_VERSION);
else if (command === 'crawl') await runCrawl(rest);
else if (command === 'report') runReport(rest);
else if (command === 'compare') runCompare(rest);
else if (command === 'checks') {
  for (const sev of ['error', 'warning', 'notice'] as const) {
    const list = ISSUES.filter((i) => i.severity === sev);
    console.log(`\n${sev.toUpperCase()} (${list.length})`);
    for (const i of list) console.log(`  ${i.group.padEnd(16)} ${i.title}`);
  }
  console.log(`\n${ISSUES.length} checks`);
} else if (command === 'guard') {
  const { runGuard } = await import('./guard.ts');
  process.exitCode = await runGuardPretty(runGuard, rest);
}
else if (command === 'fix') process.exitCode = (await import('./fixes.ts')).runFix(rest);
else if (command === 'citations' || command === 'ask') {
  try {
    if (command === 'citations') await (await import('./citations.ts')).runCitations(rest);
    else await (await import('./ask.ts')).runAsk(rest);
  } catch (error) {
    fail((error as Error).message);
  }
} else if (command === 'logs') await (await import('./logs.ts')).runLogs(rest);
else if (command === 'mcp') await (await import('./mcp.ts')).runMcp(rest);
else if (/^https?:\/\//i.test(command) || /^[a-z0-9-]+(\.[a-z0-9-]+)+/i.test(command)) await runCrawl([command, ...rest]);
else fail(`unknown command "${command}". Run shubi --help`);
