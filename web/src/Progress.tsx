import { useEffect, useRef } from 'react';
import { label } from '../../src/url.js';

export interface PageRow {
  url: string;
  status: number | null;
  loadMs: number;
  error?: string;
}

/** "240 ms" under a second, "1.6 s" above: fast local pages shouldn't all read "0.0 s". */
export function duration(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}

export function outcome(p: PageRow): { tone: 'ok' | 'warn' | 'bad'; text: string } {
  if (p.error || p.status === null) return { tone: 'bad', text: 'Failed' };
  if (p.status >= 500) return { tone: 'bad', text: String(p.status) };
  if (p.status >= 400) return { tone: 'warn', text: String(p.status) };
  return { tone: 'ok', text: String(p.status) };
}

export function Progress({ site, pages, planned, maxPages, running }: { site: string; pages: PageRow[]; planned: number; maxPages: number; running: boolean }) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    ref.current?.scrollIntoView?.({ block: 'nearest', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  }, []);
  const total = Math.min(Math.max(planned, pages.length, 1), maxPages);
  const share = running ? Math.max(0.04, pages.length / total) : 1;
  const status = running ? (pages.length === 0 ? `Opening ${site} in the browser…` : `Swept ${pages.length} of ${total} pages so far`) : `Swept ${pages.length} ${pages.length === 1 ? 'page' : 'pages'} before stopping`;

  return (
    <section className="progress" aria-labelledby="progress-title" ref={ref}>
      <h2 id="progress-title" className="visually-hidden">
        Sweep progress
      </h2>
      <div
        className={`track${running ? ' running' : ''}`}
        role="progressbar"
        aria-label="Pages swept"
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={pages.length}
        aria-valuetext={status}
      >
        <div className="fill" style={{ width: `${share * 100}%` }} />
      </div>
      <p className="progress-status" role="status">
        {status}
      </p>
      {pages.length > 0 && (
        <ol className="log" aria-label="Pages swept so far">
          {pages.map((p) => {
            const o = outcome(p);
            return (
              <li key={p.url}>
                <span className={`code ${o.tone}`}>{o.text}</span>
                <span className="path">{label(p.url, site)}</span>
                <span className="time">{duration(p.loadMs)}</span>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
