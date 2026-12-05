// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Shubi (https://tryshubi.com). Part of shubi: https://github.com/tryshubi/shubi
// Keep this notice and the attributions listed in NOTICE (AGPL-3.0 section 7 terms).
import zlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FetchError, safeFetch } from '../src/net/fetch.ts';
import { expandIPv6, isPublicAddress } from '../src/net/ip.ts';
import { ScanInputError, normalizeTarget } from '../src/net/url.ts';
import { serve } from './server.ts';
import type { Fixture } from './server.ts';

const UA = 'ShubiBot-test';

describe('isPublicAddress', () => {
  const blocked = [
    '0.0.0.0', '10.0.0.1', '10.255.255.255', '100.64.0.1', '100.127.255.255', '127.0.0.1', '127.1.2.3',
    '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.0.0.1', '192.0.2.5', '192.88.99.1', '192.168.1.1',
    '198.18.0.1', '198.19.255.255', '198.51.100.7', '203.0.113.9', '224.0.0.1', '239.255.255.255', '240.0.0.1', '255.255.255.255',
    '::', '::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:169.254.169.254', '::ffff:7f00:1', '64:ff9b::7f00:1',
    'fc00::1', 'fd12:3456::1', 'fe80::1', 'fec0::1', 'ff02::1', '2001:db8::1', '2001::1', '2002:7f00:1::1', '3fff::1',
    'fe80::1%eth0', 'not-an-ip', '', '999.1.1.1', '1.2.3',
  ];
  const allowed = ['1.1.1.1', '8.8.8.8', '100.63.255.255', '100.128.0.1', '172.15.0.1', '172.32.0.1', '192.167.1.1', '198.17.0.1', '223.255.255.255', '2606:4700:4700::1111', '2a00:1450:4001::200e', '::ffff:8.8.8.8'];

  it.each(blocked)('refuses %s', (addr) => expect(isPublicAddress(addr)).toBe(false));
  it.each(allowed)('allows %s', (addr) => expect(isPublicAddress(addr)).toBe(true));

  it('expands IPv6 forms', () => {
    expect(expandIPv6('::1')).toEqual([0, 0, 0, 0, 0, 0, 0, 1]);
    expect(expandIPv6('::ffff:192.168.0.1')).toEqual([0, 0, 0, 0, 0, 0xffff, 0xc0a8, 0x0001]);
    expect(expandIPv6('1:2:3:4:5:6:7:8:9')).toBeNull();
    expect(expandIPv6('1::2::3')).toBeNull();
  });
});

describe('normalizeTarget', () => {
  it('adds https and strips the fragment', () => {
    expect(normalizeTarget('example.com').href).toBe('https://example.com/');
    expect(normalizeTarget('  http://Example.com/a#b ').href).toBe('http://example.com/a');
  });

  it.each([
    ['', 'EMPTY'],
    ['ftp://example.com', 'UNSUPPORTED_SCHEME'],
    ['file:///etc/passwd', 'UNSUPPORTED_SCHEME'],
    ['javascript://example.com/%0aalert(1)', 'UNSUPPORTED_SCHEME'],
    ['https://user:pass@example.com', 'CREDENTIALS_IN_URL'],
    ['https://example.com:8443', 'PORT_NOT_ALLOWED'],
    ['http://example.com:22', 'PORT_NOT_ALLOWED'],
    ['localhost', 'INVALID_HOST'],
    ['http://intranet/', 'INVALID_HOST'],
    ['https://exa mple.com', 'INVALID_URL'],
  ])('rejects %s', (input, code) => {
    try {
      normalizeTarget(input);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ScanInputError);
      expect((e as ScanInputError).code).toBe(code);
    }
  });

  it('normalises disguised loopback addresses so the address check sees them', () => {
    for (const input of ['http://2130706433/', 'http://0x7f.0.0.1/', 'http://017700000001/', 'http://127.1/']) {
      expect(normalizeTarget(input).hostname).toBe('127.0.0.1');
    }
  });
});

describe('safeFetch', () => {
  let fx: Fixture;
  const local = { userAgent: UA, addressPolicy: (a: string) => a === '127.0.0.1', allowAnyPort: true };

  beforeAll(async () => {
    fx = await serve({
      '/': { body: 'hello' },
      '/gzip': { headers: { 'content-encoding': 'gzip', 'content-type': 'text/plain' }, body: zlib.gzipSync('x'.repeat(5000)) },
      '/big': { headers: { 'content-type': 'text/plain' }, body: 'y'.repeat(50_000) },
      '/bomb': { headers: { 'content-encoding': 'gzip', 'content-type': 'text/plain' }, body: zlib.gzipSync(Buffer.alloc(5_000_000)) },
      '/slow': { body: 'late', delayMs: 800 },
      '/r1': { status: 302, headers: { location: '/r2' } },
      '/r2': { status: 301, headers: { location: '/' } },
      '/loop': { status: 302, headers: { location: '/loop' } },
      '/to-metadata': { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } },
      '/to-private': { status: 302, headers: { location: 'http://10.0.0.5/admin' } },
      '/to-file': { status: 302, headers: { location: 'file:///etc/passwd' } },
      '/to-other-port': { status: 302, headers: { location: 'http://127.0.0.1:1/' } },
      '/gzip-204': { status: 204, headers: { 'content-encoding': 'gzip' } },
      '/gzip-empty': { headers: { 'content-encoding': 'gzip', 'content-type': 'text/plain' }, body: '' },
      '/gzip-cut': { headers: { 'content-encoding': 'gzip', 'content-type': 'text/plain' }, body: zlib.gzipSync('z'.repeat(5000)).subarray(0, 40) },
      '/gzip-br': { headers: { 'content-encoding': 'gzip, br', 'content-type': 'text/plain' }, body: zlib.brotliCompressSync(zlib.gzipSync('layered')) },
      '/odd-encoding': { headers: { 'content-encoding': 'zstd-unknown', 'content-type': 'text/html' }, body: 'not really' },
    });
  });
  afterAll(() => fx.close());

  const codeOf = async (p: Promise<unknown>): Promise<string> => {
    try {
      await p;
      return 'NO_ERROR';
    } catch (e) {
      return e instanceof FetchError ? e.code : `OTHER:${String(e)}`;
    }
  };

  it('refuses loopback, private and metadata addresses by default', async () => {
    expect(await codeOf(safeFetch(`${fx.origin}/`, { userAgent: UA, allowAnyPort: true }))).toBe('BLOCKED_ADDRESS');
    expect(await codeOf(safeFetch('http://169.254.169.254/latest/meta-data/', { userAgent: UA }))).toBe('BLOCKED_ADDRESS');
    expect(await codeOf(safeFetch('http://[::1]/', { userAgent: UA }))).toBe('BLOCKED_ADDRESS');
    expect(await codeOf(safeFetch('http://[::ffff:127.0.0.1]/', { userAgent: UA }))).toBe('BLOCKED_ADDRESS');
    expect(fx.hits).toEqual([]);
  });

  it('refuses a host name that resolves to a private address', async () => {
    expect(await codeOf(safeFetch(`http://localhost:${fx.port}/`, { userAgent: UA, allowAnyPort: true }))).toBe('BLOCKED_ADDRESS');
    expect(fx.hits).toEqual([]);
  });

  it('refuses non-standard ports by default', async () => {
    expect(await codeOf(safeFetch('http://example.com:8080/', { userAgent: UA }))).toBe('BLOCKED_PORT');
  });

  it('fetches, sends the user agent and follows redirects', async () => {
    const res = await safeFetch(`${fx.origin}/r1`, local);
    expect(res.status).toBe(200);
    expect(res.body.toString()).toBe('hello');
    expect(res.finalUrl).toBe(`${fx.origin}/`);
    expect(res.redirects.map((r) => r.status)).toEqual([302, 301]);
    expect([...fx.userAgents]).toEqual([UA]);
  });

  it('checks every redirect hop again', async () => {
    expect(await codeOf(safeFetch(`${fx.origin}/to-metadata`, local))).toBe('BLOCKED_ADDRESS');
    expect(await codeOf(safeFetch(`${fx.origin}/to-private`, local))).toBe('BLOCKED_ADDRESS');
    expect(await codeOf(safeFetch(`${fx.origin}/to-file`, local))).toBe('BAD_REDIRECT');
    expect(await codeOf(safeFetch(`${fx.origin}/to-other-port`, { ...local, allowAnyPort: false }))).toBe('BLOCKED_PORT');
  });

  it('stops redirect loops', async () => {
    expect(await codeOf(safeFetch(`${fx.origin}/loop`, { ...local, maxRedirects: 3 }))).toBe('TOO_MANY_REDIRECTS');
  });

  it('decompresses gzip', async () => {
    const res = await safeFetch(`${fx.origin}/gzip`, local);
    expect(res.body.length).toBe(5000);
    expect(res.truncated).toBe(false);
  });

  it('reads empty compressed bodies instead of failing', async () => {
    const noContent = await safeFetch(`${fx.origin}/gzip-204`, local);
    expect(noContent.status).toBe(204);
    expect(noContent.body.length).toBe(0);
    const empty = await safeFetch(`${fx.origin}/gzip-empty`, local);
    expect(empty.status).toBe(200);
    expect(empty.body.length).toBe(0);
  });

  it('decompresses a cut gzip body leniently', async () => {
    const res = await safeFetch(`${fx.origin}/gzip-cut`, local);
    expect(res.status).toBe(200);
    expect(res.body.toString()).toMatch(/^z*$/);
  });

  it('undoes a list of content encodings in reverse order', async () => {
    const res = await safeFetch(`${fx.origin}/gzip-br`, local);
    expect(res.body.toString()).toBe('layered');
  });

  it('refuses an unknown content encoding instead of passing it on as HTML', async () => {
    expect(await codeOf(safeFetch(`${fx.origin}/odd-encoding`, local))).toBe('NETWORK');
  });

  it('cuts bodies at the size limit, including compressed ones', async () => {
    const big = await safeFetch(`${fx.origin}/big`, { ...local, maxBytes: 1000 });
    expect(big.body.length).toBe(1000);
    expect(big.truncated).toBe(true);
    const bomb = await safeFetch(`${fx.origin}/bomb`, { ...local, maxBytes: 10_000 });
    expect(bomb.body.length).toBe(10_000);
    expect(bomb.truncated).toBe(true);
  });

  it('times out', async () => {
    expect(await codeOf(safeFetch(`${fx.origin}/slow`, { ...local, timeoutMs: 150 }))).toBe('TIMEOUT');
  });

  it('reports DNS failures', async () => {
    expect(await codeOf(safeFetch('http://does-not-exist.invalid/', { userAgent: UA }))).toBe('DNS');
  });
});
