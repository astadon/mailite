import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../test-support/server.js';
import { launchUiBrowser } from './ui-browser.mjs';

const dataDir = await mkdtemp(join(tmpdir(), 'mailite-performance-'));
let imageRequests = 0;
let known;
let cancelled = false;
let stall = false;
const row = uid => ({
  uid, subject: '邮件 ' + uid, seen: true, previewLoaded: true, snippet: '摘要 ' + uid,
  from: { name: '发件人', address: 'test@example.org' }, date: new Date(1700000000000 + uid * 60000).toISOString(),
});
const service = {
  listFolders: () => [{ path: 'INBOX' }, { path: 'Archive' }],
  listMessages(id, { folder, page, pageSize, sync }, { signal }) {
    if (folder === 'Archive' && stall) return new Promise((_, reject) => {
      signal.addEventListener('abort', () => { cancelled = true; reject(signal.reason); }, { once: true });
    });
    if (page === 1) known = sync?.known?.map(Number);
    const messages = Array.from({ length: pageSize }, (_, i) => row(1000 - (page - 1) * pageSize - i));
    return { messages, page, pageSize, total: 1000, validity: '5', nextBeforeUid: messages.at(-1).uid, hasMore: page * pageSize < 1000 };
  },
  getMessage(id, { uid }) {
    return { ...row(uid), html: uid === 1000 ? '<img src="https://images.example.org/sample.png" alt="图片">' : '', text: '正文 ' + uid };
  },
};
const app = await createServer({ dataDir, port: 0, mailService: service });
let browser;
try {
  app.configStore.addAccount({ label: 'Test', provider: 'custom', email: 'test@example.org', secret: randomUUID(),
    imap: { host: 'example.org', port: 993, secure: true }, smtp: { host: 'example.org', port: 465, secure: true } });
  app.configStore.updatePreferences({ settings: { pageSize: 50, more: false } });
  browser = await launchUiBrowser();
  const page = await browser.newPage({ viewport: { width: 1300, height: 800 } });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('https://images.example.org/sample.png', route => {
    imageRequests++;
    return route.fulfill({ path: 'src-tauri/icons/32x32.png', contentType: 'image/png', headers: { 'Cache-Control': 'no-store' } });
  });
  const item = uid => page.locator('.message-row[data-uid="' + uid + '"] .message-item');
  await page.goto(app.url);
  await item(1000).click();
  await page.frameLocator('.mail-html').locator('img').waitFor();
  await page.waitForFunction(() => document.querySelector('.mail-html').contentDocument.images[0].naturalWidth === 32);
  await item(999).click();
  await page.getByText('正文 999', { exact: true }).waitFor();
  await item(1000).click();
  await page.frameLocator('.mail-html').locator('img').waitFor();
  assert.equal(await page.frameLocator('.mail-html').locator('img').evaluate(el => el.naturalWidth), 32);
  assert.equal(imageRequests, 1);
  await page.reload();
  await page.waitForFunction(() => !document.querySelector('#message-list').hasAttribute('aria-busy') &&
    document.querySelector('.message-row'));
  assert.equal(known?.length, 50);
  for (let pageNumber = 2; pageNumber <= 20; pageNumber++) {
    const response = page.waitForResponse(res => new URL(res.url()).searchParams.get('page') === String(pageNumber));
    await page.locator('#load-more-btn').evaluate(el=>el.click());
    await response;
    await page.waitForFunction(() => !document.querySelector('#message-list').hasAttribute('aria-busy'));
  }
  const list = page.locator('#message-list');
  await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await item(1).waitFor();
  const count = await page.locator('.message-row').count();
  assert.ok(count < 60);
  await item(1).click();
  await page.getByText('正文 1', { exact: true }).waitFor();
  await list.evaluate(el => { el.scrollTop = 0; });
  await item(1000).waitFor();
  await page.keyboard.press('ArrowUp');
  await page.getByText('正文 2', { exact: true }).waitFor();
  await item(2).waitFor();
  stall = true;
  const pending = page.waitForRequest(req => new URL(req.url()).searchParams.get('folder') === 'Archive' && req.url().includes('/messages?'));
  await page.locator('.folder-btn[data-path="Archive"]').click();
  await pending;
  await page.locator('.folder-btn[data-path="INBOX"]').click();
  for (let i = 0; i < 40 && !cancelled; i++) await page.waitForTimeout(50);
  assert.ok(cancelled);
  assert.deepEqual(errors, []);
  console.log('重启复用 50 个 UID，切换文件夹取消旧请求，图片重复打开只下载一次。1000 封邮件滚动到底部时挂载', count, '行。');
} finally {
  await browser?.close();
  await app.close();
  await rm(dataDir, { recursive: true, force: true });
}
