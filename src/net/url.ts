// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Shubi (https://tryshubi.com). Part of shubi: https://github.com/tryshubi/shubi
// Keep this notice and the attributions listed in NOTICE (AGPL-3.0 section 7 terms).
import net from 'node:net';

export type InputErrorCode = 'EMPTY' | 'INVALID_URL' | 'UNSUPPORTED_SCHEME' | 'CREDENTIALS_IN_URL' | 'PORT_NOT_ALLOWED' | 'INVALID_HOST';

/** The URL a person typed cannot be scanned. Never a finding about the site. */
export class ScanInputError extends Error {
  code: InputErrorCode;
  constructor(code: InputErrorCode, message: string) {
    super(message);
    this.name = 'ScanInputError';
    this.code = code;
  }
}

/** Host without the brackets WHATWG URL keeps around IPv6 literals. */
export function bareHost(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, '');
}

export function hasDefaultPort(url: URL): boolean {
  // WHATWG URL drops the port when it is the default for the scheme.
  return url.port === '';
}

/**
 * Turn what a person typed into the URL to scan. Accepts "example.com".
 * WHATWG URL parsing already normalises odd IPv4 spellings (0x7f.1, 2130706433),
 * so address checks later see the canonical form.
 */
export function normalizeTarget(input: string, opts: { allowPrivate?: boolean } = {}): URL {
  const raw = input.trim();
  if (!raw) throw new ScanInputError('EMPTY', 'Enter a website address.');
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw) ? raw : `https://${raw}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new ScanInputError('INVALID_URL', `"${raw}" is not a valid website address.`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ScanInputError('UNSUPPORTED_SCHEME', 'Only http and https addresses can be scanned.');
  }
  if (url.username || url.password) {
    throw new ScanInputError('CREDENTIALS_IN_URL', 'Addresses with a username or password cannot be scanned.');
  }
  if (!opts.allowPrivate && !hasDefaultPort(url)) {
    throw new ScanInputError('PORT_NOT_ALLOWED', 'Only the standard web ports (80 and 443) can be scanned.');
  }
  const host = bareHost(url);
  if (!host) throw new ScanInputError('INVALID_HOST', 'The address has no host name.');
  if (!opts.allowPrivate && net.isIP(host) === 0 && !host.includes('.')) {
    throw new ScanInputError('INVALID_HOST', `"${host}" is not a public host name.`);
  }
  url.hash = '';
  return url;
}

/** Canonical key for de-duplicating crawl URLs. Fragments never reach the server. */
export function crawlKey(url: URL): string {
  const copy = new URL(url.href);
  copy.hash = '';
  return copy.href;
}
