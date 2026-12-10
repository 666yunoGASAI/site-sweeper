/**
 * Turning what the crawler saw into issues. Pure functions: easy to test, and the place
 * where "is this really a problem?" is decided, so the sweeper doesn't cry wolf.
 */
import type { Issue, LinkResult, PageResult, Severity, SweepOptions } from './types.js';
import { label } from './url.js';

/** Chromium logs a console error for every failed file; those are reported once, as failed requests. */
const RESOURCE_NOISE = /^Failed to load resource: /;

export interface RuleInfo {
  id: string;
  title: string;
  why: string;
}

export const RULES: RuleInfo[] = [
  { id: 'site-down', title: 'Site didn’t load', why: 'The starting page failed, so nothing else could be checked.' },
  { id: 'broken-link', title: 'Broken link', why: 'Visitors who click it hit an error page or nothing at all.' },
  { id: 'uncaught-exception', title: 'Script crashed', why: 'An uncaught JavaScript error usually means part of the page stopped working.' },
  { id: 'console-error', title: 'Console error', why: 'Something on the page reported an error while it loaded.' },
  { id: 'failed-request', title: 'File failed to load', why: 'An image, script or style the page needs is missing or erroring.' },
  { id: 'accessibility', title: 'Accessibility', why: 'An axe-core WCAG 2.1 A/AA rule failed: some visitors can’t use this part of the page.' },
  { id: 'slow-page', title: 'Slow page', why: 'The page took longer than the limit to finish loading.' },
  { id: 'heavy-page', title: 'Heavy page', why: 'The page downloads more data than the limit: slow and costly on mobile data.' },
  { id: 'missing-description', title: 'No meta description', why: 'Search results and link previews make up their own summary.' },
  { id: 'heading-structure', title: 'Not one main heading', why: 'Each page should have exactly one h1 that says what it is.' },
];

const kb = (bytes: number) => `${Math.round(bytes / 1024).toLocaleString('en')} KB`;

export function linkSeverity(link: LinkResult): Severity {
  return link.status !== null && link.status >= 500 ? 'critical' : 'serious';
}

export function describeLinkFailure(link: LinkResult): string {
  if (link.status === null) return link.error ? `doesn’t respond (${link.error})` : 'doesn’t respond';
  if (link.status === 404 || link.status === 410) return `is missing (${link.status})`;
  if (link.status >= 500) return `answers with a server error (${link.status})`;
  return `answers ${link.status}`;
}

export function isBroken(link: LinkResult): boolean {
  return link.status === null || link.status >= 400;
}

export function checkLinks(links: LinkResult[], root: string): Issue[] {
  return links.filter(isBroken).flatMap((link) =>
    link.foundOn.map((page) => ({
      rule: 'broken-link',
      category: 'links' as const,
      severity: linkSeverity(link),
      page,
      target: link.url,
      message: `Link to ${label(link.url, root)} ${describeLinkFailure(link)}.`,
    })),
  );
}

export function checkPage(page: PageResult, options: Pick<SweepOptions, 'slowMs' | 'heavyBytes'>, root: string): Issue[] {
  const issues: Issue[] = [];
  const at = page.url;
  const add = (issue: Omit<Issue, 'page'>) => issues.push({ ...issue, page: at });

  if (page.error || page.status === null || page.status >= 400) {
    // A broken page is reported as broken links on the pages that point to it; only the start page gets its own issue.
    if (at === root) add({ rule: 'site-down', category: 'links', severity: 'critical', message: page.error ? `The site didn’t load: ${page.error.replace(/\.+$/, '')}.` : `The start page answers ${page.status}.` });
    return issues;
  }

  const crashes = new Set(page.pageErrors);
  for (const error of crashes) add({ rule: 'uncaught-exception', category: 'errors', severity: 'critical', target: error, message: error });
  for (const error of new Set(page.consoleErrors)) {
    if (RESOURCE_NOISE.test(error) || [...crashes].some((c) => error.includes(c))) continue;
    add({ rule: 'console-error', category: 'errors', severity: 'serious', target: error, message: error });
  }
  for (const f of page.failedRequests) {
    add({ rule: 'failed-request', category: 'errors', severity: 'serious', target: f.url, message: `${label(f.url, root)} (${f.status ?? f.reason}).` });
  }
  for (const v of page.a11y) {
    add({ rule: 'accessibility', category: 'accessibility', severity: v.impact, target: v.id, message: `${v.help} (${v.nodes} ${v.nodes === 1 ? 'element' : 'elements'}, rule ${v.id}).` });
  }
  if (page.loadMs > options.slowMs) {
    add({ rule: 'slow-page', category: 'performance', severity: page.loadMs > options.slowMs * 2 ? 'serious' : 'moderate', message: `Took ${(page.loadMs / 1000).toFixed(1)} s to load (limit ${(options.slowMs / 1000).toFixed(1)} s).` });
  }
  if (page.bytes > options.heavyBytes) {
    add({ rule: 'heavy-page', category: 'performance', severity: 'moderate', message: `Downloads ${kb(page.bytes)} (limit ${kb(options.heavyBytes)}).` });
  }
  // A missing <title> is already an accessibility failure (axe "document-title"), so it isn't reported twice.
  if (!page.description?.trim()) add({ rule: 'missing-description', category: 'basics', severity: 'minor', message: 'The page has no meta description.' });
  if (page.h1Count !== 1) add({ rule: 'heading-structure', category: 'basics', severity: 'minor', message: page.h1Count === 0 ? 'The page has no h1 heading.' : `The page has ${page.h1Count} h1 headings.` });
  return issues;
}

const ORDER: Record<Severity, number> = { critical: 0, serious: 1, moderate: 2, minor: 3 };

export function sortIssues(issues: Issue[]): Issue[] {
  return [...issues].sort((a, b) => ORDER[a.severity] - ORDER[b.severity] || a.page.localeCompare(b.page) || a.rule.localeCompare(b.rule) || (a.target ?? '').localeCompare(b.target ?? ''));
}

export function atLeast(severity: Severity, threshold: Severity): boolean {
  return ORDER[severity] <= ORDER[threshold];
}
