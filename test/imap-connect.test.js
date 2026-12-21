import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { connectImap } from '../src/mail/imap-connect.js';
import { createImapClient } from '../src/mail/imap.js';

const gmail = { host: 'imap.gmail.com', port: 993, secure: true, timeoutMs: 20000 };
const ipv4 = [{ address: '192.0.2.1', family: 4 }, { address: '192.0.2.2', family: 4 }];
function fixture(failure) {
  const attempts = [];
  function create(options) {
    const first = !attempts.length;
    const client = Object.assign(new EventEmitter(), {
      options, closed: false,
      async connect() { if (first && failure) throw failure; },
      close() { this.closed = true; },
    });
    attempts.push(client);
    return client;
  }
  return { attempts, create };
}

test('Gmail 首地址超时会释放连接并切到不同 IPv4，保持证书域名和读写超时', async () => {
  const { attempts, create } = fixture({ code: 'CONNECT_TIMEOUT' });
  const result = await connectImap(gmail, create, async () => [ipv4[0], ...ipv4]);
  assert.equal(attempts.length, 2);
  assert.ok(attempts[0].closed);
  assert.equal(attempts[0].options.connectionTimeout, 5000);
  assert.equal(result.options.host, ipv4[1].address);
  assert.ok(result.options.connectionTimeout <= gmail.timeoutMs);
  const actual = createImapClient(result.options);
  assert.equal(actual.servername, gmail.host);
  assert.equal(actual.options.tls.rejectUnauthorized, true);
  assert.equal(actual.options.socketTimeout, gmail.timeoutMs);
  attempts[0].emit('error', new Error('late error'));
  assert.equal(result.closed, false);
});

test('双栈网络优先跨地址族回退，只有 IPv6 也可以连接', async () => {
  const v6 = { address: '2001:db8::1', family: 6 };
  const { create } = fixture({ code: 'ENETUNREACH', syscall: 'connect' });
  const result = await connectImap(gmail, create, async () => [...ipv4, v6]);
  assert.equal(result.options.host, v6.address);
  const single = await connectImap(gmail, fixture().create, async () => [v6]);
  assert.equal(single.options.host, v6.address);
  assert.ok(single.options.connectionTimeout > 5000);
});

test('认证失败、证书失败和已连接后的问候超时不重试', async () => {
  for (const error of [{ authenticationFailed: true }, { code: 'CERT_HAS_EXPIRED' }, { code: 'GREETING_TIMEOUT' }]) {
    const { attempts, create } = fixture(error);
    await assert.rejects(connectImap(gmail, create, async () => ipv4), e => e === error);
    assert.equal(attempts.length, 1);
    assert.ok(attempts[0].closed);
  }
});

test('其他服务器使用原域名，Gmail DNS 卡住也受连接时限约束', async () => {
  const { create, attempts } = fixture();
  const result = await connectImap({ ...gmail, host: 'imap.qq.com' }, create, () => assert.fail());
  assert.equal(result.options.host, 'imap.qq.com');
  await assert.rejects(connectImap({ ...gmail, timeoutMs: 15 }, create, () => new Promise(() => {})),
    { code: 'CONNECT_TIMEOUT' });
  assert.equal(attempts.length, 1);
});

test('后台轮询取消后，切入同一账户的前台请求仍可使用正在握手的连接', async t => {
  const { ImapFlow } = await import('imapflow');
  const { listImapFolders } = await import('../src/mail/imap.js');
  const account = { id: 'shared', email: 'test@example.com', imap: { ...gmail, host: 'imap.example.com' } };
  let connected;
  const handshake = new Promise(resolve => { connected = resolve; });
  let closed = false;
  const connect = t.mock.method(ImapFlow.prototype, 'connect', () => handshake);
  t.mock.method(ImapFlow.prototype, 'logout', async () => { closed = true; });
  t.mock.method(ImapFlow.prototype, 'list', async () => {
    assert.equal(closed, false);
    return [{ path: 'INBOX', status: { unseen: 7 } }];
  });
  const controller = new AbortController();
  const poll = listImapFolders(account, { inboxOnly: true, signal: controller.signal });
  controller.abort();
  await assert.rejects(poll, { name: 'AbortError' });
  const foreground = listImapFolders(account, { signal: new AbortController().signal });
  connected();
  assert.equal((await foreground)[0].unread, 7);
  assert.equal(connect.mock.callCount(), 1);
});
