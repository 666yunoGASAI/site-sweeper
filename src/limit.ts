/**
 * Sweeps per visitor per window. In memory by default; shared across Vercel instances
 * when an Upstash Redis database is connected (UPSTASH_REDIS_REST_URL / _TOKEN).
 */

export interface Verdict {
  ok: boolean;
  remaining: number;
  /** Seconds until the visitor may sweep again (0 when ok). */
  retryAfter: number;
}

export interface Limiter {
  take: (key: string) => Promise<Verdict>;
}

export interface LimitOptions {
  limit: number;
  windowMs: number;
  now?: () => number;
}

/** Sliding window: remembers when each of the visitor's recent sweeps started. */
export function memoryLimiter({ limit, windowMs, now = Date.now }: LimitOptions, maxKeys = 10_000): Limiter {
  const hits = new Map<string, number[]>();
  return {
    async take(key) {
      const t = now();
      const recent = (hits.get(key) ?? []).filter((at) => at > t - windowMs);
      const ok = recent.length < limit;
      if (ok) recent.push(t);
      // Re-insert so the map stays in least-recently-seen order. A refused visitor counts as
      // seen too: otherwise someone at their limit would be the first forgotten, and get a fresh limit.
      hits.delete(key);
      hits.set(key, recent);
      if (hits.size > maxKeys) hits.delete(hits.keys().next().value!);
      return ok ? { ok, remaining: limit - recent.length, retryAfter: 0 } : { ok, remaining: 0, retryAfter: Math.ceil((recent[0] + windowMs - t) / 1000) };
    },
  };
}

/** Fixed window in Redis: INCR a per-window key, expire it with the window. Falls back to memory if Redis fails. */
export function upstashLimiter(
  { limit, windowMs, now = Date.now }: LimitOptions,
  redis: { url: string; token: string; fetch?: typeof fetch },
  fallback: Limiter = memoryLimiter({ limit, windowMs, now }),
): Limiter {
  const doFetch = redis.fetch ?? fetch;
  return {
    async take(key) {
      const t = now();
      const window = Math.floor(t / windowMs);
      const redisKey = `site-sweeper:${key}:${window}`;
      try {
        const res = await doFetch(`${redis.url.replace(/\/$/, '')}/pipeline`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${redis.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify([
            ['INCR', redisKey],
            ['PEXPIRE', redisKey, String(windowMs)],
          ]),
          signal: AbortSignal.timeout(2_000),
        });
        if (!res.ok) throw new Error(`Redis answered ${res.status}`);
        const [incr] = (await res.json()) as { result?: number; error?: string }[];
        if (typeof incr?.result !== 'number') throw new Error(incr?.error ?? 'bad reply');
        const count = incr.result;
        if (count > limit) return { ok: false, remaining: 0, retryAfter: Math.ceil(((window + 1) * windowMs - t) / 1000) };
        return { ok: true, remaining: limit - count, retryAfter: 0 };
      } catch {
        return fallback.take(key);
      }
    },
  };
}

export function limiterFromEnv(options: LimitOptions, env: NodeJS.ProcessEnv = process.env): Limiter {
  const url = env.UPSTASH_REDIS_REST_URL ?? env.KV_REST_API_URL;
  const token = env.UPSTASH_REDIS_REST_TOKEN ?? env.KV_REST_API_TOKEN;
  return url && token ? upstashLimiter(options, { url, token }) : memoryLimiter(options);
}
