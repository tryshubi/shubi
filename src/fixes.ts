// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Shubi (https://tryshubi.com). Part of shubi: https://github.com/tryshubi/shubi
// Keep this notice and the attributions listed in NOTICE (AGPL-3.0 section 7 terms).
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { BOTS } from './bots.ts';
import type { SiteInfo } from './crawl.ts';
import { analyse, summarise } from './issues.ts';
import type { IssueDef } from './issues.ts';
import { isAllowed, matches, parseRobots, robotsPath } from './robots.ts';
import { Store } from './store.ts';

// `shubi fix <audit folder>`: ready-to-paste fixes written from crawl.db alone.
// Nothing is invented. A value the crawl could not know is written as a TODO placeholder.

export type FixResult = { dir: string; files: string[]; notes: string[] };

type HomeRow = {
  id: number; url: string; status: number | null; title: string | null; description: string | null; og_site_name: string | null;
  org_name: string | null; org_same_as: number | null; org_logo: number | null; jsonld_types: string | null;
};

const TODO = (what: string) => `TODO: ${what}`;
const answerBots = BOTS.filter((b) => b.purpose !== 'training');
const trainingBots = BOTS.filter((b) => b.purpose === 'training');

// ---------- social profiles ----------

const SOCIAL: { network: string; host: RegExp; profile: (u: URL) => string | null }[] = [
  {
    network: 'Facebook', host: /(^|\.)facebook\.com$/i,
    profile: (u) => {
      const seg = u.pathname.split('/').filter(Boolean);
      if (seg[0] === 'profile.php' && u.searchParams.get('id')) return `https://www.facebook.com/profile.php?id=${u.searchParams.get('id')}`;
      if (!seg[0] || /^(sharer|sharer\.php|share|share\.php|dialog|plugins|login|tr|events|watch|photo|photo\.php|story\.php|hashtag|groups|help|policies)$/i.test(seg[0])) return null;
      return `https://www.facebook.com/${seg[0]}`;
    },
  },
  {
    network: 'Instagram', host: /(^|\.)instagram\.com$/i,
    profile: (u) => {
      const seg = u.pathname.split('/').filter(Boolean);
      return seg[0] && !/^(p|reel|reels|explore|stories|accounts|tv|direct)$/i.test(seg[0]) ? `https://www.instagram.com/${seg[0]}` : null;
    },
  },
  {
    network: 'LinkedIn', host: /(^|\.)linkedin\.com$/i,
    profile: (u) => {
      const m = /^\/(company|school|showcase|in)\/([^/]+)/i.exec(u.pathname);
      return m ? `https://www.linkedin.com/${m[1].toLowerCase()}/${m[2]}` : null;
    },
  },
  {
    network: 'X', host: /(^|\.)(x|twitter)\.com$/i,
    profile: (u) => {
      const seg = u.pathname.split('/').filter(Boolean);
      return seg[0] && /^[A-Za-z0-9_]{1,15}$/.test(seg[0]) && !/^(intent|share|home|i|hashtag|search|explore|login|signup|tos|privacy)$/i.test(seg[0]) ? `https://x.com/${seg[0]}` : null;
    },
  },
  {
    network: 'YouTube', host: /(^|\.)youtube\.com$/i,
    profile: (u) => {
      const m = /^\/(@[^/]+|channel\/[^/]+|c\/[^/]+|user\/[^/]+)/i.exec(u.pathname);
      return m ? `https://www.youtube.com/${m[1]}` : null;
    },
  },
  {
    network: 'TikTok', host: /(^|\.)tiktok\.com$/i,
    profile: (u) => {
      const m = /^\/(@[^/?]+)/.exec(u.pathname);
      return m ? `https://www.tiktok.com/${m[1]}` : null;
    },
  },
  {
    network: 'Wikipedia', host: /(^|\.)wikipedia\.org$/i,
    profile: (u) => (/^\/wiki\/[^/]+$/.test(u.pathname) ? `https://${u.hostname.replace(/^m\./, '').replace('.m.', '.')}${u.pathname}` : null),
  },
  {
    network: 'Wikidata', host: /(^|\.)wikidata\.org$/i,
    profile: (u) => (/^\/wiki\/Q\d+$/.test(u.pathname) ? `https://www.wikidata.org${u.pathname}` : null),
  },
];

/** Official-looking profile links found in the crawl: one per network, the one the most pages link to. */
export function socialProfiles(store: Store): { network: string; url: string; pages: number }[] {
  const rows = store.all<{ url: string; n: number }>("select t.url, count(distinct l.from_id) as n from links l join urls t on t.id = l.to_id join urls f on f.id = l.from_id where l.type = 'a' and t.internal = 0 and f.internal = 1 group by t.url");
  const best = new Map<string, { url: string; pages: number }>();
  for (const r of rows) {
    let u: URL;
    try {
      u = new URL(r.url);
    } catch {
      continue;
    }
    const net = SOCIAL.find((s) => s.host.test(u.hostname));
    const profile = net?.profile(u);
    if (!net || !profile) continue;
    const key = net.network;
    const cur = best.get(key);
    // Pages linking to the same profile under different spellings add up.
    if (cur && cur.url.toLowerCase() === profile.toLowerCase()) cur.pages += r.n;
    else if (!cur || r.n > cur.pages) best.set(key, { url: profile, pages: r.n });
  }
  return SOCIAL.filter((s) => best.has(s.network)).map((s) => ({ network: s.network, ...best.get(s.network)! }));
}

// ---------- names ----------

/** The brand name and where it came from. Null when the crawl holds none. */
function siteName(home: HomeRow | undefined): { name: string; source: string } | null {
  if (!home) return null;
  if (home.og_site_name) return { name: home.og_site_name, source: 'og:site_name' };
  if (home.org_name) return { name: home.org_name, source: 'the existing Organization structured data' };
  if (home.title) {
    const parts = home.title.split(/\s+[|–—·•:-]\s+/).map((p) => p.trim()).filter(Boolean);
    return { name: parts.length > 1 ? parts[parts.length - 1] : home.title, source: parts.length > 1 ? 'the last part of the homepage title' : 'the homepage title' };
  }
  return null;
}

// ---------- robots.txt ----------

type Line = { index: number; key: string; value: string };
type Group = { agents: { line: number; token: string }[]; rules: { line: number; allow: boolean; pattern: string }[] };

const encodeNonAscii = (p: string) => p.replace(/[^\x00-\x7f]+/g, (c) => {
  try {
    return encodeURIComponent(c);
  } catch {
    return c;
  }
});

const agentToken = (v: string) => {
  const s = v.toLowerCase();
  return s === '*' ? s : (/^[a-z_-]+/.exec(s)?.[0] ?? s);
};

/** Groups with their line numbers, read the way robots.ts reads them. */
function robotsGroups(lines: string[]): Group[] {
  const groups: Group[] = [];
  let current: Group | null = null;
  let lastWasAgent = false;
  const parsed: Line[] = [];
  lines.forEach((raw, index) => {
    const line = raw.replace(/#.*$/, '').trim();
    const colon = line.indexOf(':');
    if (!line || colon < 1) return;
    parsed.push({ index, key: line.slice(0, colon).trim().toLowerCase(), value: line.slice(colon + 1).trim() });
  });
  for (const l of parsed) {
    if (l.key === 'user-agent') {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push({ line: l.index, token: agentToken(l.value) });
      lastWasAgent = true;
    } else if (l.key === 'allow' || l.key === 'disallow') {
      lastWasAgent = false;
      if (current && l.value) current.rules.push({ line: l.index, allow: l.key === 'allow', pattern: l.value });
    }
  }
  return groups;
}

export type RobotsSuggestion = { text: string; unblocked: string[]; stillBlocked: string[]; reason: string };

/** The site's robots.txt with AI search and answer crawlers let in; everything else kept, every change commented. */
export function suggestRobots(site: SiteInfo, robotsText: string | null): RobotsSuggestion | null {
  const home = new URL(site.home);
  const homePath = robotsPath(home);
  const blocked = site.robots.bots.filter((b) => !b.allowed && b.purpose !== 'training');
  // The sitemap files to name: the crawl read the default address first when robots.txt named none.
  const firstGood = site.sitemaps.find((m) => m.status === 200 && m.type !== 'unknown');
  const topSitemaps = firstGood ? [firstGood.url] : [];
  const needSitemap = site.robots.found && site.robots.sitemaps.length === 0 && topSitemaps.length > 0;
  if (site.robots.found && !site.robots.unreachable && !blocked.length && !needSitemap) return null;

  const out: string[] = [];
  const date = (site.finishedAt ?? site.startedAt).slice(0, 10);
  out.push(`# robots.txt suggested by shubi fix from the crawl of ${site.host} on ${date}.`);
  out.push('# Lines starting with "# shubi fix:" explain each change. Review, then replace /robots.txt with this file.');
  if (site.robots.cloudflareManaged) out.push('# Cloudflare adds its own managed block in front of this file. Change that part in the Cloudflare dashboard (see cloudflare.md), not here.');
  out.push('');

  let reason: string;
  const unblocked: string[] = [];
  if (!site.robots.found || !robotsText) {
    reason = site.robots.unreachable
      ? `robots.txt answered ${site.robots.status ? `HTTP ${site.robots.status}` : 'nothing'}, so crawlers treat the whole site as off limits`
      : 'the site has no robots.txt';
    out.push(`# shubi fix: ${reason}. This is a minimal file that lets every crawler in.`);
    if (site.robots.unreachable) out.push('# shubi fix: also fix the server error on /robots.txt: it must answer 200 (or 404) for crawlers to read the site.');
    out.push('User-agent: *', 'Allow: /');
    unblocked.push(...blocked.map((b) => b.token));
  } else {
    reason = blocked.length ? `${blocked.map((b) => b.token).join(', ')} blocked on the homepage` : 'sitemap not named';
    const lines = robotsText.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/);
    const groups = robotsGroups(lines);
    const managed = new Set<number>();
    let inManaged = false;
    lines.forEach((l, i) => {
      if (/^\s*#\s*BEGIN Cloudflare Managed/i.test(l)) inManaged = true;
      if (inManaged) managed.add(i);
      if (/^\s*#\s*END Cloudflare Managed/i.test(l)) inManaged = false;
    });
    const commented = new Map<number, string>();
    const newGroups = new Map<string, { bots: string[]; rules: { allow: boolean; pattern: string }[]; from: string }>();
    for (const bot of blocked) {
      const t = bot.token.toLowerCase();
      const named = groups.filter((g) => g.agents.some((a) => a.token === t));
      const source = named.length ? named : groups.filter((g) => g.agents.some((a) => a.token === '*'));
      for (const g of named) for (const a of g.agents.filter((x) => x.token === t)) if (!managed.has(a.line)) commented.set(a.line, `${bot.token} moved to the group at the end of this file, where it may read the site`);
      // Keep every rule that applied to it except those that shut out the homepage.
      const rules = source.flatMap((g) => g.rules).filter((r) => r.allow || !matches(encodeNonAscii(r.pattern), homePath)).map((r) => ({ allow: r.allow, pattern: r.pattern }));
      const key = JSON.stringify(rules);
      const entry = newGroups.get(key) ?? { bots: [], rules, from: named.length ? 'its own group' : 'the User-agent: * group' };
      entry.bots.push(bot.token);
      newGroups.set(key, entry);
      unblocked.push(bot.token);
    }
    // A group left without any User-agent line would hand its rules to the group above it: comment those rules out too.
    for (const g of groups) {
      if (!g.agents.length || !g.agents.every((a) => commented.has(a.line))) continue;
      for (const r of g.rules) commented.set(r.line, 'rule of a group whose crawlers now use the group at the end of this file');
    }
    lines.forEach((l, i) => {
      if (commented.has(i)) out.push(`# shubi fix: ${commented.get(i)}`, `# ${l}`);
      else out.push(l);
    });
    while (out.length && out[out.length - 1].trim() === '') out.pop();
    if (newGroups.size) {
      out.push('', '# shubi fix: AI search and answer crawlers. They build the indexes AI assistants answer from,');
      out.push('# or fetch a page when a person asks about it. They were blocked on the homepage.');
    }
    for (const g of newGroups.values()) {
      out.push('', `# shubi fix: every other restriction from ${g.from} is kept, without the homepage block.`);
      for (const b of g.bots) out.push(`User-agent: ${b}`);
      out.push('Allow: /');
      for (const r of g.rules) if (!(r.allow && r.pattern === '/')) out.push(`${r.allow ? 'Allow' : 'Disallow'}: ${r.pattern}`);
    }
  }
  if ((needSitemap || !site.robots.found) && topSitemaps.length) {
    out.push('', '# shubi fix: name the sitemap so crawlers find every page. Found in the crawl:');
    for (const s of topSitemaps) out.push(`Sitemap: ${s}`);
  }

  // Training crawlers: a business decision, so both options are written out and left commented.
  const tState = site.robots.bots.filter((b) => b.purpose === 'training');
  const tBlocked = tState.filter((b) => !b.allowed).map((b) => b.token);
  const tAllowed = tState.filter((b) => b.allowed).map((b) => b.token);
  out.push('', '# ---- Decision for you: AI model training crawlers ----');
  out.push('# Blocking training crawlers is a legitimate business choice. It does not remove the site from AI');
  out.push('# answers, which use the search and answer crawlers above.');
  out.push(`# Right now: blocked ${tBlocked.join(', ') || 'none'}; allowed ${tAllowed.join(', ') || 'none'}.`);
  out.push('# Option A, allow training: remove any rules above that name these crawlers, then uncomment:');
  for (const b of trainingBots) out.push(`# User-agent: ${b.token}`);
  out.push('# Allow: /');
  out.push('# Option B, block training: uncomment these lines.');
  for (const b of trainingBots) out.push(`# User-agent: ${b.token}`);
  out.push('# Disallow: /');
  const text = `${out.join('\n')}\n`;

  // Check the result says what it should.
  const check = parseRobots(text);
  const stillBlocked = answerBots.filter((b) => !isAllowed(check, b.token.toLowerCase(), homePath).allowed).map((b) => b.token);
  return { text, unblocked: unblocked.filter((t) => !stillBlocked.includes(t)), stillBlocked, reason };
}

// ---------- Organization ----------

const BUSINESS_TYPE = /^(LocalBusiness|Corporation|NGO|\w+(Business|Store|Shop|Restaurant|Agency|Service|Clinic|Organization))$/;

export function organizationSnippet(store: Store, site: SiteInfo, home: HomeRow | undefined): { text: string; reason: string; notes: string[] } | null {
  if (!home || home.status !== 200) return null;
  const socials = socialProfiles(store);
  const missing = home.org_same_as === null;
  const noSameAs = home.org_same_as === 0;
  const noLogo = home.org_logo === 0;
  const noName = !missing && !home.org_name;
  if (!missing && !noSameAs && !noLogo && !noName) return null;

  const types = (home.jsonld_types ?? '').split(',').map((t) => t.trim()).filter(Boolean);
  const type = types.find((t) => BUSINESS_TYPE.test(t) && t !== 'Organization') ?? 'Organization';
  const local = type !== 'Organization' && type !== 'Corporation' && type !== 'NGO' && !/Organization$/.test(type);
  const notes: string[] = [];
  const name = siteName(home);
  if (name) notes.push(`Name taken from ${name.source}: "${name.name}". Check the spelling is the official brand name.`);
  // The crawl keeps image addresses, not the logo property itself: an image on the homepage named like a logo.
  const logo = store.one<{ url: string }>("select t.url from links l join urls t on t.id = l.to_id where l.from_id = ? and l.type = 'img' and lower(t.url) like '%logo%' and (t.status is null or t.status = 200) order by (lower(t.url) like '%.svg%') + (lower(t.url) like '%.png%') desc, t.id limit 1", home.id)?.url;
  if (logo) notes.push(`Logo is the homepage image ${logo}. Use a square or wide version at least 112 px if this one is small.`);

  const data: Record<string, unknown> = {
    '@context': 'https://schema.org',
    '@type': type,
    '@id': `${siteRoot(site)}#organization`,
    name: name?.name ?? TODO('the official business name'),
    url: siteRoot(site),
  };
  if (logo) data.logo = logo;
  else if (missing || noLogo) data.logo = TODO('full URL of the logo image (PNG, SVG or JPG)');
  if (home.description) data.description = home.description;
  if (socials.length) data.sameAs = socials.map((s) => s.url);
  else data.sameAs = [TODO('URL of each official profile: LinkedIn, Facebook, Instagram, X, YouTube, Wikipedia')];
  if (local) {
    data.address = { '@type': 'PostalAddress', streetAddress: TODO('street'), addressLocality: TODO('city'), postalCode: TODO('postcode'), addressCountry: TODO('two-letter country code, for example MY') };
    data.telephone = TODO('phone number with country code');
  }
  if (socials.length) notes.push(`sameAs: ${socials.map((s) => `${s.network} (linked from ${s.pages} page${s.pages === 1 ? '' : 's'})`).join(', ')}.`);
  if (home.org_same_as) notes.push(`The current markup already lists ${home.org_same_as} sameAs link${home.org_same_as === 1 ? '' : 's'}; keep them when merging.`);

  const reason = missing ? 'the homepage has no Organization structured data' : [noSameAs && 'no sameAs links', noLogo && 'no logo', noName && 'no name'].filter(Boolean).join(', ');
  const header = [
    `<!-- ${type} structured data from shubi fix (crawl of ${site.host}, ${(site.finishedAt ?? site.startedAt).slice(0, 10)}).`,
    missing ? '     Paste into the <head> of the homepage.' : `     The homepage already has ${type === 'Organization' ? 'Organization' : 'business'} data (${reason}): merge these properties into it instead of adding a second block.`,
    '     Replace every value that starts with TODO before publishing, or delete that line. -->',
  ];
  const text = `${header.join('\n')}\n<script type="application/ld+json">\n${JSON.stringify(data, null, 2).replace(/</g, '\\u003c')}\n</script>\n`;
  return { text, reason, notes };
}

// ---------- llms.txt ----------

const md = (s: string) => s.replace(/[[\]]/g, (c) => `\\${c}`).replace(/\s+/g, ' ').trim();

export function llmsTxt(store: Store, site: SiteInfo, home: HomeRow | undefined, cap = 200): { text: string; links: number } | null {
  if (site.llms.found) return null;
  const analysed = Boolean(store.one('select 1 from urls where indexable is not null limit 1'));
  const pages = store.all<{ url: string; title: string | null; description: string | null }>(
    `select url, title, description from urls where internal = 1 and kind = 'page' and state = 'done' and status = 200 and is_html = 1 and url != ? and ${analysed ? 'indexable = 1' : "(meta_robots is null or (meta_robots not like '%noindex%' and meta_robots not like '%none%'))"} order by depth is null, depth, url limit ?`,
    site.home, cap,
  );
  const name = siteName(home)?.name ?? TODO('site name');
  const groups = new Map<string, typeof pages>();
  for (const p of pages) {
    const seg = new URL(p.url).pathname.split('/').filter(Boolean);
    const key = seg.length > 1 ? decodeURIComponent(seg[0]) : '';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(p);
  }
  // A section of one page is not a section: it joins the main list.
  const main = [...(groups.get('') ?? [])];
  for (const [k, v] of groups) if (k && v.length < 2) { main.push(...v); groups.delete(k); }
  groups.delete('');
  const title = (k: string) => { const s = k.replace(/[-_]+/g, ' ').trim(); return s.charAt(0).toUpperCase() + s.slice(1); };
  const item = (p: (typeof pages)[number]) => `- [${md(p.title ?? new URL(p.url).pathname)}](${p.url})${p.description ? `: ${p.description.replace(/\s+/g, ' ').trim()}` : ''}`;
  const out = [`# ${md(name)}`, '', `> ${home?.description ? md(home.description) : TODO('one sentence on what the business does and for whom')}`, ''];
  out.push(`Main pages of ${site.home}, from a crawl on ${(site.finishedAt ?? site.startedAt).slice(0, 10)}. Each link has the page title and its meta description.`);
  if (main.length) out.push('', '## Pages', '', ...main.map(item));
  for (const [k, v] of groups) out.push('', `## ${md(title(k))}`, '', ...v.map(item));
  return { text: `${out.join('\n')}\n`, links: pages.length };
}

// ---------- Cloudflare ----------

export function cloudflareGuide(site: SiteInfo): string | null {
  const onCloudflare = site.protection.includes('Cloudflare') || site.robots.cloudflareManaged;
  if (!onCloudflare) return null;
  const control = site.botProbe?.find((b) => b.purpose === 'control');
  const turnedAway = control?.verdict === 'same' ? (site.botProbe ?? []).filter((b) => b.purpose !== 'control' && ['blocked', 'challenged', 'different'].includes(b.verdict)) : [];
  const blockedAnswer = site.robots.bots.filter((b) => !b.allowed && b.purpose !== 'training');
  const managedBlocks = site.robots.cloudflareManaged && blockedAnswer.length > 0;
  if (!site.robots.cloudflareManaged && site.botProbe && !turnedAway.length) return null;

  const crawlers = answerBots.filter((b) => b.probeUserAgent).map((b) => b.token).join(', ');
  const L: string[] = [`# Cloudflare settings for ${site.host}`, '', 'What the crawl saw:', ''];
  L.push(`- Cloudflare in front of the site: ${site.protection.includes('Cloudflare') ? 'yes (cf-ray or server header)' : 'not in the homepage headers'}`);
  L.push(`- Cloudflare managed robots.txt: ${site.robots.cloudflareManaged ? 'on (robots.txt holds a "BEGIN Cloudflare Managed content" block)' : 'off'}`);
  if (site.robots.contentSignals.length) L.push(`- Content-Signal lines: ${site.robots.contentSignals.join(' | ')}`);
  L.push(`- AI search and answer crawlers blocked in robots.txt: ${blockedAnswer.length ? blockedAnswer.map((b) => b.token).join(', ') : 'none'}`);
  if (!site.botProbe) L.push('- Firewall test as AI crawlers: not run. Run `shubi <url> --probe-bots` (only on a site you own or may test) to see if the firewall turns them away.');
  else if (control?.verdict !== 'same') L.push(`- Firewall test: a normal browser was refused too (${control?.verdict ?? 'no answer'}), so the test cannot single out AI crawlers.`);
  else L.push(`- Firewall test: ${turnedAway.length ? turnedAway.map((b) => `${b.token} ${b.verdict}${b.status ? ` (HTTP ${b.status})` : ''}`).join(', ') : 'no AI crawler was turned away'}`);
  L.push('', 'Cloudflare renames these screens often. The steps below match Cloudflare\'s documentation as checked on 2026-12-06; if a label differs, the linked page has the current one.', '');

  let n = 1;
  if (site.robots.cloudflareManaged) {
    L.push(`## ${n++}. The robots.txt rules Cloudflare adds${managedBlocks ? ' (this is what blocks AI search now)' : ''}`, '');
    L.push('Cloudflare writes these rules from your AI crawler policies (Bot Preference Sync, which replaces the older "managed robots.txt" setting).', '');
    L.push('1. In the Cloudflare dashboard, open the domain, then **Security** > **Settings**.');
    L.push('2. Filter by **Bot traffic** and open **AI Crawler and Agent access policies**.');
    L.push('3. Set **Search** to **Allow** and **Agent** to **Allow**. These are the crawlers that let AI assistants find, cite and open your pages.');
    L.push('4. **Training** is a business decision: **Disallow** keeps model-training crawlers out without affecting AI answers. Leave it as you prefer.');
    L.push('5. **Save**. Changes show in /robots.txt within seconds; no cache purge needed.');
    L.push('', 'On an older dashboard the same choice is under **Security** > **Bots**: set **Block AI bots** to **Do not block (allow crawlers)**, and turn the managed robots.txt setting off if you do not want Cloudflare to add rules.', '');
    L.push('Docs: https://developers.cloudflare.com/bots/additional-configurations/managed-robots-txt/', '');
  }
  L.push(`## ${n++}. Let AI crawlers past the firewall`, '');
  L.push('1. In the dashboard, open the domain, then **AI Crawl Control**.');
  L.push('2. Open the **Security** tab (older dashboards: **Crawlers**).');
  L.push(`3. In the **Crawlers** table, set the **Action** to **Allow** for: ${crawlers}. Filter by **Operator** (OpenAI, Anthropic, Perplexity) to find them.`);
  L.push('4. Training crawlers (GPTBot, ClaudeBot, CCBot, meta-externalagent and others) are your choice; blocking them does not affect AI answers.');
  L.push('', 'Docs: https://developers.cloudflare.com/ai-crawl-control/features/manage-ai-crawlers/', '');
  L.push(`## ${n++}. Check nothing else turns them away`, '');
  L.push('- **Security** > **Security rules** (or **WAF** > **Custom rules**): look for rules that block or challenge by user agent, country or "known bots".');
  L.push('- **Security** > **Settings** > **Bot traffic**: **Bot Fight Mode** challenges automated traffic it does not recognise. Verified AI crawlers are usually let through, but check the events log.');
  L.push('- **Security** > **Events** (or **Analytics** > **Events**): filter by user agent (for example OAI-SearchBot) to see each block and the rule behind it.');
  L.push('', `## ${n}. Confirm`, '');
  L.push(`Run \`shubi guard ${siteRoot(site)} --probe-bots\` (only on a site you own or may test). Every AI search and answer crawler should show PASS. Real crawlers are verified by IP address, so the Cloudflare events log is the final word.`);
  return `${L.join('\n')}\n`;
}

// ---------- FIXES.md ----------

const FILE_FOR: Record<string, string> = {
  ai_search_bots_blocked: 'robots.txt.suggested',
  robots_missing: 'robots.txt.suggested',
  sitemap_not_in_robots: 'robots.txt.suggested',
  ai_bot_firewalled: 'cloudflare.md',
  firewall_untested: 'cloudflare.md',
  org_schema_missing: 'organization.jsonld',
  org_same_as_missing: 'organization.jsonld',
  llms_missing: 'llms.txt',
};

export function runFixOnStore(store: Store, dir: string): FixResult {
  const site = store.getMeta<SiteInfo>('site');
  if (!site) throw new Error('This crawl has no site record. Was it started?');
  if (!store.one('select 1 from issues limit 1') && !store.one('select 1 from urls where indexable is not null limit 1')) analyse(store);
  const out = path.join(dir, 'fixes');
  mkdirSync(out, { recursive: true });
  const files: string[] = [];
  const notes: string[] = [];
  const written = new Set<string>();
  const write = (name: string, text: string) => {
    writeFileSync(path.join(out, name), text);
    files.push(name);
    written.add(name);
  };
  const home = store.one<HomeRow>('select id, url, status, title, description, og_site_name, org_name, org_same_as, org_logo, jsonld_types from urls where url = ?', site.home);

  const robots = suggestRobots(site, store.getMeta<string>('robotsText'));
  if (robots) {
    write('robots.txt.suggested', robots.text);
    if (robots.stillBlocked.length) notes.push(`robots.txt.suggested could not unblock ${robots.stillBlocked.join(', ')} automatically; check it by hand.`);
  }
  const org = organizationSnippet(store, site, home);
  if (org) write('organization.jsonld', org.text);
  const llms = llmsTxt(store, site, home);
  if (llms) write('llms.txt', llms.text);
  const cf = cloudflareGuide(site);
  if (cf) write('cloudflare.md', cf);

  const summary = summarise(store);
  const date = (site.finishedAt ?? site.startedAt).slice(0, 10);
  const M: string[] = [`# Fixes for ${site.host}`, '', `From the crawl of ${date}${summary.ai.score === null ? '' : ` (AI readiness ${summary.ai.score} of 100)`}. Every value in these files comes from that crawl. Anything the crawl could not know is written as **TODO**: fill it in or delete it before publishing.`, ''];
  if (files.length) {
    M.push('## Files in this folder', '', '| File | What it fixes | Where it goes |', '| --- | --- | --- |');
    if (robots) M.push(`| robots.txt.suggested | ${robots.reason} | Replace /robots.txt at the site root (on WordPress, the SEO plugin's robots.txt editor) |`);
    if (org) M.push(`| organization.jsonld | ${org.reason} | The <head> of the homepage, or the site-wide header template |`);
    if (llms) M.push(`| llms.txt | the site has no llms.txt (${llms.links} pages listed) | Upload as /llms.txt at the site root |`);
    if (cf) M.push('| cloudflare.md | Cloudflare settings that affect AI crawlers | Steps for whoever manages the Cloudflare account |');
    M.push('');
  }

  // Order: what costs the most AI readiness first, then the other errors and warnings by pages affected.
  const seen = new Set<string>();
  const items: { def: IssueDef; urls: number; why: string }[] = [];
  for (const p of summary.ai.parts) {
    seen.add(p.issue.id);
    items.push({ def: p.issue, urls: summary.counts.find((c) => c.issue.id === p.issue.id)?.urls ?? 0, why: `costs ${p.lost} AI readiness points` });
  }
  for (const c of summary.counts) {
    if (seen.has(c.issue.id)) continue;
    if (c.issue.severity === 'notice' && !(FILE_FOR[c.issue.id] && written.has(FILE_FOR[c.issue.id]))) continue;
    seen.add(c.issue.id);
    items.push({ def: c.issue, urls: c.urls, why: '' });
  }
  const shown = items.slice(0, 30);
  M.push('## Checklist, most important first', '');
  if (!shown.length) M.push('Nothing to fix was found in this crawl.');
  shown.forEach((it, i) => {
    const siteWide = !store.one('select 1 from issues where issue = ? and url_id is not null limit 1', it.def.id);
    const where = siteWide ? 'whole site' : `${it.urls} URL${it.urls === 1 ? '' : 's'}`;
    M.push(`${i + 1}. [ ] **${it.def.title}** (${[it.def.severity, where, it.why].filter(Boolean).join(', ')})`);
    const file = FILE_FOR[it.def.id];
    if (file && written.has(file)) M.push(`   - Fix: use **fixes/${file}**. ${it.def.fix}`);
    else M.push(`   - Fix: ${it.def.fix}`);
    const rows = store.all<{ url: string | null; detail: string | null }>('select u.url, i.detail from issues i left join urls u on u.id = i.url_id where i.issue = ? order by u.url limit 5', it.def.id);
    for (const r of rows) {
      if (r.url) M.push(`   - ${r.url}${r.detail ? `: ${r.detail}` : ''}`);
      else if (r.detail) M.push(`   - ${r.detail}`);
    }
    if (!siteWide && it.urls > rows.length) M.push(`   - and ${it.urls - rows.length} more in issues.csv`);
  });
  if (items.length > shown.length) M.push('', `${items.length - shown.length} more issues are in issues.csv and report.html.`);
  if (org?.notes.length || robots?.stillBlocked.length) {
    M.push('', '## Check before publishing', '');
    for (const nt of org?.notes ?? []) M.push(`- organization.jsonld: ${nt}`);
    for (const nt of notes) M.push(`- ${nt}`);
  }
  write('FIXES.md', `${M.join('\n')}\n`);
  return { dir: out, files, notes };
}

export const FIX_HELP = `shubi fix <audit folder>: write ready-to-paste fixes from a finished audit

Writes <folder>/fixes/ with, where the crawl shows a need:
  robots.txt.suggested   robots.txt with AI search and answer crawlers let in
  organization.jsonld    Organization (or LocalBusiness) structured data
  llms.txt               llms.txt listing the indexable pages
  cloudflare.md          Cloudflare dashboard steps when Cloudflare is in front
  FIXES.md               the prioritised checklist
Only data from crawl.db is used. Unknown values are marked TODO.
`;

/** CLI entry: returns the process exit code. */
export function runFix(args: string[], print: (text: string) => void = (t) => process.stdout.write(t)): number {
  let folder: string | null = null;
  for (const a of args) {
    if (a === '-h' || a === '--help') {
      print(FIX_HELP);
      return 0;
    }
    if (a.startsWith('-')) {
      console.error(`Error: unknown option ${a}`);
      return 2;
    }
    if (folder !== null) {
      console.error(`Error: unexpected argument ${a}`);
      return 2;
    }
    folder = a;
  }
  if (!folder) {
    console.error('Error: give the audit folder, for example: shubi fix shubi-audits/example.com-2026-12-01');
    return 2;
  }
  const dbFile = folder.endsWith('.db') ? folder : path.join(folder, 'crawl.db');
  if (!existsSync(dbFile)) {
    console.error(`Error: no crawl found at ${dbFile}`);
    return 2;
  }
  const store = new Store(dbFile);
  try {
    const r = runFixOnStore(store, path.dirname(dbFile));
    print(`Fixes written to ${r.dir}\n  ${r.files.join(', ')}\n${r.notes.map((n) => `Note: ${n}\n`).join('')}Start with FIXES.md.\n`);
    return 0;
  } catch (e) {
    console.error(`Error: ${(e as Error).message}`);
    return 1;
  } finally {
    store.close();
  }
}

/** The site's real homepage: the origin root when the crawl started below it. */
function siteRoot(site: SiteInfo): string {
  return site.root?.finalUrl ?? site.home;
}
