import { useEffect } from 'react';
import { api } from './client';

/** A visible page keeps its likely next project warm. When it closes or hides,
 * requests stop and the server's bounded pool expires naturally. Do not DELETE
 * on effect cleanup: another tab/dialog or a just-created session may own it. */
export function useSessionPrewarm(cwd: string, enabled: boolean, initialDelayMs = 0) {
  useEffect(() => {
    const project = cwd.trim();
    if (!enabled || !project) return;
    let disposed = false;
    let pending = false;
    let timer: ReturnType<typeof setTimeout>;
    const warm = async () => {
      if (disposed || pending || document.visibilityState !== 'visible') return;
      pending = true;
      try {
        await api('/api/session-prewarm', {
          method: 'POST', json: { cwd: project }, timeoutMs: 10_000,
        });
      } catch { /* Optional optimization; normal creation owns errors. */ }
      finally {
        pending = false;
        if (!disposed && document.visibilityState === 'visible') timer = setTimeout(() => void warm(), 60_000);
      }
    };
    const visibility = () => {
      clearTimeout(timer);
      if (document.visibilityState === 'visible') timer = setTimeout(() => void warm(), initialDelayMs);
    };
    visibility();
    document.addEventListener('visibilitychange', visibility);
    return () => {
      disposed = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [cwd, enabled, initialDelayMs]);
}
