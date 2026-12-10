import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { isAllowed, parseRobots } from '../../src/robots.js';
import { isPage, label, normalise, sameSite } from '../../src/url.js';

const BASE = 'https://shop.example/products/';
const n = (href: string | null | undefined, hashRoutes = true) => normalise(href, BASE, { hashRoutes });

describe('normalising links', () => {
  it('resolves relative links', () => {
    expect(n('item-1')).toBe('https://shop.example/products/item-1');
    expect(n('../about')).toBe('https://shop.example/about');
    expect(n('//cdn.example/x.js')).toBe('https://cdn.example/x.js');
    expect(n('  /contact  ')).toBe('https://shop.example/contact');
  });

  it('ignores things that aren’t pages to visit', () => {
    for (const href of [null, undefined, '', '   ', '#', 'mailto:a@b.c', 'tel:+639171234567', 'SMS:123', 'javascript:void(0)', 'data:text/html,hi', 'ftp://x.y/z', 'http://[bad']) {
      expect(n(href), String(href)).toBeNull();
    }
  });

  it('drops tracking parameters and sorts the rest', () => {
    expect(n('/a?utm_source=x&UTM_Medium=y&fbclid=1&gclid=2&mc_cid=3&mc_eid=4')).toBe('https://shop.example/a');
    expect(n('/a?b=2&a=1&utm_campaign=z')).toBe('https://shop.example/a?a=1&b=2');
    expect(n('/a?utmost=1')).toBe('https://shop.example/a?utmost=1'); // not a tracking parameter
  });

  it('drops anchors but keeps hash routes', () => {
    expect(n('/page#section')).toBe('https://shop.example/page');
    expect(n('#/settings')).toBe('https://shop.example/products/#/settings');
    expect(n('#!/legacy')).toBe('https://shop.example/products/#!/legacy');
    expect(n('#/settings', false)).toBe('https://shop.example/products/');
  });

  it('is stable: normalising twice changes nothing (property)', () => {
    const path = fc.webPath();
    const query = fc.array(fc.tuple(fc.constantFrom('a', 'b', 'utm_source', 'page'), fc.string({ maxLength: 4 })), { maxLength: 4 });
    const hash = fc.constantFrom('', '#x', '#/route', '#!/r');
    fc.assert(
      fc.property(path, query, hash, fc.boolean(), (p, q, h, routes) => {
        const href = `${p}?${q.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')}${h}`;
        const once = normalise(href, BASE, { hashRoutes: routes });
        if (once === null) return;
        expect(normalise(once, BASE, { hashRoutes: routes })).toBe(once);
      }),
    );
  });

  it('knows the same site, files and short labels', () => {
    expect(sameSite('https://shop.example/a', 'https://shop.example/')).toBe(true);
    expect(sameSite('http://shop.example/a', 'https://shop.example/')).toBe(false);
    expect(sameSite('https://www.shop.example/a', 'https://shop.example/')).toBe(false);
    expect(isPage('https://x.y/guide.PDF')).toBe(false);
    expect(isPage('https://x.y/photo.jpeg')).toBe(false);
    expect(isPage('https://x.y/pdf-guide')).toBe(true);
    expect(isPage('https://x.y/page.html')).toBe(true);
    expect(label('https://shop.example/a?b=1#/c', 'https://shop.example/')).toBe('/a?b=1#/c');
    expect(label('https://elsewhere.example/x', 'https://shop.example/')).toBe('https://elsewhere.example/x');
  });
});

describe('robots.txt', () => {
  const ROBOTS = `
# comments are ignored
User-agent: *
Disallow: /private
Disallow: /*.json$
Allow: /private/press
Disallow:

User-agent: site-sweeper
User-agent: other-bot
Disallow: /drafts
`;

  it('uses the group written for us when there is one', () => {
    const r = parseRobots(ROBOTS);
    expect(isAllowed(r, '/drafts/1')).toBe(false);
    expect(isAllowed(r, '/private')).toBe(true); // our own group doesn't mention it
  });

  it('falls back to the * group', () => {
    const r = parseRobots(ROBOTS, 'some-crawler');
    expect(isAllowed(r, '/private/x')).toBe(false);
    expect(isAllowed(r, '/private/press/2026')).toBe(true); // the longer Allow wins
    expect(isAllowed(r, '/data.json')).toBe(false);
    expect(isAllowed(r, '/data.json?x=1')).toBe(true); // $ anchors the end
    expect(isAllowed(r, '/drafts')).toBe(true);
    expect(isAllowed(r, '/')).toBe(true);
  });

  it('on a tie between Allow and Disallow, allows', () => {
    const r = parseRobots('User-agent: *\nDisallow: /a\nAllow: /a\n');
    expect(isAllowed(r, '/a')).toBe(true);
  });

  it('treats wildcards and regex characters correctly', () => {
    const r = parseRobots('User-agent: *\nDisallow: /search*q=\nDisallow: /a.b(c)\n');
    expect(isAllowed(r, '/search?lang=en&q=shoes')).toBe(false);
    expect(isAllowed(r, '/search?lang=en')).toBe(true);
    expect(isAllowed(r, '/a.b(c)/x')).toBe(false);
    expect(isAllowed(r, '/aXb(c)')).toBe(true);
  });

  it('allows everything when robots.txt is empty or has no matching group', () => {
    expect(isAllowed(parseRobots(''), '/anything')).toBe(true);
    expect(isAllowed(parseRobots('User-agent: googlebot\nDisallow: /'), '/x')).toBe(true);
    expect(isAllowed(parseRobots('Disallow: /orphan-rule-without-agent'), '/orphan-rule-without-agent')).toBe(true);
  });

  it('a new User-agent line after rules starts a new group', () => {
    const r = parseRobots('User-agent: *\nDisallow: /a\nUser-agent: other\nDisallow: /b\n', 'x');
    expect(isAllowed(r, '/a')).toBe(false);
    expect(isAllowed(r, '/b')).toBe(true);
  });

  it('ignores unknown fields between agent lines and rules', () => {
    const r = parseRobots('User-agent: *\nCrawl-delay: 5\nDisallow: /slow\nSitemap: https://x.y/s.xml\n');
    expect(isAllowed(r, '/slow')).toBe(false);
  });
});
