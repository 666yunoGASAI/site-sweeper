/**
 * The single door every browser request goes through in the web version.
 *
 * Chromium is pointed at this proxy, so page loads, redirects, images, scripts, fetch() calls,
 * WebSockets, service workers and link checks all pass through it. For each one it resolves the
 * host itself, refuses private addresses and non-web ports, and then connects to the exact
 * address it checked. Because the browser never resolves names on its own, a DNS answer that
 * changes between the check and the connection (DNS rebinding) can't sneak past.
 */
import http from 'node:http';
import net from 'node:net';
import { portOf, REFUSAL_MESSAGES, vetHost, type Address, type GuardPolicy, type Refusal } from './guard.js';

export interface Blocked {
  /** host:port the page tried to reach. */
  target: string;
  reason: Refusal;
}

export interface GuardProxy {
  /** http://127.0.0.1:port, for Playwright's proxy option. */
  server: string;
  /** Everything refused during this sweep, once per target. */
  blocked: Blocked[];
  close: () => Promise<void>;
}

const HOP_BY_HOP = ['connection', 'keep-alive', 'proxy-connection', 'proxy-authorization', 'proxy-authenticate', 'te', 'trailer', 'upgrade'];
const IDLE_MS = 20_000;

/** Connects to the first vetted address that answers. Never resolves the name again. */
export function connectFirst(addresses: Address[], port: number, timeoutMs = 8_000): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const attempt = (i: number, lastError?: Error) => {
      if (i >= addresses.length) return reject(lastError ?? new Error('no address'));
      const socket = net.connect({ host: addresses[i].address, port, family: addresses[i].family });
      const fail = (error: Error) => {
        socket.destroy();
        attempt(i + 1, error);
      };
      socket.setTimeout(timeoutMs, () => fail(new Error('connect timeout')));
      socket.once('error', fail);
      socket.once('connect', () => {
        socket.setTimeout(0);
        socket.removeListener('error', fail);
        resolve(socket);
      });
    };
    attempt(0);
  });
}

/** A proper page, so the block itself doesn't show up as accessibility issues on the page that hit it. */
function blockPage(reason: Refusal): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Blocked by Site Sweeper</title><meta name="description" content="Site Sweeper refused this connection."></head><body><main><h1>Blocked by Site Sweeper</h1><p>${REFUSAL_MESSAGES[reason]}</p></main></body></html>`;
}

function strip(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = { ...headers };
  for (const h of HOP_BY_HOP) delete out[h];
  return out;
}

export async function startGuardProxy(policy: GuardPolicy): Promise<GuardProxy> {
  const blocked: Blocked[] = [];
  const sockets = new Set<net.Socket>();
  const track = (s: net.Socket) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  };
  const refuse = (target: string, reason: Refusal) => {
    if (!blocked.some((b) => b.target === target)) blocked.push({ target, reason });
  };

  const server = http.createServer(async (req, res) => {
    let url: URL;
    try {
      url = new URL(req.url ?? '');
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (url.protocol !== 'http:') {
      res.writeHead(400).end();
      return;
    }
    const port = portOf(url);
    const vetted = await vetHost(url.hostname, port, policy);
    if (!vetted.ok) {
      refuse(`${url.hostname}:${port}`, vetted.reason);
      res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8', 'X-Site-Sweeper': 'blocked' }).end(blockPage(vetted.reason));
      return;
    }
    let socket: net.Socket;
    try {
      socket = await connectFirst(vetted.addresses, port);
    } catch {
      res.writeHead(502).end();
      return;
    }
    track(socket);
    const upstream = http.request(
      { createConnection: () => socket, method: req.method, path: `${url.pathname}${url.search}`, headers: strip(req.headers), setHost: false, timeout: IDLE_MS },
      (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.statusMessage, strip(answer.headers));
        answer.pipe(res);
      },
    );
    upstream.on('timeout', () => upstream.destroy(new Error('timeout')));
    upstream.on('error', () => (res.headersSent ? res.destroy() : res.writeHead(502).end()));
    res.on('close', () => socket.destroy());
    req.pipe(upstream);
  });

  // HTTPS and WebSockets arrive as CONNECT host:port. The tunnel goes to the vetted address only.
  server.on('connect', async (req: http.IncomingMessage, client: net.Socket, head: Buffer) => {
    track(client);
    client.on('error', () => client.destroy());
    let target: URL;
    try {
      target = new URL(`https://${req.url}`);
    } catch {
      client.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      return;
    }
    const port = target.port ? Number(target.port) : 443;
    const vetted = await vetHost(target.hostname, port, policy);
    if (!vetted.ok) {
      refuse(`${target.hostname}:${port}`, vetted.reason);
      client.end('HTTP/1.1 403 Forbidden\r\nX-Site-Sweeper: blocked\r\n\r\n');
      return;
    }
    let upstream: net.Socket;
    try {
      upstream = await connectFirst(vetted.addresses, port);
    } catch {
      client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      return;
    }
    track(upstream);
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) upstream.write(head);
    upstream.pipe(client);
    client.pipe(upstream);
    upstream.setTimeout(IDLE_MS, () => upstream.destroy());
    upstream.on('error', () => client.destroy());
    upstream.on('close', () => client.destroy());
    client.on('close', () => upstream.destroy());
  });

  // Plain "Upgrade" requests to the proxy itself aren't how browsers tunnel; refuse them.
  server.on('upgrade', (_req, socket: net.Socket) => socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'));
  server.on('connection', track);

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  return {
    server: `http://127.0.0.1:${port}`,
    blocked,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}
