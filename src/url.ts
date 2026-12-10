/**
 * Deciding which links are the same page, which are pages at all, and which belong to the site.
 */

const IGNORED_SCHEMES = /^(mailto|tel|sms|javascript|data|blob|about|file|ftp):/i;
const TRACKING = /^(utm_[a-z]+|fbclid|gclid|mc_cid|mc_eid)$/i;
const FILE_EXTENSIONS = /\.(pdf|zip|rar|7z|gz|png|jpe?g|gif|webp|avif|svg|ico|mp3|mp4|webm|mov|wav|docx?|xlsx?|pptx?|csv|txt|json|xml|woff2?|ttf|css|js)$/i;

export interface NormaliseOptions {
  /** Treat "#/something" as its own page (single-page apps with hash routing). */
  hashRoutes: boolean;
}

/**
 * Turns an href into one canonical absolute URL, or null if it isn't something to visit.
 *  - mailto:, tel:, javascript: and plain "#" links are ignored
 *  - tracking parameters (utm_*, fbclid…) are dropped, so ?utm_source=x isn't a new page
 *  - "#section" anchors are dropped; "#/route" is kept when hash routes are on
 */
export function normalise(href: string | null | undefined, base: string, options: NormaliseOptions): string | null {
  if (href === null || href === undefined) return null;
  const raw = href.trim();
  if (raw === '' || raw === '#' || IGNORED_SCHEMES.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw, base);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  for (const key of [...url.searchParams.keys()]) if (TRACKING.test(key)) url.searchParams.delete(key);
  url.searchParams.sort();
  const keepHash = options.hashRoutes && /^#!?\//.test(url.hash);
  if (!keepHash) url.hash = '';
  return url.toString();
}

export function sameSite(url: string, root: string): boolean {
  return new URL(url).origin === new URL(root).origin;
}

/** Links to files (PDFs, images…) are checked, but not opened as pages. */
export function isPage(url: string): boolean {
  return !FILE_EXTENSIONS.test(new URL(url).pathname);
}

/** Short label for reports: path + query + hash route on the same site, full URL elsewhere. */
export function label(url: string, root: string): string {
  if (!sameSite(url, root)) return url;
  const u = new URL(url);
  return `${u.pathname}${u.search}${u.hash}` || '/';
}
