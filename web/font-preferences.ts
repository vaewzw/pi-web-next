import { useSyncExternalStore } from 'react';

const systemUi = '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
const systemCode = 'ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace';

export interface FontOption { id: string; label: string; family: string; webFamily?: string }

export const UI_FONTS: readonly FontOption[] = [
  { id: 'system', label: '系统默认', family: systemUi },
  { id: 'noto-sans', label: '思源黑体 · 内置', webFamily: 'Pi Noto Sans SC', family: '"Pi Noto Sans SC", sans-serif' },
  { id: 'serif', label: '思源宋体 · 内置', webFamily: 'Pi Noto Serif SC', family: '"Pi Noto Serif SC", serif' },
  { id: 'kai', label: '霞鹜文楷 · 内置', webFamily: 'Pi LXGW WenKai', family: '"Pi LXGW WenKai", serif' },
  { id: 'yahei', label: '微软雅黑 · 本机', family: `"Microsoft YaHei", ${systemUi}` },
  { id: 'pingfang', label: '苹方 · 本机', family: `"PingFang SC", ${systemUi}` },
  { id: 'rounded', label: '圆体 · 本机', family: `"Yuanti SC", "YouYuan", ${systemUi}` },
] as const;

export const CODE_FONTS: readonly FontOption[] = [
  { id: 'system', label: '系统等宽', family: systemCode },
  { id: 'jetbrains', label: 'JetBrains Mono · 内置', webFamily: 'Pi JetBrains Mono', family: `"Pi JetBrains Mono", ${systemCode}` },
  { id: 'fira', label: 'Fira Code · 内置', webFamily: 'Pi Fira Code', family: `"Pi Fira Code", ${systemCode}` },
  { id: 'consolas', label: 'Consolas · 本机', family: `Consolas, ${systemCode}` },
  { id: 'menlo', label: 'Menlo · 本机', family: `Menlo, ${systemCode}` },
] as const;

export interface FontPreferences { ui: string; code: string }
export const DEFAULT_FONTS: FontPreferences = { ui: 'system', code: 'system' };
const storageKey = 'pi-web:fonts';
const listeners = new Set<() => void>();
let current = DEFAULT_FONTS;

const fontStyles: Record<string, () => Promise<unknown>> = {
  'noto-sans': () => import('./assets/fonts/noto-sans-sc/index.css'),
  serif: () => import('./assets/fonts/noto-serif-sc/index.css'),
  kai: () => import('./assets/fonts/lxgw-wenkai-tc/index.css'),
  jetbrains: () => import('./assets/fonts/jetbrains-mono/index.css'),
  fira: () => import('./assets/fonts/fira-code/index.css'),
};
const pendingStyles = new Map<string, Promise<unknown>>();

export function loadFontStyles(value: FontPreferences): Promise<unknown[]> {
  return Promise.all([value.ui, value.code].map(id => {
    const loader = fontStyles[id];
    if (!loader) return;
    // All callers must await the same stylesheet load, including the settings preview.
    if (!pendingStyles.has(id)) pendingStyles.set(id, loader());
    return pendingStyles.get(id);
  }));
}

function normalize(value: unknown): FontPreferences {
  const input = value && typeof value === 'object' ? value as Partial<FontPreferences> : {};
  return {
    ui: UI_FONTS.some(font => font.id === input.ui) ? input.ui! : 'system',
    code: CODE_FONTS.some(font => font.id === input.code) ? input.code! : 'system',
  };
}

function apply(value: FontPreferences) {
  // CSS and glyph subsets load only for selected fonts; text stays readable meanwhile.
  void loadFontStyles(value).catch(() => { /* Keep the fallback; settings offers a retry. */ });
  document.documentElement.style.setProperty('--font-ui', UI_FONTS.find(font => font.id === value.ui)!.family);
  document.documentElement.style.setProperty('--font-code', CODE_FONTS.find(font => font.id === value.code)!.family);
  current = value;
  listeners.forEach(listener => listener());
}

function read(): FontPreferences {
  try { return normalize(JSON.parse(localStorage.getItem(storageKey) || 'null')); }
  catch { return { ...DEFAULT_FONTS }; }
}

/** Run before mounting React so saved fonts apply on the first render. */
let initialized = false;
export function initializeFonts() {
  // bootstrap.ts starts this early, in parallel with the main bundle; main calls it again.
  if (initialized) return;
  initialized = true;
  apply(read());
  window.addEventListener('storage', event => {
    if (event.key === storageKey || event.key === null) apply(read());
  });
}

/** Always apply immediately, even when the browser blocks persistent storage. */
export function setFonts(value: FontPreferences): boolean {
  const next = normalize(value);
  apply(next);
  try { localStorage.setItem(storageKey, JSON.stringify(next)); return true; }
  catch { return false; }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useFonts() {
  return useSyncExternalStore(subscribe, () => current);
}
