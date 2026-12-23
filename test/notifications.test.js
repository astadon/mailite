import assert from 'node:assert/strict';
import { test } from 'node:test';

import { sanitizeNotification, sendNativeNotification } from '../test-support/notifications.js';

function makeExec() {
  const calls = [];
  const exec = (command, args, callback) => {
    calls.push({ command, args });
    callback?.(null, '', '');
  };
  exec.calls = calls;
  return exec;
}

test('通知文本会去除多余空白并限制长度', () => {
  const { title, body } = sanitizeNotification({
    title: '  新邮件\n ·  QQ  ',
    body: '  第一行\r\n第二行  ',
  });
  assert.equal(title, '新邮件 · QQ');
  assert.equal(body, '第一行\n第二行');

  const long = sanitizeNotification({ title: 'x'.repeat(300), body: 'y'.repeat(900) });
  assert.equal(long.title.length, 120);
  assert.equal(long.body.length, 500);
});

test('缺少标题时拒绝通知', () => {
  assert.throws(() => sanitizeNotification({ body: '正文' }), /通知标题不能为空/);
  assert.deepEqual(sendNativeNotification({ body: '正文' }, { platform: 'darwin', execFileImpl: makeExec() }), {
    sent: false,
    reason: 'invalid',
  });
});

test('macOS 通过 osascript 参数传递标题与正文', () => {
  const exec = makeExec();
  const result = sendNativeNotification(
    { title: '新邮件 · QQ', body: '小轻：测试主题' },
    { platform: 'darwin', execFileImpl: exec },
  );

  assert.deepEqual(result, { sent: true });
  assert.equal(exec.calls.length, 1);
  assert.equal(exec.calls[0].command, 'osascript');
  assert.equal(exec.calls[0].args[0], '-e');
  assert.match(exec.calls[0].args[1], /display notification/);
  assert.deepEqual(exec.calls[0].args.slice(2), ['新邮件 · QQ', '小轻：测试主题']);
});

test('Linux 使用 notify-send，其他平台返回不支持', () => {
  const exec = makeExec();
  sendNativeNotification({ title: '新邮件', body: '正文' }, { platform: 'linux', execFileImpl: exec });
  assert.deepEqual(exec.calls, [
    { command: 'notify-send', args: ['新邮件', '正文'] },
  ]);

  assert.deepEqual(sendNativeNotification({ title: '新邮件' }, { platform: 'win32' }), {
    sent: false,
    reason: 'unsupported',
  });
});
