import { createSessionState, reduceSessionEvent, type SessionState } from '../shared/session-state';
import type { Cursor, SessionDetail, SessionSummary, StreamFrame } from '../shared/web-protocol';
import { INITIAL_HISTORY_MESSAGES, mergeHistorySnapshot, type HistoryEvent, type HistorySnapshot } from '../shared/session-history';

export class ApiError extends Error {
  constructor(message: string, public readonly status: number) { super(message); }
}
export class ApiTimeoutError extends Error {
  constructor() { super('请求等待超时，请重试。'); }
}

export function apiUrl(path: string): URL {
  const relative = path.replace(/^\/?api\//, '').replace(/^\//, '');
  return new URL('api/' + relative, new URL('./', document.baseURI));
}

export async function api<T>(path: string, options: RequestInit & { json?: unknown; timeoutMs?: number } = {}): Promise<T> {
  const { json, timeoutMs, ...init } = options;
  const headers = new Headers(init.headers);
  if (json !== undefined || (typeof init.body === 'string' && !headers.has('Content-Type'))) {
    headers.set('Content-Type', 'application/json');
  }
  const controller = timeoutMs ? new AbortController() : undefined;
  const cancelled = () => controller?.abort(init.signal?.reason);
  if (init.signal?.aborted) cancelled();
  else init.signal?.addEventListener('abort', cancelled, { once: true });
  const timer = controller ? setTimeout(() => controller.abort(new ApiTimeoutError()), timeoutMs) : undefined;
  const signal = controller?.signal ?? init.signal;
  try {
    const response = await fetch(apiUrl(path), {
      ...init, signal, headers, credentials: 'same-origin',
      body: json === undefined ? init.body : JSON.stringify(json),
    });
    let body: unknown;
    try { body = await response.json(); }
    catch (error) { if (response.ok || signal?.aborted) throw error; }
    if (!response.ok) {
      const error = body && typeof body === 'object' && 'error' in body ? String(body.error) :
        response.status === 401 ? '请先输入访问口令。' : `请求失败（${response.status}），请重试。`;
      throw new ApiError(error, response.status);
    }
    return body as T;
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    throw error;
  } finally {
    clearTimeout(timer);
    init.signal?.removeEventListener('abort', cancelled);
  }
}

/** Only repeat reads: a failed POST may already have changed the native agent. */
export async function apiRead<T>(path: string, options: {
  signal?: AbortSignal; timeoutMs?: number; onRetry?(attempt: number): void;
} = {}): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try { return await api<T>(path, { signal: options.signal, timeoutMs: options.timeoutMs ?? 45_000 }); }
    catch (error) {
      if (options.signal?.aborted) throw error;
      const transient = error instanceof TypeError || error instanceof ApiTimeoutError
        || (error instanceof ApiError && [502, 503, 504].includes(error.status));
      if (!transient || attempt >= 3) throw error;
      options.onRetry?.(attempt + 1);
      await new Promise<void>((resolve, reject) => {
        const cancel = () => { clearTimeout(timer); reject(options.signal?.reason); };
        const timer = setTimeout(() => { options.signal?.removeEventListener('abort', cancel); resolve(); }, attempt * 750);
        options.signal?.addEventListener('abort', cancel, { once: true });
        if (options.signal?.aborted) cancel();
      });
    }
  }
}

export interface SessionCallbacks {
  onState(state: SessionState, cursor: Cursor): void;
  onStatus(status: 'connecting' | 'connected' | 'reconnecting' | 'closed'): void;
  onSession?(session: SessionSummary): void;
  onError?(error: string): void;
}

/** The server sends a heartbeat every 25 s (HEARTBEAT_MS in server/http.ts).
 *  Silence for longer than this means the TCP connection is half-open. */
const STALE_MS = 65_000;

function validCursor(cursor: Cursor | undefined): cursor is Cursor {
  return !!cursor && typeof cursor.epoch === 'string' && Number.isSafeInteger(cursor.sequence) && cursor.sequence >= 0;
}

/** WebSocket disconnect never aborts a task or resends a command. */
export function connectSession(id: string, callbacks: SessionCallbacks, initial?: { state: SessionState; cursor: Cursor }) {
  let state: SessionState = initial?.state ?? createSessionState();
  let cursor: Cursor | undefined = initial?.cursor;
  let socket: WebSocket | undefined;
  let stopped = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let render: number | undefined;
  let attempts = 0;
  let hadConnection = false;
  let historyRequest: { controller: AbortController; events: HistoryEvent[]; bytes: number; overflow: boolean; promise: Promise<void> } | undefined;
  /** Last busy value handed to the UI, so a run/settle edge is never coalesced away. */
  let deliveredBusy: boolean | undefined;
  let lastFrame = 0;
  let watchdog: ReturnType<typeof setInterval> | undefined;

  const deliver = () => {
    if (render !== undefined) { cancelAnimationFrame(render); render = undefined; }
    if (stopped || !cursor) return;
    deliveredBusy = state.busy;
    callbacks.onState(state, cursor);
  };

  /** Streaming deltas stay coalesced into one frame, but a busy/idle edge is
   *  delivered immediately. Browsers stop animation frames in hidden tabs, so a
   *  deferred settle would hold completion cues until the user returns. While
   *  hidden, unchanged state is left unpublished and caught up on return. */
  const publish = () => {
    if (state.busy !== deliveredBusy) return deliver();
    if (document.visibilityState === 'hidden') return;
    if (render === undefined) render = requestAnimationFrame(deliver);
  };

  /** A dead connection may never fire onclose (sleeping phone, NAT timeout). */
  const stale = () => socket?.readyState === WebSocket.OPEN && Date.now() - lastFrame > STALE_MS;
  // Frames may never have run while hidden; one delivery on return catches up.
  const visible = () => {
    if (document.visibilityState !== 'visible') return;
    if (stale()) reconnect(); else deliver();
  };
  document.addEventListener('visibilitychange', visible);

  function apply(sequence: number, event: Parameters<typeof reduceSessionEvent>[1], epoch: string): boolean {
    if (!validCursor(cursor) || cursor.epoch !== epoch || !Number.isSafeInteger(sequence)) return false;
    if (sequence <= cursor.sequence) return true;
    if (sequence !== cursor.sequence + 1) return false;
    state = reduceSessionEvent(state, event);
    cursor = { epoch, sequence };
    if (historyRequest && !historyRequest.overflow) {
      historyRequest.events.push({ sequence, event });
      historyRequest.bytes += JSON.stringify(event).length * 2;
      if (historyRequest.events.length > 4096 || historyRequest.bytes > 8 * 1024 * 1024) { historyRequest.events = []; historyRequest.overflow = true; }
    }
    return true;
  }

  function open() {
    if (stopped) return;
    clearTimeout(retry);
    callbacks.onStatus(hadConnection ? 'reconnecting' : 'connecting');
    const url = apiUrl('events');
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('session', id);
    url.searchParams.set('limit', String(INITIAL_HISTORY_MESSAGES));
    if (cursor) { url.searchParams.set('epoch', cursor.epoch); url.searchParams.set('after', String(cursor.sequence)); }
    const current = new WebSocket(url);
    socket = current;
    current.onopen = () => { if (socket === current && !stopped) { hadConnection = true; lastFrame = Date.now(); } };
    current.onmessage = ({ data }) => {
      if (socket !== current || stopped) return;
      lastFrame = Date.now();
      let frame: StreamFrame;
      try { frame = JSON.parse(String(data)) as StreamFrame; } catch { callbacks.onError?.('收到无效的事件，请重新连接。'); return; }
      let consistent = true;
      if (frame.type === 'snapshot') {
        if (!validCursor(frame.cursor) || !Array.isArray(frame.state?.messages)) return;
        state = frame.state;
        cursor = frame.cursor;
      } else if (frame.type === 'replay') {
        if (!validCursor(frame.cursor) || !Array.isArray(frame.events)) return;
        for (const entry of frame.events) {
          if (!apply(entry.sequence, entry.event, frame.cursor.epoch)) { consistent = false; break; }
        }
        if (!cursor || cursor.sequence !== frame.cursor.sequence || cursor.epoch !== frame.cursor.epoch) consistent = false;
      } else if (frame.type === 'event') {
        consistent = apply(frame.sequence, frame.event, frame.epoch);
      } else if (frame.type === 'session') { callbacks.onSession?.(frame.session); return; }
      else if (frame.type === 'error') { callbacks.onError?.(frame.error); return; }
      else if (frame.type === 'heartbeat') return;
      else return;

      if (!consistent) {
        // Keep visible text until a new authoritative snapshot is received.
        cursor = undefined;
        current.close();
        return;
      }
      attempts = 0;
      callbacks.onStatus('connected');
      publish();
    };
    current.onclose = () => {
      if (socket !== current || stopped) return;
      callbacks.onStatus('reconnecting');
      // Jitter keeps many tabs from reconnecting in lockstep after a restart.
      retry = setTimeout(open, Math.min(500 * 2 ** attempts++, 10_000) * (0.75 + Math.random() * 0.5));
    };
    // Browsers intentionally hide HTTP upgrade failure details. onclose handles
    // the retry; no token is added to a URL to work around cookie authentication.
    current.onerror = () => {};
  }

  function reconnect() {
    if (stopped) return;
    socket?.close();
    socket = undefined;
    clearTimeout(retry);
    open();
  }
  // A healthy socket survives a network flap; only replace one that is gone.
  const online = () => { if (!socket || socket.readyState !== WebSocket.OPEN || stale()) reconnect(); };
  window.addEventListener('online', online);
  watchdog = setInterval(() => { if (stale()) reconnect(); }, 15_000);
  open();
  return {
    reconnect,
    getCursor: () => cursor,
    getSnapshot: (): HistorySnapshot | undefined => cursor ? { type: 'snapshot', state, cursor: { ...cursor } } : undefined,
    loadHistory(): Promise<void> {
      if (historyRequest) return historyRequest.promise;
      if (stopped || !state.history?.remaining) return Promise.resolve();
      const request = { controller: new AbortController(), events: [] as HistoryEvent[], bytes: 0, overflow: false, promise: Promise.resolve() };
      historyRequest = request;
      request.promise = (async () => {
        try {
          const detail = await apiRead<SessionDetail>(`/api/sessions/${encodeURIComponent(id)}`, { signal: request.controller.signal });
          // A reconnect or native history reset may already have supplied a
          // complete authoritative snapshot while this HTTP request was pending.
          if (stopped || !state.history?.remaining || !cursor) return;
          const merged = !request.overflow && mergeHistorySnapshot(detail.snapshot, cursor, request.events);
          if (!merged) throw new Error('会话已更新，请再次加载较早消息。');
          state = merged.state; cursor = merged.cursor; deliver();
        } finally { if (historyRequest === request) historyRequest = undefined; }
      })();
      return request.promise;
    },
    close() {
      stopped = true;
      historyRequest?.controller.abort();
      clearTimeout(retry);
      clearInterval(watchdog);
      if (render !== undefined) cancelAnimationFrame(render);
      socket?.close();
      window.removeEventListener('online', online);
      document.removeEventListener('visibilitychange', visible);
      callbacks.onStatus('closed');
    },
  };
}
