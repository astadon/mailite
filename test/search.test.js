import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchListPage } from '../test-support/mail/imap.js';
import { searchWindow } from '../test-support/mail/search.js';

const page = { page: 1, pageSize: 2, headerPage: {} };
function mailbox(ids) {
  const requests = [];
  const client = {
    mailbox: { get exists() { return ids.length; }, uidValidity: 12n },
    async search(query, options) {
      assert.equal(options.uid, true);
      requests.push({ query });
      const limit = query.uid ? Number(query.uid.split(':')[1]) : Infinity;
      return ids.filter(uid => uid <= limit);
    },
    async fetchOne(uid, fields, options) {
      requests.push({ uid, fields });
      assert.equal(options.uid, true);
      const seq = ids.indexOf(Number(uid)) + 1;
      return seq ? { uid: Number(uid), seq } : false;
    },
    async fetchAll(range, fields, options) {
      requests.push({ range, fields });
      const [start, end] = options.uid ? [] : range.split(':').map(Number);
      const uids = options.uid ? range : ids.slice(start - 1, end);
      return uids.map(uid => ({
        uid, flags: new Set(), envelope: { subject: '提案 ' + uid },
        bodyStructure: { type: 'application/pdf', disposition: 'attachment' },
        // 日期与 UID 顺序不同，不能直接把末行 UID 当作分页边界。
        internalDate: new Date(2026, 1, 20 - uid),
        source: fields.source ? Buffer.from('Content-Type: text/plain\r\n\r\npreview') : undefined,
      }));
    },
  };
  return { client, requests };
}

function nextPage(first, options = page) {
  return {
    ...options, page: 2,
    headerPage: { validity: first.validity, beforeUid: first.nextBeforeUid },
  };
}

test('高级搜索只取邮件头和附件标记，普通筛选和普通分页仍提供摘要', async () => {
  const { client, requests } = mailbox([1, 4, 6, 9]);
  for (const filters of [undefined, { subject: '提案' }]) {
    const result = await fetchListPage(client, { ...page, filters });
    assert.equal(result.validity, '12');
    assert.equal(result.nextBeforeUid, 6);
    assert(result.messages.every(row => row.hasAttachments && !row.snippet));
    const fields = requests.at(-1).fields;
    assert.equal(fields.source, undefined);
    assert(fields.envelope && fields.flags && fields.bodyStructure);
    const regular = await fetchListPage(client, { page: 2, pageSize: 2, filters });
    assert.equal(requests.at(-1).fields.source.maxLength, 8192);
    assert.deepEqual(regular.messages.map(row => row.uid), [1, 4]);
    assert(regular.messages.every(row => row.snippet === 'preview'));
  }
});

test('高级搜索翻页期间有新信或前页移除时不重读、不跳过，日期排序不影响游标', async () => {
  for (const filters of [undefined, { from: 'demo' }]) {
    for (const change of ['new', 'delete', 'deleteAnchor']) {
      const ids = [2, 4, 6, 8];
      const { client } = mailbox(ids);
      const first = await fetchListPage(client, { ...page, filters });
      assert.deepEqual(first.messages.map(row => row.uid), [6, 8]);
      assert.equal(first.hasMore, true);
      if (change === 'new') ids.push(10);
      if (change === 'delete') ids.pop();
      if (change === 'deleteAnchor') ids.splice(ids.indexOf(6), 1);
      const next = await fetchListPage(client, nextPage(first, { ...page, filters }));
      assert.deepEqual(next.messages.map(row => row.uid), [2, 4], change);
      assert.equal(next.hasMore, false);
    }
  }
});

test('翻页时邮箱 UIDVALIDITY 变化须重新查询，不能打开同 UID 的其他邮件', async () => {
  const { client, requests } = mailbox([1, 2, 3]);
  const first = await fetchListPage(client, page);
  client.mailbox.uidValidity = 13n;
  await assert.rejects(fetchListPage(client, nextPage(first)), { status: 409 });
  assert.equal(requests.length, 1);
});

test('空结果与 IMAP 拒绝搜索分开处理，均不抓取邮件内容', async () => {
  const { client, requests } = mailbox([]);
  const query = { ...page, flaggedOnly: true };
  const empty = await fetchListPage(client, query);
  assert.deepEqual(empty.messages, []);
  assert.equal(empty.hasMore, false);
  assert.equal(requests.length, 1);
  client.search = async () => false;
  await assert.rejects(fetchListPage(client, query), { status: 502 });
});

test('十万条搜索命中只读取当前页与少量边界值，输入数组保持升序', () => {
  let reads = 0;
  const matches = new Proxy(Array.from({ length: 100000 }, (_, i) => i * 2 + 2), {
    get(target, key) {
      if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
      return target[key];
    },
  });
  const middle = searchWindow(matches, 9, 20, 100001);
  assert.equal(middle.uids.length, 20);
  assert.equal(middle.uids[0], 100000);
  assert.equal(middle.uids.at(-1), 99962);
  assert(middle.hasMore);
  assert(reads < 45, '翻页不应扫描或复制全部命中');
  assert.deepEqual(searchWindow(matches, 5001, 20), { uids: [], hasMore: false });
  assert.deepEqual(searchWindow(matches, 2, 20, 6), { uids: [4, 2], hasMore: false });
  assert.equal(matches[0], 2);
});

test('查询取消后不再发出 IMAP 邮件头或正文请求', async () => {
  const { client, requests } = mailbox([1, 2, 3]);
  const controller = new AbortController();
  client.search = async () => {
    controller.abort();
    return [1, 2, 3];
  };
  await assert.rejects(fetchListPage(client, { ...page, search: '品牌' }, controller.signal), { name: 'AbortError' });
  await assert.rejects(fetchListPage(client, page, controller.signal), { name: 'AbortError' });
  assert.equal(requests.length, 0);
});

test('普通收件箱、未读和星标列表跨页保持 UID 边界，删除锚点后总数仍为整箱数量', async () => {
  for (const mode of [{ sync: {} }, { unreadOnly: true }, { flaggedOnly: true }, { search: '提案' }]) {
    for (const change of ['new', 'removed', 'anchor']) {
      const ids = [2, 4, 6, 8, 10, 12];
      const { client, requests } = mailbox(ids);
      const first = await fetchListPage(client, { page: 1, pageSize: 2, ...mode });
      assert.equal(first.nextBeforeUid, 10);
      if (change === 'new') ids.push(14);
      if (change === 'removed') ids.pop();
      if (change === 'anchor') ids.splice(ids.indexOf(10), 1);
      const request = { ...mode, page: 2, pageSize: 2, cursor: { beforeUid: first.nextBeforeUid, validity: first.validity } };
      const second = await fetchListPage(client, request);
      assert.deepEqual(second.messages.map(row => row.uid), [6, 8]);
      assert.equal(second.total, ids.length);
      assert.equal(second.nextBeforeUid, 6);
      assert.equal(requests.at(-1).fields.source.maxLength, 8192);
      const third = await fetchListPage(client, { ...request, page: 3, cursor: { beforeUid: 6, validity: second.validity } });
      assert.deepEqual(third.messages.map(row => row.uid), [2, 4]);
      assert.equal(third.hasMore, false);
      client.mailbox.uidValidity = 13n;
      await assert.rejects(fetchListPage(client, request), { status: 409 });
    }
  }
});

test('最早优先使用序号读取，翻页时即使锚点删除也不会漏信', async () => {
  const ids = [2,4,6,8,10];
  const { client,requests } = mailbox(ids);
  const options = { ...page, oldest:true };
  const first = await fetchListPage(client,options);
  assert.equal(requests[0].range,'1:2');
  assert.equal(first.nextBeforeUid,4);
  ids.splice(1,1);
  const second = await fetchListPage(client,nextPage(first,options));
  assert.deepEqual(second.messages.map(m=>m.uid).sort(),[6,8]);
  const last = await fetchListPage(client,nextPage(second,options));
  assert.deepEqual(last.messages.map(m=>m.uid),[10]);
  assert.equal(last.hasMore,false);
});
