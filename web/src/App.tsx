import { useEffect, useRef, useState, type FormEvent } from 'react';
import { RULES } from '../../src/checks.js';
import type { SweepEvent } from '../../src/service.js';
import type { SweepResult } from '../../src/types.js';
import { runSweep, SweepError } from './client.js';
import { Progress, type PageRow } from './Progress.js';
import { Results } from './Results.js';

export const REPO = 'https://github.com/666yunoGASAI/site-sweeper';
const EXAMPLE = 'bracket-lord.vercel.app';

type State =
  | { phase: 'idle' }
  | { phase: 'refused'; message: string }
  | { phase: 'running'; site: string; pages: PageRow[]; planned: number; maxPages: number }
  | { phase: 'done'; site: string; pages: PageRow[]; result: SweepResult }
  | { phase: 'failed'; site: string; pages: PageRow[]; message: string };

export function App() {
  const [input, setInput] = useState(() => new URLSearchParams(location.search).get('url') ?? '');
  const [state, setState] = useState<State>({ phase: 'idle' });
  const inputRef = useRef<HTMLInputElement>(null);
  const resultsRef = useRef<HTMLHeadingElement>(null);
  const failedRef = useRef<HTMLDivElement>(null);
  const running = state.phase === 'running';

  useEffect(() => {
    if (state.phase === 'done') resultsRef.current?.focus();
    if (state.phase === 'failed') failedRef.current?.focus();
    if (state.phase === 'refused') inputRef.current?.focus();
  }, [state.phase]);

  async function sweep(event: FormEvent) {
    event.preventDefault();
    if (running) return;
    if (!input.trim()) {
      setState({ phase: 'refused', message: 'Enter the address of the site to sweep, like example.com.' });
      return;
    }
    let pages: PageRow[] = [];
    let site = input.trim();
    let started = false;
    const onEvent = (e: SweepEvent) => {
      if (e.type === 'start') {
        started = true;
        site = e.site;
        setState({ phase: 'running', site, pages, planned: 1, maxPages: e.maxPages });
      } else if (e.type === 'page') {
        pages = [...pages, { url: e.url, status: e.status, loadMs: e.loadMs, error: e.error }];
        setState((s) => (s.phase === 'running' ? { ...s, pages, planned: Math.max(e.planned, pages.length) } : s));
      } else if (e.type === 'done') {
        setState({ phase: 'done', site, pages, result: e.result });
      } else {
        setState({ phase: 'failed', site, pages, message: e.message });
      }
    };
    setState({ phase: 'running', site, pages, planned: 1, maxPages: 10 });
    try {
      await runSweep(site, onEvent);
    } catch (error) {
      const message = error instanceof SweepError ? error.message : 'Something went wrong. Try again in a minute.';
      setState(started ? { phase: 'failed', site, pages, message } : { phase: 'refused', message });
    }
  }

  const refused = state.phase === 'refused' ? state.message : null;

  return (
    <>
      <header className="bar">
        <a className="wordmark" href="/">
          Site Sweeper
        </a>
        <a href={REPO}>Source on GitHub</a>
      </header>

      <main>
        <section className="hero" aria-labelledby="title">
          <h1 id="title">Find what’s broken on your website.</h1>
          <p className="lede">
            Paste a link. Site Sweeper opens up to 10 pages in a real browser and reports broken links, script errors, missing files, accessibility problems and slow pages.
          </p>
          <form className="sweep-form" onSubmit={sweep} noValidate>
            <label htmlFor="url">Website address</label>
            <div className="field">
              <input
                id="url"
                ref={inputRef}
                name="url"
                type="text"
                inputMode="url"
                autoComplete="url"
                spellCheck={false}
                placeholder="example.com"
                value={input}
                onChange={(e) => setInput(e.target.value)}
                aria-invalid={refused ? true : undefined}
                aria-describedby={refused ? 'url-error' : 'url-hint'}
                disabled={running}
              />
              <button type="submit" disabled={running}>
                {running ? 'Sweeping…' : 'Sweep site'}
              </button>
            </div>
            {refused ? (
              <p id="url-error" className="form-error" role="alert">
                {refused}
              </p>
            ) : (
              <p id="url-hint" className="hint">
                No sign-up. Try it on{' '}
                <button type="button" className="link" onClick={() => setInput(EXAMPLE)} disabled={running}>
                  {EXAMPLE}
                </button>
                .
              </p>
            )}
          </form>
        </section>

        {state.phase === 'running' && <Progress site={state.site} pages={state.pages} planned={state.planned} maxPages={state.maxPages} running />}

        {state.phase === 'failed' && (
          <>
            <div className="failed" role="alert" tabIndex={-1} ref={failedRef}>
              <h2>The sweep didn’t finish</h2>
              <p>{state.message}</p>
            </div>
            {state.pages.length > 0 && <Progress site={state.site} pages={state.pages} planned={state.pages.length} maxPages={state.pages.length} running={false} />}
          </>
        )}

        {state.phase === 'done' && <Results result={state.result} headingRef={resultsRef} onAgain={() => inputRef.current?.focus()} />}

        {(state.phase === 'idle' || state.phase === 'refused') && (
          <section className="checks" aria-labelledby="checks-title">
            <h2 id="checks-title">What it checks on every page</h2>
            <dl>
              {RULES.filter((r) => r.id !== 'site-down').map((r) => (
                <div key={r.id}>
                  <dt>{r.title}</dt>
                  <dd>{r.why}</dd>
                </div>
              ))}
            </dl>
          </section>
        )}
      </main>

      <footer>
        <p>
          The web version sweeps up to 10 pages in about 40 seconds, 5 sweeps an hour. It obeys robots.txt and won’t connect to private networks. For whole sites, scheduled sweeps or sites on your own machine, use the{' '}
          <a href={REPO}>command-line version</a>.
        </p>
        <p>Sweeps aren’t saved: results stay in this tab until you download them. Built by Akinon.</p>
      </footer>
    </>
  );
}
