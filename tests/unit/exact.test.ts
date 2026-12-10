/** Exact outputs: every rule's full issue, the full Markdown summary, and the HTML report (snapshot). */
import { describe, expect, it } from 'vitest';
import { checkPage, sortIssues } from '../../src/checks.js';
import { issueKey, renderHtml, renderMarkdown, summarise } from '../../src/report.js';
import { isAllowed, parseRobots } from '../../src/robots.js';
import { DEFAULTS, type Issue, type PageResult, type SweepResult } from '../../src/types.js';
import { label, normalise } from '../../src/url.js';

const ROOT = 'https://site.example/';
const P = `${ROOT}page`;

function page(over: Partial<PageResult> = {}): PageResult {
  return { url: P, status: 200, finalUrl: P, loadMs: 500, bytes: 1000, consoleErrors: [], pageErrors: [], failedRequests: [], links: [], title: 'T', description: 'D', h1Count: 1, a11y: [], ...over };
}

describe('every rule, in full', () => {
  it('produces exactly these issues', () => {
    const issues = checkPage(
      page({
        pageErrors: ['boom'],
        consoleErrors: ['oops'],
        failedRequests: [{ url: `${ROOT}a.png`, status: 404, reason: 'Not Found' }],
        a11y: [{ id: 'image-alt', impact: 'critical', help: 'Images need alt', nodes: 2 }],
        loadMs: 7000,
        bytes: 5_000_000,
        description: null,
        h1Count: 2,
      }),
      { slowMs: 3000, heavyBytes: 1_000_000 },
      ROOT,
    );
    expect(issues).toEqual([
      { rule: 'uncaught-exception', category: 'errors', severity: 'critical', page: P, target: 'boom', message: 'boom' },
      { rule: 'console-error', category: 'errors', severity: 'serious', page: P, target: 'oops', message: 'oops' },
      { rule: 'failed-request', category: 'errors', severity: 'serious', page: P, target: `${ROOT}a.png`, message: '/a.png (404).' },
      { rule: 'accessibility', category: 'accessibility', severity: 'critical', page: P, target: 'image-alt', message: 'Images need alt (2 elements, rule image-alt).' },
      { rule: 'slow-page', category: 'performance', severity: 'serious', page: P, message: 'Took 7.0 s to load (limit 3.0 s).' },
      { rule: 'heavy-page', category: 'performance', severity: 'moderate', page: P, message: 'Downloads 4,883 KB (limit 977 KB).' },
      { rule: 'missing-description', category: 'basics', severity: 'minor', page: P, message: 'The page has no meta description.' },
      { rule: 'heading-structure', category: 'basics', severity: 'minor', page: P, message: 'The page has 2 h1 headings.' },
    ]);
  });

  it('keeps a console error that only mentions SOME other crash, not one of this page’s', () => {
    const issues = checkPage(page({ pageErrors: ['a failed', 'b failed'], consoleErrors: ['Uncaught: a failed', 'c failed'] }), { slowMs: 1e9, heavyBytes: 1e12 }, ROOT);
    expect(issues.filter((i) => i.rule === 'console-error').map((i) => i.message)).toEqual(['c failed']);
  });

  it('a page answering exactly 400 is an error page; 399 is not', () => {
    expect(checkPage(page({ status: 400, description: null }), DEFAULTS, ROOT)).toEqual([]);
    expect(checkPage(page({ status: 399, description: null }), DEFAULTS, ROOT)).toHaveLength(1);
    expect(checkPage(page({ url: ROOT, status: 400 }), DEFAULTS, ROOT)[0].rule).toBe('site-down');
    const r = { site: ROOT, startedAt: '', finishedAt: '', options: { ...DEFAULTS, url: ROOT }, links: [], skipped: [], issues: [] };
    expect(summarise({ ...r, pages: [page({ status: 400 })] }).cleanPages).toBe(0);
    expect(summarise({ ...r, pages: [page({ status: 399 })] }).cleanPages).toBe(1);
  });

  it('sorts by target when everything else is equal, treating no target as empty', () => {
    const base: Issue = { rule: 'r', category: 'errors', severity: 'serious', page: P, message: 'm' };
    expect(sortIssues([{ ...base, target: 'b' }, base, { ...base, target: 'a' }]).map((i) => i.target)).toEqual([undefined, 'a', 'b']);
  });

  it('keys never collide when fields run together', () => {
    const a: Issue = { rule: 'ab', category: 'errors', severity: 'minor', page: 'c', message: '' };
    const b: Issue = { rule: 'a', category: 'errors', severity: 'minor', page: 'bc', message: '' };
    expect(issueKey(a)).not.toBe(issueKey(b));
  });
});

describe('urls and robots, edge cases', () => {
  it('only http and https', () => {
    for (const href of ['ws://x.example/', 'chrome://settings', 'view-source:https://x.example']) expect(normalise(href, ROOT, { hashRoutes: true })).toBeNull();
    expect(normalise('http://x.example/', ROOT, { hashRoutes: true })).toBe('http://x.example/');
  });

  it('a hash route must start the fragment', () => {
    expect(normalise('/p#x#/y', ROOT, { hashRoutes: true })).toBe(`${ROOT}p`);
  });

  it('labels the site root as /', () => {
    expect(label(ROOT, ROOT)).toBe('/');
  });

  it('reads messy robots.txt files', () => {
    const r = parseRobots(['   user-agent  :   *   # everyone', 'DISALLOW:/a   # trailing comment', '#Disallow: /commented-out', 'Disallow : /b', 'not a rule at all', 'Allow: /a/ok'].join('\r\n'), 'x');
    expect(isAllowed(r, '/a/1')).toBe(false);
    expect(isAllowed(r, '/b')).toBe(false);
    expect(isAllowed(r, '/commented-out')).toBe(true);
    expect(isAllowed(r, '/a/ok/1')).toBe(true);
    expect(isAllowed(r, '/x/a')).toBe(true); // rules match from the start of the path
    expect(isAllowed(parseRobots('User-agent: *\nDisallow: /p$'), '/p/q')).toBe(true);
  });

  it('only a group naming us (not "*") counts as ours, and groups end at the next agent after rules', () => {
    const text = 'User-agent: *\nUser-agent: site-sweeper\nDisallow: /both\n\nUser-agent: *\nDisallow: /star-only\n';
    const r = parseRobots(text);
    expect(isAllowed(r, '/both')).toBe(false);
    expect(isAllowed(r, '/star-only')).toBe(true); // our own group exists, so the second * group doesn't apply
    expect(isAllowed(parseRobots('User-agent: site-sweeper\nSitemap: x\nUser-agent: other\nDisallow: /o\n'), '/o')).toBe(true);
  });

  it('a longer Disallow beats a shorter Allow, and an equal-length Allow beats Disallow', () => {
    const r = parseRobots('User-agent: *\nAllow: /a\nDisallow: /a/b\nDisallow: /c/d\nAllow: /c/d\n');
    expect(isAllowed(r, '/a/b')).toBe(false);
    expect(isAllowed(r, '/a/x')).toBe(true);
    expect(isAllowed(r, '/c/d')).toBe(true);
  });
});

function sample(): SweepResult {
  const issues: Issue[] = [
    { rule: 'broken-link', category: 'links', severity: 'critical', page: ROOT, target: `${ROOT}shop`, message: 'Link to /shop answers with a server error (500).' },
    { rule: 'slow-page', category: 'performance', severity: 'moderate', page: `${ROOT}slow`, message: 'Took 3.5 s to load (limit 3.0 s).' },
  ];
  return {
    site: ROOT,
    startedAt: '2026-12-10T00:00:00.000Z',
    finishedAt: '2026-12-10T00:01:00.000Z',
    options: { ...DEFAULTS, url: ROOT },
    pages: [page({ url: ROOT, loadMs: 820, bytes: 20480 }), page({ url: `${ROOT}slow`, loadMs: 3500, bytes: 4096 }), page({ url: `${ROOT}about`, loadMs: 300, bytes: 2048 }), page({ url: `${ROOT}shop`, status: 500 }), page({ url: `${ROOT}gone`, status: null, error: 'timeout' })],
    links: [],
    skipped: [],
    issues,
  };
}

describe('report formats, exactly', () => {
  it('Markdown summary', () => {
    const r = sample();
    expect(renderMarkdown(r, { added: [r.issues[1]], fixed: [], unchanged: 1 })).toBe(
      [
        '### 🧹 Site Sweeper: https://site.example/',
        '',
        '**2 issues on 2 pages (1 critical, 1 moderate), 5 pages swept.**',
        '',
        'Since the last sweep: **1 new**, **0 fixed**, 1 unchanged.',
        '',
        '| Severity | Issues |',
        '|---|---|',
        '| critical | 1 |',
        '| serious | 0 |',
        '| moderate | 1 |',
        '| minor | 0 |',
        '',
        '**New issues**',
        '',
        '| | Page | Problem |',
        '|---|---|---|',
        '| moderate | `/slow` | Slow page: Took 3.5 s to load (limit 3.0 s). |',
        '',
      ].join('\n'),
    );
    expect(renderMarkdown(r, null)).toContain('**Issues**\n\n| | Page | Problem |');
  });

  it('HTML report', () => {
    const r = sample();
    const html = renderHtml(r, { added: [r.issues[1]], fixed: [{ ...r.issues[0], page: `${ROOT}old` }], unchanged: 1 });
    expect(html).toMatchSnapshot();
  });
});
