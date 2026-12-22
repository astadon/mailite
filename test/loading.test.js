import test from 'node:test';
import assert from 'node:assert/strict';
import { createReaderCache, mapLimited } from '../public/loading.js';

test('正文缓存合并请求，按账户、文件夹及远程图片策略隔离，未读强制回源', async () => {
  let calls = 0;
  const cache = createReaderCache(async () => ({ seen: true, text: String(++calls) }));
  const read = (id = 'a', folder = 'INBOX', allowRemoteImages = false, seen = true) =>
    cache.read(id, { folder, uid: 1, allowRemoteImages }, { seen, flagged: true });
  await Promise.all([read(), read()]);
  assert.equal((await read()).flagged, true);
  assert.equal(calls, 1);
  await read('b');
  await read('a', 'Trash');
  await read('a', 'INBOX', true);
  await read('a', 'INBOX', false, false);
  assert.equal(calls, 5);
  cache.clear();
  await read();
  assert.equal(calls, 6);
});

test('失败可重试，已过期缓存不复用', async () => {
  let count = 0;
  const cache = createReaderCache(async () => {
    if (++count === 1) throw Error('offline');
    return { seen: true };
  }, { ttl: 0 });
  const read = () => cache.read('a', { uid: 1 }, { seen: true });
  await assert.rejects(read(), /offline/);
  await read();
  await read();
  assert.equal(count, 3);
});

test('并发轮询限制为两个账户并保留结果顺序', async () => {
  let active = 0, max = 0;
  const result = await mapLimited([1, 2, 3, 4], 2, async n => {
    max = Math.max(max, ++active);
    await Promise.resolve();
    active--;
    return n * 2;
  });
  assert.equal(max, 2);
  assert.deepEqual(result, [2, 4, 6, 8]);
});

test('即时命中仅用于已读邮件，旧请求不会在清空后恢复缓存', async () => {
  let finish;
  const response = new Promise(resolve => { finish = resolve; });
  const cache = createReaderCache(async () => response);
  const options = { folder: 'INBOX', uid: 7, allowRemoteImages: true };
  const row = { seen: true, flagged: false };
  const pending = cache.read('demo', options, row);
  cache.clear();
  finish({ uid: 7, seen: true, text: '示例正文' });
  await pending;
  assert.equal(cache.getCached('demo', options, row), null);
  await cache.read('demo', options, row);
  assert.equal(cache.getCached('demo', options, { ...row, seen: false }), null);
  assert.equal(cache.getCached('demo', options, { ...row, flagged: true }).flagged, true);
  assert.equal(cache.getCached('demo', options, row).flagged, false);
  assert.equal(cache.getCached('demo', { ...options, folder: 'Archive' }, row), null);
  assert.equal(cache.getCached('other', options, row), null);
});

test('正文内存按字节淘汰，清除一个账号不影响其他账号', async () => {
  const cache = createReaderCache(async () => ({ seen: true, text: '文'.repeat(100) }), { maxBytes: 550 });
  const options = { folder: 'INBOX', uid: 2, validity: '12' };
  const row = { seen: true };
  for (const id of ['a', 'b', 'c']) await cache.read(id, options, row);
  assert.equal(cache.getCached('a', options, row), null);
  assert.ok(cache.bytes() <= 550);
  cache.clear('b');
  assert.ok(cache.getCached('c', options, row));
  cache.clear();
  assert.equal(cache.bytes(), 0);
});
