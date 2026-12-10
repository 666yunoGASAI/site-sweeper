export type Severity = 'critical' | 'serious' | 'moderate' | 'minor';
export const SEVERITIES: Severity[] = ['critical', 'serious', 'moderate', 'minor'];

export type Category = 'links' | 'errors' | 'accessibility' | 'performance' | 'basics';
export const CATEGORIES: Category[] = ['links', 'errors', 'accessibility', 'performance', 'basics'];

export interface Issue {
  rule: string;
  category: Category;
  severity: Severity;
  /** The page where the problem shows up. */
  page: string;
  message: string;
  /** What the problem is about: the broken link, the failing file, the axe rule… */
  target?: string;
}

export interface FailedRequest {
  url: string;
  status: number | null;
  reason: string;
}

export interface A11yViolation {
  id: string;
  impact: Severity;
  help: string;
  nodes: number;
}

export interface PageResult {
  url: string;
  status: number | null;
  /** Where the browser ended up after redirects. */
  finalUrl: string;
  loadMs: number;
  bytes: number;
  consoleErrors: string[];
  pageErrors: string[];
  failedRequests: FailedRequest[];
  /** Every link on the page, normalised. */
  links: string[];
  title: string;
  description: string | null;
  h1Count: number;
  a11y: A11yViolation[];
  /** Set when the page couldn't be loaded at all (timeout, connection refused…). */
  error?: string;
}

export interface LinkResult {
  url: string;
  status: number | null;
  error?: string;
  foundOn: string[];
}

export interface Skipped {
  url: string;
  reason: 'robots' | 'page-limit' | 'depth-limit' | 'external' | 'duplicate';
}

export interface SweepOptions {
  url: string;
  maxPages: number;
  maxDepth: number;
  concurrency: number;
  hashRoutes: boolean;
  checkExternal: boolean;
  respectRobots: boolean;
  slowMs: number;
  heavyBytes: number;
  timeoutMs: number;
}

export const DEFAULTS: Omit<SweepOptions, 'url'> = {
  maxPages: 50,
  maxDepth: 5,
  concurrency: 3,
  hashRoutes: true,
  checkExternal: false,
  respectRobots: true,
  slowMs: 3000,
  heavyBytes: 2_500_000,
  timeoutMs: 20_000,
};

export interface SweepResult {
  site: string;
  startedAt: string;
  finishedAt: string;
  options: SweepOptions;
  pages: PageResult[];
  links: LinkResult[];
  skipped: Skipped[];
  issues: Issue[];
}
