import assert from 'node:assert/strict';
import { test } from 'node:test';

import { getProviderPreset, isValidEmail, normalizeAccountInput, normalizeAccountUpdate } from '../test-support/providers.js';

test('QQ 预设使用 SSL 端口', () => {
  const preset = getProviderPreset('qq');
  assert.ok(preset);
  assert.deepEqual(preset.imap, { host: 'imap.qq.com', port: 993, secure: true });
  assert.deepEqual(preset.smtp, { host: 'smtp.qq.com', port: 465, secure: true });
});

test('Gmail 预设使用 SSL 端口', () => {
  const preset = getProviderPreset('gmail');
  assert.ok(preset);
  assert.deepEqual(preset.imap, { host: 'imap.gmail.com', port: 993, secure: true });
  assert.deepEqual(preset.smtp, { host: 'smtp.gmail.com', port: 465, secure: true });
});

test('邮箱格式校验', () => {
  assert.equal(isValidEmail('user@qq.com'), true);
  assert.equal(isValidEmail('user.name+tag@gmail.com'), true);
  assert.equal(isValidEmail('user@localhost'), false);
  assert.equal(isValidEmail('user qq.com'), false);
  assert.equal(isValidEmail(''), false);
  assert.equal(isValidEmail(null), false);
});

test('QQ 账户归一化时忽略请求中的自定义服务器参数', () => {
  const result = normalizeAccountInput({
    provider: 'qq',
    email: 'user@qq.com',
    secret: 'auth-code',
    imap: { host: 'evil.example', port: 1, secure: false },
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.account.imap, { host: 'imap.qq.com', port: 993, secure: true });
  assert.deepEqual(result.account.smtp, { host: 'smtp.qq.com', port: 465, secure: true });
  assert.equal(result.account.label, 'user@qq.com');
});

test('非法邮箱被拒绝', () => {
  const result = normalizeAccountInput({ provider: 'gmail', email: 'not-an-email', secret: 'x' });
  assert.equal(result.ok, false);
  assert.match(result.error, /邮箱地址格式不正确/);
});

test('签名在新增与更新时被归一化', () => {
  const added = normalizeAccountInput({
    provider: 'qq',
    email: 'user@qq.com',
    secret: 'auth-code',
    signature: '  张三\n产品部  ',
  });
  assert.equal(added.ok, true);
  assert.equal(added.account.signature, '张三\n产品部');

  const updated = normalizeAccountUpdate({ signature: ' 新签名 ' });
  assert.equal(updated.ok, true);
  assert.equal(updated.update.signature, '新签名');

  const cleared = normalizeAccountUpdate({ signature: '' });
  assert.equal(cleared.ok, true);
  assert.equal(cleared.update.signature, '');

  const invalid = normalizeAccountUpdate({ signature: 123 });
  assert.equal(invalid.ok, false);
  assert.match(invalid.error, /签名/);
});

test('自定义服务器缺少 IMAP 或 SMTP 字段被拒绝', () => {
  const base = {
    provider: 'custom',
    email: 'user@example.com',
    secret: 'password',
  };

  const missingImap = normalizeAccountInput({
    ...base,
    smtp: { host: 'smtp.example.com', port: 465, secure: true },
  });
  assert.equal(missingImap.ok, false);
  assert.match(missingImap.error, /IMAP/);

  const missingPort = normalizeAccountInput({
    ...base,
    imap: { host: 'imap.example.com', secure: true },
    smtp: { host: 'smtp.example.com', port: 465, secure: true },
  });
  assert.equal(missingPort.ok, false);
  assert.match(missingPort.error, /IMAP 端口/);

  const missingSecure = normalizeAccountInput({
    ...base,
    imap: { host: 'imap.example.com', port: 993 },
    smtp: { host: 'smtp.example.com', port: 465, secure: true },
  });
  assert.equal(missingSecure.ok, false);
  assert.match(missingSecure.error, /secure/);

  const missingSmtp = normalizeAccountInput({
    ...base,
    imap: { host: 'imap.example.com', port: 993, secure: true },
  });
  assert.equal(missingSmtp.ok, false);
  assert.match(missingSmtp.error, /SMTP/);
});

test('自定义服务器完整参数通过校验', () => {
  const result = normalizeAccountInput({
    provider: 'custom',
    label: '  公司邮箱  ',
    email: 'user@example.com',
    secret: 'password',
    imap: { host: ' imap.example.com ', port: '993', secure: true },
    smtp: { host: 'smtp.example.com', port: 587, secure: false },
  });

  assert.equal(result.ok, true);
  assert.equal(result.account.label, '公司邮箱');
  assert.deepEqual(result.account.imap, { host: 'imap.example.com', port: 993, secure: true });
  assert.deepEqual(result.account.smtp, { host: 'smtp.example.com', port: 587, secure: false });
});

test('未知服务商与缺失凭据被拒绝', () => {
  assert.equal(normalizeAccountInput({ provider: 'yahoo', email: 'a@b.com', secret: 'x' }).ok, false);
  assert.equal(normalizeAccountInput({ provider: 'qq', email: 'a@qq.com' }).ok, false);
  assert.equal(normalizeAccountInput(null).ok, false);
});

test('网易 163 使用固定 TLS 服务器并检查邮箱后缀', () => {
  const input = { provider: '163', email: 'demo' + '@163.com', secret: 'test-only' };
  const result = normalizeAccountInput({ ...input, imap: { host: 'other.example.com' } });
  assert.equal(result.ok, true);
  assert.deepEqual(result.account.imap, { host: 'imap.163.com', port: 993, secure: true });
  assert.deepEqual(result.account.smtp, { host: 'smtp.163.com', port: 465, secure: true });
  assert.equal(normalizeAccountInput({ ...input, email: 'demo@example.com' }).ok, false);
});

test('网易 126 使用固定 TLS 服务器并检查邮箱后缀', () => {
  const input = { provider: '126', email: 'demo' + '@126.com', secret: 'test-only' };
  const result = normalizeAccountInput({ ...input, imap: { host: 'other.example.com' } });
  assert.equal(result.ok, true);
  assert.deepEqual(result.account.imap, { host: 'imap.126.com', port: 993, secure: true });
  assert.deepEqual(result.account.smtp, { host: 'smtp.126.com', port: 465, secure: true });
  assert.equal(normalizeAccountInput({ ...input, email: 'demo@example.com' }).ok, false);
});
