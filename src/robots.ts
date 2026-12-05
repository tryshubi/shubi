// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Shubi (https://tryshubi.com). Part of shubi: https://github.com/tryshubi/shubi
// Keep this notice and the attributions listed in NOTICE (AGPL-3.0 section 7 terms).
// robots.txt parser and matcher following RFC 9309.
// - Groups start with one or more User-agent lines followed by rules.
// - A crawler uses the group that names it; only if none does, the "*" group.
// - The longest matching rule wins; on a tie, Allow wins.
// - "*" matches any characters, "$" anchors the end of the path.

export type RobotsRule = {
  allow: boolean;
  /** As written in the file. */
  pattern: string;
  /** The pattern with non-ASCII characters percent-encoded, the form URL paths arrive in. */
  match: string;
};
export type RobotsGroup = { agents: string[]; rules: RobotsRule[] };
export type Robots = { groups: RobotsGroup[]; sitemaps: string[] };

export type RobotsDecision = {
  allowed: boolean;
  /** Which group decided: one naming the crawler, the "*" group, or none at all. */
  group: 'named' | 'wildcard' | 'none';
  /** The rule that decided, as written in the file. Null when no rule matched. */
  rule: string | null;
};

export function parseRobots(text: string): Robots {
  const groups: RobotsGroup[] = [];
  const sitemaps: string[] = [];
  let current: RobotsGroup | null = null;
  let lastWasAgent = false;

  for (const rawLine of text.replace(/^﻿/, '').split(/\r\n|\r|\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon < 1) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();

    if (key === 'user-agent') {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(agentToken(value));
      lastWasAgent = true;
    } else if (key === 'allow' || key === 'disallow') {
      lastWasAgent = false;
      // An empty Disallow means "nothing is disallowed": no rule.
      if (current && value) current.rules.push({ allow: key === 'allow', pattern: value, match: encodePattern(value) });
    } else if (key === 'sitemap') {
      if (value) sitemaps.push(value);
    }
    // Other keys (crawl-delay, host, ...) are not part of the standard and are ignored.
  }
  return { groups, sitemaps };
}

/** The product token of a User-agent line: "GPTBot/1.0" names gptbot. */
function agentToken(value: string): string {
  const v = value.toLowerCase();
  if (v === '*') return v;
  return /^[a-z_-]+/.exec(v)?.[0] ?? v;
}

/** Percent-encode non-ASCII characters, so "Disallow: /café" matches "/caf%C3%A9". "*", "$" and existing escapes stay. */
function encodePattern(pattern: string): string {
  return pattern.replace(/[^\x00-\x7f]+/g, (chars) => {
    try {
      return encodeURIComponent(chars);
    } catch {
      return chars; // a lone surrogate cannot be encoded
    }
  });
}

/**
 * Does a rule match the path? "*" matches any run of characters, a final "$" anchors the end.
 * Greedy matching with one backtrack point: linear in practice, so a rule full of "*" cannot stall the crawl.
 */
export function matches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith('$');
  const p = anchored ? pattern.slice(0, -1) : pattern;
  let i = 0;
  let j = 0;
  let star = -1;
  let mark = 0;
  while (j < path.length) {
    if (i < p.length && p[i] === '*') {
      star = i++;
      mark = j;
    } else if (i < p.length && p[i] === path[j]) {
      i++;
      j++;
    } else if (i === p.length && !anchored) return true;
    else if (star >= 0) {
      i = star + 1;
      j = ++mark;
    } else return false;
  }
  while (i < p.length && p[i] === '*') i++;
  return i === p.length;
}

/** Decide whether a crawler may fetch a path (path plus query string). */
export function isAllowed(robots: Robots, userAgentToken: string, path: string): RobotsDecision {
  const token = agentToken(userAgentToken);
  const named = robots.groups.filter((g) => g.agents.includes(token));
  const wildcard = robots.groups.filter((g) => g.agents.includes('*'));
  const chosen = named.length ? named : wildcard;
  const group: RobotsDecision['group'] = named.length ? 'named' : wildcard.length ? 'wildcard' : 'none';
  if (!chosen.length) return { allowed: true, group, rule: null };

  let best: RobotsRule | null = null;
  for (const g of chosen) {
    for (const rule of g.rules) {
      if (!matches(rule.match, path)) continue;
      if (!best || rule.match.length > best.match.length || (rule.match.length === best.match.length && rule.allow && !best.allow)) {
        best = rule;
      }
    }
  }
  if (!best) return { allowed: true, group, rule: null };
  return { allowed: best.allow, group, rule: `${best.allow ? 'Allow' : 'Disallow'}: ${best.pattern}` };
}

/** Path form robots rules are matched against. */
export function robotsPath(url: URL): string {
  return `${url.pathname}${url.search}`;
}

/**
 * Crawlers that one group shuts out of the whole site (Disallow: /) while another group naming them opens it (Allow: /).
 * RFC 9309 merges every group that names a crawler, and then the Allow wins, but crawlers that read only the first
 * group naming them stay blocked. Typical cause: a CDN-managed block placed above the site's own rules.
 */
export function conflictingAgents(robots: Robots): string[] {
  const out: string[] = [];
  const agents = new Set(robots.groups.flatMap((g) => g.agents));
  for (const agent of agents) {
    const groups = robots.groups.filter((g) => g.agents.includes(agent));
    if (groups.length < 2) continue;
    const blocks = groups.findIndex((g) => g.rules.some((r) => !r.allow && r.pattern === '/'));
    const opens = groups.findIndex((g) => g.rules.some((r) => r.allow && (r.pattern === '/' || r.pattern === '/*')));
    if (blocks >= 0 && opens >= 0 && blocks !== opens) out.push(agent);
  }
  return out;
}
