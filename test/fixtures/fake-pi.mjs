import { createReadStream, writeSync } from 'node:fs';

// Use descriptor I/O so this fixture also runs where Node's socket-backed
// process.stdin/stdout wrappers are unavailable in the execution sandbox.
const input = createReadStream('', { fd: 0, autoClose: false });
const output = (text) => writeSync(1, text);

let buffer = '';
const reply = (command, data = {}, extra = {}) => {
  output(JSON.stringify({ type: 'response', command: command.type, id: command.id, success: true, data, ...extra }) + '\n');
};
input.setEncoding('utf8');
input.on('data', (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    const command = JSON.parse(line);
    if (command.type === 'get_state') {
      reply(command, { cwd: process.cwd(), args: process.argv.slice(2), agentDir: process.env.PI_CODING_AGENT_DIR, isStreaming: false });
    } else if (command.type === 'test_emit') {
      const value = '中文\u2028still one string\u2029🙂';
      const bytes = Buffer.from(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: value } }) + '\r\n');
      const split = bytes.indexOf(Buffer.from('中')) + 1;
      writeSync(1, bytes.subarray(0, split));
      setTimeout(() => { writeSync(1, bytes.subarray(split)); reply(command); }, 5);
    } else if (command.type === 'test_order') {
      output([
        JSON.stringify({ type: 'message_start', message: { role: 'assistant', content: [] } }),
        JSON.stringify({ type: 'response', command: command.type, id: command.id, success: true, data: { messages: [] } }),
        JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'after snapshot' } }),
      ].join('\n') + '\n');
    } else if (command.type === 'test_failure') {
      reply(command, undefined, { success: false, error: 'Native failure' });
    } else if (command.type === 'test_exit') {
      output(JSON.stringify({ type: 'agent_settled' }) + '\n');
      process.exit(17);
    } else if (command.type === 'test_never' || command.type === 'get_session_stats') {
      // Intentionally no response.
    } else if (command.type === 'extension_ui_response') {
      output(JSON.stringify({ type: 'test_ui_received', response: command }) + '\n');
    } else if (command.type === 'test_noise') {
      output('private extension debug text\n');
      writeSync(2, 'private stderr diagnostics');
      reply(command);
    } else {
      setTimeout(() => reply(command, { value: command.value }), command.delay ?? 60);
    }
  }
});
