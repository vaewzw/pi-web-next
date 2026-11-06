import { useContext } from 'react';
import { AlertCircle, ChevronRight, RotateCcw, Shuffle } from 'lucide-react';
import { ReplyActionsContext } from '../reply-actions';
import { formatModelError, modelErrorSummary } from '../../shared/model-errors';
import { replyErrorNotice } from '../model-error-notice';

/** `latest`: only the newest reply of the conversation offers recovery; older
 *  failures are history and a retry there would answer the wrong question. */
export function ModelErrorNotice({ notice, latest = false }: { notice: NonNullable<ReturnType<typeof replyErrorNotice>>; latest?: boolean }) {
  const actions = useContext(ReplyActionsContext);
  if (!notice.failures) return <p className="model-error-cancelled">请求已取消</p>;
  const recovery = latest && actions && !notice.cancelled
    ? <div className="model-error-actions">
      <button type="button" className="secondary" disabled={!actions.available} onClick={actions.retry} title="发送“继续”让模型重新回答上一条消息；失败的回复不会进入上下文"><RotateCcw size={14} aria-hidden="true" />重试</button>
      <button type="button" className="quiet-button" disabled={!actions.available} onClick={actions.chooseModel}><Shuffle size={14} aria-hidden="true" />换个模型</button>
    </div>
    : null;
  return <>{renderDetails(notice)}{recovery}</>;
}

function renderDetails(notice: NonNullable<ReturnType<typeof replyErrorNotice>>) {
  return <details className={`model-error-notice inline-error${notice.kind === 'rate_limit' ? ' rate-limit-notice' : ''}`}>
    <summary>
      <AlertCircle size={14} aria-hidden="true" />
      <span className="model-error-label">{notice.summary}</span>
      <span className="model-error-count">{notice.failures > 1 && `${notice.failures} 次失败`}{notice.cancelled && `${notice.failures > 1 ? ' · ' : ''}已停止`}</span>
      <span className="model-error-toggle">详情<ChevronRight size={13} aria-hidden="true" /></span>
    </summary>
    <div className="model-error-details">{notice.groups.map(group => <div className="model-error-group" key={group.key}>
      <div className="model-error-meta"><span>{[group.message.provider, group.message.model].filter(value => typeof value === 'string' && value).join(' / ')}</span><span>{modelErrorSummary(group.message)}{group.count > 1 ? ` · ${group.count} 次（最近一次详情）` : ''}</span></div>
      <pre>{formatModelError(group.message)}</pre>
    </div>)}</div>
  </details>;
}
