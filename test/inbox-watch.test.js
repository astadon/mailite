import assert from 'node:assert/strict';
import { once, EventEmitter } from 'node:events';
import net from 'node:net';
import { test } from 'node:test';
import { watchImapInbox } from '../test-support/mail/imap.js';
import { createInboxHub } from '../test-support/mail/inbox-watch.js';
import { mergeInboxHead } from '../public/pagination.js';

test('真实 ImapFlow 在只读收件箱进入 IDLE，忽略数量减少，取消后关闭连接', { timeout: 6000 }, async t => {
  const commands = [];
  const server = net.createServer(socket => {
    // 客户端取消 IDLE 时会直接关闭 TCP 连接。
    socket.on('error', error => assert.equal(error.code, 'ECONNRESET'));
    socket.write('* OK [CAPABILITY IMAP4rev1 IDLE] ready\r\n');
    let pending = '';
    socket.on('data', chunk => {
      const lines = (pending + chunk).split('\r\n');
      pending = lines.pop();
      for (const line of lines) {
        const [tag, command] = line.split(' ');
        commands.push(command);
        if (command === 'IDLE') {
          socket.write('+ idling\r\n* 1 EXISTS\r\n* 3 EXISTS\r\n');
          continue;
        }
        if (command === 'CAPABILITY') socket.write('* CAPABILITY IMAP4rev1 IDLE\r\n');
        if (command === 'LIST') socket.write('* LIST () "/" "INBOX"\r\n');
        if (command === 'EXAMINE') socket.write('* 2 EXISTS\r\n* OK [UIDVALIDITY 1] valid\r\n');
        socket.write(tag + ' OK completed\r\n');
      }
    });
  });
  const controller = new AbortController();
  t.after(async () => { controller.abort(); await new Promise(resolve => server.close(resolve)); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const events = [];
  const account = { email: 'fixture@example.org', secret: 'test-fixture', imap: { host: '127.0.0.1', port: server.address().port, secure: false } };
  await watchImapInbox(account, 2500, controller.signal, (count, ready) => {
    events.push([count, ready]);
    if (!ready) controller.abort();
  });
  assert.ok(commands.includes('EXAMINE') && commands.includes('IDLE'));
  assert.deepEqual(events, [[2, true], [3, false]]);
});

test('多窗口共用监听，账号停用和最后一个窗口关闭时释放连接', () => {
  const calls = [];
  const settings = { profiles: { b: { sync: false } } };
  const hub = createInboxHub({ getPreferences: () => ({ settings }), listAccounts: () => [{ id: 'a' }, { id: 'b' }] },
    { watchInbox(id, signal, notify) {
      calls.push({ id, signal, notify });
      return new Promise(resolve => signal.addEventListener('abort', () => resolve(true)));
    } });
  const subscribe = () => {
    const res = Object.assign(new EventEmitter(), { lines: [], writeHead() {}, write(line) { this.lines.push(line); }, end() {} });
    hub.subscribe(new EventEmitter(), res);
    return res;
  };
  try {
    const a = subscribe();
    const b = subscribe();
    assert.deepEqual(calls.map(c => c.id), ['a']);
    calls[0].notify(5, false);
    assert.equal(a.lines.at(-1), b.lines.at(-1));
    a.emit('close');
    assert.equal(calls[0].signal.aborted, false);
    settings.refresh = 0;
    hub.sync();
    assert.equal(calls[0].signal.aborted, true);
    settings.refresh = 60;
    hub.sync();
    b.emit('close');
    assert.equal(calls[1].signal.aborted, true);
  } finally { hub.close(); }
});

test('连续到信保留旧分页边界，缺口、混合删除或重建时改为补页', () => {
  const rows = (...ids) => ids.map(uid => ({ uid }));
  const state = { total: 7, page: 2, messages: rows(7,6,5,4), hasMore: true, listCursor: { validity: '1', beforeUid: 4 } };
  const first = { total: 8, validity: '1', messages: rows(9,7), nextBeforeUid: 7, hasMore: true };
  const merged = mergeInboxHead(first, state);
  assert.deepEqual(merged.messages, rows(9,7,6,5,4));
  assert.equal(merged.nextBeforeUid, 4);
  assert.equal(merged.page, 2);
  for (const patch of [{ total: 7 }, { validity: '2' }, { total: 9, messages: rows(10,9) }, { messages: rows(9,6), nextBeforeUid: 6 }]) {
    assert.equal(mergeInboxHead({ ...first, ...patch }, state), null);
  }
});
