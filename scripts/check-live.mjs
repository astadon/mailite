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
let stalledRead;
let unread = 0;
let cancelled = false;
const row = uid => ({
  uid, subject: '测试邮件 ' + uid, from: { name: '发件人', address: 'test@example.org' },
  date: new Date(1700000000000 + uid * 60000).toISOString(), seen: true, previewLoaded: true, snippet: '摘要',
});
const service = {
  watchInbox(id, signal, notify) {
    push = notify;
    notify(total, true);
    return new Promise(resolve => signal.addEventListener('abort', () => { stopped = true; resolve(true); }));
  },
  listFolders: () => [{ path: 'INBOX', unread }],
  listMessages(id, { page, pageSize, cursor, headerPage }) {
    requests++;
    const start = Number((cursor || headerPage)?.beforeUid || total + 1) - 1;
    const messages = Array.from({ length: Math.min(pageSize, start) }, (_, i) => row(start - i));
    return { messages, total, page, pageSize, validity: '7', nextBeforeUid: messages.at(-1)?.uid, hasMore: start > pageSize };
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
  await page.waitForTimeout(450);
  assert.equal(requests, previousRequests, '正文读取中暂缓实时刷新');
  assert.match(await page.title(), /^\(1\)/, '读信时仍应更新未读数');
  await item(78).locator('.message-item').click();
  await page.getByText('正文内容 78', { exact: true }).waitFor();
  await item(83).waitFor({ state: 'attached' });
  assert.ok(cancelled, '切换后应中止旧正文请求');
  await item(79).locator('.message-item').click();
  await page.getByText('正文内容 79', { exact: true }).waitFor();
  await page.close();
  for (let i = 0; i < 40 && !stopped; i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(stopped, '关闭最后一个页面后应停止监听');
  assert.deepEqual(errors, []);
  console.log('实时插入、连续到信合并、阅读与勾选、滚动锚点、续页、取消旧正文和后台让路通过');
} finally {
  await browser?.close();
  await app.close();
  await rm(dataDir, { recursive: true, force: true });
}
