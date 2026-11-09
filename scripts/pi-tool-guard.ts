import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { shellTimeoutDefault } from '../shared/tool-timeout.ts';
import imageLimit from './pi-image-limit.ts';

/** Web-owned policy using Pi's documented mutable tool_call input. Native shell
 * execution owns the timer, process-group cancellation and error result. */
export default function toolGuard(pi: ExtensionAPI) {
  imageLimit(pi);
  const seconds = shellTimeoutDefault(process.env.PI_WEB_DEFAULT_SHELL_TIMEOUT_SECONDS);

  pi.on('tool_call', event => {
    if (seconds === undefined || !['bash', 'powershell'].includes(event.toolName)) return;
    const input = event.input as Record<string, unknown>;
    if (input.timeout === undefined) input.timeout = seconds;
  });

  pi.on('before_agent_start', event => ({
    systemPrompt: event.systemPrompt + '\n\n' + [
      ...(seconds === undefined ? [] : [
        `Web shell tools: calls without a timeout have a ${seconds}-second limit. Set an explicit timeout appropriate to each operation; long builds may use a longer timeout. On timeout, inspect the failure and correct the command before retrying.`,
      ]),
      'For browser/image verification scripts, bound asynchronous waits and handle both success and failure. Image loading needs onerror as well as onload, or decode() with a deadline. Playwright page.evaluate does not have an automatic timeout; bound the whole script and close the browser in finally.',
      'When serializing inline SVG as an image, validate it as XML first or use a screenshot. XML comments must not contain --; remove decorative separator comments from a clone before serialization. If the current model cannot read images, do not repeatedly attempt image inspection.',
    ].join('\n'),
  }));
}
