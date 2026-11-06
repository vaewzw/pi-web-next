/** Output-budget policy for custom models in Web-owned native Pi processes.
 * A missing custom-model limit is different from an explicitly configured 16K limit.
 * Only the former can inherit metadata or use the Web default.
 */
export const DEFAULT_REASONING_OUTPUT_TOKENS = 65_536;

export interface BudgetModel {
  provider: string;
  id: string;
  maxTokens: number;
  reasoning?: boolean;
}

export interface BudgetDefinition {
  provider: string;
  id: string;
  custom: boolean;
  explicit: boolean;
  maxTokens?: number;
}

export interface OutputBudget {
  maxTokens: number;
  source: 'configured' | 'peer' | 'catalog' | 'default' | 'native';
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validTokens(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** Pi accepts a BOM and JSON comments in models.json. Preserve quoted URLs and escapes. */
export function parseBudgetDefinitions(text: string): BudgetDefinition[] {
  const withoutComments = text.replace(/^\uFEFF/, '').replace(
    /"(?:\\[\s\S]|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
    (part) => part.startsWith('"') ? part : part.replace(/[^\r\n]/g, ' '),
  );
  return budgetDefinitions(JSON.parse(withoutComments));
}

/** Retain model identities and limits only; never retain credentials or request headers. */
export function budgetDefinitions(value: unknown): BudgetDefinition[] {
  const providers = object(value) && object(value.providers) ? value.providers : {};
  const result: BudgetDefinition[] = [];
  for (const [provider, raw] of Object.entries(providers)) {
    if (!object(raw)) continue;
    const models = Array.isArray(raw.models) ? raw.models.filter(object) : [];
    const overrides = object(raw.modelOverrides) ? raw.modelOverrides : {};
    // Native Pi upserts definitions in order; a later duplicate ID wins.
    const byId = new Map(models.filter(model => typeof model.id === 'string').map(model => [model.id as string, model]));
    const ids = new Set([...byId.keys(), ...Object.keys(overrides)]);
    for (const id of ids) {
      const definition = byId.get(id);
      const override = object(overrides[id]) ? overrides[id] : undefined;
      const limit = override?.maxTokens ?? definition?.maxTokens;
      result.push({ provider, id, custom: Boolean(definition),
        explicit: limit !== undefined,
        ...(validTokens(limit) ? { maxTokens: limit } : {}),
      });
    }
  }
  return result;
}

/** Route namespaces may differ; model versions, case, aliases and :variants must match. */
function modelName(id: string): string {
  return id.slice(id.lastIndexOf('/') + 1);
}

/** Undefined uses the Web default; 0/off disables only the unknown-model fallback. */
export function reasoningOutputDefault(value?: string): number | null {
  if (value === undefined || value.trim() === '') return DEFAULT_REASONING_OUTPUT_TOKENS;
  const trimmed = value.trim();
  if (/^(?:0|off|false)$/i.test(trimmed)) return null;
  const tokens = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
  if (!validTokens(tokens)) throw new Error('PI_WEB_DEFAULT_REASONING_OUTPUT_TOKENS must be a positive integer, or off.');
  return tokens;
}

export function resolveOutputBudget(
  model: BudgetModel,
  definitions: readonly BudgetDefinition[],
  catalog: readonly BudgetModel[],
  fallback: number | null = DEFAULT_REASONING_OUTPUT_TOKENS,
): OutputBudget {
  const definition = definitions.find(item => item.provider === model.provider && item.id === model.id);
  if (definition?.explicit) return { maxTokens: model.maxTokens, source: 'configured' };
  // Built-in models and extension models already have their own capability metadata.
  if (!definition?.custom) return { maxTokens: model.maxTokens, source: 'native' };
  const name = modelName(model.id);
  const peers = definitions.filter(item => item.provider !== model.provider && item.explicit
    && modelName(item.id) === name && validTokens(item.maxTokens));
  if (peers.length) return { maxTokens: Math.min(...peers.map(item => item.maxTokens!)), source: 'peer' };

  // A custom model with a missing limit is not evidence of the model's real ceiling.
  const custom = new Set(definitions.filter(item => item.custom).map(item => `${item.provider}\0${item.id}`));
  const matches = catalog.filter(item => modelName(item.id) === name && validTokens(item.maxTokens)
    && !custom.has(`${item.provider}\0${item.id}`));
  if (matches.length) return { maxTokens: Math.min(...matches.map(item => item.maxTokens)), source: 'catalog' };

  if (model.reasoning && validTokens(fallback)) return { maxTokens: fallback, source: 'default' };
  return { maxTokens: model.maxTokens, source: 'native' };
}
