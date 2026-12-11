/**
 * The web version: one POST /api/sweep with { url } → a stream of progress events, ending in the full result.
 * Framework-free, so the Vercel function and the local dev server share every line of it.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Browser } from 'playwright-core';
import { sweep } from './crawler.js';
import { portOf, REFUSAL_MESSAGES, vetUrl, type GuardPolicy, type Refusal } from './guard.js';
import { startGuardProxy, type Blocked } from './guard-proxy.js';
import { label } from './url.js';
import type { Limiter } from './limit.js';
import { DEFAULTS, type Issue, type SweepOptions, type SweepResult } from './types.js';

/** Small enough to finish inside one serverless function call. The CLI has no such limits. */
export const WEB_OPTIONS: Omit<SweepOptions, 'url'> = {
  ...DEFAULTS,
  maxPages: 10,
  maxDepth: 3,
  concurrency: 2,
  checkExternal: false,
  respectRobots: true,
  timeoutMs: 12_000,
  deadlineMs: 35_000,
};

export const SWEEPS_PER_HOUR = 5;

export type SweepEvent =
  | { type: 'start'; site: string; maxPages: number }
  | { type: 'page'; url: string; status: number | null; loadMs: number; error?: string; done: number; planned: number }
  | { type: 'done'; result: SweepResult }
  | { type: 'error'; message: string };

export interface ErrorBody {
  code: Refusal | 'method' | 'busy' | 'rate-limit';
  error: string;
  retryAfter?: number;
}

export type Reply =
  | { kind: 'json'; status: number; body: ErrorBody; headers?: Record<string, string> }
  | { kind: 'stream'; run: (write: (event: SweepEvent) => void) => Promise<void> };

export interface ServiceDeps {
  browser: () => Promise<Browser>;
  policy: GuardPolicy;
  limiter: Limiter;
  /** Overrides for tests. */
  options?: Partial<SweepOptions>;
  maxConcurrent?: number;
  /** Give up on the whole sweep after this long, whatever is still running. */
  hardLimitMs?: number;
  log?: (message: string, error?: unknown) => void;
}

const STATUS: Record<Refusal, number> = { invalid: 400, scheme: 400, credentials: 400, 'too-long': 400, unresolved: 400, port: 403, private: 403 };

export function waitText(seconds: number): string {
  const minutes = Math.ceil(seconds / 60);
  return minutes <= 1 ? 'in a minute' : `in ${minutes} minutes`;
}

export function createService(deps: ServiceDeps) {
  const maxConcurrent = deps.maxConcurrent ?? 2;
  const hardLimitMs = deps.hardLimitMs ?? 50_000;
  const log = deps.log ?? ((m, e) => console.error(m, e));
  let running = 0;

  const json = (status: number, body: ErrorBody, headers?: Record<string, string>): Reply => ({ kind: 'json', status, body, headers });

  return {
    get running() {
      return running;
    },
    async handle(req: { method?: string; body: unknown; ip: string }): Promise<Reply> {
      if (req.method !== 'POST') return json(405, { code: 'method', error: 'Send a POST with { "url": "…" }.' }, { Allow: 'POST' });
      const input = req.body && typeof req.body === 'object' ? (req.body as { url?: unknown }).url : undefined;
      const vetted = await vetUrl(input, deps.policy);
      if (!vetted.ok) return json(STATUS[vetted.reason], { code: vetted.reason, error: REFUSAL_MESSAGES[vetted.reason] });

      if (running >= maxConcurrent) return json(503, { code: 'busy', error: 'Site Sweeper is busy with other sweeps right now. Try again in a minute.', retryAfter: 60 }, { 'Retry-After': '60' });
      running += 1; // claim the slot before awaiting, so two requests can't both take the last one
      const verdict = await deps.limiter.take(req.ip);
      if (!verdict.ok) {
        running -= 1;
        return json(
          429,
          { code: 'rate-limit', error: `You've used all ${SWEEPS_PER_HOUR} sweeps for this hour. Try again ${waitText(verdict.retryAfter)}.`, retryAfter: verdict.retryAfter },
          { 'Retry-After': String(verdict.retryAfter) },
        );
      }

      const options: SweepOptions = { ...WEB_OPTIONS, ...deps.options, url: vetted.url };
      return {
        kind: 'stream',
        run: async (write) => {
          let timer: NodeJS.Timeout | undefined;
          let proxy: Awaited<ReturnType<typeof startGuardProxy>> | undefined;
          try {
            proxy = await startGuardProxy(deps.policy);
            write({ type: 'start', site: vetted.url, maxPages: options.maxPages });
            const browser = await deps.browser();
            const guard = proxy;
            const sweeping = sweep(options, browser, {
              proxy: guard.server,
              onPage: (p, done, planned) => write({ type: 'page', url: p.url, status: p.status, loadMs: p.loadMs, ...(p.error ? { error: p.error } : {}), done, planned }),
            });
            sweeping.catch(() => {}); // if the hard limit wins the race, the abandoned sweep must not crash the process
            const result = await Promise.race([
              sweeping,
              new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new TimeoutError()), hardLimitMs);
              }),
            ]);
            write({ type: 'done', result: explainBlocked(result, guard.blocked) });
          } catch (error) {
            if (error instanceof TimeoutError) {
              write({ type: 'error', message: 'The sweep ran out of time before it finished. The site may be very slow; try again, or use the command-line version for big sites.' });
            } else {
              log('sweep failed', error);
              write({ type: 'error', message: 'Something went wrong while sweeping. Try again in a minute.' });
            }
          } finally {
            clearTimeout(timer);
            await proxy?.close();
            running -= 1;
          }
        },
      };
    },
  };
}

class TimeoutError extends Error {}

function hostPort(url: string | undefined): string | null {
  try {
    const u = new URL(url as string);
    return `${u.hostname}:${portOf(u)}`;
  } catch {
    return null;
  }
}

/**
 * A blocked connection shows up in the raw results as "answers 403" or a tunnel error, which
 * blames the site for something the guard did. Say what actually happened instead, and attach
 * the list of refused addresses.
 */
export function explainBlocked(result: SweepResult, blocked: Blocked[]): SweepResult {
  const reasons = new Map(blocked.map((b) => [b.target, b.reason]));
  // Pages that redirected somewhere blocked: the link to them is "blocked", not "broken".
  const landed = new Map([...result.pages.map((p) => [p.url, hostPort(p.finalUrl)] as const), ...result.links.filter((l) => l.finalUrl).map((l) => [l.url, hostPort(l.finalUrl)] as const)]);
  const seen = new Set<string>();
  const issues: Issue[] = [];
  for (const issue of result.issues) {
    let next = issue;
    if (issue.rule === 'broken-link' || issue.rule === 'failed-request') {
      const where = [hostPort(issue.target), landed.get(issue.target!)].find((t) => reasons.has(t as string));
      if (where) {
        const why = reasons.get(where) === 'port' ? 'a non-standard port, which the web version doesn\'t connect to' : 'a private or internal address. Site Sweeper won\'t connect there, and outside visitors can\'t reach it either';
        next = { ...issue, message: `${label(issue.target!, result.site)} leads to ${where}, ${why}.` };
      }
    }
    const key = JSON.stringify([next.rule, next.page, next.target, next.message]);
    if (seen.has(key)) continue;
    seen.add(key);
    issues.push(next);
  }
  return { ...result, issues, blocked: blocked.map((b) => ({ ...b })) };
}

/** One browser per warm serverless instance, relaunched if it died. */
export function sharedBrowser(launch: () => Promise<Browser>): () => Promise<Browser> {
  let current: Promise<Browser> | null = null;
  return async () => {
    if (current) {
      const b = await current.catch(() => null);
      if (b?.isConnected()) return b;
    }
    current = launch();
    return current;
  };
}

/** Flags in the serverless Chromium preset that would change how sites behave, and so hide real bugs. */
export const UNSAFE_FLAGS = ['--disable-web-security', '--allow-running-insecure-content', '--disable-site-isolation-trials'];

export function safeArgs(args: string[]): string[] {
  return args.filter((a) => !UNSAFE_FLAGS.includes(a.split('=')[0]));
}

// ---- Node http glue (Vercel functions and the Vite dev server both hand us these) ----

export function clientIp(req: IncomingMessage): string {
  const real = String(req.headers['x-real-ip'] ?? '').trim();
  if (real) return real;
  const forwarded = req.headers['x-forwarded-for'];
  const first = String((Array.isArray(forwarded) ? forwarded[0] : forwarded) ?? '').split(',')[0].trim();
  return first || req.socket.remoteAddress || 'unknown';
}

export async function readBody(req: IncomingMessage & { body?: unknown }, maxBytes = 4096): Promise<unknown> {
  if (req.body !== undefined) {
    if (typeof req.body !== 'string') return req.body;
    try {
      return JSON.parse(req.body);
    } catch {
      return undefined;
    }
  }
  let text = '';
  for await (const chunk of req) {
    text += chunk;
    if (text.length > maxBytes) return undefined;
  }
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export async function respond(reply: Reply, res: ServerResponse): Promise<void> {
  const base = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
  if (reply.kind === 'json') {
    res.writeHead(reply.status, { ...base, 'Content-Type': 'application/json; charset=utf-8', ...reply.headers });
    res.end(JSON.stringify(reply.body));
    return;
  }
  res.writeHead(200, { ...base, 'Content-Type': 'application/x-ndjson; charset=utf-8', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  await reply.run((event) => {
    if (!res.writableEnded && !res.destroyed) res.write(`${JSON.stringify(event)}\n`);
  });
  res.end();
}

export async function handleNode(service: ReturnType<typeof createService>, req: IncomingMessage & { body?: unknown }, res: ServerResponse): Promise<void> {
  const body = await readBody(req);
  await respond(await service.handle({ method: req.method, body, ip: clientIp(req) }), res);
}
