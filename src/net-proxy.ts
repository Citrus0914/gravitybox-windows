import { execFile } from 'node:child_process';
import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import * as tls from 'node:tls';
import { promisify } from 'node:util';
import * as zlib from 'node:zlib';
import { sanitizeError } from './files.js';

const execFileAsync = promisify(execFile);

export interface WindowsSystemProxyConfig {
  enabled: boolean;
  proxyServer: string;
  proxyOverride: string;
}

export interface ProxyFetchResponse {
  status: number;
  location: string | null;
  finalUrl: string;
  bodyBytes: Uint8Array;
}

export class ProxyConnectError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'ProxyConnectError';
  }
}

const MAX_RESPONSE_HEADER_BYTES = 64 * 1024;
const WIN_PROXY_CACHE_TTL_MS = 5000;
let cachedWinProxy: { expiresAt: number; value: WindowsSystemProxyConfig | null } | null = null;

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return (
    lower === '127.0.0.1' ||
    lower === 'localhost' ||
    lower === '::1' ||
    lower.endsWith('.localhost')
  );
}

function wildcardPatternToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i');
}

/** 判断目标主机是否命中代理绕过列表（NO_PROXY 或 Windows ProxyOverride）。 */
export function shouldBypassProxy(hostname: string, bypassList?: string): boolean {
  const cleanHost = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!cleanHost || isLoopbackHost(cleanHost)) return true;
  if (!bypassList || !bypassList.trim()) return false;

  const entries = bypassList
    .split(/[;,]/)
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);

  for (const rawEntry of entries) {
    if (rawEntry === '*') return true;
    if (rawEntry === '<local>') {
      if (!cleanHost.includes('.')) return true;
      continue;
    }
    const entryHost = rawEntry.replace(/^\[|\]$/g, '').replace(/:\d+$/, '');
    if (!entryHost) continue;
    if (entryHost.includes('*')) {
      if (wildcardPatternToRegex(entryHost).test(cleanHost)) return true;
      continue;
    }
    const normalizedSuffix = entryHost.startsWith('.') ? entryHost : `.${entryHost}`;
    if (cleanHost === entryHost.replace(/^\./, '') || cleanHost.endsWith(normalizedSuffix)) {
      return true;
    }
  }
  return false;
}

function normalizeProxyEntry(rawValue: string, defaultScheme = 'http'): string | null {
  const trimmed = rawValue.trim();
  if (!trimmed) return null;
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
    ? trimmed
    : `${defaultScheme}://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (!parsed.hostname) return null;
    if (!['http:', 'https:', 'socks:', 'socks5:', 'socks5h:'].includes(parsed.protocol)) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

/** 解析 Windows Internet Settings 的 ProxyServer 字符串（支持裸 host:port 或分协议列表）。 */
export function parseWindowsProxyServer(proxyServer: string, targetProtocol: string): string | null {
  const raw = proxyServer.trim();
  if (!raw) return null;
  if (!raw.includes('=')) {
    return normalizeProxyEntry(raw, 'http');
  }

  const byProto = new Map<string, string>();
  for (const segment of raw.split(';')) {
    const eqIdx = segment.indexOf('=');
    if (eqIdx <= 0) continue;
    const proto = segment.slice(0, eqIdx).trim().toLowerCase();
    const addr = segment.slice(eqIdx + 1).trim();
    if (proto && addr) byProto.set(proto, addr);
  }

  const cleanTarget = targetProtocol.replace(/:$/, '').toLowerCase();
  const candidates: Array<[string | undefined, string]> = [
    [byProto.get(cleanTarget), cleanTarget === 'https' ? 'http' : cleanTarget],
    [byProto.get('http'), 'http'],
    [byProto.get('https'), 'http'],
    [byProto.get('socks'), 'socks5'],
    [byProto.get('socks5'), 'socks5'],
  ];

  for (const [addr, fallbackScheme] of candidates) {
    if (!addr) continue;
    const normalized = normalizeProxyEntry(addr, fallbackScheme);
    if (normalized) return normalized;
  }
  return null;
}

/** 解析环境变量代理（HTTPS_PROXY / HTTP_PROXY / ALL_PROXY 与 NO_PROXY）。 */
export function resolveProxyFromEnv(targetUrl: URL, env: NodeJS.ProcessEnv = process.env): string | null {
  const noProxy = env.NO_PROXY ?? env.no_proxy;
  if (shouldBypassProxy(targetUrl.hostname, noProxy)) return null;

  const isHttps = targetUrl.protocol === 'https:';
  const rawCandidates = isHttps
    ? [env.HTTPS_PROXY, env.https_proxy, env.ALL_PROXY, env.all_proxy]
    : [env.HTTP_PROXY, env.http_proxy, env.ALL_PROXY, env.all_proxy];

  for (const candidate of rawCandidates) {
    if (!candidate || !candidate.trim()) continue;
    const normalized = normalizeProxyEntry(candidate, 'http');
    if (normalized) return normalized;
  }
  return null;
}

export function parseRegInternetSettings(stdout: string): WindowsSystemProxyConfig {
  const enableMatch = stdout.match(/^\s*ProxyEnable\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)/im);
  const serverMatch = stdout.match(/^\s*ProxyServer\s+REG_(?:SZ|EXPAND_SZ)\s+(.+)$/im);
  const overrideMatch = stdout.match(/^\s*ProxyOverride\s+REG_(?:SZ|EXPAND_SZ)\s+(.+)$/im);
  const enableNum = enableMatch?.[1] ? Number.parseInt(enableMatch[1], enableMatch[1].startsWith('0x') ? 16 : 10) : 0;
  return {
    enabled: enableNum === 1,
    proxyServer: serverMatch?.[1]?.trim() ?? '',
    proxyOverride: overrideMatch?.[1]?.trim() ?? '',
  };
}

/** 读取当前用户的 Windows 系统代理设置（短时缓存 5 秒避免同轮多次触发子进程）。 */
export async function readWindowsSystemProxy(): Promise<WindowsSystemProxyConfig | null> {
  if (process.platform !== 'win32') return null;
  const now = Date.now();
  if (cachedWinProxy && now < cachedWinProxy.expiresAt) {
    return cachedWinProxy.value;
  }
  try {
    const { stdout } = await execFileAsync(
      'reg.exe',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { windowsHide: true, timeout: 2000, maxBuffer: 1024 * 1024 }
    );
    const parsed = parseRegInternetSettings(stdout);
    cachedWinProxy = { expiresAt: now + WIN_PROXY_CACHE_TTL_MS, value: parsed };
    return parsed;
  } catch {
    cachedWinProxy = { expiresAt: now + WIN_PROXY_CACHE_TTL_MS, value: null };
    return null;
  }
}

export async function resolveProxyForUrl(
  targetUrl: URL,
  options?: {
    env?: NodeJS.ProcessEnv;
    winProxy?: WindowsSystemProxyConfig | null;
  }
): Promise<string | null> {
  if (isLoopbackHost(targetUrl.hostname)) return null;

  const envProxy = resolveProxyFromEnv(targetUrl, options?.env ?? process.env);
  if (envProxy) return envProxy;

  const winProxy = options && 'winProxy' in options
    ? options.winProxy ?? null
    : await readWindowsSystemProxy();
  if (!winProxy || !winProxy.enabled || !winProxy.proxyServer) return null;
  if (shouldBypassProxy(targetUrl.hostname, winProxy.proxyOverride)) return null;
  return parseWindowsProxyServer(winProxy.proxyServer, targetUrl.protocol);
}

function buildProxyAuthHeader(proxyUrl: URL): string | undefined {
  if (!proxyUrl.username && !proxyUrl.password) return undefined;
  const user = decodeURIComponent(proxyUrl.username);
  const pass = decodeURIComponent(proxyUrl.password);
  return `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
}

function decompressBoundedBody(rawBody: Buffer, contentEncoding: string | undefined, maxBytes: number, tooLargeMessage: string): Uint8Array {
  const enc = (contentEncoding ?? '').trim().toLowerCase();
  if (!enc || enc === 'identity') {
    return new Uint8Array(rawBody);
  }
  try {
    let decoded: Buffer;
    if (enc === 'gzip' || enc === 'x-gzip') {
      decoded = zlib.gunzipSync(rawBody, { maxOutputLength: maxBytes });
    } else if (enc === 'deflate') {
      decoded = zlib.inflateSync(rawBody, { maxOutputLength: maxBytes });
    } else if (enc === 'br') {
      decoded = zlib.brotliDecompressSync(rawBody, { maxOutputLength: maxBytes });
    } else {
      return new Uint8Array(rawBody);
    }
    return new Uint8Array(decoded);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ERR_BUFFER_TOO_LARGE' || /maxOutputLength/i.test((err as Error)?.message ?? '')) {
      throw new Error(tooLargeMessage);
    }
    throw err;
  }
}

function decodeChunkedBody(raw: Buffer, maxBytes: number, tooLargeMessage: string): { complete: boolean; body: Buffer } {
  const parts: Buffer[] = [];
  let offset = 0;
  let total = 0;
  while (offset < raw.length) {
    const lineEnd = raw.indexOf('\r\n', offset);
    if (lineEnd === -1) return { complete: false, body: Buffer.alloc(0) };
    const sizeLine = raw.subarray(offset, lineEnd).toString('ascii').split(';')[0]?.trim() ?? '';
    const chunkSize = Number.parseInt(sizeLine, 16);
    if (!Number.isFinite(chunkSize) || chunkSize < 0) {
      throw new Error(`Invalid chunked encoding size: ${sizeLine}`);
    }
    if (chunkSize === 0) {
      // Wait for terminating \r\n after final 0-length chunk (and optional trailers)
      const afterZero = lineEnd + 2;
      if (raw.subarray(afterZero, afterZero + 2).equals(Buffer.from('\r\n'))) {
        return { complete: true, body: Buffer.concat(parts) };
      }
      const trailerEnd = raw.indexOf('\r\n\r\n', lineEnd);
      if (trailerEnd !== -1) {
        return { complete: true, body: Buffer.concat(parts) };
      }
      return { complete: false, body: Buffer.alloc(0) };
    }
    total += chunkSize;
    if (total > maxBytes) throw new Error(tooLargeMessage);
    const dataStart = lineEnd + 2;
    const dataEnd = dataStart + chunkSize;
    if (raw.length < dataEnd + 2) return { complete: false, body: Buffer.alloc(0) };
    parts.push(raw.subarray(dataStart, dataEnd));
    offset = dataEnd + 2;
  }
  return { complete: false, body: Buffer.alloc(0) };
}

function parseHttpHeadersBlock(headerBlock: string): { status: number; headers: Map<string, string> } {
  const lines = headerBlock.split('\r\n');
  const statusLine = lines[0] ?? '';
  const statusMatch = statusLine.match(/^HTTP\/\d+(?:\.\d+)?\s+(\d{3})\b/i);
  if (!statusMatch?.[1]) {
    throw new Error(`Invalid HTTP status line: ${sanitizeError(statusLine)}`);
  }
  const status = Number.parseInt(statusMatch[1], 10);
  const headers = new Map<string, string>();
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    const existing = headers.get(key);
    headers.set(key, existing ? `${existing}, ${val}` : val);
  }
  return { status, headers };
}

function openHttpConnectTunnel(
  proxyUrl: URL,
  targetHost: string,
  targetPort: number,
  signal: AbortSignal
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
      return;
    }
    const isHttpsProxy = proxyUrl.protocol === 'https:';
    const proxyPort = proxyUrl.port ? Number.parseInt(proxyUrl.port, 10) : (isHttpsProxy ? 443 : 80);
    const authority = `${targetHost}:${targetPort}`;
    const proxyAuth = buildProxyAuthHeader(proxyUrl);
    const headers: Record<string, string> = { Host: authority };
    if (proxyAuth) headers['Proxy-Authorization'] = proxyAuth;

    let settled = false;
    const req = (isHttpsProxy ? https : http).request({
      host: proxyUrl.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: authority,
      headers,
      agent: false,
    });

    const onAbort = () => {
      if (settled) return;
      settled = true;
      req.destroy();
      reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });

    req.once('connect', (res, socket, head) => {
      if (settled) {
        socket.destroy();
        return;
      }
      settled = true;
      signal.removeEventListener('abort', onAbort);
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new ProxyConnectError(`Proxy CONNECT failed: HTTP ${res.statusCode ?? 0}`));
        return;
      }
      if (head.length > 0) socket.unshift(head);
      resolve(socket);
    });

    req.once('error', (err) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      reject(new ProxyConnectError(sanitizeError(err.message), err));
    });

    req.end();
  });
}

function connectTlsOverTunnel(
  tunnelSocket: net.Socket,
  servername: string,
  signal: AbortSignal
): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      tunnelSocket.destroy();
      reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
      return;
    }
    let settled = false;
    const tlsSock = tls.connect({
      socket: tunnelSocket,
      servername,
      ALPNProtocols: ['http/1.1'],
    });
    const onAbort = () => {
      if (settled) return;
      settled = true;
      tlsSock.destroy();
      tunnelSocket.destroy();
      reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    tlsSock.once('secureConnect', () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      resolve(tlsSock);
    });
    tlsSock.once('error', (err) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      tlsSock.destroy();
      tunnelSocket.destroy();
      reject(err);
    });
  });
}

function createSocketByteReader(socket: net.Socket, signal: AbortSignal) {
  let buffered: Buffer = Buffer.alloc(0);
  let closedErr: Error | null = null;
  let waiter: { count: number; resolve: (buf: Buffer) => void; reject: (err: Error) => void } | null = null;

  const failWaiter = (err: Error) => {
    closedErr = err;
    if (waiter) {
      const w = waiter;
      waiter = null;
      w.reject(err);
    }
  };

  const onData = (chunk: Buffer) => {
    buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk]);
    if (waiter && buffered.length >= waiter.count) {
      const w = waiter;
      waiter = null;
      const out = buffered.subarray(0, w.count);
      buffered = buffered.subarray(w.count);
      w.resolve(out);
    }
  };
  const onError = (err: Error) => failWaiter(err);
  const onClose = () => failWaiter(new ProxyConnectError('SOCKS5 proxy closed connection unexpectedly'));
  const onAbort = () => failWaiter(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));

  socket.on('data', onData);
  socket.once('error', onError);
  socket.once('close', onClose);
  signal.addEventListener('abort', onAbort, { once: true });

  return {
    readExact(count: number): Promise<Buffer> {
      if (signal.aborted) {
        return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
      }
      if (buffered.length >= count) {
        const out = buffered.subarray(0, count);
        buffered = buffered.subarray(count);
        return Promise.resolve(out);
      }
      if (closedErr) return Promise.reject(closedErr);
      return new Promise((resolve, reject) => {
        waiter = { count, resolve, reject };
      });
    },
    release() {
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
      signal.removeEventListener('abort', onAbort);
      if (buffered.length > 0) {
        socket.unshift(buffered);
        buffered = Buffer.alloc(0);
      }
    },
  };
}

async function openSocks5Tunnel(
  proxyUrl: URL,
  targetHost: string,
  targetPort: number,
  signal: AbortSignal
): Promise<net.Socket> {
  const proxyPort = proxyUrl.port ? Number.parseInt(proxyUrl.port, 10) : 1080;
  const socket = await new Promise<net.Socket>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
      return;
    }
    const s = net.createConnection({ host: proxyUrl.hostname, port: proxyPort });
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      s.destroy();
      reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    s.once('connect', () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      resolve(s);
    });
    s.once('error', (err) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      reject(new ProxyConnectError(sanitizeError(err.message), err));
    });
  });

  const reader = createSocketByteReader(socket, signal);
  try {
    const hasAuth = Boolean(proxyUrl.username || proxyUrl.password);
    const methods = hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]);
    socket.write(methods);
    const greeting = await reader.readExact(2);
    if (greeting[0] !== 0x05) {
      throw new ProxyConnectError('Invalid SOCKS5 greeting response');
    }
    if (greeting[1] === 0x02) {
      const userBuf = Buffer.from(decodeURIComponent(proxyUrl.username), 'utf8');
      const passBuf = Buffer.from(decodeURIComponent(proxyUrl.password), 'utf8');
      if (userBuf.length > 255 || passBuf.length > 255) {
        throw new ProxyConnectError('SOCKS5 credentials exceed 255 bytes');
      }
      const authReq = Buffer.concat([
        Buffer.from([0x01, userBuf.length]),
        userBuf,
        Buffer.from([passBuf.length]),
        passBuf,
      ]);
      socket.write(authReq);
      const authRes = await reader.readExact(2);
      if (authRes[1] !== 0x00) {
        throw new ProxyConnectError('SOCKS5 authentication failed');
      }
    } else if (greeting[1] !== 0x00) {
      throw new ProxyConnectError('SOCKS5 proxy rejected authentication method');
    }

    const hostBuf = Buffer.from(targetHost, 'utf8');
    if (hostBuf.length > 255) {
      throw new Error('Target hostname too long for SOCKS5');
    }
    const portBuf = Buffer.allocUnsafe(2);
    portBuf.writeUInt16BE(targetPort, 0);
    const connectReq = Buffer.concat([
      Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]),
      hostBuf,
      portBuf,
    ]);
    socket.write(connectReq);

    const head = await reader.readExact(4);
    if (head[0] !== 0x05 || head[1] !== 0x00) {
      throw new ProxyConnectError(`SOCKS5 CONNECT failed with code ${head[1] ?? -1}`);
    }
    const atyp = head[3];
    if (atyp === 0x01) {
      await reader.readExact(6);
    } else if (atyp === 0x04) {
      await reader.readExact(18);
    } else if (atyp === 0x03) {
      const lenBuf = await reader.readExact(1);
      await reader.readExact((lenBuf[0] ?? 0) + 2);
    }
    reader.release();
    return socket;
  } catch (err) {
    reader.release();
    socket.destroy();
    throw err instanceof ProxyConnectError ? err : new ProxyConnectError(sanitizeError((err as Error).message), err);
  }
}

function sendHttp1GetOverSocket(
  socket: net.Socket | tls.TLSSocket,
  requestTarget: string,
  hostHeader: string,
  finalUrl: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  maxBytes: number,
  tooLargeMessage: string
): Promise<ProxyFetchResponse> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      socket.destroy();
      reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
      return;
    }

    const headerLines = [
      `GET ${requestTarget} HTTP/1.1`,
      `Host: ${hostHeader}`,
      ...Object.entries(headers)
        .filter(([k]) => !['host', 'connection', 'accept-encoding'].includes(k.toLowerCase()))
        .map(([k, v]) => `${k}: ${v}`),
      'Accept-Encoding: gzip, deflate, br',
      'Connection: close',
      '',
      '',
    ];

    const chunks: Buffer[] = [];
    let totalBuffered = 0;
    let parsedMeta: { status: number; headers: Map<string, string> } | null = null;
    let bodyStartOffset = 0;
    let settled = false;

    const cleanup = () => {
      socket.off('data', onData);
      socket.off('end', onEnd);
      socket.off('error', onError);
      signal.removeEventListener('abort', onAbort);
      socket.destroy();
    };

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const succeed = (resp: ProxyFetchResponse) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(resp);
    };

    const tryFinishBody = (atEof: boolean) => {
      if (!parsedMeta) return;
      const all = Buffer.concat(chunks);
      const rawBody = all.subarray(bodyStartOffset);
      const transferEncoding = (parsedMeta.headers.get('transfer-encoding') ?? '').toLowerCase();
      const contentLenStr = parsedMeta.headers.get('content-length');

      if (transferEncoding.includes('chunked')) {
        const decoded = decodeChunkedBody(rawBody, maxBytes, tooLargeMessage);
        if (decoded.complete) {
          const bodyBytes = decompressBoundedBody(
            decoded.body,
            parsedMeta.headers.get('content-encoding'),
            maxBytes,
            tooLargeMessage
          );
          succeed({
            status: parsedMeta.status,
            location: parsedMeta.headers.get('location') ?? null,
            finalUrl,
            bodyBytes,
          });
        } else if (atEof) {
          fail(new Error('Incomplete chunked HTTP response'));
        }
        return;
      }

      if (contentLenStr !== undefined) {
        const expectedLen = Number(contentLenStr);
        if (Number.isFinite(expectedLen) && expectedLen >= 0) {
          if (expectedLen > maxBytes) {
            fail(new Error(tooLargeMessage));
            return;
          }
          if (rawBody.length >= expectedLen) {
            const bodyBytes = decompressBoundedBody(
              rawBody.subarray(0, expectedLen),
              parsedMeta.headers.get('content-encoding'),
              maxBytes,
              tooLargeMessage
            );
            succeed({
              status: parsedMeta.status,
              location: parsedMeta.headers.get('location') ?? null,
              finalUrl,
              bodyBytes,
            });
            return;
          }
          if (atEof) {
            fail(new Error(`Truncated HTTP response (${rawBody.length}/${expectedLen})`));
          }
          return;
        }
      }

      if (atEof) {
        const bodyBytes = decompressBoundedBody(
          rawBody,
          parsedMeta.headers.get('content-encoding'),
          maxBytes,
          tooLargeMessage
        );
        succeed({
          status: parsedMeta.status,
          location: parsedMeta.headers.get('location') ?? null,
          finalUrl,
          bodyBytes,
        });
      }
    };

    const onData = (chunk: Buffer) => {
      try {
        chunks.push(chunk);
        totalBuffered += chunk.length;

        if (!parsedMeta) {
          const combined = Buffer.concat(chunks);
          const sepIdx = combined.indexOf('\r\n\r\n');
          if (sepIdx === -1) {
            if (totalBuffered > MAX_RESPONSE_HEADER_BYTES) {
              fail(new Error('HTTP response headers exceed limit'));
            }
            return;
          }
          if (sepIdx > MAX_RESPONSE_HEADER_BYTES) {
            fail(new Error('HTTP response headers exceed limit'));
            return;
          }
          const headerText = combined.subarray(0, sepIdx).toString('latin1');
          parsedMeta = parseHttpHeadersBlock(headerText);
          bodyStartOffset = sepIdx + 4;

          if (parsedMeta.status >= 300 && parsedMeta.status < 400) {
            succeed({
              status: parsedMeta.status,
              location: parsedMeta.headers.get('location') ?? null,
              finalUrl,
              bodyBytes: new Uint8Array(0),
            });
            return;
          }

          const contentLen = Number(parsedMeta.headers.get('content-length') ?? 0);
          if (Number.isFinite(contentLen) && contentLen > maxBytes) {
            fail(new Error(tooLargeMessage));
            return;
          }
        }

        if (totalBuffered - bodyStartOffset > maxBytes * 2) {
          fail(new Error(tooLargeMessage));
          return;
        }
        tryFinishBody(false);
      } catch (err) {
        fail(err);
      }
    };

    const onEnd = () => {
      try {
        if (!parsedMeta) {
          fail(new Error('Empty HTTP response from upstream'));
          return;
        }
        tryFinishBody(true);
      } catch (err) {
        fail(err);
      }
    };

    const onError = (err: Error) => fail(err);
    const onAbort = () => fail(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));

    socket.on('data', onData);
    socket.once('end', onEnd);
    socket.once('error', onError);
    signal.addEventListener('abort', onAbort, { once: true });

    socket.write(headerLines.join('\r\n'), 'latin1');
  });
}

/** 通过指定 HTTP/HTTPS/SOCKS5 代理拉取单跳响应（不自动跟随重定向，严格限制字节上限）。 */
export async function fetchBoundedViaProxy(
  targetUrl: URL,
  proxyUrlStr: string,
  options: {
    headers: Record<string, string>;
    signal: AbortSignal;
    maxBytes: number;
    tooLargeMessage: string;
  }
): Promise<ProxyFetchResponse> {
  const { headers, signal, maxBytes, tooLargeMessage } = options;
  const proxyUrl = new URL(proxyUrlStr);
  const isSocks = ['socks:', 'socks5:', 'socks5h:'].includes(proxyUrl.protocol);
  const isTargetHttps = targetUrl.protocol === 'https:';
  const targetPort = targetUrl.port ? Number.parseInt(targetUrl.port, 10) : (isTargetHttps ? 443 : 80);

  if (!isSocks && !isTargetHttps) {
    const proxyPort = proxyUrl.port ? Number.parseInt(proxyUrl.port, 10) : (proxyUrl.protocol === 'https:' ? 443 : 80);
    const proxyAuth = buildProxyAuthHeader(proxyUrl);
    const reqHeaders: Record<string, string> = {
      ...headers,
      ...(proxyAuth ? { 'Proxy-Authorization': proxyAuth } : {}),
    };
    const socket = await new Promise<net.Socket>((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
        return;
      }
      const s = proxyUrl.protocol === 'https:'
        ? tls.connect({ host: proxyUrl.hostname, port: proxyPort, servername: proxyUrl.hostname, ALPNProtocols: ['http/1.1'] })
        : net.createConnection({ host: proxyUrl.hostname, port: proxyPort });
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        s.destroy();
        reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      s.once(proxyUrl.protocol === 'https:' ? 'secureConnect' : 'connect', () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(s);
      });
      s.once('error', (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(new ProxyConnectError(sanitizeError(err.message), err));
      });
    });

    return sendHttp1GetOverSocket(
      socket,
      targetUrl.href,
      targetUrl.host,
      targetUrl.href,
      reqHeaders,
      signal,
      maxBytes,
      tooLargeMessage
    );
  }

  const tunnelSocket = isSocks
    ? await openSocks5Tunnel(proxyUrl, targetUrl.hostname, targetPort, signal)
    : await openHttpConnectTunnel(proxyUrl, targetUrl.hostname, targetPort, signal);

  const ioSocket = isTargetHttps
    ? await connectTlsOverTunnel(tunnelSocket, targetUrl.hostname, signal)
    : tunnelSocket;

  return sendHttp1GetOverSocket(
    ioSocket,
    `${targetUrl.pathname}${targetUrl.search}` || '/',
    targetUrl.host,
    targetUrl.href,
    headers,
    signal,
    maxBytes,
    tooLargeMessage
  );
}
