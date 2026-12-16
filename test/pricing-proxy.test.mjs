import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import * as net from 'node:net';
import { gzipSync } from 'node:zlib';
import {
  ProxyConnectError,
  fetchBoundedViaProxy,
  parseRegInternetSettings,
  parseWindowsProxyServer,
  resolveProxyForUrl,
  resolveProxyFromEnv,
  shouldBypassProxy,
} from '../dist/net-proxy.js';

test('parseWindowsProxyServer 解析裸地址、URL 与分协议配置', () => {
  assert.equal(parseWindowsProxyServer('127.0.0.1:7897', 'https:'), 'http://127.0.0.1:7897/');
  assert.equal(parseWindowsProxyServer('http://127.0.0.1:8080', 'https:'), 'http://127.0.0.1:8080/');
  assert.equal(
    parseWindowsProxyServer('http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:7892', 'https:'),
    'http://127.0.0.1:7891/'
  );
  assert.equal(
    parseWindowsProxyServer('http=127.0.0.1:7890;socks=127.0.0.1:7892', 'https:'),
    'http://127.0.0.1:7890/'
  );
  assert.equal(parseWindowsProxyServer('socks=127.0.0.1:7898', 'https:'), 'socks5://127.0.0.1:7898');
  assert.equal(parseWindowsProxyServer('', 'https:'), null);
});

test('parseRegInternetSettings 解析 reg.exe Internet Settings 输出', () => {
  const sample = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:7897
    ProxyOverride    REG_SZ    localhost;127.*;*.local;<local>
`;
  assert.deepEqual(parseRegInternetSettings(sample), {
    enabled: true,
    proxyServer: '127.0.0.1:7897',
    proxyOverride: 'localhost;127.*;*.local;<local>',
  });

  const disabledSample = `
    ProxyEnable    REG_DWORD    0x0
    ProxyServer    REG_SZ    127.0.0.1:7897
`;
  assert.equal(parseRegInternetSettings(disabledSample).enabled, false);
});

test('shouldBypassProxy 正确识别回环、通配符、域名后缀与 <local>', () => {
  assert.equal(shouldBypassProxy('127.0.0.1', ''), true);
  assert.equal(shouldBypassProxy('localhost', ''), true);
  assert.equal(shouldBypassProxy('[::1]', ''), true);
  assert.equal(shouldBypassProxy('10.20.30.40', 'localhost;10.*;<local>'), true);
  assert.equal(shouldBypassProxy('intranet', '<local>'), true);
  assert.equal(shouldBypassProxy('raw.githubusercontent.com', 'localhost;127.*;*.local;<local>'), false);
  assert.equal(shouldBypassProxy('api.example.com', '.example.com'), true);
  assert.equal(shouldBypassProxy('example.com', '.example.com'), true);
});

test('resolveProxyForUrl 优先使用环境变量并回退至 Windows 系统代理', async () => {
  const target = new URL('https://raw.githubusercontent.com/Enzoo404/gravitybox/main/assets/pricing-feed.json');
  const loopback = new URL('http://127.0.0.1:9999/feed.json');

  assert.equal(
    await resolveProxyForUrl(loopback, {
      env: { HTTPS_PROXY: 'http://127.0.0.1:7897' },
      winProxy: { enabled: true, proxyServer: '127.0.0.1:7897', proxyOverride: '' },
    }),
    null
  );

  assert.equal(
    resolveProxyFromEnv(target, { HTTPS_PROXY: 'http://127.0.0.1:8888', HTTP_PROXY: 'http://127.0.0.1:7777' }),
    'http://127.0.0.1:8888/'
  );

  assert.equal(
    await resolveProxyForUrl(target, {
      env: {},
      winProxy: { enabled: true, proxyServer: '127.0.0.1:7897', proxyOverride: 'localhost;127.*' },
    }),
    'http://127.0.0.1:7897/'
  );

  assert.equal(
    await resolveProxyForUrl(target, {
      env: {},
      winProxy: { enabled: false, proxyServer: '127.0.0.1:7897', proxyOverride: '' },
    }),
    null
  );
});

test('fetchBoundedViaProxy 支持 HTTP 代理（含 gzip + chunked + 302 与大小限制）', async (t) => {
  const payload = JSON.stringify({ version: '2026-12-10-r1', prices: { 'gemini-4-neon': { input: 1, output: 2, cached: 0.1 } } });
  const gzipped = gzipSync(Buffer.from(payload, 'utf8'));

  const proxyServer = createServer((req, res) => {
    if (req.url === 'http://pricing.example.test/redirect.json') {
      res.writeHead(302, { Location: 'https://pricing.example.test/feed.json' });
      res.end();
      return;
    }
    if (req.url === 'http://pricing.example.test/huge.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(Buffer.alloc(2048, 0x61));
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Encoding': 'gzip',
      'Transfer-Encoding': 'chunked',
    });
    const half = Math.floor(gzipped.length / 2);
    res.write(gzipped.subarray(0, half));
    setTimeout(() => res.end(gzipped.subarray(half)), 10);
  });

  await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => proxyServer.close(resolve)));
  const port = proxyServer.address().port;
  const proxyUrl = `http://127.0.0.1:${port}`;

  const okRes = await fetchBoundedViaProxy(new URL('http://pricing.example.test/feed.json'), proxyUrl, {
    headers: { 'User-Agent': 'GravityBox/test' },
    signal: AbortSignal.timeout(5000),
    maxBytes: 1024 * 1024,
    tooLargeMessage: 'too large',
  });
  assert.equal(okRes.status, 200);
  assert.deepEqual(JSON.parse(Buffer.from(okRes.bodyBytes).toString('utf8')), JSON.parse(payload));

  const redirRes = await fetchBoundedViaProxy(new URL('http://pricing.example.test/redirect.json'), proxyUrl, {
    headers: { 'User-Agent': 'GravityBox/test' },
    signal: AbortSignal.timeout(5000),
    maxBytes: 1024 * 1024,
    tooLargeMessage: 'too large',
  });
  assert.equal(redirRes.status, 302);
  assert.equal(redirRes.location, 'https://pricing.example.test/feed.json');

  await assert.rejects(
    () =>
      fetchBoundedViaProxy(new URL('http://pricing.example.test/huge.json'), proxyUrl, {
        headers: { 'User-Agent': 'GravityBox/test' },
        signal: AbortSignal.timeout(5000),
        maxBytes: 512,
        tooLargeMessage: 'RESPONSE_TOO_LARGE',
      }),
    /RESPONSE_TOO_LARGE/
  );
});

test('fetchBoundedViaProxy 支持 SOCKS5 代理隧道并在代理不可达时抛出 ProxyConnectError', async (t) => {
  const payload = JSON.stringify({ version: '2026-12-10-r1', ok: true });
  const socksServer = net.createServer((socket) => {
    let stage = 0;
    socket.on('data', (chunk) => {
      if (stage === 0) {
        assert.equal(chunk[0], 0x05);
        stage = 1;
        socket.write(Buffer.from([0x05, 0x00]));
        return;
      }
      if (stage === 1) {
        assert.equal(chunk[0], 0x05);
        assert.equal(chunk[1], 0x01); // CONNECT
        stage = 2;
        socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 80]));
        return;
      }
      if (stage === 2) {
        stage = 3;
        const body = Buffer.from(payload, 'utf8');
        socket.write(
          `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`
        );
        socket.end(body);
      }
    });
  });

  await new Promise((resolve) => socksServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => socksServer.close(resolve)));
  const port = socksServer.address().port;

  const res = await fetchBoundedViaProxy(
    new URL('http://pricing.example.test/feed.json'),
    `socks5://127.0.0.1:${port}`,
    {
      headers: { 'User-Agent': 'GravityBox/test' },
      signal: AbortSignal.timeout(5000),
      maxBytes: 1024 * 1024,
      tooLargeMessage: 'too large',
    }
  );
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(Buffer.from(res.bodyBytes).toString('utf8')), { version: '2026-12-10-r1', ok: true });

  await assert.rejects(
    () =>
      fetchBoundedViaProxy(new URL('https://pricing.example.test/feed.json'), 'http://127.0.0.1:1', {
        headers: { 'User-Agent': 'GravityBox/test' },
        signal: AbortSignal.timeout(5000),
        maxBytes: 1024 * 1024,
        tooLargeMessage: 'too large',
      }),
    (err) => err instanceof ProxyConnectError
  );
});
