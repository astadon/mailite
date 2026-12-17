import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  applyContact,
  formatContact,
  matchContacts,
  mergeContacts,
  parseContact,
  parseRecipientText,
  splitRecipientInput,
  validateRecipients,
} from '../public/contacts.js';

test('parseContact 解析姓名与邮箱', () => {
  assert.deepEqual(parseContact('张三 <zhang@example.com>'), {
    name: '张三',
    address: 'zhang@example.com',
  });
  assert.deepEqual(parseContact('li@example.com'), { name: '', address: 'li@example.com' });
  assert.deepEqual(parseContact({ name: '王五', address: 'wang@example.com' }), {
    name: '王五',
    address: 'wang@example.com',
  });
});

test('parseContact 处理带引号的姓名与非法输入', () => {
  assert.deepEqual(parseContact('"Doe, John" <john@example.com>'), {
    name: 'Doe, John',
    address: 'john@example.com',
  });
  assert.equal(parseContact(''), null);
  assert.equal(parseContact('没有邮箱'), null);
  assert.equal(parseContact('a@b.com 多余人'), null);
  assert.equal(parseContact('<bad>'), null);
});

test('parseRecipientText 支持多种分隔符并按邮箱去重', () => {
  const result = parseRecipientText(
    '张三 <zhang@example.com>，li@example.com; ZHANG@example.com\n王五 <wang@example.com>',
  );
  assert.deepEqual(result, [
    { name: '张三', address: 'zhang@example.com' },
    { name: '', address: 'li@example.com' },
    { name: '王五', address: 'wang@example.com' },
  ]);
});

test('splitRecipientInput 分离已输入内容与当前片段', () => {
  assert.deepEqual(splitRecipientInput(''), { prefix: '', fragment: '' });
  assert.deepEqual(splitRecipientInput('ali'), { prefix: '', fragment: 'ali' });
  assert.deepEqual(splitRecipientInput('a@b.com, bo'), {
    prefix: 'a@b.com, ',
    fragment: 'bo',
  });
  assert.deepEqual(splitRecipientInput('a@b.com;\n李'), {
    prefix: 'a@b.com;\n',
    fragment: '李',
  });
  assert.deepEqual(splitRecipientInput('a@b.com, '), { prefix: 'a@b.com, ', fragment: '' });
  assert.deepEqual(splitRecipientInput('a@b.com，李'), {
    prefix: 'a@b.com，',
    fragment: '李',
  });
});

test('mergeContacts 新联系人优先、去重并补全姓名', () => {
  const existing = [
    { name: '', address: 'old@example.com', lastUsed: 100 },
    { name: '李四', address: 'li@example.com', lastUsed: 200 },
    { name: '', address: 'li@example.com', lastUsed: 150 },
  ];
  const incoming = [
    { name: '李四', address: 'LI@example.com', lastUsed: 999 },
    { name: '新同学', address: 'new@example.com' },
  ];
  const merged = mergeContacts(existing, incoming, { now: 500 });

  assert.deepEqual(
    merged.map((item) => item.address.toLowerCase()),
    ['li@example.com', 'new@example.com', 'old@example.com'],
  );
  assert.equal(merged[0].name, '李四');
  assert.equal(merged[0].lastUsed, 500);
  assert.equal(merged[1].lastUsed, 500);
});

test('mergeContacts 忽略无效项并遵守上限', () => {
  const merged = mergeContacts(
    [{ address: 'ok@example.com' }, { address: 'bad' }],
    ['新 <x@example.com>', 'nope'],
    { limit: 2, now: 1 },
  );
  assert.equal(merged.length, 2);
  assert.equal(merged[0].address, 'x@example.com');
  assert.equal(merged[1].address, 'ok@example.com');
});

test('matchContacts 按邮箱/姓名匹配并优先最近使用', () => {
  const contacts = [
    { name: '张三', address: 'zhang@example.com', lastUsed: 100 },
    { name: 'Alice', address: 'alice@example.com', lastUsed: 300 },
    { name: 'Alice Wang', address: 'aw@example.com', lastUsed: 200 },
  ];

  assert.deepEqual(
    matchContacts(contacts, 'ali').map((item) => item.address),
    ['alice@example.com', 'aw@example.com'],
  );
  assert.deepEqual(
    matchContacts(contacts, '张').map((item) => item.address),
    ['zhang@example.com'],
  );
  assert.deepEqual(
    matchContacts(contacts, 'example.com').map((item) => item.address),
    ['alice@example.com', 'aw@example.com', 'zhang@example.com'],
  );
  assert.deepEqual(matchContacts(contacts, '  '), []);
});

test('matchContacts 支持排除已填地址并限制数量', () => {
  const contacts = [
    { name: 'A', address: 'a@example.com', lastUsed: 1 },
    { name: 'B', address: 'b@example.com', lastUsed: 2 },
    { name: 'C', address: 'c@example.com', lastUsed: 3 },
  ];
  assert.deepEqual(
    matchContacts(contacts, 'example.com', { exclude: ['B@example.com'], limit: 1 }),
    [{ name: 'C', address: 'c@example.com' }],
  );
});

test('formatContact 在姓名含特殊字符时加引号', () => {
  assert.equal(formatContact({ name: '张三', address: 'z@example.com' }), '张三 <z@example.com>');
  assert.equal(formatContact({ name: '', address: 'z@example.com' }), 'z@example.com');
  assert.equal(
    formatContact({ name: 'Doe, John', address: 'j@example.com' }),
    '"Doe, John" <j@example.com>',
  );
  assert.equal(formatContact({ address: 'bad' }), '');
});

test('applyContact 替换当前片段并保留已输入收件人', () => {
  assert.equal(
    applyContact('a@b.com, bo', { name: 'Bob', address: 'bob@example.com' }),
    'a@b.com, Bob <bob@example.com>, ',
  );
  assert.equal(
    applyContact('bo', { name: '', address: 'bob@example.com' }),
    'bob@example.com, ',
  );
  assert.equal(applyContact('a@b.com', { address: 'bad' }), 'a@b.com');
});

test('多栏收件人共享引号、换行与中英文分隔符规则', () => {
  const first = '"Doe, Taylor" <taylor@example.com>';
  const second = '"陈；林" <lin@example.com>';
  const text = `${first}；${second}，\r\nteam@example.com, `;
  assert.deepEqual(validateRecipients(text), {
    value: `${first}, ${second}, team@example.com`, invalid: [],
  });
  assert.deepEqual(parseRecipientText(text).map(item => item.name), ['Doe, Taylor', '陈；林', '']);
  assert.deepEqual(splitRecipientInput(`${first}, "Chen, Li`), { prefix: `${first}, `, fragment: '"Chen, Li' });
  assert.equal(formatContact({ name: '陈；林', address: 'lin@example.com' }), second);
  const quoted = { name: '陈 "Lin", Taylor', address: 'lin@example.com' };
  assert.deepEqual(parseRecipientText(formatContact(quoted)), [quoted]);
});

test('地址缺少分隔符、引号未闭合或邮箱不完整时阻止发送', () => {
  for (const bad of [
    'missing', 'x@@example.com', 'x@example', 'x@', '"Doe, Taylor <taylor@example.com>',
    '小林 <lin@example.com> 小陈 <chen@example.com>', 'a@example.com b@example.com',
    'a@example.com 小陈 <chen@example.com>',
  ]) {
    assert.deepEqual(validateRecipients(bad).invalid, [bad], bad);
  }
  assert.deepEqual(validateRecipients('  ， ; '), { value: '', invalid: [] });
});
