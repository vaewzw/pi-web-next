import { memo, useEffect, useMemo, useRef } from 'react';
import { ChevronDown, Clock3 } from 'lucide-react';
import type { SessionState, TurnTiming as NativeTurnTiming } from '../../shared/session-state';

function duration(value: number | undefined): string | undefined {
  if (value === undefined || !Number.isFinite(value) || value < 0) return;
  if (value < 1000) return `${Math.round(value)} 毫秒`;
  if (value < 60_000) return `${(value / 1000).toFixed(1)} 秒`;
  const seconds = Math.floor(value / 1000);
  return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

function latestTiming(timings: SessionState['turnTimings'] | undefined): NativeTurnTiming | undefined {
  const entries = Object.values(timings ?? {});
  // Keys are inserted when Pi consumes each user input. Dispatch timestamps can
  // be out of order: a later steering input may run before an earlier follow-up.
  for (let index = entries.length - 1; index >= 0; index--) {
    const timing = entries[index];
    if (timing?.source === 'rpc' && Number.isFinite(timing.rpcStartedAt)) return timing;
  }
}

/** Native details/summary works with touch, Enter and Space. Only timing-stage
 * or busy changes rerender this control; token events never rescan history. */
export const TurnTiming = memo(function TurnTiming({ state }: { state: SessionState }) {
  const timing = useMemo(() => latestTiming(state.turnTimings), [state.turnTimings]);
  const details = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const outside = (event: PointerEvent) => {
      if (details.current?.open && !details.current.contains(event.target as Node)) details.current.open = false;
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, []);
  if (!timing) return null;
  const running = !timing.endReason && state.busy;
  const missing = running ? '等待中' : '未记录';
  const total = duration(timing.totalMs);
  const label = timing.endReason === 'next_input' ? '接续前用时'
    : timing.endReason === 'stopped' ? '停止前用时'
      : timing.endReason === 'process_exit' ? '中断前用时' : '总用时';
  const status = timing.endReason === 'settled' ? '已结束'
    : timing.endReason === 'next_input' ? '后续输入已接续'
      : timing.endReason === 'stopped' ? '已停止'
        : timing.endReason === 'process_exit' ? '已中断'
          : running ? '进行中' : '结束时间未记录';
  const firstKind = timing.firstOutputKind === 'thinking' ? '（思考）' : timing.firstOutputKind === 'text' ? '（正文）' : '';
  // There is no final total until native settlement. A historical timestamp or
  // the age of a replayed stage cannot reliably reconstruct the missing value.
  const summary = total ?? (running ? '计时中' : '未记录');

  return <details ref={details} className={`turn-timing${running ? ' running' : ''}`}
    onKeyDown={event => {
      if (event.key === 'Escape' && details.current?.open) {
        details.current.open = false;
        details.current.querySelector('summary')?.focus();
        event.stopPropagation();
      }
    }}>
    <summary className="turn-timing-summary" title="查看本轮用时明细" aria-label={`查看本轮用时明细，${label} ${summary}`}>
      <Clock3 size={13} aria-hidden="true" />
      <span className="turn-timing-label">{label}</span>
      <span className="turn-timing-value">{summary}</span>
      <ChevronDown size={12} className="turn-timing-chevron" aria-hidden="true" />
    </summary>
    <div className="turn-timing-details">
      <div className="turn-timing-state">{status}</div>
      <dl className="turn-timing-stages">
        <div><dt>首个模型输出{firstKind}</dt><dd>{duration(timing.firstOutputMs) ?? missing}</dd></div>
        <div><dt>首段正文</dt><dd>{duration(timing.firstTextMs) ?? missing}</dd></div>
        <div><dt>{label}</dt><dd>{total ?? (running ? '计时中' : '未记录')}</dd></div>
      </dl>
      <p className="turn-timing-note">从请求交给 Pi 时开始计时，包含排队，不含浏览器网络、会话启动和页面显示耗时。</p>
      {running && <p className="turn-timing-note">本轮结束后记录总用时。</p>}
      {timing.endReason === 'next_input' && <p className="turn-timing-note">此处记录到后续输入接续为止。</p>}
    </div>
  </details>;
}, (previous, next) => previous.state.turnTimings === next.state.turnTimings && previous.state.busy === next.state.busy);
