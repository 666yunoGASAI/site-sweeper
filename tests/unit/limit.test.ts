import { describe, expect, it, vi } from 'vitest';
import { limiterFromEnv, memoryLimiter, upstashLimiter } from '../../src/limit.js';

const HOUR = 60 * 60 * 1000;

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe('memory limiter', () => {
  it('allows the limit, then refuses with the wait until the oldest sweep ages out', async () => {
    const c = clock();
    const limiter = memoryLimiter({ limit: 3, windowMs: HOUR, now: c.now });
    expect(await limiter.take('a')).toEqual({ ok: true, remaining: 2, retryAfter: 0 });
    c.advance(10 * 60_000);
    expect(await limiter.take('a')).toEqual({ ok: true, remaining: 1, retryAfter: 0 });
    expect(await limiter.take('a')).toEqual({ ok: true, remaining: 0, retryAfter: 0 });
    expect(await limiter.take('a')).toEqual({ ok: false, remaining: 0, retryAfter: 50 * 60 });
  });

  it('is a sliding window: one slot frees up as each sweep ages out', async () => {
    const c = clock();
    const limiter = memoryLimiter({ limit: 2, windowMs: HOUR, now: c.now });
    await limiter.take('a');
    c.advance(30 * 60_000);
    await limiter.take('a');
    c.advance(30 * 60_000 - 1);
    expect((await limiter.take('a')).ok).toBe(false);
    c.advance(1);
    expect((await limiter.take('a')).ok).toBe(true);
    expect((await limiter.take('a')).ok).toBe(false);
  });

  it("doesn't count refused attempts", async () => {
    const c = clock();
    const limiter = memoryLimiter({ limit: 1, windowMs: HOUR, now: c.now });
    await limiter.take('a');
    for (let i = 0; i < 5; i++) await limiter.take('a');
    c.advance(HOUR);
    expect((await limiter.take('a')).ok).toBe(true);
  });

  it('keeps visitors separate', async () => {
    const limiter = memoryLimiter({ limit: 1, windowMs: HOUR });
    expect((await limiter.take('a')).ok).toBe(true);
    expect((await limiter.take('b')).ok).toBe(true);
    expect((await limiter.take('a')).ok).toBe(false);
  });

  it('forgets the least recently seen visitor when it holds too many', async () => {
    const limiter = memoryLimiter({ limit: 1, windowMs: HOUR }, 2);
    await limiter.take('a');
    await limiter.take('b');
    await limiter.take('a'); // refused, but a is now the most recent
    await limiter.take('c'); // pushes out b
    expect((await limiter.take('a')).ok).toBe(false);
    expect((await limiter.take('b')).ok).toBe(true);
  });
});

describe('Upstash limiter', () => {
  const redis = (results: unknown[] | Error, status = 200) => {
    const fetch = vi.fn(async () => {
      if (results instanceof Error) throw results;
      return new Response(JSON.stringify(results), { status });
    });
    return { url: 'https://db.upstash.io/', token: 'secret-token', fetch: fetch as unknown as typeof globalThis.fetch, calls: fetch.mock.calls as unknown as [string, RequestInit][] };
  };

  it('increments a per-window key and sets it to expire with the window', async () => {
    const r = redis([{ result: 1 }, { result: 1 }]);
    const c = clock(HOUR * 5 + 123);
    const limiter = upstashLimiter({ limit: 5, windowMs: HOUR, now: c.now }, r);
    expect(await limiter.take('1.2.3.4')).toEqual({ ok: true, remaining: 4, retryAfter: 0 });
    const [url, init] = r.calls[0];
    expect(url).toBe('https://db.upstash.io/pipeline');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ Authorization: 'Bearer secret-token', 'Content-Type': 'application/json' });
    expect(JSON.parse(init.body as string)).toEqual([
      ['INCR', 'site-sweeper:1.2.3.4:5'],
      ['PEXPIRE', 'site-sweeper:1.2.3.4:5', String(HOUR)],
    ]);
  });

  it('allows the limit itself and refuses one more, waiting for the next window', async () => {
    const c = clock(HOUR * 5 + 15 * 60_000);
    expect(await upstashLimiter({ limit: 5, windowMs: HOUR, now: c.now }, redis([{ result: 5 }])).take('a')).toEqual({ ok: true, remaining: 0, retryAfter: 0 });
    expect(await upstashLimiter({ limit: 5, windowMs: HOUR, now: c.now }, redis([{ result: 6 }])).take('a')).toEqual({ ok: false, remaining: 0, retryAfter: 45 * 60 });
  });

  it.each([
    ['the network fails', redis(new Error('offline'))],
    ['Redis answers an error status, whatever the body says', redis([{ result: 1 }], 500)],
    ['Redis answers with an error', redis([{ error: 'WRONGTYPE' }])],
    ['Redis answers nonsense', redis([{}])],
  ])('falls back to the memory limiter when %s', async (_why, r) => {
    const fallback = { take: vi.fn(async () => ({ ok: false, remaining: 0, retryAfter: 7 })) };
    expect(await upstashLimiter({ limit: 5, windowMs: HOUR }, r, fallback).take('a')).toEqual({ ok: false, remaining: 0, retryAfter: 7 });
    expect(fallback.take).toHaveBeenCalledWith('a');
  });

  it('uses a working memory limiter as the default fallback', async () => {
    const limiter = upstashLimiter({ limit: 1, windowMs: HOUR }, redis(new Error('offline')));
    expect((await limiter.take('a')).ok).toBe(true);
    expect((await limiter.take('a')).ok).toBe(false);
  });
});

describe('limiterFromEnv', () => {
  it('uses Redis only when both the address and the token are set', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify([{ result: 1 }])));
    await limiterFromEnv({ limit: 1, windowMs: HOUR }, { UPSTASH_REDIS_REST_URL: 'https://u.example', UPSTASH_REDIS_REST_TOKEN: 't' }).take('a');
    expect(fetch).toHaveBeenCalledTimes(1);
    await limiterFromEnv({ limit: 1, windowMs: HOUR }, { KV_REST_API_URL: 'https://k.example', KV_REST_API_TOKEN: 't' }).take('a');
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(String(fetch.mock.calls[1][0])).toBe('https://k.example/pipeline');
    await limiterFromEnv({ limit: 1, windowMs: HOUR }, { UPSTASH_REDIS_REST_URL: 'https://u.example' }).take('a');
    await limiterFromEnv({ limit: 1, windowMs: HOUR }, {}).take('a');
    expect(fetch).toHaveBeenCalledTimes(2);
    fetch.mockRestore();
  });
});
