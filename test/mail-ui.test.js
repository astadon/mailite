import test from 'node:test';
import assert from 'node:assert/strict';
import { mergePage, resumePage } from '../public/pagination.js';
import { removeAccountData } from '../public/account-data.js';

test('多页删除后补齐前移邮件，重复 UID 和末页不触发无限翻页', () => {
  const rows = ids => ids.map(uid => ({ uid }));
  const left = rows([7, 5, 4]);
  const page = resumePage(left.length, 2);
  assert.equal(page, 2);
  const result = mergePage(left, rows([4, 3]), { total: 6 }, page, 2);
  assert.deepEqual(result.messages, rows([7, 5, 4, 3]));
  assert.equal(result.nextPage, 3);
  assert.equal(resumePage(4, 2), 3);
  const end = mergePage(result.messages, rows([2, 2]), { total: 6, hasMore: false }, 3, 2);
  assert.equal(end.hasMore, false);
  assert.equal(end.messages.length, 5);
});

test('删除账户清理旧版数据，不影响其他账户', () => {
  const values = new Map();
  const storage = {
    get length() { return values.size; },
    key: i => [...values.keys()][i],
    getItem: k => values.get(k),
    removeItem: k => values.delete(k),
  };
  for (const key of ['mailite:draft:a', 'mailite:draft:a:reply', 'mailite:draft:ab', 'mailite:contacts:a']) {
    values.set(key, 'legacy');
  }
  removeAccountData(storage, 'a');
  assert.deepEqual([...values.keys()], ['mailite:draft:ab']);
});
