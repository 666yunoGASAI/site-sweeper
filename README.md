# Site Sweeper 🧹

[![CI](https://github.com/666yunoGASAI/site-sweeper/actions/workflows/ci.yml/badge.svg)](https://github.com/666yunoGASAI/site-sweeper/actions/workflows/ci.yml)
[![Weekly sweep](https://github.com/666yunoGASAI/site-sweeper/actions/workflows/sweep.yml/badge.svg)](https://github.com/666yunoGASAI/site-sweeper/actions/workflows/sweep.yml)

**Give it a website. It opens every page in a real browser and tells you what's broken: dead links, crashing scripts, missing files, accessibility failures, slow and heavy pages. Every Monday it sweeps my own projects and tells me what changed since last week.**

![The HTML report](docs/report.png)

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
| Unit | Vitest | 52 | URL rules, robots.txt (messy files included), every check at its exact boundary, the diff, all three report formats, every command-line option and error |
| Property-based | fast-check | 1 property | Normalising a URL twice never changes it (otherwise one page could be crawled as two) |
| Snapshot | Vitest | 2 | The HTML report and the GitHub summary, character for character |
| Integration | Vitest + Playwright | 14 | Real sweeps of the fixture: the answer key, robots.txt, the traps, page and depth limits, a site that's down, the command line's exit codes and the job summary |
| Dogfooding | axe-core | 1 | **The report passes its own accessibility check**, and its filters work |
| Mutation testing | Stryker | 531 mutants | **95.5%** caught on the logic (the browser crawl is covered by the integration tests) |

## What the testing actually found

1. **Every missing file would have been reported twice.** Chromium also logs "Failed to load resource" to the console for each failed image or script, so it showed up as both a failed request and a console error. Now it's one issue.
2. **A missing page title, twice.** The basics check and axe's `document-title` rule both caught it. The duplicate rule is gone, and axe reports it.
3. **"Clean pages" counted 404 pages.** An error page's problem is filed on the pages linking to it, so the error page itself looked spotless. The headline then said "13 issues on 11 pages" when they were on 9.
4. **A test that "proved" a down site was handled was really testing Chromium's port blocklist.** Port 9 is on Chromium's unsafe-ports list, so the error was "unsafe port", not "connection refused". The test now finds a genuinely free port.
5. **My first command-line test froze its own fixture server**: `spawnSync` blocks the event loop the server runs on. The crawl timed out, and the sweeper correctly reported the site as down.
6. **Mutation testing found the gaps**: rule IDs never asserted, the report's pages table never checked, robots.txt comments and odd spacing never tested, and status 400 sitting on an untested boundary. 81.9% → 95.5%.

## Use it

Requires **Node.js 20+**.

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

### Every Monday

`.github/workflows/sweep.yml` sweeps every site in `sweeper.config.json` at 9:13 AM Manila time. It restores last week's results so the report can say what's **new** and what's **fixed**, writes a summary on the workflow run page, and uploads the HTML report. A critical issue fails the run, and GitHub emails me.

## Project structure

```
src/
  url.ts        # normalising links, same-site, files, labels
  robots.ts     # robots.txt parsing and matching
  crawler.ts    # Playwright: open pages, record errors, follow links, check the rest
  checks.ts     # what counts as a problem, and how bad
  report.ts     # summary, diff, HTML / Markdown / text reports
  cli.ts        # options, config files, exit codes
tests/
  fixture/site.ts        # the website with planted problems, and its answer key
  integration/           # real sweeps, scored for precision and recall
  unit/                  # everything else
.github/workflows/
  ci.yml        # typecheck, tests, mutation testing
  sweep.yml     # the weekly sweep of my own sites
```

---

Built by **Akinon** · QA automation showcase
