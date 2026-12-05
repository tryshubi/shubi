// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Shubi (https://tryshubi.com). Part of shubi: https://github.com/tryshubi/shubi
// Keep this notice and the attributions listed in NOTICE (AGPL-3.0 section 7 terms).
import http from 'node:http';
import type { AddressInfo } from 'node:net';

// Local fixture server. Tests reach it with allowPrivate (or an address policy
// that allows 127.0.0.1 only), which is exactly what public scans never set.

export type Route = { status?: number; headers?: Record<string, string>; body?: string | Buffer; delayMs?: number };
export type Routes = Record<string, Route | ((req: http.IncomingMessage) => Route)>;

export type Fixture = { origin: string; port: number; hits: string[]; userAgents: Set<string>; close: () => Promise<void> };

export async function serve(routes: Routes): Promise<Fixture> {
  const hits: string[] = [];
  const userAgents = new Set<string>();
  const server = http.createServer((req, res) => {
    const path = req.url ?? '/';
    hits.push(path);
    if (req.headers['user-agent']) userAgents.add(req.headers['user-agent']);
    const entry = routes[path];
    const route: Route = typeof entry === 'function' ? entry(req) : (entry ?? { status: 404, body: 'not found' });
    const send = () => {
      res.writeHead(route.status ?? 200, { 'content-type': 'text/html; charset=utf-8', ...route.headers });
      res.end(route.body ?? '');
    };
    if (route.delayMs) setTimeout(send, route.delayMs);
    else send();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    port,
    hits,
    userAgents,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export function page(opts: { title?: string; head?: string; body?: string; lang?: string | null }): string {
  const lang = opts.lang === null ? '' : ` lang="${opts.lang ?? 'en'}"`;
  return `<!doctype html><html${lang}><head><meta charset="utf-8">${opts.title ? `<title>${opts.title}</title>` : ''}${opts.head ?? ''}</head><body>${opts.body ?? ''}</body></html>`;
}

export const LOREM = 'Shubi helps brands in Asia become the answer when buyers ask AI assistants for a recommendation. '.repeat(20);
