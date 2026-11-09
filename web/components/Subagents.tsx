import { createContext, memo, useContext, useState } from 'react';
import { AlertCircle, Check, ChevronRight, Circle, GitFork, LoaderCircle, RotateCcw, Square } from 'lucide-react';
import { subagentDetails, type SubagentTask } from '../../shared/subagents';
import type { JsonObject, ToolExecution } from '../../shared/session-state';
import { Markdown, StreamText } from './Conversation';
import './Subagents.css';

export const SubagentActionsContext = createContext<{
  stop: (id: string) => Promise<unknown>;
  retry: (task: SubagentTask) => void;
} | null>(null);
const labels: Record<string, string> = { queued: '排队中', running: '执行中', complete: '完成', error: '失败', cancelled: '已停止', skipped: '未执行', interrupted: '已中断' };
const num = (value: number) => Number.isFinite(value) ? value.toLocaleString() : '—';

const Task = memo(function Task({ task, active }: { task: SubagentTask; active: boolean }) {
  const actions = useContext(SubagentActionsContext);
  const [inspected, setInspected] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const unfinished = ['running', 'queued'].includes(task.status);
  const status = !active && unfinished ? 'interrupted' : task.status;
  const running = status === 'running';
  const stop = async () => {
    setPending(true); setError('');
    try { await actions?.stop(task.id); }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setPending(false); }
  };
  const elapsed = task.finishedAt && task.startedAt ? `${Math.max(0, (task.finishedAt - task.startedAt) / 1000).toFixed(1)} 秒` : '';
  return <div className={`subagent-task subagent-${status}`} data-subagent-id={task.id}>
    <div className="subagent-task-row">
      <details className="subagent-detail" onToggle={event => { if (event.currentTarget.open) setInspected(true); }}>
        <summary>
          {running ? <LoaderCircle size={15} className="spinning" aria-hidden="true" /> : status === 'complete' ? <Check size={15} aria-hidden="true" /> : status === 'error' ? <AlertCircle size={15} aria-hidden="true" /> : <Circle size={13} aria-hidden="true" />}
          <span className="subagent-title"><strong>{task.label || task.agent}</strong><span className="subagent-assignment">{task.task}</span></span>
          <span className="subagent-state">{labels[status]}</span><ChevronRight size={14} className="subagent-chevron" aria-hidden="true" />
        </summary>
        {inspected && <div className="subagent-body">
          <p className="subagent-full-task">{task.task}</p>
          <div className="subagent-meta"><span>{task.model}</span><span>推理 {task.thinkingLevel}</span>{elapsed && <span>{elapsed}</span>}</div>
          <div className="subagent-usage"><span>{num(task.turns)} 轮</span><span>输入 {num(task.usage.input)}</span><span>输出 {num(task.usage.output)}</span><span>缓存 {num(task.usage.cacheRead + task.usage.cacheWrite)}</span><span>${Number(task.usage.cost.total || 0).toFixed(4)}</span></div>
          {task.error && <p className="subagent-error">{task.error}</p>}
          {!!task.activity.length && <details className="subagent-activity"><summary>工具活动 · {task.activity.length}{task.activityTruncated ? '（最近记录）' : ''}</summary>
            {task.activity.map(item => <details key={item.id}><summary><code>{item.name}</code><span>{labels[item.status] || item.status}</span></summary><StreamText text={item.args} />{item.output && <StreamText text={item.output} />}</details>)}
          </details>}
          {task.thinking && <details className="subagent-thought"><summary>查看思考</summary><StreamText text={task.thinking} /></details>}
          {task.output ? <Markdown text={task.output} streaming={running} /> : <p className="subagent-empty">{running ? '等待子代理返回内容…' : status === 'queued' ? '等待可用执行位置。' : '此任务没有返回正文。'}</p>}
        </div>}
      </details>
      {actions && active && unfinished && <button className="subagent-stop" aria-label={`停止${task.label}子代理`} disabled={pending} onClick={() => void stop()}>{pending ? <LoaderCircle size={13} className="spinning" /> : <Square size={12} />}<span>停止</span></button>}
      {actions && !active && ['error', 'cancelled', 'skipped', 'interrupted'].includes(status) && <button className="subagent-stop" aria-label={`重新委派${task.label}子代理`} title="将任务填入输入框，确认后发送" onClick={() => actions.retry(task)}><RotateCcw size={13} /><span>重试</span></button>}
    </div>
    {error && <p className="subagent-error" role="alert">{error}</p>}
  </div>;
});

export function SubagentTool({ call, execution, active }: { call: JsonObject; execution?: ToolExecution; active: boolean }) {
  const result = execution?.result as { details?: unknown; content?: { type?: string; text?: string }[] } | undefined;
  const details = subagentDetails(result?.details);
  const completed = details?.tasks.filter(task => task.status === 'complete').length ?? 0;
  const failed = details?.tasks.filter(task => task.status === 'error').length ?? 0;
  return <section className="subagent-group" aria-label="子代理任务">
    <div className="subagent-heading"><GitFork size={16} aria-hidden="true" /><strong>子代理</strong><span>{details?.mode === 'chain' ? '顺序执行' : '并行协作'}</span>{details && <span className="subagent-count">{completed}/{details.tasks.length} 完成</span>}{failed > 0 && <span className="subagent-error">{failed} 失败</span>}</div>
    {details ? details.tasks.map(task => <Task key={task.id} task={task} active={active && execution?.status === 'running'} />)
      : <p className="subagent-empty">{execution?.status === 'error' ? result?.content?.filter(item => item.type === 'text').map(item => item.text).join('\n') || '子代理启动失败。' : active ? '正在准备子任务…' : '没有可恢复的子代理运行记录。'}</p>}
    {!details && <details className="raw-details"><summary>调用参数</summary><StreamText text={JSON.stringify(execution?.args ?? call.arguments ?? {}, null, 2)} /></details>}
  </section>;
}
