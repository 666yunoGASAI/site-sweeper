import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { expandV6, isPrivateAddress, isPrivateV4, isPrivateV6, portOf, REFUSAL_MESSAGES, vetHost, vetUrl, type GuardPolicy, type LookupFn } from '../../src/guard.js';

const fakeDns =
  (table: Record<string, string[]>): LookupFn =>
  async (host) => {
    const found = table[host];
    if (!found) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
    return found.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  };

const policy = (over: Partial<GuardPolicy> = {}): GuardPolicy => ({
  ports: [80, 443],
  lookup: fakeDns({
    'example.com': ['93.184.216.34'],
    'dual.example': ['2606:2800:220:1:248:1893:25c8:1946', '93.184.216.34'],
    'metadata.example': ['169.254.169.254'],
    'mixed.example': ['93.184.216.34', '10.0.0.7'],
    'v6-local.example': ['fd00::1'],
    'empty.example': [],
    localhost: ['::1', '127.0.0.1'],
  }),
  ...over,
});

describe('IPv4 ranges', () => {
  // [first address in range, last address, address just outside]
  const edges: [string, string, string][] = [
    ['0.0.0.0', '0.255.255.255', '1.0.0.0'],
    ['10.0.0.0', '10.255.255.255', '11.0.0.0'],
    ['100.64.0.0', '100.127.255.255', '100.128.0.0'],
    ['127.0.0.0', '127.255.255.255', '128.0.0.0'],
    ['169.254.0.0', '169.254.255.255', '169.255.0.0'],
    ['172.16.0.0', '172.31.255.255', '172.32.0.0'],
    ['192.0.0.0', '192.0.0.255', '192.0.1.0'],
    ['192.0.2.0', '192.0.2.255', '192.0.3.0'],
    ['192.88.99.0', '192.88.99.255', '192.88.100.0'],
    ['192.168.0.0', '192.168.255.255', '192.169.0.0'],
    ['198.18.0.0', '198.19.255.255', '198.20.0.0'],
    ['198.51.100.0', '198.51.100.255', '198.51.101.0'],
    ['203.0.113.0', '203.0.113.255', '203.0.114.0'],
    ['224.0.0.0', '239.255.255.255', '223.255.255.255'],
    ['240.0.0.0', '255.255.255.255', '223.255.255.254'],
  ];
  it.each(edges)('%s – %s is private; %s is not', (first, last, outside) => {
    expect(isPrivateV4(first)).toBe(true);
    expect(isPrivateV4(last)).toBe(true);
    expect(isPrivateV4(outside)).toBe(false);
  });

  it('just below each range is public too', () => {
    for (const ip of ['9.255.255.255', '100.63.255.255', '126.255.255.255', '169.253.255.255', '172.15.255.255', '192.167.255.255', '198.17.255.255', '203.0.112.255'])
      expect(isPrivateV4(ip), ip).toBe(false);
  });

  it('treats real public addresses as public', () => {
    for (const ip of ['8.8.8.8', '1.1.1.1', '76.76.21.21', '93.184.216.34', '151.101.1.69']) expect(isPrivateAddress(ip), ip).toBe(false);
  });

  it('catches the cloud metadata address', () => {
    expect(isPrivateAddress('169.254.169.254')).toBe(true);
  });
});

describe('IPv6', () => {
  it('expands shorthand, including an IPv4 tail', () => {
    expect(expandV6('::1')).toEqual([0, 0, 0, 0, 0, 0, 0, 1]);
    expect(expandV6('fe80::1:2')).toEqual([0xfe80, 0, 0, 0, 0, 0, 1, 2]);
    expect(expandV6('2001:db8:1:2:3:4:5:6')).toEqual([0x2001, 0xdb8, 1, 2, 3, 4, 5, 6]);
    expect(expandV6('::ffff:127.0.0.1')).toEqual([0, 0, 0, 0, 0, 0xffff, 0x7f00, 1]);
    expect(expandV6('1::')).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
    expect(expandV6('FE80::1%eth0')).toEqual([0xfe80, 0, 0, 0, 0, 0, 0, 1]);
  });

  it.each([
    ['::', 'unspecified'],
    ['::1', 'loopback'],
    ['::127.0.0.1', 'IPv4-compatible'],
    ['::ffff:127.0.0.1', 'IPv4-mapped loopback'],
    ['::ffff:7f00:1', 'IPv4-mapped loopback, hex'],
    ['::ffff:a9fe:a9fe', 'IPv4-mapped metadata'],
    ['64:ff9b::a00:1', 'NAT64 of 10.0.0.1'],
    ['64:ff9b:1::1', 'local-use NAT64'],
    ['2002:7f00:1::', '6to4 of 127.0.0.1'],
    ['2001::1', 'Teredo'],
    ['2001:1ff::1', 'IETF assignment'],
    ['2001:db8::1', 'documentation'],
    ['100::1', 'discard-only'],
    ['fc00::1', 'unique local'],
    ['fdff:ffff::1', 'unique local'],
    ['fe80::1', 'link-local'],
    ['febf::1', 'link-local, last block'],
    ['fec0::1', 'old site-local'],
    ['ff02::1', 'multicast'],
    ['::1:7f00:1', 'reserved ::/8'],
    ['ff::1', 'reserved ::/8, last block'],
    ['64:ff9b:0:1::a00:1', 'NAT64 with a non-zero middle'],
    ['64:ff9b::1:0:a00:1', 'NAT64 with a non-zero middle'],
    ['64:ff9b::1:a00:1', 'NAT64 with a non-zero middle'],
    ['::1:808:808', 'reserved ::/8, even with a public-looking tail'],
    ['64:ff9b:1::808:808', 'local-use NAT64, even with a public-looking tail'],
  ])('private: %s, %s', (ip) => expect(isPrivateV6(ip)).toBe(true));

  it.each([
    ['2606:4700:4700::1111', 'Cloudflare DNS'],
    ['2001:4860:4860::8888', 'Google DNS'],
    ['::ffff:8.8.8.8', 'IPv4-mapped public'],
    ['64:ff9b::808:808', 'NAT64 of 8.8.8.8'],
    ['2002:808:808::', '6to4 of 8.8.8.8'],
    ['2001:200::1', 'just past the IETF block'],
    ['100:0:0:1::1', 'just past discard-only'],
    ['fe00::1', 'between unique local and link-local'],
    ['100:1::1', 'past discard-only'],
    ['100:0:1::1', 'past discard-only'],
    ['2606:4700::ffff:a00:1', 'ffff in the middle of a public address'],
    ['2606:ff9b::a00:1', 'ff9b in the middle of a public address'],
    ['2606:db8::1', 'db8 in the middle of a public address'],
        ['fbff::1', 'just below unique local'],
    ['fe7f::1', 'just below link-local'],
  ])('public: %s, %s', (ip) => expect(isPrivateV6(ip)).toBe(false));

  it('an IPv4-mapped address gets the same verdict as the IPv4 address', () => {
    fc.assert(
      fc.property(fc.ipV4(), (v4) => {
        expect(isPrivateV6(`::ffff:${v4}`)).toBe(isPrivateV4(v4));
      }),
    );
  });

  it('refuses anything that is not an address', () => {
    expect(isPrivateAddress('example.com')).toBe(true);
    expect(isPrivateAddress('zz::1')).toBe(true);
    expect(isPrivateAddress('')).toBe(true);
  });
});

describe('vetHost', () => {
  it('lets a public site through, IPv4 first', async () => {
    expect(await vetHost('example.com', 443, policy())).toEqual({ ok: true, addresses: [{ address: '93.184.216.34', family: 4 }] });
    const dual = await vetHost('dual.example', 443, policy());
    expect(dual.ok && dual.addresses.map((a) => a.family)).toEqual([4, 6]);
  });

  it('refuses a name that resolves to a private address', async () => {
    expect(await vetHost('metadata.example', 80, policy())).toEqual({ ok: false, reason: 'private' });
    expect(await vetHost('v6-local.example', 80, policy())).toEqual({ ok: false, reason: 'private' });
    expect(await vetHost('localhost', 80, policy())).toEqual({ ok: false, reason: 'private' });
  });

  it('refuses when any one of the addresses is private', async () => {
    expect(await vetHost('mixed.example', 443, policy())).toEqual({ ok: false, reason: 'private' });
  });

  it('checks address literals without looking them up, brackets and all', async () => {
    const lookup = async () => {
      throw new Error('should not be called');
    };
    expect(await vetHost('127.0.0.1', 80, policy({ lookup }))).toEqual({ ok: false, reason: 'private' });
    expect(await vetHost('[::1]', 80, policy({ lookup }))).toEqual({ ok: false, reason: 'private' });
    expect(await vetHost('8.8.8.8', 443, policy({ lookup }))).toEqual({ ok: true, addresses: [{ address: '8.8.8.8', family: 4 }] });
  });

  it('only allows the web ports', async () => {
    expect(await vetHost('example.com', 22, policy())).toEqual({ ok: false, reason: 'port' });
    expect(await vetHost('example.com', 8080, policy())).toEqual({ ok: false, reason: 'port' });
    expect((await vetHost('example.com', 80, policy())).ok).toBe(true);
  });

  it('says "private" before "port" when both apply', async () => {
    expect(await vetHost('127.0.0.1', 6379, policy())).toEqual({ ok: false, reason: 'private' });
  });

  it("refuses names that don't resolve", async () => {
    expect(await vetHost('nope.example', 443, policy())).toEqual({ ok: false, reason: 'unresolved' });
    expect(await vetHost('empty.example', 443, policy())).toEqual({ ok: false, reason: 'unresolved' });
  });

  it('trusts only the exact address and port a test lists', async () => {
    const p = policy({ trusted: ['127.0.0.1:4321'] });
    expect((await vetHost('127.0.0.1', 4321, p)).ok).toBe(true);
    expect(await vetHost('127.0.0.1', 4322, p)).toEqual({ ok: false, reason: 'private' });
    expect(await vetHost('localhost', 4321, p)).toEqual({ ok: false, reason: 'private' }); // ::1:4321 isn't trusted
    expect((await vetHost('localhost', 4321, policy({ trusted: ['127.0.0.1:4321', '::1:4321'] }))).ok).toBe(true);
  });
});

describe('vetUrl', () => {
  it('reads a bare domain as https and drops the fragment', async () => {
    expect(await vetUrl('example.com', policy())).toEqual({ ok: true, url: 'https://example.com/' });
    expect(await vetUrl('  http://example.com/shop?x=1#top ', policy())).toEqual({ ok: true, url: 'http://example.com/shop?x=1' });
  });

  it.each<[unknown, string]>([
    [undefined, 'invalid'],
    [42, 'invalid'],
    ['', 'invalid'],
    ['   ', 'invalid'],
    ['not a url', 'invalid'],
    ['intranet', 'invalid'],
    ['http://', 'invalid'],
    ['ftp://example.com/', 'scheme'],
    ['file:///etc/passwd', 'scheme'],
    ['javascript://example.com/%0aalert(1)', 'scheme'],
    ['https://user:pass@example.com/', 'credentials'],
    ['https://user@example.com/', 'credentials'],
    [`https://example.com/${'a'.repeat(2048)}`, 'too-long'],
    ['https://example.com:8443/', 'port'],
    ['http://localhost:3000/', 'private'],
    ['localhost', 'private'],
    ['http://127.0.0.1/', 'private'],
    ['http://2130706433/', 'private'], // 127.0.0.1 written as one number
    ['http://0x7f.1/', 'private'], // 127.0.0.1 in hex shorthand
    ['http://[::ffff:127.0.0.1]/', 'private'],
    ['http://169.254.169.254/latest/meta-data/', 'private'],
    ['metadata.example', 'private'],
    ['nope.example', 'unresolved'],
    ['h2c://example.com/', 'scheme'],
  ])('refusal case %#', async (input, reason) => {
    expect(await vetUrl(input, policy()), String(input)).toEqual({ ok: false, reason });
  });

  it('only treats a scheme at the very start as a scheme', async () => {
    expect(await vetUrl('example.com/?next=https://other.example', policy())).toEqual({ ok: true, url: 'https://example.com/?next=https://other.example' });
  });

  it('uses the real resolver when none is given', async () => {
    expect(await vetHost('localhost', 80, { ports: [80, 443] })).toEqual({ ok: false, reason: 'private' });
    expect(await vetUrl('localhost', { ports: [80, 443] })).toEqual({ ok: false, reason: 'private' });
  });

  it('accepts exactly the maximum length', async () => {
    const base = 'https://example.com/';
    expect((await vetUrl(base + 'a'.repeat(2048 - base.length), policy())).ok).toBe(true);
  });

  it('has a message for every refusal', () => {
    for (const message of Object.values(REFUSAL_MESSAGES)) expect(message).toMatch(/\.$/);
  });
});

describe('portOf', () => {
  it('fills in the default port for each scheme', () => {
    expect(portOf(new URL('http://a.example/'))).toBe(80);
    expect(portOf(new URL('https://a.example/'))).toBe(443);
    expect(portOf(new URL('ws://a.example/'))).toBe(80);
    expect(portOf(new URL('wss://a.example/'))).toBe(443);
    expect(portOf(new URL('https://a.example:8443/'))).toBe(8443);
  });
});
