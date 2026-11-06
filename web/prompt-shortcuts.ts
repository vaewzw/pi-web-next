export interface PromptShortcut { id: string; title: string; content: string }
export const PROMPT_STORAGE_KEY = 'pi-web:prompt-shortcuts';
export const MAX_PROMPTS = 50;
export const MAX_PROMPT_TITLE = 60;
export const MAX_PROMPT_CONTENT = 12000;
export const DEFAULT_PROMPTS: readonly PromptShortcut[] = [
  { id: 'understand-project', title: '了解项目', content: '先查看项目结构，说明主要模块及开发命令。' },
  { id: 'review-changes', title: '检查变更', content: '检查当前未提交的变更，指出潜在问题和需要补充的测试。' },
  { id: 'run-tests', title: '运行测试', content: '运行与当前修改相关的测试和构建检查，说明结果；如果失败，请定位原因并修复。' },
];

/** Invalid storage falls back safely; a saved empty list remains intentionally empty. */
export function parsePromptShortcuts(raw: string | null): PromptShortcut[] {
  const defaults = () => DEFAULT_PROMPTS.map(prompt => ({ ...prompt }));
  if (raw === null) return defaults();
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return defaults();
    const seen = new Set<string>();
    const result: PromptShortcut[] = [];
    for (const item of value) {
      if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id.trim() || item.id.length > 200
        || typeof item.title !== 'string' || !item.title.trim() || item.title.trim().length > MAX_PROMPT_TITLE
        || typeof item.content !== 'string' || !item.content.trim() || item.content.length > MAX_PROMPT_CONTENT || seen.has(item.id)) continue;
      result.push({ id: item.id, title: item.title.trim(), content: item.content });
      seen.add(item.id);
      if (result.length === MAX_PROMPTS) break;
    }
    return result;
  } catch { return defaults(); }
}

export function validatePromptShortcuts(prompts: readonly PromptShortcut[]): string {
  if (prompts.length > MAX_PROMPTS) return `最多保存 ${MAX_PROMPTS} 条常用提示词。`;
  const seen = new Set<string>();
  for (const prompt of prompts) {
    if (!prompt.id.trim() || seen.has(prompt.id)) return '提示词标识无效或重复，请重新添加。';
    if (!prompt.title.trim()) return '请输入提示词名称。';
    if (prompt.title.trim().length > MAX_PROMPT_TITLE) return `名称最多 ${MAX_PROMPT_TITLE} 个字符。`;
    if (!prompt.content.trim()) return '请输入提示词内容。';
    if (prompt.content.length > MAX_PROMPT_CONTENT) return `内容最多 ${MAX_PROMPT_CONTENT.toLocaleString()} 个字符。`;
    seen.add(prompt.id);
  }
  return '';
}

/** Preserve existing draft text exactly, separating the new snippet with a blank line. */
export function appendPromptShortcut(draft: string, content: string): string {
  if (!draft) return content;
  const separator = draft.endsWith('\n\n') ? '' : draft.endsWith('\n') ? '\n' : '\n\n';
  return draft + separator + content;
}

export function movePromptShortcut(prompts: readonly PromptShortcut[], id: string, direction: -1 | 1): readonly PromptShortcut[] {
  const index = prompts.findIndex(prompt => prompt.id === id), target = index + direction;
  if (index < 0 || target < 0 || target >= prompts.length) return prompts;
  const next = [...prompts];
  [next[index], next[target]] = [next[target], next[index]];
  return next;
}
