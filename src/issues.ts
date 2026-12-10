// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Shubi (https://tryshubi.com). Part of shubi: https://github.com/tryshubi/shubi
// Keep this notice and the attributions listed in NOTICE (AGPL-3.0 section 7 terms).
import { BOTS } from './bots.ts';
import { REFUSED_STATUSES, SITEMAP_CANDIDATES, wwwTwinApplies } from './crawl.ts';
import type { SiteInfo } from './crawl.ts';
import { conflictingAgents, parseRobots } from './robots.ts';
import type { Store } from './store.ts';

// The issue catalogue and the analysis that fills it. Analysis only reads the crawl
// database, so it can be re-run after the catalogue changes without crawling again.

export type Severity = 'error' | 'warning' | 'notice';
export type IssueDef = { id: string; severity: Severity; group: string; title: string; why: string; fix: string };

const def = (id: string, severity: Severity, group: string, title: string, why: string, fix: string): IssueDef => ({ id, severity, group, title, why, fix });

export const ISSUES: IssueDef[] = [
  // Crawlability and status codes
  def('page_5xx', 'error', 'Crawlability', 'Pages return a server error (5xx)', 'Visitors and crawlers get an error instead of the page. Repeated errors make search engines crawl the site less.', 'Check the server logs for these URLs and fix the cause.'),
  def('page_4xx', 'error', 'Crawlability', 'Pages return a client error (4xx)', 'The page does not exist or is refused, yet the site still links to it or lists it.', 'Restore the page, redirect it to its replacement, or remove the links to it.'),
  def('page_unreachable', 'error', 'Crawlability', 'Pages could not be fetched', 'The request timed out or the connection failed, so the page could not be read at all.', 'Open the URL by hand. If it works, the server may be slow or blocking crawlers.'),
  def('broken_internal_link', 'error', 'Links', 'Broken internal links', 'A link on the site leads to a page that returns an error. Visitors hit a dead end and link value is lost.', 'Point each link at a working page or remove it. The detail names the page holding the link.'),
  def('broken_internal_image', 'error', 'Images', 'Broken internal images', 'The image file is missing, so visitors see a gap and the image cannot appear in search.', 'Restore the file or correct its address in the page.'),
  def('broken_internal_resource', 'error', 'Performance', 'Broken JavaScript or CSS files', 'A script or stylesheet the page asks for does not load. Layout or features may be broken.', 'Restore the file or remove the reference.'),
  def('redirect_chain', 'error', 'Redirects', 'Redirect chains', 'The URL passes through two or more redirects before the page. Each hop slows the visit and can lose crawlers.', 'Redirect straight to the final address and update links to use it.'),
  def('redirect_loop', 'error', 'Redirects', 'Redirect loops or too many redirects', 'The redirects never arrive at a page.', 'Fix the redirect rules for these URLs.'),
  def('redirect_broken', 'error', 'Redirects', 'Redirects that end on an error', 'The redirect leads to a page that returns an error.', 'Point the redirect at a working page.'),
  def('robots_blocked', 'notice', 'Crawlability', 'Pages blocked by robots.txt', 'robots.txt tells crawlers not to fetch these linked pages, so they were not audited.', 'Confirm each block is intended. Blocked pages can still be indexed without their content.'),
  def('robots_missing', 'notice', 'Crawlability', 'robots.txt not found', 'No robots.txt was found. Google treats a missing file as no restrictions, so nothing is blocked. The file is only needed to keep crawlers out of parts of the site or to name the sitemap.', 'Optional: add a robots.txt that names the sitemap.'),
  def('robots_conflicting_groups', 'warning', 'Crawlability', 'robots.txt has conflicting rules for some crawlers', 'One group of rules shuts these crawlers out of the whole site (Disallow: /) and a later group opens it to them (Allow: /). The standard merges the groups, so the Allow wins, but crawlers that read only the first group naming them stay blocked. A CDN-managed block placed above the site\'s own rules is the usual cause.', 'Keep one group per crawler that says what you mean. If the CDN adds its own block (Cloudflare "Manage robots.txt"), turn that off or match it.'),
  def('robots_invalid_lines', 'error', 'Crawlability', 'robots.txt has lines crawlers will ignore', 'Lines that are not valid directives are skipped, so a rule you rely on may not apply.', 'Correct or remove the invalid lines.'),
  def('ai_search_bots_blocked', 'error', 'AI search', 'AI answer crawlers are blocked in robots.txt', 'These crawlers build the indexes AI assistants search, or fetch a page when a person asks about it. A blocked search crawler (OAI-SearchBot, Claude-SearchBot, PerplexityBot) cannot read the site for its index. For the user-request fetchers the vendors differ: Anthropic says Claude-User obeys robots.txt, OpenAI says robots.txt rules may not apply to ChatGPT-User, and Perplexity says Perplexity-User generally ignores robots.txt.', 'Allow them in robots.txt: OAI-SearchBot, ChatGPT-User, Claude-SearchBot, Claude-User, PerplexityBot, Perplexity-User. Allowing a crawler makes the site readable. It does not mean any assistant will name or cite it.'),
  def('ai_training_bots_blocked', 'notice', 'AI search', 'Model-training crawlers are blocked in robots.txt', 'A policy choice, not a fault. Blocking training crawlers does not block AI answers, which use separate crawlers.', 'Nothing to fix if this is intended.'),
  def('ai_bot_firewalled', 'error', 'AI search', 'A firewall turns AI crawlers away', 'robots.txt allows these crawlers, but a request under their name was refused, challenged or given a stripped page, while a browser got the full page. A crawler that is turned away cannot read the site.', 'In the firewall or CDN bot settings (for example Cloudflare "Block AI bots" or "AI Scrapers and Crawlers"), allow the AI search and user-request crawlers. Confirm in the firewall logs: a real crawler is verified by IP address, so this test can differ from it.'),
  def('firewall_untested', 'notice', 'AI search', 'A firewall or CDN sits in front of the site and AI crawler access was not tested', 'Bot-protection layers often block AI crawlers by default, whatever robots.txt says. That cannot be seen without asking as those crawlers.', 'With the site owner\'s agreement, run the audit again with --probe-bots.'),
  def('org_same_as_missing', 'notice', 'Structured data', 'Organization data does not link the official profiles (sameAs)', 'sameAs states which social and directory profiles belong to the business. It is an optional property of Organization data. No AI vendor documents using it, so this is a tidiness check, not a visibility one.', 'Optional: add a sameAs list to the Organization structured data.'),
  def('brand_name_inconsistent', 'notice', 'AI search', 'Brand name differs between structured data and page metadata', 'The Organization name does not appear in the homepage title or og:site_name. Mixed names make it harder to recognise the business as one entity.', 'Use one spelling of the brand name everywhere.'),
  def('about_contact_missing', 'warning', 'AI search', 'Homepage does not link to About and Contact pages', 'These pages are where machines and people confirm who is behind the site.', 'Link clearly labelled About and Contact pages from the homepage.'),
  def('policies_missing', 'notice', 'AI search', 'Homepage does not link to a privacy policy or terms', 'Policy pages are a basic trust signal.', 'Link the privacy policy and terms from the footer.'),
  def('website_schema_missing', 'notice', 'Structured data', 'Homepage has no WebSite structured data', 'WebSite data names the site and its address for search engines.', 'Add WebSite JSON-LD to the homepage.'),
  def('breadcrumb_missing', 'notice', 'Structured data', 'Inner pages without breadcrumb data', 'BreadcrumbList data lets Google show a breadcrumb trail in results. Google shows it in desktop results only, not on phones.', 'Optional: add BreadcrumbList JSON-LD to inner pages.'),
  def('article_schema_missing', 'notice', 'Structured data', 'Articles without Article structured data', 'The page presents itself as an article but has no Article structured data. Google says this data can help it understand the page and show the title, image and date better. Nothing in it is required, Google does not call it a ranking factor, and no AI vendor documents using it.', 'Optional: add Article (or BlogPosting) JSON-LD that matches the visible page.'),
  def('article_date_missing', 'notice', 'Content', 'Articles without a machine-readable date', 'No datePublished, article:published_time or time element was found. Google uses these to work out the date it shows in results. No AI vendor documents preferring dated sources.', 'State the publication date in structured data and on the page.'),
  def('article_author_missing', 'notice', 'Content', 'Articles without a named author', 'A named author helps readers judge who wrote the content. No search engine or AI vendor documents a direct effect on results or answers.', 'Name the author on the page and in structured data.'),
  def('long_no_subheadings', 'notice', 'Headings', 'Long pages without subheadings', 'A long page with no h2 headings is harder for readers and screen reader users to scan. Google says the number and order of headings do not matter for Search, and no AI vendor documents that headings change which passages are quoted.', 'Divide the page with descriptive h2 headings for readers.'),
  def('llms_missing', 'notice', 'AI search', 'llms.txt not found', 'llms.txt is an optional file proposed for AI assistants. No AI search vendor documents using it, and Google says Search does not. A missing file is not a fault and does not affect the score.', 'Nothing to fix. Add /llms.txt only if you want one.'),

  // Indexability
  def('noindex', 'notice', 'Indexability', 'Pages set to noindex', 'These pages ask search engines not to index them.', 'Confirm each one is meant to stay out of search.'),
  def('noindex_in_sitemap', 'error', 'Sitemap', 'Sitemap lists pages that cannot be indexed', 'The sitemap should hold only pages that return 200 and may be indexed. These redirect, error, are noindex or point their canonical elsewhere.', 'Remove them from the sitemap or fix the pages.'),
  def('canonical_missing', 'notice', 'Indexability', 'Pages without a canonical URL', 'Google says a canonical link is optional. Without one, search engines choose which address of the page to index, which can be one with tracking parameters.', 'Optional, and useful where a page is reachable at several addresses: add a self-referencing canonical link.'),
  def('canonical_multiple', 'error', 'Indexability', 'Pages with more than one canonical URL', 'Conflicting canonicals are ignored by search engines.', 'Leave exactly one canonical link per page.'),
  def('canonical_broken', 'warning', 'Indexability', 'Canonical points to a page that does not work', 'The canonical target redirects, errors or was not found. Google does not document this case directly. Our reading is that a canonical pointing at a page that does not load cannot be honoured.', 'Point the canonical at a live, indexable page.'),
  def('canonicalised', 'notice', 'Indexability', 'Pages whose canonical points to another page', 'These pages hand their ranking to another URL and will not be indexed themselves.', 'Confirm this is intended.'),
  def('canonical_offsite', 'warning', 'Indexability', 'Canonical points to another website', 'The page tells search engines the original lives on another domain.', 'Confirm this is intended.'),
  def('meta_refresh', 'error', 'Redirects', 'Pages with a meta refresh', 'Meta refresh redirects are slow, confusing and poorly followed by crawlers.', 'Replace with a server redirect (301).'),

  // Content
  def('title_missing', 'error', 'Titles', 'Pages without a title', 'Google uses the title element as a main source for the title link shown in search results. Without one, it builds the link text from other parts of the page.', 'Write a unique title for each page.'),
  def('title_duplicate', 'error', 'Titles', 'Pages sharing the same title', 'Search engines cannot tell these pages apart and may show the wrong one.', 'Give each page its own title describing what is on it.'),
  def('title_multiple', 'warning', 'Titles', 'Pages with more than one title tag', 'Only one title is used; which one is not certain.', 'Keep a single title tag in the head.'),
  def('title_long', 'notice', 'Titles', 'Titles longer than 60 characters', 'Sixty characters is this tool\'s threshold. Google sets no length limit for titles, and cuts the title link to fit the device width.', 'Optional: put the important words first.'),
  def('title_short', 'notice', 'Titles', 'Titles shorter than 15 characters', 'Fifteen characters is this tool\'s threshold, not a Google rule. Very short titles rarely describe the page.', 'Say what the page offers.'),
  def('description_missing', 'warning', 'Descriptions', 'Pages without a meta description', 'Google then builds the snippet from the page content alone.', 'Write a short, specific description of what is on the page.'),
  def('description_duplicate', 'error', 'Descriptions', 'Pages sharing the same meta description', 'Identical snippets make pages look the same in search results.', 'Write a description specific to each page.'),
  def('description_long', 'notice', 'Descriptions', 'Meta descriptions longer than 160 characters', 'The 160 character threshold is this tool\'s own. Google sets no limit on description length and shortens the snippet to fit the device width. A long description is not an error.', 'Optional: put the important part first.'),
  def('description_short', 'notice', 'Descriptions', 'Meta descriptions shorter than 70 characters', 'Seventy characters is this tool\'s threshold, not a Google rule. A very short description gives less to build a snippet from.', 'Optional: describe the page more fully.'),
  def('h1_missing', 'notice', 'Headings', 'Pages without an h1 heading', 'A main heading helps readers and screen reader users see what the page is about, and Google can use it as a source for the title link. Google says the number and order of headings do not matter for Search.', 'Add one h1 that states the page topic.'),
  def('h1_multiple', 'notice', 'Headings', 'Pages with more than one h1', 'Google says the number of headings does not matter for Search, and the HTML standard allows several h1 headings. Flagged for accessibility and tidiness only.', 'Optional: keep one h1 and make the rest h2.'),
  def('h1_duplicate', 'notice', 'Headings', 'Pages sharing the same h1', 'Pages with the same main heading are hard for visitors to tell apart. Google states no search effect.', 'Give each page its own h1.'),
  def('h1_same_as_title', 'notice', 'Headings', 'h1 is identical to the title', 'An observation, not a fault. No Google document treats a matching h1 and title as a problem.', 'Nothing to fix.'),
  def('content_duplicate', 'error', 'Content', 'Pages with identical content', 'The visible text is the same on these pages, so they compete with each other.', 'Merge them, redirect the copies, or set a canonical.'),
  def('content_near_duplicate', 'warning', 'Content', 'Pages with nearly the same content', 'The text of these pages is almost identical, so search engines may index only one and AI assistants cannot tell them apart.', 'Make each page distinct, or merge them and redirect.'),
  def('js_dependent_content', 'error', 'AI search', 'Content that only appears after JavaScript runs', 'Most of the text is missing from the HTML the server sends. Google renders JavaScript late and most AI crawlers do not run it at all, so they see a nearly empty page.', 'Render the main content on the server (SSR or static generation).'),
  def('low_word_count', 'notice', 'Content', 'Pages with fewer than 200 words', 'Two hundred words is this tool\'s threshold. Google sets no minimum word count. The flag only says the page is short: check whether it says enough to help a visitor.', 'Add useful content where the page is too thin to help. Do not pad pages to reach a number.'),
  def('low_text_ratio', 'notice', 'Content', 'Pages that are mostly code (text under 10% of the HTML)', 'Ten percent is this tool\'s threshold, not a search engine rule. A small share of readable text can mean heavy markup or content loaded by JavaScript.', 'Check the page still shows its content with JavaScript off.'),
  def('no_semantic_html', 'notice', 'Technical', 'Pages without semantic HTML landmarks', 'Tags like main, article and nav help assistive technology find the main content. No search engine or AI vendor documents an effect on search results or AI answers.', 'Optional: wrap the main content in main or article.'),
  def('lang_missing', 'notice', 'International', 'Pages without a language declared', 'The html lang attribute tells browsers and screen readers the page language. Google says it ignores lang and detects the language from the visible text, so this is an accessibility matter, not a search one.', 'Add lang to the html tag, for example lang="en".'),
  def('charset_missing', 'warning', 'Technical', 'Pages without a character encoding', 'Without a declared encoding, characters can display wrongly.', 'Add <meta charset="utf-8"> in the head.'),
  def('doctype_missing', 'notice', 'Technical', 'Pages without a doctype', 'Without a doctype browsers use quirks mode and can lay the page out differently. No Google statement about the doctype was found.', 'Start the document with <!doctype html>.'),
  def('viewport_missing', 'error', 'Mobile', 'Pages without a viewport tag', 'The page will not scale to phone screens.', 'Add <meta name="viewport" content="width=device-width, initial-scale=1">.'),
  def('viewport_no_width', 'error', 'Mobile', 'Viewport tag without a width', 'Without width=device-width the page does not fit phone screens.', 'Set width=device-width in the viewport tag.'),
  def('frames', 'notice', 'Technical', 'Pages using frames', 'Content inside a frame lives at another address, so it may be credited to that address and not to this page. No current search engine statement of a search effect was found. Flagged for review.', 'Where the framed content matters, put it in the page as normal HTML.'),
  def('html_too_large', 'error', 'Performance', 'HTML larger than 2 MB', 'Google documents that Googlebot fetches only the first 2 MB of an HTML file, measured uncompressed. Anything after that point may not be seen by Google Search.', 'Reduce inline code and data, and split very long pages.'),
  def('slow_page', 'warning', 'Performance', 'Pages slow to respond (over 3 seconds)', 'Time measured once from this machine for the HTML only. Three seconds is this tool\'s threshold, not a search engine number, and this is not a page speed test.', 'Check server performance and caching for these pages.'),
  def('speed_poor', 'warning', 'Performance', 'Poor mobile performance score (under 50)', 'Lighthouse rates the page as slow in a lab test on an emulated phone. This lab score is not what Google Search uses. Search uses Core Web Vitals measured on real visitors.', 'Open the page in PageSpeed Insights and work through its opportunities, largest first.'),
  def('speed_needs_work', 'notice', 'Performance', 'Mobile performance score needs improvement (50 to 89)', 'A Lighthouse lab score on an emulated phone. It is not what Google Search uses, and it varies a few points between runs.', 'Work through the PageSpeed Insights opportunities for this page.'),
  def('lcp_slow', 'error', 'Performance', 'Largest Contentful Paint over 4 seconds', 'The main content takes too long to appear. This is one of Google\'s Core Web Vitals.', 'Optimise the largest image or block: size, format, preload, server response.'),
  def('cls_high', 'warning', 'Performance', 'Layout shifts while loading (CLS over 0.1)', 'Content jumps as the page loads. This is one of Google\'s Core Web Vitals.', 'Reserve space for images, ads and embeds with width and height.'),
  def('cwv_field_failing', 'error', 'Performance', 'Real visitors get a slow experience (Core Web Vitals not passed)', 'Google\'s data from real Chrome users rates this page below "good".', 'Fix the failing vital shown in the detail.'),
  def('uncompressed', 'warning', 'Performance', 'Pages served without compression', 'gzip or brotli makes HTML smaller to download.', 'Enable compression on the server or CDN.'),
  def('resource_uncompressed', 'warning', 'Performance', 'JavaScript or CSS served without compression', 'Uncompressed code files slow every page that uses them.', 'Enable compression for text files.'),
  def('resource_uncached', 'notice', 'Performance', 'JavaScript or CSS without caching headers', 'Without Cache-Control the browser may download the file on every visit.', 'Set a long Cache-Control on versioned static files.'),
  def('too_many_resources', 'notice', 'Performance', 'Pages loading more than 60 JavaScript and CSS files', 'Sixty files is this tool\'s threshold, not a search engine rule. Many separate files can slow the page.', 'Bundle files and remove unused ones.'),

  // Links
  def('broken_external_link', 'warning', 'Links', 'Broken external links', 'Links to other websites that return an error.', 'Update or remove each link. The detail names the page holding it.'),
  def('external_forbidden', 'notice', 'Links', 'External links that refused the crawler (401, 403, 429, 999 or a Cloudflare 52x)', 'The other site blocks automated checks or its CDN refused the request. The link probably works for people.', 'Check by hand if it matters.'),
  def('external_tls_chain', 'notice', 'Links', 'External links to sites with an incomplete certificate chain', 'The other site does not send the full chain of its security certificate. Browsers usually complete it themselves, so the link probably works for people, but some tools and crawlers fail on it.', 'Nothing to fix on your site. Tell the other site\'s owner if the link matters.'),
  def('broken_external_image', 'warning', 'Images', 'Broken external images', 'An image hosted elsewhere is missing.', 'Host the image yourself or fix the address.'),
  def('redirect_temporary', 'warning', 'Redirects', 'Temporary redirects (302 or 307)', 'Google follows a temporary redirect but does not take its target as the address to keep, so the old address tends to stay in results. That is right for a temporary move and wrong for a permanent one.', 'Use 301 or 308 unless the move really is temporary.'),
  def('redirect_permanent', 'notice', 'Redirects', 'Internal links that go through a redirect', 'The site links to an address that redirects. It works, but costs a request each time.', 'Link straight to the final address.'),
  def('internal_nofollow', 'warning', 'Links', 'Internal links marked nofollow', 'nofollow on your own pages stops link value flowing through the site.', 'Remove nofollow from internal links.'),
  def('link_to_http', 'notice', 'Security', 'HTTPS pages linking to HTTP pages', 'Links to http addresses, often leftovers from before HTTPS. A plain link is not mixed content and browsers do not block it.', 'Update the links to https where the target supports it.'),
  def('anchor_empty', 'notice', 'Links', 'Links without anchor text', 'A link with no text or image alt tells nobody where it goes.', 'Add descriptive text or an alt on the linked image.'),
  def('anchor_generic', 'notice', 'Links', 'Links with non-descriptive anchor text', 'Text such as "click here" or "read more" says nothing about the target.', 'Describe the destination in the link text.'),
  def('malformed_link', 'error', 'Links', 'Malformed links', 'The href cannot be read as an address.', 'Correct the href values on these pages.'),
  def('too_many_links', 'notice', 'Links', 'Pages with more than 1,000 links', 'One thousand links is this tool\'s threshold. Google sets no limit on links per page.', 'Check that visitors can still find their way on the page.'),
  def('single_inlink', 'notice', 'Site structure', 'Pages with only one internal link pointing to them', 'One link is this tool\'s threshold, not a search engine rule. A page the site links to only once is easy for visitors and crawlers to miss.', 'Link to important pages from other relevant pages.'),
  def('deep_page', 'notice', 'Site structure', 'Pages more than 3 clicks from the homepage', 'Three clicks is this tool\'s threshold, not a search engine rule. Pages far from the homepage take more steps for visitors and crawlers to reach.', 'Link to important pages from higher up.'),
  def('orphan_in_sitemap', 'notice', 'Site structure', 'Orphan pages (in the sitemap, linked from nowhere)', 'The sitemap lists these pages but no crawled page links to them.', 'Link to them from the site or remove them.'),
  def('not_in_sitemap', 'notice', 'Sitemap', 'Indexable pages missing from the sitemap', 'These pages can be indexed but the sitemap does not list them.', 'Add them to the sitemap.'),

  // URLs
  def('url_underscore', 'notice', 'URLs', 'URLs with underscores', 'Google recommends hyphens over underscores to separate words in URLs. It states no ranking effect.', 'Use hyphens in new URLs. Do not change working URLs only for this.'),
  def('url_long', 'notice', 'URLs', 'URLs longer than 200 characters', 'Two hundred characters is this tool\'s threshold, not a search engine limit. Very long addresses are hard to read and share.', 'Shorten new URLs.'),
  def('url_many_params', 'notice', 'URLs', 'URLs with 3 or more parameters', 'Three parameters is this tool\'s threshold, not a search engine limit. Many parameters often mean the same content is reachable at several addresses.', 'Link to clean URLs and canonicalise filtered views.'),
  def('url_uppercase', 'notice', 'URLs', 'URLs with capital letters', 'URL paths are case sensitive, so mixed case can make one page reachable at two addresses. Lower case is a convention with no stated ranking effect.', 'Use lower case for new URLs and redirect variants.'),

  // Images
  def('img_alt_missing', 'warning', 'Images', 'Images without alt text', 'Alt text describes the image to screen readers and search engines.', 'Add alt text to meaningful images and an empty alt to decorative ones.'),

  // Security
  def('http_page', 'error', 'Security', 'Pages served over insecure HTTP', 'Browsers warn on insecure pages and search engines prefer HTTPS.', 'Serve every page over HTTPS and redirect HTTP.'),
  def('mixed_content', 'error', 'Security', 'HTTPS pages loading insecure resources', 'Browsers block or warn about http resources on https pages.', 'Load every resource over https.'),
  def('http_no_redirect', 'error', 'Security', 'The http address does not redirect to https', 'The insecure version of the site stays reachable and can be indexed as a duplicate.', 'Redirect all http requests to https with a 301.'),
  def('www_not_resolved', 'error', 'Security', 'www and non-www do not lead to the same site', 'Both versions answer separately, or one fails. That splits ranking or loses visitors.', 'Redirect one version to the other with a 301.'),
  def('cert_expiring', 'error', 'Security', 'Security certificate expires within 30 days', 'When the certificate expires, browsers warn visitors away from the site. Thirty days is this tool\'s warning period.', 'Renew the certificate.'),
  def('cert_untrusted', 'error', 'Security', 'Security certificate is not trusted', 'Browsers will warn visitors away.', 'Install a valid certificate for this host name.'),
  def('tls_old', 'error', 'Security', 'Old security protocol in use', 'TLS 1.0 and 1.1 are deprecated and refused by modern browsers. This is a security and access matter. No search engine statement of a search effect was found.', 'Enable TLS 1.2 or newer.'),
  def('hsts_missing', 'notice', 'Security', 'HSTS header not set', 'HSTS tells browsers to always use https for the site. It is a security measure. No search engine statement of a search effect was found.', 'Optional: add a Strict-Transport-Security header.'),

  // Sitemap
  def('sitemap_missing', 'warning', 'Sitemap', 'XML sitemap not found', 'A sitemap tells search engines which pages exist. None was named in robots.txt or found at the usual addresses.', 'Publish /sitemap.xml and name it in robots.txt with a Sitemap: line.'),
  def('sitemap_not_in_robots', 'warning', 'Sitemap', 'Sitemap not named in robots.txt', 'robots.txt is where crawlers look for the sitemap address.', 'Add a Sitemap: line to robots.txt.'),
  def('sitemap_invalid', 'error', 'Sitemap', 'Sitemap file cannot be read', 'The file is not a valid XML sitemap.', 'Regenerate the sitemap.'),
  def('sitemap_too_large', 'error', 'Sitemap', 'Sitemap file is too large', 'One sitemap may hold at most 50,000 URLs and 50 MB.', 'Split it into several files with a sitemap index.'),
  def('sitemap_http_urls', 'warning', 'Sitemap', 'Sitemap lists http URLs for an https site', 'The sitemap should list the final https addresses.', 'Regenerate the sitemap with https URLs.'),

  // Structured data and international
  def('jsonld_invalid', 'error', 'Structured data', 'Structured data that cannot be parsed', 'A JSON-LD block has a syntax error, so search engines ignore it.', 'Fix the JSON syntax.'),
  def('jsonld_missing_fields', 'warning', 'Structured data', 'Structured data missing required properties', 'The item lacks a property Google requires for its rich result, so the result will not show.', 'Add the missing properties named in the detail.'),
  def('jsonld_none', 'notice', 'Structured data', 'Pages without structured data', 'Structured data states plainly what the page is about, for search engines and AI assistants.', 'Add the schema type that fits the page.'),
  def('org_schema_missing', 'warning', 'AI search', 'Homepage has no Organization structured data', 'Organization data tells search engines and AI assistants who the business is.', 'Add Organization (or LocalBusiness) JSON-LD to the homepage.'),
  def('open_graph_missing', 'notice', 'Social', 'Pages without Open Graph tags', 'Shared links show a poor preview on social and messaging apps.', 'Add og:title, og:description and og:image.'),
  def('hreflang_invalid', 'error', 'International', 'Invalid hreflang values', 'The language or region code is not valid, so the tag is ignored.', 'Use ISO 639-1 language and ISO 3166-1 region codes, for example en-MY.'),
  def('hreflang_broken', 'warning', 'International', 'hreflang points to a page that does not work', 'The alternate page redirects or errors. Google does not document this case directly. Our reading is that an alternate that does not load cannot be offered to searchers.', 'Point hreflang at live pages.'),
  def('hreflang_no_return', 'error', 'International', 'hreflang without a return link', 'Each language version must link back, or search engines ignore the pair.', 'Add the matching hreflang on the other page.'),
  def('hreflang_no_self', 'warning', 'International', 'hreflang set without a self reference', 'A page with hreflang tags should also list itself.', 'Add a hreflang entry for the page itself.'),
];

export const ISSUE_BY_ID = new Map(ISSUES.map((i) => [i.id, i]));
const GENERIC_ANCHOR = /^(click here|here|read more|more|learn more|link|this|go|view|view more|see more|details|more info|continue|continue reading)$/i;
const HREFLANG = /^(x-default|[a-z]{2,3}(-[a-z]{4})?(-([a-z]{2}|\d{3}))?)$/i;
const bad = 'status >= 400 or error is not null';
const REFUSED = REFUSED_STATUSES.join(', ');

// Robots directive keys that take a value after a colon, as opposed to a crawler name prefix ("googlebot: noindex").
const VALUED_DIRECTIVE = /^(max-snippet|max-image-preview|max-video-preview|unavailable_after)$/;

/** Whether a robots meta content or X-Robots-Tag value says noindex (or none) to all crawlers or to Googlebot. */
export function robotsNoindex(value: string | null): boolean {
  if (!value) return false;
  let scope: string | null = null;
  for (const raw of value.toLowerCase().split(',')) {
    let part = raw.trim();
    const prefixed = /^([a-z0-9_-]+)\s*:\s*(.*)$/.exec(part);
    if (prefixed && !VALUED_DIRECTIVE.test(prefixed[1])) {
      scope = prefixed[1];
      part = prefixed[2];
    }
    if (scope !== null && scope !== 'googlebot') continue;
    if (part.split(/\s+/).some((t) => t === 'noindex' || t === 'none')) return true;
  }
  return false;
}

/**
 * The site record with defaults for fields older crawl files lack. `untested` names the fields
 * that were missing, so checks that depend on them are reported as not tested rather than failed.
 */
function readSite(store: Store): { site: SiteInfo; untested: Set<string> } | null {
  const raw = store.getMeta<Partial<SiteInfo>>('site');
  if (!raw) return null;
  const untested = new Set<string>();
  if (!raw.llms) untested.add('llms');
  const robots = raw.robots ?? ({} as Partial<SiteInfo['robots']>);
  const site: SiteInfo = {
    ...(raw as SiteInfo),
    robots: { ...(robots as SiteInfo['robots']), found: robots.found ?? false, sitemaps: robots.sitemaps ?? [], unknownLines: robots.unknownLines ?? 0, bots: robots.bots ?? [], cloudflareManaged: robots.cloudflareManaged ?? false, contentSignals: robots.contentSignals ?? [] },
    protection: raw.protection ?? [],
    botProbe: raw.botProbe ?? null,
    sitemaps: raw.sitemaps ?? [],
    sitemapUrlTotal: raw.sitemapUrlTotal ?? 0,
    httpVariant: raw.httpVariant ?? null,
    wwwVariant: raw.wwwVariant ?? null,
    certificate: raw.certificate ?? null,
    // Unknown is not reported as missing.
    hsts: raw.hsts ?? true,
    llms: raw.llms ?? { status: null, found: true },
    stoppedAtLimit: raw.stoppedAtLimit ?? false,
  };
  return { site, untested };
}

export function analyse(store: Store): void {
  const read = readSite(store);
  if (!read) throw new Error('This crawl has no site record. Was it started?');
  const { site } = read;
  const entities = store.hasEntityColumns();
  const db = store.db;
  db.exec('begin');
  db.exec('delete from issues');
  const flagSql = (issue: string, sql: string) => db.prepare(`insert into issues (issue, url_id, detail) ${sql}`).run(...(sql.includes('?') ? [issue] : []));
  const pages = "internal = 1 and kind = 'page' and state = 'done'";
  const html = `${pages} and is_html = 1 and status = 200`;

  // Indexability first: other checks only look at pages that can be indexed.
  db.exec(`update urls set indexable = null, index_reason = null`);
  for (const r of store.all<{ id: number; meta_robots: string | null; x_robots: string | null }>(`select id, meta_robots, x_robots from urls where ${html} and (meta_robots is not null or x_robots is not null)`)) {
    const source = robotsNoindex(r.meta_robots) ? `meta robots: ${r.meta_robots}` : robotsNoindex(r.x_robots) ? `X-Robots-Tag: ${r.x_robots}` : null;
    if (!source) continue;
    store.run("update urls set indexable = 0, index_reason = 'noindex' where id = ?", r.id);
    store.flag('noindex', r.id, source);
  }
  db.exec(`update urls set indexable = 0, index_reason = 'canonical points elsewhere' where ${html} and indexable is null and canonical is not null and rtrim(canonical, '/') != rtrim(url, '/')`);
  db.exec(`update urls set indexable = 1 where ${html} and indexable is null`);
  const ok = `${html} and indexable = 1`;
  // The address typed on the command line redirecting to the homepage is not a link on the site.
  const notSeed = "(source != 'seed' or exists (select 1 from links l where l.to_id = urls.id and l.type = 'a'))";

  const simple: [string, string, string?][] = [
    ['page_5xx', `${pages} and status >= 500`, "'HTTP ' || status"],
    ['page_4xx', `${pages} and status between 400 and 499`, "'HTTP ' || status"],
    ['page_unreachable', `${pages} and error is not null and error not in ('TOO_MANY_REDIRECTS')`, 'error'],
    ['redirect_loop', `internal = 1 and error = 'TOO_MANY_REDIRECTS'`],
    ['redirect_chain', `internal = 1 and ${notSeed} and redirect_chain is not null and json_array_length(redirect_chain) >= 2`, "json_array_length(redirect_chain) || ' redirects, ending at ' || final_url"],
    ['redirect_temporary', `internal = 1 and ${notSeed} and kind = 'page' and status in (302, 303, 307)`, "'HTTP ' || status || ' to ' || final_url"],
    ['robots_blocked', `internal = 1 and robots_blocked = 1`],
    ['canonical_missing', `${html} and canonical is null and indexable = 1`],
    ['canonical_multiple', `${html} and canonical_count > 1`, "canonical_count || ' different canonical URLs'"],
    ['canonicalised', `${html} and index_reason = 'canonical points elsewhere'`, 'canonical'],
    ['meta_refresh', `${html} and meta_refresh is not null`, 'meta_refresh'],
    ['title_missing', `${html} and title is null`],
    ['title_multiple', `${html} and title_count > 1`, "title_count || ' title tags'"],
    ['title_long', `${ok} and length(title) > 60`, "length(title) || ' characters: ' || title"],
    ['title_short', `${ok} and length(title) < 15`, "length(title) || ' characters: ' || title"],
    ['description_missing', `${ok} and description is null`],
    ['description_long', `${ok} and length(description) > 160`, "length(description) || ' characters'"],
    ['description_short', `${ok} and length(description) < 70`, "length(description) || ' characters: ' || description"],
    ['h1_missing', `${ok} and h1_count = 0`],
    ['h1_multiple', `${ok} and h1_count > 1`, "h1_count || ' h1 headings'"],
    ['h1_same_as_title', `${ok} and h1 is not null and lower(h1) = lower(title)`, 'h1'],
    ['low_word_count', `${ok} and word_count < 200`, "word_count || ' words'"],
    ['low_text_ratio', `${ok} and bytes > 0 and text_len * 100.0 / bytes < 10`, "round(text_len * 100.0 / bytes, 1) || '% text'"],
    ['no_semantic_html', `${ok} and semantic_tags = 0`],
    ['lang_missing', `${html} and lang is null`],
    ['charset_missing', `${html} and charset = 0`],
    ['doctype_missing', `${html} and doctype = 0`],
    ['viewport_missing', `${html} and viewport is null`],
    ['viewport_no_width', `${html} and viewport is not null and viewport not like '%width%'`, 'viewport'],
    ['frames', `${html} and frames > 0`],
    ['html_too_large', `${html} and bytes > 2000000`, "round(bytes / 1048576.0, 1) || ' MB'"],
    ['slow_page', `${html} and ms > 3000`, "round(ms / 1000.0, 1) || ' seconds'"],
    ['uncompressed', `${html} and encoding is null and bytes > 2000`, "round(bytes / 1024.0) || ' KB uncompressed'"],
    ['too_many_resources', `${html} and script_count + style_count > 60`, "script_count || ' scripts, ' || style_count || ' stylesheets'"],
    ['malformed_link', `${html} and malformed_links > 0`, "malformed_links || ' links'"],
    ['too_many_links', `${html} and link_count > 1000`, "link_count || ' links'"],
    ['deep_page', `${ok} and depth > 3`, "depth || ' clicks from the homepage'"],
    ['url_long', `${ok} and length(url) > 200`, "length(url) || ' characters'"],
    ['url_many_params', `${pages} and length(url) - length(replace(url, '=', '')) >= 3`],
    ['img_alt_missing', `${html} and img_no_alt > 0`, "img_no_alt || ' images without alt'"],
    ['http_page', `${html} and url like 'http://%'`],
    ['mixed_content', `${html} and url like 'https://%' and insecure is not null`, 'insecure'],
    ['jsonld_invalid', `${html} and jsonld_errors > 0`, "jsonld_errors || ' blocks with errors'"],
    ['long_no_subheadings', `${ok} and word_count >= 800 and h2_count < 2`, "word_count || ' words, ' || h2_count || ' h2 headings'"],
    ['article_schema_missing', `${ok} and is_article = 1 and (jsonld_types is null or (jsonld_types not like '%Article%' and jsonld_types not like '%Posting%' and jsonld_types not like '%Report%'))`],
    ['article_date_missing', `${ok} and is_article = 1 and has_date = 0`],
    ['article_author_missing', `${ok} and is_article = 1 and has_author = 0`],
    ['breadcrumb_missing', `${ok} and depth > 0 and (jsonld_types is null or jsonld_types not like '%BreadcrumbList%')`],
    ['jsonld_missing_fields', `${html} and jsonld_problems is not null`, 'jsonld_problems'],
    ['js_dependent_content', `${html} and rendered = 1 and word_count >= 100 and raw_word_count * 2 < word_count`, "raw_word_count || ' words in the HTML as served, ' || word_count || ' after JavaScript'"],
    ['jsonld_none', `${ok} and jsonld_types is null and jsonld_errors = 0`],
    ['open_graph_missing', `${ok} and open_graph = 0`],
    ['broken_internal_image', `internal = 1 and kind = 'image' and state = 'done' and (${bad})`, "coalesce('HTTP ' || status, error)"],
    ['broken_external_image', `internal = 0 and kind = 'image' and state = 'done' and (${bad}) and coalesce(status, 0) not in (${REFUSED}) and coalesce(error, '') != 'TLS_CHAIN'`, "coalesce('HTTP ' || status, error)"],
    ['broken_internal_resource', `internal = 1 and kind in ('script', 'style') and state = 'done' and (${bad})`, "coalesce('HTTP ' || status, error)"],
    ['resource_uncompressed', `internal = 1 and kind in ('script', 'style') and status = 200 and encoding is null and bytes > 2000`, "round(bytes / 1024.0) || ' KB'"],
    ['resource_uncached', `internal = 1 and kind in ('script', 'style') and status = 200 and (cache_control is null or cache_control like '%no-store%' or cache_control like '%no-cache%')`, "coalesce(cache_control, 'no Cache-Control header')"],
    ['noindex_in_sitemap', `internal = 1 and in_sitemap = 1 and state = 'done' and kind = 'page' and (indexable = 0 or error is not null or status != 200)`, "coalesce(index_reason, 'HTTP ' || status || coalesce(' to ' || final_url, ''), error)"],
    // When the sitemap listed more URLs than were stored, a page missing from the stored part may still be in it.
    ['not_in_sitemap', `${ok} and in_sitemap = 0 and ${site.sitemapUrlTotal > 0 && !site.sitemapCapped ? 1 : 0}`],
  ];
  for (const [issue, where, detail] of simple) {
    // Older crawls left the article columns empty: those checks are reported as not tested.
    if (!entities && issue.startsWith('article_')) continue;
    db.prepare(`insert into issues (issue, url_id, detail) select ?, id, ${detail ?? 'null'} from urls where ${where}`).run(issue);
  }

  // URL shape: the path only. Query strings are not the site's naming, and %XX escapes are not capitals.
  for (const r of store.all<{ id: number; url: string }>(`select id, url from urls where ${ok}`)) {
    let path: string;
    try {
      path = new URL(r.url).pathname;
    } catch {
      continue;
    }
    if (path.includes('_')) store.flag('url_underscore', r.id);
    const bare = path.replace(/%[0-9a-f]{2}/gi, '');
    if (bare !== bare.toLowerCase()) store.flag('url_uppercase', r.id);
  }

  // Language versions that name each other in hreflang are meant to share a layout, and often a translation-less text:
  // they are not duplicates of each other. Keyed "smaller id:larger id".
  const alternates = new Set<string>();
  {
    const idOf = new Map<string, number>();
    for (const r of store.all<{ id: number; url: string; canonical: string | null }>(`select id, url, canonical from urls where ${html}`)) {
      idOf.set(r.url.replace(/\/$/, ''), r.id);
      if (r.canonical && !idOf.has(r.canonical.replace(/\/$/, ''))) idOf.set(r.canonical.replace(/\/$/, ''), r.id);
    }
    for (const h of store.all<{ url_id: number; href: string }>('select url_id, href from hreflang')) {
      const other = idOf.get(h.href.replace(/\/$/, ''));
      if (other !== undefined && other !== h.url_id) alternates.add(h.url_id < other ? `${h.url_id}:${other}` : `${other}:${h.url_id}`);
    }
  }
  const isAlternate = (a: number, b: number) => alternates.has(a < b ? `${a}:${b}` : `${b}:${a}`);

  // Shared values across pages. A page is flagged when it shares the value with at least one page that is not its hreflang alternate.
  const dup = (issue: string, column: string, detail: (n: number, value: string, first: string) => string) => {
    const groups = new Map<string, { id: number; url: string }[]>();
    for (const r of store.all<{ id: number; url: string; v: string }>(`select id, url, ${column} as v from urls where ${ok} and ${column} in (select ${column} from urls where ${ok} and ${column} is not null group by ${column} having count(*) > 1) order by url`)) {
      if (!groups.has(r.v)) groups.set(r.v, []);
      groups.get(r.v)!.push(r);
    }
    for (const [value, members] of groups) {
      for (const m of members) {
        const others = members.filter((o) => o.id !== m.id && !isAlternate(m.id, o.id));
        if (others.length) store.flag(issue, m.id, detail(others.length + 1, value, [m, ...others].map((x) => x.url).sort()[0]));
      }
    }
  };
  dup('title_duplicate', 'title', (n, v) => `${n} pages share this title: ${v.slice(0, 140)}`);
  dup('description_duplicate', 'description', (n, v) => `${n} pages share this description: ${v.slice(0, 140)}`);
  dup('h1_duplicate', 'h1', (n, v) => `${n} pages share this h1: ${v.slice(0, 140)}`);
  dup('content_duplicate', 'content_hash', (n, _v, first) => `${n} pages have this same text. First: ${first}`);

  // Nearly identical text: fingerprints that differ in at most 3 of 64 bits.
  const prints = store.all<{ id: number; url: string; simhash: string; content_hash: string | null }>(`select id, url, simhash, content_hash from urls where ${ok} and simhash is not null and word_count >= 150 order by id limit 4000`).map((r) => ({ ...r, bits: BigInt(`0x${r.simhash}`) }));
  const near = new Map<number, string>();
  for (let i = 0; i < prints.length; i++) {
    for (let j = i + 1; j < prints.length; j++) {
      if (prints[i].content_hash && prints[i].content_hash === prints[j].content_hash) continue;
      if (isAlternate(prints[i].id, prints[j].id)) continue;
      let x = prints[i].bits ^ prints[j].bits;
      let distance = 0;
      while (x && distance <= 3) {
        x &= x - BigInt(1);
        distance += 1;
      }
      if (distance > 3) continue;
      if (!near.has(prints[i].id)) near.set(prints[i].id, prints[j].url);
      if (!near.has(prints[j].id)) near.set(prints[j].id, prints[i].url);
    }
  }
  for (const [id, other] of near) store.flag('content_near_duplicate', id, `nearly the same text as ${other}`);

  // PageSpeed Insights results, when the crawl collected them.
  if (store.one("select 1 from sqlite_master where type = 'table' and name = 'pagespeed'")) {
    for (const r of store.all<{ id: number; performance: number | null; lcp_ms: number | null; cls: number | null; field_verdict: string | null; field_lcp_ms: number | null; field_inp_ms: number | null; field_cls: number | null }>('select u.id, p.* from pagespeed p join urls u on u.url = p.url where p.error is null')) {
      if (r.performance !== null && r.performance < 50) store.flag('speed_poor', r.id, `score ${r.performance} of 100 (mobile lab test)`);
      else if (r.performance !== null && r.performance < 90) store.flag('speed_needs_work', r.id, `score ${r.performance} of 100 (mobile lab test)`);
      if (r.lcp_ms !== null && r.lcp_ms > 4000) store.flag('lcp_slow', r.id, `${(r.lcp_ms / 1000).toFixed(1)} seconds (mobile lab test)`);
      if (r.cls !== null && r.cls > 0.1) store.flag('cls_high', r.id, `CLS ${r.cls} (mobile lab test)`);
      if (r.field_verdict && r.field_verdict !== 'FAST') store.flag('cwv_field_failing', r.id, `real users: ${r.field_verdict.toLowerCase()}; LCP ${r.field_lcp_ms ?? '-'} ms, INP ${r.field_inp_ms ?? '-'} ms, CLS ${r.field_cls ?? '-'}`);
    }
  }

  // Links: one row per (page holding the link, target). Only pages of the audited site hold links that count:
  // an outside page's own links are not this site's problem (older crawls stored some).
  const link = (issue: string, where: string, detail: string) =>
    db.prepare(`insert into issues (issue, url_id, detail) select distinct ?, l.from_id, ${detail} from links l join urls t on t.id = l.to_id join urls f on f.id = l.from_id where f.internal = 1 and f.kind = 'page' and ${where}`).run(issue);
  link('broken_internal_link', `l.type = 'a' and t.internal = 1 and t.state = 'done' and (t.status >= 400 or t.error is not null)`, "'links to ' || t.url || ' (' || coalesce('HTTP ' || t.status, t.error) || ')'");
  link('broken_external_link', `l.type = 'a' and t.internal = 0 and t.state = 'done' and (t.status >= 400 or t.error is not null) and coalesce(t.status, 0) not in (${REFUSED}) and coalesce(t.error, '') not in ('TLS_CHAIN', 'BLOCKED_ADDRESS', 'BLOCKED_PORT')`, "'links to ' || t.url || ' (' || coalesce('HTTP ' || t.status, t.error) || ')'");
  link('external_forbidden', `l.type = 'a' and t.internal = 0 and t.status in (${REFUSED})`, "'links to ' || t.url || ' (HTTP ' || t.status || ')'");
  link('external_tls_chain', `l.type = 'a' and t.internal = 0 and t.state = 'done' and t.error = 'TLS_CHAIN'`, "'links to ' || t.url");
  link('redirect_permanent', `l.type = 'a' and t.internal = 1 and t.status in (301, 308)`, "'links to ' || t.url || ' which redirects to ' || t.final_url");
  link('internal_nofollow', `l.type = 'a' and t.internal = 1 and l.nofollow = 1`, "'nofollow link to ' || t.url");
  link('link_to_http', `l.type = 'a' and f.url like 'https://%' and t.url like 'http://%' and t.internal = 1`, "'links to ' || t.url");
  link('anchor_empty', `l.type = 'a' and t.internal = 1 and l.anchor is null`, "'link to ' || t.url || ' has no text'");
  // A redirect or meta refresh that ends on an outside site refusing the crawler is not known to be broken.
  link('redirect_broken', `l.type in ('redirect', 'refresh') and t.state = 'done' and (t.status >= 400 or t.error is not null) and not (t.internal = 0 and (coalesce(t.status, 0) in (${REFUSED}) or t.error = 'TLS_CHAIN'))`, "'ends at ' || t.url || ' (' || coalesce('HTTP ' || t.status, t.error) || ')'");
  for (const row of store.all<{ from_id: number; anchor: string; url: string }>("select distinct l.from_id, l.anchor, t.url from links l join urls t on t.id = l.to_id join urls f on f.id = l.from_id where f.internal = 1 and f.kind = 'page' and l.type = 'a' and l.anchor is not null and length(l.anchor) < 24")) {
    if (GENERIC_ANCHOR.test(row.anchor.trim())) store.flag('anchor_generic', row.from_id, `"${row.anchor}" links to ${row.url}`);
  }

  // The crawled row for a URL: the exact address first, then the same address with or without a
  // trailing slash. Both lookups use the unique index on url.
  const findUrl = <T>(columns: string, url: string): T | undefined =>
    store.one<T>(`select ${columns} from urls where url = ?`, url) ?? store.one<T>(`select ${columns} from urls where url = ?`, url.endsWith('/') ? url.slice(0, -1) : `${url}/`);

  // Canonical targets.
  for (const row of store.all<{ id: number; canonical: string }>(`select id, canonical from urls where ${html} and canonical is not null and rtrim(canonical, '/') != rtrim(url, '/')`)) {
    let host: string | null = null;
    try {
      host = new URL(row.canonical).hostname;
    } catch {
      store.flag('canonical_broken', row.id, `not a valid URL: ${row.canonical}`);
      continue;
    }
    if (host.replace(/^www\./, '') !== site.host.replace(/^www\./, '')) {
      store.flag('canonical_offsite', row.id, row.canonical);
      continue;
    }
    const t = findUrl<{ status: number | null; error: string | null; state: string }>('status, error, state', row.canonical);
    if (t && t.state === 'done' && t.status !== 200) store.flag('canonical_broken', row.id, `${row.canonical} (${t.status ? `HTTP ${t.status}` : t.error})`);
  }

  // Inlinks and orphans.
  flagSql('single_inlink', `select 'single_inlink', u.id, null from urls u where ${ok.replace(/\b(internal|kind|state|is_html|status|indexable)\b/g, 'u.$1')} and u.depth > 0 and (select count(distinct l.from_id) from links l where l.to_id = u.id and l.type = 'a' and l.from_id != u.id) = 1`);
  flagSql('orphan_in_sitemap', `select 'orphan_in_sitemap', u.id, null from urls u where u.internal = 1 and u.kind = 'page' and u.state = 'done' and u.in_sitemap = 1 and u.status = 200 and not exists (select 1 from links l where l.to_id = u.id and l.type in ('a', 'redirect', 'refresh') and l.from_id != u.id)`);

  // hreflang.
  const hreflangPages = new Map<number, { lang: string; href: string }[]>();
  for (const h of store.all<{ url_id: number; lang: string; href: string }>('select url_id, lang, href from hreflang')) {
    if (!hreflangPages.has(h.url_id)) hreflangPages.set(h.url_id, []);
    hreflangPages.get(h.url_id)!.push(h);
  }
  const trim = (u: string) => u.replace(/\/$/, '');
  for (const [id, tags] of hreflangPages) {
    // Parameter variants and other canonicalised or noindex pages repeat their original's tags: only indexable pages are judged,
    // and a page's canonical counts as itself.
    const me = store.one<{ url: string; canonical: string | null; indexable: number | null; internal: number }>('select url, canonical, indexable, internal from urls where id = ?', id);
    if (!me || me.indexable !== 1 || me.internal !== 1) continue;
    const selves = new Set([trim(me.url), ...(me.canonical ? [trim(me.canonical)] : [])]);
    const isSelf = (href: string) => selves.has(trim(href));
    if (!tags.some((t) => isSelf(t.href))) store.flag('hreflang_no_self', id);
    for (const t of tags) {
      if (!HREFLANG.test(t.lang)) store.flag('hreflang_invalid', id, `hreflang="${t.lang}"`);
      if (isSelf(t.href)) continue;
      const target = findUrl<{ id: number; status: number | null; state: string; error: string | null; internal: number; truncated: number | null }>('id, status, state, error, internal, truncated', t.href);
      if (!target || target.state !== 'done') continue;
      // An alternate on another host (a locale subdomain such as it.example.org) is checked only for whether it works:
      // outside pages are read in their first few KB only, so their hreflang tags are not known. 401/403/429 is a refusal, not a fault.
      if (target.internal !== 1) {
        if ((target.status !== null && target.status >= 400 && !REFUSED_STATUSES.includes(target.status)) || (target.error && target.error !== 'TLS_CHAIN')) store.flag('hreflang_broken', id, `${t.lang}: ${t.href} (${target.status ? `HTTP ${target.status}` : target.error})`);
        continue;
      }
      if (target.status !== 200) store.flag('hreflang_broken', id, `${t.lang}: ${t.href} (${target.status ? `HTTP ${target.status}` : target.error})`);
      // A page cut at the size limit may hold its return link past the cut: not verified.
      else if (target.truncated === 1) continue;
      else if (!(hreflangPages.get(target.id) ?? []).some((b) => isSelf(b.href))) store.flag('hreflang_no_return', id, `${t.href} does not link back`);
    }
  }

  // Site-wide checks (no URL of their own).
  const s = (issue: string, detail: string | null = null) => store.flag(issue, null, detail);
  if (!site.robots.found) s('robots_missing', site.robots.status ? `HTTP ${site.robots.status}` : 'no response');
  if (site.robots.unknownLines > 0) s('robots_invalid_lines', `${site.robots.unknownLines} lines`);
  const robotsText = store.getMeta<string>('robotsText');
  if (robotsText && site.robots.found) {
    const names = new Map(BOTS.map((b) => [b.token.toLowerCase(), b.token]));
    const conflicts = conflictingAgents(parseRobots(robotsText)).map((a) => names.get(a) ?? a);
    if (conflicts.length) s('robots_conflicting_groups', `${conflicts.join(', ')}: one group has Disallow: / and another Allow: /. Merged as the standard says they are allowed; crawlers that read only the first group are blocked.`);
  }
  const blocked = (purposes: string[]) => site.robots.bots.filter((b) => !b.allowed && purposes.includes(b.purpose) && !['Googlebot', 'Bingbot', 'Applebot'].includes(b.token)).map((b) => b.token);
  if (blocked(['search', 'user-fetch']).length) s('ai_search_bots_blocked', blocked(['search', 'user-fetch']).join(', '));
  if (blocked(['training']).length) s('ai_training_bots_blocked', blocked(['training']).join(', '));
  if (site.botProbe) {
    const control = site.botProbe.find((b) => b.purpose === 'control');
    // Only meaningful when a plain browser got through: otherwise the site refuses every unknown client.
    const turnedAway = control?.verdict === 'same' ? site.botProbe.filter((b) => b.purpose !== 'control' && b.purpose !== 'training' && ['blocked', 'challenged', 'different'].includes(b.verdict)) : [];
    if (turnedAway.length) s('ai_bot_firewalled', turnedAway.map((b) => `${b.token}: ${b.verdict}${b.status ? ` (HTTP ${b.status})` : ''}`).join('; '));
  } else if (site.protection.length) s('firewall_untested', site.protection.join(', '));
  if (!read.untested.has('llms') && !site.llms.found) s('llms_missing');
  const goodSitemaps = site.sitemaps.filter((m) => m.status === 200 && m.type !== 'unknown');
  if (goodSitemaps.length === 0) {
    const tried = site.robots.sitemaps.length ? `robots.txt names ${site.robots.sitemaps.length === 1 ? 'a sitemap' : `${site.robots.sitemaps.length} sitemaps`} that could not be read` : `robots.txt names no sitemap. Tried ${(site.sitemapTried ?? [`${new URL(site.home).origin}${SITEMAP_CANDIDATES[0]}`]).map((u) => new URL(u).pathname).join(', ')}`;
    s('sitemap_missing', `${tried}. ${site.sitemaps.map((m) => `${m.url}: ${m.status ? `HTTP ${m.status}` : (m.error ?? 'no response')}`).join('; ')}`);
  }
  else if (site.robots.found && site.robots.sitemaps.length === 0) s('sitemap_not_in_robots');
  for (const m of site.sitemaps) {
    if (m.status === 200 && m.type === 'unknown') s('sitemap_invalid', m.url);
    if (m.urls > 50_000 || m.bytes > 50 * 1024 * 1024) s('sitemap_too_large', `${m.url}: ${m.urls} URLs`);
  }
  if (site.home.startsWith('https://')) {
    const httpInSitemap = store.one<{ n: number }>("select count(*) as n from urls where in_sitemap = 1 and url like 'http://%'")!.n;
    if (httpInSitemap) s('sitemap_http_urls', `${httpInSitemap} URLs`);
    if (site.httpVariant && !site.httpVariant.redirectsToHttps && !site.httpVariant.error) s('http_no_redirect', `${site.httpVariant.url} answered HTTP ${site.httpVariant.status} without redirecting to https`);
    if (site.certificate) {
      if (site.certificate.daysLeft < 30) s('cert_expiring', `${site.certificate.daysLeft} days left (expires ${site.certificate.validTo.slice(0, 10)})`);
      if (!site.certificate.authorized) s('cert_untrusted', site.certificate.error);
      if (site.certificate.protocol && /TLSv1(\.1)?$/.test(site.certificate.protocol)) s('tls_old', site.certificate.protocol);
    }
    if (!site.hsts) s('hsts_missing');
  }
  // Only a registrable domain and its www name are twins. A www name that does not exist in DNS (or points inward) is fine:
  // only one that answers without leading to the site is a split.
  const twin = site.wwwVariant;
  if (twin && !twin.sameSite && wwwTwinApplies(new URL(site.home).hostname) && !['DNS', 'BLOCKED_ADDRESS', 'BLOCKED_PORT'].includes(twin.error ?? '')) {
    s('www_not_resolved', twin.error ? `${twin.url} failed (${twin.error})` : `${twin.url} answers on its own with HTTP ${twin.status} instead of redirecting`);
  }
  // The homepage: the origin root when the crawl started below it, else the page the crawl started on.
  const homeRow = store.one<{ id: number; status: number | null; title: string | null; jsonld_types: string | null; og_site_name: string | null; org_name: string | null; org_same_as: number | null }>('select id, status, title, jsonld_types, og_site_name, org_name, org_same_as from urls where url = ?', site.home);
  const home = site.root
    ? { id: null, status: site.root.status, title: site.root.title, jsonld_types: site.root.jsonLdTypes, og_site_name: site.root.ogSiteName, org_name: site.root.orgName, org_same_as: site.root.orgSameAs }
    : homeRow;
  if (home && home.status === 200) {
    // In an older crawl the Organization columns were never filled, so their absence proves nothing.
    if (entities && home.org_same_as === null) s('org_schema_missing', home.jsonld_types ? `found: ${home.jsonld_types}` : 'no structured data on the homepage');
    else if (entities) {
      if (home.org_same_as === 0) s('org_same_as_missing');
      const name = home.org_name?.toLowerCase();
      if (name && !(home.title ?? '').toLowerCase().includes(name) && !(home.og_site_name ?? '').toLowerCase().includes(name)) s('brand_name_inconsistent', `structured data says "${home.org_name}", title is "${home.title ?? ''}"${home.og_site_name ? `, og:site_name is "${home.og_site_name}"` : ''}`);
    }
    if (!/WebSite/.test(home.jsonld_types ?? '')) s('website_schema_missing');
    const homeLinks = site.root ? site.root.links : store.all<{ url: string; anchor: string | null }>("select t.url, l.anchor from links l join urls t on t.id = l.to_id where l.from_id = ? and l.type = 'a' and t.internal = 1", homeRow!.id);
    const links = homeLinks.map((l) => `${new URL(l.url).pathname} ${l.anchor ?? ''}`.toLowerCase());
    const has = (re: RegExp) => links.some((l) => re.test(l));
    const missing = [has(/about|our-story|who-we-are|company|tentang/) ? null : 'About', has(/contact|get-in-touch|hubungi/) ? null : 'Contact'].filter(Boolean);
    if (missing.length) s('about_contact_missing', `no link found to: ${missing.join(', ')}`);
    if (!has(/privacy|terms|policy|polisi|terma/)) s('policies_missing');
  }

  db.exec('commit');
}

// AI readiness: how much of what AI assistants need is in place. Weights are product choices,
// not ranking factors of any AI product. A site-wide check counts in full when it fails; a
// page check counts by the share of applicable pages that fail it.
// Each page check is divided by the pages it can be flagged on: 'indexable' pages, 'html' pages
// (200 HTML, indexable or not), every 'crawled' internal page, or indexable 'article' pages.
const AI_WEIGHTS: [string, number, 'site' | 'indexable' | 'html' | 'crawled' | 'article'][] = [
  ['ai_search_bots_blocked', 15, 'site'], ['ai_bot_firewalled', 15, 'site'], ['js_dependent_content', 10, 'html'], ['org_schema_missing', 8, 'site'], ['org_same_as_missing', 3, 'site'],
  ['about_contact_missing', 4, 'site'], ['policies_missing', 2, 'site'], ['jsonld_none', 6, 'indexable'], ['jsonld_invalid', 4, 'html'], ['article_schema_missing', 4, 'article'], ['article_date_missing', 4, 'article'],
  ['article_author_missing', 3, 'article'], ['long_no_subheadings', 4, 'indexable'], ['low_word_count', 5, 'indexable'], ['no_semantic_html', 3, 'indexable'], ['title_duplicate', 4, 'indexable'], ['description_missing', 3, 'indexable'],
  ['h1_missing', 3, 'indexable'], ['canonical_missing', 2, 'indexable'], ['sitemap_missing', 4, 'site'], ['http_no_redirect', 2, 'site'], ['page_4xx', 3, 'crawled'], ['broken_internal_link', 3, 'html'],
];
const HOME_CHECKS = new Set(['org_schema_missing', 'org_same_as_missing', 'about_contact_missing', 'policies_missing']);
const ENTITY_CHECKS = new Set(['org_schema_missing', 'org_same_as_missing', 'article_schema_missing', 'article_date_missing', 'article_author_missing']);

export type AiReadiness = { score: number | null; parts: { issue: IssueDef; weight: number; lost: number; affected: string }[]; notTested: string[] };

export type Summary = {
  ai: AiReadiness;
  site: SiteInfo;
  totals: { urls: number; pages: number; html: number; indexable: number; redirects: number; errors4xx: number; errors5xx: number; unreachable: number; blocked: number; notCrawled: number; images: number; resources: number; external: number; externalBroken: number };
  health: { pagesWithoutErrors: number; pct: number | null };
  counts: { issue: IssueDef; urls: number }[];
  bySeverity: Record<Severity, { issues: number; urls: number }>;
  status: { label: string; n: number }[];
  depth: { depth: number; n: number }[];
  avgMs: number | null;
};

export function summarise(store: Store): Summary {
  const { site, untested } = readSite(store)!;
  const n = (sql: string) => store.one<{ n: number }>(`select count(*) as n from urls where ${sql}`)!.n;
  const p = "internal = 1 and kind = 'page'";
  const totals = {
    urls: n('1 = 1'), pages: n(`${p} and state = 'done'`), html: n(`${p} and state = 'done' and is_html = 1 and status = 200`), indexable: n(`${p} and indexable = 1`),
    redirects: n(`${p} and status between 300 and 399`), errors4xx: n(`${p} and status between 400 and 499`), errors5xx: n(`${p} and status >= 500`), unreachable: n(`${p} and error is not null`),
    blocked: n(`${p} and robots_blocked = 1`), notCrawled: n(`${p} and state = 'queued'`), images: n("kind = 'image' and state = 'done'"), resources: n("kind in ('script', 'style') and state = 'done'"),
    external: n("internal = 0 and kind = 'page' and state = 'done'"), externalBroken: n(`internal = 0 and kind = 'page' and state = 'done' and (status >= 400 or error is not null) and coalesce(status, 0) not in (${REFUSED}) and coalesce(error, '') not in ('TLS_CHAIN', 'BLOCKED_ADDRESS', 'BLOCKED_PORT')`),
  };
  const errorIds = ISSUES.filter((i) => i.severity === 'error').map((i) => `'${i.id}'`).join(', ');
  const withErrors = store.one<{ n: number }>(`select count(distinct i.url_id) as n from issues i join urls u on u.id = i.url_id where i.issue in (${errorIds}) and u.internal = 1 and u.kind = 'page'`)!.n;
  const counts = store
    .all<{ issue: string; n: number }>('select issue, count(distinct coalesce(url_id, -1)) as n from issues group by issue')
    .filter((r) => ISSUE_BY_ID.has(r.issue))
    .map((r) => ({ issue: ISSUE_BY_ID.get(r.issue)!, urls: r.n }));
  const order: Record<Severity, number> = { error: 0, warning: 1, notice: 2 };
  counts.sort((a, b) => order[a.issue.severity] - order[b.issue.severity] || b.urls - a.urls);
  const bySeverity: Summary['bySeverity'] = { error: { issues: 0, urls: 0 }, warning: { issues: 0, urls: 0 }, notice: { issues: 0, urls: 0 } };
  for (const c of counts) {
    bySeverity[c.issue.severity].issues += 1;
    bySeverity[c.issue.severity].urls += c.urls;
  }
  const status = store.all<{ label: string; n: number }>(
    `select case when error is not null then 'No response' when status between 200 and 299 then '2xx OK' when status between 300 and 399 then '3xx Redirect' when status between 400 and 499 then '4xx Not found' when status >= 500 then '5xx Server error' else 'Other' end as label, count(*) as n from urls where ${p} and state = 'done' group by label order by label`,
  );
  const depth = store.all<{ depth: number; n: number }>(`select depth, count(*) as n from urls where ${p} and state = 'done' and status = 200 and depth is not null group by depth order by depth`);
  const avg = store.one<{ a: number | null }>(`select avg(ms) as a from urls where ${p} and status = 200 and is_html = 1`)!.a;
  const articles = store.one<{ n: number }>(`select count(*) as n from urls where ${p} and indexable = 1 and is_article = 1`)!.n;
  const anyRendered = Boolean(store.one(`select 1 from urls where rendered = 1 limit 1`));
  const home = site.root ? { status: site.root.status, error: site.root.error } : store.one<{ status: number | null; error: string | null }>('select status, error from urls where url = ?', site.home);
  const homeOk = home?.status === 200;
  const entities = store.hasEntityColumns();
  const ai: AiReadiness = { score: null, parts: [], notTested: [] };
  const notTested = (text: string) => {
    if (!ai.notTested.includes(text)) ai.notTested.push(text);
  };
  let weightSum = 0;
  let lostSum = 0;
  for (const [id, weight, scope] of AI_WEIGHTS) {
    const def = ISSUE_BY_ID.get(id)!;
    if (HOME_CHECKS.has(id) && !homeOk) {
      notTested(`Homepage identity and trust links (the homepage returned ${home?.status ? `HTTP ${home.status}` : (home?.error ?? 'no response')})`);
      continue;
    }
    if (ENTITY_CHECKS.has(id) && !entities) {
      notTested('Organization data and article dates, authors and schema (this crawl was made by an older version: crawl again)');
      continue;
    }
    if (id === 'ai_bot_firewalled' && !site.botProbe) {
      notTested('Whether a firewall blocks AI crawlers (run with --probe-bots)');
      continue;
    }
    if (id === 'js_dependent_content' && !anyRendered) {
      notTested('Whether content needs JavaScript to appear (run with --render)');
      continue;
    }
    const base = { site: 1, article: articles, indexable: totals.indexable, html: totals.html, crawled: totals.pages }[scope];
    if (!base) continue;
    const hit = counts.find((c) => c.issue.id === id)?.urls ?? 0;
    const share = scope === 'site' ? (hit ? 1 : 0) : Math.min(1, hit / base);
    weightSum += weight;
    lostSum += weight * share;
    if (share > 0) ai.parts.push({ issue: def, weight, lost: Math.round(weight * share * 10) / 10, affected: scope === 'site' ? 'whole site' : `${hit} of ${base} ${scope === 'article' ? 'articles' : 'pages'}` });
  }
  if (weightSum && totals.html) ai.score = Math.round(100 * (1 - lostSum / weightSum));
  ai.parts.sort((a, b) => b.lost - a.lost);
  return { ai, site, totals, health: { pagesWithoutErrors: totals.pages - withErrors, pct: totals.pages ? Math.round(((totals.pages - withErrors) / totals.pages) * 100) : null }, counts, bySeverity, status, depth, avgMs: avg === null ? null : Math.round(avg) };
}
