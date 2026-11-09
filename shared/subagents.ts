export interface SubagentActivity { id: string; name: string; status: string; args: string; output?: string }
export interface SubagentTask {
  id: string; agent: string; label: string; task: string; status: 'queued' | 'running' | 'complete' | 'error' | 'cancelled' | 'skipped';
  model: string; thinkingLevel: string; output: string; thinking: string; error?: string;
  startedAt?: number; finishedAt?: number; turns: number; activity: SubagentActivity[]; activityTruncated?: boolean;
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number; cost: { total: number } };
}
export interface SubagentDetails { kind: 'pi-web-subagents-v1'; toolCallId: string; mode: 'parallel' | 'chain'; tasks: SubagentTask[] }
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
export function subagentDetails(value: unknown): SubagentDetails | undefined {
  if (!object(value) || value.kind !== 'pi-web-subagents-v1' || !Array.isArray(value.tasks) || value.tasks.length > 8) return;
  if (!value.tasks.every(task => object(task) && typeof task.id === 'string' && typeof task.task === 'string'
    && typeof task.agent === 'string' && typeof task.output === 'string' && typeof task.thinking === 'string'
    && ['queued', 'running', 'complete', 'error', 'cancelled', 'skipped'].includes(String(task.status))
    && object(task.usage) && object(task.usage.cost) && Array.isArray(task.activity)
    && task.activity.every(item => object(item) && typeof item.id === 'string' && typeof item.name === 'string' && typeof item.args === 'string'))) return;
  return value as unknown as SubagentDetails;
}
