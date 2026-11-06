import assert from 'node:assert/strict';
import test from 'node:test';
import { marked } from 'marked';
import { createMarkdownBlocks } from '../web/markdown-blocks.js';
import { CachedMarkdownLexer } from '../web/markdown-lexer.js';

test('shared inline cache preserves canonical tokens across HTML contexts, references and rewrites', () => {
  const snippets = ['plain &amp; **bold**', '[ref][x]', '[link](https://example.com)', 'https://example.com',
    '`code` *nested **strong***', '~~gone~~ 🚀 中文', '<a href="/">https://example.com</a>',
    '<code>raw & text</code>', '![alt](image.png)', '[outer **bold**](target)', '\\*literal\\*'];
  for (let round = 0; round < 3; round++) for (const snippet of snippets) {
    for (const text of [snippet, `${snippet}\n\n${snippet}`, `> ${snippet}\n\n- ${snippet}\n`,
      `${snippet}\n\n[x]: https://one.example`, `${snippet}\n\n[x]: https://two.example`,
      `<a>\n\n${snippet}\n\n</a>`, `<pre>\n\n${snippet}\n\n</pre>`]) {
      assert.deepEqual(new CachedMarkdownLexer().lex(text), marked.lexer(text), text);
    }
  }
});

test('loose task list rendering cannot mutate cached text used by other messages', () => {
  const samples = ['- [ ] shared & text\n\n- [x] shared & text\n', 'shared & text',
    '- [x] shared & text\n\n  another paragraph\n', '> shared & text'];
  for (let round = 0; round < 4; round++) for (const text of samples) {
    assert.equal(createMarkdownBlocks().update(text).blocks.map(block => block.html).join(''), marked.parse(text));
  }
});

test('incremental blocks preserve Marked semantics for incomplete and rewritten Markdown', () => {
  const fixtures = [
    '# Heading\n\nA **bold** paragraph with [a link](https://example.com).\n\nSecond paragraph.',
    'Heading\n=======\n\n- first\n- second\n\n  another paragraph\n\n> quote\n> continued\n',
    '| A | B |\n|---|---|\n| one | two |\n\n```js\nconst html = "<div>";\n```\n',
    '[late][ref]\n\nAn earlier paragraph.\n\n[ref]: https://example.com "title"\n',
    '<details><summary>Details</summary>\n\n**inside**\n\n</details>\n',
    'A <span>raw\n\nHTML</span> boundary.\n\n<img src=x onerror=alert(1)>\n',
    '1. one\n2. two\n\n    nested\n\n- [ ] task\n- [x] finished\n',
    '\\*escaped*\n\n---\n\n    indented\n    code\n\n<https://example.com>\n',
  ];
  const renderer = createMarkdownBlocks();
  for (const fixture of fixtures) {
    for (let length = 0; length <= fixture.length; length++) {
      const text = fixture.slice(0, length);
      assert.equal(renderer.update(text).blocks.map(block => block.html).join(''), marked.parse(text, { async: false, breaks: false }),
        'prefix length ' + length + ' of ' + JSON.stringify(fixture));
    }
    const shortened = fixture.slice(0, Math.floor(fixture.length / 2));
    assert.equal(renderer.update(shortened).blocks.map(block => block.html).join(''), marked.parse(shortened, { async: false, breaks: false }));
  }
});

test('unchanged blocks are reused and late definitions invalidate earlier reference links', () => {
  const renderer = createMarkdownBlocks();
  const first = renderer.update('First paragraph.\n\nChanging');
  const next = renderer.update('First paragraph.\n\nChanging tail');
  assert.equal(next.blocks[0], first.blocks[0]);
  assert.notEqual(next.blocks[1], first.blocks[1]);
  const reference = renderer.update('[named][ref]\n\nTail.');
  const resolved = renderer.update('[named][ref]\n\nTail.\n\n[ref]: https://example.com');
  assert.notEqual(reference.blocks[0], resolved.blocks[0]);
  assert.match(resolved.blocks[0].html, /href="https:\/\/example.com"/);
});

test('streaming appends re-lex only the tail yet match a full parse at every length', () => {
  const reply = [
    '# 方案\n\n先说结论：**可以**。\n\n',
    '1. 第一步\n2. 第二步\n\n   继续说明\n\n3. 第三步\n\n',
    'Setext 标题\n---\n\n| 列 | 值 |\n|---|---|\n| a | 1 |\n\n',
    '```ts\nconst x = 1;\n\n\nconsole.log(x);\n```\n\n',
    '- [ ] 待办\n\n- [x] 完成\n\n  补充段落\n\n',
    '> 引用\n延续\n\n    缩进代码\n\n',
    '最后一段 [链接](https://example.com)。\n\n---\n',
    '<div>raw</div>\n\n回到 Markdown：- [ ] x\n\n- [ ] 又一个任务\n\n  松散\n\n',
    '[late]: https://example.com\n\n结尾 [late]\n',
  ].join('');
  for (const step of [1, 7]) {
    const renderer = createMarkdownBlocks();
    for (let length = 0; length <= reply.length; length += step) {
      const text = reply.slice(0, length);
      assert.equal(renderer.update(text).blocks.map(block => block.html).join(''), marked.parse(text, { async: false, breaks: false }),
        `step ${step}, prefix length ${length}`);
    }
  }
});
