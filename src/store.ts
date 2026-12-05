// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Shubi (https://tryshubi.com). Part of shubi: https://github.com/tryshubi/shubi
// Keep this notice and the attributions listed in NOTICE (AGPL-3.0 section 7 terms).
import { DatabaseSync } from 'node:sqlite';

// One crawl is one SQLite file. Everything the reports show is read from it, so a
// crawl can be re-analysed, exported or compared later without touching the site again.

export type UrlKind = 'page' | 'image' | 'script' | 'style' | 'file';
export type UrlRow = {
  id: number; url: string; kind: UrlKind; internal: number; depth: number | null; state: 'queued' | 'active' | 'done' | 'skipped'; source: string;
  in_sitemap: number; robots_blocked: number; status: number | null; final_url: string | null; redirect_chain: string | null; error: string | null;
  content_type: string | null; bytes: number | null; ms: number | null; encoding: string | null; cache_control: string | null; x_robots: string | null;
  is_html: number; title: string | null; title_count: number | null; description: string | null; h1: string | null; h1_count: number | null; h2_count: number | null;
  canonical: string | null; canonical_count: number | null; meta_robots: string | null; lang: string | null; viewport: string | null; charset: number | null;
  doctype: number | null; meta_refresh: string | null; word_count: number | null; text_len: number | null; content_hash: string | null; frames: number | null;
  insecure: string | null; malformed_links: number | null; jsonld_types: string | null; jsonld_errors: number | null; open_graph: number | null; semantic_tags: number | null;
  og_site_name: string | null; is_article: number | null; has_date: number | null; has_author: number | null; org_name: string | null; org_same_as: number | null; org_logo: number | null; raw_word_count: number | null; rendered: number | null; simhash: string | null; jsonld_problems: string | null; link_count: number | null; script_count: number | null; style_count: number | null; img_no_alt: number | null; indexable: number | null; index_reason: string | null;
  /** 1 when the body was cut at the fetch size limit, so what was read of it is incomplete. */
  truncated: number | null;
};

const SCHEMA = `
create table if not exists meta (key text primary key, value text not null);
create table if not exists urls (
  id integer primary key, url text not null unique, kind text not null, internal integer not null, depth integer,
  state text not null default 'queued', source text not null, in_sitemap integer not null default 0, robots_blocked integer not null default 0,
  status integer, final_url text, redirect_chain text, error text, content_type text, bytes integer, ms integer, encoding text, cache_control text, x_robots text,
  is_html integer not null default 0, title text, title_count integer, description text, h1 text, h1_count integer, h2_count integer,
  canonical text, canonical_count integer, meta_robots text, lang text, viewport text, charset integer, doctype integer, meta_refresh text,
  word_count integer, text_len integer, content_hash text, frames integer, insecure text, malformed_links integer, jsonld_types text, jsonld_errors integer,
  open_graph integer, semantic_tags integer, link_count integer, script_count integer, style_count integer, img_no_alt integer, indexable integer, index_reason text
);
create index if not exists urls_queue on urls (state, internal, kind, depth);
create table if not exists links (from_id integer not null, to_id integer not null, type text not null, anchor text, nofollow integer not null default 0);
create index if not exists links_to on links (to_id);
create index if not exists links_from on links (from_id);
create table if not exists hreflang (url_id integer not null, lang text not null, href text not null);
create table if not exists issues (issue text not null, url_id integer, detail text);
create index if not exists issues_issue on issues (issue);
`;

/**
 * Stored in meta as 'schema' on files created by this version. 2: pages carry the article and
 * Organization columns. Files without it may predate them, so those columns can be NULL for "not read".
 */
export const SCHEMA_VERSION = 2;

export class Store {
  db: DatabaseSync;
  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec('pragma journal_mode = wal; pragma synchronous = normal;');
    const isNew = !this.db.prepare("select 1 from sqlite_master where type = 'table' and name = 'urls'").get();
    this.db.exec(SCHEMA);
    if (isNew) this.setMeta('schema', SCHEMA_VERSION);
    // Columns added after the first version. Older crawl files gain them on open.
    for (const column of ['raw_word_count integer', 'rendered integer', 'simhash text', 'jsonld_problems text', 'og_site_name text', 'is_article integer', 'has_date integer', 'has_author integer', 'org_name text', 'org_same_as integer', 'org_logo integer', 'truncated integer']) {
      try {
        this.db.exec(`alter table urls add column ${column}`);
      } catch {
        // already there
      }
    }
  }
  close(): void {
    this.db.close();
  }
  getMeta<T>(key: string): T | null {
    const row = this.db.prepare('select value from meta where key = ?').get(key) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as T) : null;
  }
  setMeta(key: string, value: unknown): void {
    this.db.prepare('insert into meta (key, value) values (?, ?) on conflict (key) do update set value = excluded.value').run(key, JSON.stringify(value));
  }
  all<T>(sql: string, ...params: (string | number | null)[]): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }
  one<T>(sql: string, ...params: (string | number | null)[]): T | undefined {
    return this.db.prepare(sql).get(...params) as T | undefined;
  }
  run(sql: string, ...params: (string | number | null)[]): void {
    this.db.prepare(sql).run(...params);
  }

  /** Adds a URL if it is new. A shallower depth found later replaces the stored one while the URL is still queued. */
  addUrl(url: string, kind: UrlKind, internal: boolean, depth: number | null, source: string): number {
    const existing = this.one<{ id: number; depth: number | null; state: string }>('select id, depth, state from urls where url = ?', url);
    if (existing) {
      if (depth !== null && existing.state === 'queued' && (existing.depth === null || depth < existing.depth)) this.run('update urls set depth = ? where id = ?', depth, existing.id);
      return existing.id;
    }
    const res = this.db.prepare('insert into urls (url, kind, internal, depth, source) values (?, ?, ?, ?, ?)').run(url, kind, internal ? 1 : 0, depth, source);
    return Number(res.lastInsertRowid);
  }
  update(id: number, fields: Record<string, string | number | null>): void {
    const keys = Object.keys(fields);
    if (!keys.length) return;
    this.db.prepare(`update urls set ${keys.map((k) => `${k} = ?`).join(', ')} where id = ?`).run(...keys.map((k) => fields[k]), id);
  }
  addLink(fromId: number, toId: number, type: string, anchor: string | null, nofollow: boolean): void {
    this.db.prepare('insert into links (from_id, to_id, type, anchor, nofollow) values (?, ?, ?, ?, ?)').run(fromId, toId, type, anchor, nofollow ? 1 : 0);
  }
  /** Whether the crawl recorded article and Organization facts. Older files gained those columns empty. */
  hasEntityColumns(): boolean {
    if ((this.getMeta<number>('schema') ?? 0) >= 2) return true;
    return Boolean(this.one("select 1 from urls where is_html = 1 and status = 200 and is_article is not null limit 1"));
  }
  flag(issue: string, urlId: number | null, detail: string | null = null): void {
    this.db.prepare('insert into issues (issue, url_id, detail) values (?, ?, ?)').run(issue, urlId, detail);
  }
}
