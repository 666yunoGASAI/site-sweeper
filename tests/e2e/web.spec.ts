import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page, type Route } from '@playwright/test';
import fs from 'node:fs';

const FIXTURE = 'http://localhost:4321';

async function sweep(page: Page, url: string) {
  await page.getByLabel('Website address').fill(url);
  await page.getByRole('button', { name: 'Sweep site' }).click();
}

async function axe(page: Page) {
  const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(', ')}`)).toEqual([]);
}

const ndjson = (lines: unknown[]) => lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
const fulfil = (route: Route, status: number, body: string, type = 'application/json') => route.fulfill({ status, body, contentType: type });

test.describe('a real sweep of the planted-problems site', () => {
  test('shows each page as it is swept, then the results', async ({ page }) => {
    const errors: string[] = [];
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    await page.goto('/');
    await sweep(page, FIXTURE);

    await expect(page.getByRole('button', { name: 'Sweeping…' })).toBeDisabled();
    await expect(page.getByLabel('Website address')).toBeDisabled();
    await expect(page.getByRole('status').filter({ hasText: /^Swept \d+ of 10 pages so far$/ })).toBeVisible();
    await expect(page.getByRole('list', { name: 'Pages swept so far' }).getByRole('listitem').first()).toContainText('/');

    const heading = page.getByRole('heading', { name: 'Results for localhost:4321' });
    await expect(heading).toBeFocused({ timeout: 60_000 });
    await expect(page.getByTestId('headline')).toHaveText(/^\d+ issues on \d+ pages \(.*critical.*\), 10 pages swept\.$/);
    await expect(page.getByRole('region', { name: 'Pages swept' }).getByRole('row')).toHaveCount(11);
    await expect(page.getByText('Past the 10-page limit of the web version: ')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sweep site' })).toBeEnabled();

    // Planted problems that are always within the first ten pages.
    await expect(page.getByRole('article').filter({ hasText: '/events' })).toContainText('Script crashed');
    await expect(page.getByRole('article').filter({ hasText: '/gallery' })).toContainText('Images must have alternative text');
    await expect(page.getByRole('article').filter({ hasText: '/untitled' })).toContainText('No meta description');
    expect(errors).toEqual([]);
  });

  test('filters by severity and category', async ({ page }) => {
    await page.goto('/');
    await sweep(page, FIXTURE);
    const shown = page.getByTestId('shown');
    await expect(shown).toHaveText(/^Showing (\d+) of \1 issues$/, { timeout: 60_000 });
    const total = Number((await shown.textContent())!.match(/of (\d+)/)![1]);
    const critical = page.getByRole('button', { name: /critical$/ });
    const criticalCount = Number(await critical.locator('.count').textContent());

    await critical.click();
    await expect(critical).toHaveAttribute('aria-pressed', 'false');
    await expect(shown).toHaveText(`Showing ${total - criticalCount} of ${total} issues`);
    await expect(page.locator('.tag.sev-critical')).toHaveCount(0);

    await critical.click();
    await page.getByLabel('Category').selectOption('accessibility');
    await expect(page.locator('.issue strong')).toHaveText(Array(await page.locator('.issue').count()).fill('Accessibility'));

    for (const s of ['critical', 'serious', 'moderate', 'minor']) {
      const b = page.getByRole('button', { name: new RegExp(`${s}$`) });
      if (await b.isEnabled()) await b.click();
    }
    await expect(page.getByText('No issues match these filters.')).toBeVisible();
  });

  test('downloads the HTML report and the raw data', async ({ page }) => {
    await page.goto('/');
    await sweep(page, FIXTURE);
    await expect(page.getByTestId('headline')).toBeVisible({ timeout: 60_000 });

    const [html] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download report' }).click()]);
    expect(html.suggestedFilename()).toMatch(/^site-sweeper-localhost_4321-\d{4}-\d{2}-\d{2}\.html$|^site-sweeper-localhost-4321-\d{4}-\d{2}-\d{2}\.html$/);
    const report = fs.readFileSync((await html.path())!, 'utf8');
    expect(report).toContain('Site Sweeper report');
    expect(report).toContain(await page.getByTestId('headline').textContent());

    const [json] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download data (JSON)' }).click()]);
    const data = JSON.parse(fs.readFileSync((await json.path())!, 'utf8'));
    expect(data.site).toBe(`${FIXTURE}/`);
    expect(data.pages).toHaveLength(10);
  });

  test('the results page passes its own accessibility check', async ({ page }) => {
    await page.goto('/');
    await sweep(page, FIXTURE);
    await expect(page.getByTestId('headline')).toBeVisible({ timeout: 60_000 });
    await page.locator('details').first().evaluate((d) => ((d as HTMLDetailsElement).open = true));
    await axe(page);
  });
});

test.describe('addresses the server refuses', () => {
  for (const [input, message] of [
    ['localhost:3000', /private or internal network/],
    ['http://169.254.169.254/latest/meta-data/', /private or internal network/],
    ['http://192.168.1.1/', /private or internal network/],
    ['ftp://example.com/', /Only http and https/],
    ['https://admin:hunter2@example.com/', /username or password/],
    ['not a website', /doesn't look like a web address/],
  ] as const) {
    test(`${input}`, async ({ page }) => {
      await page.goto('/');
      await sweep(page, input);
      const alert = page.getByRole('alert');
      await expect(alert).toHaveText(message);
      const field = page.getByLabel('Website address');
      await expect(field).toHaveAttribute('aria-invalid', 'true');
      await expect(field).toHaveAccessibleDescription(message);
      await expect(field).toBeFocused();
      await expect(page.getByRole('progressbar')).toHaveCount(0);
    });
  }

  test('an empty box is caught before anything is sent', async ({ page }) => {
    let sent = false;
    await page.route('**/api/sweep', (r) => ((sent = true), r.continue()));
    await page.goto('/');
    await page.getByRole('button', { name: 'Sweep site' }).click();
    await expect(page.getByRole('alert')).toHaveText('Enter the address of the site to sweep, like example.com.');
    expect(sent).toBe(false);
  });
});

test.describe('when the service has a problem', () => {
  test('rate limit: says when to come back', async ({ page }) => {
    await page.route('**/api/sweep', (r) => fulfil(r, 429, JSON.stringify({ code: 'rate-limit', error: "You've used all 5 sweeps for this hour. Try again in 25 minutes." })));
    await page.goto('/');
    await sweep(page, 'example.com');
    await expect(page.getByRole('alert')).toHaveText("You've used all 5 sweeps for this hour. Try again in 25 minutes.");
    await expect(page.getByRole('button', { name: 'Sweep site' })).toBeEnabled();
  });

  test('busy', async ({ page }) => {
    await page.route('**/api/sweep', (r) => fulfil(r, 503, JSON.stringify({ code: 'busy', error: 'Site Sweeper is busy with other sweeps right now. Try again in a minute.' })));
    await page.goto('/');
    await sweep(page, 'example.com');
    await expect(page.getByRole('alert')).toHaveText(/busy with other sweeps/);
  });

  test('offline', async ({ page }) => {
    await page.route('**/api/sweep', (r) => r.abort('internetdisconnected'));
    await page.goto('/');
    await sweep(page, 'example.com');
    await expect(page.getByRole('alert')).toHaveText("Couldn't reach Site Sweeper. Check your connection and try again.");
  });

  test('a platform error page', async ({ page }) => {
    await page.route('**/api/sweep', (r) => fulfil(r, 504, '<html>Gateway Timeout</html>', 'text/html'));
    await page.goto('/');
    await sweep(page, 'example.com');
    await expect(page.getByRole('alert')).toHaveText('Site Sweeper answered with an error (504). Try again in a minute.');
  });

  test('runs out of time partway: keeps the pages it did sweep', async ({ page }) => {
    await page.route('**/api/sweep', (r) =>
      fulfil(
        r,
        200,
        ndjson([
          { type: 'start', site: 'https://example.com/', maxPages: 10 },
          { type: 'page', url: 'https://example.com/', status: 200, loadMs: 850, done: 1, planned: 4 },
          { type: 'page', url: 'https://example.com/shop', status: 500, loadMs: 12_400, done: 2, planned: 4 },
          { type: 'error', message: 'The sweep ran out of time before it finished. The site may be very slow; try again, or use the command-line version for big sites.' },
        ]),
        'application/x-ndjson',
      ),
    );
    await page.goto('/');
    await sweep(page, 'example.com');
    const failed = page.getByRole('alert');
    await expect(failed).toContainText('The sweep didn’t finish');
    await expect(failed).toContainText('ran out of time');
    await expect(failed).toBeFocused();
    await expect(page.getByRole('status')).toHaveText('Swept 2 pages before stopping');
    const rows = page.getByRole('list', { name: 'Pages swept so far' }).getByRole('listitem');
    await expect(rows).toHaveText([/200\s*\/\s*850 ms/, /500\s*\/shop\s*12\.4 s/]);
    await axe(page);
  });

  test('the connection drops before the result', async ({ page }) => {
    await page.route('**/api/sweep', (r) => fulfil(r, 200, ndjson([{ type: 'start', site: 'https://example.com/', maxPages: 10 }]), 'application/x-ndjson'));
    await page.goto('/');
    await sweep(page, 'example.com');
    await expect(page.getByRole('alert')).toContainText('The connection closed before the sweep finished');
  });

  test('a site with no issues gets an all-clear', async ({ page }) => {
    const result = {
      site: 'https://example.com/',
      startedAt: '2026-12-10T00:00:00.000Z',
      finishedAt: '2026-12-10T00:00:05.000Z',
      options: {},
      pages: [{ url: 'https://example.com/', finalUrl: 'https://example.com/', status: 200, loadMs: 640, bytes: 51200, consoleErrors: [], pageErrors: [], failedRequests: [], links: [], title: 'Example', description: 'x', h1Count: 1, a11y: [] }],
      links: [],
      skipped: [],
      issues: [],
      blocked: [],
    };
    await page.route('**/api/sweep', (r) => fulfil(r, 200, ndjson([{ type: 'start', site: result.site, maxPages: 10 }, { type: 'done', result }]), 'application/x-ndjson'));
    await page.goto('/');
    await sweep(page, 'example.com');
    await expect(page.getByTestId('headline')).toHaveText('All clear: 1 page swept, no issues.');
    await expect(page.getByRole('group', { name: 'Show severity' })).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Pages swept' })).toContainText('clean');
    await expect(page.getByRole('heading', { name: 'Not swept' })).toHaveCount(0);
  });
});

test.describe('the page itself', () => {
  test('passes an accessibility check', async ({ page }) => {
    await page.goto('/');
    await axe(page);
  });

  test('works from the keyboard', async ({ page }, info) => {
    test.skip(info.project.name === 'mobile-chrome', 'phones have no Tab key');
    await page.goto('/');
    await page.keyboard.press('Tab'); // wordmark
    await page.keyboard.press('Tab'); // GitHub
    await page.keyboard.press('Tab');
    await expect(page.getByLabel('Website address')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: 'Sweep site' })).toBeFocused();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter'); // the example link
    await expect(page.getByLabel('Website address')).toHaveValue('bracket-lord.vercel.app');
    await page.route('**/api/sweep', (r) => fulfil(r, 429, JSON.stringify({ code: 'rate-limit', error: 'Limit reached.' })));
    await page.getByLabel('Website address').press('Enter');
    await expect(page.getByRole('alert')).toHaveText('Limit reached.');
  });

  test('a link can prefill the address without starting a sweep', async ({ page }) => {
    let sent = false;
    await page.route('**/api/sweep', (r) => ((sent = true), r.continue()));
    await page.goto('/?url=bracket-lord.vercel.app');
    await expect(page.getByLabel('Website address')).toHaveValue('bracket-lord.vercel.app');
    await page.waitForTimeout(300);
    expect(sent).toBe(false);
  });

  test('sends the same security headers as Vercel, and the page works under them', async ({ page }) => {
    const csp: string[] = [];
    page.on('console', (m) => /Content Security Policy/i.test(m.text()) && csp.push(m.text()));
    const res = await page.goto('/');
    expect(res!.headers()['content-security-policy']).toContain("default-src 'self'");
    expect(res!.headers()['x-frame-options']).toBe('DENY');
    await expect(page.getByRole('heading', { level: 1 })).toHaveCSS('font-family', /Archivo Variable/);
    expect(await page.evaluate(() => document.fonts.check('800 1rem "Archivo Variable"'))).toBe(true);
    expect(csp).toEqual([]);
  });
});
