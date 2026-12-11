import { useMemo, useState, type RefObject } from 'react';
import { RULES } from '../../src/checks.js';
import { headline, renderHtml, ruleTitle, summarise } from '../../src/report.js';
import { CATEGORIES, SEVERITIES, type Category, type Issue, type Severity, type Skipped, type SweepResult } from '../../src/types.js';
import { label } from '../../src/url.js';
import { hostOf } from './client.js';
import { duration, outcome } from './Progress.js';

export const SKIP_REASONS: Record<Skipped['reason'], string> = {
  'page-limit': 'Past the 10-page limit of the web version',
  'time-limit': 'Not reached before the time ran out',
  'depth-limit': 'Too many clicks away from the start page',
  robots: 'robots.txt asks crawlers to stay out',
  external: 'On another site, which the web version doesn’t check',
  duplicate: 'Redirects to a page that was already swept',
};

const CATEGORY_NAMES: Record<Category, string> = { links: 'Links', errors: 'Errors', accessibility: 'Accessibility', performance: 'Speed and size', basics: 'Basics' };

const why = (rule: string) => RULES.find((r) => r.id === rule)?.why;

function download(name: string, text: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function Results({ result, headingRef, onAgain }: { result: SweepResult; headingRef: RefObject<HTMLHeadingElement>; onAgain: () => void }) {
  const summary = useMemo(() => summarise(result), [result]);
  const [shown, setShown] = useState<Set<Severity>>(() => new Set(SEVERITIES));
  const [category, setCategory] = useState<Category | ''>('');
  const host = hostOf(result.site);

  const visible = result.issues.filter((i) => shown.has(i.severity) && (!category || i.category === category));
  const byPage = new Map<string, Issue[]>();
  for (const i of visible) byPage.set(i.page, [...(byPage.get(i.page) ?? []), i]);
  const order = [...result.pages.map((p) => p.url), ...result.issues.map((i) => i.page)];
  const pages = [...new Set(order)].filter((p) => byPage.has(p));

  const skipped = new Map<Skipped['reason'], string[]>();
  for (const s of result.skipped) skipped.set(s.reason, [...(skipped.get(s.reason) ?? []), s.url]);

  const toggle = (sev: Severity) =>
    setShown((current) => {
      const next = new Set(current);
      if (next.has(sev)) next.delete(sev);
      else next.add(sev);
      return next;
    });

  const stamp = result.finishedAt.slice(0, 10);

  return (
    <section className="results" aria-labelledby="results-title">
      <h2 id="results-title" tabIndex={-1} ref={headingRef}>
        Results for {host}
      </h2>
      <p className="headline" data-testid="headline">
        {headline(summary)}
      </p>

      {summary.issues > 0 ? (
        <div className="spread" aria-hidden="true">
          {SEVERITIES.filter((s) => summary.bySeverity[s] > 0).map((s) => (
            <span key={s} className={`seg sev-${s}`} style={{ flexGrow: summary.bySeverity[s] }} />
          ))}
        </div>
      ) : (
        <div className="spread clear" aria-hidden="true" />
      )}

      {summary.issues > 0 && (
        <div className="filters">
          <fieldset>
            <legend>Show severity</legend>
            {SEVERITIES.map((s) => (
              <button key={s} type="button" className={`toggle sev-${s}`} aria-pressed={shown.has(s)} onClick={() => toggle(s)} disabled={summary.bySeverity[s] === 0}>
                <span className="count">{summary.bySeverity[s]}</span> {s}
              </button>
            ))}
          </fieldset>
          <label>
            Category{' '}
            <select value={category} onChange={(e) => setCategory(e.target.value as Category | '')}>
              <option value="">All categories</option>
              {CATEGORIES.filter((c) => summary.byCategory[c] > 0).map((c) => (
                <option key={c} value={c}>
                  {CATEGORY_NAMES[c]} ({summary.byCategory[c]})
                </option>
              ))}
            </select>
          </label>
          <p className="shown" role="status" data-testid="shown">
            Showing {visible.length} of {result.issues.length} issues
          </p>
        </div>
      )}

      {pages.map((page, index) => (
        <article className="page-issues" key={page} aria-labelledby={`issues-page-${index}`}>
          <h3 id={`issues-page-${index}`}>
            <a href={page} target="_blank" rel="noreferrer noopener">
              {label(page, result.site)}
            </a>
          </h3>
          <ul>
            {byPage.get(page)!.map((i, n) => (
              <li key={n} className="issue">
                <span className={`tag sev-${i.severity}`}>{i.severity}</span>
                <div>
                  <p className="what">
                    <strong>{ruleTitle(i.rule)}</strong> {i.message}
                  </p>
                  <p className="why">{why(i.rule)}</p>
                </div>
              </li>
            ))}
          </ul>
        </article>
      ))}
      {summary.issues > 0 && visible.length === 0 && <p className="empty">No issues match these filters.</p>}

      <h3 className="sub">Pages swept</h3>
      <div className="table-wrap" tabIndex={0} role="region" aria-label="Pages swept">
        <table>
          <thead>
            <tr>
              <th scope="col">Page</th>
              <th scope="col">Status</th>
              <th scope="col" className="num">
                Load
              </th>
              <th scope="col" className="num">
                Size
              </th>
              <th scope="col" className="num">
                Issues
              </th>
            </tr>
          </thead>
          <tbody>
            {result.pages.map((p) => {
              const n = result.issues.filter((i) => i.page === p.url).length;
              const o = outcome(p);
              return (
                <tr key={p.url}>
                  <td className="path">{label(p.url, result.site)}</td>
                  <td>
                    <span className={`code ${o.tone}`}>{o.text}</span>
                  </td>
                  <td className="num">{duration(p.loadMs)}</td>
                  <td className="num">{Math.round(p.bytes / 1024).toLocaleString('en')} KB</td>
                  <td className="num">{n === 0 ? <span className="clean">clean</span> : n}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {(skipped.size > 0 || (result.blocked?.length ?? 0) > 0) && (
        <>
          <h3 className="sub">Not swept</h3>
          <ul className="skipped">
            {[...skipped].map(([reason, urls]) => (
              <li key={reason}>
                <details>
                  <summary>
                    {SKIP_REASONS[reason]}: {urls.length} {urls.length === 1 ? 'link' : 'links'}
                  </summary>
                  <ul>
                    {urls.map((u) => (
                      <li key={u}>{label(u, result.site)}</li>
                    ))}
                  </ul>
                </details>
              </li>
            ))}
            {(result.blocked?.length ?? 0) > 0 && (
              <li>
                <details>
                  <summary>
                    Refused to connect to a private network: {result.blocked!.length} {result.blocked!.length === 1 ? 'address' : 'addresses'}
                  </summary>
                  <ul>
                    {result.blocked!.map((b) => (
                      <li key={b.target}>{b.target}</li>
                    ))}
                  </ul>
                </details>
              </li>
            )}
          </ul>
        </>
      )}

      <div className="actions">
        <button type="button" className="primary" onClick={() => download(`site-sweeper-${host}-${stamp}.html`, renderHtml(result, null), 'text/html')}>
          Download report
        </button>
        <button type="button" onClick={() => download(`site-sweeper-${host}-${stamp}.json`, JSON.stringify(result, null, 2), 'application/json')}>
          Download data (JSON)
        </button>
        <button type="button" className="link" onClick={onAgain}>
          Sweep another site
        </button>
      </div>
    </section>
  );
}
