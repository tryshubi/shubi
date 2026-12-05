// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Shubi (https://tryshubi.com). Part of shubi: https://github.com/tryshubi/shubi
// Keep this notice and the attributions listed in NOTICE (AGPL-3.0 section 7 terms).
import { createHash } from 'node:crypto';
import { parse } from 'parse5';

// Everything an audit needs from one HTML page, as served (no JavaScript is run).
// All of it is untrusted text from someone else's website.

type Node = { nodeName: string; tagName?: string; value?: string; attrs?: { name: string; value: string }[]; childNodes?: Node[]; content?: Node };

export type AuditLink = { href: string; text: string; nofollow: boolean };
export type AuditImage = { src: string; alt: string | null };

export type AuditPage = {
  title: string | null;
  titleCount: number;
  description: string | null;
  descriptionCount: number;
  metaRobots: string | null;
  canonicals: string[];
  lang: string | null;
  viewport: string | null;
  charsetDeclared: boolean;
  doctype: boolean;
  metaRefresh: string | null;
  /** Where a meta refresh sends the visitor, resolved to an absolute http(s) URL. Null when it only reloads the page. */
  metaRefreshUrl: string | null;
  /** Seconds before the meta refresh fires. */
  metaRefreshDelay: number | null;
  h1: string[];
  h2Count: number;
  links: AuditLink[];
  malformedLinks: number;
  images: AuditImage[];
  scripts: string[];
  styles: string[];
  hreflang: { lang: string; href: string }[];
  jsonLdTypes: string[];
  jsonLdErrors: number;
  /** Structured data items missing a property search engines require, for example "Product: offers". */
  jsonLdProblems: string[];
  /** 64-bit fingerprint of the text. Pages whose fingerprints differ in a few bits have nearly the same text. */
  simhash: string | null;
  ogSiteName: string | null;
  /** The page presents itself as an article (Article-family structured data, or og:type article with article:published_time). */
  isArticle: boolean;
  /** A date readable by machines: datePublished or dateModified in structured data, article:published_time or modified_time, or a <time datetime>. */
  hasDate: boolean;
  /** A named author: structured data or the author meta tag. */
  hasAuthor: boolean;
  /** The best Organization-like item in the page's structured data: Organization or LocalBusiness family, else a Person, else a Brand. */
  organization: { name: string | null; sameAs: number; logo: boolean } | null;
  frames: number;
  openGraph: boolean;
  semanticTags: number;
  /** Insecure http:// resources referenced by the page. */
  insecureResources: string[];
  /** Length of all visible text, navigation included. */
  textLength: number;
  /** Words of the main content (see contentHash). */
  wordCount: number;
  /** Hash of the main content text (<main>, else <article>, else the page without nav/header/footer/aside), used to find pages with the same content. */
  contentHash: string | null;
};

const SKIP_TEXT = new Set(['script', 'style', 'noscript', 'template', 'svg', 'head', 'iframe']);
const SEMANTIC = new Set(['main', 'article', 'section', 'nav', 'header', 'footer', 'aside']);
const MAX_LIST = 5000;

const attr = (node: Node, name: string): string | null => node.attrs?.find((a) => a.name === name)?.value ?? null;
const clean = (s: string, max = 500): string => s.replace(/\s+/g, ' ').trim().slice(0, max);

// Iterative: pages with thousands of unclosed elements would overflow the call stack.
function textOf(root: Node): string {
  let out = '';
  const stack = [root];
  while (stack.length) {
    const node = stack.pop()!;
    if (node.nodeName === '#text') out += node.value ?? '';
    // An image inside a link speaks through its alt text.
    else if (node.tagName === 'img') out += ` ${attr(node, 'alt') ?? ''} `;
    else {
      const children = node.childNodes ?? [];
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
    }
  }
  return out;
}

/**
 * The accessible name of a link, as a screen reader would announce it (simplified accname):
 * aria-label, else the text content with image alt and SVG titles, else the title attribute.
 * aria-labelledby is resolved by the caller, since it may point to an element later in the page.
 */
function accessibleName(link: Node): string {
  const label = clean(attr(link, 'aria-label') ?? '', 200);
  if (label) return label;
  let out = '';
  const stack = [link];
  while (stack.length) {
    const node = stack.pop()!;
    if (node.nodeName === '#text') out += node.value ?? '';
    else if (node.tagName === 'script' || node.tagName === 'style' || node.tagName === 'template') continue;
    else if (node !== link && attr(node, 'aria-hidden') === 'true') continue;
    else if (node.tagName === 'img') out += ` ${attr(node, 'alt') ?? attr(node, 'aria-label') ?? ''} `;
    else if (node.tagName === 'svg' && attr(node, 'aria-label')) out += ` ${attr(node, 'aria-label')} `;
    else {
      const children = node.childNodes ?? [];
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
    }
  }
  return clean(out, 200) || clean(attr(link, 'title') ?? '', 200);
}

/** Elements whose id is in `wanted`, first match per id. */
function elementsById(root: Node, wanted: Set<string>): Map<string, Node> {
  const found = new Map<string, Node>();
  const stack = [root];
  while (stack.length && found.size < wanted.size) {
    const node = stack.pop()!;
    const id = node.attrs ? attr(node, 'id') : null;
    if (id && wanted.has(id) && !found.has(id)) found.set(id, node);
    const children = node.childNodes ?? [];
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
  }
  return found;
}

/** Reads a meta refresh content value: "5", "0;url=/next", "0; URL='https://x.example/'". */
export function parseMetaRefresh(content: string): { delay: number; url: string | null } | null {
  const m = /^\s*(\d+(?:\.\d*)?)?\s*(?:[;,]\s*(?:url\s*=\s*)?(.*))?$/i.exec(content);
  if (!m || (m[1] === undefined && !m[2])) return null;
  let url = (m[2] ?? '').trim();
  if ((url.startsWith("'") && url.endsWith("'")) || (url.startsWith('"') && url.endsWith('"'))) url = url.slice(1, -1).trim();
  else url = url.replace(/^['"]/, '');
  return { delay: m[1] === undefined ? 0 : Number.parseFloat(m[1]), url: url || null };
}

// Properties Google's documentation lists as required for the rich result of each type.
// Each entry is a list of alternatives: one of them must be present.
// Organization is absent on purpose: Google lists no required Organization properties.
const REQUIRED: Record<string, string[][]> = {
  Product: [['name'], ['offers', 'review', 'aggregateRating']],
  Article: [['headline']],
  NewsArticle: [['headline']],
  BlogPosting: [['headline']],
  LocalBusiness: [['name'], ['address']],
  BreadcrumbList: [['itemListElement']],
  FAQPage: [['mainEntity']],
  Event: [['name'], ['startDate'], ['location']],
  Recipe: [['name'], ['image']],
  VideoObject: [['name'], ['thumbnailUrl'], ['uploadDate']],
  Review: [['itemReviewed'], ['author']],
  JobPosting: [['title'], ['description'], ['datePosted'], ['hiringOrganization']],
  WebSite: [['url']],
};

// Organization and the LocalBusiness family. Matched generously: schema.org has hundreds of business subtypes.
const ORGANIZATION =
  /^(Organization|Corporation|NGO|Consortium|Airline|Library|LegalService|FinancialService|AccountingService|ProfessionalService|EmergencyService|Dentist|Physician|Hospital|Pharmacy|Optician|Attorney|Notary|Electrician|Plumber|Locksmith|MovingCompany|HousePainter|Bakery|BarOrPub|Brewery|Winery|Distillery|Hotel|Motel|Hostel|Resort|BedAndBreakfast|Campground|ChildCare|DryCleaningOrLaundry|ExerciseGym|HealthClub|GolfCourse|NightClub|MovieTheater|AnimalShelter|GasStation|AutoDealer|AutoRepair|AutoWash|AutoRental|School|Preschool|CollegeOrUniversity|ElementarySchool|HighSchool|MiddleSchool|SportsTeam|MusicGroup|DanceGroup|TheaterGroup|PerformingGroup|PoliticalParty|WorkersUnion|RadioStation|TelevisionStation|InternetCafe|RecyclingCenter|SelfStorage|ShoppingCenter|TattooParlor|TouristInformationCenter|VeterinaryCare|DiagnosticLab|\w+(Organization|Business|Agency|Agent|Salon|Spa|Clinic|Establishment|Contractor)|\w*(Store|Shop|Restaurant))$/;
const ARTICLE = /^(\w*Article|BlogPosting|LiveBlogPosting|SocialMediaPosting|DiscussionForumPosting|Report)$/;
type OrgCandidate = NonNullable<AuditPage['organization']> & { rank: number; nested: boolean };
type Facts = { organization: OrgCandidate | null; article: boolean; date: boolean; author: boolean };

const cleanType = (t: string): string => t.trim().replace(/^(https?:\/\/schema\.org\/|schema:)/i, '');

// Nested objects (a WebSite's publisher, a Product's brand) are searched for types, the organization
// and dates, but only top-level items are held to the required-property list.
function collectTypes(value: unknown, out: Set<string>, problems: Set<string>, facts: Facts, nested = false, depth = 0): void {
  if (depth > 64) return;
  if (Array.isArray(value)) {
    for (const v of value) collectTypes(v, out, problems, facts, nested, depth + 1);
    return;
  }
  if (!value || typeof value !== 'object') return;
  const data = value as Record<string, unknown>;
  const t = data['@type'];
  const types = (typeof t === 'string' ? [t] : Array.isArray(t) ? t.filter((x): x is string => typeof x === 'string') : []).map(cleanType).filter(Boolean);
  // Organization family first, then a Person (a personal-brand site, only when not just an author), then Brand.
  const rank = types.some((t) => ORGANIZATION.test(t)) ? 0 : !nested && types.includes('Person') ? 1 : types.includes('Brand') ? 2 : -1;
  if (rank >= 0) {
    const sameAs = data.sameAs;
    const candidate: OrgCandidate = { name: typeof data.name === 'string' ? data.name.trim().slice(0, 200) : null, sameAs: Array.isArray(sameAs) ? sameAs.length : typeof sameAs === 'string' ? 1 : 0, logo: Boolean(data.logo), rank, nested };
    const current = facts.organization;
    if (!current || rank < current.rank || (rank === current.rank && ((current.nested && !nested) || (current.nested === nested && candidate.sameAs > current.sameAs)))) facts.organization = candidate;
  }
  if (data.datePublished || data.dateModified) facts.date = true;
  if (types.some((t) => ARTICLE.test(t))) {
    facts.article = true;
    if (data.author) facts.author = true;
  }
  for (const type of types) {
    out.add(type);
    if (nested) continue;
    for (const alternatives of REQUIRED[type] ?? []) {
      const has = alternatives.some((k) => data[k] !== undefined && data[k] !== null && data[k] !== '');
      if (!has) problems.add(`${type}: ${alternatives.join(' or ')}`);
    }
  }
  for (const [key, v] of Object.entries(data)) {
    if (key === '@graph') collectTypes(v, out, problems, facts, nested, depth + 1);
    else if (key !== '@context' && v && typeof v === 'object') collectTypes(v, out, problems, facts, true, depth + 1);
  }
}

// JSON-LD blocks are sometimes wrapped for old browsers: <!-- -->, /*<![CDATA[*/ ... /*]]>*/.
const unwrapJsonLd = (s: string): string =>
  s
    .trim()
    .replace(/^(<!--|\/\*\s*<!\[CDATA\[\s*\*\/|\/\/\s*<!\[CDATA\[|<!\[CDATA\[)/, '')
    .replace(/(-->|\/\*\s*\]\]>\s*\*\/|\/\/\s*\]\]>|\]\]>)$/, '')
    .trim();

const MAIN = 1;
const ARTICLE_REGION = 2;
const CHROME = 4;
const CHROME_TAGS = new Set(['nav', 'header', 'footer', 'aside']);
const CHROME_ROLES = new Set(['navigation', 'banner', 'contentinfo', 'complementary']);

function simhash(text: string): string | null {
  const words = text.toLowerCase().split(' ');
  if (words.length < 60) return null;
  const weights = new Int32Array(64);
  for (let i = 0; i + 2 < words.length; i++) {
    const digest = createHash('md5').update(`${words[i]} ${words[i + 1]} ${words[i + 2]}`).digest();
    for (let bit = 0; bit < 64; bit++) weights[bit] += (digest[bit >> 3] >> (bit & 7)) & 1 ? 1 : -1;
  }
  let out = BigInt(0);
  for (let bit = 0; bit < 64; bit++) if (weights[bit] > 0) out |= BigInt(1) << BigInt(bit);
  return out.toString(16).padStart(16, '0');
}

export function extractAuditPage(html: string, pageUrl: string): AuditPage {
  const doc = parse(html) as unknown as Node;
  const types = new Set<string>();
  const problems = new Set<string>();
  const facts: Facts = { organization: null, article: false, date: false, author: false };
  let ogType: string | null = null;
  let publishedTime = false;
  const page: AuditPage = {
    title: null, titleCount: 0, description: null, descriptionCount: 0, metaRobots: null, canonicals: [], lang: null, viewport: null,
    charsetDeclared: false, doctype: /^﻿?\s*(<\?xml[^>]*\?>\s*)?(<!--[\s\S]*?-->\s*)*<!doctype\s+html/i.test(html.slice(0, 2000)), metaRefresh: null, metaRefreshUrl: null, metaRefreshDelay: null,
    h1: [], h2Count: 0, links: [], malformedLinks: 0, images: [], scripts: [], styles: [], hreflang: [], jsonLdTypes: [], jsonLdErrors: 0, jsonLdProblems: [], simhash: null, ogSiteName: null, isArticle: false, hasDate: false, hasAuthor: false, organization: null,
    frames: 0, openGraph: false, semanticTags: 0, insecureResources: [], textLength: 0, wordCount: 0, contentHash: null,
  };
  let base = pageUrl;
  let visible = '';
  // The page's own content, without site navigation: <main>, else <article>, else everything outside nav/header/footer/aside.
  let mainText = '';
  let articleText = '';
  let unchromed = '';
  let inHead = false;
  // Links named by aria-labelledby, resolved once the whole document has been walked.
  const pendingLabels: { link: AuditLink; ids: string[] }[] = [];

  const resolve = (href: string): string | null => {
    try {
      const u = new URL(href, base);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      u.hash = '';
      return u.href;
    } catch {
      return null;
    }
  };
  const resource = (raw: string | null, list: string[]) => {
    if (!raw || raw.startsWith('data:')) return;
    const url = resolve(raw.trim());
    if (!url) return;
    if (list.length < MAX_LIST) list.push(url);
    if (url.startsWith('http://') && page.insecureResources.length < 50) page.insecureResources.push(url);
  };

  // Depth-first walk with an explicit stack, in document order. A frame without a node restores inHead
  // once all of an element's descendants are done, as returning from a recursive call would.
  type Frame = { node: Node; skipped: boolean; region: number } | { node: null; inHead: boolean };
  const stack: Frame[] = [{ node: doc, skipped: false, region: 0 }];
  while (stack.length) {
    const frame = stack.pop()!;
    if (frame.node === null) {
      inHead = frame.inHead;
      continue;
    }
    const { node, skipped } = frame;
    let region = frame.region;
    const tag = node.tagName;
    if (node.nodeName === '#text') {
      if (!skipped) {
        const text = ` ${node.value ?? ''}`;
        visible += text;
        if (region & MAIN) mainText += text;
        if (region & ARTICLE_REGION) articleText += text;
        if (!(region & CHROME)) unchromed += text;
      }
      continue;
    }
    const role = (attr(node, 'role') ?? '').toLowerCase().trim();
    if (tag === 'main' || role === 'main') region |= MAIN;
    if (tag === 'article') region |= ARTICLE_REGION;
    if ((tag && CHROME_TAGS.has(tag)) || CHROME_ROLES.has(role)) region |= CHROME;
    const wasInHead = inHead;
    if (tag === 'head') inHead = true;
    if (tag === 'html' && page.lang === null) page.lang = attr(node, 'lang')?.trim() || null;
    else if (tag === 'base') {
      const href = attr(node, 'href');
      if (href) base = resolve(href) ?? base;
    } else if (tag === 'title' && inHead) {
      page.titleCount += 1;
      if (page.title === null) page.title = clean(textOf(node)) || null;
    } else if (tag === 'meta') {
      const name = (attr(node, 'name') ?? attr(node, 'property') ?? '').toLowerCase().trim();
      const equiv = (attr(node, 'http-equiv') ?? '').toLowerCase().trim();
      const content = attr(node, 'content');
      if (attr(node, 'charset') !== null || (equiv === 'content-type' && /charset/i.test(content ?? ''))) page.charsetDeclared = true;
      if (equiv === 'refresh' && content && page.metaRefresh === null) {
        page.metaRefresh = clean(content, 200);
        const refresh = parseMetaRefresh(content);
        if (refresh) {
          page.metaRefreshDelay = refresh.delay;
          const target = refresh.url ? resolve(refresh.url) : null;
          page.metaRefreshUrl = target && target !== resolve(pageUrl) ? target : null;
        }
      }
      if (content !== null) {
        if (name === 'description') {
          page.descriptionCount += 1;
          if (page.description === null) page.description = clean(content, 1000) || null;
        } else if (name === 'robots' || name === 'googlebot') page.metaRobots = [page.metaRobots, content.toLowerCase().trim()].filter(Boolean).join(', ');
        else if (name === 'viewport' && page.viewport === null) page.viewport = clean(content, 200);
        else if (name === 'og:title') page.openGraph = true;
        else if (name === 'og:site_name' && page.ogSiteName === null) page.ogSiteName = clean(content, 200) || null;
        else if (name === 'og:type') ogType = content.trim().toLowerCase();
        else if (name === 'article:published_time' && content.trim()) facts.date = publishedTime = true;
        else if (name === 'article:modified_time' && content.trim()) facts.date = true;
        else if (name === 'author' && content.trim()) facts.author = true;
      }
    } else if (tag === 'link') {
      const rel = (attr(node, 'rel') ?? '').toLowerCase().split(/\s+/);
      const href = attr(node, 'href');
      if (href) {
        if (rel.includes('canonical')) page.canonicals.push(resolve(href.trim()) ?? href.trim());
        // A typed alternate (an RSS or Atom feed, a PDF) is another format, not a language version.
        else if (rel.includes('alternate') && attr(node, 'hreflang') && !/^(?!text\/html)./i.test((attr(node, 'type') ?? '').trim())) page.hreflang.push({ lang: attr(node, 'hreflang')!.trim(), href: resolve(href.trim()) ?? href.trim() });
        else if (rel.includes('stylesheet')) resource(href, page.styles);
      }
    } else if (tag === 'script') {
      const src = attr(node, 'src');
      if (src) resource(src, page.scripts);
      else if ((attr(node, 'type') ?? '').toLowerCase().trim() === 'application/ld+json') {
        const json = unwrapJsonLd(textOf(node));
        if (json) {
          try {
            collectTypes(JSON.parse(json), types, problems, facts);
          } catch {
            page.jsonLdErrors += 1;
          }
        }
      }
    } else if (tag === 'img') {
      const src = attr(node, 'src') ?? attr(node, 'data-src');
      if (src && !src.startsWith('data:')) {
        const url = resolve(src.trim());
        if (url && page.images.length < MAX_LIST) {
          page.images.push({ src: url, alt: attr(node, 'alt') });
          if (url.startsWith('http://') && page.insecureResources.length < 50) page.insecureResources.push(url);
        }
      }
    } else if (tag === 'time') {
      if (attr(node, 'datetime')) facts.date = true;
    } else if (tag === 'iframe' || tag === 'frame') {
      if (tag === 'frame') page.frames += 1;
      const src = attr(node, 'src');
      if (src?.trim().startsWith('http://') && page.insecureResources.length < 50) page.insecureResources.push(src.trim());
    } else if (tag === 'frameset') page.frames += 1;
    else if (tag === 'h1' && !skipped) page.h1.push(clean(textOf(node), 300));
    else if (tag === 'h2' && !skipped) page.h2Count += 1;
    else if (tag === 'a') {
      const href = attr(node, 'href');
      if (href !== null) {
        const raw = href.trim();
        if (raw && !/^(#|mailto:|tel:|javascript:|sms:|whatsapp:|data:|blob:|skype:|viber:|line:|fb-messenger:|intent:)/i.test(raw)) {
          let u: URL | null = null;
          try {
            u = new URL(raw, base);
          } catch {
            // Only an href that cannot be read as an address is malformed. Other schemes (ftp:, webcal:, maps:) are ignored.
            page.malformedLinks += 1;
          }
          if (u && (u.protocol === 'http:' || u.protocol === 'https:') && page.links.length < MAX_LIST) {
            u.hash = '';
            const link: AuditLink = { href: u.href, text: accessibleName(node), nofollow: /\bnofollow\b/i.test(attr(node, 'rel') ?? '') };
            const labelledBy = (attr(node, 'aria-labelledby') ?? '').trim();
            if (labelledBy) pendingLabels.push({ link, ids: labelledBy.split(/\s+/) });
            page.links.push(link);
          }
        }
      }
    }
    if (tag && SEMANTIC.has(tag)) page.semanticTags += 1;
    const skip = skipped || (tag !== undefined && SKIP_TEXT.has(tag));
    stack.push({ node: null, inHead: wasInHead });
    // <template> content is inert until a script clones it (often with {{ placeholders }}), so it is not walked.
    const children = node.childNodes ?? [];
    for (let i = children.length - 1; i >= 0; i--) stack.push({ node: children[i], skipped: skip, region });
  }

  if (pendingLabels.length) {
    const wanted = new Set(pendingLabels.flatMap((p) => p.ids));
    const byId = elementsById(doc, wanted);
    for (const { link, ids } of pendingLabels) {
      const name = clean(ids.map((id) => (byId.has(id) ? textOf(byId.get(id)!) : '')).join(' '), 200);
      if (name) link.text = name;
    }
  }

  const text = visible.replace(/\s+/g, ' ').trim();
  const squash = (s: string) => s.replace(/\s+/g, ' ').trim();
  const content = squash(mainText) || squash(articleText) || squash(unchromed) || text;
  page.textLength = text.length;
  page.wordCount = content ? content.split(' ').length : 0;
  page.contentHash = content.length >= 200 ? createHash('sha1').update(content.toLowerCase()).digest('hex') : null;
  page.jsonLdTypes = [...types].sort();
  page.jsonLdProblems = [...problems].sort();
  page.simhash = simhash(content);
  // og:type=article alone is not enough: WordPress SEO plugins set it on every page. A publication date must go with it.
  page.isArticle = facts.article || (ogType === 'article' && publishedTime);
  page.hasDate = facts.date;
  page.hasAuthor = facts.author;
  page.organization = facts.organization ? { name: facts.organization.name, sameAs: facts.organization.sameAs, logo: facts.organization.logo } : null;
  return page;
}
