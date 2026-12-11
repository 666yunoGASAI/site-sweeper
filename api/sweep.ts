/**
 * Vercel function: POST /api/sweep { url } → newline-delimited JSON progress, then the result.
 * Uses a Chromium build made for serverless; all its traffic goes through the guard proxy.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import serverlessChromium from '@sparticuz/chromium';
import { chromium } from 'playwright-core';
import { PUBLIC_WEB } from '../src/guard.js';
import { limiterFromEnv } from '../src/limit.js';
import { createService, handleNode, safeArgs, sharedBrowser, SWEEPS_PER_HOUR } from '../src/service.js';

const browser = sharedBrowser(async () =>
  chromium.launch({
    args: safeArgs(serverlessChromium.args),
    executablePath: await serverlessChromium.executablePath(),
    headless: true,
  }),
);

const service = createService({
  browser,
  policy: PUBLIC_WEB,
  limiter: limiterFromEnv({ limit: SWEEPS_PER_HOUR, windowMs: 60 * 60 * 1000 }),
});

export default function handler(req: IncomingMessage & { body?: unknown }, res: ServerResponse) {
  return handleNode(service, req, res);
}
