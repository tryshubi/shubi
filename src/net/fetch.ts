// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Shubi (https://tryshubi.com). Part of shubi: https://github.com/tryshubi/shubi
// Keep this notice and the attributions listed in NOTICE (AGPL-3.0 section 7 terms).
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';
import type { Readable } from 'node:stream';
import { isPublicAddress } from './ip.ts';
import { bareHost, hasDefaultPort } from './url.ts';

// HTTP client for fetching pages named by strangers.
//
// - The host name is resolved here and every resolved address is checked. The
//   connection is then made to those checked addresses, so a second DNS answer
//   cannot swap in a private one (DNS rebinding).
// - Redirects are followed by hand and every hop is checked again.
// - Hard limits on time, redirects and decompressed size.
// - No cookies, no credentials, no proxy settings from the environment.

export type FetchErrorCode =
  | 'BLOCKED_ADDRESS'
  | 'BLOCKED_PORT'
  | 'BAD_URL'
  | 'BAD_REDIRECT'
  | 'TOO_MANY_REDIRECTS'
  | 'DNS'
  | 'TLS'
  | 'TIMEOUT'
  | 'NETWORK';

export class FetchError extends Error {
  code: FetchErrorCode;
  url: string;
  constructor(code: FetchErrorCode, url: string, message: string) {
    super(message);
    this.name = 'FetchError';
    this.code = code;
    this.url = url;
  }
}

export type FetchOptions = {
  userAgent: string;
  /** Total time for one hop, connect to last byte. */
  timeoutMs?: number;
  /** Cap on the decompressed body. Larger bodies are cut and flagged. */
  maxBytes?: number;
  maxRedirects?: number;
  accept?: string;
  /** Development only: allow private addresses and any port. Never set for public scans. */
  allowPrivate?: boolean;
  /** Decides which resolved addresses may be contacted. Defaults to public addresses only. */
  addressPolicy?: (address: string) => boolean;
  /** Allow ports other than 80 and 443. */
  allowAnyPort?: boolean;
  /** HEAD asks for the status and headers only. Defaults to GET. */
  method?: 'GET' | 'HEAD';
  /** A Range header value, for example "bytes=0-0", to ask for only the start of a file. */
  range?: string;
};

export type RedirectHop = { url: string; status: number; location: string };

export type FetchResult = {
  requestedUrl: string;
  finalUrl: string;
  status: number;
  headers: Record<string, string>;
  body: Buffer;
  /** True when the body was cut at maxBytes. */
  truncated: boolean;
  redirects: RedirectHop[];
  ms: number;
  remoteAddress: string | null;
};

const DEFAULTS = { timeoutMs: 10_000, maxBytes: 2_000_000, maxRedirects: 5 };
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

type Hop = { status: number; headers: Record<string, string>; body: Buffer; truncated: boolean; remoteAddress: string | null };

function flattenHeaders(raw: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined) continue;
    out[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v;
  }
  return out;
}

function classify(err: unknown, url: string): FetchError {
  if (err instanceof FetchError) return err;
  const e = err as NodeJS.ErrnoException;
  const code = e?.code ?? '';
  const message = e?.message ?? String(err);
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'ENODATA') return new FetchError('DNS', url, `DNS lookup failed: ${message}`);
  if (code.startsWith('CERT_') || code.startsWith('ERR_TLS') || code.startsWith('ERR_SSL') || /SELF_SIGNED|UNABLE_TO_VERIFY|ALTNAME/.test(code)) {
    return new FetchError('TLS', url, `TLS error: ${message}`);
  }
  return new FetchError('NETWORK', url, message);
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void;

/**
 * A lookup for http, https and tls that refuses the connection when any resolved address fails the policy.
 * Node skips the lookup function for IP literals, so callers check those themselves.
 */
export function checkedLookup(policy: (address: string) => boolean, href: string): net.LookupFunction {
  const lookup = (hostname: string, options: dns.LookupOptions, cb: LookupCallback) => {
    dns.lookup(hostname, { all: true, family: 0 }, (err, addresses) => {
      if (err) return cb(err, []);
      const refused = addresses.find((a) => !policy(a.address));
      if (!addresses.length || refused) {
        return cb(new FetchError('BLOCKED_ADDRESS', href, `${hostname} resolves to ${refused?.address ?? 'no address'}, which is not a public address.`), []);
      }
      if (options.all) cb(null, addresses);
      else cb(null, addresses[0].address, addresses[0].family);
    });
  };
  return lookup as net.LookupFunction;
}

function requestOnce(url: URL, opts: FetchOptions): Promise<Hop> {
  const policy = opts.allowPrivate ? () => true : (opts.addressPolicy ?? isPublicAddress);
  const anyPort = opts.allowPrivate || opts.allowAnyPort;
  const timeoutMs = opts.timeoutMs ?? DEFAULTS.timeoutMs;
  const maxBytes = opts.maxBytes ?? DEFAULTS.maxBytes;
  const href = url.href;

  return new Promise<Hop>((resolve, reject) => {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return reject(new FetchError('BAD_URL', href, 'Only http and https are fetched.'));
    if (url.username || url.password) return reject(new FetchError('BAD_URL', href, 'URLs with credentials are not fetched.'));
    if (!anyPort && !hasDefaultPort(url)) return reject(new FetchError('BLOCKED_PORT', href, `Port ${url.port} is not allowed.`));

    const host = bareHost(url);
    // Node skips the lookup function for IP literals, so check them here.
    if (net.isIP(host) !== 0 && !policy(host)) return reject(new FetchError('BLOCKED_ADDRESS', href, `Address ${host} is not a public address.`));

    const lookup = checkedLookup(policy, href);

    let settled = false;
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request(url, {
      method: opts.method ?? 'GET',
      agent: false,
      lookup,
      headers: {
        'user-agent': opts.userAgent,
        accept: opts.accept ?? 'text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.5',
        'accept-encoding': 'gzip, deflate, br',
        ...(opts.range ? { range: opts.range } : {}),
      },
    });

    const timer = setTimeout(() => {
      req.destroy(new FetchError('TIMEOUT', href, `No complete response within ${timeoutMs} ms.`));
    }, timeoutMs);

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(classify(err, href));
    };

    req.on('error', fail);
    req.on('response', (res) => {
      const status = res.statusCode ?? 0;
      const headers = flattenHeaders(res.headers);
      const remoteAddress = res.socket?.remoteAddress ?? null;
      const chunks: Buffer[] = [];
      let size = 0;
      let truncated = false;

      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ status, headers, body: Buffer.concat(chunks), truncated, remoteAddress });
      };

      if (REDIRECT_STATUSES.has(status) && headers.location) {
        res.resume();
        return done();
      }

      // "gzip, br" means gzip was applied first, so undo them last to first.
      // No body (204, 304, Content-Length: 0) means nothing to decompress.
      const noBody = opts.method === 'HEAD' || status === 204 || status === 304 || headers['content-length']?.trim() === '0';
      const encodings = noBody ? [] : (headers['content-encoding'] ?? '').toLowerCase().split(',').map((e) => e.trim()).filter((e) => e && e !== 'identity').reverse();
      let stream: Readable = res;
      const decoders: Readable[] = [];
      for (const encoding of encodings) {
        // Lenient flushing: a body that ends early or is empty gives what was decoded instead of "unexpected end of file".
        if (encoding === 'gzip' || encoding === 'x-gzip') stream = stream.pipe(zlib.createGunzip({ finishFlush: zlib.constants.Z_SYNC_FLUSH }));
        else if (encoding === 'deflate') stream = stream.pipe(zlib.createInflate({ finishFlush: zlib.constants.Z_SYNC_FLUSH }));
        else if (encoding === 'br') stream = stream.pipe(zlib.createBrotliDecompress({ finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH }));
        else {
          res.resume();
          return fail(new FetchError('NETWORK', href, `Unsupported content encoding: ${encoding}`));
        }
        decoders.push(stream);
      }

      stream.on('data', (chunk: Buffer) => {
        if (truncated) return;
        size += chunk.length;
        if (size > maxBytes) {
          truncated = true;
          chunks.push(chunk.subarray(0, chunk.length - (size - maxBytes)));
          done();
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      stream.on('end', done);
      for (const d of decoders) d.on('error', fail);
      res.on('error', fail);
    });
    req.end();
  });
}

/** Fetch a URL with address checks, manual redirects and size and time limits. */
export async function safeFetch(input: string | URL, opts: FetchOptions): Promise<FetchResult> {
  const started = Date.now();
  const maxRedirects = opts.maxRedirects ?? DEFAULTS.maxRedirects;
  const requestedUrl = typeof input === 'string' ? input : input.href;
  let current: URL;
  try {
    current = new URL(requestedUrl);
  } catch {
    throw new FetchError('BAD_URL', requestedUrl, 'Not a valid URL.');
  }
  current.hash = '';
  const redirects: RedirectHop[] = [];

  for (;;) {
    const hop = await requestOnce(current, opts);
    const location = hop.headers.location;
    if (REDIRECT_STATUSES.has(hop.status) && location) {
      if (redirects.length >= maxRedirects) throw new FetchError('TOO_MANY_REDIRECTS', current.href, `More than ${maxRedirects} redirects.`);
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        throw new FetchError('BAD_REDIRECT', current.href, `Redirect to an invalid URL: ${location}`);
      }
      if (next.protocol !== 'http:' && next.protocol !== 'https:') {
        throw new FetchError('BAD_REDIRECT', current.href, `Redirect to an unsupported scheme: ${next.protocol}`);
      }
      next.hash = '';
      redirects.push({ url: current.href, status: hop.status, location: next.href });
      current = next;
      continue;
    }
    return {
      requestedUrl,
      finalUrl: current.href,
      status: hop.status,
      headers: hop.headers,
      body: hop.body,
      truncated: hop.truncated,
      redirects,
      ms: Date.now() - started,
      remoteAddress: hop.remoteAddress,
    };
  }
}

/** Decode a body as text using the charset in Content-Type when it is one Node knows. */
export function bodyText(result: Pick<FetchResult, 'body' | 'headers'>): string {
  const match = /charset\s*=\s*"?([^";\s]+)/i.exec(result.headers['content-type'] ?? '');
  const charset = (match?.[1] ?? 'utf-8').toLowerCase();
  try {
    return new TextDecoder(charset).decode(result.body);
  } catch {
    return new TextDecoder('utf-8').decode(result.body);
  }
}
