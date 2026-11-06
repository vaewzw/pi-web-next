import { useEffect, useRef, useState } from 'react';
import { ChevronDown, Minimize2, LoaderCircle } from 'lucide-react';
import type { SessionState } from '../../shared/session-state';
import { tokensK } from '../token-format';

// toLocaleString builds a new formatter per call; the composer re-renders this per keystroke.
const integer = new Intl.NumberFormat('en-US');
const number = (value: number) => integer.format(Math.round(value));

export function ContextUsage({ state, disabled, onCompact, compact: condensed = false }: {
  compact?: boolean;
  state: SessionState;
  disabled: boolean;
  onCompact: () => Promise<unknown>;
}) {
  const [working, setWorking] = useState(false);
  const container = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (!condensed) return;
    const outside = (event: PointerEvent) => {
      if (container.current?.open && !container.current.contains(event.target as Node)) container.current.open = false;
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && container.current?.open) {
        container.current.open = false;
        container.current.querySelector('summary')?.focus();
        event.preventDefault();
      }
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', key);
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', key); };
  }, [condensed]);
  const usage = state.contextUsage;
  const tokens = usage?.tokens;
  const percent = usage?.percent;
  const known = typeof tokens === 'number' && typeof percent === 'number';
  const compacting = working || state.activity.compaction;
  const severity = known && percent >= 90 ? 'critical' : known && percent >= 75 ? 'warning' : 'normal';
  const auto = state.native.autoCompactionEnabled;
  const compact = async () => {
    if (disabled || compacting) return;
    setWorking(true);
    try { await onCompact(); } finally { setWorking(false); }
  };
  return <details ref={container} className={`context-usage context-${severity}${condensed ? ' context-compact' : ''}`}>
    <summary aria-label="上下文占用详情">
      <span className="context-label">上下文</span>
      <span className="context-meter" role="progressbar" aria-label="上下文占用" aria-valuemin={0} aria-valuemax={100} aria-valuenow={known ? Math.min(100, Math.max(0, percent)) : undefined} aria-valuetext={known ? `约 ${number(tokens)} tokens，${percent.toFixed(1)}%` : '待重新计量'}><span style={{ width: known ? `${Math.min(100, Math.max(0, percent))}%` : '0%' }} /></span>
      <span className="context-value">{compacting ? '压缩中…' : known ? `约 ${percent.toFixed(1)}%` : usage ? '待重新计量' : '暂不可用'}</span>
      <span className="context-tokens" title={known ? `${number(tokens)} / ${number(usage!.contextWindow)} tokens` : usage ? `窗口 ${number(usage!.contextWindow)} tokens` : undefined}>{known ? `${tokensK(tokens)} / ${tokensK(usage!.contextWindow)} tokens` : usage ? `窗口 ${tokensK(usage!.contextWindow)} tokens` : ''}</span>
      <ChevronDown className="context-chevron" size={13} />
    </summary>
    <div className="context-details">
      {condensed && usage && <p className="context-detail-tokens" title={known ? `${number(tokens)} / ${number(usage.contextWindow)} tokens` : `窗口 ${number(usage.contextWindow)} tokens`}>{known ? `${tokensK(tokens)} / ${tokensK(usage.contextWindow)} tokens` : `窗口 ${tokensK(usage.contextWindow)} tokens · 待重新计量`}</p>}
      <p>当前上下文由 Pi 原生估算，包含输入、输出与缓存 token；不是会话累计用量。未发送的草稿不计入，生成期间会在消息完成后更新。</p>
      {!known && <p>{usage ? '压缩后需等待下一次模型响应，才能重新计量占用。' : '当前尚未获得原生上下文用量。'}</p>}
      <div className="context-actions"><span>自动压缩{auto === true ? '已开启' : auto === false ? '已关闭' : '状态未知'}</span><button type="button" aria-label="压缩上下文" disabled={disabled || compacting || !state.messages.length} onClick={() => void compact()}>{compacting ? <LoaderCircle className="spinning" size={13} /> : <Minimize2 size={13} />}{compacting ? '正在压缩' : '立即压缩'}</button></div>
      <p>自动压缩开启时，Pi 会在接近上限时生成摘要并保留近期消息；历史记录仍保留。也可输入 /compact 手动压缩。</p>
    </div>
  </details>;
}
