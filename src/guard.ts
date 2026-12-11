/**
 * Keeps the public web version from being used against private networks (SSRF).
 *
 * Every address a sweep connects to has to be a public one on a web port (80 or 443).
 * The check runs on the resolved IP address, not the name, so a hostname that points
 * at 127.0.0.1 or the cloud metadata service (169.254.169.254) is refused too.
 */
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export type LookupFn = (hostname: string) => Promise<{ address: string; family: number }[]>;

export interface GuardPolicy {
  /** Ports a sweep may connect to. */
  ports: number[];
  /** Tests only: "address:port" pairs treated as public. Never set in production. */
  trusted?: string[];
  lookup?: LookupFn;
}

export const PUBLIC_WEB: GuardPolicy = { ports: [80, 443] };

export type Refusal = 'invalid' | 'scheme' | 'credentials' | 'too-long' | 'port' | 'private' | 'unresolved';

export const REFUSAL_MESSAGES: Record<Refusal, string> = {
  invalid: "That doesn't look like a web address. Try something like example.com.",
  scheme: 'Only http and https addresses can be swept.',
  credentials: "Addresses with a username or password in them can't be swept.",
  'too-long': 'That address is too long.',
  port: 'Only the standard web ports (80 and 443) can be swept here. Use the command-line version for other ports.',
  private: "That address points to a private or internal network, so it can't be swept from here. Use the command-line version for sites on your own machine or network.",
  unresolved: "Couldn't find that site. Check the address for typos.",
};

const MAX_URL_LENGTH = 2048;

// ---- Address classification ----

function v4ToInt(ip: string): number {
  return ip.split('.').reduce((n, part) => n * 256 + Number(part), 0);
}

/** Special-purpose IPv4 ranges (IANA registry): never reachable as a public website. */
const V4_BLOCKED: [string, number][] = [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, incl. cloud metadata 169.254.169.254
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.88.99.0', 24], // 6to4 relay
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, incl. broadcast
];

export function isPrivateV4(ip: string): boolean {
  const n = v4ToInt(ip);
  return V4_BLOCKED.some(([base, bits]) => {
    const size = 2 ** (32 - bits);
    const start = v4ToInt(base);
    return n >= start && n < start + size;
  });
}

/** "::ffff:7f00:1" → [0,0,0,0,0,0xffff,0x7f00,1]. Accepts an embedded dotted IPv4 tail. */
export function expandV6(ip: string): number[] {
  let text = ip.split('%')[0];
  const dotted = text.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const n = v4ToInt(dotted[1]);
    text = `${text.slice(0, -dotted[1].length)}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const [head, tail] = text.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const missing = 8 - left.length - right.length; // 0 when nothing was shortened
  return [...left, ...Array(missing).fill('0'), ...right].map((g) => parseInt(g, 16));
}

function embeddedV4(hi: number, lo: number): string {
  return [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff].join('.');
}

export function isPrivateV6(ip: string): boolean {
  const g = expandV6(ip);
  const zero = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);
  if (zero(0, 5) && g[5] === 0xffff) return isPrivateV4(embeddedV4(g[6], g[7])); // IPv4-mapped
  if (g[0] === 0x64 && g[1] === 0xff9b && zero(2, 6)) return isPrivateV4(embeddedV4(g[6], g[7])); // NAT64 well-known prefix
  if (g[0] < 0x100) return true; // ::/8 reserved: ::, ::1, IPv4-compatible, local-use NAT64…
  if (g[0] === 0x100 && zero(1, 4)) return true; // discard-only
  if (g[0] === 0x2002) return isPrivateV4(embeddedV4(g[1], g[2])); // 6to4
  if (g[0] === 0x2001 && g[1] < 0x200) return true; // IETF protocol assignments, incl. Teredo
  if (g[0] === 0x2001 && g[1] === 0xdb8) return true; // documentation
  if ((g[0] & 0xfe00) === 0xfc00) return true; // unique local
  if ((g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0) return true; // link-local, old site-local
  if ((g[0] & 0xff00) === 0xff00) return true; // multicast
  return false;
}

export function isPrivateAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return isPrivateV4(ip);
  if (family === 6) return isPrivateV6(ip);
  return true; // not an address at all: refuse
}

// ---- Vetting a host and port ----

export interface Address {
  address: string;
  family: number;
}

/** Every address checked, IPv4 first (serverless hosts often have no IPv6 route). */
export type Vetted = { ok: true; addresses: Address[] } | { ok: false; reason: Refusal };

const systemLookup: LookupFn = (hostname) => dnsLookup(hostname, { all: true, verbatim: true });

/** Resolves once and checks every address. The caller must connect to the address returned, not re-resolve. */
export async function vetHost(hostname: string, port: number, policy: GuardPolicy): Promise<Vetted> {
  const host = hostname.startsWith('[') ? hostname.slice(1, -1) : hostname;
  let addresses: Address[];
  if (isIP(host)) {
    addresses = [{ address: host, family: isIP(host) }];
  } else {
    try {
      addresses = await (policy.lookup ?? systemLookup)(host);
    } catch {
      return { ok: false, reason: 'unresolved' };
    }
    if (addresses.length === 0) return { ok: false, reason: 'unresolved' };
  }
  for (const { address } of addresses) {
    if (policy.trusted?.includes(`${address}:${port}`)) continue;
    if (isPrivateAddress(address)) return { ok: false, reason: 'private' };
    if (!policy.ports.includes(port)) return { ok: false, reason: 'port' };
  }
  return { ok: true, addresses: [...addresses].sort((x, y) => x.family - y.family) };
}

/** What a visitor typed → a sweepable URL, or why not. "example.com" is read as https://example.com/. */
export async function vetUrl(input: unknown, policy: GuardPolicy): Promise<{ ok: true; url: string } | { ok: false; reason: Refusal }> {
  if (typeof input !== 'string') return { ok: false, reason: 'invalid' };
  const text = input.trim();
  if (text.length > MAX_URL_LENGTH) return { ok: false, reason: 'too-long' };
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, reason: 'scheme' };
  if (url.username || url.password) return { ok: false, reason: 'credentials' };
  // A bare word like "intranet" is a typo or an internal name, not a public site. IPv6 hosts contain ':'.
  if (!url.hostname.includes('.') && !url.hostname.includes(':') && url.hostname !== 'localhost') return { ok: false, reason: 'invalid' };
  const vetted = await vetHost(url.hostname, portOf(url), policy);
  if (!vetted.ok) return vetted;
  url.hash = '';
  return { ok: true, url: url.toString() };
}

export function portOf(url: URL): number {
  return url.port ? Number(url.port) : url.protocol === 'https:' || url.protocol === 'wss:' ? 443 : 80;
}
