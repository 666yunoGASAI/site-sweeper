/**
 * The web version's guard, tested with a real browser.
 *
 * The secret server stands in for a private network. An attacker site tries every way to make
 * the sweeper's browser reach it. The guarded sweep must leave the secret server with zero
 * requests; an unguarded control sweep shows the same page does reach it, so a pass means
 * something.
 */
import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import net from 'node:net';
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sweep } from '../../src/crawler.js';
import { startGuardProxy } from '../../src/guard-proxy.js';
import type { GuardPolicy, LookupFn } from '../../src/guard.js';
import { memoryLimiter } from '../../src/limit.js';
import { createService, type SweepEvent } from '../../src/service.js';
import { DEFAULTS, type SweepOptions, type SweepResult } from '../../src/types.js';
import { startAttacker, startSecret, type Server } from '../fixture/attack.js';
import { answerKey, startFixture, type Fixture } from '../fixture/site.js';

let browser: Browser;
let secret: Server;
let attacker: Server;
let fixture: Fixture;

const lookup: LookupFn = async (host) => (host === 'evil.test' ? [{ address: '127.0.0.1', family: 4 }] : dnsLookup(host, { all: true }));

/** Public web rules, except the attacker site and the fixture count as "public" so they can be swept locally. */
const policy = (): GuardPolicy => {
  const fixturePort = new URL(fixture.url).port;
  return { ports: [80, 443], lookup, trusted: [`127.0.0.1:${attacker.port}`, `127.0.0.1:${fixturePort}`, `::1:${fixturePort}`] };
};

async function run(service: ReturnType<typeof createService>, url: string, ip = 'tester'): Promise<SweepEvent[]> {
  const reply = await service.handle({ method: 'POST', body: { url }, ip });
  if (reply.kind !== 'stream') throw new Error(`refused: ${JSON.stringify(reply.body)}`);
  const events: SweepEvent[] = [];
  await reply.run((e) => events.push(e));
  return events;
}

const resultOf = (events: SweepEvent[]): SweepResult => {
  const done = events.find((e) => e.type === 'done');
  if (!done || done.type !== 'done') throw new Error(`no result: ${JSON.stringify(events.at(-1))}`);
  return done.result;
};

beforeAll(async () => {
  browser = await chromium.launch();
  secret = await startSecret();
  attacker = await startAttacker(secret.port);
  fixture = await startFixture();
});

afterAll(async () => {
  await browser?.close();
  await secret?.close();
  await attacker?.close();
  await fixture?.close();
});

describe('a hostile site', () => {
  let attack: SweepResult;

  beforeAll(async () => {
    secret.hits.length = 0;
    const service = createService({ browser: async () => browser, policy: policy(), limiter: memoryLimiter({ limit: 99, windowMs: 1000 }), options: { checkExternal: true } });
    attack = resultOf(await run(service, `${attacker.origin}/`));
  });

  it('never gets a single request through to the private server', () => {
    expect(secret.hits).toEqual([]);
  });

  it('did try: the same sweep without the guard reaches the private server', async () => {
    secret.hits.length = 0;
    await sweep({ ...DEFAULTS, url: `${attacker.origin}/`, checkExternal: true }, browser);
    const tried = secret.hits.map((h) => h.split(' ')[1]);
    console.log(`unguarded control sweep reached the private server ${secret.hits.length} times`);
    for (const path of ['/robots.txt', '/redirected', '/meta', '/js', '/pixel.png', '/frame', '/style.css', '/fetch', '/beacon', '/ws', '/file.pdf', '/linked', '/by-name', '/decimal'])
      expect(tried, path).toContain(path);
    secret.hits.length = 0;
  });

  it('lists every address it refused, by the name the page used', () => {
    expect(attack.blocked?.map((b) => b.target).sort()).toEqual([`127.0.0.1:${secret.port}`, `[::1]:${secret.port}`, `evil.test:${secret.port}`, `localhost:${secret.port}`].sort());
    expect(new Set(attack.blocked?.map((b) => b.reason))).toEqual(new Set(['private']));
  });

  it('reports the links as leading to a private address, not as broken', () => {
    const links = attack.issues.filter((i) => i.rule === 'broken-link');
    expect(links.length).toBe(8);
    for (const i of links) expect(i.message, i.target).toMatch(/ leads to \S+:\d+, a private or internal address\./);
    expect(attack.issues.some((i) => /answers 403/.test(i.message))).toBe(false);
  });

  it("doesn't blame the redirecting pages for the block page they landed on", () => {
    const pages = attack.issues.filter((i) => /meta-refresh|js-redirect/.test(i.page));
    expect(pages).toEqual([]);
  });
});

describe('the guard proxy', () => {
  it('connects to the address it checked, so a DNS answer that changes (rebinding) gets nowhere', async () => {
    // The rebinding host first resolves to the trusted attacker, then to a private server on 127.0.0.2.
    const second = await startSecret('127.0.0.2', attacker.port);
    let lookups = 0;
    const flipping: LookupFn = async () => [{ address: lookups++ === 0 ? '127.0.0.1' : '127.0.0.2', family: 4 }];
    const proxy = await startGuardProxy({ ports: [80, 443], lookup: flipping, trusted: [`127.0.0.1:${attacker.port}`] });
    const port = Number(new URL(proxy.server).port);
    const status = await new Promise<number>((resolve, reject) =>
      http.get({ host: '127.0.0.1', port, path: `http://rebind.test:${attacker.port}/rebound`, headers: { Host: `rebind.test:${attacker.port}` } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      }).on('error', reject),
    );
    expect(status).toBe(200);
    expect(lookups).toBe(1);
    expect(second.hits).toEqual([]);
    expect(attacker.hits).toContain('GET /rebound');
    await proxy.close();
    await second.close();
  });

  async function connect(proxyServer: string, target: string): Promise<{ head: string; socket: net.Socket }> {
    const socket = net.connect(Number(new URL(proxyServer).port), '127.0.0.1');
    socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
    const head = await new Promise<string>((resolve) => socket.once('data', (d) => resolve(d.toString())));
    return { head, socket };
  }

  it('refuses HTTPS tunnels to private addresses before connecting', async () => {
    const proxy = await startGuardProxy(policy());
    secret.hits.length = 0;
    const { head, socket } = await connect(proxy.server, `127.0.0.1:${secret.port}`);
    expect(head).toMatch(/^HTTP\/1\.1 403/);
    socket.destroy();
    expect(secret.hits).toEqual([]);
    expect(proxy.blocked).toEqual([{ target: `127.0.0.1:${secret.port}`, reason: 'private' }]);
    await proxy.close();
  });

  it('tunnels to allowed sites', async () => {
    const proxy = await startGuardProxy(policy());
    const { head, socket } = await connect(proxy.server, `127.0.0.1:${attacker.port}`);
    expect(head).toMatch(/^HTTP\/1\.1 200/);
    socket.write(`GET /rebound HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
    const reply = await new Promise<string>((resolve) => {
      let text = '';
      socket.on('data', (d) => (text += d));
      socket.on('end', () => resolve(text));
    });
    expect(reply).toMatch(/^HTTP\/1\.1 200/);
    expect(reply).toContain('Reached the real site');
    await proxy.close();
  });

  it('answers 502 when an allowed site is down', async () => {
    const closed = await startSecret();
    const port = closed.port;
    await closed.close();
    const proxy = await startGuardProxy({ ports: [80, 443], trusted: [`127.0.0.1:${port}`] });
    const { head, socket } = await connect(proxy.server, `127.0.0.1:${port}`);
    expect(head).toMatch(/^HTTP\/1\.1 502/);
    socket.destroy();
    await proxy.close();
  });

  it('changes nothing about the results: the fixture still scores 100% recall and precision', async () => {
    const proxy = await startGuardProxy(policy());
    const options: SweepOptions = { ...DEFAULTS, url: fixture.url, slowMs: 1000, heavyBytes: 300_000, maxPages: 30, maxDepth: 4, checkExternal: true };
    const r = await sweep(options, browser, { proxy: proxy.server });
    await proxy.close();
    const key = (rule: string, page: string, target: string | undefined, severity: string) => `${rule} | ${page} | ${target ?? ''} | ${severity}`;
    const pathOf = (u: string) => {
      const x = new URL(u);
      return `${x.pathname}${x.search}${x.hash}`;
    };
    const got = r.issues.map((i) => key(i.rule, pathOf(i.page), i.target, i.severity)).sort();
    const want = answerKey(fixture, true).map((e) => key(e.rule, e.page, e.target, e.severity)).sort();
    expect(got).toEqual(want);
    expect(proxy.blocked).toEqual([]);
  });
});

describe('the web service', () => {
  const service = (options: Partial<SweepOptions> = {}, extra: Partial<Parameters<typeof createService>[0]> = {}) =>
    createService({ browser: async () => browser, policy: policy(), limiter: memoryLimiter({ limit: 99, windowMs: 1000 }), options: { slowMs: 1000, heavyBytes: 300_000, ...options }, ...extra });

  it('streams each page as it finishes, then the result, within the web limits', async () => {
    const events = await run(service(), fixture.url);
    expect(events[0]).toEqual({ type: 'start', site: `${fixture.url.replace(/\/?$/, '/')}`, maxPages: 10 });
    const pages = events.filter((e): e is Extract<SweepEvent, { type: 'page' }> => e.type === 'page');
    expect(pages.length).toBe(10);
    expect(pages.map((p) => p.done)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    for (const p of pages) expect(p.planned).toBeGreaterThanOrEqual(p.done);
    expect(pages.at(-1)!.planned).toBe(10);
    expect(events.at(-1)!.type).toBe('done');
    const result = resultOf(events);
    expect(result.pages).toHaveLength(10);
    expect(result.skipped.some((s) => s.reason === 'page-limit')).toBe(true);
    expect(result.options).toMatchObject({ maxPages: 10, maxDepth: 3, checkExternal: false, deadlineMs: 35_000 });
    expect(result.blocked).toEqual([]);
  });

  it('stops opening new pages when the time budget runs out, but always sweeps the start page', async () => {
    const result = resultOf(await run(service({ deadlineMs: 1 }), fixture.url));
    expect(result.pages.map((p) => p.url)).toEqual([fixture.url.replace(/\/?$/, '/')]);
    expect(result.skipped.filter((s) => s.reason === 'time-limit').length).toBeGreaterThan(0);
  });

  it('runs two sweeps side by side on one browser and turns a third away', async () => {
    const s = service({}, { maxConcurrent: 2 });
    const a = s.handle({ method: 'POST', body: { url: fixture.url }, ip: 'a' });
    const b = s.handle({ method: 'POST', body: { url: fixture.url }, ip: 'b' });
    const [ra, rb] = await Promise.all([a, b]);
    const c = await s.handle({ method: 'POST', body: { url: fixture.url }, ip: 'c' });
    expect(c).toMatchObject({ status: 503 });
    const collect = async (r: typeof ra) => {
      const events: SweepEvent[] = [];
      if (r.kind === 'stream') await r.run((e) => events.push(e));
      return events;
    };
    const [ea, eb] = await Promise.all([collect(ra), collect(rb)]);
    expect(resultOf(ea).pages).toHaveLength(10);
    expect(resultOf(eb).pages).toHaveLength(10);
    expect(s.running).toBe(0);
  });
});
