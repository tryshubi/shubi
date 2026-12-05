// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Shubi (https://tryshubi.com). Part of shubi: https://github.com/tryshubi/shubi
// Keep this notice and the attributions listed in NOTICE (AGPL-3.0 section 7 terms).
// Registry of crawler user-agent tokens checked against robots.txt.
//
// Purposes are kept apart because they are different things:
// - search: builds an index used to find and cite pages in answers
// - user-fetch: fetches a page because a person asked the assistant about it
// - training: collects data that may be used to train models
//
// A robots.txt rule is a request to a crawler. Allowing a bot is not proof that
// the vendor indexes, cites or trains on the site, and this registry makes no
// such claim. Bot names and policies change: each entry carries the vendor page
// it came from, and the registry has a version so reports can state which list
// was used. Review the sources before each release.

export const BOT_REGISTRY_VERSION = '2026-11-13';

export type BotPurpose = 'search' | 'user-fetch' | 'training';

export type Bot = {
  /** Token matched in robots.txt User-agent lines. */
  token: string;
  vendor: string;
  purpose: BotPurpose;
  /** Vendor documentation describing this crawler. */
  source: string;
  /**
   * Full user-agent string, for the opt-in access probe only. Set for AI crawlers.
   * Search engine crawlers are left out: firewalls verify them by IP address, so a
   * probe under their name is refused on most sites and would say nothing.
   */
  probeUserAgent?: string;
};

const ua = (product: string, contact: string) => `Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ${product}; +${contact})`;

export const BOTS: Bot[] = [
  { token: 'Googlebot', vendor: 'Google', purpose: 'search', source: 'https://developers.google.com/search/docs/crawling-indexing/google-common-crawlers' },
  { token: 'Bingbot', vendor: 'Microsoft', purpose: 'search', source: 'https://www.bing.com/webmasters/help/which-crawlers-does-bing-use-8c184ec0' },
  { token: 'OAI-SearchBot', vendor: 'OpenAI', purpose: 'search', source: 'https://platform.openai.com/docs/bots', probeUserAgent: ua('OAI-SearchBot/1.0', 'https://openai.com/searchbot') },
  { token: 'ChatGPT-User', vendor: 'OpenAI', purpose: 'user-fetch', source: 'https://platform.openai.com/docs/bots', probeUserAgent: ua('ChatGPT-User/1.0', 'https://openai.com/bot') },
  { token: 'Claude-SearchBot', vendor: 'Anthropic', purpose: 'search', source: 'https://support.claude.com/en/articles/8896518', probeUserAgent: ua('Claude-SearchBot/1.0', 'https://www.anthropic.com') },
  { token: 'Claude-User', vendor: 'Anthropic', purpose: 'user-fetch', source: 'https://support.claude.com/en/articles/8896518', probeUserAgent: ua('Claude-User/1.0', 'https://www.anthropic.com') },
  { token: 'PerplexityBot', vendor: 'Perplexity', purpose: 'search', source: 'https://docs.perplexity.ai/guides/bots', probeUserAgent: ua('PerplexityBot/1.0', 'https://perplexity.ai/perplexitybot') },
  { token: 'Perplexity-User', vendor: 'Perplexity', purpose: 'user-fetch', source: 'https://docs.perplexity.ai/guides/bots', probeUserAgent: ua('Perplexity-User/1.0', 'https://perplexity.ai/perplexity-user') },
  { token: 'Applebot', vendor: 'Apple', purpose: 'search', source: 'https://support.apple.com/en-us/119829' },
  { token: 'GPTBot', vendor: 'OpenAI', purpose: 'training', source: 'https://platform.openai.com/docs/bots', probeUserAgent: ua('GPTBot/1.2', 'https://openai.com/gptbot') },
  { token: 'ClaudeBot', vendor: 'Anthropic', purpose: 'training', source: 'https://support.claude.com/en/articles/8896518', probeUserAgent: ua('ClaudeBot/1.0', 'claudebot@anthropic.com') },
  { token: 'Google-Extended', vendor: 'Google', purpose: 'training', source: 'https://developers.google.com/search/docs/crawling-indexing/google-common-crawlers' },
  { token: 'Applebot-Extended', vendor: 'Apple', purpose: 'training', source: 'https://support.apple.com/en-us/119829' },
  { token: 'CCBot', vendor: 'Common Crawl', purpose: 'training', source: 'https://commoncrawl.org/ccbot' },
  { token: 'meta-externalagent', vendor: 'Meta', purpose: 'training', source: 'https://developers.facebook.com/docs/sharing/webmasters/web-crawlers' },
];

export const answerBots = BOTS.filter((b) => b.purpose !== 'training');
export const trainingBots = BOTS.filter((b) => b.purpose === 'training');

/** Crawlers the opt-in access probe imitates. */
export const probeBots = BOTS.filter((b) => b.probeUserAgent !== undefined);

/** A desktop browser, as the control: if this is refused too, the site refuses unknown clients, not AI crawlers. */
export const BROWSER_CONTROL_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
