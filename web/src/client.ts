/**
 * Talks to POST /api/sweep: refusals come back as JSON with a plain-language message,
 * sweeps as newline-delimited JSON events.
 */
import type { SweepEvent } from '../../src/service.js';

export class SweepError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

/** Calls onLine for each complete line, including a last line with no newline after it. */
export async function readLines(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    buffer += decoder.decode(value, { stream: !done });
    let newline = buffer.indexOf('\n');
    while (newline !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) onLine(line);
      newline = buffer.indexOf('\n');
    }
    if (done) break;
  }
  if (buffer.trim()) onLine(buffer.trim());
}

export async function runSweep(url: string, onEvent: (event: SweepEvent) => void, fetchImpl: typeof fetch = fetch): Promise<void> {
  let res: Response;
  try {
    res = await fetchImpl('/api/sweep', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }) });
  } catch {
    throw new SweepError("Couldn't reach Site Sweeper. Check your connection and try again.", 'network');
  }
  if (!res.ok) {
    let body: { error?: unknown; code?: unknown } = {};
    try {
      body = await res.json();
    } catch {
      // not JSON: a gateway or platform error page
    }
    throw new SweepError(typeof body.error === 'string' ? body.error : `Site Sweeper answered with an error (${res.status}). Try again in a minute.`, typeof body.code === 'string' ? body.code : undefined);
  }
  if (!res.body) throw new SweepError('Site Sweeper sent an empty answer. Try again in a minute.', 'empty');

  let finished = false;
  try {
    await readLines(res.body, (line) => {
      let event: SweepEvent;
      try {
        event = JSON.parse(line);
      } catch {
        return; // a damaged line: skip it, the final event decides the outcome
      }
      if (event.type === 'done' || event.type === 'error') finished = true;
      onEvent(event);
    });
  } catch {
    if (!finished) throw new SweepError('The connection dropped before the sweep finished. Try again.', 'dropped');
  }
  if (!finished) throw new SweepError('The connection closed before the sweep finished. The site may be too slow for the web version; try again, or use the command-line version.', 'dropped');
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}
