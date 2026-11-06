/** Loaded only in the Web-owned Pi process. Observes Undici without replacing fetch/dispatchers.
 * Output is a private, validated transport frame; no URLs, headers, bodies, error messages or stacks.
 * Using the same stdout queue as RPC preserves failure-before-message_end ordering.
 */
import { channel } from 'node:diagnostics_channel';

const token = process.env.PI_WEB_HTTP_DIAGNOSTICS;
delete process.env.PI_WEB_HTTP_DIAGNOSTICS;
const codes = new Set(['UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET', 'UND_ERR_ABORTED', 'ABORT_ERR', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED',
  'ECONNRESET', 'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH', 'EPIPE', 'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'ERR_TLS_CERT_ALTNAME_INVALID', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE']);

if (token) {
  // RPC mode later redirects ordinary stdout writes to its diagnostic sink.
  // Capture the original stream before that guard; it is the stream RPC also uses.
  const writeRaw = process.stdout.write.bind(process.stdout);
  const requests = new WeakMap();
  let next = 0;
  const subscribe = (name, callback) => channel(name).subscribe(value => {
    try { callback(value); } catch { /* Diagnostics must never affect a request or the agent. */ }
  });
  const report = (request, error) => {
    const item = requests.get(request);
    if (!item) return;
    const failedAt = Date.now();
    let code;
    const visited = new Set();
    for (let value = error; value && typeof value === 'object' && !visited.has(value) && visited.size < 8; value = value.cause) {
      visited.add(value);
      if (codes.has(value.code)) { code = value.code; break; }
    }
    const phase = code === 'UND_ERR_CONNECT_TIMEOUT' || /^(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH)$/.test(code ?? '')
      ? 'connect' : item.headersAt === undefined ? 'headers' : 'body';
    const failure = { requestId: item.id, startedAt: item.startedAt, failedAt,
      elapsedMs: Math.max(0, failedAt - item.startedAt), idleMs: Math.max(0, failedAt - (item.lastDataAt ?? item.headersAt ?? item.startedAt)),
      phase, ...(code ? { code } : {}), ...(item.status ? { status: item.status } : {}) };
    writeRaw(JSON.stringify({ type: 'pi_web_http_failure', token, pid: process.pid, failure }) + '\n');
  };
  subscribe('undici:request:create', ({ request }) => {
    if (request?.method !== 'POST' || typeof request.path !== 'string'
      || !/\/(?:chat\/completions|messages|responses|converse-stream)(?:\?|$)|:streamGenerateContent(?:\?|$)/.test(request.path)) return;
    requests.set(request, { id: ++next, startedAt: Date.now() });
  });
  subscribe('undici:request:headers', ({ request, response }) => {
    const item = requests.get(request);
    if (!item) return;
    item.headersAt = Date.now();
    item.status = response.statusCode;
    if (item.status >= 400) report(request);
  });
  subscribe('undici:request:bodyChunkReceived', ({ request }) => {
    const item = requests.get(request);
    if (item) item.lastDataAt = Date.now();
  });
  subscribe('undici:request:error', ({ request, error }) => report(request, error));
  subscribe('undici:request:trailers', ({ request }) => requests.delete(request));
}
