import { describe, expect, it, vi } from 'vitest';
import type { SweepEvent } from '../../src/service.js';
import { duration } from '../../web/src/Progress.js';
import { hostOf, readLines, runSweep, SweepError } from '../../web/src/client.js';

/** A body that arrives in the given chunks, the way a slow network splits it. */
function body(chunks: string[], fail = false): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  let i = 0;
  // pull() hands out one chunk per read, so a failure comes after the chunks, as on a real network.
  return new ReadableStream({
    pull(c) {
      if (i < chunks.length) c.enqueue(enc.encode(chunks[i++]));
      else if (fail) c.error(new Error('reset'));
      else c.close();
    },
  });
}

const respond = (res: Response | (() => Response)) => vi.fn(async () => (typeof res === 'function' ? res() : res)) as unknown as typeof fetch;
const ndjson = (chunks: string[], fail = false) => new Response(body(chunks, fail), { status: 200 });

async function events(f: typeof fetch): Promise<SweepEvent[]> {
  const got: SweepEvent[] = [];
  await runSweep('example.com', (e) => got.push(e), f);
  return got;
}

const start = '{"type":"start","site":"https://example.com/","maxPages":10}\n';
const page = '{"type":"page","url":"https://example.com/","status":200,"loadMs":12,"done":1,"planned":3}\n';
const done = '{"type":"done","result":{"site":"https://example.com/"}}\n';

describe('readLines', () => {
  it('joins lines split across chunks and keeps a last line with no newline', async () => {
    const lines: string[] = [];
    await readLines(body(['{"a":', '1}\n{"b"', ':2}\n\n  \n  {"c":3}  ']), (l) => lines.push(l));
    expect(lines).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
    const none: string[] = [];
    await readLines(body(['{"a":1}\n   ']), (l) => none.push(l));
    expect(none).toEqual(['{"a":1}']);
  });

  it('decodes characters split between chunks', async () => {
    const bytes = new TextEncoder().encode('“ok”\n');
    const lines: string[] = [];
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(bytes.slice(0, 2));
        c.enqueue(bytes.slice(2));
        c.close();
      },
    });
    await readLines(stream, (l) => lines.push(l));
    expect(lines).toEqual(['“ok”']);
  });
});

describe('runSweep', () => {
  it('posts the address as JSON and passes every event on', async () => {
    const f = respond(ndjson([start, page.slice(0, 20), page.slice(20) + done]));
    expect((await events(f)).map((e) => e.type)).toEqual(['start', 'page', 'done']);
    expect(f).toHaveBeenCalledWith('/api/sweep', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"url":"example.com"}' });
  });

  it('accepts an error event as a finished sweep and skips damaged lines', async () => {
    const got = await events(respond(ndjson([start, '{"type":"pa\n', '{"type":"error","message":"ran out of time"}'])));
    expect(got).toEqual([JSON.parse(start), { type: 'error', message: 'ran out of time' }]);
  });

  it("shows the server's own words when it refuses", async () => {
    const f = respond(() => new Response(JSON.stringify({ code: 'rate-limit', error: "You've used all 5 sweeps for this hour." }), { status: 429 }));
    await expect(events(f)).rejects.toEqual(new SweepError("You've used all 5 sweeps for this hour.", 'rate-limit'));
    await expect(events(f)).rejects.toMatchObject({ code: 'rate-limit' });
  });

  it("doesn't show an error field that isn't text", async () => {
    await expect(events(respond(new Response(JSON.stringify({ error: 42, code: 7 }), { status: 503 })))).rejects.toMatchObject({ message: 'Site Sweeper answered with an error (503). Try again in a minute.', code: undefined });
  });

  it('explains a platform error page that is not JSON', async () => {
    await expect(events(respond(new Response('<html>504 Gateway Timeout</html>', { status: 504 })))).rejects.toMatchObject({ message: 'Site Sweeper answered with an error (504). Try again in a minute.', code: undefined });
  });

  it('explains a network failure', async () => {
    const f = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }) as unknown as typeof fetch;
    await expect(events(f)).rejects.toMatchObject({ code: 'network', message: "Couldn't reach Site Sweeper. Check your connection and try again." });
  });

  it('explains a stream that ends or breaks before the result', async () => {
    await expect(events(respond(ndjson([start, page])))).rejects.toMatchObject({ code: 'dropped', message: expect.stringMatching(/^The connection closed before the sweep finished/) });
    await expect(events(respond(ndjson([start, page], true)))).rejects.toMatchObject({ code: 'dropped', message: 'The connection dropped before the sweep finished. Try again.' });
    await expect(events(respond(new Response(null, { status: 200 })))).rejects.toMatchObject({ code: 'empty', message: 'Site Sweeper sent an empty answer. Try again in a minute.' });
  });

  it("doesn't complain if the connection breaks after the result arrived", async () => {
    expect((await events(respond(ndjson([start, done], true)))).map((e) => e.type)).toEqual(['start', 'done']);
  });
});

describe('small formatting helpers', () => {
  it('shows milliseconds under a second and seconds above', () => {
    expect(duration(0)).toBe('0 ms');
    expect(duration(240.4)).toBe('240 ms');
    expect(duration(999)).toBe('999 ms');
    expect(duration(1000)).toBe('1.0 s');
    expect(duration(1640)).toBe('1.6 s');
  });

  it('shows a host, or the text itself when it is not an address', () => {
    expect(hostOf('https://shop.example:8443/a')).toBe('shop.example:8443');
    expect(hostOf('nonsense')).toBe('nonsense');
  });
});
