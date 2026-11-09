import { SubagentTool } from './Subagents';
import { createConversationIndex } from '../conversation-index';
import { generationNotice, retryStatus, lastAssistantOutputIndex, replyGenerationNotice, hasOnlyThinking } from '../../shared/generation-status';
import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, Check, ChevronRight, CornerDownRight, Copy, FileText, LoaderCircle, Terminal, AlertCircle, Brain } from 'lucide-react';
import { createMarkdownRenderer } from '../markdown-renderer';
import { copyToClipboard } from '../browser-compat';
import { messageUrl } from '../message-url';
import { messageTime } from '../time-format';
import { useMessageLinkMenu } from './MessageLinkMenu';
import { createTurnIndex, turnStart, recoveredReplyGroups, type Turn } from '../turn-index';
import { replyErrorNotice } from '../model-error-notice';
import { ModelErrorNotice } from './ModelErrorNotice';
import { UserText } from './Attachments';
import { isBlockStreaming, createReplyTimeline, compactThinkingTimeline, reasoningSteps, latestThought, type ReplyBlock, type ReplySegment } from '../reply-timeline';
import { processItems, toolChainSummary, toolName, toolPreviewDetail, splitToolPath, toolBrief } from '../tool-chain';
import { formatModelError } from '../../shared/model-errors';
import type { JsonObject, SessionMessage, SessionState, ToolExecution } from '../../shared/session-state';

export const obj = (value: unknown): JsonObject => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};
export const str = (value: unknown, fallback = ''): string => typeof value === 'string' ? value : fallback;
export const pretty = (value: unknown): string => typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? '';

/** Format the measured wait from native RPC dispatch to the first answer text. */
export function formatWait(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)} s`;
  return `${Math.floor(seconds / 60)} 分 ${Math.round(seconds % 60)} 秒`;
}

export function hasSelection(root?: Node | null): boolean {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || !selection.rangeCount) return false;
  if (!root) return true;
  try { return selection.getRangeAt(0).intersectsNode(root); } catch { return false; }
}

/** One document listener for every mounted message instead of one each;
 * long conversations otherwise run hundreds of callbacks per caret move. */
const selectionListeners = new Set<() => void>();
const notifySelection = () => { for (const listener of selectionListeners) listener(); };
function onSelectionChange(listener: () => void): () => void {
  if (!selectionListeners.size) document.addEventListener('selectionchange', notifySelection);
  selectionListeners.add(listener);
  return () => {
    selectionListeners.delete(listener);
    if (!selectionListeners.size) document.removeEventListener('selectionchange', notifySelection);
  };
}

/** Never replace DOM beneath a live forward or backward text selection. */
export const Markdown = memo(function Markdown({ text, streaming = false }: { text: string; streaming?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const latest = useRef(text);
  const rendered = useRef<string | null>(null);
  const lastPaint = useRef(0);
  const lastCost = useRef(0);
  const renderer = useRef<ReturnType<typeof createMarkdownRenderer>>();
  const timer = useRef<number>();
  const requestUpdate = useRef<() => void>(() => {});
  latest.current = text;
  useLayoutEffect(() => {
    const update = () => {
      window.clearTimeout(timer.current);
      const element = ref.current;
      if (!element || rendered.current === latest.current || hasSelection(element)) return;
      const interval = Math.min(200, Math.max(32, lastCost.current * 4));
      const remaining = streaming ? interval - (performance.now() - lastPaint.current) : 0;
      // A text_start may have painted an empty block. Its first real output
      // must not wait behind a timer intended for subsequent streaming updates.
      if (rendered.current?.trim() && remaining > 0) {
        timer.current = window.setTimeout(update, remaining);
        return;
      }
      const firstPaint = rendered.current === null;
      const started = performance.now();
      if (!renderer.current) renderer.current = createMarkdownRenderer(element);
      renderer.current.update(latest.current);
      rendered.current = latest.current;
      lastPaint.current = performance.now();
      // Mounting a large snapshot is much more expensive than updating its
      // tail; measure a real subsequent update before adapting the cadence.
      lastCost.current = firstPaint ? 0 : lastPaint.current - started;
    };
    requestUpdate.current = update;
    update();
    const unsubscribe = onSelectionChange(update);
    return () => { window.clearTimeout(timer.current); unsubscribe(); };
  }, [streaming]);
  useLayoutEffect(() => { requestUpdate.current(); }, [text]);
  return <div className="markdown" ref={ref} />;
});

export const StreamText = memo(function StreamText({ text, className = '' }: { text: string; className?: string }) {
  const ref = useRef<HTMLPreElement>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const update = () => {
      if (hasSelection(element)) return;
      if (element.textContent !== text) element.textContent = text;
    };
    update();
    return onSelectionChange(update);
  }, [text]);
  return <pre className={className} ref={ref} />;
});

function Content({ value }: { value: unknown }) {
  if (typeof value === 'string') return <StreamText text={value} />;
  const blocks = Array.isArray(value) ? value : obj(value).content;
  if (!Array.isArray(blocks)) return <StreamText text={pretty(value)} />;
  return <>{blocks.map((raw, index) => {
    const block = obj(raw);
    if (block.type === 'text') return <StreamText key={index} text={str(block.text)} />;
    if (block.type === 'image' && /^image\/(png|jpeg|webp|gif)$/.test(str(block.mimeType)) && typeof block.data === 'string') {
      return <img key={index} className="message-image" src={`data:${block.mimeType};base64,${block.data}`} alt="对话中的图片" loading="lazy" />;
    }
    return <StreamText key={index} text={pretty(block)} />;
  })}</>;
}

const ToolPreview = memo(function ToolPreview({ text, isPath, className, action = '' }: { text: string; isPath: boolean; className: string; action?: string }) {
  const path = isPath ? splitToolPath(text) : null;
  return <span className={`${className}${path ? ' tool-path' : ''}`} title={text}>
    {action && <span className="tool-action">{action} </span>}{path ? <span className="tool-path-value"><span className="tool-path-prefix">{path.prefix}</span><span className="tool-path-filename">{path.filename}</span></span> : text}
  </span>;
});

const Tool = memo(function Tool({ call, execution, partial, active = true }: { call: JsonObject; execution?: ToolExecution; partial?: string; active?: boolean }) {
  const name = toolName(call, execution);
  const detail = toolPreviewDetail(call, execution, partial);
  const status = execution?.status;
  const running = active && status === 'running';
  const incomplete = !active && (!status || status === 'running');
  const [inspected, setInspected] = useState(false);
  return <details className={`tool-record${status === 'error' ? ' tool-error' : ''}${running ? ' tool-running' : ''}`} onToggle={event => { if (event.currentTarget.open) setInspected(true); }}>
    <summary>
      <span className="tool-status-icon" aria-hidden="true">{running ? <LoaderCircle className="spinning" size={14} /> : status === 'error' ? <AlertCircle size={14} /> : status === 'complete' ? <Check size={14} /> : name === 'bash' ? <Terminal size={14} /> : <FileText size={14} />}</span>
      <b title={name}>{name}</b><ToolPreview className="tool-preview" text={detail.text} isPath={detail.isPath} action={detail.action} />
      <span className="tool-state">{running ? '执行中' : status === 'error' ? '失败' : incomplete ? '未完成' : status === 'complete' ? '完成' : '调用'}</span>
      <ChevronRight className="tool-record-chevron" size={13} aria-hidden="true" />
    </summary>
    {inspected && <div className="tool-content"><div className="small-label">参数</div><StreamText text={partial || pretty(execution?.args ?? call.arguments)} />
      {execution?.result != null && <><div className="small-label">结果</div><Content value={execution.result} />{obj(execution.result).details != null && <details className="raw-details"><summary>结果详情</summary><StreamText text={pretty(obj(execution.result).details)} /></details>}</>}
    </div>}
  </details>;
});

const ToolChainHeading = memo(function ToolChainHeading({ blocks, tools, active }: {
  blocks: ReplyBlock[]; tools: SessionState['tools']; active: boolean;
}) {
  const summary = toolChainSummary(blocks, tools);
  const running = active && summary.running > 0;
  const pending = active && summary.pending > 0;
  const state = running ? (summary.running === 1 ? '执行中' : `${summary.running} 执行中`) : pending ? '等待执行'
    : summary.pending || summary.running ? '未完成' : summary.errors ? '' : '完成';
  const names = summary.names.slice(0, 3).map(({ name, count }) => `${name}${count > 1 ? ` ×${count}` : ''}`).join('、');
  const action = summary.names.length === 1 && ['读取', '写入', '修改', '运行'].includes(summary.action) ? '' : summary.action;
  return <>
      <span className="tool-chain-icon" aria-hidden="true">{running || pending ? <LoaderCircle className="spinning" size={14} />
        : summary.errors ? <AlertCircle size={14} />
        : summary.pending || summary.running ? <Terminal size={14} /> : <Check size={14} />}</span>
      <span className="tool-chain-label"><span className="tool-chain-name" title={summary.label}>{summary.label}</span><span className="tool-chain-count">{`× ${blocks.length}`}</span></span>
      {summary.names.length > 1 && <span className="tool-chain-names" title={summary.names.map(({ name, count }) => `${name} ×${count}`).join('、')}>{names}{summary.names.length > 3 ? ` 等 ${summary.names.length} 种` : ''}</span>}
      {summary.filePreview ? <span className="tool-chain-preview tool-chain-files" title={summary.filePreview.paths.join('\n')}>
        <span className="tool-chain-file-names">{summary.filePreview.paths.map(path => splitToolPath(path)?.filename ?? path).join('、')}</span>
        {summary.filePreview.more > 0 && <span className="tool-chain-more">另 {summary.filePreview.more} 项</span>}
      </span> : <ToolPreview className="tool-chain-preview" text={summary.preview} isPath={summary.previewIsPath} action={action} />}
      <span className="tool-chain-state">{summary.errors > 0 && <span className="tool-chain-failures">{summary.errors} 失败</span>}{state && <span className={running || pending ? 'tool-chain-progress' : undefined}>{state}</span>}</span>
      <ChevronRight className="tool-chain-chevron" size={13} aria-hidden="true" />
    </>;
});

/** Keep this subtree at the same source-position key when a tool-only segment
 * gains reasoning. Flat mode has no second visible/keyboard disclosure. */
const ToolChain = memo(function ToolChain({ blocks, tools, active, flat = false, inspect = false }: {
  blocks: ReplyBlock[]; tools: SessionState['tools']; active: boolean; flat?: boolean; inspect?: boolean;
}) {
  const [inspected, setInspected] = useState(false);
  const [open, setOpen] = useState(false);
  const wasFlat = useRef(flat);
  const retainedInspection = useRef(false);
  if (flat && inspect) retainedInspection.current = true;
  useLayoutEffect(() => {
    if (wasFlat.current && !flat && retainedInspection.current) { setOpen(true); setInspected(true); }
    wasFlat.current = flat;
  }, [flat]);
  const summary = toolChainSummary(blocks, tools);
  return <details className={`tool-chain${flat ? ' tool-chain-flat' : ''}${summary.errors ? ' tool-chain-error' : ''}${active && (summary.running || summary.pending) ? ' tool-chain-live' : ''}`}
    open={flat || open} data-tool-chain-key={blocks[0]?.key}
    onToggle={event => { if (!flat) { const value = event.currentTarget.open; setOpen(value); if (value) setInspected(true); } }}>
    <summary hidden={flat}>{!flat && <ToolChainHeading blocks={blocks} tools={tools} active={active} />}</summary>
    {(inspected || retainedInspection.current) && <div className="tool-chain-records">{blocks.map(({ block, key, entry, index }) =>
      <Tool key={key} call={block} execution={tools[str(block.id)]} partial={entry.partialArguments[index]} active={active} />)}</div>}
  </details>;
});

/** One-line glimpse of the reasoning for the collapsed row: the latest line
 *  while streaming (so it reads as live), the opening line once finished. */
function thinkingPreview(text: string, streaming: boolean): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  let line: string;
  if (streaming) {
    const start = trimmed.lastIndexOf('\n') + 1;
    line = trimmed.slice(Math.max(start, trimmed.length - 160));
  } else {
    const end = trimmed.indexOf('\n');
    line = trimmed.slice(0, Math.min(end === -1 ? trimmed.length : end, 160));
  }
  return line.replace(/[*_#`>]+/g, '').trim();
}

const formatChars = (count: number) => count >= 1000 ? `${(count / 1000).toFixed(count >= 10000 ? 0 : 1)}k 字` : `${count} 字`;

/** Collected reasoning, one entry per thinking block, each with the calls it
 * led to. Separate nodes keep earlier steps (and selections) untouched while
 * the latest one streams, and avoid re-joining long reasoning on each delta. */
type ThinkingStep = { key: string; text: string; next: string[] };

const formatNext = (next: string[]) => next.length > 3 ? `${next.slice(0, 3).join('、')} 等 ${next.length} 项` : next.join('、');

const Thinking = memo(function Thinking({ text = '', steps, streaming, reveal = false, count }: { text?: string; steps?: ThinkingStep[]; streaming: boolean; reveal?: boolean; count?: number }) {
  const [inspected, setInspected] = useState(false);
  const [open, setOpen] = useState(false);
  const revealed = useRef(false);
  useEffect(() => {
    if (reveal && !revealed.current) { revealed.current = true; setOpen(true); setInspected(true); }
  }, [reveal]);
  const preview = open || count !== undefined ? '' : thinkingPreview(text, streaming);
  // Keep the text mounted after inspection so closing/reopening preserves its
  // DOM and any selection; unopened reasoning never creates a large text node.
  return <details open={open} className={`thinking${streaming ? ' thinking-live' : ''}`} onToggle={event => { const isOpen = event.currentTarget.open; setOpen(isOpen); if (isOpen) setInspected(true); }}>
    <summary>
      <span className="thinking-icon" aria-hidden="true"><Brain size={13} /></span>
      <span className="thinking-label">{streaming ? '正在思考' : '思考过程'}</span>
      {preview ? <span className="thinking-preview">{preview}</span> : <span className="thinking-spacer" />}
      <span className="thinking-meta">{streaming && <span className="thinking-pulse" aria-hidden="true" />}{count !== undefined ? (count > 1 ? `${count} 段` : '') : text.length > 0 && formatChars(text.length)}</span>
      <ChevronRight className="thinking-chevron" size={13} />
    </summary>
    {inspected && <div className="thinking-panel">{steps ? steps.map(step => <div className="thinking-step" key={step.key}>
      <StreamText text={step.text} className="thinking-text" />
      {step.next.length > 0 && <div className="thinking-next" title={step.next.join('\n')}><CornerDownRight size={12} aria-hidden="true" /><span>{formatNext(step.next)}</span></div>}
    </div>) : <StreamText text={text} className="thinking-text" />}</div>}
  </details>;
});

const Heading = memo(function Heading({ entry }: { entry: SessionMessage }) {
  const message = entry.message;
  const role = str(message.role);
  const label = role === 'assistant' ? str(message.model, 'pi') : role === 'user' ? '你' : role === 'toolResult' ? str(message.toolName, '工具结果') : role === 'bashExecution' ? '终端' : role;
  const time = typeof message.timestamp === 'number' && Number.isFinite(message.timestamp) ? messageTime(message.timestamp) : undefined;
  return <div className="message-heading"><span className={`avatar ${role === 'assistant' ? 'avatar-pi' : ''}`}>{role === 'assistant' ? 'π' : role === 'user' ? '你' : <Terminal size={14} />}</span>
    <span>{label}</span>
    <time dateTime={time?.iso} title={time?.title}>{time?.label ?? ''}</time>
  </div>;
});

const MessageBody = memo(function MessageBody({ entry, tools, waitMs }: { entry: SessionMessage; tools: SessionState['tools']; waitMs?: number }) {
  const message = entry.message;
  const role = str(message.role);
  const content = message.content;
  const notice = generationNotice(entry);
  const [copied, setCopied] = useState(false);
  const [manualCopy, setManualCopy] = useState(false);
  const copyTimer = useRef<number>();
  useEffect(() => () => window.clearTimeout(copyTimer.current), []);
  const copyText = typeof content === 'string' ? content : Array.isArray(content) ? content.map(raw => str(obj(raw).text)).filter(Boolean).join('\n\n') : '';
  const url = entry.status === 'complete' && ['user', 'assistant'].includes(role) ? messageUrl(copyText) : null;
  const copy = async () => {
    window.clearTimeout(copyTimer.current);
    const success = await copyToClipboard(copyText);
    setCopied(success);
    setManualCopy(!success);
    if (success) copyTimer.current = window.setTimeout(() => setCopied(false), 1400);
  };
  return <div className={`message message-${role}${url ? ' message-url' : ''}`} data-message-key={entry.key} data-message-url={url ?? undefined} tabIndex={url ? 0 : undefined}>
    <div className="message-body">
      {typeof content === 'string' && (role === 'user' ? <UserText text={content} /> : <Markdown text={content} streaming={entry.status === 'streaming'} />)}
      {Array.isArray(content) && content.map((raw, index) => {
        const block = obj(raw);
        if (block.type === 'thinking') return <Thinking key={index} text={str(block.thinking)} streaming={isBlockStreaming(entry, index)} />;
        if (block.type === 'text') return role === 'user' ? <UserText key={index} text={str(block.text)} /> : <Markdown key={index} text={str(block.text)} streaming={isBlockStreaming(entry, index)} />;
        if (block.type === 'toolCall' && block.name === 'subagent') return <SubagentTool key={str(block.id, String(index))} call={block} execution={tools[str(block.id)]} active={entry.status === 'streaming'} />;
        if (block.type === 'toolCall') return <Tool key={str(block.id, String(index))} call={block} execution={tools[str(block.id)]} partial={entry.partialArguments[index]} />;
        if (block.type === 'image') return <Content key={index} value={[block]} />;
        return block.type ? <details key={index} className="raw-details"><summary>{str(block.type)}</summary><StreamText text={pretty(block)} /></details> : null;
      })}
      {role === 'bashExecution' && <><code className="bash-command">$ {str(message.command)}</code><Content value={message.output} /></>}
      {typeof message.errorMessage === 'string' && message.errorMessage && <p className="inline-error"><AlertCircle size={15} />{formatModelError(message)}</p>}
      {notice && <p className="generation-notice" role="status"><AlertCircle size={16} /><span>{notice}</span></p>}
      {role === 'assistant' && (waitMs !== undefined || (entry.status === 'complete' && (copyText.trim() || typeof obj(message.usage).totalTokens === 'number'))) && <div className="message-actions">{entry.status === 'complete' && copyText.trim() && <button onClick={copy} className="quiet-button" title="复制回复"><Copy size={13} />{copied ? '已复制' : '复制'}</button>}{entry.status === 'complete' && typeof obj(message.usage).totalTokens === 'number' && <span>{Number(obj(message.usage).totalTokens).toLocaleString()} tokens</span>}{waitMs !== undefined && <span className="message-wait" title={`从请求交给 Pi 到首段正文：${Math.round(waitMs)} 毫秒`}>首正文 {formatWait(waitMs)}</span>}</div>}
      {role === 'user' && copyText.trim() && <div className="message-actions message-actions-user"><button onClick={copy} className="quiet-button" title="复制我发送的内容"><Copy size={13} />{copied ? '已复制' : '复制'}</button></div>}
      {manualCopy && <div className="manual-copy"><p role="status">浏览器未允许自动复制，请选择下方文本后手动复制。</p><textarea aria-label="手动复制回复" readOnly value={copyText} rows={5} style={{ width: '100%', boxSizing: 'border-box', resize: 'vertical' }} /><button className="quiet-button" onClick={event => (event.currentTarget.previousElementSibling as HTMLTextAreaElement).select()}>全选文本</button><button className="quiet-button" onClick={() => setManualCopy(false)}>关闭</button></div>}
    </div>
  </div>;
}, (previous, next) => {
  if (previous.entry !== next.entry || previous.waitMs !== next.waitMs) return false;
  if (previous.tools === next.tools) return true;
  const content = next.entry.message.content;
  return !Array.isArray(content) || content.every(raw => {
    const block = obj(raw);
    return block.type !== 'toolCall' || previous.tools[str(block.id)] === next.tools[str(block.id)];
  });
});

type ReplyDependencies = { tools: SessionState['tools']; wait: SessionState['wait'] };
function sameReplyDependencies(entries: SessionMessage[], previous: ReplyDependencies, next: ReplyDependencies): boolean {
  if (previous.tools === next.tools && previous.wait === next.wait) return true;
  for (const entry of entries) {
    if (previous.wait[entry.key] !== next.wait[entry.key]) return false;
    if (previous.tools !== next.tools && Array.isArray(entry.message.content)) for (const block of entry.message.content) {
      const call = obj(block);
      if (call.type === 'toolCall' && previous.tools[str(call.id)] !== next.tools[str(call.id)]) return false;
    }
  }
  return true;
}

/** A contiguous process segment stays at its original timeline position.
 * Collapse untouched segments only after the turn settles; inspection, focus
 * or a live selection must never be hidden by a background state change. */
const ReplyProcess = memo(function ReplyProcess({ segment, tools, active, compact, revealThinking }: {
  segment: ReplySegment; tools: SessionState['tools']; active: boolean; compact: boolean; revealThinking: boolean;
}) {
  const root = useRef<HTMLDetailsElement>(null);
  const interacted = useRef(false);
  const previousCompact = useRef(compact);
  const toolOnly = segment.blocks.every(item => item.block.type === 'toolCall');
  const [open, setOpen] = useState(!compact && !toolOnly);
  const [inspected, setInspected] = useState(false);
  const previousToolOnly = useRef(toolOnly);
  useLayoutEffect(() => {
    if (previousToolOnly.current && !toolOnly && (active || revealThinking) && !interacted.current) setOpen(true);
    previousToolOnly.current = toolOnly;
  }, [toolOnly, active, revealThinking]);
  useLayoutEffect(() => {
    if (compact && !previousCompact.current && open) {
      if (interacted.current || hasSelection() || root.current?.contains(document.activeElement)) interacted.current = true;
      else setOpen(false);
    }
    previousCompact.current = compact;
  }, [compact, open]);
  const protect = () => { interacted.current = true; if (toolOnly) setInspected(true); };
  const thinking = segment.blocks.filter(item => item.block.type === 'thinking').length;
  const calls = segment.blocks.filter(item => item.block.type === 'toolCall').length;
  const summary = [thinking ? `思考 ${thinking}` : '', calls ? `工具 ${calls}` : ''].filter(Boolean).join(' · ');
  const errors = segment.blocks.filter(item => item.block.type === 'toolCall' && tools[str(item.block.id)]?.status === 'error').length;
  const running = active && segment.blocks.some(item => item.streaming ||
    (item.block.type === 'toolCall' && tools[str(item.block.id)]?.status === 'running'));
  const chainSummary = toolOnly ? toolChainSummary(segment.blocks, tools) : null;
  return <details className={`turn-process${toolOnly ? ` turn-process-tools${chainSummary?.errors ? ' tool-chain-error' : ''}${active && (chainSummary?.running || chainSummary?.pending) ? ' tool-chain-live' : ''}` : ''}`} ref={root} open={open} data-process-key={segment.key}
    onToggle={event => { const value = event.currentTarget.open; setOpen(value); if (toolOnly && value) setInspected(true); }} onPointerDownCapture={protect} onKeyDownCapture={protect} onFocusCapture={protect}>
    <summary>{toolOnly ? <ToolChainHeading blocks={segment.blocks} tools={tools} active={active} /> : <><ChevronRight size={13} aria-hidden="true" /><span className="turn-process-label">{open ? '执行过程' : summary || '过程'}</span><span className="turn-process-state">{errors > 0 && <span className="turn-process-error">{errors} 失败</span>}{running && <span>进行中</span>}</span></>}</summary>
    <div className="turn-process-body">{processItems(segment.blocks).map(item => {
      if (item.kind === 'tools') return <ToolChain key={item.key} blocks={item.blocks} tools={tools} active={active} flat={toolOnly} inspect={inspected} />;
      const { block, key, streaming } = item.blocks[0];
      if (block.type === 'thinking') return <Thinking key={key} text={str(block.thinking)} streaming={streaming} reveal={revealThinking} />;
      return <details key={key} className="raw-details"><summary>{str(block.type)}</summary><StreamText text={pretty(block)} /></details>;
    })}</div>
  </details>;
}, (previous, next) => previous.active === next.active && previous.compact === next.compact
  && previous.revealThinking === next.revealThinking && previous.segment.key === next.segment.key
  && previous.segment.blocks.length === next.segment.blocks.length
  && previous.segment.blocks.every((item, index) => {
    const block = next.segment.blocks[index];
    return item.key === block.key && item.block === block.block && item.streaming === block.streaming
      && item.entry.partialArguments[item.index] === block.entry.partialArguments[block.index]
      && (block.block.type !== 'toolCall' || previous.tools[str(block.block.id)] === next.tools[str(block.block.id)]);
  }));

/** One assistant reply, with process and answer segments in native order. */
const Reply = memo(function Reply({ entries, tools, wait, errorsRecovered, active, latest = false }: { entries: SessionMessage[]; tools: SessionState['tools']; wait: SessionState['wait']; errorsRecovered: boolean; active: boolean; latest?: boolean }) {
  const [copied, setCopied] = useState(false);
  const [manualCopy, setManualCopy] = useState(false);
  const copyTimer = useRef<number>();
  useEffect(() => () => window.clearTimeout(copyTimer.current), []);
  const timelineIndex = useRef<ReturnType<typeof createReplyTimeline>>();
  if (!timelineIndex.current) timelineIndex.current = createReplyTimeline();
  const timeline = timelineIndex.current.update(entries, active);
  // Tool result/status updates must not repeatedly concatenate large reasoning.
  const display = useMemo(() => ({
    segments: compactThinkingTimeline(timeline),
    steps: reasoningSteps(timeline).filter(step => str(step.block.block.thinking))
      .map(step => ({ key: step.block.key, text: str(step.block.block.thinking), next: step.calls.map(call => toolBrief(call.block)) })),
  }), [timeline]);
  const reading = useRef(false);
  const errorNotice = useMemo(() => replyErrorNotice(entries, errorsRecovered), [entries, errorsRecovered]);
  const texts: string[] = [];
  const streaming = active;
  let tokens: number | undefined;
  let waitMs: number | undefined;
  const revealThinking = !active && entries.every(entry => entry.status === 'complete') && hasOnlyThinking(entries);
  const notice = replyGenerationNotice(entries);
  for (const entry of entries) {
    if (wait[entry.key] !== undefined) waitMs = wait[entry.key];
    const used = obj(entry.message.usage).totalTokens;
    if (typeof used === 'number') tokens = used;
    const content = entry.message.content;
    if (typeof content === 'string') texts.push(content);
    if (Array.isArray(content)) for (const raw of content) {
      const block = obj(raw);
      if (block.type === 'text') texts.push(str(block.text));
    }
  }
  const last = entries[entries.length - 1];
  const copyText = texts.filter(Boolean).join('\n\n');
  const url = !streaming && copyText ? messageUrl(copyText) : null;
  const compact = !active && !reading.current && entries.every(entry => entry.status === 'complete') && Boolean(copyText.trim()) && !notice && !errorNotice
    && !entries.some(entry => ['aborted', 'error'].includes(str(entry.message.stopReason)))
    && !timeline.some(segment => segment.blocks.some(item => item.block.type === 'toolCall' && ['running', 'error'].includes(tools[str(item.block.id)]?.status ?? '')));
  const copy = async () => {
    window.clearTimeout(copyTimer.current);
    const success = await copyToClipboard(copyText);
    setCopied(success);
    setManualCopy(!success);
    if (success) copyTimer.current = window.setTimeout(() => setCopied(false), 1400);
  };
  const actions = (!streaming && !!copyText.trim()) || waitMs !== undefined || tokens !== undefined;
  return <div className={`turn-reply message message-assistant${url ? ' message-url' : ''}`} data-message-key={last.key} data-message-url={url ?? undefined}
    onPointerDownCapture={event => { if ((event.target as HTMLElement).closest('summary, pre, .markdown')) reading.current = true; }}
    onFocusCapture={() => { reading.current = true; }} onTouchStart={() => { reading.current = true; }}
    onWheel={event => { if (event.deltaY < 0) reading.current = true; }}>
    <Heading entry={entries[0]} />
    <div className="message-body">
      {display.segments.map(segment => segment.kind === 'thinking'
        ? <Thinking key={segment.key} steps={display.steps} streaming={segment.blocks.some(item => item.streaming)} reveal={revealThinking} count={segment.blocks.length} />
        : segment.kind === 'subagents'
        ? <Fragment key={segment.key}>{segment.blocks.map(({ key, block }) => <SubagentTool key={key} call={block} execution={tools[str(block.id)]} active={active} />)}</Fragment>
        : segment.kind === 'process'
        ? <ReplyProcess key={segment.key} segment={segment} tools={tools} active={active} compact={compact} revealThinking={revealThinking} />
        : <Fragment key={segment.key}>{segment.blocks.map(({ key, block, streaming }) => block.type === 'text'
          ? <Markdown key={key} text={str(block.text)} streaming={streaming} />
          : <Content key={key} value={[block]} />)}</Fragment>)}
      {errorNotice && <ModelErrorNotice notice={errorNotice} latest={latest && !active} />}
      {notice && <p className="generation-notice" role="status"><AlertCircle size={16} /><span>{notice}</span></p>}
      {actions && <div className="message-actions">{!streaming && copyText.trim() && <button onClick={copy} className="quiet-button" title="复制回复"><Copy size={13} />{copied ? '已复制' : '复制'}</button>}{tokens !== undefined && <span>{tokens.toLocaleString()} tokens</span>}{waitMs !== undefined && <span className="message-wait" title={`从请求交给 Pi 到首段正文：${Math.round(waitMs)} 毫秒`}>首正文 {formatWait(waitMs)}</span>}</div>}
      {manualCopy && <div className="manual-copy"><p role="status">浏览器未允许自动复制，请选择下方文本后手动复制。</p><textarea aria-label="手动复制回复" readOnly value={copyText} rows={5} style={{ width: '100%', boxSizing: 'border-box', resize: 'vertical' }} /><button className="quiet-button" onClick={event => (event.currentTarget.previousElementSibling as HTMLTextAreaElement).select()}>全选文本</button><button className="quiet-button" onClick={() => setManualCopy(false)}>关闭</button></div>}
    </div>
  </div>;
}, (previous, next) => previous.entries === next.entries && previous.errorsRecovered === next.errorsRecovered && previous.active === next.active && previous.latest === next.latest && sameReplyDependencies(next.entries, previous, next));

const TurnView = memo(function TurnView({ turn, tools, wait, recoveredGroups, active, latest = false }: { turn: Turn; tools: SessionState['tools']; wait: SessionState['wait']; recoveredGroups: number; active: boolean; latest?: boolean }) {
  return <article className="turn" data-turn-key={turn.key}>
    {turn.user && <><Heading entry={turn.user} /><MessageBody entry={turn.user} tools={tools} /></>}
    {turn.groups.map((group, index) => group.assistant
      ? <Reply key={group.key} entries={group.entries} tools={tools} wait={wait} errorsRecovered={index < recoveredGroups} active={active && index === turn.groups.length - 1} latest={latest && index === turn.groups.length - 1} />
      : <div className="turn-single" key={group.key}><Heading entry={group.entries[0]} /><MessageBody entry={group.entries[0]} tools={tools} waitMs={wait[group.entries[0].key]} /></div>)}
  </article>;
}, (previous, next) => previous.turn === next.turn && previous.recoveredGroups === next.recoveredGroups && previous.active === next.active && previous.latest === next.latest
  && ((previous.tools === next.tools && previous.wait === next.wait)
    || ((!next.turn.user || sameReplyDependencies([next.turn.user], previous, next))
      && next.turn.groups.every(group => sameReplyDependencies(group.entries, previous, next)))));

export const Conversation = memo(function Conversation({ state, sessionId, onLoadHistory }: { state: SessionState; sessionId: string; onLoadHistory?: () => Promise<void> }) {
  const scroll = useRef<HTMLDivElement>(null);
  const linkMenu = useMessageLinkMenu(sessionId);
  const pinned = useRef(true);
  const lastScrollTop = useRef(0);
  // Live intra-turn counter now lives in the composer bar, which stays visible
  // however far the answer scrolls.
  const [history, setHistory] = useState({ sessionId, count: 60 });
  const historyAnchor = useRef<{ key: string; top: number } | null>(null);
  const firstVisible = useRef<{ sessionId: string; key: string } | null>(null);
  const [showLatest, setShowLatest] = useState(false);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [historyError, setHistoryError] = useState('');
  useEffect(() => { pinned.current = true; setShowLatest(false); if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight; }, [sessionId]);
  useLayoutEffect(() => {
    const element = scroll.current;
    if (!element) return;
    const anchor = historyAnchor.current;
    if (anchor) {
      const message = Array.from(element.querySelectorAll<HTMLElement>('[data-message-key]')).find(item => item.dataset.messageKey === anchor.key);
      if (message) element.scrollTop += message.getBoundingClientRect().top - anchor.top;
      historyAnchor.current = null;
    } else if (pinned.current && !hasSelection(element)) element.scrollTop = element.scrollHeight;
    else if (element.scrollHeight - element.clientHeight - element.scrollTop > 80) setShowLatest(true);
  }, [state, history]);
  // Throttled Markdown and image loads can change height between React commits.
  useEffect(() => {
    const element = scroll.current;
    const content = element?.firstElementChild;
    if (!element || !content || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (pinned.current && !hasSelection(element)) element.scrollTop = element.scrollHeight;
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, [sessionId]);
  const protectReading = () => { pinned.current = false; };
  const messageIndex = useRef<ReturnType<typeof createConversationIndex>>();
  if (!messageIndex.current) messageIndex.current = createConversationIndex();
  const turnIndex = useRef<ReturnType<typeof createTurnIndex>>();
  if (!turnIndex.current) turnIndex.current = createTurnIndex();
  const messages = messageIndex.current.update(state.messages);
  const recoveredAt = lastAssistantOutputIndex(messages);
  const runLabel = Object.keys(state.pendingUi).length ? '等待你的回复' : state.activity.compaction ? '正在压缩上下文' : state.activity.retry ? retryStatus(state) : state.activity.summarization ? '正在重试摘要' : undefined;
  // The collected reasoning row sits at the top of a long reply and scrolls
  // away; the live edge shows why the current tools are running. Kept out of
  // the status region so screen readers are not re-read every delta.
  const thought = state.busy && runLabel === undefined ? thinkingPreview(latestThought(messages), true) : '';
  const visibleCount = history.sessionId === sessionId ? history.count : 60;
  const previousStart = firstVisible.current?.sessionId === sessionId ? messageIndex.current.indexOf(firstVisible.current.key) : -1;
  const followWindow = pinned.current && !hasSelection(scroll.current);
  let hiddenCount = Math.min(Math.max(0, messages.length - visibleCount), followWindow || previousStart < 0 ? Infinity : previousStart);
  // Keep ordinary turns together, but do not mount hundreds of assistant
  // messages just because one task had a long tool loop. Earlier parts remain
  // available through the history loader, including "load all".
  hiddenCount = turnStart(messages, hiddenCount, Math.max(0, hiddenCount - 30));
  if (messages[hiddenCount]) firstVisible.current = { sessionId, key: messages[hiddenCount].key };
  const loadHistory = async (all = false) => {
    const first = scroll.current?.querySelector<HTMLElement>('[data-message-key]');
    const anchor = first ? { key: first.dataset.messageKey!, top: first.getBoundingClientRect().top } : null;
    pinned.current = false;
    setHistoryError('');
    if (state.history?.remaining && (all || hiddenCount < 60)) {
      setLoadingHistory(true);
      try { await onLoadHistory?.(); }
      catch (error) { setHistoryError(error instanceof Error ? error.message : '读取历史失败，请重试。'); return; }
      finally { setLoadingHistory(false); }
    }
    historyAnchor.current = anchor;
    setHistory({ sessionId, count: all ? Number.MAX_SAFE_INTEGER : messages.length - hiddenCount + 60 });
  };
  return <div className="conversation-wrap"><div className="conversation-scroll" ref={scroll} onScroll={() => {
    linkMenu.cancel();
    const element = scroll.current!;
    const near = element.scrollHeight - element.clientHeight - element.scrollTop < 50;
    // Only an upward move means the user left the bottom. A throttled Markdown
    // update can grow the content between our scroll-to-bottom and this
    // event; that growth must not be mistaken for scrolling away.
    const movedUp = element.scrollTop < lastScrollTop.current;
    lastScrollTop.current = element.scrollTop;
    if (!hasSelection(element)) pinned.current = near || (pinned.current && !movedUp);
    if (near) setShowLatest(false);
  }} onWheel={e => { if (e.deltaY < 0) protectReading(); }} onTouchStart={protectReading} onPointerDown={e => { linkMenu.onPointerDown(e); if ((e.target as HTMLElement).closest('summary, pre, .markdown')) protectReading(); }} onPointerMove={linkMenu.onPointerMove} onPointerUp={linkMenu.cancel} onPointerCancel={linkMenu.cancel} onContextMenu={linkMenu.onContextMenu} onClickCapture={linkMenu.onClickCapture}>
    <div className="conversation-content">{(hiddenCount > 0 || !!state.history?.remaining || historyError) && <div className="history-loader"><span>{loadingHistory ? '正在读取较早消息…' : `还有 ${(hiddenCount + (state.history?.remaining ?? 0)).toLocaleString()} 条较早消息`}</span><button className="quiet-button" disabled={loadingHistory} onClick={() => void loadHistory()}>加载更早消息</button><button className="quiet-button" disabled={loadingHistory} onClick={() => void loadHistory(true)} title="加载完整历史，便于浏览器查找；较长历史可能需要一些时间">加载全部</button>{historyError && <span role="alert">{historyError}</span>}</div>}{turnIndex.current.update(messages, hiddenCount).map((turn, index, turns) => <TurnView key={turn.key} turn={turn} tools={state.tools} wait={state.wait} active={state.busy && index === turns.length - 1} latest={index === turns.length - 1} recoveredGroups={recoveredReplyGroups(turn, recoveredAt, key => messageIndex.current!.indexOf(key))} />)}
      {Object.entries(state.bash).map(([id, bash]) => <details className="tool-record" key={id}><summary><Terminal size={15} /><b>终端命令</b><span className="tool-state">{bash.status === 'running' ? '执行中' : '完成'}</span></summary><div className="tool-content"><StreamText text={bash.output} /></div></details>)}
      {state.busy && <div className="run-status"><LoaderCircle className="spinning" size={14} /><span className="run-status-label" role="status">{runLabel ?? 'pi 正在工作'}</span>{thought && <span className="run-thought" title={thought}>{thought}</span>}</div>}
    </div>
  </div>{showLatest && <button className="jump-latest" onClick={() => { pinned.current = true; if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight; setShowLatest(false); }}><ArrowDown size={14} />回到最新</button>}{linkMenu.dialog}</div>;
});
