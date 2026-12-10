/**
 * Summaries, the diff against the last sweep, and the three report formats:
 * JSON (for the next diff), a self-contained HTML page, and Markdown (GitHub job summary).
 */
import { RULES } from './checks.js';
import { CATEGORIES, SEVERITIES, type Category, type Issue, type Severity, type SweepResult } from './types.js';
import { label } from './url.js';

export interface Summary {
  pages: number;
  links: number;
  issues: number;
  bySeverity: Record<Severity, number>;
  byCategory: Record<Category, number>;
  cleanPages: number;
  pagesWithIssues: number;
}

export function summarise(result: SweepResult): Summary {
  const bySeverity = Object.fromEntries(SEVERITIES.map((s) => [s, 0])) as Record<Severity, number>;
  const byCategory = Object.fromEntries(CATEGORIES.map((c) => [c, 0])) as Record<Category, number>;
  for (const i of result.issues) {
    bySeverity[i.severity] += 1;
    byCategory[i.category] += 1;
  }
  const pagesWithIssues = new Set(result.issues.map((i) => i.page));
  return {
    pages: result.pages.length,
    links: result.links.length,
    issues: result.issues.length,
    bySeverity,
    byCategory,
    // A page that answered with an error isn't clean, even though its issue is filed on the pages linking to it.
    cleanPages: result.pages.filter((p) => !p.error && p.status !== null && p.status < 400 && !pagesWithIssues.has(p.url)).length,
    pagesWithIssues: pagesWithIssues.size,
  };
}

/** Same problem, same place: survives re-runs even if the wording or numbers change (e.g. load time). */
export function ruleTitle(id: string): string {
  return RULES.find((r) => r.id === id)?.title ?? id;
}

/** "Broken link: Link to /shop answers 500." for one-line outputs. */
export function oneLine(i: Issue): string {
  return `${ruleTitle(i.rule)}: ${i.message}`;
}

export function issueKey(i: Issue): string {
  return [i.rule, i.page, i.target ?? ''].join('\u0001');
}

export interface Diff {
  added: Issue[];
  fixed: Issue[];
  unchanged: number;
}

export function diff(previous: SweepResult | null, current: SweepResult): Diff | null {
  if (!previous || previous.site !== current.site) return null;
  const before = new Map(previous.issues.map((i) => [issueKey(i), i]));
  const now = new Map(current.issues.map((i) => [issueKey(i), i]));
  return {
    added: current.issues.filter((i) => !before.has(issueKey(i))),
    fixed: previous.issues.filter((i) => !now.has(issueKey(i))),
    unchanged: [...now.keys()].filter((k) => before.has(k)).length,
  };
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function headline(summary: Summary): string {
  if (summary.issues === 0) return `All clear: ${plural(summary.pages, 'page')} swept, no issues.`;
  const worst = SEVERITIES.filter((s) => summary.bySeverity[s] > 0)
    .map((s) => `${summary.bySeverity[s]} ${s}`)
    .join(', ');
  return `${plural(summary.issues, 'issue')} on ${plural(summary.pagesWithIssues, 'page')} (${worst}), ${plural(summary.pages, 'page')} swept.`;
}

// ---------------------------------------------------------------------------
// Markdown (GitHub Actions job summary)
// ---------------------------------------------------------------------------

export function renderMarkdown(result: SweepResult, change: Diff | null): string {
  const s = summarise(result);
  const lines = [`### 🧹 Site Sweeper: ${result.site}`, '', `**${headline(s)}**`, ''];
  if (change) lines.push(`Since the last sweep: **${change.added.length} new**, **${change.fixed.length} fixed**, ${change.unchanged} unchanged.`, '');
  lines.push('| Severity | Issues |', '|---|---|', ...SEVERITIES.map((sev) => `| ${sev} | ${s.bySeverity[sev]} |`), '');
  const top = (change ? change.added : result.issues).slice(0, 15);
  if (top.length) {
    lines.push(change ? '**New issues**' : '**Issues**', '', '| | Page | Problem |', '|---|---|---|');
    for (const i of top) lines.push(`| ${i.severity} | \`${label(i.page, result.site)}\` | ${oneLine(i).replace(/\|/g, '\\|')} |`);
    const more = (change ? change.added : result.issues).length - top.length;
    if (more > 0) lines.push('', `…and ${more} more in the HTML report.`);
  }
  return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// Plain text (terminal)
// ---------------------------------------------------------------------------

export function renderText(result: SweepResult, change: Diff | null): string {
  const s = summarise(result);
  const out = [`Site Sweeper · ${result.site}`, headline(s)];
  if (change) out.push(`Since the last sweep: ${change.added.length} new, ${change.fixed.length} fixed, ${change.unchanged} unchanged.`);
  for (const i of result.issues) out.push(`  ${i.severity.padEnd(8)} ${label(i.page, result.site).padEnd(28)} ${oneLine(i)}`);
  return out.join('\n');
}

// ---------------------------------------------------------------------------
// HTML (one self-contained file: no network, works from a CI artifact)
// ---------------------------------------------------------------------------

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export function renderHtml(result: SweepResult, change: Diff | null): string {
  const s = summarise(result);
  const added = new Set(change?.added.map(issueKey) ?? []);
  const when = new Date(result.finishedAt).toUTCString();

  const rows = result.issues
    .map(
      (i) => `<tr data-severity="${i.severity}" data-category="${i.category}">
  <td><span class="sev sev-${i.severity}">${i.severity}</span>${added.has(issueKey(i)) ? ' <span class="new">new</span>' : ''}</td>
  <td><a href="${esc(i.page)}">${esc(label(i.page, result.site))}</a></td>
  <td><strong>${esc(ruleTitle(i.rule))}</strong><br>${esc(i.message)}</td>
</tr>`,
    )
    .join('\n');

  const pageRows = result.pages
    .map((p) => {
      const n = result.issues.filter((i) => i.page === p.url).length;
      return `<tr><td><a href="${esc(p.url)}">${esc(label(p.url, result.site))}</a></td><td>${p.error ? 'failed' : p.status}</td><td>${(p.loadMs / 1000).toFixed(1)} s</td><td>${Math.round(p.bytes / 1024)} KB</td><td>${n === 0 ? '<span class="ok">clean</span>' : n}</td></tr>`;
    })
    .join('\n');

  const fixedList = change?.fixed.length
    ? `<section aria-labelledby="fixed-title"><h2 id="fixed-title">Fixed since the last sweep</h2><ul class="fixed">${change.fixed
        .map((i) => `<li><span class="sev sev-${i.severity}">${i.severity}</span> ${esc(label(i.page, result.site))}: ${esc(oneLine(i))}</li>`)
        .join('')}</ul></section>`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Site Sweeper report · ${esc(result.site)}</title>
<style>
  :root { --ink:#16181d; --soft:#555c66; --line:#dfe2e6; --paper:#fbfaf7; --critical:#b3261e; --serious:#b4530a; --moderate:#7a5d00; --minor:#4b5563; --ok:#1f6f43; }
  * { box-sizing: border-box; }
  body { margin: 0; font: 16px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: var(--ink); background: var(--paper); }
  header { padding: 1.5rem 2rem; border-bottom: 3px solid var(--ink); background: #fff; }
  h1 { margin: 0; font-size: 1.6rem; } h2 { font-size: 1.2rem; margin: 2rem 0 .75rem; }
  .site { color: var(--soft); margin: .25rem 0 0; word-break: break-all; }
  main { max-width: 1100px; margin: 0 auto; padding: 1.5rem 2rem 3rem; }
  .headline { font-size: 1.25rem; font-weight: 700; margin: 0 0 1rem; }
  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: .75rem; margin: 0; padding: 0; }
  .card { list-style: none; background: #fff; border: 1px solid var(--line); border-radius: 10px; padding: .75rem 1rem; }
  .card b { display: block; font-size: 1.8rem; line-height: 1.1; }
  .change { margin: 1rem 0 0; padding: .75rem 1rem; border-radius: 10px; background: #eef3f8; }
  .filters { display: flex; flex-wrap: wrap; gap: .5rem 1.25rem; align-items: center; margin: .5rem 0 1rem; }
  .filters fieldset { border: 0; padding: 0; margin: 0; display: flex; gap: .75rem; flex-wrap: wrap; }
  .filters legend { font-weight: 700; margin-right: .5rem; float: left; }
  label { white-space: nowrap; }
  table { width: 100%; border-collapse: collapse; background: #fff; border: 1px solid var(--line); border-radius: 10px; overflow: hidden; }
  th, td { text-align: left; vertical-align: top; padding: .6rem .75rem; border-bottom: 1px solid var(--line); }
  th { font-size: .85rem; color: var(--soft); background: #f3f4f6; }
  td a { color: var(--ink); word-break: break-all; }
  .sev { display: inline-block; padding: .05rem .5rem; border-radius: 6px; font-size: .8rem; font-weight: 700; color: #fff; }
  .sev-critical { background: var(--critical); } .sev-serious { background: var(--serious); } .sev-moderate { background: var(--moderate); } .sev-minor { background: var(--minor); }
  .new { font-size: .75rem; font-weight: 700; color: var(--critical); }
  .ok { color: var(--ok); font-weight: 700; }
  .fixed { padding-left: 1.2rem; }
  .empty { padding: 1rem; background: #fff; border: 1px solid var(--line); border-radius: 10px; }
  footer { color: var(--soft); font-size: .85rem; text-align: center; padding: 1.5rem; }
  :focus-visible { outline: 3px solid #1d4ed8; outline-offset: 2px; }
</style>
</head>
<body>
<header>
  <h1>🧹 Site Sweeper report</h1>
  <p class="site">${esc(result.site)} · swept ${esc(when)}</p>
</header>
<main>
  <p class="headline" data-testid="headline">${esc(headline(s))}</p>
  <ul class="cards" aria-label="Summary">
    <li class="card"><b>${s.pages}</b>pages swept</li>
    <li class="card"><b>${s.cleanPages}</b>clean pages</li>
    <li class="card"><b>${s.links}</b>links checked</li>
    ${SEVERITIES.map((sev) => `<li class="card"><b>${s.bySeverity[sev]}</b>${sev}</li>`).join('\n    ')}
  </ul>
  ${change ? `<p class="change" data-testid="change">Since the last sweep: <strong>${change.added.length} new</strong>, <strong>${change.fixed.length} fixed</strong>, ${change.unchanged} unchanged.</p>` : ''}

  <section aria-labelledby="issues-title">
    <h2 id="issues-title">Issues</h2>
    ${
      result.issues.length === 0
        ? '<p class="empty">No issues found. 🎉</p>'
        : `<div class="filters">
      <fieldset><legend>Severity</legend>${SEVERITIES.map((sev) => `<label><input type="checkbox" name="severity" value="${sev}" checked> ${sev} (${s.bySeverity[sev]})</label>`).join('')}</fieldset>
      <label>Category <select name="category"><option value="">All</option>${CATEGORIES.map((c) => `<option value="${c}">${c} (${s.byCategory[c]})</option>`).join('')}</select></label>
      <label>Search <input type="search" name="q"></label>
      <p role="status" aria-live="polite" data-testid="shown"></p>
    </div>
    <table id="issues">
      <caption class="sr-only" style="position:absolute;left:-9999px">Issues found</caption>
      <thead><tr><th scope="col">Severity</th><th scope="col">Page</th><th scope="col">Problem</th></tr></thead>
      <tbody>
${rows}
      </tbody>
    </table>`
    }
  </section>
  ${fixedList}
  <section aria-labelledby="pages-title">
    <h2 id="pages-title">Pages</h2>
    <table>
      <thead><tr><th scope="col">Page</th><th scope="col">Status</th><th scope="col">Load</th><th scope="col">Size</th><th scope="col">Issues</th></tr></thead>
      <tbody>
${pageRows}
      </tbody>
    </table>
  </section>
</main>
<footer>Generated by Site Sweeper · built by Akinon</footer>
<script>
(function () {
  var table = document.getElementById('issues');
  if (!table) return;
  var rows = Array.prototype.slice.call(table.tBodies[0].rows);
  var shown = document.querySelector('[data-testid="shown"]');
  function apply() {
    var sev = Array.prototype.slice.call(document.querySelectorAll('input[name="severity"]:checked')).map(function (i) { return i.value; });
    var cat = document.querySelector('select[name="category"]').value;
    var q = document.querySelector('input[name="q"]').value.toLowerCase();
    var n = 0;
    rows.forEach(function (r) {
      var ok = sev.indexOf(r.dataset.severity) !== -1 && (!cat || r.dataset.category === cat) && (!q || r.textContent.toLowerCase().indexOf(q) !== -1);
      r.hidden = !ok;
      if (ok) n++;
    });
    shown.textContent = 'Showing ' + n + ' of ' + rows.length + ' issues';
  }
  document.querySelectorAll('.filters input, .filters select').forEach(function (el) { el.addEventListener('input', apply); el.addEventListener('change', apply); });
  apply();
})();
</script>
</body>
</html>
`;
}
