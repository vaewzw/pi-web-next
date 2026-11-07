import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import path from 'node:path';
import type { TLSSocket } from 'node:tls';
import { WebSocketServer, WebSocket } from 'ws';
import type { Cursor, StreamFrame } from '../shared/web-protocol.js';
import type { RpcCommand } from './rpc-process.js';
import { HttpError, type SessionRegistry } from './session-registry.js';
import { AGENTS_DOCUMENT_MAX_BYTES } from './agents-document.js';
import { MAX_FILE_BYTES } from '../shared/attachments.js';

export interface WebServerOptions {
  host?: string;
  token?: string;
  staticDir?: string;
  /** Additional exact origins for a same-machine Vite development proxy. */
  allowedOrigins?: string[];
  maxBodyBytes?: number;
  /** Local Pi helper capability; accepted only for the restart request endpoint. */
  restartToken?: string;
}

const COOKIE = 'pi_web_session';
/** Shared with the client watchdog in web/client.ts. */
export const HEARTBEAT_MS = 25_000;
const HEARTBEAT = JSON.stringify({ type: 'heartbeat' } satisfies StreamFrame);
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff',
  '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8',
};
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
export function isLoopbackHost(host: string): boolean { return LOOPBACK.has(host.toLowerCase()); }
function secureEqual(a: string, b: string): boolean {
  const left = Buffer.from(a); const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function json(response: ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  // This is a complete JSON document, not a stream. The hub only compresses
  // known-length bodies; omitting this silently sends full histories raw.
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
  });
  response.end(body);
}

async function readJson(request: IncomingMessage, limit: number): Promise<Record<string, unknown>> {
  if (!request.headers['content-type']?.toLowerCase().startsWith('application/json')) throw new HttpError(415, 'Use application/json.');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'Request is too large.');
    chunks.push(chunk);
  }
  let value: unknown;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new HttpError(400, 'Invalid JSON request.'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'Expected a JSON object.');
  return value as Record<string, unknown>;
}

export function createWebServer(registry: SessionRegistry, options: WebServerOptions = {}): Server {
  const host = options.host ?? '127.0.0.1';
  const token = options.token?.trim();
  if (!isLoopbackHost(host) && !token) throw new Error('PI_WEB_TOKEN is required when HOST is not a loopback address.');
  const staticDir = path.resolve(options.staticDir ?? 'dist/web');
  const cookieKey = randomBytes(32);
  const sessionCookie = token ? createHmac('sha256', cookieKey).update(token).digest('base64url') : '';
  const maxBody = options.maxBodyBytes ?? 24 * 1024 * 1024;

  function authorized(request: IncomingMessage): boolean {
    if (!token) return true;
    const auth = request.headers.authorization;
    if (auth?.startsWith('Bearer ') && secureEqual(auth.slice(7), token)) return true;
    const cookie = request.headers.cookie?.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${COOKIE}=`));
    return Boolean(cookie && secureEqual(cookie.slice(COOKIE.length + 1), sessionCookie));
  }

  function validOrigin(request: IncomingMessage, websocket = false): boolean {
    const requestHost = request.headers.host;
    if (!requestHost) return false;
    let hostname: string;
    try { hostname = new URL(`http://${requestHost}`).hostname; } catch { return false; }
    // A loopback service must not trust an attacker's DNS name merely because
    // both Origin and Host use that same name (DNS rebinding).
    if (isLoopbackHost(host) && !isLoopbackHost(hostname)) return false;
    if (request.headers['sec-fetch-site'] === 'cross-site') return false;
    const origin = request.headers.origin;
    if (!origin) return !websocket;
    if (options.allowedOrigins?.includes(origin)) return true;
    try {
      const parsed = new URL(origin);
      return ['http:', 'https:'].includes(parsed.protocol) && parsed.host === requestHost;
    } catch { return false; }
  }

  async function serveStatic(request: IncomingMessage, response: ServerResponse, pathname: string): Promise<void> {
    if (!['GET', 'HEAD'].includes(request.method ?? '')) throw new HttpError(405, 'Method not allowed.');
    let decoded: string;
    try { decoded = decodeURIComponent(pathname); } catch { throw new HttpError(400, 'Invalid URL.'); }
    if (decoded.includes('\0') || decoded.includes('\\')) throw new HttpError(400, 'Invalid path.');
    let target = path.resolve(staticDir, `.${decoded}`);
    if (target !== staticDir && !target.startsWith(`${staticDir}${path.sep}`)) throw new HttpError(403, 'Invalid asset path.');
    let file;
    try {
      file = await stat(target);
      if (file.isDirectory()) { target = path.join(target, 'index.html'); file = await stat(target); }
    } catch {
      if (path.extname(decoded)) throw new HttpError(404, 'Asset not found.');
      target = path.join(staticDir, 'index.html');
      try { file = await stat(target); }
      catch { throw new HttpError(503, 'The web UI has not been built yet.'); }
    }
    if (!file.isFile()) throw new HttpError(404, 'Asset not found.');
    const resolved = await realpath(target);
    const root = await realpath(staticDir);
    if (!resolved.startsWith(`${root}${path.sep}`)) throw new HttpError(403, 'Invalid asset path.');
    // Validate unversioned assets on refresh; fingerprinted build assets can
    // remain in the browser cache across sessions without downloading again.
    const etag = `W/"${file.size.toString(16)}-${file.mtimeMs.toString(16)}-${file.ctimeMs.toString(16)}"`;
    const fingerprinted = /^\/assets\/[^/]+-[\w-]{8,}\.(?:js|css)$/.test(decoded);
    const cacheControl = fingerprinted ? 'public, max-age=31536000, immutable'
      : path.extname(target) === '.html' ? 'no-cache' : 'public, max-age=3600';
    const validators = request.headers['if-none-match']?.split(',').map(value => value.trim().replace(/^W\//, ''));
    if (validators?.some(value => value === '*' || value === etag.replace(/^W\//, ''))) {
      response.writeHead(304, { ETag: etag, 'Cache-Control': cacheControl });
      response.end(); return;
    }
    response.writeHead(200, {
      'Content-Type': MIME[path.extname(target).toLowerCase()] ?? 'application/octet-stream',
      'Content-Length': file.size,
      'Cache-Control': cacheControl, ETag: etag,
    });
    if (request.method === 'HEAD') { response.end(); return; }
    const stream = createReadStream(target);
    stream.on('error', () => response.destroy());
    stream.pipe(response);
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'same-origin');
    response.setHeader('X-Frame-Options', 'DENY');
    const url = new URL(request.url ?? '/', `http://${request.headers.host}`);
    if (url.searchParams.has('token')) throw new HttpError(400, 'Authentication tokens must not be placed in URLs.');
    const route = url.pathname;
    if (route.startsWith('/preview/')) {
      if (!['GET', 'HEAD'].includes(request.method ?? '')) throw new HttpError(405, 'Method not allowed.');
      const match = /^\/preview\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/.exec(route);
      if (!match) throw new HttpError(404, 'Preview not found.');
      let asset: string;
      try { asset = decodeURIComponent(match[4]); } catch { throw new HttpError(400, 'Invalid path.'); }
      const forwardedPrefix = request.headers['x-forwarded-prefix'];
      const prefix = typeof forwardedPrefix === 'string' && /^\/[a-zA-Z0-9/_-]+$/.test(forwardedPrefix) ? forwardedPrefix.replace(/\/$/, '') : '';
      const result = await registry.previewAsset(match[1], match[2], match[3], asset, prefix);
      if (!result) throw new HttpError(404, 'Preview not found.');
      response.removeHeader('X-Frame-Options');
      response.writeHead(200, {
        'Content-Type': MIME[result.extension] ?? ({ '.htm': 'text/html; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.gif': 'image/gif', '.avif': 'image/avif', '.ttf': 'font/ttf', '.otf': 'font/otf', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav' } as Record<string, string>)[result.extension] ?? 'application/octet-stream',
        'Content-Length': result.bytes.length, 'Cache-Control': 'no-store',
        'Content-Security-Policy': "sandbox allow-scripts; frame-ancestors 'self'; object-src 'none'; base-uri 'none'",
        'Referrer-Policy': 'no-referrer', 'Access-Control-Allow-Origin': '*', 'X-Pi-Web-Preview': '1',
      });
      response.end(request.method === 'HEAD' ? undefined : result.bytes); return;
    }
    if (!validOrigin(request)) throw new HttpError(403, 'Cross-origin requests are not allowed.');
    if (route === '/api/bootstrap' && request.method === 'GET') {
      json(response, 200, registry.bootstrap(Boolean(token) && !authorized(request))); return;
    }
    if (route === '/api/auth' && request.method === 'POST') {
      const body = await readJson(request, 4096);
      if (token && (typeof body.token !== 'string' || !secureEqual(body.token, token))) throw new HttpError(401, 'Invalid access token.');
      if (token) response.setHeader('Set-Cookie', `${COOKIE}=${sessionCookie}; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800${(request.socket as TLSSocket).encrypted ? '; Secure' : ''}`);
      json(response, 200, { ok: true }); return;
    }
    const helperRestart = route === '/api/restart' && request.method === 'POST'
      && Boolean(options.restartToken) && typeof request.headers['x-pi-web-restart-token'] === 'string'
      && secureEqual(request.headers['x-pi-web-restart-token'], options.restartToken!);
    if (route.startsWith('/api/') && !authorized(request) && !helperRestart) throw new HttpError(401, 'Authentication is required.');
    if (route === '/api/performance' && request.method === 'GET') { json(response, 200, registry.performanceStats()); return; }
    if (route === '/api/restart' && request.method === 'GET') { json(response, 200, registry.restartStatus()); return; }
    if (route === '/api/restart' && request.method === 'POST') { await readJson(request, 4096); json(response, 202, registry.requestRestart()); return; }
    if (route === '/api/agents-profiles') {
      if (request.method !== 'GET' && request.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
      for (const key of url.searchParams.keys()) {
        if (!['scope', 'sessionId'].includes(key) || url.searchParams.getAll(key).length !== 1) throw new HttpError(400, 'Invalid AGENTS.md query parameters.');
      }
      const scope = url.searchParams.get('scope');
      const sessionId = url.searchParams.has('sessionId') ? url.searchParams.get('sessionId') : undefined;
      if (request.method === 'GET') { json(response, 200, await registry.listAgentsProfiles(scope, sessionId)); return; }
      const body = await readJson(request, Math.min(maxBody, AGENTS_DOCUMENT_MAX_BYTES * 6 + 4096));
      json(response, 200, await registry.mutateAgentsProfiles(scope, sessionId, body)); return;
    }
    if (route === '/api/agents-document') {
      if (request.method !== 'GET' && request.method !== 'PUT') throw new HttpError(405, 'Method not allowed.');
      for (const key of url.searchParams.keys()) {
        if (!['scope', 'sessionId'].includes(key) || url.searchParams.getAll(key).length !== 1) throw new HttpError(400, 'Invalid AGENTS.md query parameters.');
      }
      const scope = url.searchParams.get('scope');
      const sessionId = url.searchParams.has('sessionId') ? url.searchParams.get('sessionId') : undefined;
      if (request.method === 'GET') { json(response, 200, await registry.agentsDocument(scope, sessionId)); return; }
      // JSON may encode a byte as a six-character Unicode escape. The document
      // itself is separately limited to 256 KiB of actual UTF-8 content.
      const body = await readJson(request, Math.min(maxBody, AGENTS_DOCUMENT_MAX_BYTES * 6 + 1024));
      json(response, 200, await registry.saveAgentsDocument(scope, sessionId, body)); return;
    }
    if (route === '/api/projects' && request.method === 'DELETE') { json(response, 200, await registry.deleteProject(url.searchParams.get('cwd') ?? '')); return; }
    if (route === '/api/sessions' && request.method === 'GET') { json(response, 200, { sessions: await registry.list(url.searchParams.get('q') ?? '') }); return; }
    if (route === '/api/sessions/delete' && request.method === 'POST') {
      const body = await readJson(request, 65536);
      const ids = Array.isArray(body.ids) ? body.ids.filter((value): value is string => typeof value === 'string') : [];
      json(response, 200, await registry.deleteSessions(ids)); return;
    }
    if (route === '/api/skills' && request.method === 'GET') { json(response, 200, await registry.skills.list()); return; }
    if (route === '/api/skills/discover' && request.method === 'GET') { json(response, 200, await registry.skills.discover(url.searchParams.get('q') ?? '')); return; }
    if (route === '/api/skills/install' && request.method === 'POST') {
      const body = await readJson(request, 8192);
      json(response, 200, await registry.skills.install(String(body.id ?? ''))); return;
    }
    if (route === '/api/skills/installed' && request.method === 'DELETE') {
      json(response, 200, await registry.skills.uninstall(url.searchParams.get('path') ?? url.searchParams.get('name') ?? '')); return;
    }
    if (route === '/api/skills/toggle' && request.method === 'POST') {
      const body = await readJson(request, 8192);
      json(response, 200, await registry.skills.toggle(String(body.path ?? ''), body.enabled !== false)); return;
    }
    if (route === '/api/skills/sources' && request.method === 'POST') {
      const body = await readJson(request, 8192);
      json(response, 200, await registry.skills.addSource(String(body.path ?? ''))); return;
    }
    if (route === '/api/skills/sources' && request.method === 'DELETE') {
      json(response, 200, await registry.skills.removeSource(url.searchParams.get('path') ?? '')); return;
    }
    // Spawning pi dominates session creation, so the browser asks for a process
    // as soon as the new-session form opens and releases it if nothing is created.
    if (route === '/api/session-prewarm' && request.method === 'POST') {
      const body = await readJson(request, 4096);
      json(response, 202, await registry.prewarm(String(body.cwd ?? ''))); return;
    }
    if (route === '/api/session-prewarm' && request.method === 'DELETE') {
      json(response, 200, await registry.releasePrewarm(url.searchParams.get('cwd') ?? '')); return;
    }
    const creationMatch = /^\/api\/session-creations\/([a-zA-Z0-9_-]{16,100})$/.exec(route);
    if (creationMatch && request.method === 'GET') { json(response, 200, registry.creationProgress(creationMatch[1])); return; }
    if (route === '/api/sessions' && request.method === 'POST') {
      const body = await readJson(request, maxBody);
      json(response, 201, await registry.create(body as unknown as Parameters<SessionRegistry['create']>[0])); return;
    }
    const uploadMatch = /^\/api\/uploads\/([a-f0-9-]+)$/.exec(route);
    if (uploadMatch) {
      if (!['GET', 'HEAD'].includes(request.method ?? '')) throw new HttpError(405, 'Method not allowed.');
      const file = await registry.uploads.get(uploadMatch[1]);
      response.writeHead(200, {
        'Content-Type': 'application/octet-stream', 'Content-Length': file.size,
        'Content-Disposition': `attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(file.name).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16))}`,
        'Cache-Control': 'no-store', 'Content-Security-Policy': "sandbox; default-src 'none'",
      });
      if (request.method === 'HEAD') { response.end(); return; }
      const stream = createReadStream(file.path);
      stream.on('error', () => response.destroy());
      response.on('close', () => stream.destroy());
      stream.pipe(response); return;
    }
    const match = /^\/api\/sessions\/([^/]+)(?:\/(command|close|stop|export|previews|metadata|uploads))?$/.exec(route);
    if (match) {
      let id: string;
      try { id = decodeURIComponent(match[1]); } catch { throw new HttpError(400, 'Invalid session id.'); }
      const action = match[2];
      if (action === 'uploads' && request.method === 'POST') {
        try {
          if (Number(request.headers['content-length']) > MAX_FILE_BYTES) throw new HttpError(413, '单个文件不能超过 20 MB。');
          const file = await registry.upload(id, url.searchParams.get('name') ?? '', request.headers['content-type'] ?? '', request.iterator({ destroyOnReturn: false }));
          json(response, 201, file);
        } finally { if (!request.readableEnded) request.resume(); }
        return;
      }
      if (!action && request.method === 'DELETE') { json(response, 200, await registry.deleteSession(id)); return; }
      if (!action && request.method === 'GET') {
        if (!url.searchParams.has('limit')) { json(response, 200, await registry.detail(id)); return; }
        const limit = Number(url.searchParams.get('limit'));
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new HttpError(400, 'History limit must be between 1 and 200.');
        const epoch = url.searchParams.get('epoch');
        const after = Number(url.searchParams.get('after'));
        const cursor = epoch && url.searchParams.has('after') && Number.isSafeInteger(after) && after >= 0 ? { epoch, sequence: after } : undefined;
        json(response, 200, await registry.opening(id, limit, cursor)); return;
      }
      if (action === 'metadata' && request.method === 'GET') { json(response, 200, await registry.metadata(id)); return; }
      if (action === 'previews' && request.method === 'GET') { json(response, 200, await registry.previews(id)); return; }
      if (action === 'command' && request.method === 'POST') { json(response, 200, await registry.command(id, await readJson(request, maxBody) as RpcCommand)); return; }
      if (action === 'stop' && request.method === 'POST') { await readJson(request, 4096); json(response, 200, await registry.stop(id)); return; }
      if (action === 'close' && request.method === 'POST') { await registry.close(id); json(response, 200, { ok: true }); return; }
      if (action === 'export' && request.method === 'GET') {
        const exported = await registry.exportHtml(id);
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Disposition': `attachment; filename="${exported.filename.replace(/[^a-zA-Z0-9._-]/g, '_')}"`, 'Cache-Control': 'no-store', 'Content-Length': exported.html.length });
        response.end(exported.html); return;
      }
      throw new HttpError(405, 'Method not allowed.');
    }
    if (route.startsWith('/api/')) throw new HttpError(404, 'API route not found.');
    await serveStatic(request, response, route);
  }

  const server = createServer((request, response) => {
    void handle(request, response).catch((error) => {
      if (response.headersSent) { response.destroy(); return; }
      json(response, error instanceof HttpError ? error.status : 500, { error: error instanceof HttpError ? error.message : 'The request could not be completed.' });
    });
  });
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  // The registry hands the same frame object to every subscriber of a session;
  // serialize it once instead of once per open tab.
  const serializedFrames = new WeakMap<StreamFrame, string>();
  const serialized = (frame: StreamFrame): string => {
    let text = serializedFrames.get(frame);
    if (text === undefined) { text = JSON.stringify(frame); serializedFrames.set(frame, text); }
    return text;
  };
  server.on('upgrade', (request, socket, head) => {
    // A client may reset the connection before or while we answer; an
    // unhandled socket error would otherwise crash the whole server.
    socket.on('error', () => socket.destroy());
    const reject = (code: number, reason: string): void => { socket.end(`HTTP/1.1 ${code} ${reason}\r\nConnection: close\r\n\r\n`); };
    if (!validOrigin(request, true)) { reject(403, 'Forbidden'); return; }
    if (!authorized(request)) { reject(401, 'Unauthorized'); return; }
    let url: URL;
    try { url = new URL(request.url ?? '/', `http://${request.headers.host}`); }
    catch { reject(400, 'Bad Request'); return; }
    if (url.pathname !== '/api/events' || url.searchParams.has('token') || !url.searchParams.get('session')) { reject(400, 'Bad Request'); return; }
    const historyLimit = url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined;
    if (historyLimit !== undefined && (!Number.isSafeInteger(historyLimit) || historyLimit < 1 || historyLimit > 200)) { reject(400, 'Bad Request'); return; }
    sockets.handleUpgrade(request, socket, head, (websocket) => {
      let unsubscribe: (() => void) | undefined;
      let closed = false;
      let alive = true;
      const ping = setInterval(() => {
        if (!alive) { websocket.terminate(); return; }
        alive = false; websocket.ping();
        if (websocket.readyState === WebSocket.OPEN) websocket.send(HEARTBEAT);
      }, HEARTBEAT_MS);
      ping.unref();
      websocket.on('pong', () => { alive = true; });
      const send = (frame: StreamFrame): void => {
        if (websocket.readyState !== WebSocket.OPEN) return;
        if (websocket.bufferedAmount > 16 * 1024 * 1024) { websocket.close(1013, 'Reconnect to refresh the session.'); return; }
        websocket.send(serialized(frame));
      };
      const epoch = url.searchParams.get('epoch');
      const after = Number(url.searchParams.get('after'));
      const cursor: Cursor | undefined = epoch && url.searchParams.has('after') && Number.isSafeInteger(after) && after >= 0 ? { epoch, sequence: after } : undefined;
      websocket.once('close', () => { closed = true; clearInterval(ping); unsubscribe?.(); });
      websocket.on('error', () => { /* Close owns subscription cleanup. */ });
      // This socket carries server events only; commands use authenticated HTTP.
      websocket.on('message', () => websocket.close(1008, 'Use the command HTTP endpoint.'));
      void registry.subscribe(url.searchParams.get('session')!, cursor, send, historyLimit).then((detach) => {
        if (closed) detach(); else unsubscribe = detach;
      }).catch((error) => {
        send({ type: 'error', error: error instanceof HttpError ? error.message : 'Unable to open the session stream.' });
        websocket.close(1011, 'Session unavailable.');
      });
    });
  });
  const closeHttp = server.close.bind(server);
  server.close = (callback) => {
    for (const websocket of sockets.clients) websocket.terminate();
    sockets.close();
    return closeHttp(callback);
  };
  return server;
}
