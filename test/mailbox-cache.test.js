import assert from 'node:assert/strict';
import test from 'node:test';
import { createMailboxCache } from '../public/mailbox-cache.js';
import { fetchFirstPage } from '../test-support/mail/imap.js';

test('首次加载只取邮件头，已有 UID 只更新标志，新增 UID 单独补邮件头', async () => {
  const calls = [];
  const client = {
    mailbox: { uidValidity: 15n },
    async fetchAll(range, query, options) {
      calls.push({ range, query, options });
      const rows = [2, 3].map(uid => ({
        uid, flags: new Set(['\\Seen']), envelope: { subject: String(uid) },
      }));
      return options.uid ? rows.filter(row => range.includes(row.uid)) : rows;
    },
  };
  const range = { start: 1, end: 2 };
  const first = await fetchFirstPage(client, range);
  assert.equal(first[0].subject, '3');
  assert.equal(calls[0].query.source, undefined);
  const changed = await fetchFirstPage(client, range, { validity: '15', known: [1, 2] });
  assert.deepEqual(calls[1].query, { uid: true, flags: true });
  assert.deepEqual(calls[2].range, [3]);
  assert.deepEqual(changed[0], { uid: 2, unchanged: true, seen: true, flagged: false });
  assert.equal(changed[1].subject, '3');
  await fetchFirstPage(client, range, { validity: '15', known: [2, 3] });
  assert.equal(calls.length, 4);
  const reset = await fetchFirstPage(client, range, { validity: '14', known: [2, 3] });
  assert.equal(reset[0].subject, '3');
  assert.equal(calls[4].query.envelope, true);
});

test('首页预热与前台合并，增量更新保留摘要、移除消失的邮件，缓存隔离且到期', async () => {
  let now = 0;
  let count = 0;
  const cache = createMailboxCache({
    listFolders: async () => ({ folders: [{ path: 'INBOX' }] }),
    listMessages: async (id, { sync }) => {
      count++;
      if (count === 1) return { validity: '7', messages: [{ uid: 2, snippet: 'old' }, { uid: 1 }] };
      assert.deepEqual(sync, { validity: '7', known: [2, 1] });
      return { validity: '7', messages: [{ uid: 2, unchanged: true, seen: true }, { uid: 3 }] };
    },
  }, () => now);
  const args = ['a', 'INBOX', 20];
  await Promise.all([cache.refresh(...args), cache.refresh(...args)]);
  assert.equal(count, 1);
  assert.equal(cache.read('b', 'INBOX', 20), undefined);
  assert.equal(cache.read('a', 'Trash', 20), undefined);
  await cache.refresh(...args);
  assert.deepEqual(cache.read(...args).messages.map(m => m.uid), [3, 2]);
  assert.equal(cache.read(...args).messages[1].snippet, 'old');
  assert.equal(cache.read(...args).messages[1].seen, true);
  await cache.refreshFolders('a');
  assert.equal(cache.folders('a').length, 1);
  now = 60_000;
  assert.equal(cache.folders('a'), undefined);
  assert(cache.read(...args));
  now = 300_000;
  assert.equal(cache.read(...args), undefined);
});

test('账户变更时尚未返回的请求不能重新写入缓存', async () => {
  const cache = createMailboxCache({ listMessages: async () => ({ messages: [{ uid: 1 }] }) });
  const pending = cache.refresh('a', 'INBOX', 20);
  cache.invalidate('a');
  await pending;
  assert.equal(cache.read('a', 'INBOX', 20), undefined);
});

test('读信和星标更新保留首页，隔离同 UID 的其他账户，移动后清除', async () => {
  const cache = createMailboxCache({
    listMessages: async () => ({ messages: [{ uid: 1, seen: false, snippet: '摘要' }] }),
  });
  for (const id of ['a', 'b']) await cache.refresh(id, 'INBOX', 20);
  cache.updateFlags('a', 'INBOX', [1], { seen: true });
  cache.updateFlags('a', 'INBOX', [1], { flagged: true });
  assert.deepEqual(cache.read('a', 'INBOX', 20).messages[0],
    { uid: 1, seen: true, flagged: true, snippet: '摘要' });
  assert.equal(cache.read('b', 'INBOX', 20).messages[0].seen, false);
  cache.invalidate('a');
  assert.equal(cache.read('a', 'INBOX', 20), undefined);
  assert(cache.read('b', 'INBOX', 20));
});

test('增量同步复用未变化的邮件，标志变化时保留旧快照', async () => {
  const row = { uid: 7, seen: false, flagged: false, snippet: '预览' };
  let seen = false;
  const cache = createMailboxCache({
    listMessages: async (_, { sync }) => ({
      validity: '1', messages: sync.known.length ? [{ uid: 7, unchanged: true, seen, flagged: false }] : [row],
    }),
  });
  const refresh = async () => (await cache.refresh('a', 'INBOX', 20)).messages[0];
  const initial = await refresh();
  assert.equal(await refresh(), initial);
  seen = true;
  const changed = await refresh();
  assert.notEqual(changed, initial);
  assert.equal(initial.seen, false);
  assert.deepEqual(changed, { ...row, seen: true });
});

test('后台未读数同步到对应账户目录，不延长目录缓存时间', async () => {
  let now = 0;
  const cache = createMailboxCache({
    listFolders: async () => ({ folders: [{ path: 'INBOX', unread: 3 }, { path: 'Archive', unread: 5 }] }),
  }, () => now);
  await Promise.all(['a', 'b'].map(id => cache.refreshFolders(id)));
  now = 59000;
  cache.updateInboxUnread('a', 0);
  assert.deepEqual(cache.folders('a').map(folder => folder.unread), [0, 5]);
  assert.equal(cache.folders('b')[0].unread, 3);
  now = 60000;
  assert.equal(cache.folders('a'), undefined);
});
