/** Runs inside the Web-owned Pi extension. Uses Pi's public setModel API so native
 * adapters retain their own output fields, thinking rules and context headroom.
 * No provider registration, payload rewriting or automatic continuation.
 */
import { readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parseBudgetDefinitions, reasoningOutputDefault, resolveOutputBudget } from '../shared/model-budget.ts';

const cachedDefinitions = new Map();

function agentDir() {
  const configured = process.env.PI_CODING_AGENT_DIR;
  if (!configured) return path.join(os.homedir(), '.pi', 'agent');
  if (configured === '~') return os.homedir();
  return configured.startsWith('~/') ? path.join(os.homedir(), configured.slice(2)) : path.resolve(configured);
}

function definitionsFromDisk() {
  const file = path.join(agentDir(), 'models.json');
  const cached = cachedDefinitions.get(file);
  try {
    const stat = statSync(file);
    const revision = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    if (cached?.revision === revision) return cached.definitions;
    const definitions = parseBudgetDefinitions(readFileSync(file, 'utf8'));
    cachedDefinitions.set(file, { revision, definitions });
    return definitions;
  } catch (error) {
    // Pi treats a deleted models.json as a valid empty configuration. Do not
    // reapply stale custom-model policy to restored built-in catalogue entries.
    if (error?.code === 'ENOENT') {
      cachedDefinitions.delete(file);
      return [];
    }
    // A partial/invalid external write must not replace the last valid policy.
    return cached?.definitions ?? [];
  }
}

export async function applyModelBudget(pi, ctx, { refreshModel = false, isCurrent = () => true, selectModel } = {}) {
  if (!isCurrent()) return false;
  const current = ctx.model;
  if (!current || ctx.modelRegistry.getError?.()) return false;
  const registry = ctx.modelRegistry;
  const fresh = refreshModel ? registry.find(current.provider, current.id) : current;
  // Removal is not permission to silently select a different provider/model.
  if (!fresh) return false;

  const registration = registry.getRegisteredProviderConfig?.(fresh.provider);
  const registeredModel = registration?.models?.find(model => model.id === fresh.id);
  const nativeRegistration = registry.getRegisteredNativeProvider?.(fresh.provider);
  const budget = registeredModel || nativeRegistration
    ? { maxTokens: fresh.maxTokens }
    : resolveOutputBudget(fresh, definitionsFromDisk(), registry.getAll(),
      reasoningOutputDefault(process.env.PI_WEB_DEFAULT_REASONING_OUTPUT_TOKENS));
  const next = budget.maxTokens === fresh.maxTokens ? fresh : { ...fresh, maxTokens: budget.maxTokens };
  if (isDeepStrictEqual(current, next) || !isCurrent()) return false;
  // The watcher coordinates asynchronous native setters with model/thinking
  // events. It owns restoring any newer selection while checkAuth is pending.
  if (selectModel) return Boolean(await selectModel(next));
  // setModel reapplies native thinking defaults, even for the same model identity.
  const thinking = pi.getThinkingLevel();
  if (ctx.model?.provider !== current.provider || ctx.model?.id !== current.id) return false;
  const changed = await pi.setModel(next);
  if (changed && isCurrent() && ctx.model?.provider === current.provider && ctx.model?.id === current.id) {
    pi.setThinkingLevel(thinking);
  }
  return Boolean(changed);
}
