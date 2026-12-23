import assert from 'node:assert/strict';
import test from 'node:test';
import { ImapFlow } from 'imapflow';
import { fetchImapMessage, listImapFolders } from '../test-support/mail/imap.js';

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

test('预取只读取正文和引用图片，普通附件点击后单独下载，旧代次禁止写入', async t => {
  const { account, store } = setup(t, 'parts');
  const { downloadImapAttachment, updateImapFlags } = await import('../test-support/mail/imap.js');
  const proto = ImapFlow.prototype;
  const calls = [];
  proto.fetchOne.mock.mockImplementation(async () => ({
    uid: 7, flags: new Set(), size: 12000000, bodyStructure: { type: 'multipart/mixed', childNodes: [
      { type: 'text/html', part: '1', size: 50 },
      { type: 'image/png', id: '<logo>', part: '2', size: 20 },
      { type: 'application/pdf', part: '3', size: 11000000, dispositionParameters: { filename: 'example.pdf' } },
    ] },
  }));
  t.mock.method(proto, 'downloadMany', async (uid, parts) => {
    calls.push(parts);
    return { [parts[0]]: { content: Buffer.from(parts[0] === '1' ? '<p>正文</p><img src="cid:logo">' : 'data') } };
  });
  const request = { uid: 7, folder: 'INBOX', validity: '1' };
  const message = await fetchImapMessage(account, { ...request, prefetch: true });
  assert.match(message.html, /data:image\/png/);
  assert.deepEqual(calls, [['1'], ['2']]);
  const file = await downloadImapAttachment(account, { ...request, index: 1, part: '3' });
  assert.equal(file.filename, 'example.pdf');
  assert.deepEqual(calls[2], ['3']);
  await assert.rejects(updateImapFlags(account, { ...request, validity: '2', seen: true }), /重建/);
  assert.equal(store.mock.callCount(), 0);
});

test('预读结束后前台复用空闲连接，点击才标记已读', async t => {
  const { account, read, clients, store } = setup(t, 'reader-share');
  await fetchImapMessage(account, { folder: 'INBOX', uid: 7, prefetch: true });
  assert.equal(store.mock.callCount(), 0);
  await read(8);
  assert.equal(store.mock.callCount(), 1);
  assert.equal(clients.length, 1);
});
