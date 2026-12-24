import assert from 'node:assert/strict';
import { test } from 'node:test';

import { splitLinks } from '../public/linkify.js';

test('splitLinks 拆分文本与链接并裁剪标点', () => {
  assert.deepEqual(splitLinks('访问 https://example.com/a?b=1。然后 http://x.cn，结束'), [
    { type: 'text', value: '访问 ' },
    { type: 'link', value: 'https://example.com/a?b=1' },
    { type: 'text', value: '。然后 ' },
    { type: 'link', value: 'http://x.cn' },
    { type: 'text', value: '，结束' },
  ]);
});

test('splitLinks 处理句尾标点与行首链接', () => {
  assert.deepEqual(splitLinks('https://example.com/x).\n下一行'), [
    { type: 'link', value: 'https://example.com/x' },
    { type: 'text', value: ').\n下一行' },
  ]);
});

test('splitLinks 保留成对括号并忽略无效裸协议', () => {
  assert.deepEqual(
    splitLinks('(参考 https://en.wikipedia.org/wiki/Rust_(programming_language)). 还有 https://...'),
    [
      { type: 'text', value: '(参考 ' },
      { type: 'link', value: 'https://en.wikipedia.org/wiki/Rust_(programming_language)' },
      { type: 'text', value: '). 还有 https://...' },
    ],
  );
});

test('splitLinks 无链接、空值与 null', () => {
  assert.deepEqual(splitLinks('普通文本'), [{ type: 'text', value: '普通文本' }]);
  assert.deepEqual(splitLinks(''), []);
  assert.deepEqual(splitLinks(null), []);
});
