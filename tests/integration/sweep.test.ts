/**
 * Testing the tester: sweep a fixture site with known, planted problems and score the
 * sweeper against the answer key. Recall: did it find every planted problem?
 * Precision: did it report anything that isn't a real problem?
 */
import AxeBuilder from '@axe-core/playwright';
import { spawn } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sweep } from '../../src/crawler.js';
import { renderHtml } from '../../src/report.js';
import { DEFAULTS, type SweepOptions, type SweepResult } from '../../src/types.js';
import { answerKey, startFixture, type Fixture } from '../fixture/site.js';

let fixture: Fixture;
let browser: Browser;
let main: SweepResult;

const options = (over: Partial<SweepOptions> = {}): SweepOptions => ({ ...DEFAULTS, url: fixture.url, slowMs: 1000, heavyBytes: 300_000, maxPages: 30, maxDepth: 4, ...over });
const path_ = (url: string) => {
  const u = new URL(url);
  return `${u.pathname}${u.search}${u.hash}`;
};
const found = (r: SweepResult) => r.issues.map((i) => `${i.rule} | ${path_(i.page)} | ${i.target ?? ''} | ${i.severity}`).sort();
const expected = (withExternal: boolean) => answerKey(fixture, withExternal).map((e) => `${e.rule} | ${e.page} | ${e.target ?? ''} | ${e.severity}`).sort();

/** Precision and recall, printed so a CI log shows the score, not just pass/fail. */
function score(r: SweepResult, withExternal: boolean) {
  const got = new Set(found(r));
  const want = new Set(expected(withExternal));
  const hits = [...want].filter((x) => got.has(x)).length;
  const result = { recall: hits / want.size, precision: got.size ? hits / got.size : 1, missed: [...want].filter((x) => !got.has(x)), extra: [...got].filter((x) => !want.has(x)) };
  console.log(`recall ${(result.recall * 100).toFixed(0)}% · precision ${(result.precision * 100).toFixed(0)}%`);
  return result;
}

beforeAll(async () => {
  fixture = await startFixture();
  browser = await chromium.launch();
  main = await sweep(options({ checkExternal: true }), browser);
});

afterAll(async () => {
  await browser?.close();
  await fixture?.close();
});

describe('against the answer key', () => {
  it('finds every planted problem and nothing else (100% recall, 100% precision)', () => {
    const s = score(main, true);
    expect(s.missed).toEqual([]);
    expect(s.extra).toEqual([]);
  });

  it('leaves other sites alone unless asked', async () => {
    const r = await sweep(options(), browser);
    const s = score(r, false);
    expect(s.missed).toEqual([]);
    expect(s.extra).toEqual([]);
    expect(r.skipped).toContainEqual({ url: `${fixture.external}/gone`, reason: 'external' });
    expect(r.links.some((l) => l.url.startsWith(fixture.external))).toBe(false);
  });
});

describe('crawling like a good citizen', () => {
  it('never requests a path robots.txt forbids', () => {
    expect(fixture.requests).not.toContain('/private');
    expect(main.skipped).toContainEqual({ url: `${fixture.url}private`, reason: 'robots' });
  });

  it('counts a page once, whatever tracking parameters or redirects lead to it', () => {
    const urls = main.pages.map((p) => path_(p.url));
    expect(urls.filter((u) => u.startsWith('/about'))).toEqual(['/about']);
    expect(urls).not.toContain('/old');
    expect(main.skipped).toContainEqual({ url: `${fixture.url}old`, reason: 'duplicate' });
  });

  it('ignores mailto, tel and anchor links, and checks files without opening them', () => {
    const urls = [...main.pages.map((p) => p.url), ...main.links.map((l) => l.url)].join(' ');
    expect(urls).not.toMatch(/mailto:|tel:|#top|#content/);
    expect(main.pages.some((p) => p.url.endsWith('.pdf'))).toBe(false);
    expect(main.links.find((l) => l.url.endsWith('/docs/guide.pdf'))).toMatchObject({ status: 200 });
  });

  it('follows hash routes in a single-page app', () => {
    expect(main.pages.map((p) => path_(p.url))).toEqual(expect.arrayContaining(['/app', '/app#/home', '/app#/settings']));
  });

  it('stops an endless calendar at the depth limit', () => {
    const months = main.pages.filter((p) => p.url.includes('calendar')).map((p) => path_(p.url));
    expect(months).toEqual(['/calendar?month=1', '/calendar?month=2', '/calendar?month=3', '/calendar?month=4']);
    expect(main.skipped).toContainEqual({ url: `${fixture.url}calendar?month=5`, reason: 'depth-limit' });
  });

  it('stops at the page limit', async () => {
    const r = await sweep(options({ maxPages: 5 }), browser);
    expect(r.pages).toHaveLength(5);
    expect(r.skipped.filter((s) => s.reason === 'page-limit').length).toBeGreaterThan(5);
  });

  it('with hash routes off, #/settings is just an anchor on /app', async () => {
    const r = await sweep(options({ hashRoutes: false, maxPages: 30 }), browser);
    expect(r.pages.map((p) => path_(p.url)).filter((u) => u.startsWith('/app'))).toEqual(['/app']);
    expect(r.issues.some((i) => i.page.includes('#/settings'))).toBe(false);
  });

  it('measures load time and page weight', () => {
    const slow = main.pages.find((p) => p.url.endsWith('/slow'))!;
    const heavy = main.pages.find((p) => p.url.endsWith('/heavy'))!;
    expect(slow.loadMs).toBeGreaterThanOrEqual(1500);
    expect(heavy.bytes).toBeGreaterThan(400_000);
    expect(main.pages.find((p) => p.url === fixture.url)!.loadMs).toBeLessThan(1000);
  });
});

describe('when things go wrong', () => {
  it('a site that is down is one critical issue, not a crash', async () => {
    // A port that was free a moment ago: nothing is listening there.
    const probe = http.createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address() as AddressInfo;
    await new Promise((resolve) => probe.close(resolve));
    const r = await sweep(options({ url: `http://localhost:${port}/`, timeoutMs: 5_000 }), browser);
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]).toMatchObject({ rule: 'site-down', severity: 'critical' });
    expect(r.issues[0].message).toMatch(/^The site didn’t load: net::ERR_CONNECTION_REFUSED at http:\/\/localhost:\d+\/\.$/);
  });

  it('a start page answering 500 is "site down" too', async () => {
    const r = await sweep(options({ url: `${fixture.url}shop` }), browser);
    expect(r.issues.map((i) => i.message)).toEqual(['The start page answers 500.']);
  });
});

describe('the HTML report', () => {
  it('filters by severity, category and search, and is itself accessible', async () => {
    const file = path.join(os.tmpdir(), `sweeper-report-${Date.now()}.html`);
    fs.writeFileSync(file, renderHtml(main, null));
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(`file://${file}`);
    const shown = page.getByTestId('shown');
    await expect.poll(() => shown.textContent()).toBe(`Showing ${main.issues.length} of ${main.issues.length} issues`);
    await page.getByRole('checkbox', { name: /critical/ }).uncheck();
    await expect.poll(() => shown.textContent()).toBe(`Showing ${main.issues.length - 3} of ${main.issues.length} issues`);
    await page.getByLabel('Category').selectOption('performance');
    await expect.poll(() => page.locator('#issues tbody tr:not([hidden])').count()).toBe(2);
    await page.getByLabel('Category').selectOption('');
    await page.getByLabel('Search').fill('settings failed');
    await expect.poll(() => shown.textContent()).toBe(`Showing 1 of ${main.issues.length} issues`);
    const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
    expect(axe.violations.map((v) => v.id)).toEqual([]);
    await context.close();
  });
});

describe('the command line, end to end', () => {
  const run = (args: string[], env: Record<string, string> = {}) =>
    new Promise<{ code: number | null; out: string }>((resolve) => {
      const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], { env: { ...process.env, ...env } });
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (out += d));
      child.on('close', (code) => resolve({ code, out }));
    });

  it('writes reports, compares with the last run, writes a job summary, and sets the exit code', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sweeper-cli-'));
    const summary = path.join(dir, 'summary.md');
    const common = [fixture.url, '--out', dir, '--slow-ms', '1000', '--heavy-kb', '300', '--max-depth', '4', '--concurrency', '4'];

    const first = await run(common, { GITHUB_STEP_SUMMARY: summary });
    expect(first.code).toBe(1); // there are critical issues
    expect(first.out).toContain('13 issues on 9 pages (3 critical, 6 serious, 2 moderate, 2 minor), 22 pages swept.');
    expect(fs.existsSync(path.join(dir, 'report.html'))).toBe(true);
    expect(fs.readFileSync(summary, 'utf8')).toContain('### 🧹 Site Sweeper');

    const second = await run([...common, '--fail-on', 'none']);
    expect(second.code).toBe(0);
    expect(second.out).toContain('Since the last sweep: 0 new, 0 fixed, 13 unchanged.');

    expect((await run(['not-a-url'])).code).toBe(2);
  });
});
