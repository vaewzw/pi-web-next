import { createHash } from 'node:crypto';
import {
  formatDimensionNote, resizeImage,
  type ContextEvent, type ExtensionAPI,
} from '@earendil-works/pi-coding-agent';
type UserContent = Exclude<Extract<ContextEvent['messages'][number], { role: 'user' }>['content'], string>[number];
type ImageContent = Extract<UserContent, { type: 'image' }>;
type TextContent = Extract<UserContent, { type: 'text' }>;

// Confirmed by this endpoint's HTTP 400. Do not infer limits for other gateways.
export const LIMITED_IMAGE_PROVIDER = 'f26060bf64e80e975aeb90b65cda434b';
export const MAX_MODEL_IMAGE_BYTES = 1024 * 1024;
const MAX_CACHE_ENTRIES = 8;
const OMITTED_IMAGE: TextContent = {
  type: 'text',
  text: '[Image unavailable: this model limits each image to 1 MiB and automatic compression failed. The original is preserved in the session. Ask for a smaller image or read a smaller crop; do not infer its contents.]',
};
type Replacement = (ImageContent | TextContent)[];

/** Request-only transformation: uploads, restored history, and tool results all
 * pass through context. Cache hashes rather than retaining multi-MiB originals. */
export function createImageLimiter(compress: typeof resizeImage = resizeImage) {
  const cache = new Map<string, Replacement>();
  return async (messages: ContextEvent['messages'], signal?: AbortSignal) => {
    let omitted = 0;
    for (const message of messages) {
      if (!('content' in message) || !Array.isArray(message.content) || message.role === 'assistant') continue;
      const content: Replacement = [];
      for (const block of message.content) {
        signal?.throwIfAborted();
        if (block.type !== 'image' || Buffer.byteLength(block.data, 'base64') <= MAX_MODEL_IMAGE_BYTES) {
          content.push(block);
          continue;
        }
        const key = createHash('sha256').update(block.mimeType).update('\0').update(block.data).digest('hex');
        let replacement = cache.get(key);
        if (!replacement) {
          let result = null;
          try {
            // Pi's maxBytes counts BASE64 bytes. Keeping that below 1 MiB also
            // satisfies gateways that count decoded bytes, with some headroom.
            result = await compress(Buffer.from(block.data, 'base64'), block.mimeType, {
              maxBytes: MAX_MODEL_IMAGE_BYTES, maxWidth: 2000, maxHeight: 2000,
            });
          } catch { /* Never re-send an oversized image when decoding fails. */ }
          signal?.throwIfAborted();
          if (result && result.data.length <= MAX_MODEL_IMAGE_BYTES &&
              Buffer.byteLength(result.data, 'base64') <= MAX_MODEL_IMAGE_BYTES) {
            replacement = [{ ...block, data: result.data, mimeType: result.mimeType }];
            if (result.width !== result.originalWidth || result.height !== result.originalHeight) {
              const note = formatDimensionNote(result);
              if (note) replacement.push({ type: 'text', text: note });
            }
            if (cache.size >= MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value!);
            cache.set(key, replacement);
          } else {
            // Failures are not cached so a transient decoder failure can recover.
            replacement = [OMITTED_IMAGE];
          }
        } else {
          cache.delete(key);
          cache.set(key, replacement);
        }
        if (replacement[0] === OMITTED_IMAGE) omitted++;
        content.push(...replacement.map(part => ({ ...part })));
      }
      message.content = content;
    }
    return { messages, omitted };
  };
}

export default function imageLimit(pi: ExtensionAPI) {
  const limitImages = createImageLimiter();
  pi.on('context', async (event, ctx) => {
    if (ctx.model?.provider !== LIMITED_IMAGE_PROVIDER || ctx.model.id !== 'gpt-6-astra' ||
        !ctx.model.input.includes('image')) return;
    // Pi provides a deep copy here: persistent session images stay intact.
    const result = await limitImages(event.messages, ctx.signal);
    if (result.omitted) {
      ctx.ui.notify(`${result.omitted} 张图片无法压缩到模型的 1 MiB 限制，已在本次请求中标明无法读取；原图仍保留在会话中。`, 'warning');
    }
    return { messages: result.messages };
  });
}
