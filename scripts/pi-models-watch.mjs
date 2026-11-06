/** Loaded only in the Web-owned pi process (`-e`). pi's RPC mode has no command to
 * reload models.json, so a provider added by an external tool (e.g. cc-switch) would
 * otherwise stay invisible until the process restarts. This watches the agent
 * directory and asks pi's own registry to re-read its config. The selected model
 * is a separate object: refresh it before the next request as well, otherwise a
 * live session keeps using the old output/context limits after a catalogue reload.
 *
 * The directory, not the file, is watched: editors and config tools often replace
 * the file atomically (write + rename), which silently ends a file-level watch.
 */
import { watch } from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import os from 'node:os';
import path from 'node:path';
import { applyModelBudget } from './pi-model-budget.mjs';

const WATCHED = new Set(['models.json', 'auth.json']);
const DEBOUNCE_MS = 200;

function agentDir() {
  const configured = process.env.PI_CODING_AGENT_DIR;
  if (!configured) return path.join(os.homedir(), '.pi', 'agent');
  if (configured === '~') return os.homedir();
  return configured.startsWith('~/') ? path.join(os.homedir(), configured.slice(2)) : path.resolve(configured);
}

export default function modelsWatch(pi) {
  let watcher;
  let timer;
  let active;
  let refreshing = Promise.resolve();
  let selection;
  const ownSelection = new AsyncLocalStorage();

  const selectModel = async (current, next, thinking = pi.getThinkingLevel()) => {
    const operation = { target: next, latestModel: undefined, thinking };
    selection = operation;
    let changed = false;
    try {
      while (active === current) {
        // Native setModel awaits auth before assigning the model and resetting
        // thinking. Async context distinguishes those events from another RPC
        // request, even while both operations are waiting on extension handlers.
        const applied = await ownSelection.run(operation, () => pi.setModel(operation.target));
        changed ||= Boolean(applied);
        if (!applied || active !== current) break;
        if (operation.latestModel && current.ctx.model === operation.target
          && operation.latestModel !== operation.target) {
          operation.target = operation.latestModel;
          continue; // An older auth check finished after a newer user selection.
        }
        if (current.ctx.model === operation.target || current.ctx.model === operation.latestModel) {
          ownSelection.run(operation, () => pi.setThinkingLevel(operation.thinking));
        }
        break;
      }
      return changed;
    } finally {
      selection = undefined;
    }
  };

  const stopWatch = () => {
    clearTimeout(timer);
    timer = undefined;
    watcher?.close();
    watcher = undefined;
  };

  const update = (current, { reload = false, beforeRequest = false, restoreSelection = false } = {}) => {
    // Share one chain with the request hooks, including work queued by a watch
    // event. Shutdown waits for it before pi replaces the extension runtime.
    refreshing = refreshing.then(async () => {
      if (!current || active !== current) return;
      if (reload) await current.registry.refresh({ allowNetwork: false });
      if (active !== current || (!beforeRequest && !current.ctx.isIdle())) return;
      // Once a setter starts, finish its selection reconciliation even if a
      // prompt enters preflight and waits on this chain in the meantime.
      const isCurrent = () => active === current;
      if (restoreSelection && !current.registry.getError?.()) {
        const branch = current.ctx.sessionManager?.getBranch?.() ?? [];
        const saved = branch.findLast(entry => entry.type === 'model_change');
        const selected = current.ctx.model;
        if (saved && (selected?.provider !== saved.provider || selected?.id !== saved.modelId)) {
          // A gateway's canonical response name can differ from the configured
          // request id. Pi also reads assistant.model when restoring a session;
          // prefer the last explicit selection if it is still available.
          const restored = current.registry.getAvailable().find(model => model.provider === saved.provider && model.id === saved.modelId);
          if (restored) {
            const thinking = branch.findLast(entry => entry.type === 'thinking_level_change')?.thinkingLevel;
            await selectModel(current, restored, thinking ?? pi.getThinkingLevel());
          }
        }
      }
      // Native setModel is also responsible for selecting the fresh object.
      // Budget inference preserves the selected model and its thinking choice.
      await applyModelBudget(pi, current.ctx, {
        refreshModel: true, isCurrent, selectModel: next => selectModel(current, next),
      });
    }).catch(() => {}); // A failed reload leaves the native configuration usable.
    return refreshing;
  };

  const flush = (current, beforeRequest = false) => {
    const reload = timer !== undefined;
    clearTimeout(timer);
    timer = undefined;
    return update(current, { reload, beforeRequest });
  };

  pi.on('session_start', async (event, ctx) => {
    stopWatch();
    const current = { ctx, registry: ctx.modelRegistry };
    active = current;
    try {
      watcher = watch(agentDir(), { persistent: false }, (_type, filename) => {
        if (active !== current) return;
        if (filename && !WATCHED.has(String(filename))) return;
        clearTimeout(timer);
        timer = setTimeout(() => {
          timer = undefined;
          void update(current, { reload: true });
        }, DEBOUNCE_MS);
      });
      watcher.on('error', stopWatch);
    } catch {
      watcher = undefined; // Missing directory: nothing to watch.
    }
    await update(current, { beforeRequest: true, restoreSelection: event.reason !== 'new' });
  });

  pi.on('model_select', (event, ctx) => {
    if (!active) return;
    active.ctx = ctx;
    if (selection) {
      if (ownSelection.getStore() === selection && event.model === selection.target) return;
      selection.latestModel = event.model;
      selection.thinking = pi.getThinkingLevel();
      // Awaiting this queued update from inside setModel would wait on itself.
      // The active operation restores the newer selection before this runs.
      void flush(active);
      return;
    }
    return flush(active);
  });

  pi.on('thinking_level_select', (event, ctx) => {
    if (!selection || active?.ctx.model !== ctx.model) return;
    if (ownSelection.getStore() === selection && ctx.model === selection.target) return;
    selection.thinking = event.level;
  });

  pi.on('before_agent_start', (_event, ctx) => {
    if (!active) return;
    active.ctx = ctx;
    // A prompt can arrive during the debounce window. Await the pending refresh
    // before pi captures its request model; isIdle may already be false here.
    return flush(active, true);
  });

  pi.on('agent_settled', () => {
    // Changes observed during streaming must not replace an in-flight model.
    // Apply them as soon as the native run settles, including queued turns.
    return flush(active);
  });

  pi.on('session_shutdown', async () => {
    active = undefined;
    stopWatch();
    await refreshing;
  });
}
