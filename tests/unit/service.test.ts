import serverlessChromium from '@sparticuz/chromium';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Browser } from 'playwright-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Blocked } from '../../src/guard-proxy.js';
import { REFUSAL_MESSAGES, type GuardPolicy } from '../../src/guard.js';
import type { Limiter } from '../../src/limit.js';
import net from 'node:net';
import { clientIp, createService, explainBlocked, handleNode, readBody, respond, safeArgs, sharedBrowser, SWEEPS_PER_HOUR, UNSAFE_FLAGS, waitText, type Reply, type SweepEvent } from '../../src/service.js';
import { DEFAULTS, type Issue, type PageResult, type SweepResult } from '../../src/types.js';

const policy: GuardPolicy = {
  ports: [80, 443],
  lookup: async (host) => {
    const table: Record<string, string> = { 'example.com': '93.184.216.34', 'internal.example': '10.1.2.3' };
    if (!table[host]) throw new Error('ENOTFOUND');
    return [{ address: table[host], family: 4 }];
  },
};

const allow = (): Limiter & { take: ReturnType<typeof vi.fn> } => ({ take: vi.fn(async () => ({ ok: true, remaining: 4, retryAfter: 0 })) });
const hangingBrowser = { newContext: () => new Promise(() => {}) } as unknown as Browser;

const service = (over: Partial<Parameters<typeof createService>[0]> = {}) =>
  createService({ browser: async () => hangingBrowser, policy, limiter: allow(), log: () => {}, ...over });

async function collect(reply: Awaited<ReturnType<ReturnType<typeof createService>['handle']>>): Promise<SweepEvent[]> {
  if (reply.kind !== 'stream') throw new Error(`expected a stream, got ${reply.status}`);
  const events: SweepEvent[] = [];
  await reply.run((e) => events.push(e));
  return events;
}

describe('requests the service refuses', () => {
  it('only takes POST', async () => {
    expect(await service().handle({ method: 'GET', body: undefined, ip: 'a' })).toEqual({ kind: 'json', status: 405, headers: { Allow: 'POST' }, body: { code: 'method', error: 'Send a POST with { "url": "…" }.' } });
  });

  it.each([
    [undefined, 400, 'invalid'],
    [null, 400, 'invalid'],
    ['example.com', 400, 'invalid'],
    [{}, 400, 'invalid'],
    [{ url: 12 }, 400, 'invalid'],
    [{ url: 'ftp://example.com' }, 400, 'scheme'],
    [{ url: 'https://a:b@example.com' }, 400, 'credentials'],
    [{ url: 'nowhere.example' }, 400, 'unresolved'],
    [{ url: 'https://example.com:8443' }, 403, 'port'],
    [{ url: 'internal.example' }, 403, 'private'],
    [{ url: 'http://169.254.169.254/' }, 403, 'private'],
  ] as const)('%j → %i %s, without using up a sweep', async (body, status, code) => {
    const limiter = allow();
    const reply = await service({ limiter }).handle({ method: 'POST', body, ip: 'a' });
    expect(reply).toMatchObject({ kind: 'json', status, body: { code, error: REFUSAL_MESSAGES[code] } });
    expect(limiter.take).not.toHaveBeenCalled();
  });

  it('turns visitors away at the rate limit, saying when to come back', async () => {
    const limiter = { take: vi.fn(async () => ({ ok: false, remaining: 0, retryAfter: 1500 })) };
    const s = service({ limiter });
    const reply = await s.handle({ method: 'POST', body: { url: 'example.com' }, ip: '9.9.9.9' });
    expect(limiter.take).toHaveBeenCalledWith('9.9.9.9');
    expect(reply).toEqual({
      kind: 'json',
      status: 429,
      headers: { 'Retry-After': '1500' },
      body: { code: 'rate-limit', error: `You've used all ${SWEEPS_PER_HOUR} sweeps for this hour. Try again in 25 minutes.`, retryAfter: 1500 },
    });
    expect(s.running).toBe(0);
  });

  it("says it's busy when every slot is taken, without using up the visitor's sweep", async () => {
    const limiter = allow();
    const s = service({ limiter, maxConcurrent: 1 });
    const first = await s.handle({ method: 'POST', body: { url: 'example.com' }, ip: 'a' });
    expect(first.kind).toBe('stream');
    expect(s.running).toBe(1);
    const second = await s.handle({ method: 'POST', body: { url: 'example.com' }, ip: 'b' });
    expect(second).toEqual({ kind: 'json', status: 503, headers: { 'Retry-After': '60' }, body: { code: 'busy', error: 'Site Sweeper is busy with other sweeps right now. Try again in a minute.', retryAfter: 60 } });
    expect(limiter.take).toHaveBeenCalledTimes(1);
  });

  it("can't be raced past the last slot while the rate limiter is thinking", async () => {
    let release!: () => void;
    const slow = { take: vi.fn(() => new Promise<{ ok: boolean; remaining: number; retryAfter: number }>((r) => (release = () => r({ ok: true, remaining: 1, retryAfter: 0 })))) };
    const s = service({ limiter: slow, maxConcurrent: 1 });
    const first = s.handle({ method: 'POST', body: { url: 'example.com' }, ip: 'a' });
    await vi.waitFor(() => expect(slow.take).toHaveBeenCalled());
    const second = await s.handle({ method: 'POST', body: { url: 'example.com' }, ip: 'b' });
    release();
    expect((await first).kind).toBe('stream');
    expect(second).toMatchObject({ status: 503 });
  });
});

describe('a sweep', () => {
  /** Just enough of a browser for sweep(): every page fails to load, so no real Chromium is needed. */
  function fakeBrowser() {
    const contexts: { proxy?: { server: string } }[] = [];
    const browser = {
      newContext: async (options: { proxy?: { server: string } }) => {
        contexts.push(options);
        return {
          request: { get: async () => ({ ok: () => false }) },
          newPage: async () => ({
            on: () => {},
            goto: async () => {
              throw new Error('page.goto: net::ERR_NAME_NOT_RESOLVED at https://example.com/\nCall log: …');
            },
            close: async () => {},
          }),
          close: async () => {},
        };
      },
    } as unknown as Browser;
    return { browser, contexts };
  }

  it('sends all browser traffic through a fresh guard proxy, streams each page, and closes the proxy after', async () => {
    const { browser, contexts } = fakeBrowser();
    const s = service({ browser: async () => browser });
    const events = await collect(await s.handle({ method: 'POST', body: { url: 'example.com' }, ip: 'a' }));

    const server = contexts[0].proxy?.server;
    expect(server).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(events[0]).toEqual({ type: 'start', site: 'https://example.com/', maxPages: 10 });
    expect(events[1]).toEqual({ type: 'page', url: 'https://example.com/', status: null, loadMs: expect.any(Number), error: 'net::ERR_NAME_NOT_RESOLVED at https://example.com/', done: 1, planned: 1 });
    expect(events[2]).toMatchObject({ type: 'done', result: { site: 'https://example.com/', blocked: [], issues: [{ rule: 'site-down' }] } });
    expect(events).toHaveLength(3);
    expect(s.running).toBe(0);

    const port = Number(new URL(server!).port);
    const refused = await new Promise<boolean>((resolve) => net.connect(port, '127.0.0.1').on('connect', () => resolve(false)).on('error', () => resolve(true)));
    expect(refused).toBe(true);
  });

  it("doesn't let an abandoned sweep crash the process when it fails after the hard limit", async () => {
    const late = { newContext: () => new Promise((_, reject) => setTimeout(() => reject(new Error('late failure')), 60)) } as unknown as Browser;
    const s = service({ browser: async () => late, hardLimitMs: 10 });
    const events = await collect(await s.handle({ method: 'POST', body: { url: 'example.com' }, ip: 'a' }));
    expect(events.at(-1)).toMatchObject({ type: 'error', message: expect.stringMatching(/ran out of time/) });
    await new Promise((r) => setTimeout(r, 120)); // an unhandled rejection here would fail the test run
  });
});

describe('when a sweep goes wrong', () => {
  it('gives up at the hard limit with a plain explanation, and frees the slot', async () => {
    const s = service({ hardLimitMs: 50 });
    const events = await collect(await s.handle({ method: 'POST', body: { url: 'example.com' }, ip: 'a' }));
    expect(events).toEqual([
      { type: 'start', site: 'https://example.com/', maxPages: 10 },
      { type: 'error', message: expect.stringMatching(/^The sweep ran out of time/) },
    ]);
    expect(s.running).toBe(0);
  });

  it('logs the real error but shows the visitor a generic one', async () => {
    const log = vi.fn();
    const s = service({ browser: async () => Promise.reject(new Error('chromium exploded at /var/task/x')), log });
    const events = await collect(await s.handle({ method: 'POST', body: { url: 'example.com' }, ip: 'a' }));
    expect(events.at(-1)).toEqual({ type: 'error', message: 'Something went wrong while sweeping. Try again in a minute.' });
    expect(JSON.stringify(events)).not.toContain('/var/task');
    expect(log).toHaveBeenCalledWith('sweep failed', expect.any(Error));
    expect(s.running).toBe(0);
  });
});

describe('waitText', () => {
  it.each([
    [0, 'in a minute'],
    [59, 'in a minute'],
    [60, 'in a minute'],
    [61, 'in 2 minutes'],
    [3000, 'in 50 minutes'],
  ])('%i seconds → %s', (s, text) => expect(waitText(s)).toBe(text));
});

describe('sharedBrowser', () => {
  const fake = (connected = true) => ({ isConnected: () => connected }) as unknown as Browser;

  it('launches once and reuses the browser while it lives', async () => {
    const b = fake();
    const launch = vi.fn(async () => b);
    const get = sharedBrowser(launch);
    expect(await get()).toBe(b);
    expect(await get()).toBe(b);
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it('relaunches after the browser dies or failed to start', async () => {
    const dead = fake(false);
    const alive = fake();
    const launch = vi.fn().mockRejectedValueOnce(new Error('no')).mockResolvedValueOnce(dead).mockResolvedValueOnce(alive);
    const get = sharedBrowser(launch);
    await expect(get()).rejects.toThrow('no');
    expect(await get()).toBe(dead);
    expect(await get()).toBe(alive);
    expect(launch).toHaveBeenCalledTimes(3);
  });
});

describe('safeArgs', () => {
  it("removes the serverless preset's flags that switch off browser security", () => {
    for (const flag of UNSAFE_FLAGS) expect(serverlessChromium.args.some((a) => a.startsWith(flag)), `preset still has ${flag}`).toBe(true);
    const args = safeArgs(serverlessChromium.args);
    for (const flag of UNSAFE_FLAGS) expect(args.some((a) => a.startsWith(flag))).toBe(false);
    expect(args).toContain('--no-sandbox');
    expect(args.length).toBe(serverlessChromium.args.length - UNSAFE_FLAGS.length);
  });

  it('matches flags with values, and only whole flags', () => {
    expect(safeArgs(['--disable-web-security=1', '--disable-web-security-extra', '--x'])).toEqual(['--disable-web-security-extra', '--x']);
  });
});

describe('explainBlocked', () => {
  const site = 'https://shop.example/';
  const issue = (over: Partial<Issue>): Issue => ({ rule: 'broken-link', category: 'links', severity: 'serious', page: site, message: 'answers 403.', ...over });
  const page = (url: string, finalUrl = url): PageResult => ({ url, finalUrl, status: 200, loadMs: 1, bytes: 1, consoleErrors: [], pageErrors: [], failedRequests: [], links: [], title: '', description: null, h1Count: 1, a11y: [] });
  const result = (issues: Issue[], pages: PageResult[] = []): SweepResult => ({ site, startedAt: '', finishedAt: '', options: { ...DEFAULTS, url: site }, pages, links: [], skipped: [], issues });
  const blocked: Blocked[] = [
    { target: '10.0.0.5:80', reason: 'private' },
    { target: 'shop.example:8080', reason: 'port' },
  ];

  it('says a link was blocked, not broken', () => {
    const out = explainBlocked(result([issue({ target: 'http://10.0.0.5/admin' })]), blocked);
    expect(out.issues[0].message).toBe("http://10.0.0.5/admin leads to 10.0.0.5:80, a private or internal address. Site Sweeper won't connect there, and outside visitors can't reach it either.");
  });

  it('explains blocked file requests and non-standard ports', () => {
    const out = explainBlocked(result([issue({ rule: 'failed-request', category: 'errors', target: 'https://shop.example:8080/app.js', message: 'x (net::ERR_TUNNEL_CONNECTION_FAILED).' })]), blocked);
    expect(out.issues[0].message).toBe("https://shop.example:8080/app.js leads to shop.example:8080, a non-standard port, which the web version doesn't connect to.");
  });

  it('explains a link to a page that redirected somewhere blocked', () => {
    const r = { ...result([issue({ target: 'https://shop.example/go' })], [page('https://shop.example/go', 'http://10.0.0.5/x')]), links: [{ url: 'https://shop.example/go', status: 403, foundOn: [site] }] };
    const out = explainBlocked(r, blocked);
    expect(out.issues[0].message).toBe("/go leads to 10.0.0.5:80, a private or internal address. Site Sweeper won't connect there, and outside visitors can't reach it either.");
  });

  it('explains a file link that redirected somewhere blocked', () => {
    const r = { ...result([issue({ target: 'https://shop.example/report.pdf' })]), links: [{ url: 'https://shop.example/report.pdf', status: 403, finalUrl: 'http://10.0.0.5/r.pdf', foundOn: [site] }] };
    expect(explainBlocked(r, blocked).issues[0].message).toMatch(/^\/report\.pdf leads to 10\.0\.0\.5:80, a private/);
  });

  it('merges the duplicates a blocked request leaves behind', () => {
    const a = issue({ rule: 'failed-request', category: 'errors', target: 'http://10.0.0.5/s.css', message: 'x (403).' });
    const b = { ...a, message: 'x (net::ERR_ABORTED).' };
    expect(explainBlocked(result([a, b]), blocked).issues).toHaveLength(1);
  });

  it('leaves everything else alone and attaches the blocked list', () => {
    const others = [issue({ target: 'https://shop.example/gone', message: 'Link to /gone answers 404.' }), issue({ rule: 'console-error', category: 'errors', target: 'http://10.0.0.5/x', message: 'oops' }), issue({ target: undefined })];
    const out = explainBlocked(result(others), blocked);
    expect(out.issues).toEqual(others);
    expect(out.blocked).toEqual(blocked);
    expect(out.blocked).not.toBe(blocked);
  });
});

describe('Node glue', () => {
  let server: http.Server | undefined;
  afterEach(() => server?.close());

  const serve = async (handler: http.RequestListener) => {
    server = http.createServer(handler);
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };

  it('finds the visitor address the way Vercel reports it', () => {
    const req = (headers: http.IncomingHttpHeaders, remoteAddress?: string) => ({ headers, socket: { remoteAddress } }) as unknown as http.IncomingMessage;
    expect(clientIp(req({ 'x-real-ip': ' 1.1.1.1 ', 'x-forwarded-for': '2.2.2.2' }))).toBe('1.1.1.1');
    expect(clientIp(req({ 'x-forwarded-for': '2.2.2.2, 10.0.0.1' }))).toBe('2.2.2.2');
    expect(clientIp(req({ 'x-forwarded-for': ['3.3.3.3, 4.4.4.4'] }))).toBe('3.3.3.3');
    expect(clientIp(req({ 'x-real-ip': '' }, '5.5.5.5'))).toBe('5.5.5.5');
    expect(clientIp(req({}))).toBe('unknown');
  });

  it('reads bodies Vercel already parsed, and ones it did not', async () => {
    const pre = (body: unknown) => ({ body }) as unknown as http.IncomingMessage & { body?: unknown };
    expect(await readBody(pre({ url: 'a' }))).toEqual({ url: 'a' });
    expect(await readBody(pre('{"url":"b"}'))).toEqual({ url: 'b' });
    expect(await readBody(pre('{oops'))).toBeUndefined();
    const exactly50 = JSON.stringify({ url: 'x'.repeat(40) });
    expect(exactly50).toHaveLength(50);

    let got: unknown[] = [];
    const url = await serve(async (req, res) => {
      got.push(await readBody(req, 50));
      res.end();
    });
    await fetch(url, { method: 'POST', body: '{"url":"c"}' });
    await fetch(url, { method: 'POST', body: JSON.stringify({ url: 'x'.repeat(100) }) });
    await fetch(url, { method: 'POST', body: 'nope' });
    await fetch(url, { method: 'POST', body: exactly50 });
    expect(got).toEqual([{ url: 'c' }, undefined, undefined, { url: 'x'.repeat(40) }]);
    got = [];
  });

  it('stops writing once the visitor has gone', async () => {
    for (const gone of ['destroyed', 'writableEnded'] as const) {
      const writes: string[] = [];
      const res = { destroyed: false, writableEnded: false, writeHead: () => res, flushHeaders: () => {}, write: (c: string) => writes.push(c), end: () => {} };
      const reply: Reply = {
        kind: 'stream',
        run: async (write) => {
          write({ type: 'error', message: 'one' });
          res[gone] = true;
          write({ type: 'error', message: 'two' });
        },
      };
      await respond(reply, res as unknown as http.ServerResponse);
      expect(writes, gone).toEqual(['{"type":"error","message":"one"}\n']);
    }
  });

  it('answers refusals as JSON and sweeps as a stream of JSON lines', async () => {
    const s = service({ hardLimitMs: 30 });
    const url = await serve((req, res) => void handleNode(s, req, res));

    const refused = await fetch(url, { method: 'POST', body: JSON.stringify({ url: 'localhost' }) });
    expect(refused.status).toBe(400);
    expect(refused.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(refused.headers.get('cache-control')).toBe('no-store');
    expect(await refused.json()).toMatchObject({ code: 'unresolved' });

    const wrongMethod = await fetch(url);
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get('allow')).toBe('POST');

    const streamed = await fetch(url, { method: 'POST', headers: { 'X-Real-IP': '7.7.7.7' }, body: JSON.stringify({ url: 'example.com' }) });
    expect(streamed.status).toBe(200);
    expect(streamed.headers.get('content-type')).toBe('application/x-ndjson; charset=utf-8');
    expect(streamed.headers.get('x-content-type-options')).toBe('nosniff');
    expect(streamed.headers.get('x-accel-buffering')).toBe('no');
    expect(streamed.headers.get('cache-control')).toBe('no-store');
    const lines = (await streamed.text()).trim().split('\n').map((l) => JSON.parse(l));
    expect(lines.map((l) => l.type)).toEqual(['start', 'error']);
  });
});
