// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Shubi (https://tryshubi.com). Part of shubi: https://github.com/tryshubi/shubi
// Keep this notice and the attributions listed in NOTICE (AGPL-3.0 section 7 terms).
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Optional JavaScript rendering through a Chrome that is already installed on this machine.
// Each page is opened in a fresh, empty profile and the finished DOM is read back.
// Internal tool only: Chrome applies none of the address checks the fetcher does.

const winRoots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter((d): d is string => Boolean(d));
const WINDOWS = winRoots.flatMap((root) => [
  path.win32.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  path.win32.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  path.win32.join(root, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
]);

const CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/snap/bin/chromium',
  '/usr/bin/microsoft-edge',
  '/usr/bin/brave-browser',
  ...(process.platform === 'win32' ? WINDOWS : []),
];

export function findChrome(): string | null {
  const fromEnv = process.env.SHUBI_CHROME;
  if (fromEnv) return existsSync(fromEnv) ? fromEnv : null;
  return CANDIDATES.find((p) => existsSync(p)) ?? null;
}

// Profiles of Chrome runs still in progress. Removed on exit too, so Ctrl+C leaves nothing behind.
const liveProfiles = new Set<string>();
let exitHook = false;
let warned = false;

function removeProfile(profile: string): void {
  liveProfiles.delete(profile);
  try {
    rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // Windows can hold the folder (EBUSY, EPERM) for a moment after Chrome exits. A leftover temp folder is harmless.
  }
}

/** The page's HTML after its scripts ran, or null when Chrome could not produce it. */
export function renderHtml(chrome: string, url: string, userAgent: string, waitMs = 8000): Promise<string | null> {
  if (!exitHook) {
    exitHook = true;
    process.on('exit', () => {
      for (const p of [...liveProfiles]) removeProfile(p);
    });
  }
  const profile = mkdtempSync(path.join(os.tmpdir(), 'shubi-render-'));
  liveProfiles.add(profile);
  const args = ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--mute-audio', '--hide-scrollbars', '--disable-extensions', '--disable-background-networking', '--disable-crash-reporter', '--disable-breakpad', `--user-data-dir=${profile}`, `--user-agent=${userAgent}`, `--virtual-time-budget=${waitMs}`, '--dump-dom', url];
  return new Promise((resolve) => {
    execFile(chrome, args, { maxBuffer: 40 * 1024 * 1024, timeout: waitMs + 30_000, killSignal: 'SIGKILL' }, (error, stdout) => {
      removeProfile(profile);
      const ok = !error && /<html[\s>]/i.test(stdout);
      if (!ok && !warned) {
        warned = true;
        console.error(`\nChrome could not render ${url}${error ? ` (${error.message.split('\n')[0].slice(0, 200)})` : ''}. Pages Chrome cannot render are judged on their raw HTML.`);
      }
      resolve(ok ? stdout : null);
    });
  });
}
