import { describe, expect, it } from 'vitest';
import { HELP, parseArgs, slug, UsageError } from '../../src/cli.js';
import { DEFAULTS } from '../../src/types.js';

describe('command line', () => {
  it('sweeps one site with defaults', () => {
    expect(parseArgs(['https://example.com'])).toEqual({ sweep: [{ ...DEFAULTS, url: 'https://example.com/' }], out: 'sweep-report', failOn: 'critical' });
  });

  it('reads every option', () => {
    const args = parseArgs(['https://a.example/x', '--out', 'r', '--max-pages', '10', '--max-depth', '2', '--concurrency', '1', '--slow-ms', '1500', '--heavy-kb', '800', '--check-external', '--no-hash-routes', '--ignore-robots', '--fail-on', 'serious']);
    expect(args).toEqual({
      sweep: [{ ...DEFAULTS, url: 'https://a.example/x', maxPages: 10, maxDepth: 2, concurrency: 1, slowMs: 1500, heavyBytes: 800_000, checkExternal: true, hashRoutes: false, respectRobots: false }],
      out: 'r',
      failOn: 'serious',
    });
    expect(parseArgs(['https://a.example', '--fail-on', 'none'])).toMatchObject({ failOn: 'none' });
    expect(parseArgs(['--help'])).toBe('help');
    expect(parseArgs(['-h'])).toBe('help');
  });

  it('explains bad input', () => {
    const err = (argv: string[]) => {
      try {
        parseArgs(argv, () => 'not json');
        return null;
      } catch (e) {
        expect(e).toBeInstanceOf(UsageError);
        return (e as Error).message;
      }
    };
    expect(err([])).toBe('Give a site to sweep, e.g. site-sweeper https://example.com');
    expect(err(['example.com'])).toBe('"example.com" isn\'t a URL. Include https://, e.g. https://example.com');
    expect(err(['file:///etc/passwd'])).toBe('Only http and https sites can be swept, not file:');
    expect(err(['https://a.example', '--max-pages', '0'])).toBe('--max-pages needs a whole number of 1 or more.');
    expect(err(['https://a.example', '--max-depth', '2.5'])).toBe('--max-depth needs a whole number of 1 or more.');
    expect(err(['https://a.example', '--concurrency'])).toBe('--concurrency needs a whole number of 1 or more.');
    expect(err(['https://a.example', '--fail-on', 'bad'])).toBe('--fail-on must be one of: critical, serious, moderate, minor, none.');
    expect(err(['https://a.example', '--verbose'])).toBe('Unknown option --verbose. Run with --help to see the options.');
    expect(err(['https://a.example', '--out'])).toBe('--out needs a folder name.');
    expect(err(['--config'])).toBe('--config needs a file.');
    expect(err(['--config', 'x.json'])).toBe("Couldn't read x.json as JSON.");
  });

  it('sweeps several sites from a config file, with shared options', () => {
    const config = JSON.stringify({ sites: ['https://one.example', 'https://two.example/app'], options: { maxPages: 5 } });
    const args = parseArgs(['--config', 'sweeper.config.json', '--fail-on', 'serious'], () => config);
    expect(args).not.toBe('help');
    if (args === 'help') return;
    expect(args.sweep.map((s) => [s.url, s.maxPages])).toEqual([
      ['https://one.example/', 5],
      ['https://two.example/app', 5],
    ]);
    expect(() => parseArgs(['--config', 'c.json'], () => '{"sites":[]}')).toThrow('c.json needs a "sites" list of URLs.');
    expect(() => parseArgs(['--config', 'c.json'], () => '{"sites":["nope"]}')).toThrow('"nope" isn\'t a URL');
  });

  it('names report folders after the site', () => {
    expect(slug('https://bracket-lord.vercel.app/')).toBe('bracket-lord-vercel-app');
    expect(slug('https://x.example/docs/v2/')).toBe('x-example-docs-v2');
  });

  it('documents every option in --help', () => {
    for (const option of ['--out', '--max-pages', '--max-depth', '--concurrency', '--slow-ms', '--heavy-kb', '--check-external', '--no-hash-routes', '--ignore-robots', '--fail-on', '--config']) {
      expect(HELP).toContain(option);
    }
  });
});
