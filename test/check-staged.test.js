import test from 'node:test';
import assert from 'node:assert/strict';
import { checkLine, checkPath } from '../scripts/check-staged.mjs';

test('提交检查拦截邮箱、密钥、授权码、密码、个人路径和敏感文件', () => {
  for (const input of [
    'somebody' + '@gmail.com', 'ghp_' + 'x'.repeat(36),
    '-----BEGIN ' + 'PRIVATE KEY-----', 'smtpPassword' + ': ' + JSON.stringify('sample'),
    'MAIL_PASSWORD' + '=' + 'a'.repeat(16), '授权码' + '=' + 'b'.repeat(16),
    '/Users/' + 'someone/Desktop', 'https://' + 'name:pass@localhost',
  ]) assert.ok(checkLine(input, 'public/app.js'));
  for (const file of ['.env.local', 'data/key.bin', 'config.json', 'cert.pem', 'sample.eml']) {
    assert.ok(checkPath(file));
  }
});

test('提交检查允许匿名邮箱、示例数据、测试夹具和凭据变量引用', () => {
  for (const input of [
    'alice@example.com', '123+demo@users.noreply.github.com', 'secret: account.secret',
    'password: process.env.MAIL_PASSWORD', '128x128@2x.png',
  ]) assert.equal(checkLine(input, 'src/config.js'), undefined);
  assert.equal(checkLine('user@qq.com', 'test/config.test.js'), undefined);
  assert.ok(checkLine('user@qq.com', 'server.js'));
});
