import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { connectImap } from '../test-support/mail/imap-connect.js';
import { createImapClient } from '../test-support/mail/imap.js';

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

function simulateTls(winner) {
  const sockets = [];
  const dial = options => {
    const socket = Object.assign(new EventEmitter(), {
      options, destroyed: false, destroy() { this.destroyed = true; },
    });
    sockets.push(socket);
    if (options.host === winner) queueMicrotask(() => socket.emit('secureConnect'));
    return socket;
  };
  return { dial, sockets };
}

test('Gmail 双地址同时握手，仅最快的 TLS 连接交给 IMAP 登录', async () => {
  const { attempts, create } = fixture();
  const { dial, sockets } = simulateTls(ipv4[1].address);
  const result = await connectImap(gmail, create, async () => [ipv4[0], ...ipv4], dial);
  assert.equal(attempts.length, 1);
  assert.equal(sockets.length, 2);
  assert.ok(sockets[0].destroyed);
  assert.equal(sockets[1].destroyed, false);
  assert.ok(sockets.every(socket => socket.options.servername === gmail.host && socket.options.rejectUnauthorized));
  const actual = createImapClient(result.options);
  assert.equal(actual.options.transport.connect({}, () => {}), sockets[1]);
  assert.equal(actual.options.socketTimeout, gmail.timeoutMs);
  sockets[0].emit('error', new Error('late error'));
  assert.equal(result.closed, false);
});

test('双栈网络优先跨地址族并行，只有 IPv6 也可以连接', async () => {
  const v6 = { address: '2001:db8::1', family: 6 };
  const { create } = fixture();
  const { dial, sockets } = simulateTls(v6.address);
  await connectImap(gmail, create, async () => [...ipv4, v6], dial);
  assert.deepEqual(sockets.map(s => s.options.host), [ipv4[0].address, v6.address]);
  const single = await connectImap(gmail, fixture().create, async () => [v6]);
  assert.equal(single.options.host, v6.address);
  assert.ok(single.options.connectionTimeout > 5000);
});

test('Gmail 并行握手超时或取消，释放所有连接，不发送认证信息', async () => {
  for (const abort of [false, true]) {
    const { dial, sockets } = simulateTls();
    const controller = new AbortController();
    const pending = connectImap({ ...gmail, signal: controller.signal, timeoutMs: 100 }, () => assert.fail(), async () => ipv4, dial);
    if (abort) setImmediate(() => controller.abort());
    await assert.rejects(pending, abort ? { name: 'AbortError' } : { code: 'CONNECT_TIMEOUT' });
    assert.equal(sockets.length, 2);
    assert.ok(sockets.every(socket => socket.destroyed));
  }
});

test('禁用重试时只用首选地址，代理连接不绕过代理', async () => {
  for (const proxy of [undefined, 'http://localhost:7890']) {
    const { create, attempts } = fixture();
    await connectImap({ ...gmail, retries: 0, proxy }, create, async () => ipv4, () => assert.fail());
    assert.equal(attempts[0].options.host, proxy ? gmail.host : ipv4[0].address);
  }
});

test('认证失败、证书失败和已连接后的问候超时不重试', async () => {
  for (const error of [{ authenticationFailed: true }, { code: 'CERT_HAS_EXPIRED' }, { code: 'GREETING_TIMEOUT' }]) {
    const { attempts, create } = fixture(error);
    await assert.rejects(connectImap(gmail, create, async () => ipv4, simulateTls(ipv4[0].address).dial), e => e === error);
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
  const { listImapFolders } = await import('../test-support/mail/imap.js');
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

test('并行 TLS 的单路网络重置不影响另一地址，证书错误立即终止', async () => {
  for (const code of ['ECONNRESET', 'CERT_HAS_EXPIRED']) {
    const { sockets, dial } = simulateTls(ipv4[1].address);
    const { attempts, create } = fixture();
    const pending = connectImap(gmail, create, async () => ipv4, options => {
      const socket = dial(options);
      if (options.host === ipv4[0].address) queueMicrotask(() => socket.emit('error', Object.assign(new Error(code), { code })));
      return socket;
    });
    if (code === 'ECONNRESET') {
      await pending;
      assert.equal(attempts.length, 1);
    } else {
      await assert.rejects(pending, { code });
      assert.equal(attempts.length, 0);
      assert.ok(sockets.every(s => s.destroyed));
    }
  }
});

test('Gmail 首轮两个地址均失败后重新解析，只在成功的第二轮登录一次', async () => {
  const { create, attempts } = fixture();
  const { dial, sockets } = simulateTls();
  let rounds = 0;
  await connectImap({ ...gmail, retries: 1 }, create, async () => {
    rounds++;
    return ipv4;
  }, options => {
    const socket = dial(options);
    queueMicrotask(() => rounds === 1
      ? socket.emit('error', { code: 'CONNECT_TIMEOUT' }) : socket.emit('secureConnect'));
    return socket;
  });
  assert.equal(rounds, 2);
  assert.equal(sockets.length, 4);
  assert.equal(attempts.length, 1);
});

test('直连建连失败且配置备用线路时才切换到代理', async () => {
  const { create, attempts } = fixture({ code: 'CONNECT_TIMEOUT' });
  const proxy = 'http://localhost:7890';
  await connectImap({ ...gmail, retries: 0, fallbackProxy: proxy }, create, async () => ipv4);
  assert.equal(attempts.length, 2);
  assert.ok(!attempts[0].options.proxy);
  assert.equal(attempts[1].options.proxy, proxy);
  assert.equal(attempts[1].options.host, gmail.host);
});
