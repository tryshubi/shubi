// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Shubi (https://tryshubi.com). Part of shubi: https://github.com/tryshubi/shubi
// Keep this notice and the attributions listed in NOTICE (AGPL-3.0 section 7 terms).
import { describe, expect, it } from 'vitest';
import {
  bannerRows, barParts, box, colorDepth, colorGuard, confirmReduce, formatElapsed, isCI, makeStyle, menuReduce, multiReduce, normalizeUrl,
  renderBar, scoreTone, shellQuote, splitPaths, stripAnsi, supportsUnicode, symbolsFor, textReduce, truncate, visibleWidth, wrap,
} from '../src/ui.ts';
import type { MenuState, TextState } from '../src/ui.ts';
import { crawlFrame } from '../src/views.ts';

const tty = { isTTY: true };
const pipe = { isTTY: false };

describe('colour decisions', () => {
  it('colours a terminal and not a pipe', () => {
    expect(colorDepth(tty, { TERM: 'xterm-256color' })).toBe(256);
    expect(colorDepth(tty, { TERM: 'xterm' })).toBe(16);
    expect(colorDepth(pipe, { TERM: 'xterm-256color' })).toBe(0);
    expect(colorDepth(undefined, {})).toBe(0);
    expect(colorDepth(tty, { TERM: 'dumb' })).toBe(0);
  });
  it('respects NO_COLOR when set and not empty', () => {
    expect(colorDepth(tty, { NO_COLOR: '1', TERM: 'xterm-256color' })).toBe(0);
    expect(colorDepth(tty, { NO_COLOR: '', TERM: 'xterm' })).toBe(16);
  });
  it('lets FORCE_COLOR override both ways', () => {
    expect(colorDepth(pipe, { FORCE_COLOR: '1' })).toBe(16);
    expect(colorDepth(pipe, { FORCE_COLOR: '3' })).toBe(256);
    expect(colorDepth(tty, { FORCE_COLOR: '0', TERM: 'xterm-256color' })).toBe(0);
    expect(colorDepth(tty, { FORCE_COLOR: 'false' })).toBe(0);
  });
  it('makes plain text with no colour depth', () => {
    const s = makeStyle(0);
    expect(s.red('x')).toBe('x');
    expect(s.bold(s.accent('y'))).toBe('y');
    expect(makeStyle(16).red('x')).toBe('\x1b[31mx\x1b[39m');
    expect(makeStyle(256).red('x')).toBe('\x1b[38;5;167mx\x1b[39m');
  });
  it('detects CI', () => {
    expect(isCI({ CI: 'true' })).toBe(true);
    expect(isCI({ CI: 'false' })).toBe(false);
    expect(isCI({ GITHUB_ACTIONS: 'true' })).toBe(true);
    expect(isCI({})).toBe(false);
  });
  it('falls back to ASCII on old consoles', () => {
    expect(supportsUnicode({}, 'darwin')).toBe(true);
    expect(supportsUnicode({ TERM: 'linux' }, 'linux')).toBe(false);
    expect(supportsUnicode({}, 'win32')).toBe(false);
    expect(supportsUnicode({ WT_SESSION: 'x' }, 'win32')).toBe(true);
    expect(supportsUnicode({ SHUBI_ASCII: '1' }, 'darwin')).toBe(false);
    expect(symbolsFor(false).tick).toBe('+');
  });
});

describe('text measuring', () => {
  const red = makeStyle(16).red;
  it('strips colour codes', () => {
    expect(stripAnsi(red('hello'))).toBe('hello');
    expect(visibleWidth(`${red('ab')}c`)).toBe(3);
  });
  it('truncates at the end, keeping colour codes closed', () => {
    expect(truncate('abcdefghij', 5, { ellipsis: '…' })).toBe('abcd…');
    expect(truncate('abc', 5, { ellipsis: '…' })).toBe('abc');
    const cut = truncate(red('abcdefghij'), 6, { ellipsis: '…' });
    expect(stripAnsi(cut)).toBe('abcde…');
    expect(cut.endsWith('\x1b[0m')).toBe(true);
  });
  it('truncates URLs in the middle', () => {
    const url = 'https://example.com/a/very/long/path/to/a/page.html';
    const cut = truncate(url, 20, { where: 'middle', ellipsis: '…' });
    expect(cut).toHaveLength(20);
    expect(cut.startsWith('https://ex')).toBe(true);
    expect(cut.endsWith('page.html')).toBe(true);
  });
  it('wraps words', () => {
    expect(wrap('one two three four', 9)).toEqual(['one two', 'three', 'four']);
    expect(wrap('abcdefghijk', 4)).toEqual(['abcd', 'efgh', 'ijk']);
  });
});

describe('bars and numbers', () => {
  const ascii = symbolsFor(false);
  it('renders bars by ratio and clamps', () => {
    expect(renderBar(0.5, 10, ascii)).toBe('#####-----');
    expect(renderBar(0, 4, ascii)).toBe('----');
    expect(renderBar(2, 4, ascii)).toBe('####');
    expect(renderBar(Number.NaN, 4, ascii)).toBe('----');
    expect(barParts(0.74, 20, ascii)[0]).toHaveLength(15);
  });
  it('colours scores by threshold', () => {
    expect(scoreTone(80)).toBe('green');
    expect(scoreTone(79)).toBe('yellow');
    expect(scoreTone(50)).toBe('yellow');
    expect(scoreTone(49)).toBe('red');
    expect(scoreTone(null)).toBe('gray');
  });
  it('formats elapsed time', () => {
    expect(formatElapsed(5_000)).toBe('0:05');
    expect(formatElapsed(65_000)).toBe('1:05');
    expect(formatElapsed(3_725_000)).toBe('1:02:05');
  });
});

describe('banner and box', () => {
  it('draws five even rows of block letters', () => {
    const rows = bannerRows(true);
    expect(rows).toHaveLength(5);
    expect(new Set(rows.map((r) => r.length)).size).toBe(1);
    expect(bannerRows(false).join('')).not.toMatch(/[█▀▄]/);
  });
  it('boxes lines to one width', () => {
    const lines = box(['short', 'a much longer line that is cut'], { width: 20, title: 'T', symbols: symbolsFor(false) });
    expect(new Set(lines.map(visibleWidth))).toEqual(new Set([20]));
    expect(lines[0].startsWith('+- T ')).toBe(true);
  });
});

describe('menu reducer', () => {
  const m: MenuState = { index: 0, count: 4 };
  it('moves with arrows and j/k and wraps', () => {
    expect(menuReduce(m, { name: 'down' }).state.index).toBe(1);
    expect(menuReduce(m, { ch: 'j' }).state.index).toBe(1);
    expect(menuReduce(m, { name: 'up' }).state.index).toBe(3);
    expect(menuReduce({ ...m, index: 3 }, { ch: 'k' }).state.index).toBe(2);
  });
  it('skips disabled items', () => {
    expect(menuReduce({ ...m, disabled: [false, true, false, false] }, { name: 'down' }).state.index).toBe(2);
  });
  it('submits, picks by number, cancels and aborts', () => {
    expect(menuReduce(m, { name: 'return' }).done).toBe('submit');
    expect(menuReduce(m, { ch: '3' })).toEqual({ state: { ...m, index: 2 }, done: 'submit' });
    expect(menuReduce(m, { ch: '9' }).done).toBeUndefined();
    expect(menuReduce(m, { ch: 'q' }).done).toBe('cancel');
    expect(menuReduce(m, { name: 'escape' }).done).toBe('cancel');
    expect(menuReduce(m, { name: 'c', ctrl: true }).done).toBe('abort');
  });
});

describe('checkbox reducer', () => {
  it('toggles one and all', () => {
    const s = { index: 1, checked: [false, false, true] };
    expect(multiReduce(s, { name: 'space', ch: ' ' }).state.checked).toEqual([false, true, true]);
    expect(multiReduce(s, { ch: 'a' }).state.checked).toEqual([true, true, true]);
    expect(multiReduce({ ...s, checked: [true, true, true] }, { ch: 'a' }).state.checked).toEqual([false, false, false]);
    expect(multiReduce(s, { name: 'return' }).done).toBe('submit');
  });
});

describe('text and confirm reducers', () => {
  const type = (s: TextState, keys: Parameters<typeof textReduce>[1][]) => keys.reduce((acc, k) => textReduce(acc, k).state, s);
  it('edits a line', () => {
    let s = type({ value: '', cursor: 0 }, [{ ch: 'a' }, { ch: 'c' }, { name: 'left' }, { ch: 'b' }]);
    expect(s).toEqual({ value: 'abc', cursor: 2 });
    s = type(s, [{ name: 'backspace' }]);
    expect(s).toEqual({ value: 'ac', cursor: 1 });
    s = type(s, [{ name: 'end' }, { ch: 'pasted text' }]);
    expect(s.value).toBe('acpasted text');
    s = type(s, [{ name: 'w', ctrl: true }]);
    expect(s.value).toBe('acpasted ');
    s = type(s, [{ name: 'u', ctrl: true }]);
    expect(s).toEqual({ value: '', cursor: 0 });
    expect(type({ value: '', cursor: 0 }, [{ ch: 'a\x1b[b' }]).value).toBe('a[b');
  });
  it('confirms with y, n and enter', () => {
    expect(confirmReduce({ value: false }, { ch: 'y' })).toEqual({ state: { value: true }, done: 'submit' });
    expect(confirmReduce({ value: true }, { ch: 'n' })).toEqual({ state: { value: false }, done: 'submit' });
    expect(confirmReduce({ value: false }, { name: 'return' }).done).toBe('submit');
    expect(confirmReduce({ value: false }, { name: 'left' }).state.value).toBe(true);
  });
});

describe('input helpers', () => {
  it('normalises site addresses', () => {
    expect(normalizeUrl('example.com')).toEqual({ url: 'https://example.com' });
    expect(normalizeUrl('http://example.com/blog/')).toEqual({ url: 'http://example.com/blog/' });
    expect(normalizeUrl('localhost:3000')).toEqual({ url: 'https://localhost:3000' });
    expect('error' in normalizeUrl('not a url')).toBe(true);
    expect('error' in normalizeUrl('ftp://example.com')).toBe(true);
    expect('error' in normalizeUrl('example')).toBe(true);
    expect('error' in normalizeUrl('')).toBe(true);
  });
  it('splits dropped paths', () => {
    expect(splitPaths("a.log '/my logs/b.log' c\\ d.log")).toEqual(['a.log', '/my logs/b.log', 'c d.log']);
    expect(splitPaths('  ')).toEqual([]);
  });
  it('quotes shell arguments only when needed', () => {
    expect(shellQuote('https://example.com')).toBe('https://example.com');
    expect(shellQuote('Acme Co')).toBe("'Acme Co'");
    expect(shellQuote("it's")).toBe("'it'\\''s'");
  });
});

describe('guard colours', () => {
  const out = 'shubi guard: https://x/  (2026-12-01 10:00 UTC)\n\nPASS  robots.txt  found\nFAIL  GPTBot      blocked\n\nFAIL: 1 failed, 0 warnings.\n';
  it('leaves the text unchanged without colour', () => {
    expect(colorGuard(out, makeStyle(0))).toBe(out);
  });
  it('only adds colour codes', () => {
    const c = colorGuard(out, makeStyle(16));
    expect(c).not.toBe(out);
    expect(stripAnsi(c)).toBe(out);
  });
});

describe('live crawl panel', () => {
  const frame = (columns: number) =>
    crawlFrame(
      { stage: 'pages', done: 212, queued: 900, remaining: 288, errors: 3, url: 'https://example.com/blog/a-very-long-article-name-that-goes-on-and-on', totals: {} },
      { stages: ['start', 'pages', 'resources', 'external', 'analyse', 'report'], frame: 0, elapsedMs: 102_000, rate: 8.44, columns, style: makeStyle(0) },
    );
  it('caps the bar at the page limit and shows the counts', () => {
    const lines = frame(100);
    expect(lines[0]).toMatch(/Crawling pages.*1:42$/);
    expect(lines[1]).toContain('212 / 500 pages  42%');
    expect(lines[2]).toContain('212 done');
    expect(lines[2]).toContain('900 waiting');
    expect(lines[2]).toContain('3 errors');
    expect(lines[2]).toContain('8.4/s');
    expect(lines.at(-1)).toContain('resources');
  });
  it('fits a 60-column terminal', () => {
    for (const l of frame(60)) expect(visibleWidth(l)).toBeLessThanOrEqual(60);
  });
});
