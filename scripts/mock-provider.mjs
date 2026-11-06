/** Deterministic, loopback-only model fixture. pi still owns its real tools and RPC.
 * Standalone: node scripts/mock-provider.mjs [--port 0] [--delay 35]
 * The printed agentDir/cwd are temporary; never replace ~/.pi configuration.
 */
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const FIXTURE_PROVIDER = 'pi-web-fixture';
export const FIXTURE_MODEL = 'fixture-reasoning';
export const FIXTURE_TEXT = 'PI_WEB_FIXTURE_READ_OK';
export const FIXTURE_ANSWER = '已通过原生 pi 读取工作区文件';
const pause = (ms) => new Promise((resolvePause) => setTimeout(resolvePause, ms));
const contentText = (content) => typeof content === 'string' ? content : Array.isArray(content)
  ? content.map((part) => part.text ?? '').join('') : '';

export async function startMockProvider({ port = 0, delay = 35 } = {}) {
  const requests = [];
  const server = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, requests: requests.length }));
      return;
    }
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404).end();
      return;
    }
    try {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 4 * 1024 * 1024) throw new Error('Fixture request too large');
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (![FIXTURE_MODEL, 'fixture-fast'].includes(body.model)) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Only local fixture models are supported.' } }));
        return;
      }
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const lastUser = messages.findLastIndex((message) => message.role === 'user');
      const prompt = contentText(messages[lastUser]?.content);
      const slow = /slow|慢速/i.test(prompt);
      const results = messages.slice(lastUser + 1).filter((message) => message.role === 'tool');
      const entry = {
        model: body.model, reasoningEffort: body.reasoning_effort,
        prompt, toolResults: results.map((message) => contentText(message.content)),
        tools: (body.tools ?? []).map((tool) => tool.function?.name ?? tool.name),
        phase: results.length ? 'answer' : 'tool', completed: false,
      };
      requests.push(entry);
      if (prompt.includes('[provider-error]')) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: '本地验收：供应商错误 fixture-provider-error', type: 'invalid_request_error' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      const id = 'chatcmpl-fixture-' + requests.length;
      const chunk = (delta, finishReason = null) => {
        if (res.destroyed || res.writableEnded) return;
        res.write('data: ' + JSON.stringify({ id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: body.model, choices: [{ index: 0, delta, finish_reason: finishReason }] }) + '\n\n');
      };
      const words = async (field, value, tokenDelay = delay) => {
        for (const part of value.match(/.{1,9}/gs) ?? []) {
          if (res.destroyed) return;
          chunk({ [field]: part });
          await pause(tokenDelay);
        }
      };
      chunk({ role: 'assistant', content: '' });
      if (!results.length) {
        if (body.model === FIXTURE_MODEL && body.reasoning_effort) {
          const thinking = '先检查工作区中的 FIXTURE.md，再沿用 pi 原生工具调用和会话持久化。所有模型响应来自本地测试服务。';
          await words('reasoning_content', slow ? thinking.repeat(6) : thinking, slow ? 120 : delay);
        }
        if (res.destroyed) return;
        const restart = prompt.includes('[restart-helper]');
        const tool = restart || prompt.includes('[bash]') ? 'bash' : 'read';
        const args = tool === 'bash' ? { command: restart ? 'node "$PI_WEB_RESTART_HELPER"' : "printf 'PI_WEB_FIXTURE_BASH_OK\\n'" } : { path: 'FIXTURE.md' };
        chunk({ tool_calls: [{ index: 0, id: 'call_fixture_' + requests.length, type: 'function', function: { name: tool, arguments: '' } }] });
        for (const part of JSON.stringify(args).match(/.{1,8}/gs) ?? []) {
          if (res.destroyed) return;
          chunk({ tool_calls: [{ index: 0, function: { arguments: part } }] });
          await pause(delay);
        }
        chunk({}, 'tool_calls');
      } else {
        const confirmed = results.some((result) => contentText(result.content).includes(FIXTURE_TEXT));
        const bashConfirmed = results.some((result) => contentText(result.content).includes('PI_WEB_FIXTURE_BASH_OK'));
        const restartConfirmed = prompt.includes('[restart-helper]') && results.some(result => contentText(result.content).includes('已请求重启'));
        // Keep the model active longer than the restart idle grace period.
        if (restartConfirmed) await pause(2200);
        const answer = restartConfirmed ? 'PI_WEB_RESTART_FINAL_SAVED：修改与检查已经完成，已请求安全重启。'
          : confirmed
          ? `${FIXTURE_ANSWER}，内容标记为 \`${FIXTURE_TEXT}\`。\n\n会话、模型与工具结果均由 pi 原生链路保存，可以继续对话。\n\n- 原生 read：通过\n- 上下文恢复：待浏览器验证\n- SDK：无需修改`
          : bashConfirmed ? '原生 bash 已执行，输出 `PI_WEB_FIXTURE_BASH_OK`。'
            : '原生工具已返回，但未找到测试文件标记。请检查隔离工作区。';
        await words('content', slow ? `${answer}\n\n${'慢速输出用于验证滚动位置、选区与断线恢复。每一段仍经过 pi 的原生流式协议。\n\n'.repeat(18)}` : answer, slow ? 70 : delay);
        chunk({}, 'stop');
      }
      if (!res.destroyed) {
        res.write('data: ' + JSON.stringify({ id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: body.model, choices: [], usage: { prompt_tokens: 120, completion_tokens: 80, total_tokens: 200 } }) + '\n\n');
        res.end('data: [DONE]\n\n');
        entry.completed = true;
      }
    } catch (error) {
      if (!res.headersSent) res.writeHead(400, { 'content-type': 'application/json' });
      if (!res.destroyed) res.end(JSON.stringify({ error: { message: String(error.message) } }));
    }
  });
  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolveListen);
  });
  const address = server.address();
  return {
    origin: `http://127.0.0.1:${address.port}`,
    baseUrl: `http://127.0.0.1:${address.port}/v1`, requests,
    close: () => new Promise((done) => { server.closeAllConnections(); server.close(done); }),
  };
}

export async function createFixtureEnvironment(baseUrl) {
  const root = await mkdtemp(join(tmpdir(), 'pi-web-browser-'));
  const agentDir = join(root, 'agent');
  const cwd = join(root, 'workspace');
  await Promise.all([mkdir(agentDir), mkdir(cwd)]);
  const extensionDir = join(agentDir, 'extensions');
  await mkdir(extensionDir);
  await writeFile(join(extensionDir, 'fixture-dialog.ts'), `export default function (pi) {
  pi.registerCommand('fixture-dialog', {
    description: 'Local browser fixture: four native extension dialogs',
    handler: async (_args, ctx) => {
      const choice = await ctx.ui.select('验收：选择', ['继续验收', '取消验收']);
      if (choice !== '继续验收') return;
      const confirmed = await ctx.ui.confirm('验收：确认', '是否继续本地扩展对话验收？');
      if (!confirmed) return;
      const input = await ctx.ui.input('验收：输入', '输入 fixture-input');
      if (input === undefined) return;
      const editor = await ctx.ui.editor('验收：编辑', 'fixture-prefill');
      if (editor === undefined) return;
      ctx.ui.notify('FIXTURE_DIALOGS_OK ' + JSON.stringify({ choice, confirmed, input, editor }), 'info');
    }
  });
}
`);
  await writeFile(join(cwd, 'FIXTURE.md'), `# Native pi browser fixture\n\n${FIXTURE_TEXT}\n\nThis file is read by pi's real read tool.\n`);
  await writeFile(join(agentDir, 'models.json'), JSON.stringify({ providers: { [FIXTURE_PROVIDER]: {
    baseUrl, api: 'openai-completions', apiKey: 'fixture-only-no-real-credential',
    compat: { supportsDeveloperRole: false, supportsStore: false, supportsReasoningEffort: true },
    models: [
      { id: FIXTURE_MODEL, name: '本地验收 · 思考模型', reasoning: true, contextWindow: 128000, maxTokens: 8192 },
      { id: 'fixture-fast', name: '本地验收 · 快速模型', reasoning: false, contextWindow: 128000, maxTokens: 8192 },
    ],
  } } }, null, 2));
  await writeFile(join(agentDir, 'auth.json'), JSON.stringify({ [FIXTURE_PROVIDER]: { type: 'api_key', key: 'fixture-only-no-real-credential' } }, null, 2), { mode: 0o600 });
  await writeFile(join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider: FIXTURE_PROVIDER, defaultModel: FIXTURE_MODEL, defaultThinkingLevel: 'high', compaction: { enabled: false }, retry: { enabled: false } }, null, 2));
  return { root, agentDir, cwd, cleanup: () => rm(root, { recursive: true, force: true }) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const option = (name, fallback) => { const i = process.argv.indexOf(name); return i < 0 ? fallback : Number(process.argv[i + 1]); };
  const provider = await startMockProvider({ port: option('--port', 0), delay: option('--delay', 35) });
  const fixture = await createFixtureEnvironment(provider.baseUrl);
  console.log(JSON.stringify({ ...fixture, cleanup: undefined, baseUrl: provider.baseUrl, provider: FIXTURE_PROVIDER, model: FIXTURE_MODEL, instruction: 'Start pi-web with PI_CODING_AGENT_DIR=agentDir and cwd=the printed workspace. Stop with Ctrl+C.' }, null, 2));
  const stop = async () => { await provider.close(); await fixture.cleanup(); process.exit(0); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
}
