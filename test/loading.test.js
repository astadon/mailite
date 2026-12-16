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
