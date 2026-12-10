#!/usr/bin/env node
/**
 * site-sweeper <url> [options]
 * site-sweeper --config sweeper.config.json
 *
 * Exit codes: 0 = no issues at or above --fail-on; 1 = there are; 2 = couldn't run (bad options, crash).
 */
import fs from 'node:fs';
import path from 'node:path';
import { atLeast } from './checks.js';
import { sweep } from './crawler.js';
import { diff, renderHtml, renderMarkdown, renderText } from './report.js';
import { DEFAULTS, SEVERITIES, type Severity, type SweepOptions, type SweepResult } from './types.js';

export const HELP = `Site Sweeper: crawls a site in a real browser and reports what's broken.

Usage:
  site-sweeper <url> [options]
  site-sweeper --config sweeper.config.json

Options:
  --out <dir>            Where to write report.html and report.json (default: sweep-report)
  --max-pages <n>        Stop after this many pages (default: ${DEFAULTS.maxPages})
  --max-depth <n>        How many clicks deep to follow links (default: ${DEFAULTS.maxDepth})
  --concurrency <n>      Pages open at once (default: ${DEFAULTS.concurrency})
  --slow-ms <ms>         A page slower than this is "slow" (default: ${DEFAULTS.slowMs})
  --heavy-kb <kb>        A page bigger than this is "heavy" (default: ${DEFAULTS.heavyBytes / 1000})
  --check-external       Also check links to other sites
  --no-hash-routes       Treat #/routes as anchors, not pages
  --ignore-robots        Crawl paths robots.txt disallows (only on your own sites)
  --fail-on <severity>   Exit 1 if any issue is at least this bad: critical, serious, moderate, minor, none (default: critical)
  --help                 Show this help
`;

export interface CliArgs {
  sweep: SweepOptions[];
  out: string;
  failOn: Severity | 'none';
}

export class UsageError extends Error {}

function positiveInt(name: string, value: string | undefined): number {
  const n = Number(value);
  if (!value || !Number.isInteger(n) || n < 1) throw new UsageError(`${name} needs a whole number of 1 or more.`);
  return n;
}

function checkUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new UsageError(`"${value}" isn't a URL. Include https://, e.g. https://example.com`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new UsageError(`Only http and https sites can be swept, not ${url.protocol}`);
  return url.toString();
}

export function parseArgs(argv: string[], readFile: (p: string) => string = (p) => fs.readFileSync(p, 'utf8')): CliArgs | 'help' {
  const base: Omit<SweepOptions, 'url'> = { ...DEFAULTS };
  const urls: string[] = [];
  let out = 'sweep-report';
  let failOn: Severity | 'none' = 'critical';
  let config: string | null = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => argv[++i];
    switch (arg) {
      case '--help':
      case '-h':
        return 'help';
      case '--out':
        out = next() ?? '';
        if (!out) throw new UsageError('--out needs a folder name.');
        break;
      case '--max-pages':
        base.maxPages = positiveInt(arg, next());
        break;
      case '--max-depth':
        base.maxDepth = positiveInt(arg, next());
        break;
      case '--concurrency':
        base.concurrency = positiveInt(arg, next());
        break;
      case '--slow-ms':
        base.slowMs = positiveInt(arg, next());
        break;
      case '--heavy-kb':
        base.heavyBytes = positiveInt(arg, next()) * 1000;
        break;
      case '--check-external':
        base.checkExternal = true;
        break;
      case '--no-hash-routes':
        base.hashRoutes = false;
        break;
      case '--ignore-robots':
        base.respectRobots = false;
        break;
      case '--fail-on': {
        const v = next() as Severity | 'none';
        if (v !== 'none' && !SEVERITIES.includes(v)) throw new UsageError(`--fail-on must be one of: ${SEVERITIES.join(', ')}, none.`);
        failOn = v;
        break;
      }
      case '--config':
        config = next() ?? null;
        if (!config) throw new UsageError('--config needs a file.');
        break;
      default:
        if (arg.startsWith('-')) throw new UsageError(`Unknown option ${arg}. Run with --help to see the options.`);
        urls.push(checkUrl(arg));
    }
  }

  if (config) {
    let parsed: { sites?: unknown; options?: Partial<SweepOptions> };
    try {
      parsed = JSON.parse(readFile(config));
    } catch {
      throw new UsageError(`Couldn't read ${config} as JSON.`);
    }
    if (!Array.isArray(parsed.sites) || parsed.sites.length === 0) throw new UsageError(`${config} needs a "sites" list of URLs.`);
    Object.assign(base, parsed.options ?? {});
    urls.push(...parsed.sites.map((s) => checkUrl(String(s))));
  }
  if (urls.length === 0) throw new UsageError('Give a site to sweep, e.g. site-sweeper https://example.com');
  return { sweep: urls.map((url) => ({ ...base, url })), out, failOn };
}

/** A folder name per site, so several sites can be swept into one report folder. */
export function slug(url: string): string {
  const u = new URL(url);
  return `${u.hostname}${u.pathname}`.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase() || 'site';
}

function readPrevious(file: string): SweepResult | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as SweepResult;
  } catch {
    return null;
  }
}

export async function main(argv: string[], log: (s: string) => void = console.log): Promise<number> {
  let args: CliArgs | 'help';
  try {
    args = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      log(`${error.message}\n`);
      log(HELP);
      return 2;
    }
    throw error;
  }
  if (args === 'help') {
    log(HELP);
    return 0;
  }

  let failed = false;
  const several = args.sweep.length > 1;
  for (const options of args.sweep) {
    const dir = several ? path.join(args.out, slug(options.url)) : args.out;
    fs.mkdirSync(dir, { recursive: true });
    const jsonFile = path.join(dir, 'report.json');
    const previous = readPrevious(jsonFile);
    log(`Sweeping ${options.url} …`);
    const result = await sweep(options);
    const change = diff(previous, result);
    fs.writeFileSync(jsonFile, JSON.stringify(result, null, 2));
    fs.writeFileSync(path.join(dir, 'report.html'), renderHtml(result, change));
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, renderMarkdown(result, change));
    log(renderText(result, change));
    log(`Report: ${path.join(dir, 'report.html')}\n`);
    const failOn = args.failOn;
    if (failOn !== 'none' && result.issues.some((i) => atLeast(i.severity, failOn))) failed = true;
  }
  return failed ? 1 : 0;
}

// Run when called as a program (not when imported by tests).
const invoked = process.argv[1] && path.resolve(process.argv[1]).replace(/\.ts$/, '.js') === path.resolve(new URL(import.meta.url).pathname).replace(/\.ts$/, '.js');
if (invoked) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(`Site Sweeper couldn't finish: ${(error as Error).message}`);
      process.exit(2);
    },
  );
}
