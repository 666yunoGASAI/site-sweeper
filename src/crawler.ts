/**
 * The crawl: opens each page in real Chromium, records what happened, follows same-site links.
 */
import AxeBuilder from '@axe-core/playwright';
import type { Browser, BrowserContext } from 'playwright-core';
import { checkLinks, checkPage, sortIssues } from './checks.js';
import { isAllowed, parseRobots, USER_AGENT_TOKEN, type Robots } from './robots.js';
import type { A11yViolation, FailedRequest, LinkResult, PageResult, Severity, Skipped, SweepOptions, SweepResult } from './types.js';
import { isPage, normalise, sameSite } from './url.js';

const USER_AGENT = `Mozilla/5.0 (compatible; SiteSweeper/1.0; +https://github.com/666yunoGASAI/site-sweeper) ${USER_AGENT_TOKEN}`;

async function loadRobots(context: BrowserContext, root: string): Promise<Robots> {
  try {
    const res = await context.request.get(new URL('/robots.txt', root).toString(), { timeout: 10_000 });
    return res.ok() ? parseRobots(await res.text()) : { rules: [] };
  } catch {
    return { rules: [] };
  }
}

export async function visit(context: BrowserContext, url: string, options: SweepOptions): Promise<PageResult> {
  const page = await context.newPage();
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const failedRequests: FailedRequest[] = [];
  page.on('console', (m) => m.type() === 'error' && consoleErrors.push(m.text()));
  page.on('pageerror', (e) => pageErrors.push(e.message));
  page.on('requestfailed', (r) => {
    if (r.isNavigationRequest() && r.frame() === page.mainFrame()) return;
    failedRequests.push({ url: r.url(), status: null, reason: r.failure()?.errorText ?? 'failed' });
  });
  page.on('response', (r) => {
    const req = r.request();
    if (r.status() >= 400 && !(req.isNavigationRequest() && req.frame() === page.mainFrame())) failedRequests.push({ url: r.url(), status: r.status(), reason: r.statusText() });
  });

  const base: PageResult = { url, status: null, finalUrl: url, loadMs: 0, bytes: 0, consoleErrors, pageErrors, failedRequests, links: [], title: '', description: null, h1Count: 0, a11y: [] };
  const started = Date.now();
  try {
    const response = await page.goto(url, { waitUntil: 'load', timeout: options.timeoutMs });
    // Single-page apps keep rendering after "load": give them a moment to settle.
    await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => {});
    const timing = await page.evaluate(() => {
      const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
      const resources = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
      const bytes = (nav?.transferSize || nav?.encodedBodySize || 0) + resources.reduce((s, r) => s + (r.transferSize || r.encodedBodySize || 0), 0);
      return { loadMs: nav && nav.loadEventEnd > 0 ? nav.loadEventEnd : null, bytes };
    });
    const facts = await page.evaluate(() => ({
      hrefs: [...document.querySelectorAll('a[href]')].map((a) => a.getAttribute('href')),
      title: document.title,
      description: document.querySelector('meta[name="description"]')?.getAttribute('content') ?? null,
      h1Count: document.querySelectorAll('h1').length,
    }));
    const finalUrl = page.url();
    const status = response?.status() ?? 200; // a hash route answers like the document it lives in
    const links = [...new Set(facts.hrefs.map((h) => normalise(h, finalUrl, options)).filter((x): x is string => x !== null))];
    let a11y: A11yViolation[] = [];
    if (status < 400) {
      const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
      a11y = axe.violations.map((v) => ({ id: v.id, impact: (v.impact ?? 'moderate') as Severity, help: v.help, nodes: v.nodes.length }));
    }
    return { ...base, status, finalUrl, loadMs: Math.round(timing.loadMs ?? Date.now() - started), bytes: timing.bytes, links, title: facts.title, description: facts.description, h1Count: facts.h1Count, a11y };
  } catch (error) {
    return { ...base, loadMs: Date.now() - started, error: (error as Error).message.split('\n')[0].replace(/^page\.goto: /, '') };
  } finally {
    await page.close();
  }
}

/** Checks links that weren't opened as pages: files, and (optionally) other sites. */
async function checkLink(context: BrowserContext, url: string, timeout: number): Promise<{ status: number | null; error?: string; finalUrl?: string }> {
  try {
    let res = await context.request.head(url, { timeout, maxRedirects: 5 });
    if (res.status() === 405 || res.status() === 403 || res.status() === 501) res = await context.request.get(url, { timeout, maxRedirects: 5 });
    return { status: res.status(), ...(res.url() !== url ? { finalUrl: res.url() } : {}) };
  } catch (error) {
    return { status: null, error: (error as Error).message.split('\n')[0].replace(/^apiRequestContext\.\w+: /, '') };
  }
}

export interface SweepHooks {
  /** Route all browser traffic through this proxy (the web version's guard). */
  proxy?: string;
  /** Called as each page finishes: done so far, and how many are planned at this point. */
  onPage?: (page: PageResult, done: number, planned: number) => void;
}

export async function sweep(options: SweepOptions, browser?: Browser, hooks: SweepHooks = {}): Promise<SweepResult> {
  const startedAt = new Date().toISOString();
  const started = Date.now();
  const outOfTime = () => options.deadlineMs !== undefined && Date.now() - started >= options.deadlineMs;
  const root = normalise(options.url, options.url, options)!;
  const ownBrowser = !browser;
  const b = browser ?? (await (await import('playwright')).chromium.launch());
  const context = await b.newContext({ userAgent: USER_AGENT, ignoreHTTPSErrors: false, ...(hooks.proxy ? { proxy: { server: hooks.proxy } } : {}) });
  try {
    const robots = options.respectRobots ? await loadRobots(context, root) : { rules: [] };
    const pages: PageResult[] = [];
    const skipped: Skipped[] = [];
    const foundOn = new Map<string, Set<string>>();
    const queued = new Set<string>([root]);
    const queue: { url: string; depth: number }[] = [{ url: root, depth: 0 }];
    const crawled = new Map<string, PageResult>();
    let scheduled = 1; // the start page
    const finalUrls = new Set<string>();

    const note = (link: string, page: string) => {
      if (!foundOn.has(link)) foundOn.set(link, new Set());
      foundOn.get(link)!.add(page);
    };

    const consider = (link: string, from: PageResult, depth: number) => {
      note(link, from.url);
      if (queued.has(link)) return;
      if (!sameSite(link, root)) return; // other sites: link-checked only
      if (!isPage(link)) return; // files: link-checked only
      queued.add(link);
      const u = new URL(link);
      if (!isAllowed(robots, `${u.pathname}${u.search}`)) return void skipped.push({ url: link, reason: 'robots' });
      if (depth + 1 > options.maxDepth) return void skipped.push({ url: link, reason: 'depth-limit' });
      if (scheduled >= options.maxPages) return void skipped.push({ url: link, reason: 'page-limit' });
      scheduled += 1;
      queue.push({ url: link, depth: depth + 1 });
    };

    let busy = 0;
    async function worker() {
      for (let job = queue.shift(); job; job = queue.shift()) {
        if (job.depth > 0 && outOfTime()) {
          skipped.push({ url: job.url, reason: 'time-limit' });
          continue;
        }
        busy += 1;
        const result = await visit(context, job.url, options);
        busy -= 1;
        // A redirect to a page we've already seen isn't a second page.
        const landed = normalise(result.finalUrl, result.finalUrl, options) ?? result.finalUrl;
        if (landed !== job.url && finalUrls.has(landed)) {
          crawled.set(job.url, result);
          skipped.push({ url: job.url, reason: 'duplicate' });
          continue;
        }
        finalUrls.add(landed);
        crawled.set(job.url, result);
        pages.push(result);
        hooks.onPage?.(result, pages.length, pages.length + queue.length + busy);
        if (!result.error && result.status !== null && result.status < 400 && sameSite(result.finalUrl, root)) {
          for (const link of result.links) consider(link, result, job.depth);
        }
      }
    }

    // Workers pull from one queue; new links found by one worker are picked up by any of them.
    let active: Promise<void>[] = [];
    do {
      active = Array.from({ length: Math.min(options.concurrency, Math.max(1, queue.length)) }, () => worker());
      await Promise.all(active);
    } while (queue.length > 0);

    // Every link, with a status: from the crawl when the page was opened, otherwise checked directly.
    const links: LinkResult[] = [];
    for (const [url, on] of foundOn) {
      const seen = crawled.get(url);
      if (seen) {
        links.push({ url, status: seen.error ? null : seen.status, error: seen.error, foundOn: [...on] });
      } else if (sameSite(url, root) ? !isPage(url) : options.checkExternal) {
        if (outOfTime()) {
          skipped.push({ url, reason: 'time-limit' });
          continue;
        }
        links.push({ url, ...(await checkLink(context, url, options.timeoutMs)), foundOn: [...on] });
      } else if (!sameSite(url, root)) {
        skipped.push({ url, reason: 'external' });
      }
    }

    const issues = sortIssues([...pages.flatMap((p) => checkPage(p, options, root)), ...checkLinks(links, root)]);
    return { site: root, startedAt, finishedAt: new Date().toISOString(), options, pages: pages.sort((a, b) => a.url.localeCompare(b.url)), links: links.sort((a, b) => a.url.localeCompare(b.url)), skipped, issues };
  } finally {
    await context.close();
    if (ownBrowser) await b.close();
  }
}
