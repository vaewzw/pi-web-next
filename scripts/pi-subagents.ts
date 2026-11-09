import { randomUUID } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { Type } from 'typebox';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { AgentSlots, addUsage, emptyUsage, runChild } from './subagent-runner.mjs';

const roles = {
  scout: { label: '调查', tools: ['read', 'grep', 'find', 'ls'], prompt: 'Investigate the assigned question. Read files and report concrete evidence with paths. Do not modify files.' },
  reviewer: { label: '审查', tools: ['read', 'grep', 'find', 'ls'], prompt: 'Review the assigned code for correctness, regressions and missing validation. Report actionable findings with paths. Do not modify files.' },
  worker: { label: '执行', tools: ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'], prompt: 'Complete only your assigned task, make focused changes and validate them. Other agents share this directory. Do not overwrite others\' work. Report changed files, validation and unresolved issues.' },
};
const taskSchema = Type.Object({
  agent: Type.String({ enum: ['scout', 'reviewer', 'worker'], description: 'scout/reviewer inspect files; worker can edit and run commands.' }),
  task: Type.String({ minLength: 1, maxLength: 16000, description: 'Self-contained assignment, including necessary context and file ownership. In chain mode {previous} is replaced with the previous result.' }),
});

/** Web-owned extension: structured native tool results are also the durable UI record. */
export default function subagents(pi: ExtensionAPI) {
  // Child processes cannot recursively register this dispatcher.
  if (process.env.PI_WEB_SUBAGENT === '1') return;
  const slots = new AgentSlots(4);
  const jobs = new Map<string, AbortController>();
  const processes = new Set<any>();
  const stopAll = () => { for (const job of jobs.values()) job.abort(); };
  // Abrupt parent exit must not leave separately grouped child Pi processes alive.
  const emergencyCleanup = () => {
    for (const child of processes) if (child.pid) {
      try { if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); } catch { /* exited */ }
    }
  };
  pi.on('session_start', () => { process.on('exit', emergencyCleanup); });
  pi.on('session_shutdown', async () => {
    stopAll();
    let deadline: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all([...processes].map(child => new Promise<void>(resolve => child.once('close', resolve)))),
      new Promise<void>(resolve => { deadline = setTimeout(resolve, 2500); }),
    ]);
    clearTimeout(deadline);
    emergencyCleanup(); process.off('exit', emergencyCleanup);
  });
  pi.registerCommand('subagents', {
    description: '使用子代理：调查、审查或分工执行',
    handler: async (_args, ctx) => {
      ctx.ui.setEditorText('请使用子代理并行完成以下任务，再汇总结果：\n1. 调查：\n2. 审查：');
      ctx.ui.notify('每批最多 8 个任务、同时执行 4 个；默认继承当前模型，子代理用量会计入会话。', 'info');
    },
  });
  pi.registerCommand('web-subagent-stop', {
    description: '停止指定的子代理任务',
    handler: async (id) => {
      const controller = jobs.get(id.trim());
      if (!controller) throw new Error('子代理已结束或不属于当前会话。');
      controller.abort();
    },
  });
  pi.on('tool_result', event => {
    if (event.toolName === 'subagent' && (event.details as any)?.kind === 'pi-web-subagents-v1') {
      return { isError: (event.details as any).tasks.some((task: any) => task.status !== 'complete') };
    }
  });
  pi.registerTool({
    name: 'subagent', label: '子代理',
    description: 'Delegate self-contained tasks to isolated Pi agents. Supply 1–8 tasks, executed in parallel (4 at a time per parent) or as a chain. Agents inherit the current provider/model/thinking and project rules, but not conversation history. scout/reviewer only have read/search tools; worker can edit/run commands. All agents share the project directory. Results include up to 24,000 characters per agent; combined model-visible text is capped at 48,000 characters. Child agents cannot delegate further.',
    promptSnippet: 'Delegate independent investigations, reviews or scoped implementation tasks to child agents',
    promptGuidelines: [
      'Use subagent for independent work when it helps the task or when the user requests agents. Give each subagent the necessary context, constraints and expected output; it does not see the parent conversation.',
      'When using subagent in parallel, assign non-overlapping file ownership to workers and do not edit their files concurrently. Inspect and validate their findings before presenting the combined result.',
      'Do not automatically retry a subagent cancelled by the user. Subagent token usage is additional model work.',
    ],
    parameters: Type.Object({ tasks: Type.Array(taskSchema, { minItems: 1, maxItems: 8 }), mode: Type.Optional(Type.String({ enum: ['parallel', 'chain'], default: 'parallel' })) }),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      if (!ctx.model) throw new Error('请先选择可用模型。');
      const cli = process.env.PI_WEB_SUBAGENT_CLI || process.argv[1];
      const scripts = process.env.PI_WEB_SCRIPTS_DIR;
      if (!cli || !scripts) throw new Error('子代理启动配置缺失，请重新打开会话。');
      const parentTools = new Set(pi.getActiveTools());
      // Search/list tools add no capability beyond an already available shell.
      if (parentTools.has('bash')) for (const tool of ['grep', 'find', 'ls']) parentTools.add(tool);
      const model = ctx.model;
      const thinkingLevel = pi.getThinkingLevel();
      const parentPrompt = ctx.getSystemPrompt();
      const trusted = ctx.isProjectTrusted();
      const mode = params.mode ?? 'parallel';
      const controllers = params.tasks.map(() => new AbortController());
      const tasks = params.tasks.map((task, i) => ({
        id: randomUUID(), agent: task.agent, label: roles[task.agent as keyof typeof roles].label,
        task: task.task, status: 'queued', model: `${model.provider}/${model.id}`, thinkingLevel,
        output: '', thinking: '', activity: [], turns: 0, usage: emptyUsage(),
      } as any));
      const details = () => ({ kind: 'pi-web-subagents-v1', toolCallId, mode, tasks });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const emit = () => { timer = undefined; onUpdate?.({ content: [{ type: 'text', text: tasks.map(t => `${t.agent}: ${t.status}`).join('\n') }], details: JSON.parse(JSON.stringify(details())) }); };
      const update = () => { if (!timer) timer = setTimeout(emit, 100); };
      const abort = () => controllers.forEach(controller => controller.abort());
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
      tasks.forEach((task, i) => jobs.set(task.id, controllers[i]));
      emit();
      const run = async (i: number, previous = '') => {
        const task = tasks[i], controller = controllers[i];
        if (!await slots.acquire(controller.signal)) { task.status = 'cancelled'; task.finishedAt = Date.now(); update(); return; }
        let promptDirectory: string | undefined;
        try {
          const role = roles[task.agent as keyof typeof roles];
          const tools = role.tools.filter(tool => parentTools.has(tool));
          // File input avoids the OS per-argument limit for large project rules.
          promptDirectory = await mkdtemp(path.join(os.tmpdir(), 'pi-child-prompt-'));
          const promptFile = path.join(promptDirectory, 'instructions.md');
          await writeFile(promptFile, `${parentPrompt}\n\nYou are a delegated ${task.agent} subagent. Follow the parent project rules above. ${role.prompt}\nYou have an isolated conversation and must not spawn additional agents or restart the web service. Return your result to the parent.`, { mode: 0o600 });
          const args = ['--mode', 'rpc', '--no-session', '--no-extensions', trusted ? '--approve' : '--no-approve',
            '--provider', model.provider, '--model', model.id, '--thinking', thinkingLevel,
            ...(tools.length ? ['--tools', tools.join(',')] : ['--no-builtin-tools']),
            '--extension', path.join(scripts, 'pi-tool-guard.ts'), '--extension', path.join(scripts, 'pi-models-watch.mjs'),
            '--append-system-prompt', promptFile,
          ];
          const env = { ...process.env, PI_WEB_SUBAGENT: '1' };
          // A child must not request a service restart or inherit the parent's session identity.
          for (const key of Object.keys(env)) if (key.startsWith('PI_WEB_RESTART') || ['PI_SESSION_ID', 'PI_SESSION_FILE', 'PI_PROVIDER', 'PI_MODEL', 'PI_REASONING_LEVEL', 'PI_WEB_HTTP_DIAGNOSTICS', 'PI_WEB_TOKEN'].includes(key)) delete env[key];
          await runChild({ cli, args, cwd: ctx.cwd, env, task: mode === 'chain' ? task.task.replaceAll('{previous}', previous) : task.task,
            result: task, signal: controller.signal, update, onProcess: (child: any) => { processes.add(child); child.once('close', () => processes.delete(child)); } });
        } catch (error) { task.status = controller.signal.aborted ? 'cancelled' : 'error'; task.error = String(error); task.finishedAt = Date.now(); }
        finally {
          slots.release(); jobs.delete(task.id); update();
          if (promptDirectory) await rm(promptDirectory, { recursive: true, force: true }).catch(() => {});
        }
      };
      try {
        if (mode === 'chain') {
          for (let i = 0; i < tasks.length; i++) {
            await run(i, i ? tasks[i - 1].output : '');
            if (tasks[i].status !== 'complete') {
              for (const later of tasks.slice(i + 1)) { later.status = signal?.aborted ? 'cancelled' : 'skipped'; later.finishedAt = Date.now(); }
              break;
            }
          }
        } else await Promise.all(tasks.map((_, i) => run(i)));
      } finally {
        clearTimeout(timer); signal?.removeEventListener('abort', abort);
        tasks.forEach(task => jobs.delete(task.id)); emit();
      }
      const usage = emptyUsage(); tasks.forEach(task => addUsage(usage, task.usage));
      const text = tasks.map(task => `### ${task.agent}: ${task.status}\n${task.error || task.output || '(无输出)'}`).join('\n\n');
      return { content: [{ type: 'text', text: text.length > 48000 ? text.slice(0, 48000) + '\n[汇总已截断；各任务结果见工具详情]' : text }], details: details(), usage };
    },
  });
}
