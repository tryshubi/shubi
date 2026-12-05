// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Shubi (https://tryshubi.com). Part of shubi: https://github.com/tryshubi/shubi
// Keep this notice and the attributions listed in NOTICE (AGPL-3.0 section 7 terms).
// `shubi` with no arguments on a terminal: the banner, a menu, and prompts for each command.
// Every choice ends in the same code the flags run, and the equivalent command is printed for next time.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import type { CliActions } from './cli.ts';
import { AUDIT_VERSION, DEFAULT_OPTIONS } from './crawl.ts';
import { findChrome } from './render.ts';
import { BACK, banner, session, box, confirm, multiselect, normalizeUrl, scoreTone, select, shellQuote, splitPaths, styleFor, sym, text } from './ui.ts';
import type { Back, Choice } from './ui.ts';
import { paintTone } from './views.ts';

const s = () => styleFor(process.stdout);
const say = (line = '') => process.stdout.write(`${line}\n`);

/** A command's process.exit becomes a value the menu can carry on from. */
class ExitRequest extends Error {
  code: number;
  constructor(code: number) {
    super(`exit ${code}`);
    this.code = code;
  }
}

async function trapped(fn: () => unknown): Promise<number> {
  const real = process.exit;
  process.exit = ((code?: number | string | null) => {
    throw new ExitRequest(Number(code ?? process.exitCode ?? 0));
  }) as typeof process.exit;
  try {
    const r = await fn();
    return typeof r === 'number' ? r : 0;
  } catch (e) {
    if (e instanceof ExitRequest) return e.code;
    console.error(`${s().red(sym.cross)} ${(e as Error).message}`);
    return 1;
  } finally {
    process.exit = real;
    process.exitCode = 0;
  }
}

/** A folder as typed: relative when it is under the current folder. */
function shortPath(dir: string): string {
  const rel = path.relative(process.cwd(), dir);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : dir;
}

function nextTime(args: string[]): void {
  say(s().gray(`Next time: shubi ${args.map(shellQuote).join(' ')}`));
  say();
}

// ---------------------------------------------------------------------------
// Saved audits

type SavedAudit = { folder: string; label: string; hint: string; mtime: number };

const AUDITS_DIR = 'shubi-audits';

/** Audit folders under ./shubi-audits, newest first, with what summary.json says about them. */
export function savedAudits(root = path.resolve(AUDITS_DIR)): SavedAudit[] {
  const found: SavedAudit[] = [];
  const visit = (folder: string, depth: number) => {
    let names: string[];
    try {
      names = readdirSync(folder);
    } catch {
      return;
    }
    if (folder !== root && names.includes('crawl.db')) {
      let mtime = 0;
      try {
        mtime = statSync(path.join(folder, 'crawl.db')).mtimeMs;
      } catch {
        // listed but gone
      }
      let host = path.basename(folder);
      let hint = 'unfinished or not analysed';
      try {
        const sum = JSON.parse(readFileSync(path.join(folder, 'summary.json'), 'utf8')) as { site?: { host?: string; startedAt?: string }; totals?: { pages?: number }; aiReadiness?: { score?: number | null } };
        host = sum.site?.host ?? host;
        const score = sum.aiReadiness?.score;
        const date = sum.site?.startedAt?.slice(0, 10) ?? '';
        hint = [date, `${sum.totals?.pages ?? '?'} pages`, `AI ${paintTone(s(), scoreTone(score))(score ?? '-')}`].filter(Boolean).join(` ${sym.bullet} `);
      } catch {
        // no summary yet
      }
      const rel = path.relative(process.cwd(), folder);
      found.push({ folder: rel && !rel.startsWith('..') ? rel : folder, label: host === path.basename(folder) ? host : `${host}  ${s().gray(path.basename(folder))}`, hint, mtime });
      return;
    }
    if (depth >= 2) return;
    for (const n of names) {
      if (n.startsWith('.') || n === 'node_modules') continue;
      const full = path.join(folder, n);
      try {
        if (statSync(full).isDirectory()) visit(full, depth + 1);
      } catch {
        // unreadable
      }
    }
  };
  visit(root, 0);
  return found.sort((a, b) => b.mtime - a.mtime);
}

const ENTER_PATH = '\u0000path';

function checkAuditFolder(v: string): string | null {
  if (!v) return 'Type the audit folder';
  const db = v.endsWith('.db') ? v : path.join(v, 'crawl.db');
  return existsSync(db) ? null : `No crawl.db in ${v}`;
}

async function pickAudit(label: string, exclude: string[] = []): Promise<string | Back> {
  const audits = savedAudits().filter((a) => !exclude.includes(a.folder));
  if (!audits.length) {
    say(s().gray(exclude.length ? `No other saved audit in ./${AUDITS_DIR}. Type a folder, or Esc to go back.` : `No saved audits in ./${AUDITS_DIR}. Run "Audit a website" first, or type a folder.`));
    return text(label, { placeholder: `${AUDITS_DIR}/example.com-2026-12-01`, validate: checkAuditFolder });
  }
  const choices: Choice<string>[] = audits.slice(0, 30).map((a) => ({ label: a.label, value: a.folder, hint: a.hint, description: a.folder }));
  choices.push({ label: 'Enter a path…', value: ENTER_PATH, description: 'An audit folder somewhere else (it holds crawl.db)' });
  const picked = await select(label, choices, { numbers: false });
  if (picked !== ENTER_PATH) return picked;
  return text('Audit folder', { validate: checkAuditFolder });
}

async function askUrl(label = 'Site address'): Promise<string | Back> {
  const raw = await text(label, {
    placeholder: 'example.com',
    validate: (v) => {
      const r = normalizeUrl(v);
      return 'error' in r ? r.error : null;
    },
  });
  if (raw === BACK) return BACK;
  const r = normalizeUrl(raw);
  return 'url' in r ? r.url : BACK;
}

const isPrivate = (url: string) => {
  const h = new URL(url).hostname;
  return h === 'localhost' || h.startsWith('127.') || h.startsWith('10.') || h.startsWith('192.168.') || /^172\.(1[6-9]|2\d|3[01])\./.test(h) || h.endsWith('.local') || h === '[::1]';
};

// ---------------------------------------------------------------------------
// Flows. Each returns the audit folder it worked on, when there is one, for "What next?".

async function auditFlow(a: CliActions): Promise<void> {
  const url = await askUrl();
  if (url === BACK) return;
  const limits: Choice<number | 'custom'>[] = [
    { label: '100 pages', value: 100, hint: 'a quick look' },
    { label: '500 pages', value: 500, hint: 'most small business sites' },
    { label: '2000 pages', value: 2000, hint: 'shops and blogs' },
    { label: 'Custom…', value: 'custom' },
  ];
  const limitPick = await select('How many pages to read?', limits, { initial: 1 });
  if (limitPick === BACK) return;
  let maxPages = limitPick === 'custom' ? 0 : limitPick;
  if (limitPick === 'custom') {
    const v = await text('Page limit', {
      initial: String(DEFAULT_OPTIONS.maxPages),
      validate: (x) => (/^\d+$/.test(x) && Number(x) >= 1 && Number(x) <= 500_000 ? null : 'A whole number from 1 to 500000'),
    });
    if (v === BACK) return;
    maxPages = Number(v);
  }
  const chrome = Boolean(findChrome());
  type Opt = 'render' | 'pagespeed' | 'no-external' | 'open' | 'probe';
  const opts = await multiselect<Opt>('Options', [
    { label: 'Render with JavaScript', value: 'render', hint: chrome ? 'slower' : 'needs Chrome', description: 'Opens every page in a local Chrome: shows what AI crawlers miss on sites built in the browser' },
    { label: 'Page speed', value: 'pagespeed', hint: '5 sample pages', description: 'Mobile speed and Core Web Vitals with Lighthouse (Chrome) or PAGESPEED_API_KEY' },
    { label: 'Skip outside links', value: 'no-external', description: 'Do not check links to other websites (faster)' },
    { label: 'Open the report when done', value: 'open', checked: true, description: 'Opens report.html in your browser' },
    { label: 'Probe AI crawlers', value: 'probe', hint: 'only on sites you own or may test', description: 'Requests the homepage as GPTBot, ClaudeBot, PerplexityBot and others to find firewall blocks' },
  ]);
  if (opts === BACK) return;
  let probe = opts.includes('probe');
  if (probe) {
    say(`${s().yellow(sym.warn)} ${s().yellow('Probing sends requests as AI crawlers. Only on sites you own or may test.')}`);
    const ok = await confirm('Do you own this site or have permission to test it?', { initial: false });
    if (ok === BACK) return;
    probe = ok;
  }
  const client = await text('Client or project name for the report', { placeholder: 'optional, enter to skip', initial: '' });
  if (client === BACK) return;

  const args = [url, '--max-pages', String(maxPages)];
  if (opts.includes('render')) args.push('--render');
  if (opts.includes('pagespeed')) args.push('--pagespeed');
  if (opts.includes('no-external')) args.push('--no-external');
  if (probe) args.push('--probe-bots');
  if (client) args.push('--for', client);
  if (isPrivate(url)) args.push('--allow-private');
  if (opts.includes('open')) args.push('--open');
  say();
  nextTime(args);
  let dir: string | null = null;
  const code = await trapped(async () => {
    dir = await a.runCrawl(args);
  });
  if (code || !dir) return;
  await whatNext(a, shortPath(dir), url);
}

async function whatNext(a: CliActions, dir: string, url: string | null): Promise<void> {
  for (;;) {
    say();
    const pick = await select('What next?', [
      { label: 'Open the report', value: 'open', description: path.join(dir, 'report.html') },
      { label: 'Write ready-to-paste fixes', value: 'fix', description: 'robots.txt, Organization JSON-LD, llms.txt and a prioritised checklist' },
      { label: 'Ask which page answers a question', value: 'ask', description: 'Which passage an AI engine would retrieve' },
      { label: 'Run the quick AI access check (guard)', value: 'guard', description: 'robots.txt, llms.txt and key pages, in seconds', disabled: !url },
      { label: 'Back to the menu', value: 'back' },
      { label: 'Quit', value: 'quit' },
    ]);
    if (pick === BACK || pick === 'back') return;
    if (pick === 'quit') throw new ExitRequest(0);
    if (pick === 'open') {
      a.openFile(path.join(dir, 'report.html'));
      say(s().gray(`Opened ${path.join(dir, 'report.html')}`));
    } else if (pick === 'fix') await fixFor(dir);
    else if (pick === 'ask') await askFor(dir);
    else if (pick === 'guard' && url) await guardFor(a, url);
  }
}

async function guardFor(a: CliActions, url: string): Promise<void> {
  const args = [url, ...(isPrivate(url) ? ['--allow-private'] : [])];
  nextTime(['guard', ...args]);
  await trapped(() => a.runGuard(args));
}

async function guardFlow(a: CliActions): Promise<void> {
  const url = await askUrl();
  if (url === BACK) return;
  say();
  await guardFor(a, url);
}

async function fixFor(dir: string): Promise<void> {
  nextTime(['fix', dir]);
  const { runFix } = await import('./fixes.ts');
  await trapped(() => runFix([dir]));
}

async function fixFlow(): Promise<void> {
  const dir = await pickAudit('Which audit?');
  if (dir === BACK) return;
  say();
  await fixFor(dir);
}

async function askFor(dir: string): Promise<void> {
  const { runAsk } = await import('./ask.ts');
  for (;;) {
    const q = await text('Question a buyer would ask an AI assistant', { placeholder: 'how much does a website audit cost?', validate: (v) => (v ? null : 'Type a question') });
    if (q === BACK) return;
    say();
    nextTime(['ask', '--audit', dir, q]);
    await trapped(() => runAsk(['--audit', dir, q]));
    say();
    const again = await confirm('Ask another question?', { initial: true });
    if (again !== true) return;
  }
}

async function askFlow(): Promise<void> {
  const dir = await pickAudit('Which audit?');
  if (dir === BACK) return;
  await askFor(dir);
}

function checkFiles(v: string): string | null {
  const files = splitPaths(v);
  if (!files.length) return 'Type or drop one or more files';
  const missing = files.filter((f) => !existsSync(f));
  return missing.length ? `Not found: ${missing.join(', ')}` : null;
}

async function logsFlow(): Promise<void> {
  const dir = await pickAudit('Which audit should the logs join?');
  if (dir === BACK) return;
  const raw = await text('Access log files or folders', { placeholder: 'access.log access.log.1.gz (drag files here)', validate: checkFiles });
  if (raw === BACK) return;
  const args = [...splitPaths(raw), '--audit', dir];
  say();
  nextTime(['logs', ...args]);
  const { runLogs } = await import('./logs.ts');
  await trapped(() => runLogs(args));
}

async function citationsFlow(): Promise<void> {
  const dir = await pickAudit('Which audit should the citations join?');
  if (dir === BACK) return;
  const raw = await text('Bing AI Performance or Search Console exports', { placeholder: 'CSV, ZIP or XLSX (drag files here)', validate: checkFiles });
  if (raw === BACK) return;
  const args = [...splitPaths(raw), '--audit', dir];
  say();
  nextTime(['citations', ...args]);
  const { runCitations } = await import('./citations.ts');
  await trapped(() => runCitations(args));
}

async function compareFlow(a: CliActions): Promise<void> {
  const older = await pickAudit('Earlier audit');
  if (older === BACK) return;
  const newer = await pickAudit('Later audit', [older]);
  if (newer === BACK) return;
  say();
  nextTime(['compare', older, newer]);
  await trapped(() => a.runCompare([older, newer]));
}

async function reportFlow(a: CliActions): Promise<void> {
  const dir = await pickAudit('Which audit?');
  if (dir === BACK) return;
  say();
  nextTime(['report', dir]);
  let ok = false;
  await trapped(() => {
    a.runReport([dir]);
    ok = true;
  });
  if (ok) await whatNext(a, dir, null);
}

function mcpInfo(): void {
  const dir = path.resolve(AUDITS_DIR);
  const st = s();
  // The README's layout: one line per server.
  const json = `{\n  "mcpServers": {\n    "shubi": { "command": "npx", "args": ["-y", "shubi", "mcp", "--dir", ${JSON.stringify(dir)}] }\n  }\n}`;
  const lines = [
    st.bold('Claude Code'),
    st.accent(`claude mcp add shubi -- npx -y shubi mcp --dir ${shellQuote(dir)}`),
    '',
    `${st.bold('Claude Desktop')} ${st.gray('(claude_desktop_config.json)')} ${st.bold('and Cursor')} ${st.gray('(.cursor/mcp.json)')}`,
    ...json.split('\n').map((l) => st.accent(l)),
    '',
    st.gray('--dir is the folder that holds your audits. Use an absolute path:'),
    st.gray('desktop apps do not start the server in your project folder.'),
  ];
  say();
  // Not boxed when the snippets would be cut: they have to stay copyable.
  const width = Math.max(...lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, '').length)) + 4;
  if (width <= (process.stdout.columns ?? 80)) say(box(lines, { title: st.bold('Connect to Claude or Cursor (MCP)'), width, border: st.gray }).join('\n'));
  else for (const l of lines) say(l);
  say();
}

// ---------------------------------------------------------------------------

type Item = 'audit' | 'guard' | 'ask' | 'fix' | 'logs' | 'citations' | 'compare' | 'report' | 'mcp' | 'help' | 'quit';

const MENU: Choice<Item>[] = [
  { label: 'Audit a website', value: 'audit', hint: 'shubi <url>', description: 'Crawl a site, score AI readiness and technical SEO, write report.html' },
  { label: 'Quick AI access check', value: 'guard', hint: 'guard', description: 'Seconds-fast: robots.txt, llms.txt and key pages. No crawl' },
  { label: 'Ask which page answers a question', value: 'ask', hint: 'ask', description: 'Which of your passages an AI engine would retrieve for a question' },
  { label: 'Write ready-to-paste fixes', value: 'fix', hint: 'fix', description: 'robots.txt, Organization JSON-LD, llms.txt and a prioritised checklist' },
  { label: 'Read server logs for AI crawlers', value: 'logs', hint: 'logs', description: 'Which AI crawlers really fetched your pages, verified by IP' },
  { label: 'Import Bing / Search Console citations', value: 'citations', hint: 'citations', description: 'What AI cites, and how cited pages differ from the rest' },
  { label: 'Compare two audits', value: 'compare', hint: 'compare', description: 'What was fixed and what is new between two audits' },
  { label: 'Rebuild a report', value: 'report', hint: 'report', description: 'Re-run the analysis on a saved crawl, without crawling' },
  { label: 'Connect to Claude / Cursor', value: 'mcp', hint: 'mcp', description: 'Setup snippets so AI assistants can read your audits' },
  { label: 'Help', value: 'help', hint: '--help', description: 'Every command and option' },
  { label: 'Quit', value: 'quit', description: 'Or press q' },
];

export async function runInteractive(a: CliActions): Promise<number> {
  session.interactive = true;
  process.stdout.write(banner(AUDIT_VERSION));
  say();
  let last = 0;
  try {
    for (;;) {
      const pick = await select('What would you like to do?', MENU, { initial: last, numbers: true, quitHint: true });
      if (pick === BACK || pick === 'quit') break;
      last = MENU.findIndex((m) => m.value === pick);
      if (pick === 'audit') await auditFlow(a);
      else if (pick === 'guard') await guardFlow(a);
      else if (pick === 'ask') await askFlow();
      else if (pick === 'fix') await fixFlow();
      else if (pick === 'logs') await logsFlow();
      else if (pick === 'citations') await citationsFlow();
      else if (pick === 'compare') await compareFlow(a);
      else if (pick === 'report') await reportFlow(a);
      else if (pick === 'mcp') mcpInfo();
      else if (pick === 'help') say(`\n${a.help}`);
      say();
    }
  } catch (e) {
    if (!(e instanceof ExitRequest)) throw e;
  }
  say(s().gray('Bye.'));
  return 0;
}
