# Site Sweeper 🧹

[![CI](https://github.com/666yunoGASAI/site-sweeper/actions/workflows/ci.yml/badge.svg)](https://github.com/666yunoGASAI/site-sweeper/actions/workflows/ci.yml)
[![Weekly sweep](https://github.com/666yunoGASAI/site-sweeper/actions/workflows/sweep.yml/badge.svg)](https://github.com/666yunoGASAI/site-sweeper/actions/workflows/sweep.yml)

**Give it a website. It opens every page in a real browser and tells you what's broken: dead links, crashing scripts, missing files, accessibility failures, slow and heavy pages.**

Three ways to run it:

- **On the web:** paste a link at **[site-sweeper.vercel.app](https://site-sweeper.vercel.app)** and watch it sweep. Up to 10 pages, no sign-up.
- **From the command line:** whole sites, any size, including sites on your own machine.
- **Every Monday:** a GitHub Action sweeps my own projects and reports what changed since last week.

![The web version, after a sweep](docs/web-results.png)

---

## What it checks

| Category | Rule | Severity |
|---|---|---|
| Links | **Broken link**: a link that answers 4xx (serious), 5xx (critical), or nothing at all | serious / critical |
| Links | **Site didn't load**: the start page itself failed | critical |
| Errors | **Script crashed**: an uncaught JavaScript exception | critical |
| Errors | **Console error**: something logged an error while the page loaded | serious |
| Errors | **File failed to load**: a missing image, script or stylesheet | serious |
| Accessibility | Every **axe-core** WCAG 2.1 A/AA failure, with axe's own severity | as axe rates it |
| Performance | **Slow page**: over the limit (default 3 s; twice the limit is serious) | moderate / serious |
| Performance | **Heavy page**: downloads more than the limit (default 2.5 MB) | moderate |
| Basics | **No meta description**, **not exactly one h1** | minor |

### Crawling like a good citizen

- **Respects robots.txt**: user-agent groups, `Allow`/`Disallow`, `*` and `$`, longest rule wins. Forbidden pages are never even requested.
- **Same site only**: other sites' links are listed, and checked if you ask (`--check-external`), but never crawled.
- **One URL per page**: drops `#anchors` and tracking parameters (`utm_*`, `fbclid`…), sorts the query, and spots redirects to pages it has already seen.
- **Single-page apps**: `#/routes` count as pages (my projects use hash routing), anchors don't.
- **Can't be trapped**: page and depth limits stop endless pages like a calendar where every month links to the next.
- **Checks files without opening them**: a PDF link is a HEAD request, not a browser tab.

## The web version: a public crawler that can't be turned against anyone

A box where anyone can paste any address, and a server-side browser that goes there, is a classic attack target (**SSRF**, server-side request forgery). Someone pastes `http://169.254.169.254/latest/meta-data/`, the cloud's internal credentials address, or a link to their own page that *redirects* there, and the report shows them whatever the browser found.

So in the web version **every connection the browser makes goes through a guard proxy** (`src/guard-proxy.ts`). Page loads, redirects, images, scripts, frames, `fetch()`, WebSockets, beacons, robots.txt and link checks all pass through it. For each one it:

1. **Resolves the name itself and checks every address** against the private, internal and reserved ranges, IPv4 and IPv6 (including IPv4 hidden inside IPv6: `::ffff:127.0.0.1`, NAT64, 6to4).
2. **Only allows the web ports**, 80 and 443.
3. **Connects to the exact address it checked.** The browser never looks names up on its own, so a DNS answer that changes between the check and the connection (DNS rebinding) gets nowhere.

Checking the typed address alone wouldn't be enough: the dangerous cases are redirects, page scripts and alternative spellings like `http://2130706433/`, which is `127.0.0.1` written as one number.

| Guard | How it works |
|---|---|
| Private networks | Refused at the proxy, by resolved address |
| Rate limit | 5 sweeps per visitor per hour; shared across servers when Upstash Redis is connected, per server otherwise |
| Time and size | 10 pages, 3 clicks deep, a 35-second budget and a hard stop at 50 seconds, inside Vercel's 60-second limit |
| Load | At most 2 sweeps at once per server; a third visitor is told to try again in a minute |
| Good manners | Obeys robots.txt; never fills in forms or clicks buttons |
| Privacy | Sweeps aren't stored: results stay in the visitor's tab until they download them |

![Refusing the cloud metadata address](docs/web-refused-mobile.png)

### Attacking my own guard

`tests/fixture/attack.ts` is an attacker's website plus a "secret" server standing in for a private network. The attacker site tries 14 ways to make the browser reach the secret server: a redirect, meta refresh, script navigation, image, iframe, stylesheet, prefetch, `fetch()`, a beacon, a WebSocket, a robots.txt redirect, a file link that redirects, and the same address spelled as `localhost`, `[::1]`, a decimal number and a hostname that resolves to it.

```
guarded sweep:               secret server received 0 requests
unguarded control sweep:     secret server received 16 requests
```

The control sweep matters: it proves the attack page really does reach the secret server when the guard is off, so the 0 means something. Other tests cover DNS rebinding (a name that resolves to an allowed address, then a private one), refused and allowed HTTPS tunnels, and that **going through the guard changes nothing about the results**: the planted-problems site still scores 100% recall and 100% precision through the proxy.

## Testing the tester

A sweeper that misses problems is useless. **One that cries wolf is worse**: people learn to ignore it. So the test suite measures both.

The fixture site (`tests/fixture/site.ts`) is a small website with **13 planted problems** and an **answer key**. It also has traps for a naive crawler: the endless calendar, a redirect to a page already seen, `?utm_source=` links, mailto and tel links, an anchor link, a page robots.txt forbids, and a single-page app with hash routes. The integration tests sweep it and score the result:

```
recall 100% · precision 100%
```

- **Recall**: every planted problem found, on the right page, at the right severity.
- **Precision**: nothing reported that isn't on the answer key. The clean pages stay clean.

| Layer | Tool | Count | What it proves |
|---|---|---|---|
| Unit | Vitest | 218 | URL rules, robots.txt, every check at its exact boundary, the diff, all three report formats, every command-line option; every private address range at its edges; the rate limiter; the web service's refusals, streaming and failure modes; the browser's streaming client |
| Property-based | fast-check | 2 properties | Normalising a URL twice never changes it; an IPv4 address hidden in IPv6 gets the same verdict as the IPv4 address |
| Integration | Vitest + Playwright | 27 | Real sweeps of the fixture scored against the answer key, the traps and limits, the command line end to end, and the attack on the guard |
| End to end | Playwright | 22 tests, desktop and mobile | The web page against the production build: a real sweep, filters, downloads, every refusal, rate limits, a sweep that runs out of time, a dropped connection, the keyboard, and the page under Vercel's real security headers |
| Dogfooding | axe-core | 3 | **The HTML report and the web page pass Site Sweeper's own accessibility check**, before, during and after a sweep |
| Mutation testing | Stryker | 1,169 mutants | **96.3%** caught on the logic (the browser crawl and the guard proxy are covered by the integration tests) |

## What the testing actually found

1. **Every missing file would have been reported twice.** Chromium also logs "Failed to load resource" to the console for each failed image or script, so it showed up as both a failed request and a console error. Now it's one issue.
2. **A missing page title, twice.** The basics check and axe's `document-title` rule both caught it. The duplicate rule is gone, and axe reports it.
3. **"Clean pages" counted 404 pages.** An error page's problem is filed on the pages linking to it, so the error page itself looked spotless. The headline then said "13 issues on 11 pages" when they were on 9.
4. **A test that "proved" a down site was handled was really testing Chromium's port blocklist.** Port 9 is on Chromium's unsafe-ports list, so the error was "unsafe port", not "connection refused". The test now finds a genuinely free port.
5. **My first command-line test froze its own fixture server**: `spawnSync` blocks the event loop the server runs on. The crawl timed out, and the sweeper correctly reported the site as down.
6. **Mutation testing found the gaps**: rule IDs never asserted, the report's pages table never checked, robots.txt comments and odd spacing never tested, and status 400 sitting on an untested boundary. 81.9% → 95.5%.

Building the web version found more:

7. **The serverless Chromium build switches off the browser's same-origin security by default** (`--disable-web-security`). For a QA tool that would hide real CORS bugs on the sites being swept. Those flags are stripped, and a test fails if they come back.
8. **A redirect to a private address was blamed on the site.** The report said "answers 403", when it was the guard refusing. It now says the link leads to a private address.
9. **A page that meta-refreshed to a blocked address got accessibility issues for the guard's own block page.** The block page is now a valid page, and the test asserts the redirecting pages stay clean.
10. **The rate limiter forgot blocked visitors first.** When memory filled up, it dropped the least recently *allowed* visitor, so someone at their limit was the first to get a fresh one.
11. **Mutation testing found holes in the address check**, including one real one: an address in the reserved `::/8` IPv6 block with a public-looking tail (`::1:808:808`) was treated as public. Mutation testing also showed that no test used `ffff` or `ff9b` in the middle of a public IPv6 address, or NAT64 addresses with non-zero middle groups. My first guess was that the mutation tool was miscounting; it wasn't.

## Use it

Requires **Node.js 22+**.

```bash
npm install
npx playwright install chromium

npm run sweep -- https://bracket-lord.vercel.app
npm run sweep -- --config sweeper.config.json   # several sites, one folder each
```

```
Site Sweeper · http://localhost:4180/
13 issues on 9 pages (3 critical, 6 serious, 2 moderate, 2 minor), 22 pages swept.
Since the last sweep: 1 new, 0 fixed, 12 unchanged.
  critical /                 Broken link: Link to /shop answers with a server error (500).
  critical /events           Script crashed: Cannot read properties of undefined (reading 'render')
  critical /gallery          Accessibility: Images must have alternative text (1 element, rule image-alt).
  …
Report: sweep-report/report.html
```

| Option | Default | |
|---|---|---|
| `--out <dir>` | `sweep-report` | Where `report.html` and `report.json` go. The JSON is what the next sweep compares against |
| `--max-pages <n>` | 50 | |
| `--max-depth <n>` | 5 | Clicks from the start page |
| `--concurrency <n>` | 3 | Pages open at once |
| `--slow-ms <ms>` | 3000 | |
| `--heavy-kb <kb>` | 2500 | |
| `--check-external` | off | Also check links to other sites |
| `--no-hash-routes` | | Treat `#/x` as an anchor |
| `--ignore-robots` | | Only on your own sites |
| `--fail-on <severity>` | `critical` | Exit 1 if any issue is at least this bad; `none` never fails |

**Exit codes:** `0` nothing at or above `--fail-on` · `1` there is · `2` couldn't run (bad option, crash). That makes it usable as a CI gate.

### The web version, locally

```bash
npm run dev            # http://localhost:5173, with /api/sweep served by the same code as on Vercel
npm run fixture        # optional: the planted-problems site on http://localhost:4321
```

Locally the guard still refuses `localhost`. To sweep the fixture from the web page, trust exactly its address and port:

```powershell
$env:SWEEPER_TRUSTED = "127.0.0.1:4321,::1:4321"; npm run dev
```

### Deploy the web version to Vercel

1. On [vercel.com/new](https://vercel.com/new), import the `site-sweeper` repository. `vercel.json` already sets the build, the output folder, the 60-second function limit and the security headers, so leave the settings as they are and press **Deploy**.
2. Optional, recommended: in the project's **Storage** tab, add an **Upstash Redis** database. Vercel adds its connection variables for you, and the rate limit is then shared across all servers instead of counted per server.

The function uses `@sparticuz/chromium`, a Chromium build small enough for serverless functions. Locally and in CI, the normal Playwright Chromium is used.

### Every Monday

`.github/workflows/sweep.yml` sweeps every site in `sweeper.config.json` at 9:13 AM Manila time. It restores last week's results so the report can say what's **new** and what's **fixed**, writes a summary on the workflow run page, and uploads the HTML report. A critical issue fails the run, and GitHub emails me.

## Project structure

```
src/
  url.ts          # normalising links, same-site, files, labels
  robots.ts       # robots.txt parsing and matching
  crawler.ts      # Playwright: open pages, record errors, follow links, check the rest
  checks.ts       # what counts as a problem, and how bad
  report.ts       # summary, diff, HTML / Markdown / text reports
  cli.ts          # options, config files, exit codes
  guard.ts        # which addresses are private; vetting what a visitor typed
  guard-proxy.ts  # the one door every browser request in the web version goes through
  limit.ts        # sweeps per visitor per hour (memory or Upstash Redis)
  service.ts      # the web version: refusals, streaming progress, time limits
api/sweep.ts      # the Vercel function
web/              # the web page (React)
tests/
  fixture/site.ts    # the website with planted problems, and its answer key
  fixture/attack.ts  # the attacker site and the secret server
  integration/       # real sweeps scored for precision and recall; the attack on the guard
  unit/              # everything else
  e2e/               # the web page, desktop and mobile
.github/workflows/
  ci.yml        # typecheck, tests, end to end, mutation testing
  sweep.yml     # the weekly sweep of my own sites
```

### Known limits

- **The browser runs without its sandbox on Vercel**, as every serverless Chromium does. A website exploiting an unpatched Chromium bug could reach the function itself. The function holds no secrets beyond the optional Redis token, and every outgoing connection still goes through the guard.
- **Without Redis, the rate limit is per server**, so a determined visitor hitting several servers gets more than 5 sweeps.
- **The web version can't sweep sites on a private network or a non-standard port.** That's on purpose; use the command line.

---

Built by **Akinon** · QA automation showcase
