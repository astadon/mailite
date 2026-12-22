import assert from 'node:assert/strict';
import test from 'node:test';
import { ImapFlow } from 'imapflow';
import { fetchImapMessage, listImapFolders } from '../src/mail/imap.js';

function setup(t, id) {
  const account = { id, email: 'reader@example.org', imap: { host: 'imap.example.org', port: 993, secure: true } };
  const clients = [];
  const proto = ImapFlow.prototype;
  t.mock.method(proto, 'connect', async function () {
    this.usable = true;
    clients.push(this);
  });
  t.mock.method(proto, 'close', function () {
    this.usable = false;
    this.emit('close');
  });
  t.mock.method(proto, 'getMailboxLock', async function () {
    this.mailbox = { uidValidity: 1n };
    return { release() {} };
  });
  t.mock.method(proto, 'fetchOne', async uid => ({
    uid: Number(uid), source: Buffer.from('Subject: test\r\n\r\nbody'), flags: new Set(),
  }));
  const store = t.mock.method(proto, 'messageFlagsAdd', async () => {});
  const read = (uid, signal) => fetchImapMessage(account, { uid, folder: 'INBOX' }, { signal });
  return { account, clients, store, read };
}

test('后台 STATUS 阻塞时正文独立完成，连续阅读复用专用连接', async t => {
  const { account, clients, read } = setup(t, 'reader-isolated');
  let finish;
  const wait = new Promise(resolve => { finish = resolve; });
  t.mock.method(ImapFlow.prototype, 'status', () => wait);
  const background = listImapFolders(account, { inboxOnly: true });
  assert.equal((await read(1)).text.trim(), 'body');
  assert.equal((await read(2)).uid, 2);
  assert.equal(clients.length, 2);
  finish({ unseen: 1 });
  await background;
});

test('空闲正文连接探活失败时重新登录一次，不重放已读写入', async t => {
  const { clients, read, store } = setup(t, 'reader-probe');
  await read(1);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 16000);
  const probe = t.mock.method(ImapFlow.prototype, 'noop', async () => {
    throw Object.assign(new Error('stale'), { code: 'ETIMEOUT' });
  });
  assert.equal((await read(2)).uid, 2);
  assert.equal(probe.mock.callCount(), 1);
  assert.equal(clients.length, 2);
  assert.equal(clients[0].usable, false);
  assert.equal(store.mock.callCount(), 2);
});

test('复用连接的 FETCH 断开只补读一次，禁用重试后不自动补读', async t => {
  const { clients, read, store, account } = setup(t, 'reader-retry');
  await read(1);
  clients[0].fetchOne = async () => { throw Object.assign(new Error('reset'), { code: 'ECONNRESET' }); };
  assert.equal((await read(2)).uid, 2);
  assert.equal(clients.length, 2);
  assert.equal(store.mock.callCount(), 2);
  account.network = { retries: 0 };
  await read(3);
  clients[2].fetchOne = clients[0].fetchOne;
  await assert.rejects(read(4), { code: 'ECONNRESET' });
  assert.equal(clients.length, 3);
});

test('取消慢正文会关闭专用连接，不标已读，不影响下一封', async t => {
  const { clients, read, store } = setup(t, 'reader-cancel');
  await read(1);
  const controller = new AbortController();
  clients[0].fetchOne = () => new Promise((_, reject) => {
    clients[0].once('close', () => reject(new Error('disconnected')));
    controller.abort();
  });
  await assert.rejects(read(2, controller.signal), { name: 'AbortError' });
  assert.equal(store.mock.callCount(), 1);
  assert.equal((await read(3)).uid, 3);
  assert.equal(clients.length, 2);
});

test('快速切信接管在途握手，旧请求不会读取正文', async t => {
  const { read, store } = setup(t, 'reader-handshake');
  let ready;
  const handshake = new Promise(resolve => { ready = resolve; });
  const connect = t.mock.method(ImapFlow.prototype, 'connect', async function () {
    await handshake;
    this.usable = true;
  });
  const controller = new AbortController();
  const first = read(1, controller.signal);
  controller.abort();
  await assert.rejects(first, { name: 'AbortError' });
  const second = read(2);
  ready();
  assert.equal((await second).uid, 2);
  assert.equal(connect.mock.callCount(), 1);
  assert.equal(store.mock.callCount(), 1);
  assert.equal(store.mock.calls[0].arguments[0], '2');
});
