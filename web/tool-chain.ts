import type { JsonObject, ToolExecution, SessionState } from '../shared/session-state.js';
import type { ReplyBlock } from './reply-timeline.js';

export interface ProcessItem {
  key: string;
  kind: 'block' | 'tools';
  blocks: ReplyBlock[];
}

/** Group only consecutive calls. Reasoning, answers and unknown blocks remain
 * boundaries; source-position keys survive partial ids and snapshot replay. */
export function processItems(blocks: ReplyBlock[]): ProcessItem[] {
  const items: ProcessItem[] = [];
  for (const block of blocks) {
    const last = items[items.length - 1];
    if (block.block.type === 'toolCall' && last?.kind === 'tools') last.blocks.push(block);
    else items.push({ key: block.key, kind: block.block.type === 'toolCall' ? 'tools' : 'block', blocks: [block] });
  }
  return items;
}

const string = (value: unknown): string => typeof value === 'string' ? value : '';
export const toolName = (call: JsonObject, execution?: ToolExecution): string => string(call.name) || execution?.toolName || 'tool';
const record = (value: unknown): JsonObject => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};
const knownTool = (name: string): string => /^(?:functions\.)?(read|write|edit|bash)$/.exec(name)?.[1] ?? '';

/** Describe only documented argument shapes, not arbitrary tool-name suffixes.
 * Labels describe the requested action, never assert that it succeeded. */
export function toolAction(call: JsonObject, execution?: ToolExecution): string {
  const name = toolName(call, execution);
  const args = record(execution?.args ?? call.arguments);
  if (name === 'multi_tool_use.parallel' && Array.isArray(args.tool_uses) && args.tool_uses.length) {
    const children = args.tool_uses;
    const kinds = children.map(child => knownTool(string(record(child).recipient_name)));
    if (kinds.every((kind, index) => kind === 'read' && string(record(record(children[index]).parameters).path))) return `并行读取 ${children.length} 个文件`;
    return `并行调用 ${children.length} 个工具`;
  }
  switch (knownTool(name)) {
    case 'read': return string(args.path) ? '读取' : '';
    case 'write': return string(args.path) ? '写入' : '';
    case 'edit': return string(args.path) ? `修改${Array.isArray(args.edits) && args.edits.length ? ` ${args.edits.length} 处` : ''}` : '';
    case 'bash': return string(args.command) ? '运行' : '';
    default: return '';
  }
}

export function toolPreviewDetail(call: JsonObject, execution?: ToolExecution, partial?: string) {
  const args = record(execution?.args ?? call.arguments);
  const path = string(args.path);
  const action = toolAction(call, execution);
  const parallel = toolName(call, execution) === 'multi_tool_use.parallel' && Boolean(action);
  return { text: path || string(args.command) || string(args.query) || (parallel ? action : partial ? '接收参数…' : '查看参数与结果'),
    isPath: Boolean(path), action: parallel ? '' : action };
}
export function toolPreview(call: JsonObject, execution?: ToolExecution, partial?: string): string {
  return toolPreviewDetail(call, execution, partial).text;
}

/** Short "action target" label naming a call, e.g. "读取 src/a.ts" or
 * "运行 npm test". Unknown tools fall back to their name; never a placeholder. */
export function toolBrief(call: JsonObject, execution?: ToolExecution): string {
  const name = toolName(call, execution);
  const action = toolAction(call, execution);
  if (name === 'multi_tool_use.parallel' && action) return action;
  const args = record(execution?.args ?? call.arguments);
  const target = string(args.path) || string(args.command).split('\n')[0].trim() || string(args.query);
  if (!target) return name;
  return `${action || name} ${target}`;
}

/** Presentation only: never normalize the actual path or apply to commands.
 * Both POSIX and Windows separators are supported, including directory tails. */
export function splitToolPath(path: string): { prefix: string; filename: string } | null {
  let end = path.length;
  while (end > 0 && /[/\\]/.test(path[end - 1])) end--;
  if (!end) return null;
  const index = Math.max(path.lastIndexOf('/', end - 1), path.lastIndexOf('\\', end - 1));
  if (index < 0) return null;
  return { prefix: path.slice(0, index + 1), filename: path.slice(index + 1) };
}

export function toolChainSummary(blocks: ReplyBlock[], tools: SessionState['tools']) {
  const names = new Map<string, number>();
  let running = 0, errors = 0, complete = 0, pending = 0;
  let latestRunning: ReplyBlock | undefined, latestPending: ReplyBlock | undefined, latestError: ReplyBlock | undefined;
  for (const item of blocks) {
    const execution = tools[string(item.block.id)];
    const name = toolName(item.block, execution);
    names.set(name, (names.get(name) ?? 0) + 1);
    if (execution?.status === 'running') { running++; latestRunning = item; }
    else if (execution?.status === 'error') { errors++; latestError = item; }
    else if (execution?.status === 'complete') complete++;
    else { pending++; latestPending = item; }
  }
  const current = latestRunning ?? latestPending ?? latestError ?? blocks[blocks.length - 1];
  const execution = current && tools[string(current.block.id)];
  const detail = current ? toolPreviewDetail(current.block, execution, current.entry.partialArguments[current.index]) : { text: '', isPath: false, action: '' };
  const singleName = names.size === 1 ? names.keys().next().value : undefined;
  const kind = singleName ? knownTool(singleName) : '';
  const label = kind === 'read' ? '读取文件' : kind === 'write' ? '写入文件' : kind === 'edit' ? '修改文件' : kind === 'bash' ? '运行命令'
    : singleName === 'multi_tool_use.parallel' ? '并行调用' : singleName || '工具';
  // A settled file run previews a small, stable sample. During execution or
  // failure the current call remains the important item, with its full path.
  const paths = !running && !pending && !errors && ['read', 'write', 'edit'].includes(kind) && blocks.length > 1
    ? blocks.map(item => string(record(tools[string(item.block.id)]?.args ?? item.block.arguments).path)).filter(Boolean) : [];
  const filePreview = paths.length === blocks.length ? {
    paths: paths.slice(0, 2), more: Math.max(0, paths.length - 2),
  } : undefined;
  return { names: [...names].map(([name, count]) => ({ name, count })), running, errors, complete, pending,
    preview: detail.text, previewIsPath: detail.isPath, action: detail.action, label, filePreview };
}
