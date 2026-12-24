import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../test-support/server.js';
import { launchUiBrowser } from './ui-browser.mjs';

const dataDir = await mkdtemp(join(tmpdir(), 'mailite-live-'));
let total = 80;
let push;
let stopped = false;
let requests = 0;
let failRefresh = false;
let deltas = 0;
let stalledRead;
let unread = 0;
const writes = [];
const nextWrite = async () => {
  for (let i = 0; i < 100 && !writes.length; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(writes.length, '未收到标志写入');
  return writes.shift();
};
let cancelled = false;
let remoteStar = false;
const row = uid => ({
  uid, subject: '测试邮件 ' + uid, from: { name: '发件人', address: 'test@example.org' },
  date: new Date(1700000000000 + uid * 60000).toISOString(), seen: uid !== 83, flagged: remoteStar && uid === 83, previewLoaded: true, snippet: '摘要',
});
const service = {
  watchInbox(id, signal, notify) {
    push = notify;
    notify(total, true);
    return new Promise(resolve => signal.addEventListener('abort', () => { stopped = true; resolve(true); }));
  },
  listFolders: () => [{ path: 'INBOX', unread }],
  listMessages(id, { page, pageSize, cursor, headerPage, sync }) {
    if (sync?.previews) return { previews: sync.previews.map(uid => ({ uid: Number(uid), snippet: '补充摘要', hasAttachments: true })) };
    requests++;
    if (failRefresh) throw new Error('IMAP 连接已断开，请重试。');
    if (sync?.afterUid) {
      deltas++;
      assert.equal(sync.validity, '7');
      assert.equal(sync.previousTotal, sync.afterUid);
      return { incremental: true, validity: '7', total, pageSize,
        messages: Array.from({ length: total - sync.afterUid }, (_, i) => ({ ...row(total - i), previewLoaded: false, snippet: '' })) };
    }
    const start = Number((cursor || headerPage)?.beforeUid || total + 1) - 1;
    const messages = Array.from({ length: Math.min(pageSize, start) }, (_, i) => row(start - i));
    return { messages, total, page, pageSize, validity: '7', nextBeforeUid: messages.at(-1)?.uid, hasMore: start > pageSize };
  },
  setMessageFlags(id, args) {
    return new Promise((resolve, reject) => writes.push({ args, resolve: () => resolve(args), reject: () => reject(Error('模拟失败')) }));
  },
  getMessage(id, { uid }, { signal }) {
    if (uid === 79 && !cancelled) {
      stalledRead = signal;
      return new Promise((_, reject) => signal.addEventListener('abort', () => {
        cancelled = true;
        reject(signal.reason);
      }));
    }
    return { ...row(uid), text: '正文内容 ' + uid, attachments: [], to: [] };
  },
};
const app = await createServer({ dataDir, port: 0, mailService: service });
let browser;
try {
  app.configStore.addAccount({ label: 'Live', provider: 'custom', email: 'test@example.org', secret: randomUUID(),
    imap: { host: 'example.org', port: 993, secure: true }, smtp: { host: 'example.org', port: 465, secure: true } });
  assert.equal((await fetch(app.url + '/api/inbox-events')).status, 403);
  browser = await launchUiBrowser();
  const page = await browser.newPage({ viewport: { width: 1300, height: 800 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.setDefaultTimeout(6000);
  await page.goto(app.url);
  const item = uid => page.locator('.message-row[data-uid="' + uid + '"]');
  await item(80).click();
  await page.locator('.reader-subject').waitFor();
  await page.locator('#load-more-btn').click();
  await item(41).waitFor({ state: 'attached' });
  await item(55).hover();
  await item(55).locator('.message-check').check();
  const anchor = await item(55).elementHandle();
  const top = () => anchor.evaluate(el => el.getBoundingClientRect().top);
  const y = await top();
  const before = requests;
  push(++total, false);
  push(++total, false);
  await item(82).waitFor({ state: 'attached' });
  assert.equal(requests, before + 1);
  assert.equal(await page.locator('.message-row').count(), 42);
  assert.equal(await top(), y);
  assert.equal(await item(55).locator('.message-check').isChecked(), true);
  assert.equal(await page.locator('.reader-subject').textContent(), row(80).subject);
  assert.match(await page.locator('#new-mail').textContent(), /2/);
  await item(82).locator('.message-attachment').waitFor({ state: 'attached' });
  assert.equal(await item(82).locator('.message-snippet').textContent(), '补充摘要');
  await page.locator('#new-mail').click();
  assert.equal(await page.locator('#message-list').evaluate(el => el.scrollTop), 0);
  await page.locator('#load-more-btn').click();
  await item(21).waitFor({ state: 'attached' });
  assert.equal(await page.locator('.message-row').count(), 62);
  await item(79).locator('.message-item').click();
  for (let i = 0; i < 40 && !stalledRead; i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(stalledRead);
  const previousRequests = requests;
  unread = 1;
  push(++total, false);
  await item(83).waitFor({ state: 'attached' });
  assert.equal(requests, previousRequests + 1);
  assert.equal(deltas, 2);
  assert.equal(cancelled, false);
  await page.waitForFunction(() => document.title.startsWith('(1)'));
  assert.match(await page.title(), /^\(1\)/, '读信时仍应更新未读数');
  await item(78).locator('.message-item').click();
  await page.getByText('正文内容 78', { exact: true }).waitFor();
  await item(83).waitFor({ state: 'attached' });
  assert.ok(cancelled, '切换后应中止旧正文请求');
  await item(79).locator('.message-item').click();
  await page.getByText('正文内容 79', { exact: true }).waitFor();
  const clickQuick = (uid, field) => item(uid).locator('.row-quick.is-' + field).evaluate(el => el.click());
  const hasClass = (uid, name) => item(uid).evaluate((el, name) => el.classList.contains('is-' + name), name);
  await item(83).locator('.message-item').click();
  const auto = await nextWrite();
  assert.equal(auto.args.validity, '7');
  assert.equal(auto.args.seen, true);
  await page.getByText('正文内容 83', { exact: true }).waitFor();
  assert.equal(await hasClass(83, 'unread'), false, '旧正文响应不能覆盖乐观已读');
  assert.doesNotMatch(await page.title(), /^\(/);
  auto.reject();
  await page.waitForFunction(() => document.title.startsWith('(1)'));
  assert.equal(await hasClass(83, 'unread'), true);
  await clickQuick(83, 'seen');
  const first = await nextWrite();
  await clickQuick(83, 'seen');
  assert.equal(await hasClass(83, 'unread'), true);
  assert.equal(writes.length, 0);
  first.resolve();
  const second = await nextWrite();
  assert.equal(second.args.seen, false);
  assert.equal(await hasClass(83, 'unread'), true, '较早响应不能覆盖新的点击');
  second.reject();
  await page.waitForFunction(() => !document.title.startsWith('('));
  assert.equal(await hasClass(83, 'unread'), false, '失败恢复服务器已确认状态');
  await clickQuick(83, 'star');
  const star = await nextWrite();
  assert.equal(await hasClass(83, 'flagged'), true);
  star.reject();
  await page.locator('.message-row[data-uid="83"]:not(.is-flagged)').waitFor({ state: 'attached' });
  remoteStar = true;
  push(total, false);
  await page.locator('.message-row[data-uid="83"].is-flagged.is-unread').waitFor({ state: 'attached' });
  assert.equal(await page.locator('.reader-toolbar [data-action="toggle-star"]').getAttribute('aria-label'), '取消星标');
  assert.equal(await page.locator('.reader-toolbar [data-action="toggle-seen"]').getAttribute('aria-label'), '标记为已读');
  unread = 0;
  push(--total, false);
  await item(83).waitFor({ state: 'detached' });
  assert.equal(await page.locator('.reader-subject').count(), 0);
  assert.equal(await item(55).locator('.message-check').isChecked(), true);
  failRefresh = true;
  await page.locator('#refresh-btn').click();
  const retry = page.locator('.toast-action').filter({ hasText: '重试' });
  await retry.waitFor();
  assert.equal(await item(55).locator('.message-check').isChecked(), true);
  failRefresh = false;
  const retryCount = requests;
  await retry.click();
  await retry.waitFor({ state: 'detached' });
  assert.ok(requests > retryCount);
  assert.equal(await item(55).locator('.message-check').isChecked(), true);
  await page.close();
  for (let i = 0; i < 40 && !stopped; i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(stopped, '关闭最后一个页面后应停止监听');
  assert.deepEqual(errors, []);
  console.log('实时插入、连续到信合并、阅读与勾选、滚动锚点、续页、取消旧正文、即时已读、连续点击与失败回滚通过');
} finally {
  await browser?.close();
  await app.close();
  await rm(dataDir, { recursive: true, force: true });
}
