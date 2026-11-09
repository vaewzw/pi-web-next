import assert from 'node:assert/strict';
import test from 'node:test';
import { resizeImage, type ContextEvent, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import imageLimit, { createImageLimiter, LIMITED_IMAGE_PROVIDER, MAX_MODEL_IMAGE_BYTES } from '../scripts/pi-image-limit.ts';
import { noisePng } from './helpers/noise-image.ts';

const image = (bytes: Buffer) => ({ type: 'image' as const, data: bytes.toString('base64'), mimeType: 'image/png' });
const user = (bytes: Buffer): ContextEvent['messages'] => [{ role: 'user', content: [image(bytes)], timestamp: 1 }];

test('large real images in uploads and tool history fit the limit without mutating the stored context', { timeout: 30000 }, async () => {
  const bytes = noisePng();
  assert.ok(bytes.length > 3 * MAX_MODEL_IMAGE_BYTES);
  const stored: ContextEvent['messages'] = [
    ...user(bytes),
    { role: 'toolResult', toolCallId: 'read-1', toolName: 'read', content: [image(bytes)], isError: false, timestamp: 2 },
  ];
  let compressions = 0;
  const limiter = createImageLimiter(async (...args) => { compressions++; return resizeImage(...args); });
  const result = await limiter(structuredClone(stored));
  assert.equal(result.omitted, 0);
  assert.equal(compressions, 1, 'same image in history should reuse compressed bytes');
  for (const message of result.messages) {
    assert.ok('content' in message && Array.isArray(message.content));
    const block = message.content.find(part => part.type === 'image');
    assert.ok(block?.type === 'image');
    assert.ok(block.data.length <= MAX_MODEL_IMAGE_BYTES);
    assert.ok(Buffer.byteLength(block.data, 'base64') <= MAX_MODEL_IMAGE_BYTES);
    // Decode the output again, verifying that the result is a valid image.
    assert.ok(await resizeImage(Buffer.from(block.data, 'base64'), block.mimeType));
  }
  assert.deepEqual(stored[0], user(bytes)[0]);
  await limiter(structuredClone(stored));
  assert.equal(compressions, 1);
});

test('small and exact-boundary images pass unchanged; text and tool arguments are untouched', async () => {
  const limiter = createImageLimiter(async () => { throw new Error('must not compress'); });
  const messages: ContextEvent['messages'] = [
    { role: 'user', content: 'hello', timestamp: 1 },
    ...user(Buffer.alloc(MAX_MODEL_IMAGE_BYTES)),
  ];
  const original = structuredClone(messages);
  assert.deepEqual((await limiter(messages)).messages, original);
});

test('invalid, failed and still oversized compression is explicit and never resends the offending image', async () => {
  for (const compress of [
    async () => null,
    async () => { throw new Error('decoder failed'); },
    async () => ({ data: 'a'.repeat(MAX_MODEL_IMAGE_BYTES + 1), mimeType: 'image/png', width: 1, height: 1, originalWidth: 1, originalHeight: 1, wasResized: false }),
  ]) {
    const result = await createImageLimiter(compress)(user(Buffer.alloc(MAX_MODEL_IMAGE_BYTES + 1)));
    assert.equal(result.omitted, 1);
    assert.match(JSON.stringify(result.messages), /Image unavailable/);
    assert.ok(!JSON.stringify(result.messages).includes('"type":"image"'));
  }
});

test('resized images carry coordinate mapping and cancellation interrupts processing', async () => {
  const limiter = createImageLimiter(async () => ({ data: 'YWJj', mimeType: 'image/jpeg', width: 100, height: 50, originalWidth: 200, originalHeight: 100, wasResized: true }));
  const result = await limiter(user(Buffer.alloc(MAX_MODEL_IMAGE_BYTES + 1)));
  assert.match(JSON.stringify(result.messages), /Multiply coordinates by 2.00/);
  await assert.rejects(limiter(user(Buffer.alloc(10)), AbortSignal.abort()), /abort/i);
});

test('extension policy only applies to the confirmed provider and model', async () => {
  let handler: any;
  imageLimit({ on: (_event: string, callback: unknown) => { handler = callback; } } as unknown as ExtensionAPI);
  const event = { messages: user(Buffer.alloc(MAX_MODEL_IMAGE_BYTES + 1)) };
  for (const model of [
    undefined,
    { provider: 'another-provider', id: 'gpt-6-astra', input: ['text', 'image'] },
    { provider: LIMITED_IMAGE_PROVIDER, id: 'another-model', input: ['text', 'image'] },
    { provider: LIMITED_IMAGE_PROVIDER, id: 'gpt-6-astra', input: ['text'] },
  ]) assert.equal(await handler(event, { model }), undefined);
  const notices: string[] = [];
  const result = await handler(event, { model: { provider: LIMITED_IMAGE_PROVIDER, id: 'gpt-6-astra', input: ['text', 'image'] }, ui: { notify: (text: string) => notices.push(text) } });
  assert.match(JSON.stringify(result), /Image unavailable/);
  assert.equal(notices.length, 1);
});
