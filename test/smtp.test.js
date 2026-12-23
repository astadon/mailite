import assert from 'node:assert/strict';
import { test } from 'node:test';

import { shouldRetrySmtpWithIPv4 } from '../test-support/mail/smtp.js';

test('SMTP 连接阶段的 TLS 重置会触发 IPv4 回退', () => {
  assert.equal(
    shouldRetrySmtpWithIPv4({
      code: 'ESOCKET',
      command: 'CONN',
      message: 'Client network socket disconnected before secure TLS connection was established',
    }),
    true,
  );
  assert.equal(shouldRetrySmtpWithIPv4({ code: 'ETIMEDOUT', command: 'CONN' }), true);
  assert.equal(
    shouldRetrySmtpWithIPv4({
      message: 'Client network socket disconnected before secure TLS connection was established',
    }),
    true,
  );
});

test('认证失败或发送阶段错误不会触发 IPv4 回退', () => {
  assert.equal(shouldRetrySmtpWithIPv4({ code: 'EAUTH', command: 'AUTH PLAIN' }), false);
  assert.equal(shouldRetrySmtpWithIPv4({ code: 'ESOCKET', command: 'DATA' }), false);
  assert.equal(shouldRetrySmtpWithIPv4({ code: 'EENVELOPE', command: 'MAIL FROM' }), false);
  assert.equal(shouldRetrySmtpWithIPv4(new Error('普通错误')), false);
});
