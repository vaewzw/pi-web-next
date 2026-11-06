import assert from 'node:assert/strict';
import test from 'node:test';
import { messageUrl } from '../web/message-url.js';

test('URL messages preserve paths, ports, query strings and fragments', () => {
  assert.equal(messageUrl('  https://example.com/path?q=1#part  '), 'https://example.com/path?q=1#part');
  assert.equal(messageUrl('http://localhost:5951/test'), 'http://localhost:5951/test');
  assert.equal(messageUrl('www.example.com/a'), 'https://www.example.com/a');
  assert.equal(messageUrl('<https://example.com/a%20b>'), 'https://example.com/a%20b');
  assert.equal(messageUrl('HTTPS://EXAMPLE.COM'), 'https://example.com/');
});

test('ordinary messages, multiple addresses and executable/local schemes cannot become jump targets', () => {
  for (const value of ['', '普通消息', '访问 https://example.com', 'https://example.com https://other.test', '/relative/path', 'javascript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'file:///etc/passwd', 'https://', 'https://example.com/line\nbreak', 'https://example.com/\u0000bad']) {
    assert.equal(messageUrl(value), null, value);
  }
});
