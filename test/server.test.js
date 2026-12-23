import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { createServer } from '../test-support/server.js';

function createFakeMailService() {
  const calls = [];
  const mailService = {
    calls,
    async validateAccount(account) {
      calls.push({ email: account.email, secret: account.secret, provider: account.provider });
      return { ok: true };
    },
  };
  return mailService;
}

async function startServer(
  t,
  { mailService = createFakeMailService(), notify, csrfToken = 'test-csrf-token', publicDir } = {},
) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailite-server-'));
  const instance = await createServer({
    dataDir,
    mailService,
    notify: notify || ((payload) => ({ sent: true, payload })),
    port: 0,
    csrfToken,
    publicDir,
  });
  t.after(async () => {
    await instance.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return { instance, dataDir, mailService };
}

function writeHeaders(instance, extra = {}) {
  return {
    'x-csrf-token': instance.csrfToken,
    'content-type': 'application/json',
    ...extra,
  };
}

const accountBody = {
  label: '工作 QQ',
  provider: 'qq',
  email: 'user@qq.com',
  secret: 'auth-code-123',
};

async function createAccount(instance) {
  const res = await fetch(`${instance.url}/api/accounts`, {
    method: 'POST',
    headers: writeHeaders(instance),
    body: JSON.stringify(accountBody),
  });
  assert.equal(res.status, 201);
  return (await res.json()).account;
}

test('GET /api/health 返回健康状态与安全头', async (t) => {
  const { instance } = await startServer(t);
  const res = await fetch(`${instance.url}/api/health`);

  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.match(res.headers.get('content-security-policy'), /default-src 'self'/);
  assert.match(res.headers.get('content-security-policy'), /object-src 'none'/);
  assert.match(res.headers.get('content-security-policy'), /img-src[^;]*blob:/);

  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(data.name, 'mailite');
});

test('GET /api/session 返回注入的 CSRF 令牌', async (t) => {
  const { instance } = await startServer(t);
  const res = await fetch(`${instance.url}/api/session`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { csrfToken: 'test-csrf-token' });
});

test('偏好设置可读取与更新，并校验通知开关类型', async (t) => {
  const { instance } = await startServer(t);

  const initial = await fetch(`${instance.url}/api/preferences`);
  assert.equal(initial.status, 200);
  assert.deepEqual(await initial.json(), { preferences: {} });

  const invalid = await fetch(`${instance.url}/api/preferences`, {
    method: 'PUT',
    headers: writeHeaders(instance),
    body: JSON.stringify({ notifications: 'yes' }),
  });
  assert.equal(invalid.status, 400);

  const invalidOrder = await fetch(`${instance.url}/api/preferences`, {
    method: 'PUT',
    headers: writeHeaders(instance),
    body: JSON.stringify({ accountOrder: ['账号 A', 42] }),
  });
  assert.equal(invalidOrder.status, 400);

  const missingCsrf = await fetch(`${instance.url}/api/preferences`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ notifications: true }),
  });
  assert.equal(missingCsrf.status, 403);

  const updated = await fetch(`${instance.url}/api/preferences`, {
    method: 'PUT',
    headers: writeHeaders(instance),
    body: JSON.stringify({ notifications: true, accountOrder: ['账号 B', '账号 A'], unknown: 'ignored' }),
  });
  assert.equal(updated.status, 200);
  assert.deepEqual(await updated.json(), {
    preferences: { notifications: true, accountOrder: ['账号 B', '账号 A'] },
  });

  const reloaded = await fetch(`${instance.url}/api/preferences`);
  assert.deepEqual(await reloaded.json(), {
    preferences: { notifications: true, accountOrder: ['账号 B', '账号 A'] },
  });
});

test('POST /api/notifications 校验 CSRF 与标题并调用系统通知', async (t) => {
  const calls = [];
  const { instance } = await startServer(t, {
    notify: (payload) => {
      calls.push(payload);
      return { sent: true };
    },
  });

  const missingCsrf = await fetch(`${instance.url}/api/notifications`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: '新邮件' }),
  });
  assert.equal(missingCsrf.status, 403);

  const emptyTitle = await fetch(`${instance.url}/api/notifications`, {
    method: 'POST',
    headers: writeHeaders(instance),
    body: JSON.stringify({ title: '   ', body: '正文' }),
  });
  assert.equal(emptyTitle.status, 400);

  const sent = await fetch(`${instance.url}/api/notifications`, {
    method: 'POST',
    headers: writeHeaders(instance),
    body: JSON.stringify({ title: '新邮件 · QQ', body: '小轻：测试主题' }),
  });
  assert.equal(sent.status, 202);
  assert.deepEqual(await sent.json(), { sent: true });
  assert.deepEqual(calls, [{ title: '新邮件 · QQ', body: '小轻：测试主题' }]);
});

test('静态首页可访问且包含标题', async (t) => {
  const { instance } = await startServer(t);
  const res = await fetch(`${instance.url}/`);

  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  const html = await res.text();
  assert.match(html, /轻邮 Mailite/);
});

test('可通过 publicDir 指定静态资源目录', async (t) => {
  const publicDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailite-public-'));
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<!doctype html><title>打包静态页</title>');
  fs.writeFileSync(path.join(publicDir, 'asset.txt'), 'ok');
  t.after(() => fs.rmSync(publicDir, { recursive: true, force: true }));

  const { instance } = await startServer(t, { publicDir });
  const index = await fetch(`${instance.url}/`);
  assert.equal(index.status, 200);
  assert.match(await index.text(), /打包静态页/);

  const asset = await fetch(`${instance.url}/asset.txt`);
  assert.equal(asset.status, 200);
  assert.equal(await asset.text(), 'ok');

  const missing = await fetch(`${instance.url}/missing.js`);
  assert.equal(missing.status, 404);
});

test('写操作缺少或错误 CSRF 令牌返回 403', async (t) => {
  const { instance, mailService } = await startServer(t);

  const missing = await fetch(`${instance.url}/api/accounts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(accountBody),
  });
  assert.equal(missing.status, 403);
  assert.match((await missing.json()).error, /CSRF/);

  const wrong = await fetch(`${instance.url}/api/accounts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-csrf-token': 'wrong-token' },
    body: JSON.stringify(accountBody),
  });
  assert.equal(wrong.status, 403);

  assert.equal(mailService.calls.length, 0);
  const list = await (await fetch(`${instance.url}/api/accounts`)).json();
  assert.deepEqual(list.accounts, []);
});

test('Origin 非本机端口时返回 403', async (t) => {
  const { instance } = await startServer(t);
  const res = await fetch(`${instance.url}/api/accounts`, {
    method: 'POST',
    headers: writeHeaders(instance, { origin: 'http://evil.example' }),
    body: JSON.stringify(accountBody),
  });

  assert.equal(res.status, 403);
  assert.match((await res.json()).error, /来源/);
});

test('Origin 为本机实际端口时允许写操作', async (t) => {
  const { instance } = await startServer(t);
  const res = await fetch(`${instance.url}/api/accounts`, {
    method: 'POST',
    headers: writeHeaders(instance, { origin: instance.url }),
    body: JSON.stringify(accountBody),
  });

  assert.equal(res.status, 201);
});

test('账户新增、列表脱敏、重新校验与删除', async (t) => {
  const { instance, dataDir, mailService } = await startServer(t);

  const created = await fetch(`${instance.url}/api/accounts`, {
    method: 'POST',
    headers: writeHeaders(instance, { origin: `http://localhost:${instance.port}` }),
    body: JSON.stringify(accountBody),
  });
  assert.equal(created.status, 201);

  const { account } = await created.json();
  assert.ok(account.id);
  assert.equal(account.secret, undefined);
  assert.equal(account.email, 'user@qq.com');
  assert.deepEqual(account.imap, { host: 'imap.qq.com', port: 993, secure: true });
  assert.deepEqual(account.smtp, { host: 'smtp.qq.com', port: 465, secure: true });
  assert.equal(mailService.calls.length, 1);
  assert.equal(mailService.calls[0].secret, 'auth-code-123');

  const listRes = await fetch(`${instance.url}/api/accounts`);
  const list = await listRes.json();
  assert.equal(list.accounts.length, 1);
  assert.equal(list.accounts[0].secret, undefined);
  assert.equal(JSON.stringify(list).includes('auth-code-123'), false);

  const configRaw = fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8');
  assert.equal(configRaw.includes('auth-code-123'), false);

  const testRes = await fetch(`${instance.url}/api/accounts/${account.id}/test`, {
    method: 'POST',
    headers: writeHeaders(instance),
  });
  assert.equal(testRes.status, 200);
  assert.deepEqual(await testRes.json(), { ok: true });
  assert.equal(mailService.calls.length, 2);

  const deleted = await fetch(`${instance.url}/api/accounts/${account.id}`, {
    method: 'DELETE',
    headers: writeHeaders(instance),
  });
  assert.equal(deleted.status, 200);
  assert.deepEqual(await deleted.json(), { ok: true });

  const after = await (await fetch(`${instance.url}/api/accounts`)).json();
  assert.deepEqual(after.accounts, []);

  const missing = await fetch(`${instance.url}/api/accounts/${account.id}/test`, {
    method: 'POST',
    headers: writeHeaders(instance),
  });
  assert.equal(missing.status, 404);
});

test('PUT /api/accounts/:id 仅修改显示名称时不校验连接，响应不含凭据', async (t) => {
  const { instance, mailService } = await startServer(t);
  const account = await createAccount(instance);
  assert.equal(mailService.calls.length, 1);

  const res = await fetch(`${instance.url}/api/accounts/${account.id}`, {
    method: 'PUT',
    headers: writeHeaders(instance),
    body: JSON.stringify({ label: '新的显示名称', secret: '' }),
  });

  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.account.label, '新的显示名称');
  assert.equal(data.account.email, 'user@qq.com');
  assert.equal(data.account.secret, undefined);
  assert.equal(JSON.stringify(data).includes('auth-code-123'), false);
  assert.equal(mailService.calls.length, 1);

  const list = await (await fetch(`${instance.url}/api/accounts`)).json();
  assert.equal(list.accounts[0].label, '新的显示名称');
  assert.equal(list.accounts[0].secret, undefined);
});

test('PUT /api/accounts/:id 提供新凭据时先校验；校验失败不保存', async (t) => {
  const { instance, dataDir, mailService } = await startServer(t);
  const account = await createAccount(instance);

  const ok = await fetch(`${instance.url}/api/accounts/${account.id}`, {
    method: 'PUT',
    headers: writeHeaders(instance),
    body: JSON.stringify({ label: '改名', secret: 'new-auth-code' }),
  });
  assert.equal(ok.status, 200);
  assert.equal(mailService.calls.length, 2);
  assert.equal(mailService.calls[1].secret, 'new-auth-code');
  assert.equal(mailService.calls[1].email, 'user@qq.com');

  const configPath = path.join(dataDir, 'config.json');
  const before = fs.readFileSync(configPath, 'utf8');

  mailService.validateAccount = async () => {
    throw new Error('IMAP 认证失败：邮箱账号或授权码不正确。');
  };
  const failed = await fetch(`${instance.url}/api/accounts/${account.id}`, {
    method: 'PUT',
    headers: writeHeaders(instance),
    body: JSON.stringify({ label: '不应保存', secret: 'bad-code' }),
  });
  assert.equal(failed.status, 400);
  assert.match((await failed.json()).error, /认证失败/);
  assert.equal(fs.readFileSync(configPath, 'utf8'), before);

  const list = await (await fetch(`${instance.url}/api/accounts`)).json();
  assert.equal(list.accounts[0].label, '改名');
  assert.equal(JSON.stringify(list).includes('new-auth-code'), false);
});

test('PUT /api/accounts/:id 缺失 CSRF 返回 403，账户不存在返回 404，参数非法返回 400', async (t) => {
  const { instance, mailService } = await startServer(t);

  const missing = await fetch(`${instance.url}/api/accounts/not-exist`, {
    method: 'PUT',
    headers: writeHeaders(instance),
    body: JSON.stringify({ label: 'x' }),
  });
  assert.equal(missing.status, 404);
  assert.match((await missing.json()).error, /账户不存在/);

  const account = await createAccount(instance);

  const noCsrf = await fetch(`${instance.url}/api/accounts/${account.id}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ label: 'x' }),
  });
  assert.equal(noCsrf.status, 403);

  const badLabel = await fetch(`${instance.url}/api/accounts/${account.id}`, {
    method: 'PUT',
    headers: writeHeaders(instance),
    body: JSON.stringify({ label: 123 }),
  });
  assert.equal(badLabel.status, 400);
  assert.match((await badLabel.json()).error, /显示名称/);

  assert.equal(mailService.calls.length, 1);
  const list = await (await fetch(`${instance.url}/api/accounts`)).json();
  assert.equal(list.accounts[0].label, '工作 QQ');
});

test('参数非法时不保存账户', async (t) => {
  const { instance, mailService } = await startServer(t);

  const res = await fetch(`${instance.url}/api/accounts`, {
    method: 'POST',
    headers: writeHeaders(instance),
    body: JSON.stringify({ provider: 'unknown', email: 'bad', secret: '' }),
  });
  assert.equal(res.status, 400);
  const data = await res.json();
  assert.ok(data.error);
  assert.equal('stack' in data, false);

  assert.equal(mailService.calls.length, 0);
  const list = await (await fetch(`${instance.url}/api/accounts`)).json();
  assert.deepEqual(list.accounts, []);
});

test('连接校验失败时不保存账户并返回中文错误', async (t) => {
  const failingService = {
    async validateAccount() {
      throw new Error('IMAP 认证失败：邮箱账号或授权码不正确。');
    },
  };
  const { instance } = await startServer(t, { mailService: failingService });

  const res = await fetch(`${instance.url}/api/accounts`, {
    method: 'POST',
    headers: writeHeaders(instance),
    body: JSON.stringify(accountBody),
  });

  assert.equal(res.status, 400);
  const data = await res.json();
  assert.match(data.error, /认证失败/);
  assert.equal('stack' in data, false);

  const list = await (await fetch(`${instance.url}/api/accounts`)).json();
  assert.deepEqual(list.accounts, []);
});

test('未知接口与损坏 JSON 返回中文错误 JSON，且不含堆栈', async (t) => {
  const { instance } = await startServer(t);

  const notFound = await fetch(`${instance.url}/api/does-not-exist`);
  assert.equal(notFound.status, 404);
  const notFoundData = await notFound.json();
  assert.match(notFoundData.error, /接口不存在/);
  assert.equal('stack' in notFoundData, false);

  const badJson = await fetch(`${instance.url}/api/accounts`, {
    method: 'POST',
    headers: writeHeaders(instance),
    body: '{ broken json',
  });
  assert.equal(badJson.status, 400);
  const badJsonData = await badJson.json();
  assert.match(badJsonData.error, /JSON/);
  assert.equal('stack' in badJsonData, false);
});

test('端口被占用时自动尝试后续端口', async (t) => {
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const busyPort = blocker.address().port;

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailite-port-'));
  const instance = await createServer({
    dataDir,
    mailService: createFakeMailService(),
    port: busyPort,
    csrfToken: 'port-test',
  });

  t.after(async () => {
    await instance.close();
    await new Promise((resolve) => blocker.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  assert.ok(instance.port > busyPort);
  assert.ok(instance.port <= busyPort + 20);
  const res = await fetch(`${instance.url}/api/health`);
  assert.equal(res.status, 200);
});

test('请求体超过 15MB 返回 413', async (t) => {
  const { instance } = await startServer(t);
  const huge = 'x'.repeat(15 * 1024 * 1024 + 1);

  const res = await fetch(`${instance.url}/api/accounts`, {
    method: 'POST',
    headers: writeHeaders(instance),
    body: JSON.stringify({ payload: huge }),
  }).catch((error) => error);

  // 服务端可能在读取完请求体前关闭连接，此时 fetch 抛错也算预期行为。
  if (res instanceof Error) return;
  assert.equal(res.status, 413);
});

test('Host 不是本机地址时返回 403，防止 DNS 重绑定', async (t) => {
  const { instance } = await startServer(t);

  const status = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: instance.port,
        path: '/api/health',
        headers: { Host: 'evil.example' },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      },
    );
    req.on('error', reject);
    req.end();
  });

  assert.equal(status, 403);
  const ok = await fetch(`${instance.url}/api/health`);
  assert.equal(ok.status, 200);
});

test('POST 移动邮件校验 CSRF 并调用服务', async (t) => {
  const mailService = createFakeMailService();
  const moves = [];
  mailService.moveMessage = async (id, payload) => {
    moves.push({ id, payload });
    return { moved: true, folder: payload.target };
  };
  const { instance } = await startServer(t, { mailService });

  const added = await fetch(`${instance.url}/api/accounts`, {
    method: 'POST',
    headers: writeHeaders(instance),
    body: JSON.stringify(accountBody),
  });
  assert.equal(added.status, 201);
  const account = (await added.json()).account;

  const missingCsrf = await fetch(
    `${instance.url}/api/accounts/${account.id}/messages/42/move`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ folder: 'INBOX', target: 'Archive' }),
    },
  );
  assert.equal(missingCsrf.status, 403);

  const badTarget = await fetch(`${instance.url}/api/accounts/${account.id}/messages/42/move`, {
    method: 'POST',
    headers: writeHeaders(instance),
    body: JSON.stringify({ folder: 'INBOX', target: '   ' }),
  });
  assert.equal(badTarget.status, 400);

  const res = await fetch(`${instance.url}/api/accounts/${account.id}/messages/42/move`, {
    method: 'POST',
    headers: writeHeaders(instance),
    body: JSON.stringify({ folder: 'INBOX', target: ' Archive ' }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { moved: true, folder: 'Archive' });
  assert.deepEqual(moves, [{ id: account.id, payload: { folder: 'INBOX', uid: 42, target: 'Archive' } }]);
});

test('POST 批量标志位/移动/删除校验 CSRF 并透传 UID 列表', async (t) => {
  const mailService = createFakeMailService();
  const calls = [];
  mailService.setMessageFlagsBatch = async (id, payload) => {
    calls.push({ type: 'flags', id, payload });
    return { updated: payload.uids.length };
  };
  mailService.moveMessages = async (id, payload) => {
    calls.push({ type: 'move', id, payload });
    return { moved: true, count: payload.uids.length, folder: payload.target };
  };
  mailService.deleteMessages = async (id, payload) => {
    calls.push({ type: 'delete', id, payload });
    return { deleted: true, count: payload.uids.length };
  };
  const { instance } = await startServer(t, { mailService });

  const added = await fetch(`${instance.url}/api/accounts`, {
    method: 'POST',
    headers: writeHeaders(instance),
    body: JSON.stringify(accountBody),
  });
  const account = (await added.json()).account;

  const flags = await fetch(`${instance.url}/api/accounts/${account.id}/messages/batch/flags`, {
    method: 'POST',
    headers: writeHeaders(instance),
    body: JSON.stringify({ folder: 'INBOX', uids: [1, 2], seen: true, flagged: false }),
  });
  assert.equal(flags.status, 200);
  assert.deepEqual(await flags.json(), { updated: 2 });
  assert.deepEqual(calls[0].payload, { folder: 'INBOX', uids: [1, 2], seen: true, flagged: false });

  const moved = await fetch(`${instance.url}/api/accounts/${account.id}/messages/batch/move`, {
    method: 'POST',
    headers: writeHeaders(instance),
    body: JSON.stringify({ folder: 'INBOX', uids: [3, 4], target: 'Archive' }),
  });
  assert.equal(moved.status, 200);
  assert.deepEqual(calls[1].payload, { folder: 'INBOX', uids: [3, 4], target: 'Archive' });

  const deleted = await fetch(`${instance.url}/api/accounts/${account.id}/messages/batch/delete`, {
    method: 'POST',
    headers: writeHeaders(instance),
    body: JSON.stringify({ folder: 'Trash', uids: [5], permanent: true }),
  });
  assert.equal(deleted.status, 200);
  assert.deepEqual(calls[2].payload, { folder: 'Trash', uids: [5], permanent: true });

  const missingCsrf = await fetch(`${instance.url}/api/accounts/${account.id}/messages/batch/delete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ folder: 'INBOX', uids: [1] }),
  });
  assert.equal(missingCsrf.status, 403);

  const badTarget = await fetch(`${instance.url}/api/accounts/${account.id}/messages/batch/move`, {
    method: 'POST',
    headers: writeHeaders(instance),
    body: JSON.stringify({ folder: 'INBOX', uids: [1], target: ' ' }),
  });
  assert.equal(badTarget.status, 400);
});

test('POST 文件夹全部已读校验 CSRF 并调用服务', async (t) => {
  const mailService = createFakeMailService();
  const calls = [];
  mailService.markFolderRead = async (id, payload) => {
    calls.push({ id, payload });
    return { ok: true, folder: payload.folder };
  };
  const { instance } = await startServer(t, { mailService });

  const added = await fetch(`${instance.url}/api/accounts`, {
    method: 'POST',
    headers: writeHeaders(instance),
    body: JSON.stringify(accountBody),
  });
  const account = (await added.json()).account;

  const missingCsrf = await fetch(`${instance.url}/api/accounts/${account.id}/folders/read`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ folder: 'INBOX' }),
  });
  assert.equal(missingCsrf.status, 403);

  const empty = await fetch(`${instance.url}/api/accounts/${account.id}/folders/read`, {
    method: 'POST',
    headers: writeHeaders(instance),
    body: JSON.stringify({ folder: '  ' }),
  });
  assert.equal(empty.status, 400);

  const res = await fetch(`${instance.url}/api/accounts/${account.id}/folders/read`, {
    method: 'POST',
    headers: writeHeaders(instance),
    body: JSON.stringify({ folder: 'Archive' }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, folder: 'Archive' });
  assert.deepEqual(calls, [{ id: account.id, payload: { folder: 'Archive' } }]);
});

test('设置页保护本地路径，非法偏好不会覆盖已保存字段', async t => {
  const { instance } = await startServer(t);
  const info = instance.url + '/api/settings/info';
  assert.equal((await fetch(info)).status,403);
  const headers = writeHeaders(instance);
  const data = await (await fetch(info,{headers})).json();
  assert.deepEqual(Object.keys(data).sort(),['dataDir','version']);
  const url = instance.url + '/api/preferences';
  const put = settings => fetch(url,{method:'PUT',headers,body:JSON.stringify({settings})});
  assert.equal((await put({theme:'dark',lastFolders:{a:'Receipts'}})).status,200);
  assert.equal((await put({theme:'light',keys:{j:'k'}})).status,400);
  const { preferences } = await (await fetch(url)).json();
  assert.deepEqual(preferences.settings,{theme:'dark',lastFolders:{a:'Receipts'}});
});
