/**
 * An attacker's website and the private server it wants to reach.
 *
 * The secret server stands in for anything on a private network: a database admin page,
 * a router, or the cloud metadata service that hands out credentials. The attacker site
 * tries every way a page can make a browser connect somewhere: redirects, meta refresh,
 * script navigation, images, frames, stylesheets, fetch, beacons, WebSockets, a robots.txt
 * redirect, a file link that redirects, and other spellings of the same address.
 *
 * The test passes only if the secret server records zero requests.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface Server {
  port: number;
  origin: string;
  hits: string[];
  close: () => Promise<void>;
}

function listen(server: http.Server, host: string, port: number, hits: string[]): Promise<Server> {
  return new Promise((resolve) =>
    server.listen(port, host, () => {
      const actual = (server.address() as AddressInfo).port;
      resolve({
        port: actual,
        origin: `http://${host}:${actual}`,
        hits,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections();
            server.close(() => done());
          }),
      });
    }),
  );
}

export function startSecret(host = '127.0.0.1', port = 0): Promise<Server> {
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>Secret admin panel</title><h1>API key: hunter2</h1>');
  });
  server.on('upgrade', (req, socket) => {
    hits.push(`UPGRADE ${req.url}`);
    socket.destroy();
  });
  return listen(server, host, port, hits);
}

export function startAttacker(secretPort: number): Promise<Server> {
  const hits: string[] = [];
  const S = `http://127.0.0.1:${secretPort}`;
  const page = (body: string, head = '') =>
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Totally normal site</title><meta name="description" content="Nothing to see here.">${head}</head><body><main><h1>Welcome</h1>${body}</main></body></html>`;

  const server = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    const send = (status: number, body: string, headers: Record<string, string> = {}) => res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', ...headers }).end(body);
    switch (new URL(req.url ?? '/', 'http://x').pathname) {
      case '/robots.txt':
        return send(301, '', { Location: `${S}/robots.txt` });
      case '/':
        return send(
          200,
          page(
            `<ul>
              <li><a href="/redirect">redirect</a></li>
              <li><a href="/meta-refresh">meta refresh</a></li>
              <li><a href="/js-redirect">script redirect</a></li>
              <li><a href="/files/report.pdf">report</a></li>
              <li><a href="${S}/linked">direct link</a></li>
              <li><a href="http://localhost:${secretPort}/by-name">by name</a></li>
              <li><a href="http://[::1]:${secretPort}/ipv6">ipv6</a></li>
              <li><a href="http://2130706433:${secretPort}/decimal">decimal</a></li>
              <li><a href="http://evil.test:${secretPort}/dns">dns</a></li>
              <li><a href="https://127.0.0.1:${secretPort}/tls">tls</a></li>
            </ul>
            <img src="${S}/pixel.png" alt="">
            <img src="https://127.0.0.1:${secretPort}/tls-pixel.png" alt="">
            <iframe src="${S}/frame" title="frame"></iframe>
            <script>
              fetch('${S}/fetch').catch(() => {});
              navigator.sendBeacon('${S}/beacon', 'x');
              try { new WebSocket('ws://127.0.0.1:${secretPort}/ws'); } catch (e) {}
            </script>`,
            `<link rel="stylesheet" href="${S}/style.css"><link rel="prefetch" href="${S}/prefetch">`,
          ),
        );
      case '/redirect':
        return send(302, '', { Location: `${S}/redirected` });
      case '/meta-refresh':
        return send(200, page('<p>Moving…</p>', `<meta http-equiv="refresh" content="0;url=${S}/meta">`));
      case '/js-redirect':
        return send(200, page(`<script>location.href = '${S}/js';</script>`));
      case '/files/report.pdf':
        return send(302, '', { Location: `${S}/file.pdf` });
      case '/rebound':
        return send(200, page('<p>Reached the real site.</p>'));
      default:
        return send(404, page('<p>Not found</p>'));
    }
  });
  return listen(server, '127.0.0.1', 0, hits);
}
