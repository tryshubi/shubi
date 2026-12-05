// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Shubi (https://tryshubi.com). Part of shubi: https://github.com/tryshubi/shubi
// Keep this notice and the attributions listed in NOTICE (AGPL-3.0 section 7 terms).
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { findChrome } from './render.ts';
import type { Store } from './store.ts';

// Mobile speed and Core Web Vitals for a sample of pages. Both routes run Lighthouse:
// - with PAGESPEED_API_KEY: Google's PageSpeed Insights API, which also returns data from real Chrome users;
// - without a key: Lighthouse on this machine through the installed Chrome. No key, no quota, lab data only.

export type SpeedRow = {
  url: string; strategy: string; performance: number | null; lcp_ms: number | null; cls: number | null; tbt_ms: number | null; fcp_ms: number | null; speed_index_ms: number | null;
  field_lcp_ms: number | null; field_inp_ms: number | null; field_cls: number | null; field_verdict: string | null; error: string | null; source: string;
};

type Psi = {
  error?: { message?: string };
  lighthouseResult?: { categories?: { performance?: { score?: number | null } }; audits?: Record<string, { numericValue?: number }> };
  loadingExperience?: { overall_category?: string; metrics?: Record<string, { percentile?: number }> };
};

/** Runs Lighthouse locally. The first run downloads it through npx. */
function localLighthouse(url: string, chrome: string): Promise<Psi> {
  return new Promise((resolve) => {
    const args = ['-y', 'lighthouse@13', url, '--only-categories=performance', '--output=json', '--output-path=stdout', '--quiet', '--chrome-flags=--headless=new --no-first-run'];
    // On Windows npx is a .cmd file, which Node will not run without a shell. Run npm's npx script
    // with this Node instead, so crawled URLs never pass through a shell.
    const npxCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js');
    const [cmd, argv] = process.platform === 'win32' && existsSync(npxCli) ? [process.execPath, [npxCli, ...args]] : ['npx', args];
    execFile(cmd, argv, { maxBuffer: 200 * 1024 * 1024, timeout: 240_000, env: { ...process.env, CHROME_PATH: chrome } }, (error, stdout) => {
      try {
        resolve({ lighthouseResult: JSON.parse(stdout.slice(stdout.indexOf('{'))) as Psi['lighthouseResult'] });
      } catch {
        resolve({ error: { message: `Lighthouse did not finish${error ? `: ${error.message.split('\n')[0]}` : ''}` } });
      }
    });
  });
}

const round = (n: number | undefined): number | null => (typeof n === 'number' ? Math.round(n) : null);

export async function runPageSpeed(store: Store, count: number, onProgress?: (done: number, total: number, url: string) => void): Promise<number> {
  store.db.exec(`create table if not exists pagespeed (url text not null, strategy text not null, performance integer, lcp_ms integer, cls real, tbt_ms integer, fcp_ms integer, speed_index_ms integer, field_lcp_ms integer, field_inp_ms integer, field_cls real, field_verdict text, error text, source text, primary key (url, strategy))`);
  try {
    store.db.exec('alter table pagespeed add column source text');
  } catch {
    // already there
  }
  // The homepage, then the pages the site links to most.
  const pages = store.all<{ url: string }>(
    `select u.url from urls u where u.internal = 1 and u.kind = 'page' and u.indexable = 1 order by u.depth is null, (u.depth = 0) desc, (select count(distinct l.from_id) from links l where l.to_id = u.id and l.type = 'a') desc, u.depth, u.id limit ?`,
    count,
  );
  let key = process.env.PAGESPEED_API_KEY;
  let refusals = 0;
  let googleRefused = false;
  let chrome = key ? null : findChrome();
  if (!key && !chrome) throw new Error('Page speed needs either PAGESPEED_API_KEY (in the shell, .env or .env.local) or Chrome installed on this machine.');
  let done = 0;
  for (const { url } of pages) {
    onProgress?.(done, pages.length, url);
    const row: SpeedRow = { url, strategy: 'mobile', performance: null, lcp_ms: null, cls: null, tbt_ms: null, fcp_ms: null, speed_index_ms: null, field_lcp_ms: null, field_inp_ms: null, field_cls: null, field_verdict: null, error: null, source: key ? 'Google PageSpeed Insights' : 'Lighthouse on this machine' };
    try {
      let data: Psi;
      if (key) {
        const api = new URL('https://www.googleapis.com/pagespeedonline/v5/runPagespeed');
        api.searchParams.set('url', url);
        api.searchParams.set('strategy', 'mobile');
        api.searchParams.set('category', 'performance');
        api.searchParams.set('key', key);
        const ask = async (): Promise<Psi> => {
          const res = await fetch(api, { signal: AbortSignal.timeout(90_000) });
          const body = (await res.json()) as Psi;
          if (!res.ok && !body.error) body.error = { message: `HTTP ${res.status}` };
          return body;
        };
        data = await ask();
        // Google sometimes refuses one call and accepts the next, most often just after a key was changed.
        if (data.error) {
          await new Promise((r) => setTimeout(r, 4000));
          data = await ask();
        }
        // A refused key (not enabled, restricted, out of quota) should not cost the whole measurement.
        if (data.error) googleRefused = true;
        if (data.error && (chrome = findChrome())) {
          refusals += 1;
          console.error(`Google PageSpeed Insights refused this request (${data.error.message ?? 'unknown error'}). Measured with Lighthouse on this machine instead.`);
          // Two refusals in a row: stop asking Google for the rest of this run.
          if (refusals >= 2) key = undefined;
          row.source = 'Lighthouse on this machine';
          data = await localLighthouse(url, chrome);
        } else refusals = 0;
      } else data = await localLighthouse(url, chrome!);
      if (data.error) row.error = (data.error.message ?? 'unknown error').slice(0, 200);
      else {
        const a = data.lighthouseResult?.audits ?? {};
        const score = data.lighthouseResult?.categories?.performance?.score;
        row.performance = typeof score === 'number' ? Math.round(score * 100) : null;
        row.lcp_ms = round(a['largest-contentful-paint']?.numericValue);
        row.cls = typeof a['cumulative-layout-shift']?.numericValue === 'number' ? Math.round(a['cumulative-layout-shift'].numericValue * 1000) / 1000 : null;
        row.tbt_ms = round(a['total-blocking-time']?.numericValue);
        row.fcp_ms = round(a['first-contentful-paint']?.numericValue);
        row.speed_index_ms = round(a['speed-index']?.numericValue);
        const f = data.loadingExperience?.metrics ?? {};
        row.field_lcp_ms = round(f.LARGEST_CONTENTFUL_PAINT_MS?.percentile);
        row.field_inp_ms = round(f.INTERACTION_TO_NEXT_PAINT?.percentile);
        row.field_cls = typeof f.CUMULATIVE_LAYOUT_SHIFT_SCORE?.percentile === 'number' ? f.CUMULATIVE_LAYOUT_SHIFT_SCORE.percentile / 100 : null;
        row.field_verdict = Object.keys(f).length ? (data.loadingExperience?.overall_category ?? null) : null;
      }
    } catch (e) {
      row.error = (e as Error).message.slice(0, 200);
    }
    const cols = Object.keys(row) as (keyof SpeedRow)[];
    store.db.prepare(`insert or replace into pagespeed (${cols.join(', ')}) values (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => row[c]));
    done += 1;
    // Stop early when Google refuses (quota or key problem) instead of failing every page the same way.
    if (row.error && googleRefused && done === 1) break;
  }
  return done;
}
