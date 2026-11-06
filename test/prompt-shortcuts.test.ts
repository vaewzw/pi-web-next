import assert from 'node:assert/strict';
import test from 'node:test';
import { appendPromptShortcut, DEFAULT_PROMPTS, MAX_PROMPTS, MAX_PROMPT_CONTENT, MAX_PROMPT_TITLE, movePromptShortcut, parsePromptShortcuts, validatePromptShortcuts } from '../web/prompt-shortcuts.js';

const prompt = { id: 'custom', title: '中文提示词', content: '第一行\n\n```ts\nconst n = 1;\n```\n' };

test('prompt storage handles defaults, malformed JSON and intentionally empty lists', () => {
  assert.deepEqual(parsePromptShortcuts(null), DEFAULT_PROMPTS);
  assert.notEqual(parsePromptShortcuts(null), DEFAULT_PROMPTS);
  for (const raw of ['oops', '{}', 'null', 'true']) assert.deepEqual(parsePromptShortcuts(raw), DEFAULT_PROMPTS);
  assert.deepEqual(parsePromptShortcuts('[]'), []);
  assert.deepEqual(parsePromptShortcuts(JSON.stringify([prompt])), [prompt]);
});

test('prompt storage rejects unsafe shapes, duplicate IDs and invalid lengths without changing content', () => {
  const invalid = [null, 0, 'a', {}, { ...prompt, title: ' ' }, { ...prompt, content: '\n ' },
    { ...prompt, content: 'x'.repeat(MAX_PROMPT_CONTENT + 1) }, { ...prompt, title: 'x'.repeat(MAX_PROMPT_TITLE + 1) }, { ...prompt, id: 2 }];
  assert.deepEqual(parsePromptShortcuts(JSON.stringify([...invalid, prompt, { ...prompt, content: 'duplicate' }])), [prompt]);
  assert.equal(parsePromptShortcuts(JSON.stringify(Array.from({ length: MAX_PROMPTS + 5 }, (_, index) => ({ ...prompt, id: String(index) })))).length, MAX_PROMPTS);
  assert.deepEqual(parsePromptShortcuts(JSON.stringify([{ ...prompt, title: ' 名称 ' }])), [{ ...prompt, title: '名称' }]);
});

test('prompt validation covers blanks, limits and duplicate identity while allowing an empty list', () => {
  assert.equal(validatePromptShortcuts([]), '');
  assert.equal(validatePromptShortcuts([prompt]), '');
  assert.equal(validatePromptShortcuts([{ ...prompt, title: 'x'.repeat(MAX_PROMPT_TITLE), content: 'x'.repeat(MAX_PROMPT_CONTENT) }]), '');
  for (const items of [[{ ...prompt, title: ' ' }], [{ ...prompt, content: ' ' }], [{ ...prompt, id: '' }],
    [prompt, prompt], [{ ...prompt, title: 'x'.repeat(MAX_PROMPT_TITLE + 1) }], [{ ...prompt, content: 'x'.repeat(MAX_PROMPT_CONTENT + 1) }],
    Array.from({ length: MAX_PROMPTS + 1 }, (_, index) => ({ ...prompt, id: String(index) }))]) assert.ok(validatePromptShortcuts(items));
});

test('inserting a prompt preserves existing drafts and multiline snippet formatting', () => {
  assert.equal(appendPromptShortcut('', prompt.content), prompt.content);
  for (const draft of ['正在写的草稿', '草稿\n', '草稿\n\n', ' 草稿 \n\n\n']) {
    const result = appendPromptShortcut(draft, prompt.content);
    assert.ok(result.startsWith(draft));
    assert.ok(result.endsWith(prompt.content));
    assert.equal(result, draft + (draft.endsWith('\n\n') ? '' : draft.endsWith('\n') ? '\n' : '\n\n') + prompt.content);
  }
});

test('reordering prompts is immutable and leaves boundaries and unknown IDs unchanged', () => {
  const prompts = [...DEFAULT_PROMPTS];
  const next = movePromptShortcut(prompts, prompts[0].id, 1);
  assert.deepEqual(next.map(item => item.id), [prompts[1].id, prompts[0].id, prompts[2].id]);
  assert.equal(movePromptShortcut(prompts, prompts[0].id, -1), prompts);
  assert.equal(movePromptShortcut(prompts, prompts[2].id, 1), prompts);
  assert.equal(movePromptShortcut(prompts, 'absent', 1), prompts);
  assert.deepEqual(movePromptShortcut(next, prompts[0].id, -1), prompts);
  assert.deepEqual(prompts, DEFAULT_PROMPTS);
});
