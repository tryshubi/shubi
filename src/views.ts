// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Shubi (https://tryshubi.com). Part of shubi: https://github.com/tryshubi/shubi
// Keep this notice and the attributions listed in NOTICE (AGPL-3.0 section 7 terms).
// What the audit command draws on a terminal: the live crawl panel and the boxed result.
// Plain output for pipes and CI stays in cli.ts; nothing here is used off a terminal.
import path from 'node:path';
import type { CrawlProgress } from './crawl.ts';
import type { Summary } from './issues.ts';
import { InPlace, barParts, holdKeys, box, columnsOf, formatElapsed, formatNumber, padEnd, scoreTone, styleFor, sym, truncate, wrap } from './ui.ts';
import type { Style, Tone } from './ui.ts';

export type StageId = 'start' | 'pages' | 'resources' | 'external' | 'analyse' | 'speed' | 'report';

const STAGE_TITLE: Record<StageId, string> = {
  start: 'Reading the homepage, robots.txt and sitemaps',
  pages: 'Crawling pages',
  resources: 'Checking images, scripts and files',
  external: 'Checking outside links',
  analyse: 'Analysing',
  speed: 'Measuring page speed',
  report: 'Writing the report',
};
const STAGE_SHORT: Record<StageId, string> = {
  start: 'robots', pages: 'pages', resources: 'resources', external: 'links', analyse: 'analyse', speed: 'speed', report: 'report',
};
const UNIT: Partial<Record<StageId, string>> = { pages: 'pages', resources: 'files', external: 'links', speed: 'pages' };

export const paintTone = (s: Style, tone: Tone) => (tone === 'green' ? s.green : tone === 'yellow' ? s.yellow : tone === 'red' ? s.red : s.gray);

type ViewState = {
  stage: StageId; done: number; queued: number; remaining: number | null; errors: number | null; url: string;
  /** Pages, files and links finished per stage, for the closing line. */
  totals: Partial<Record<StageId, number>>;
  /** The furthest step reached: analysing again after page speed does not move the step list back. */
  furthest?: StageId;
};

/** The frame for one moment of the crawl. Pure apart from the clock values passed in, so it can be tested. */
export function crawlFrame(v: ViewState, o: { stages: StageId[]; frame: number; elapsedMs: number; rate: number | null; columns: number; style: Style }): string[] {
  const s = o.style;
  const cols = Math.max(40, o.columns);
  const spin = s.accent(sym.spinner[o.frame % sym.spinner.length]);
  const title = `${spin} ${s.bold(STAGE_TITLE[v.stage])}`;
  const clock = s.gray(formatElapsed(o.elapsedMs));
  const lines = [`${padEnd(truncate(title, cols - 9), cols - 8)}${clock}`];
  const unit = UNIT[v.stage];
  if (unit) {
    const total = v.done + (v.remaining === null ? v.queued : Math.min(v.queued, v.remaining));
    const ratio = total ? v.done / total : 0;
    const counter = `${formatNumber(v.done)} / ${formatNumber(total)} ${unit}  ${Math.round(ratio * 100)}%`;
    const barWidth = Math.max(10, Math.min(36, cols - counter.length - 6));
    const [full, empty] = barParts(ratio, barWidth);
    lines.push(`  ${s.accent(full)}${s.gray(empty)}  ${counter}`);
    const facts = [`${formatNumber(v.done)} done`, `${formatNumber(v.queued)} waiting`];
    if (v.errors !== null && v.stage !== 'speed') facts.push(v.errors ? s.red(`${formatNumber(v.errors)} error${v.errors === 1 ? '' : 's'}`) : s.gray('0 errors'));
    if (o.rate !== null && v.stage !== 'speed') facts.push(`${o.rate.toFixed(1)}/s`);
    lines.push(`  ${facts.join(s.gray(` ${sym.bullet} `))}`);
  }
  if (v.url && v.stage !== 'analyse' && v.stage !== 'report') lines.push(`  ${s.gray(sym.arrow)} ${s.gray(truncate(v.url, cols - 6, { where: 'middle' }))}`);
  // The step list: done, current, still to come. Dropped when the terminal is too narrow for it.
  const current = Math.max(o.stages.indexOf(v.stage), v.furthest ? o.stages.indexOf(v.furthest) : -1);
  const steps = o.stages.map((id, i) => (i < current ? `${s.green(sym.tick)} ${s.gray(STAGE_SHORT[id])}` : i === current ? `${s.accent(sym.dot)} ${s.bold(STAGE_SHORT[id])}` : `${s.gray(sym.radioOff.length === 1 ? sym.radioOff : '-')} ${s.gray(STAGE_SHORT[id])}`));
  const stepLine = `  ${steps.join('  ')}`;
  if (stepLine.replace(/\x1b\[[0-9;]*m/g, '').length < cols) lines.push(stepLine);
  return lines;
}

/** The live panel for `shubi <url>` on a terminal: redrawn in place ten times a second at most. */
export class CrawlView {
  private v: ViewState = { stage: 'start', done: 0, queued: 0, remaining: null, errors: null, url: '', totals: {} };
  private view: InPlace;
  private timer: NodeJS.Timeout | null = null;
  private frame = 0;
  private started = Date.now();
  private ticks: number[] = [];
  private stages: StageId[];
  private stream: NodeJS.WriteStream;
  private stopped = false;
  private releaseKeys: () => void;

  constructor(opts: { pagespeed: boolean; external: boolean; stream?: NodeJS.WriteStream }) {
    this.stream = opts.stream ?? process.stderr;
    this.stages = ['start', 'pages', 'resources', ...(opts.external ? ['external' as const] : []), 'analyse', ...(opts.pagespeed ? ['speed' as const] : []), 'report'];
    this.view = new InPlace(this.stream).start();
    this.releaseKeys = holdKeys();
    this.timer = setInterval(() => this.draw(), 100);
    this.timer.unref();
    this.draw();
  }

  private rate(): number | null {
    const now = Date.now();
    this.ticks = this.ticks.filter((t) => now - t < 5000);
    if (this.ticks.length < 2) return null;
    const span = Math.max(1, Math.min(5000, now - this.ticks[0])) / 1000;
    return this.ticks.length / span;
  }

  private draw(): void {
    if (this.stopped) return;
    this.view.render(crawlFrame(this.v, { stages: this.stages, frame: this.frame++, elapsedMs: Date.now() - this.started, rate: this.rate(), columns: columnsOf(this.stream), style: styleFor(this.stream) }));
  }

  private enter(stage: StageId): void {
    if (stage === this.v.stage) return;
    if (UNIT[this.v.stage]) this.v.totals[this.v.stage] = this.v.done;
    const furthest = this.v.furthest && this.stages.indexOf(this.v.furthest) > this.stages.indexOf(stage) ? this.v.furthest : stage;
    this.v = { ...this.v, stage, furthest, done: 0, queued: 0, remaining: null, errors: null, url: '' };
    this.ticks = [];
  }

  progress(p: CrawlProgress): void {
    const stage: StageId = p.stage ?? (/page/i.test(p.phase) ? 'pages' : /outside/i.test(p.phase) ? 'external' : /image|script|file/i.test(p.phase) ? 'resources' : 'start');
    this.enter(stage);
    if (stage !== 'start') this.ticks.push(Date.now());
    this.v = { ...this.v, done: p.done, queued: p.queued, remaining: p.remaining ?? null, errors: p.errors ?? this.v.errors, url: p.url };
  }

  /** A step run by the CLI after the crawl. Synchronous steps block the timer, so the frame is drawn at once. */
  step(stage: StageId, done = 0, total = 0, url = ''): void {
    this.enter(stage);
    this.v = { ...this.v, done, queued: Math.max(0, total - done), remaining: null, url };
    this.draw();
  }

  /** Removes the panel and leaves one closing line. */
  stop(final?: string): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.releaseKeys();
    if (UNIT[this.v.stage]) this.v.totals[this.v.stage] = this.v.done;
    this.view.stop(final ? [final] : []);
  }

  /** The line left in the panel's place, from the final counts (the live ones lag by up to a second). */
  closingLine(totals?: { pages: number; images: number; resources: number; external: number }): string {
    const s = styleFor(this.stream);
    const t = totals ? { pages: totals.pages, resources: totals.images + totals.resources, external: totals.external } : this.v.totals;
    const parts = [t.pages !== undefined ? `${formatNumber(t.pages)} pages` : null, t.resources ? `${formatNumber(t.resources)} files` : null, t.external ? `${formatNumber(t.external)} outside links` : null].filter(Boolean);
    return `${s.green(sym.tick)} Crawled${parts.length ? ` ${parts.join(', ')}` : ''} in ${formatElapsed(Date.now() - this.started)}`;
  }
}

/** The boxed result after an audit (or a rebuilt report) on a terminal. Same facts as the plain output. */
export function summaryPanel(summary: Summary, dir: string, files: string[], opts: { columns?: number; style?: Style } = {}): string {
  const s = opts.style ?? styleFor(process.stdout);
  const cols = opts.columns ?? columnsOf(process.stdout);
  const width = Math.max(50, Math.min(cols - 1, 92));
  const inner = width - 4;
  const { totals, bySeverity, health } = summary;
  const label = (t: string) => s.gray(padEnd(t, 16));
  const lines: string[] = [''];

  const score = summary.ai.score;
  const tone = scoreTone(score);
  const [full, empty] = barParts((score ?? 0) / 100, Math.min(24, inner - 30));
  lines.push(`  ${label('AI readiness')}${paintTone(s, tone)(s.bold(`${score ?? '-'}`))}${s.gray(' / 100')}  ${paintTone(s, tone)(full)}${s.gray(empty)}`);
  if (summary.ai.notTested.length) lines.push(`  ${label('')}${s.gray(`not tested: ${summary.ai.notTested.length} checks, see report`)}`);
  const pct = health.pct;
  lines.push(`  ${label('No tech errors')}${paintTone(s, scoreTone(pct))(s.bold(`${pct ?? '-'}%`))}${s.gray(' of pages')}`);
  lines.push(`  ${label('Pages')}${formatNumber(totals.pages)} crawled ${s.gray(sym.bullet)} ${formatNumber(totals.indexable)} indexable`);
  lines.push(`  ${label('Found')}${s.red(sym.cross)} ${bySeverity.error.issues} error types  ${s.yellow(sym.warn)} ${bySeverity.warning.issues} warning types  ${s.blue(sym.dot)} ${bySeverity.notice.issues} notices`);

  const parts = summary.ai.parts.slice(0, 5);
  if (parts.length) {
    lines.push('', `  ${s.bold('Costing AI readiness points')}`);
    for (const part of parts) {
      const lost = paintTone(s, part.lost >= 10 ? 'red' : 'yellow')(`-${part.lost}`.padStart(4));
      lines.push(`  ${lost}  ${part.issue.title} ${s.gray(`(${part.affected})`)}`);
    }
  }
  const errors = summary.counts.filter((x) => x.issue.severity === 'error').slice(0, 8);
  if (errors.length) {
    lines.push('', `  ${s.bold('Top errors')}`);
    for (const c of errors) lines.push(`  ${s.red(sym.cross)} ${s.red(formatNumber(c.urls).padStart(5))}  ${c.issue.title}`);
  }
  const notes = [...(summary.site.notes ?? [])];
  if (summary.site.stoppedAtLimit) notes.push(`Stopped at the page limit. ${totals.notCrawled} more pages were found. Raise --max-pages to read them.`);
  if (notes.length) {
    lines.push('');
    for (const note of notes) wrap(note, inner - 6).forEach((l, i) => lines.push(`  ${i ? ' ' : s.yellow(sym.warn)} ${l}`));
  }
  lines.push('');

  const out = box(lines, { title: `${s.accent(s.bold('shubi'))} ${s.gray(sym.bullet)} ${s.bold(summary.site.host)}`, width, border: s.gray });
  const report = path.join(dir, 'report.html');
  const others = files.filter((f) => f !== 'report.html');
  out.push(
    '',
    `  ${s.gray('Saved in')} ${dir}`,
    `  ${s.accent(sym.pointer)} ${s.bold('Report')}  ${s.accent(s.underline(report))}`,
    ...(others.length ? wrap(others.join(', '), Math.max(20, cols - 6)).map((l) => `    ${s.gray(l)}`) : []),
  );
  return `${out.join('\n')}\n`;
}
