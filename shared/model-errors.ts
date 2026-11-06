import { hasOwn } from './runtime-compat.js';

/** Safe transport metadata. Never contains a URL, headers, payload, or error stack. */
export interface ModelHttpFailure {
  requestId: number;
  startedAt: number;
  failedAt: number;
  elapsedMs: number;
  idleMs: number;
  phase: 'connect' | 'headers' | 'body';
  code?: string;
  status?: number;
}

export type ModelErrorKind = 'connect_timeout' | 'response_timeout' | 'stream_idle_timeout'
  | 'timeout_unknown' | 'stream_interrupted' | 'dns_error' | 'tls_error' | 'connection_error'
  | 'rate_limit' | 'authentication' | 'provider_error' | 'request_error' | 'cancelled' | 'unknown';
export interface ModelErrorInfo {
  kind: ModelErrorKind;
  source: 'transport' | 'native';
  code?: string;
  status?: number;
  phase?: ModelHttpFailure['phase'];
  elapsedMs?: number;
  idleMs?: number;
}

export const HTTP_ERROR_CODES = new Set([
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
  'UND_ERR_ABORTED', 'ABORT_ERR', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET',
  'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH', 'EPIPE', 'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'ERR_TLS_CERT_ALTNAME_INVALID', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);

const descriptions: Record<ModelErrorKind, string> = {
  connect_timeout: '连接模型服务超时', response_timeout: '等待模型服务响应超时',
  stream_idle_timeout: '模型输出中途停顿超时', timeout_unknown: '模型请求超时（阶段未知）',
  stream_interrupted: '模型输出连接中断', dns_error: '模型服务域名解析失败',
  tls_error: '模型服务证书校验失败', connection_error: '无法连接模型服务',
  rate_limit: '模型服务限流', authentication: '模型服务凭据无效或没有权限',
  provider_error: '模型服务暂时不可用', request_error: '模型服务拒绝了请求',
  cancelled: '请求已取消', unknown: '模型请求失败',
};
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const duration = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

/** Only accept the observer's small numeric/enum projection, never arbitrary native debug output. */
export function safeHttpFailure(value: unknown): ModelHttpFailure | undefined {
  if (!record(value) || !Number.isSafeInteger(value.requestId) || Number(value.requestId) < 1
    || !duration(value.startedAt) || !duration(value.failedAt) || value.failedAt < value.startedAt
    || !duration(value.elapsedMs) || !duration(value.idleMs)
    || !['connect', 'headers', 'body'].includes(String(value.phase))) return undefined;
  return {
    requestId: Number(value.requestId), startedAt: value.startedAt, failedAt: value.failedAt,
    elapsedMs: value.elapsedMs, idleMs: value.idleMs, phase: value.phase as ModelHttpFailure['phase'],
    ...(typeof value.code === 'string' && HTTP_ERROR_CODES.has(value.code) ? { code: value.code } : {}),
    ...(Number.isInteger(value.status) && Number(value.status) >= 100 && Number(value.status) <= 599 ? { status: Number(value.status) } : {}),
  };
}

export function nativeErrorText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!record(value)) return '';
  for (const field of ['errorMessage', 'error', 'finalError']) if (typeof value[field] === 'string') return value[field];
  return '';
}

export function safeModelErrorInfo(value: unknown): ModelErrorInfo | undefined {
  if (!record(value) || !hasOwn(descriptions, String(value.kind)) || !['native', 'transport'].includes(String(value.source))) return undefined;
  return {
    kind: value.kind as ModelErrorKind, source: value.source as ModelErrorInfo['source'],
    ...(typeof value.code === 'string' && HTTP_ERROR_CODES.has(value.code) ? { code: value.code } : {}),
    ...(Number.isInteger(value.status) && Number(value.status) >= 100 && Number(value.status) <= 599 ? { status: Number(value.status) } : {}),
    ...(['connect', 'headers', 'body'].includes(String(value.phase)) ? { phase: value.phase as ModelHttpFailure['phase'] } : {}),
    ...(duration(value.elapsedMs) ? { elapsedMs: value.elapsedMs } : {}),
    ...(duration(value.idleMs) ? { idleMs: value.idleMs } : {}),
  };
}

function statusKind(status?: number): ModelErrorKind | undefined {
  if (status === 429) return 'rate_limit';
  if (status === 401 || status === 403) return 'authentication';
  if (status !== undefined && status >= 500) return 'provider_error';
  if (status !== undefined && status >= 400) return 'request_error';
  return undefined;
}

/** Exact transport codes win. Generic native timeout strings never imply a connection or idle timeout. */
export function classifyModelError(value: unknown, transport?: ModelHttpFailure): ModelErrorInfo {
  const raw = nativeErrorText(value);
  const stopped = record(value) && value.stopReason === 'aborted';
  if (transport) {
    const code = transport.code;
    let kind: ModelErrorKind = statusKind(transport.status) ?? 'unknown';
    if (stopped) kind = 'cancelled';
    else if (code === 'UND_ERR_CONNECT_TIMEOUT') kind = 'connect_timeout';
    else if (code === 'UND_ERR_HEADERS_TIMEOUT') kind = 'response_timeout';
    else if (code === 'UND_ERR_BODY_TIMEOUT') kind = 'stream_idle_timeout';
    else if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') kind = 'dns_error';
    else if (code && /CERT|TLS|VERIFY/.test(code)) kind = 'tls_error';
    else if (code === 'ABORT_ERR' || code === 'UND_ERR_ABORTED') {
      // SDK deadlines also abort requests; only the native stop reason proves cancellation.
      kind = /timed?\s*out|timeout/i.test(raw) ? 'timeout_unknown' : 'cancelled';
    } else if (code && kind === 'unknown') kind = transport.phase === 'body' ? 'stream_interrupted' : 'connection_error';
    if (kind !== 'unknown') return { kind, source: 'transport', ...transport.code && { code: transport.code },
      ...transport.status && { status: transport.status }, phase: transport.phase, elapsedMs: transport.elapsedMs, idleMs: transport.idleMs };
  }
  const explicitStatus = /^(?:HTTP\s*)?(4\d\d|5\d\d)(?:\s|:|\b)/i.exec(raw.trim());
  const status = explicitStatus ? Number(explicitStatus[1]) : undefined;
  let kind: ModelErrorKind = statusKind(status) ?? 'unknown';
  if (stopped || /^(?:This operation was aborted|The operation was aborted\.?|Aborted|Request aborted\.?|User cancelled)$/i.test(raw.trim())) kind = 'cancelled';
  else if (kind === 'unknown' && /timed?\s*out|timeout/i.test(raw)) kind = 'timeout_unknown';
  else if (kind === 'unknown' && /\bterminated\b|premature close|socket (?:closed|hang up)/i.test(raw)) kind = 'stream_interrupted';
  else if (kind === 'unknown' && /rate.?limit|too many requests/i.test(raw)) kind = 'rate_limit';
  return { kind, source: 'native', ...(status !== undefined ? { status } : {}) };
}

export function modelErrorInfo(value: unknown): ModelErrorInfo {
  const stored = record(value) ? safeModelErrorInfo(value.webError) : undefined;
  return stored ?? classifyModelError(value);
}

/** A bounded label for collapsed notices; provider payloads belong in details. */
export function modelErrorSummary(value: unknown): string {
  const info = modelErrorInfo(value);
  return descriptions[info.kind] + (info.status ? `（HTTP ${info.status}）` : '');
}

export function formatModelError(value: unknown): string {
  const raw = nativeErrorText(value);
  const info = modelErrorInfo(value);
  if (info.kind === 'unknown') return raw || descriptions.unknown;
  const detail = info.kind === 'stream_idle_timeout' && duration(info.idleMs)
    ? `（已 ${Math.round(info.idleMs / 1000)} 秒未收到数据）`
    : info.status ? `（HTTP ${info.status}）` : '';
  const label = descriptions[info.kind] + detail;
  return raw && raw !== label ? `${label}：${raw}` : label;
}
