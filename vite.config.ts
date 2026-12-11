/**
 * The web page, plus /api/sweep served by the same code as the Vercel function, so
 * `npm run dev` and `npm run preview` work without Vercel. Locally it uses the normal Playwright
 * Chromium instead of the serverless build.
 */
import react from '@vitejs/plugin-react';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { defineConfig, type Connect, type Plugin } from 'vite';
import vercel from './vercel.json' with { type: 'json' };

/** The same security headers Vercel sends, so local runs and tests catch a page that breaks under them. */
const headers = Object.fromEntries(vercel.headers[0].headers.map((h) => [h.key, h.value]));

function sweepApi(): Plugin {
  let close: (() => Promise<void>) | undefined;

  const middleware = async (): Promise<Connect.NextHandleFunction> => {
    const { chromium } = await import('playwright');
    const { PUBLIC_WEB } = await import('./src/guard.js');
    const { memoryLimiter } = await import('./src/limit.js');
    const { createService, handleNode, sharedBrowser, SWEEPS_PER_HOUR } = await import('./src/service.js');
    const browser = sharedBrowser(() => chromium.launch());
    close = async () => {
      const b = await browser().catch(() => null);
      await b?.close();
    };
    // Local testing only: SWEEPER_TRUSTED lets the planted-problems fixture on localhost be swept.
    const trusted = process.env.SWEEPER_TRUSTED?.split(',').map((s) => s.trim()).filter(Boolean);
    const service = createService({
      browser,
      policy: { ...PUBLIC_WEB, trusted },
      limiter: memoryLimiter({ limit: Number(process.env.SWEEPER_LIMIT ?? SWEEPS_PER_HOUR), windowMs: 60 * 60 * 1000 }),
      maxConcurrent: Number(process.env.SWEEPER_CONCURRENCY ?? 2),
    });
    return (req: IncomingMessage, res: ServerResponse, next: Connect.NextFunction) => {
      if (req.url?.split('?')[0] !== '/api/sweep') return next();
      handleNode(service, req, res).catch(next);
    };
  };

  return {
    name: 'site-sweeper-api',
    async configureServer(server) {
      server.middlewares.use(await middleware());
      server.httpServer?.on('close', () => void close?.());
    },
    async configurePreviewServer(server) {
      server.middlewares.use(await middleware());
      server.httpServer?.on('close', () => void close?.());
    },
  };
}

export default defineConfig({
  root: 'web',
  plugins: [react(), sweepApi()],
  build: { outDir: '../site-dist', emptyOutDir: true },
  preview: { headers },
});
