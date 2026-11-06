import type { SessionMessage, SessionState } from './session-state.js';

// Same notion of "non-blank" as String#trim, without copying the text. This
// runs on every streaming delta, where trim() made long replies quadratic.
const visible = /[^\s\uFEFF\xA0]/;
const hasVisibleText = (value: unknown): boolean => typeof value === 'string' && visible.test(value);

/** Empty retry starts are not recovery; wait for actual model output. */
export function hasAssistantOutput(message: SessionMessage['message']): boolean {
  if (message.role !== 'assistant') return false;
  if (typeof message.content === 'string') return hasVisibleText(message.content);
  return Array.isArray(message.content) && message.content.some(block =>
    (block?.type === 'text' && hasVisibleText(block.text))
    || (block?.type === 'thinking' && hasVisibleText(block.thinking))
    || block?.type === 'toolCall' || block?.type === 'image');
}

/** Errors preceding resumed output are historical, not current failures. */
export function lastAssistantOutputIndex(entries: SessionMessage[]): number {
  for (let index = entries.length - 1; index >= 0; index--) {
    if (hasAssistantOutput(entries[index].message)) return index;
  }
  return -1;
}

/** Explain terminal responses that otherwise look like successful empty answers. */
export function generationNotice(entry: SessionMessage): string | null {
  const message = entry.message;
  if (entry.status !== 'complete' || message.role !== 'assistant') return null;
  const blocks = Array.isArray(message.content) ? message.content : [];
  const hasText = typeof message.content === 'string' ? Boolean(message.content.trim()) : blocks.some(block =>
    block?.type === 'text' && typeof block.text === 'string' && block.text.trim());
  const hasTool = blocks.some(block => block?.type === 'toolCall');
  if (message.stopReason === 'length') {
    return hasText || hasTool
      ? '回复达到本次输出上限，内容可能不完整。可以发送“继续”接着完成。'
      : '本次输出额度已耗尽，模型没有生成正文。思考也占用输出额度；请检查模型的输出上限后重试。';
  }
  if (message.stopReason === 'stop' && !hasText && !hasTool) {
    if (blocks.some(block => block?.type === 'image')) return null;
    if (blocks.some(block => block?.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim())) {
      return '模型暂时只返回了思考内容，已展示在上方。你可以发送“继续”获取完整答复。';
    }
    return '这次暂未收到可展示的回复，你可以稍后重试。';
  }
  return null;
}

/** A reply may end with an empty message after already producing content. */
export function replyGenerationNotice(entries: SessionMessage[]): string | null {
  const last = entries[entries.length - 1];
  if (!last || entries.some(entry => entry.status === 'streaming')) return null;
  const content = entries.flatMap(entry => typeof entry.message.content === 'string'
    ? [{ type: 'text', text: entry.message.content }]
    : Array.isArray(entry.message.content) ? entry.message.content : []);
  return generationNotice({ ...last, message: { ...last.message, content } });
}

export function hasOnlyThinking(entries: SessionMessage[]): boolean {
  let thinking = false;
  for (const entry of entries) {
    const content = entry.message.content;
    if (typeof content === 'string' && content.trim()) return false;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block?.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim()) thinking = true;
      if ((block?.type === 'text' && typeof block.text === 'string' && block.text.trim())
        || block?.type === 'toolCall' || block?.type === 'image') return false;
    }
  }
  return thinking;
}

/** Native retry metadata survives reconnects; do not invent a countdown baseline. */
export function retryStatus(state: SessionState): string {
  const retry = state.retry;
  const attempt = typeof retry?.attempt === 'number' && retry.attempt > 0 ? retry.attempt : null;
  const max = typeof retry?.maxAttempts === 'number' && retry.maxAttempts > 0 ? retry.maxAttempts : null;
  const count = attempt ? `（第 ${attempt}${max ? `/${max}` : ''} 次）` : '';
  if (state.activeMessageKey) return `正在重新请求模型${count}`;
  const delay = typeof retry?.delayMs === 'number' && retry.delayMs > 0 ? `，本次间隔 ${Math.ceil(retry.delayMs / 1000)} 秒` : '';
  return `等待自动重试${count}${delay}`;
}
