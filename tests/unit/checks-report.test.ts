import { describe, expect, it } from 'vitest';
import { atLeast, checkLinks, checkPage, describeLinkFailure, RULES, sortIssues } from '../../src/checks.js';
import { diff, headline, issueKey, oneLine, renderHtml, renderMarkdown, renderText, ruleTitle, summarise } from '../../src/report.js';
import { DEFAULTS, type Issue, type PageResult, type SweepResult } from '../../src/types.js';

const ROOT = 'https://site.example/';
const OPTS = { slowMs: 3000, heavyBytes: 1_000_000 };

function page(over: Partial<PageResult> = {}): PageResult {
  return { url: `${ROOT}about`, status: 200, finalUrl: `${ROOT}about`, loadMs: 800, bytes: 200_000, consoleErrors: [], pageErrors: [], failedRequests: [], links: [], title: 'About', description: 'About us', h1Count: 1, a11y: [], ...over };
}

describe('page checks', () => {
  it('a healthy page has no issues', () => {
    expect(checkPage(page(), OPTS, ROOT)).toEqual([]);
  });

  it('reports crashes once, and doesn’t repeat them as console errors', () => {
    const issues = checkPage(page({ pageErrors: ['x is undefined', 'x is undefined'], consoleErrors: ['Uncaught TypeError: x is undefined', 'Real problem', 'Real problem'] }), OPTS, ROOT);
    expect(issues.map((i) => [i.rule, i.severity, i.message])).toEqual([
      ['uncaught-exception', 'critical', 'x is undefined'],
      ['console-error', 'serious', 'Real problem'],
    ]);
  });

  it('doesn’t double-report a missing file as a console error', () => {
    const issues = checkPage(
      page({
        consoleErrors: ['Failed to load resource: the server responded with a status of 404 (Not Found)'],
        failedRequests: [
          { url: `${ROOT}logo.png`, status: 404, reason: 'Not Found' },
          { url: 'https://cdn.example/x.js', status: null, reason: 'net::ERR_NAME_NOT_RESOLVED' },
        ],
      }),
      OPTS,
      ROOT,
    );
    expect(issues.map((i) => i.message)).toEqual(['/logo.png (404).', 'https://cdn.example/x.js (net::ERR_NAME_NOT_RESOLVED).']);
  });

  it('turns axe violations into issues with their own severity', () => {
    const [i] = checkPage(page({ a11y: [{ id: 'color-contrast', impact: 'serious', help: 'Elements must have sufficient color contrast', nodes: 1 }] }), OPTS, ROOT);
    expect(i).toMatchObject({ rule: 'accessibility', category: 'accessibility', severity: 'serious', target: 'color-contrast', message: 'Elements must have sufficient color contrast (1 element, rule color-contrast).' });
    expect(checkPage(page({ a11y: [{ id: 'x', impact: 'minor', help: 'H', nodes: 3 }] }), OPTS, ROOT)[0].message).toBe('H (3 elements, rule x).');
  });

  it('flags slow pages above the limit, and twice the limit as serious', () => {
    expect(checkPage(page({ loadMs: 3000 }), OPTS, ROOT)).toEqual([]);
    expect(checkPage(page({ loadMs: 3001 }), OPTS, ROOT)[0]).toMatchObject({ rule: 'slow-page', severity: 'moderate', message: 'Took 3.0 s to load (limit 3.0 s).' });
    expect(checkPage(page({ loadMs: 6000 }), OPTS, ROOT)[0].severity).toBe('moderate');
    expect(checkPage(page({ loadMs: 6001 }), OPTS, ROOT)[0].severity).toBe('serious');
  });

  it('flags heavy pages above the limit', () => {
    expect(checkPage(page({ bytes: 1_000_000 }), OPTS, ROOT)).toEqual([]);
    expect(checkPage(page({ bytes: 1_500_000 }), OPTS, ROOT)[0]).toMatchObject({ rule: 'heavy-page', message: 'Downloads 1,465 KB (limit 977 KB).' });
  });

  it('checks the basics: description and exactly one h1', () => {
    const rules = (p: Partial<PageResult>) => checkPage(page(p), OPTS, ROOT).map((i) => `${i.rule}: ${i.message}`);
    expect(rules({ description: null })).toEqual(['missing-description: The page has no meta description.']);
    expect(rules({ description: '   ' })).toEqual(['missing-description: The page has no meta description.']);
    expect(rules({ h1Count: 0 })).toEqual(['heading-structure: The page has no h1 heading.']);
    expect(rules({ h1Count: 3 })).toEqual(['heading-structure: The page has 3 h1 headings.']);
    expect(rules({ title: '' })).toEqual([]); // reported by axe as document-title instead
  });

  it('only the start page gets "site down"; other broken pages show up as broken links', () => {
    expect(checkPage(page({ url: ROOT, status: 503 }), OPTS, ROOT)).toEqual([{ rule: 'site-down', category: 'links', severity: 'critical', page: ROOT, message: 'The start page answers 503.' }]);
    expect(checkPage(page({ url: ROOT, status: null, error: 'net::ERR_CONNECTION_REFUSED at https://site.example/...' }), OPTS, ROOT)[0].message).toBe(
      'The site didn’t load: net::ERR_CONNECTION_REFUSED at https://site.example/.',
    );
    expect(checkPage(page({ status: 404, description: null }), OPTS, ROOT)).toEqual([]);
    expect(checkPage(page({ status: null, error: 'timeout' }), OPTS, ROOT)).toEqual([]);
  });
});

describe('link checks', () => {
  it('reports each broken link on every page that has it', () => {
    const issues = checkLinks(
      [
        { url: `${ROOT}gone`, status: 404, foundOn: [ROOT, `${ROOT}blog`] },
        { url: `${ROOT}ok`, status: 200, foundOn: [ROOT] },
        { url: `${ROOT}redirected`, status: 301, foundOn: [ROOT] },
        { url: `${ROOT}shop`, status: 500, foundOn: [ROOT] },
        { url: 'https://down.example/', status: null, error: 'getaddrinfo ENOTFOUND down.example', foundOn: [ROOT] },
      ],
      ROOT,
    );
    expect(issues.map((i) => [i.page, i.severity, i.message])).toEqual([
      [ROOT, 'serious', 'Link to /gone is missing (404).'],
      [`${ROOT}blog`, 'serious', 'Link to /gone is missing (404).'],
      [ROOT, 'critical', 'Link to /shop answers with a server error (500).'],
      [ROOT, 'serious', 'Link to https://down.example/ doesn’t respond (getaddrinfo ENOTFOUND down.example).'],
    ]);
  });

  it('describes every kind of failure', () => {
    expect(describeLinkFailure({ url: 'x', status: 410, foundOn: [] })).toBe('is missing (410)');
    expect(describeLinkFailure({ url: 'x', status: 403, foundOn: [] })).toBe('answers 403');
    expect(describeLinkFailure({ url: 'x', status: 499, foundOn: [] })).toBe('answers 499');
    expect(describeLinkFailure({ url: 'x', status: null, foundOn: [] })).toBe('doesn’t respond');
    expect(checkLinks([{ url: `${ROOT}x`, status: 400, foundOn: [ROOT] }], ROOT)).toHaveLength(1);
    expect(checkLinks([{ url: `${ROOT}x`, status: 399, foundOn: [ROOT] }], ROOT)).toHaveLength(0);
  });
});

describe('ordering and thresholds', () => {
  const issue = (severity: Issue['severity'], page: string, rule = 'r', target?: string): Issue => ({ rule, category: 'errors', severity, page, message: 'm', target });

  it('sorts by severity, then page, rule and target', () => {
    const sorted = sortIssues([issue('minor', 'a'), issue('critical', 'b'), issue('critical', 'a', 'z'), issue('critical', 'a', 'b', 'y'), issue('critical', 'a', 'b', 'x'), issue('serious', 'a')]);
    expect(sorted.map((i) => `${i.severity}:${i.page}:${i.rule}:${i.target ?? ''}`)).toEqual(['critical:a:b:x', 'critical:a:b:y', 'critical:a:z:', 'critical:b:r:', 'serious:a:r:', 'minor:a:r:']);
  });

  it('compares severities for --fail-on', () => {
    expect(atLeast('critical', 'serious')).toBe(true);
    expect(atLeast('serious', 'serious')).toBe(true);
    expect(atLeast('moderate', 'serious')).toBe(false);
    expect(atLeast('minor', 'minor')).toBe(true);
  });

  it('every rule has a title and a reason', () => {
    for (const r of RULES) expect(r.title.length * r.why.length).toBeGreaterThan(0);
    expect(ruleTitle('broken-link')).toBe('Broken link');
    expect(ruleTitle('unknown-rule')).toBe('unknown-rule');
  });
});

function result(issues: Issue[], over: Partial<SweepResult> = {}): SweepResult {
  return {
    site: ROOT,
    startedAt: '2026-12-10T00:00:00.000Z',
    finishedAt: '2026-12-10T00:01:00.000Z',
    options: { ...DEFAULTS, url: ROOT },
    pages: [page({ url: ROOT }), page(), page({ url: `${ROOT}gone`, status: 404 })],
    links: [{ url: `${ROOT}about`, status: 200, foundOn: [ROOT] }],
    skipped: [],
    issues,
    ...over,
  };
}

const broken: Issue = { rule: 'broken-link', category: 'links', severity: 'serious', page: ROOT, target: `${ROOT}gone`, message: 'Link to /gone is missing (404).' };
const slow: Issue = { rule: 'slow-page', category: 'performance', severity: 'moderate', page: `${ROOT}about`, message: 'Took 3.5 s to load (limit 3.0 s).' };

describe('summary and diff', () => {
  it('counts issues, pages with issues and clean pages (an error page is never clean)', () => {
    const s = summarise(result([broken, slow]));
    expect(s).toMatchObject({ pages: 3, links: 1, issues: 2, cleanPages: 0, pagesWithIssues: 2 });
    expect(s.bySeverity).toEqual({ critical: 0, serious: 1, moderate: 1, minor: 0 });
    expect(s.byCategory).toEqual({ links: 1, errors: 0, accessibility: 0, performance: 1, basics: 0 });
    expect(summarise(result([])).cleanPages).toBe(2);
    expect(summarise(result([], { pages: [page({ error: 'x' })] })).cleanPages).toBe(0);
    expect(summarise(result([], { pages: [page({ status: null })] })).cleanPages).toBe(0);
  });

  it('writes a headline', () => {
    expect(headline(summarise(result([])))).toBe('All clear: 3 pages swept, no issues.');
    expect(headline(summarise(result([broken, slow])))).toBe('2 issues on 2 pages (1 serious, 1 moderate), 3 pages swept.');
    expect(headline(summarise(result([broken], { pages: [page({ url: ROOT })] })))).toBe('1 issue on 1 page (1 serious), 1 page swept.');
  });

  it('matches issues across runs by what and where, not wording', () => {
    const slower = { ...slow, message: 'Took 4.1 s to load (limit 3.0 s).' };
    expect(issueKey(slow)).toBe(issueKey(slower));
    expect(issueKey(broken)).not.toBe(issueKey({ ...broken, page: `${ROOT}blog` }));
    expect(issueKey(broken)).not.toBe(issueKey({ ...broken, target: `${ROOT}other` }));
    const accessibility: Issue = { rule: 'accessibility', category: 'accessibility', severity: 'serious', page: ROOT, target: 'color-contrast', message: 'm' };
    const d = diff(result([broken, slow]), result([slower, accessibility]))!;
    expect(d.added).toEqual([accessibility]);
    expect(d.fixed).toEqual([broken]);
    expect(d.unchanged).toBe(1);
  });

  it('has nothing to compare on the first run or for a different site', () => {
    expect(diff(null, result([]))).toBeNull();
    expect(diff(result([], { site: 'https://other.example/' }), result([]))).toBeNull();
  });
});

describe('report formats', () => {
  it('terminal text lists every issue on one line', () => {
    const text = renderText(result([broken]), null);
    expect(text).toBe(['Site Sweeper · https://site.example/', '1 issue on 1 page (1 serious), 3 pages swept.', '  serious  /                            Broken link: Link to /gone is missing (404).'].join('\n'));
    expect(renderText(result([]), { added: [], fixed: [broken], unchanged: 0 })).toContain('Since the last sweep: 0 new, 1 fixed, 0 unchanged.');
  });

  it('Markdown summary for GitHub Actions: counts, changes, a table, escaped pipes', () => {
    const tricky = { ...broken, message: 'a | b' };
    const md = renderMarkdown(result([tricky]), { added: [tricky], fixed: [], unchanged: 3 });
    expect(md).toContain('### 🧹 Site Sweeper: https://site.example/');
    expect(md).toContain('Since the last sweep: **1 new**, **0 fixed**, 3 unchanged.');
    expect(md).toContain('| serious | 1 |');
    expect(md).toContain('**New issues**');
    expect(md).toContain('| serious | `/` | Broken link: a \\| b |');
    expect(renderMarkdown(result([]), null)).toContain('**All clear: 3 pages swept, no issues.**');
    expect(renderMarkdown(result([]), null)).not.toContain('| Page |');
  });

  it('Markdown summary lists at most 15 issues', () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ ...broken, target: `${ROOT}x${i}` }));
    const md = renderMarkdown(result(many), null);
    expect(md.match(/Broken link:/g)).toHaveLength(15);
    expect(md).toContain('…and 5 more in the HTML report.');
    expect(renderMarkdown(result(many.slice(0, 15)), null)).not.toContain('more in the HTML report');
  });

  it('HTML escapes everything that came from the swept site', () => {
    const xss: Issue = { ...broken, rule: 'console-error', category: 'errors', target: 'x', message: '<img src=x onerror=alert(1)> "quoted" & \'single\'' };
    const html = renderHtml(result([xss], { site: 'https://site.example/?q=<b>' }), null);
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt; &quot;quoted&quot; &amp; &#39;single&#39;');
    expect(html).not.toContain('?q=<b>');
  });

  it('HTML marks new issues and lists fixed ones', () => {
    const html = renderHtml(result([broken, slow]), { added: [slow], fixed: [{ ...broken, page: `${ROOT}old` }], unchanged: 1 });
    expect(html.match(/class="new"/g)).toHaveLength(1);
    expect(html).toContain('Fixed since the last sweep');
    expect(html).toContain('<strong>1 new</strong>, <strong>1 fixed</strong>, 1 unchanged.');
    expect(renderHtml(result([]), null)).toContain('No issues found.');
    expect(renderHtml(result([]), null)).not.toContain('Fixed since the last sweep');
  });

  it('one-line form puts the rule title first', () => {
    expect(oneLine(slow)).toBe('Slow page: Took 3.5 s to load (limit 3.0 s).');
  });
});
