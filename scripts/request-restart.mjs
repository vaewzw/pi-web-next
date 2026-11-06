/** Request-only helper. Never wait for service shutdown inside a Pi tool call. */
const address = process.env.PI_WEB_RESTART_URL;
const token = process.env.PI_WEB_RESTART_TOKEN;
try {
  if (!address || !token) throw new Error('当前进程没有配置安全重启入口。请通过工作台请求重启，不要直接重启托管当前任务的服务。');
  const url = new URL(address);
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) || url.pathname !== '/api/restart') throw new Error('无效的本地重启入口。');
  const response = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Pi-Web-Restart-Token': token },
    body: '{}', signal: AbortSignal.timeout(10_000),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(typeof result.error === 'string' ? result.error : `重启请求失败（${response.status}）`);
  if (!result.supported || result.state === 'failed') throw new Error(result.error || '此服务未配置自动重启。');
  console.log('已请求重启。服务会等待所有会话完成并保存记录；请继续完成当前工作并输出最终总结，不要等待重启。');
} catch (error) {
  console.error(error instanceof Error ? error.message : '重启请求失败。');
  process.exitCode = 1;
}
