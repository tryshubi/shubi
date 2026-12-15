# shubi

AI visibility and technical SEO audit for any website, from the command line.

`shubi` crawls a whole site and answers three questions:

1. **Can AI assistants read, understand and trust this site?** Crawler access, firewalls that block AI bots, content hidden behind JavaScript, identity, structured data, article signals.
2. **Is the site technically sound for search?** Broken links, redirects, indexability, canonicals, titles, duplicates, hreflang, HTTPS, sitemaps, page speed.
3. **What do AI engines actually do with it?** Evidence, not guesses: which AI crawlers really fetched which pages (server logs verified against the IP ranges OpenAI, Anthropic, Perplexity, Google and Bing publish), which pages Bing's AI answers cite and how they differ from the rest, and which of your passages a question would retrieve.

| Command | What it does |
| --- | --- |
| `shubi <url>` | Full crawl, 115 checks, AI readiness score, HTML report and CSVs |
| `shubi logs <access logs> --audit <folder>` | Which AI crawlers really fetched your pages, verified by IP; pages AI never read; firewall blocks; probable citation clicks |
| `shubi citations <exports> --audit <folder>` | Import Bing AI Performance or Search Console exports; compare cited and uncited pages |
| `shubi ask --audit <folder> "question"` | Which passage of your site an answer engine would retrieve, and where you have no answer |
| `shubi guard <url> --baseline guard.json` | Seconds-fast regression check for CI and cron: fails when AI assistants lose access |
| `shubi fix <folder>` | Ready-to-paste robots.txt, Organization JSON-LD, llms.txt, Cloudflare steps and a checklist |
| `shubi mcp` | MCP server: ask Claude, Cursor or any MCP client about your audits |
| `shubi compare <old> <new>` | What was fixed and what is new between two audits |

The crawl runs 115 checks and writes one HTML report plus CSV files with every affected URL. No account, no page cap. Your audit data stays on your machine (the only exception is the optional PageSpeed Insights route, which sends page URLs to Google).

Built by [Shubi](https://tryshubi.com), an AI visibility agency.

## Quick start

Needs Node.js 22.13 or newer.

```
npx github:tryshubi/shubi https://example.com
```

shubi is not on the npm registry yet. Until it is, run it straight from GitHub as above (the first run builds it, which takes a minute).

The report is saved in `./shubi-audits/example.com-<date>/report.html`. Add `--open` to open it when the crawl finishes.

Install it for regular use:

```
npm install -g github:tryshubi/shubi
shubi https://example.com --for "Client name" --open
```

## What you get

| File | What it is |
| --- | --- |
| `report.html` | The audit: AI readiness score, what holds it back, every issue with its URLs and the fix. One file, prints to PDF |
| `issues.csv` | Every issue with URL, detail and fix. The working list |
| `pages.csv` | Every page: status, indexability, depth, inlinks, title, description, h1, canonical, word count, structured data |
| `links.csv` | Every link: from, to, anchor, nofollow, target status |
| `redirects.csv` | Every redirect and its chain |
| `resources.csv` | Images, scripts, stylesheets and files with status, size and caching |
| `summary.json` | Scores and counts, for your own tooling |
| `crawl.db` | The crawl itself (SQLite). Everything above is rebuilt from it |

## Going deeper

```
shubi https://example.com --render          # audit pages after JavaScript ran (uses your local Chrome)
shubi https://example.com --probe-bots      # ask for the homepage as GPTBot, ClaudeBot, PerplexityBot and others
shubi https://example.com --pagespeed 10    # mobile speed and Core Web Vitals for 10 sample pages
shubi report shubi-audits/example.com-2026-11-29       # rebuild the report without crawling
shubi compare shubi-audits/<older> shubi-audits/<newer> # what was fixed, what is new
shubi checks                                # list every check
shubi --help                                # all options
```

- **`--render`** opens each page in Chrome, Chromium, Brave or Edge and reports content that exists only after JavaScript runs. Most AI crawlers do not run JavaScript, so that content is invisible to them. Set `SHUBI_CHROME` if your browser is in an unusual place.
- **`--probe-bots`** finds the most common hidden cause of a site missing from AI answers: a firewall or CDN that turns AI crawlers away even though robots.txt allows them. It compares the answer each AI crawler name gets with the answer a browser gets. **Only run it on sites you own or have permission to test.** Real crawlers are verified by IP address, so confirm a block in the firewall logs.
- **`--pagespeed`** runs Lighthouse on your machine (downloaded on first use). Put `PAGESPEED_API_KEY=...` in a `.env` or `.env.local` file in the folder you run from (or export it in your shell) to use Google PageSpeed Insights instead, which adds Google's real-visitor data. The key is free: Google Cloud console > enable "PageSpeed Insights API" > Credentials > Create API key.

A crawl stopped with Ctrl+C continues when you run the same command again.

## Which AI crawlers really fetched your pages

Join your server access logs to a saved audit:

    shubi logs /var/log/nginx/access.log* --audit shubi-audits/example.com-2026-11-29

It reads nginx and Apache logs (combined, common, vhost-prefixed), JSON lines from Cloudflare Logpush, Vercel and similar, and `.gz` files of any of them. Logs of several gigabytes are read line by line.

A user agent is only a claim, so each hit from GPTBot, OAI-SearchBot, ChatGPT-User, ClaudeBot, Claude-User, Claude-SearchBot, PerplexityBot, Perplexity-User, Googlebot and Bingbot is checked against the IP ranges its vendor publishes. Inside the ranges it is **verified**; outside, **spoofed**. Crawlers without published ranges are shown as unverified. The lists are kept for a day in `~/.cache/shubi`; `--offline` uses saved copies only.

You get, in the console, in `ai-fetches.csv` and in the report after `shubi report <folder>`:

- verified and spoofed hits per crawler, the pages each one fetched, first and last seen, and the responses it got
- indexable pages no AI search or user crawler fetched in the log window
- AI crawler fetches spent on 404s, redirects, noindex pages and pages whose canonical points elsewhere
- pages a genuine AI crawler was refused (403, 429, 5xx) while the audit crawler got them fine: a firewall blocking AI
- pages fetched for users whose text needs JavaScript (needs a crawl with `--render`)
- visits referred by ChatGPT, Perplexity, Claude, Gemini, Copilot and others, per landing page
- probable citation clicks: an assistant fetched a page for a user and a visitor from that assistant arrived within 10 minutes. This is an inference from timing, not proof

Use `--host <name>` when the log names the site differently, and `--append` to add more logs to an existing ledger. Client IP addresses are used only to verify crawlers while the logs are read; they are never saved. If your server sits behind a CDN, log the real client address (CF-Connecting-IP or X-Forwarded-For), or genuine crawlers will look spoofed.

## Which pages do AI answers cite?

Bing Webmaster Tools shows which of your pages Copilot and other Bing-grounded AI answers cite (AI Performance). Export it and join it to an audit:

    shubi citations AIPageStatsReport.csv AISearchQueriesReport.csv --audit shubi-audits/example.com-2026-12-06

- Accepts the Bing Pages and Grounding queries exports (CSV or Excel), page-to-query exports from community exporter tools, and Google Search Console performance exports (CSV, the downloaded ZIP, or Excel). The Generative AI report export counts AI Overview and AI Mode impressions; add `--as gsc-ai` if its file name does not say so. Column names change between versions, so they are detected and printed.
- Compares cited with uncited indexable pages across every check: for each issue, the share of cited pages with it against the share of uncited pages, with counts. Fewer than 10 pages on a side is reported as too few to compare. This is correlation, not cause.
- Lists cited pages that now have errors (fix these first) and cited URLs the crawl did not find (redirected, removed, unlinked, or on another site).
- Writes `citations.csv`, and adds the results to the report.

## Which passage would an AI engine retrieve?

    shubi ask --audit shubi-audits/example.com-2026-12-06 "How long does delivery to Singapore take?"
    shubi ask --audit shubi-audits/example.com-2026-12-06 --queries questions.txt
    shubi ask --audit shubi-audits/example.com-2026-12-06            # uses imported Bing grounding queries

Splits your indexable pages into passages under their headings, the way answer engines chunk pages, and ranks them for each question with BM25. If Ollama runs locally with an embedding model (`ollama pull nomic-embed-text`), it blends in semantic similarity; nothing extra is needed otherwise. It flags questions with no strong match (content gaps), two of your pages competing for one answer, passages that start with "This" or "It" and make no sense quoted alone, and answers buried in passages over 400 words. With Bing grounding queries imported, it reports how often the page Bing actually cited ranks in the local top 3.

Pages are fetched once (obeying robots.txt, same User-Agent and pace as the crawl) and cached in `crawl.db`; `--refresh` fetches them again. Results go to `ask.md`. This simulates the retrieval step only: real AI engines use their own index and rankers, look at the rest of the web, and differ from each other.

## Keep AI access from breaking: `shubi guard`

A check that takes seconds, for CI and cron. It reads robots.txt, llms.txt and a few key pages (no crawl) and fails when AI assistants lose access to the site.

```
shubi guard https://example.com                                 # PASS / WARN / FAIL table
shubi guard https://example.com --save-baseline guard.json      # remember today's state
shubi guard https://example.com --baseline guard.json           # fail on anything that got worse
shubi guard https://example.com --pages /pricing,/contact --json
```

It checks, for each AI search, answer and training crawler, whether robots.txt allows it. It also reads Cloudflare's managed robots.txt and Content-Signal lines. For the homepage and up to 4 more key pages (from the baseline, `--pages` or the sitemap) it checks the status, final URL, noindex (meta robots and X-Robots-Tag), canonical, structured data types, title and word count. Without a baseline it exits 1 only when something blocks AI assistants outright: an AI search crawler blocked, or the homepage not answering 200 or set to noindex. With `--baseline` it also exits 1 on any regression and prints each one, old → new: a crawler newly blocked, a page that became noindex or stopped answering 2xx, a changed canonical, structured data that disappeared, main text cut by more than half, a missing llms.txt, or a new firewall block. Add `--probe-bots` to compare AI crawler requests with a browser's (only on sites you own or may test).

Daily from cron, on a site you own:

```
17 3 * * * cd /srv/guard && npx --yes shubi guard https://example.com --baseline guard.json > guard.log 2>&1 || mail -s "AI access regression on example.com" you@example.com < guard.log
```

For GitHub Actions (daily and after every production deploy), copy [`examples/github-action-guard.yml`](examples/github-action-guard.yml).

## Ready-to-paste fixes: `shubi fix`

```
shubi fix shubi-audits/example.com-2026-12-01
```

Writes a `fixes/` folder next to the report, built only from what the crawl found. Anything the crawl could not know is marked `TODO`.

| File | When | What it is |
| --- | --- | --- |
| `FIXES.md` | always | The checklist, most important first, with affected URL counts and which file fixes what |
| `robots.txt.suggested` | AI search crawlers blocked, robots.txt missing, sitemap not named | Your robots.txt with AI search and answer crawlers let in. Every change is commented. Blocking training crawlers is left to you as a commented choice |
| `organization.jsonld` | Organization data missing or incomplete | Organization or LocalBusiness JSON-LD with name, url, logo and the social profiles the site links to |
| `llms.txt` | the site has none | llms.txt per llmstxt.org, sections by top-level path, up to 200 indexable pages |
| `cloudflare.md` | Cloudflare in front of the site | Dashboard steps to let AI crawlers through |

## Use it from Claude, Cursor and other AI assistants (MCP)

`shubi mcp` runs a [Model Context Protocol](https://modelcontextprotocol.io) server, so an AI assistant can read your saved audits and run new ones. It answers questions like "what are the worst problems on example.com?", "which pages have duplicate titles?" or "what did we fix since last month?" from the audit data on your machine.

```
claude mcp add shubi -- npx -y shubi mcp --dir /path/to/shubi-audits
```

Claude Desktop (`claude_desktop_config.json`) and Cursor (`.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "shubi": { "command": "npx", "args": ["-y", "shubi", "mcp", "--dir", "/path/to/shubi-audits"] }
  }
}
```

`--dir` is the folder that holds your audits (default `./shubi-audits`). Use an absolute path: desktop apps do not start the server in your project folder.

| Tool | What it does |
| --- | --- |
| `list_audits` | Saved audits with date, pages, AI readiness score and health |
| `audit_summary` | Scores, what costs AI readiness points, top issues |
| `list_issues` | Issue types with counts, why they matter and the fix. Filter by severity or group |
| `pages_with_issue` | The URLs behind one issue, with what was found on each |
| `page_details` | Everything stored for one URL, including inlinks and its issues |
| `ai_access` | robots.txt verdict per AI crawler, firewall or CDN, probe results, llms.txt |
| `compare_audits` | Fixed and new issues between two audits |
| `query_sql` | One read-only SELECT on the crawl database (500 rows at most) |
| `run_audit` | Crawl a site now (default 200 pages, at most 2000; optional `render`) |

Everything except `run_audit` only reads. `run_audit` obeys robots.txt, refuses private network addresses and cannot ignore robots.txt or probe firewalls. Use the CLI for those.

## Use the results in Python

Every audit is plain CSV plus one SQLite file, so it loads straight into pandas. No extra package needed.

```python
import sqlite3
import pandas as pd

audit = "shubi-audits/example.com-2026-11-29"

pages = pd.read_csv(f"{audit}/pages.csv")
issues = pd.read_csv(f"{audit}/issues.csv")

# Thin indexable pages, shallowest first
print(pages[(pages.indexable == 1) & (pages.word_count < 200)].sort_values("depth")[["url", "word_count", "inlinks"]])

# Issue counts by severity
print(issues.groupby(["severity", "issue"]).size().sort_values(ascending=False))

# Or query the crawl itself: the pages with the most internal links pointing to them
db = sqlite3.connect(f"{audit}/crawl.db")
print(pd.read_sql("""
    select t.url, count(distinct l.from_id) as inlinks
    from links l join urls t on t.id = l.to_id
    where l.type = 'a' and t.internal = 1
    group by t.url order by inlinks desc limit 20
""", db))
```

Tables in `crawl.db`: `urls` (one row per URL with everything read from it), `links`, `hreflang`, `issues`, `meta`, and `pagespeed` when `--pagespeed` was used.

## The AI readiness score

A number from 0 to 100 for how much of what AI assistants need is in place. The report lists exactly which checks cost points and where.

What it is not: it does **not** tell you whether ChatGPT, Gemini or Perplexity actually mention or recommend the brand. That can only be measured by asking them. The weights are choices made by this tool, not ranking factors of any AI product, and a high score does not guarantee visibility.

Two parts are only scored when you ask for them: firewall blocks (`--probe-bots`) and JavaScript-only content (`--render`). Without those flags the report says they were not tested.

## How it behaves on a site

- Identifies itself as `shubi` in the User-Agent. `--user-agent` changes that.
- Obeys robots.txt. `--ignore-robots` is for sites you own or may test.
- Sends only GET requests, keeps no cookies and never submits forms.
- Refuses private and internal network addresses. `--allow-private` lifts that for localhost and staging servers.
- Default pace is about 6 requests a second. Use `--delay 300` or more on a small or shared server.
- Stops at `--max-pages` (default 2000) and says so in the report.

## Limits

- No backlink, keyword ranking or traffic data. Those need other sources.
- Structured data is checked for syntax and for the required properties of 14 common types, not against every rule in Google's documentation.
- Response times are single measurements from your machine. Use `--pagespeed` for speed.
- Without `--render`, pages are read as served.
- `shubi ask` is a simulation of the retrieval step with BM25 (plus local embeddings when Ollama runs). Real AI engines use their own indexes and rankers.
- `shubi citations` shows correlation, not cause. Small samples are labelled as such.

## Development

```
git clone https://github.com/tryshubi/shubi.git && cd shubi
npm install
npm run dev -- https://example.com     # run from source (needs Node 22.18+ for type stripping)
npm test
npm run build
```

Code map: `src/crawl.ts` (crawl and site probes), `src/extract.ts` (what is read from a page), `src/issues.ts` (check catalogue, analysis, scoring), `src/report.ts` (report and exports), `src/net/` (the fetcher and its address checks). To add a check, add a `def(...)` line to `ISSUES` and one rule in `analyse()`; `shubi report <folder>` re-runs it on a saved crawl.

## License

shubi is open source by [Shubi](https://tryshubi.com), licensed under the [GNU AGPL-3.0](LICENSE) with additional attribution terms in [NOTICE](NOTICE).

In plain words:

- **Use it freely**, for your own sites and for paid client work. Reports you hand to clients are yours; they keep the small "Made with shubi" credit.
- **Change it and share it**, as long as your version stays under the same license, keeps Shubi's credits (terminal banner line, report footer, generator tags, NOTICE), says it is based on shubi, and offers its source to its users, including when you run it as a hosted service.
- **Don't rebrand it as your own.** A fork needs a different name and a "Based on shubi by Shubi" line. See [TRADEMARKS.md](TRADEMARKS.md).
- **Need it without these terms**, for example inside a closed product? Commercial licenses are available from [Shubi](https://tryshubi.com).

AI coding assistants working in this repository follow [AGENTS.md](AGENTS.md).
