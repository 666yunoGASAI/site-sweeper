/**
 * A small website with problems planted on purpose, and an answer key listing every one.
 * The sweeper must find all of them (recall) and nothing else (precision).
 *
 * It also has traps for a naive crawler: an endless calendar, a redirect to a page already seen,
 * tracking parameters, mailto/tel links, an anchor link, a page robots.txt forbids, and a
 * single-page app with hash routes.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Severity } from '../../src/types.js';

export const SLOW_MS = 1600;
export const BIG_JS_BYTES = 400_000;

interface PageOptions {
  title?: string | null;
  description?: string | null;
  h1?: string | null;
  head?: string;
}

function page(body: string, o: PageOptions = {}): string {
  const title = o.title === undefined ? 'Fixture page' : o.title;
  const description = o.description === undefined ? 'A page of the Site Sweeper fixture.' : o.description;
  const h1 = o.h1 === undefined ? 'Fixture page' : o.h1;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">${title === null ? '' : `<title>${title}</title>`}${
    description === null ? '' : `<meta name="description" content="${description}">`
  }${o.head ?? ''}</head><body><main>${h1 === null ? '' : `<h1>${h1}</h1>`}${body}</main></body></html>`;
}

const links = (hrefs: string[]) => `<ul>${hrefs.map((h) => `<li><a href="${h}">${h.replace(/^\W+/, '') || 'home'}</a></li>`).join('')}</ul>`;

export interface Fixture {
  /** The site, at http://localhost:port */
  url: string;
  /** The same server reached as http://127.0.0.1:port: a different origin, so it counts as another site. */
  external: string;
  /** Every path requested, in order. */
  requests: string[];
  close: () => Promise<void>;
}

export async function startFixture(port = 0): Promise<Fixture> {
  const requests: string[] = [];
  let externalBase = '';

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    requests.push(`${url.pathname}${url.search}`);
    const send = (status: number, body: string | Buffer, type = 'text/html; charset=utf-8', extra: Record<string, string> = {}) => {
      res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', ...extra });
      res.end(req.method === 'HEAD' ? undefined : body);
    };
    const p = url.pathname;

    if (p === '/robots.txt') return send(200, 'User-agent: *\nDisallow: /private\n', 'text/plain');
    if (p === '/') {
      return send(
        200,
        page(
          links([
            '/about',
            '/about?utm_source=newsletter',
            '/products',
            '/blog',
            '/news',
            '/events',
            '/gallery',
            '/slow',
            '/heavy',
            '/untitled',
            '/shop',
            '/old',
            '/app',
            '/docs/guide.pdf',
            '/docs/missing.pdf',
            'mailto:hello@example.com',
            'tel:+639171234567',
            '#top',
            `${externalBase}/ok`,
            `${externalBase}/gone`,
            '/calendar?month=1',
          ]),
          { h1: 'Fixture home' },
        ),
      );
    }
    if (p === '/about') return send(200, page(links(['/', '/contact', '/private']), { h1: 'About' }));
    if (p === '/contact') return send(200, page(links(['/', 'mailto:hello@example.com']), { h1: 'Contact' }));
    if (p === '/private') return send(200, page('Secret', { h1: 'Private' }));
    if (p === '/products') return send(200, page(links(['/products/1', '/products/2']), { h1: 'Products' }));
    if (p === '/products/1' || p === '/products/2') return send(200, page(links(['/products']), { h1: `Product ${p.at(-1)}` }));
    if (p === '/blog') return send(200, page(links(['/', '/blog/missing']), { h1: 'Blog' }));
    if (p === '/news') return send(200, page('<script>console.error("News feed failed to load")</script>', { h1: 'News' }));
    if (p === '/events') return send(200, page('<script>window.calendar.render()</script>', { h1: 'Events' }));
    if (p === '/gallery') return send(200, page('<img src="/img/missing.png" alt="Store front"><img src="/img/ok.svg">', { h1: 'Gallery' }));
    if (p === '/img/ok.svg') return send(200, '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>', 'image/svg+xml');
    if (p === '/slow') {
      setTimeout(() => send(200, page('Finally.', { h1: 'Slow' })), SLOW_MS);
      return;
    }
    if (p === '/heavy') return send(200, page('<script src="/big.js"></script>', { h1: 'Heavy' }));
    if (p === '/big.js') return send(200, `/*${'x'.repeat(BIG_JS_BYTES)}*/`, 'text/javascript');
    if (p === '/untitled') return send(200, page('<p>No title, no description, no heading.</p>', { title: null, description: null, h1: null }));
    if (p === '/shop') return send(500, page('Server error', { h1: 'Error' }));
    if (p === '/old') return send(301, '', 'text/html', { Location: '/about' });
    if (p === '/app') {
      // A tiny single-page app with hash routes; the settings route logs an error.
      return send(
        200,
        page(
          `<nav><a href="#/home">Home</a> <a href="#/settings">Settings</a> <a href="#content">Skip</a></nav><section id="content"></section>
<script>
function render() {
  var route = location.hash || '#/home';
  document.getElementById('content').textContent = 'Route ' + route;
  if (route === '#/settings') console.error('Settings failed to load');
}
window.addEventListener('hashchange', render); render();
</script>`,
          { h1: 'App' },
        ),
      );
    }
    if (p === '/calendar') {
      const month = Number(url.searchParams.get('month') ?? 1);
      return send(200, page(links([`/calendar?month=${month + 1}`]), { h1: `Month ${month}`, title: `Month ${month}` }));
    }
    if (p === '/docs/guide.pdf') return send(200, Buffer.from('%PDF-1.4 fixture'), 'application/pdf');
    if (p === '/ok') return send(200, page('Another site', { h1: 'Elsewhere' }));
    return send(404, page('Not found', { h1: 'Not found' }));
  });

  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  const { port: actual } = server.address() as AddressInfo;
  externalBase = `http://127.0.0.1:${actual}`;
  return {
    url: `http://localhost:${actual}/`,
    external: externalBase,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/** Every planted problem: rule, page (path) and target. */
export interface Expected {
  rule: string;
  page: string;
  target?: string;
  severity: Severity;
}

export function answerKey(f: Fixture, withExternal: boolean): Expected[] {
  const site = f.url.replace(/\/$/, '');
  const key: Expected[] = [
    { rule: 'broken-link', page: '/blog', target: `${site}/blog/missing`, severity: 'serious' },
    { rule: 'broken-link', page: '/', target: `${site}/shop`, severity: 'critical' },
    { rule: 'broken-link', page: '/', target: `${site}/docs/missing.pdf`, severity: 'serious' },
    { rule: 'console-error', page: '/news', target: 'News feed failed to load', severity: 'serious' },
    { rule: 'uncaught-exception', page: '/events', target: "Cannot read properties of undefined (reading 'render')", severity: 'critical' },
    { rule: 'failed-request', page: '/gallery', target: `${site}/img/missing.png`, severity: 'serious' },
    { rule: 'accessibility', page: '/gallery', target: 'image-alt', severity: 'critical' },
    { rule: 'slow-page', page: '/slow', severity: 'moderate' },
    { rule: 'heavy-page', page: '/heavy', severity: 'moderate' },
    { rule: 'accessibility', page: '/untitled', target: 'document-title', severity: 'serious' },
    { rule: 'missing-description', page: '/untitled', severity: 'minor' },
    { rule: 'heading-structure', page: '/untitled', severity: 'minor' },
    { rule: 'console-error', page: '/app#/settings', target: 'Settings failed to load', severity: 'serious' },
  ];
  if (withExternal) key.push({ rule: 'broken-link', page: '/', target: `${f.external}/gone`, severity: 'serious' });
  return key;
}
