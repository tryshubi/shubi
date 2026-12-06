// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Shubi (https://tryshubi.com). Part of shubi: https://github.com/tryshubi/shubi
// Keep this notice and the attributions listed in NOTICE (AGPL-3.0 section 7 terms).
// Terminal toolkit for the shubi CLI: colours, symbols, the banner, prompts, a spinner, the live panel and boxes.
// No dependencies: node:readline for keys, ANSI escape codes for everything drawn.
// Every pure piece (colour decisions, truncation, bars, key reducers) is exported for tests.
import readline from 'node:readline';
import { format } from 'node:util';

type Env = Record<string, string | undefined>;
type Out = NodeJS.WriteStream;

/** Set by the interactive mode: a person is at the keyboard and the process is in the foreground. */
export const session = { interactive: false };

/**
 * While a long task runs under the interactive mode, keys typed are swallowed (not echoed into the live panel,
 * not replayed into the next prompt) and Ctrl+C still raises SIGINT. Returns the undo. A no-op elsewhere:
 * changing terminal modes from a background job would stop it (SIGTTOU).
 */
export function holdKeys(): () => void {
  const stdin = process.stdin;
  if (!session.interactive || !stdin.isTTY) return () => {};
  const onData = (d: Buffer) => {
    if (d.includes(3)) process.kill(process.pid, 'SIGINT');
  };
  stdin.setRawMode(true);
  stdin.on('data', onData);
  stdin.resume();
  return () => {
    stdin.off('data', onData);
    stdin.setRawMode(false);
    stdin.pause();
  };
}

/** process.exit as it was at load time. The interactive mode swaps process.exit for a catchable one; signal handlers use this. */
export const hardExit: (code?: number) => never = process.exit.bind(process);

// ---------------------------------------------------------------------------
// Capabilities

/** 0 (no colour), 16 or 256 colours for a stream. FORCE_COLOR wins, then NO_COLOR, then whether it is a terminal. */
export function colorDepth(stream: { isTTY?: boolean } | undefined, env: Env = process.env): 0 | 16 | 256 {
  const force = env.FORCE_COLOR;
  if (force !== undefined) {
    if (force === '0' || force.toLowerCase() === 'false') return 0;
    return force === '2' || force === '3' ? 256 : Math.max(16, detectDepth(env)) as 16 | 256;
  }
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return 0;
  if (!stream?.isTTY || env.TERM === 'dumb') return 0;
  return detectDepth(env);
}

function detectDepth(env: Env): 16 | 256 {
  if (/^(truecolor|24bit)$/i.test(env.COLORTERM ?? '')) return 256;
  if (/256(colou?r)?/i.test(env.TERM ?? '') || env.TERM === 'xterm-kitty' || env.TERM === 'alacritty' || env.TERM === 'xterm-ghostty') return 256;
  if (['iTerm.app', 'Apple_Terminal', 'vscode', 'WezTerm', 'ghostty', 'Hyper'].includes(env.TERM_PROGRAM ?? '')) return 256;
  if (env.WT_SESSION) return 256;
  return 16;
}

/** Whether the terminal draws box, block and check mark characters. Old Windows consoles and the Linux console do not. */
export function supportsUnicode(env: Env = process.env, platform: string = process.platform): boolean {
  if (env.SHUBI_ASCII && env.SHUBI_ASCII !== '0') return false;
  if (platform !== 'win32') return env.TERM !== 'linux';
  return Boolean(
    env.WT_SESSION || env.TERMINUS_SUBLIME || env.ConEmuTask === '{cmd::Cmder}' || env.TERM_PROGRAM === 'vscode' ||
      env.TERM === 'xterm-256color' || env.TERM === 'alacritty' || env.TERMINAL_EMULATOR === 'JetBrains-JediTerm',
  );
}

/** A CI runner: no prompts there, ever. */
export function isCI(env: Env = process.env): boolean {
  const ci = env.CI;
  if (ci !== undefined && ci !== '' && ci !== '0' && ci.toLowerCase() !== 'false') return true;
  return Boolean(env.CONTINUOUS_INTEGRATION || env.GITHUB_ACTIONS || env.BUILDKITE || env.TF_BUILD || env.GITLAB_CI || env.CIRCLECI || env.JENKINS_URL || env.TEAMCITY_VERSION);
}

/** Prompts only when a person sits at both ends: stdin and stdout are terminals, and this is not CI. */
export function canPrompt(env: Env = process.env): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY) && !isCI(env) && env.TERM !== 'dumb';
}

// ---------------------------------------------------------------------------
// Colours

export type Paint = (s: string | number) => string;
export type Style = {
  depth: 0 | 16 | 256;
  bold: Paint; dim: Paint; italic: Paint; underline: Paint;
  red: Paint; green: Paint; yellow: Paint; blue: Paint; cyan: Paint; magenta: Paint; gray: Paint;
  /** Brand teal and violet. */
  accent: Paint; accent2: Paint;
  /** A 256-colour foreground with a 16-colour fallback code. */
  fg: (c256: number, c16: number) => Paint;
};

/** Mid-tone colours that read on light and dark backgrounds; never pure white or black. */
export function makeStyle(depth: 0 | 16 | 256): Style {
  const wrap = (open: string, close: string): Paint => (depth ? (s) => `\x1b[${open}m${s}\x1b[${close}m` : (s) => String(s));
  const fg = (c256: number, c16: number): Paint => wrap(depth === 256 ? `38;5;${c256}` : String(c16), '39');
  return {
    depth,
    bold: wrap('1', '22'), dim: wrap('2', '22'), italic: wrap('3', '23'), underline: wrap('4', '24'),
    red: fg(167, 31), green: fg(35, 32), yellow: fg(178, 33), blue: fg(68, 34), cyan: fg(37, 36), magenta: fg(133, 35), gray: fg(245, 90),
    accent: fg(37, 36), accent2: fg(99, 35),
    fg,
  };
}

const styles = new WeakMap<object, Style>();
/** The style for a stream (stdout by default), decided once. */
export function styleFor(stream: Out = process.stdout): Style {
  let s = styles.get(stream);
  if (!s) styles.set(stream, (s = makeStyle(colorDepth(stream))));
  return s;
}

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
export function stripAnsi(s: string): string {
  return s.replace(ANSI, '');
}
/** Columns a string takes, ignoring colour codes. Characters count one column each. */
export function visibleWidth(s: string): number {
  return Array.from(stripAnsi(s)).length;
}

/** Cuts text to max columns with an ellipsis, keeping colour codes intact and closed. `middle` keeps both ends (for URLs). */
export function truncate(s: string, max: number, opts: { where?: 'end' | 'middle'; ellipsis?: string } = {}): string {
  const ell = opts.ellipsis ?? (supportsUnicode() ? '…' : '...');
  if (max <= 0) return '';
  if (visibleWidth(s) <= max) return s;
  const ellW = Array.from(ell).length;
  if (max <= ellW) return Array.from(stripAnsi(s)).slice(0, max).join('');
  if (opts.where === 'middle' && !/\x1b/.test(s)) {
    const chars = Array.from(s);
    const keep = max - ellW;
    const head = Math.ceil(keep / 2);
    return chars.slice(0, head).join('') + ell + chars.slice(chars.length - (keep - head)).join('');
  }
  let out = '';
  let width = 0;
  let coloured = false;
  for (const part of s.split(/(\x1b\[[0-9;?]*[ -/]*[@-~])/)) {
    if (part.startsWith('\x1b')) {
      out += part;
      coloured = true;
      continue;
    }
    for (const ch of part) {
      if (width >= max - ellW) return `${out}${ell}${coloured ? '\x1b[0m' : ''}`;
      out += ch;
      width += 1;
    }
  }
  return out;
}

/** Pads to a visible width (colour codes do not count). */
export function padEnd(s: string, width: number): string {
  const w = visibleWidth(s);
  return w >= width ? s : s + ' '.repeat(width - w);
}
export function padStart(s: string, width: number): string {
  const w = visibleWidth(s);
  return w >= width ? s : ' '.repeat(width - w) + s;
}

/** Word-wraps plain text to lines of at most width columns. Words longer than a line are cut. */
export function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (const word of para.split(/\s+/).filter(Boolean)) {
      let w = word;
      while (Array.from(w).length > width) {
        if (line) lines.push(line);
        line = '';
        lines.push(Array.from(w).slice(0, width).join(''));
        w = Array.from(w).slice(width).join('');
      }
      if (!w) continue;
      if (!line) line = w;
      else if (Array.from(line).length + 1 + Array.from(w).length <= width) line += ` ${w}`;
      else {
        lines.push(line);
        line = w;
      }
    }
    lines.push(line);
  }
  return lines;
}

// ---------------------------------------------------------------------------
// Symbols

export type Symbols = {
  tick: string; cross: string; warn: string; dot: string; info: string; pointer: string; arrow: string; bullet: string;
  radioOn: string; radioOff: string; boxOn: string; boxOff: string; barFull: string; barEmpty: string; ellipsis: string; line: string;
  spinner: string[];
  box: { tl: string; tr: string; bl: string; br: string; h: string; v: string };
};

export function symbolsFor(unicode: boolean): Symbols {
  return unicode
    ? {
        tick: '✔', cross: '✖', warn: '▲', dot: '●', info: 'ℹ', pointer: '❯', arrow: '→', bullet: '·',
        radioOn: '●', radioOff: '○', boxOn: '◼', boxOff: '◻', barFull: '█', barEmpty: '░', ellipsis: '…', line: '─',
        spinner: ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'],
        box: { tl: '╭', tr: '╮', bl: '╰', br: '╯', h: '─', v: '│' },
      }
    : {
        tick: '+', cross: 'x', warn: '!', dot: '*', info: 'i', pointer: '>', arrow: '->', bullet: '-',
        radioOn: '(*)', radioOff: '( )', boxOn: '[x]', boxOff: '[ ]', barFull: '#', barEmpty: '-', ellipsis: '...', line: '-',
        spinner: ['-', '\\', '|', '/'],
        box: { tl: '+', tr: '+', bl: '+', br: '+', h: '-', v: '|' },
      };
}
export const sym: Symbols = symbolsFor(supportsUnicode());

// ---------------------------------------------------------------------------
// Bars, numbers, time

/** A bar of `width` cells for a ratio from 0 to 1: [filled, empty] so each part can be coloured. */
export function barParts(ratio: number, width: number, symbols: Symbols = sym): [string, string] {
  const r = Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 0;
  const w = Math.max(0, Math.floor(width));
  const full = Math.round(r * w);
  return [symbols.barFull.repeat(full), symbols.barEmpty.repeat(w - full)];
}
export function renderBar(ratio: number, width: number, symbols: Symbols = sym): string {
  return barParts(ratio, width, symbols).join('');
}

export type Tone = 'green' | 'yellow' | 'red' | 'gray';
/** Score colour: green from 80, yellow from 50, red below; gray when there is no score. */
export function scoreTone(score: number | null | undefined): Tone {
  if (score === null || score === undefined || !Number.isFinite(score)) return 'gray';
  return score >= 80 ? 'green' : score >= 50 ? 'yellow' : 'red';
}

/** 65000 ms -> "1:05", 3725000 -> "1:02:05". */
export function formatElapsed(ms: number): string {
  const t = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

export function formatNumber(n: number): string {
  return n.toLocaleString('en-US');
}

// ---------------------------------------------------------------------------
// Banner

// Original block letters, five rows, two columns of space between letters. Rounded corners on S, U and B come from half blocks.
const LETTERS: Record<string, string[]> = {
  S: ['▄█████▄', '██     ', '▀█████▄', '     ██', '▀█████▀'],
  H: ['██   ██', '██   ██', '███████', '██   ██', '██   ██'],
  U: ['██   ██', '██   ██', '██   ██', '██   ██', '▀█████▀'],
  B: ['██████▄', '██   ██', '██████ ', '██   ██', '██████▀'],
  I: ['██', '██', '██', '██', '██'],
};

/** The SHUBI block letters as plain rows (no colour). ASCII terminals get # blocks. */
export function bannerRows(unicode = supportsUnicode()): string[] {
  const rows = [0, 1, 2, 3, 4].map((r) => [...'SHUBI'].map((l) => LETTERS[l][r]).join('  '));
  return unicode ? rows : rows.map((r) => r.replace(/[█▀▄]/g, '#'));
}

// Teal to violet, left to right. 16-colour terminals get cyan letters then magenta ones.
const GRADIENT = [44, 43, 37, 38, 32, 68, 62, 98, 97, 134];

export function banner(version: string, style: Style = styleFor(process.stdout), unicode = supportsUnicode()): string {
  const rows = bannerRows(unicode);
  const width = rows[0].length;
  const paint = (row: string): string => {
    if (!style.depth) return row;
    let out = '';
    const chars = Array.from(row);
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      if (ch === ' ') {
        out += ch;
        continue;
      }
      const t = i / Math.max(1, width - 1);
      const c256 = GRADIENT[Math.min(GRADIENT.length - 1, Math.floor(t * GRADIENT.length))];
      out += style.fg(c256, t < 0.6 ? 36 : 35)(ch);
    }
    return out;
  };
  const tagline = `${style.bold('AI visibility & technical SEO audit')}  ${style.gray(`v${version}`)}`;
  const credit = style.gray('by Shubi · github.com/tryshubi/shubi · AGPL-3.0');
  // The agency's site sits in the hero, beside the letters: a filled badge, clickable in terminals
  // that support OSC 8 links. Without colour it is framed in brackets so it still stands out.
  const link = (text: string): string => (style.depth ? `\x1b]8;;https://tryshubi.com\x07${text}\x1b]8;;\x07` : text);
  const badge = style.depth
    ? link(`\x1b[1;48;5;30;38;5;231m  tryshubi.com  \x1b[0m`)
    : '[ tryshubi.com ]';
  const side = ['', badge, style.bold('AI visibility agency'), style.gray('Get your brand into AI answers'), ''];
  const bar = style.gray(unicode ? '│' : '|');
  const columns = process.stdout.columns ?? 80;
  const logo = rows.map((r) => `  ${paint(r)}`);
  const hero = columns >= width + 2 + 38
    ? logo.map((line, i) => `${line}   ${bar}  ${side[i]}`)
    : [...logo, '', `  ${badge}  ${style.bold('AI visibility agency')}`];
  const cta = `${style.cyan('→')} Want a team to fix it and track your brand in AI answers? ${link(style.bold(style.cyan('tryshubi.com')))}`;
  return ['', ...hero, '', `  ${tagline}`, `  ${credit}`, '', `  ${cta}`, ''].join('\n');
}

// ---------------------------------------------------------------------------
// Boxes

/** A rounded panel around lines (colour allowed). Lines wider than the box are cut. */
export function box(lines: string[], opts: { title?: string; width?: number; style?: Style; border?: Paint; symbols?: Symbols } = {}): string[] {
  const s = opts.symbols ?? sym;
  const border = opts.border ?? ((x: string | number) => String(x));
  const inner = Math.max(10, (opts.width ?? Math.max(...lines.map(visibleWidth), visibleWidth(opts.title ?? '') + 4) + 4) - 4);
  const title = opts.title ? ` ${truncate(opts.title, inner - 2)} ` : '';
  const top = `${border(s.box.tl + s.box.h)}${title}${border(s.box.h.repeat(Math.max(0, inner + 1 - visibleWidth(title))) + s.box.tr)}`;
  const body = lines.map((l) => `${border(s.box.v)} ${padEnd(truncate(l, inner), inner)} ${border(s.box.v)}`);
  return [top, ...body, border(s.box.bl + s.box.h.repeat(inner + 2) + s.box.br)];
}

// ---------------------------------------------------------------------------
// Drawing in place

export function columnsOf(stream: Out): number {
  return stream.columns && stream.columns > 0 ? stream.columns : 80;
}

/**
 * Redraws a block of lines in place on a terminal stream. Lines are cut to the terminal width so they never wrap;
 * after a resize the old block is measured against the new width to know how far up to go.
 * While active, console.log and console.error print above the block instead of through it.
 */
export class InPlace {
  private widths: number[] = [];
  private last = '';
  private restoreConsole: (() => void) | null = null;
  private onResize = () => this.redraw();
  private lines: string[] = [];
  private stream: Out;
  constructor(stream: Out = process.stderr) {
    this.stream = stream;
  }

  private onSigint: (() => void) | null = null;

  start(): this {
    this.stream.write('\x1b[?25l');
    trackCursor(this.stream);
    active.add(this);
    // Ctrl+C with no handler of its own would end the process without an exit event: clean up first.
    if (process.listenerCount('SIGINT') === 0) {
      this.onSigint = () => {
        restoreTerminal();
        hardExit(130);
      };
      process.on('SIGINT', this.onSigint);
    }
    this.stream.on('resize', this.onResize);
    const log = console.log;
    const error = console.error;
    const above = (target: Out) => (...args: unknown[]) => this.printAbove(format(...args), target);
    console.log = above(process.stdout);
    console.error = above(process.stderr);
    this.restoreConsole = () => {
      console.log = log;
      console.error = error;
    };
    return this;
  }

  private rowsTaken(cols: number): number {
    return this.widths.reduce((n, w) => n + Math.max(1, Math.ceil(w / cols)), 0);
  }

  private eraseSeq(): string {
    if (!this.widths.length) return '';
    const rows = this.rowsTaken(columnsOf(this.stream));
    return `${rows > 1 ? `\x1b[${rows - 1}A` : ''}\r\x1b[J`;
  }

  render(lines: string[]): void {
    this.lines = lines;
    const cols = columnsOf(this.stream);
    const cut = lines.map((l) => truncate(l, cols - 1));
    const text = cut.join('\n');
    if (text === this.last) return;
    // Synchronized output (where supported) so the frame appears at once.
    this.stream.write(`\x1b[?2026h${this.eraseSeq()}${cut.map((l) => `${l}\x1b[K`).join('\n')}\x1b[?2026l`);
    this.widths = cut.map(visibleWidth);
    this.last = text;
  }

  private redraw(): void {
    const lines = this.lines;
    this.last = '';
    this.render(lines);
  }

  /** Prints text above the block, then draws the block again. */
  printAbove(text: string, target: Out = this.stream): void {
    this.stream.write(this.eraseSeq());
    this.widths = [];
    this.last = '';
    target.write(text.endsWith('\n') ? text : `${text}\n`);
    this.render(this.lines);
  }

  /** Removes the block, or leaves `final` lines in its place. */
  stop(final: string[] = []): void {
    if (!active.has(this)) return;
    active.delete(this);
    if (this.onSigint) process.off('SIGINT', this.onSigint);
    this.onSigint = null;
    this.stream.write(this.eraseSeq());
    this.widths = [];
    if (final.length) this.stream.write(`${final.join('\n')}\n`);
    this.stream.write('\x1b[?25h');
    this.stream.off('resize', this.onResize);
    this.restoreConsole?.();
    this.restoreConsole = null;
  }
}

// The cursor is shown again on any exit, even a crash, on every stream that hid it; live blocks are cleared.
const hidden = new Set<Out>();
const active = new Set<InPlace>();
let exitHooked = false;
function trackCursor(stream: Out): void {
  hidden.add(stream);
  if (exitHooked) return;
  exitHooked = true;
  process.on('exit', restoreTerminal);
}
export function restoreTerminal(): void {
  for (const v of [...active]) v.stop();
  for (const s of hidden) if (s.isTTY) s.write('\x1b[?25h');
  if (process.stdin.isTTY && process.stdin.isRaw) process.stdin.setRawMode(false);
}

// ---------------------------------------------------------------------------
// Spinner

export type Spinner = { update: (text: string) => void; stop: (final?: string) => void; succeed: (text: string) => void; fail: (text: string) => void };

/** A calm spinner (10 frames a second). Off a terminal it prints nothing until stop() is given a final line. */
export function spinner(text: string, stream: Out = process.stderr): Spinner {
  const style = styleFor(stream);
  let current = text;
  if (!stream.isTTY) {
    const done = (line?: string) => line && stream.write(`${line}\n`);
    return { update: (t) => void (current = t), stop: done, succeed: (t) => done(`${sym.tick} ${t}`), fail: (t) => done(`${sym.cross} ${t}`) };
  }
  const view = new InPlace(stream).start();
  const releaseKeys = holdKeys();
  let frame = 0;
  const draw = () => view.render([`${style.accent(sym.spinner[frame++ % sym.spinner.length])} ${current}`]);
  draw();
  const timer = setInterval(draw, 100);
  timer.unref();
  let stopped = false;
  const stop = (final?: string) => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    releaseKeys();
    view.stop(final ? [final] : []);
  };
  return {
    update: (t) => {
      current = t;
    },
    stop,
    succeed: (t) => stop(`${style.green(sym.tick)} ${t}`),
    fail: (t) => stop(`${style.red(sym.cross)} ${t}`),
  };
}

// ---------------------------------------------------------------------------
// Keys and reducers (pure: a state and a key in, a state and maybe an outcome out)

export type Key = { name?: string; ch?: string; ctrl?: boolean; meta?: boolean; shift?: boolean };
export type Outcome = 'submit' | 'cancel' | 'abort';
export type Step<S> = { state: S; done?: Outcome };

const isAbort = (k: Key) => Boolean(k.ctrl && (k.name === 'c' || k.name === 'd'));
const isUp = (k: Key) => k.name === 'up' || (!k.ctrl && k.ch === 'k') || (k.name === 'tab' && k.shift) || (k.ctrl && k.name === 'p');
const isDown = (k: Key) => k.name === 'down' || (!k.ctrl && k.ch === 'j') || (k.name === 'tab' && !k.shift) || (k.ctrl && k.name === 'n');
const isEnter = (k: Key) => k.name === 'return' || k.name === 'enter';

export type MenuState = { index: number; count: number; disabled?: boolean[] };

function move(s: MenuState, delta: number): number {
  let i = s.index;
  for (let n = 0; n < s.count; n++) {
    i = (i + delta + s.count) % s.count;
    if (!s.disabled?.[i]) return i;
  }
  return s.index;
}

/** Single choice: arrows or j/k move, Enter picks, 1-9 (and 0 for the tenth) pick at once, q or Esc go back, Ctrl+C quits. */
export function menuReduce(s: MenuState, k: Key): Step<MenuState> {
  if (isAbort(k)) return { state: s, done: 'abort' };
  if (k.name === 'escape' || k.ch === 'q') return { state: s, done: 'cancel' };
  if (isUp(k)) return { state: { ...s, index: move(s, -1) } };
  if (isDown(k)) return { state: { ...s, index: move(s, 1) } };
  if (k.name === 'home' || k.ch === 'g') return { state: { ...s, index: move({ ...s, index: s.count - 1 }, 1) } };
  if (k.name === 'end' || k.ch === 'G') return { state: { ...s, index: move({ ...s, index: 0 }, -1) } };
  if (isEnter(k)) return s.disabled?.[s.index] ? { state: s } : { state: s, done: 'submit' };
  if (k.ch && /^[0-9]$/.test(k.ch)) {
    const i = k.ch === '0' ? 9 : Number(k.ch) - 1;
    if (i < s.count && !s.disabled?.[i]) return { state: { ...s, index: i }, done: 'submit' };
  }
  return { state: s };
}

export type MultiState = { index: number; checked: boolean[] };

/** Checkboxes: Space toggles, a toggles all, Enter confirms. */
export function multiReduce(s: MultiState, k: Key): Step<MultiState> {
  const count = s.checked.length;
  if (isAbort(k)) return { state: s, done: 'abort' };
  if (k.name === 'escape' || k.ch === 'q') return { state: s, done: 'cancel' };
  if (isUp(k)) return { state: { ...s, index: (s.index - 1 + count) % count } };
  if (isDown(k)) return { state: { ...s, index: (s.index + 1) % count } };
  if (k.name === 'space' || k.ch === ' ' || k.ch === 'x') return { state: { ...s, checked: s.checked.map((c, i) => (i === s.index ? !c : c)) } };
  if (k.ch === 'a') {
    const all = s.checked.every(Boolean);
    return { state: { ...s, checked: s.checked.map(() => !all) } };
  }
  if (isEnter(k)) return { state: s, done: 'submit' };
  return { state: s };
}

export type TextState = { value: string; cursor: number };

/** Line editing: typing, Backspace, Delete, arrows, Home/End (Ctrl+A/E), Ctrl+U clears, Ctrl+W deletes a word. */
export function textReduce(s: TextState, k: Key): Step<TextState> {
  const chars = Array.from(s.value);
  const at = (value: string[], cursor: number): Step<TextState> => ({ state: { value: value.join(''), cursor: Math.max(0, Math.min(value.length, cursor)) } });
  if (isAbort(k)) return { state: s, done: 'abort' };
  if (k.name === 'escape') return { state: s, done: 'cancel' };
  if (isEnter(k)) return { state: s, done: 'submit' };
  if (k.name === 'backspace') return s.cursor ? at([...chars.slice(0, s.cursor - 1), ...chars.slice(s.cursor)], s.cursor - 1) : { state: s };
  if (k.name === 'delete') return at([...chars.slice(0, s.cursor), ...chars.slice(s.cursor + 1)], s.cursor);
  if (k.name === 'left') return at(chars, s.cursor - 1);
  if (k.name === 'right') return at(chars, s.cursor + 1);
  if (k.name === 'home' || (k.ctrl && k.name === 'a')) return at(chars, 0);
  if (k.name === 'end' || (k.ctrl && k.name === 'e')) return at(chars, chars.length);
  if (k.ctrl && k.name === 'u') return at(chars.slice(s.cursor), 0);
  if (k.ctrl && k.name === 'w') {
    let i = s.cursor;
    while (i > 0 && chars[i - 1] === ' ') i--;
    while (i > 0 && chars[i - 1] !== ' ') i--;
    return at([...chars.slice(0, i), ...chars.slice(s.cursor)], i);
  }
  if (k.ch && !k.ctrl && !k.meta) {
    // Pasted text can arrive as one chunk; control characters are dropped.
    const add = Array.from(k.ch.replace(/[\x00-\x1f\x7f]/g, ''));
    if (add.length) return at([...chars.slice(0, s.cursor), ...add, ...chars.slice(s.cursor)], s.cursor + add.length);
  }
  return { state: s };
}

export type ConfirmState = { value: boolean };
export function confirmReduce(s: ConfirmState, k: Key): Step<ConfirmState> {
  if (isAbort(k)) return { state: s, done: 'abort' };
  if (k.name === 'escape') return { state: s, done: 'cancel' };
  if (k.ch === 'y' || k.ch === 'Y') return { state: { value: true }, done: 'submit' };
  if (k.ch === 'n' || k.ch === 'N') return { state: { value: false }, done: 'submit' };
  if (k.name === 'left' || k.name === 'right' || k.name === 'tab' || k.ch === 'h' || k.ch === 'l') return { state: { value: !s.value } };
  if (isEnter(k)) return { state: s, done: 'submit' };
  return { state: s };
}

// ---------------------------------------------------------------------------
// Prompt engine

/** What a cancelled prompt (Esc, q) returns. */
export const BACK = Symbol('back');
export type Back = typeof BACK;

type PromptSpec<S, R> = {
  initial: S;
  reduce: (s: S, k: Key) => Step<S>;
  render: (s: S, error: string | null) => string[];
  /** Validation on submit: a message keeps the prompt open. */
  check?: (s: S) => string | null;
  result: (s: S) => R;
  /** The line left behind once answered. */
  answered: (s: S, r: R) => string;
};

function keyOf(str: string | undefined, key: readline.Key | undefined): Key {
  const k: Key = { name: key?.name, ctrl: key?.ctrl, meta: key?.meta, shift: key?.shift };
  if (str && !key?.ctrl && !key?.meta && (str.length > 1 || str >= ' ')) k.ch = str;
  if (key?.name === 'space') k.ch = ' ';
  return k;
}

function runPrompt<S, R>(spec: PromptSpec<S, R>): Promise<R | Back> {
  const out = process.stdout;
  const stdin = process.stdin;
  const view = new InPlace(out);
  let state = spec.initial;
  let error: string | null = null;
  return new Promise((resolve) => {
    readline.emitKeypressEvents(stdin);
    stdin.setRawMode(true);
    stdin.resume();
    view.start();
    const draw = () => view.render(spec.render(state, error));
    const onResize = () => draw();
    const finish = (value: R | Back, line: string | null) => {
      stdin.off('keypress', onKey);
      out.off('resize', onResize);
      view.stop(line ? [line] : []);
      stdin.setRawMode(false);
      stdin.pause();
      resolve(value);
    };
    const onKey = (str: string | undefined, key: readline.Key | undefined) => {
      const step = spec.reduce(state, keyOf(str, key));
      state = step.state;
      error = null;
      if (step.done === 'abort') {
        finish(BACK, null);
        out.write(`${styleFor(out).gray('Bye.')}\n`);
        restoreTerminal();
        hardExit(130);
      }
      if (step.done === 'cancel') return finish(BACK, null);
      if (step.done === 'submit') {
        error = spec.check?.(state) ?? null;
        if (!error) {
          const r = spec.result(state);
          return finish(r, spec.answered(state, r));
        }
      }
      draw();
    };
    stdin.on('keypress', onKey);
    out.on('resize', onResize);
    draw();
  });
}

const st = () => styleFor(process.stdout);
const question = (label: string) => `${st().accent(sym.dot)} ${st().bold(label)}`;
const answeredLine = (label: string, answer: string) => `${st().green(sym.tick)} ${label} ${st().gray(sym.bullet)} ${st().accent(answer)}`;
const hint = (text: string) => `  ${st().gray(text)}`;

export type Choice<T> = { label: string; value: T; hint?: string; description?: string; disabled?: boolean };

/** Pick one. Returns BACK on Esc or q. */
export function select<T>(label: string, choices: Choice<T>[], opts: { initial?: number; numbers?: boolean; quitHint?: boolean } = {}): Promise<T | Back> {
  const s = st();
  const disabled = choices.map((c) => Boolean(c.disabled));
  let index = opts.initial ?? 0;
  if (disabled[index]) index = Math.max(0, disabled.findIndex((d) => !d));
  const numbers = opts.numbers ?? choices.length <= 10;
  // Long lists scroll: at most this many rows on screen.
  const maxRows = () => Math.max(5, Math.min(choices.length, (process.stdout.rows || 24) - 6));
  // Hints line up in one column after the longest label.
  const labelWidth = Math.max(...choices.map((c) => visibleWidth(c.label)));
  return runPrompt<MenuState, T>({
    initial: { index, count: choices.length, disabled },
    reduce: menuReduce,
    render: (m) => {
      const rows = maxRows();
      const first = Math.min(Math.max(0, m.index - Math.floor(rows / 2)), Math.max(0, choices.length - rows));
      const lines = [question(label)];
      for (let i = first; i < Math.min(choices.length, first + rows); i++) {
        const c = choices[i];
        const on = i === m.index;
        const num = numbers ? s.gray(i < 10 ? `${(i + 1) % 10} ` : '  ') : '';
        const text = c.disabled ? s.gray(c.label) : on ? s.accent(s.bold(c.label)) : c.label;
        lines.push(`${on ? s.accent(sym.pointer) : ' '} ${num}${c.hint ? `${padEnd(text, labelWidth)}   ${s.gray(c.hint)}` : text}`);
      }
      if (choices.length > rows) lines.push(s.gray(`  ${m.index + 1} of ${choices.length}`));
      const d = choices[m.index]?.description;
      lines.push(d ? `  ${s.italic(s.gray(d))}` : '');
      lines.push(hint(`${supportsUnicode() ? '↑/↓' : 'up/down'} move ${sym.bullet} enter select${numbers ? ` ${sym.bullet} ${choices.length >= 10 ? '0-9' : `1-${choices.length}`} pick` : ''} ${sym.bullet} ${opts.quitHint ? 'q quit' : 'esc back'}`));
      return lines;
    },
    result: (m) => choices[m.index].value,
    answered: (m) => answeredLine(label, choices[m.index].label),
  });
}

/** Pick any number. Returns the values checked. */
export function multiselect<T>(label: string, choices: (Choice<T> & { checked?: boolean })[]): Promise<T[] | Back> {
  const s = st();
  return runPrompt<MultiState, T[]>({
    initial: { index: 0, checked: choices.map((c) => Boolean(c.checked)) },
    reduce: multiReduce,
    render: (m) => {
      const lines = [question(label)];
      choices.forEach((c, i) => {
        const on = i === m.index;
        const box = m.checked[i] ? s.green(sym.boxOn) : s.gray(sym.boxOff);
        lines.push(`${on ? s.accent(sym.pointer) : ' '} ${box} ${on ? s.accent(c.label) : c.label}${c.hint ? `  ${s.gray(c.hint)}` : ''}`);
      });
      const d = choices[m.index]?.description;
      lines.push(d ? `  ${s.italic(s.gray(d))}` : '');
      lines.push(hint(`space toggle ${sym.bullet} a all ${sym.bullet} enter confirm ${sym.bullet} esc back`));
      return lines;
    },
    result: (m) => choices.filter((_, i) => m.checked[i]).map((c) => c.value),
    answered: (m) => answeredLine(label, choices.filter((_, i) => m.checked[i]).map((c) => c.label).join(', ') || 'none'),
  });
}

/** One line of text. `validate` returns a message to keep asking; `initial` is shown as the default when empty. */
export function text(label: string, opts: { initial?: string; placeholder?: string; validate?: (v: string) => string | null; secret?: boolean } = {}): Promise<string | Back> {
  const s = st();
  const value = (t: TextState) => (t.value.trim() === '' && opts.initial !== undefined ? opts.initial : t.value.trim());
  return runPrompt<TextState, string>({
    initial: { value: '', cursor: 0 },
    reduce: textReduce,
    render: (t, error) => {
      const chars = Array.from(t.value);
      const before = chars.slice(0, t.cursor).join('');
      const at = chars[t.cursor] ?? ' ';
      const after = chars.slice(t.cursor + 1).join('');
      const caret = s.depth ? `\x1b[7m${at}\x1b[27m` : `${at === ' ' ? '_' : at}`;
      let field = `${before}${caret}${after}`;
      if (!t.value && (opts.placeholder || opts.initial)) field = `${caret}${s.gray(opts.placeholder ?? opts.initial ?? '')}`;
      // Long input scrolls: keep the end of the field (where the caret usually is) in view.
      const room = columnsOf(process.stdout) - 6;
      if (visibleWidth(field) > room && t.cursor > room - 4) {
        const shown = Array.from(t.value).slice(t.cursor - (room - 6), t.cursor);
        field = `${sym.ellipsis}${shown.join('')}${caret}${after}`;
      }
      const lines = [question(label), `  ${s.accent(sym.pointer)} ${field}`];
      lines.push(error ? `  ${s.yellow(sym.warn)} ${s.yellow(error)}` : hint(`enter confirm ${sym.bullet} esc back${opts.initial ? ` ${sym.bullet} empty keeps ${opts.initial}` : ''}`));
      return lines;
    },
    check: (t) => opts.validate?.(value(t)) ?? null,
    result: value,
    answered: (_, r) => answeredLine(label, r || s.gray('none')),
  });
}

/** Yes or no. */
export function confirm(label: string, opts: { initial?: boolean } = {}): Promise<boolean | Back> {
  const s = st();
  return runPrompt<ConfirmState, boolean>({
    initial: { value: opts.initial ?? true },
    reduce: confirmReduce,
    render: (c) => [
      `${question(label)} ${s.gray(opts.initial === false ? '(y/N)' : '(Y/n)')}`,
      `  ${c.value ? s.accent(s.underline('Yes')) : s.gray('Yes')} ${s.gray('/')} ${!c.value ? s.accent(s.underline('No')) : s.gray('No')}`,
    ],
    result: (c) => c.value,
    answered: (_, r) => answeredLine(label, r ? 'Yes' : 'No'),
  });
}

// ---------------------------------------------------------------------------
// Command output touches

/** Colours guard's table: the PASS / WARN / FAIL / INFO column, regressions and the verdict line. Text is unchanged without colour. */
export function colorGuard(text: string, s: Style): string {
  if (!s.depth) return text;
  const tone: Record<string, Paint> = { PASS: s.green, WARN: s.yellow, FAIL: (x) => s.bold(s.red(x)), INFO: s.blue };
  return text
    .split('\n')
    .map((line, i) => {
      if (i === 0 && line.startsWith('shubi guard:')) return s.bold(line);
      let m = /^(PASS|WARN|FAIL|INFO)( +)(.*?)(  )(.*)$/.exec(line);
      if (m) return `${tone[m[1]](m[1])}${m[2]}${s.bold(m[3])}${m[4]}${m[1] === 'PASS' || m[1] === 'INFO' ? s.gray(m[5]) : m[5]}`;
      m = /^(PASS|FAIL)(: .*)$/.exec(line);
      if (m) return tone[m[1]](s.bold(`${m[1]}${m[2]}`));
      m = /^(  )(REGRESSION|improved|changed)(.*)$/.exec(line);
      if (m) return `${m[1]}${m[2] === 'REGRESSION' ? s.red(s.bold(m[2])) : m[2] === 'improved' ? s.green(m[2]) : s.yellow(m[2])}${m[3]}`;
      return line;
    })
    .join('\n');
}

// ---------------------------------------------------------------------------
// Input helpers

/** Adds https:// when missing and checks the result is a web address with a host. */
export function normalizeUrl(input: string): { url: string } | { error: string } {
  const raw = input.trim();
  if (!raw) return { error: 'Type the site address, for example example.com' };
  if (/\s/.test(raw)) return { error: 'An address has no spaces' };
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  let u: URL;
  try {
    u = new URL(withScheme);
  } catch {
    return { error: `"${raw}" is not a valid address` };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { error: 'Use an http:// or https:// address' };
  const host = u.hostname;
  const ip = /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith('[');
  if (!ip && host !== 'localhost' && !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(host)) return { error: `"${host}" does not look like a site address` };
  return { url: u.pathname === '/' && !u.search && !u.hash ? u.origin : u.href };
}

/** Splits typed or drag-and-dropped paths: spaces separate, quotes and backslash-escaped spaces keep them together. */
export function splitPaths(input: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: string | null = null;
  let has = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (ch === '\\' && i + 1 < input.length && /[\s'"\\()&]/.test(input[i + 1])) {
      cur += input[++i];
      has = true;
    } else if (/\s/.test(ch)) {
      if (has || cur) out.push(cur);
      cur = '';
      has = false;
    } else {
      cur += ch;
      has = true;
    }
  }
  if (has || cur) out.push(cur);
  return out.filter(Boolean);
}

/** Quotes a command-line argument for the shell when it needs it. */
export function shellQuote(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}
