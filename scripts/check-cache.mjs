import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../test-support/server.js';
import { launchUiBrowser } from './ui-browser.mjs';

const dataDir = await mkdtemp(join(tmpdir(), 'mailite-cache-ui-'));
let online = true;
const reads = [];
const row = uid => ({
  uid, subject: '测试邮件 ' + uid, from: { name: '发件人', address: 'test@example.org' },
  date: new Date(1700000000000 + uid * 60000).toISOString(), seen: true, previewLoaded: true, snippet: '摘要',
});
const service = {
  supportsPrefetch: true,
  listFolders: () => [{ path: 'INBOX', unread: 3 }, { path: 'Archive', unread: 0 }],
  listMessages(id, { page, pageSize }) {
    if (!online) throw Error('offline');
    const messages = [3,2,1].map(uid => ({ ...row(uid), seen: false }));
    return { messages, page, pageSize, validity: '7', nextBeforeUid: 1, total: 3, hasMore: false };
  },
  getMessage(id, options) {
    reads.push(options);
    if (!online) throw Error('offline');
    return { ...row(options.uid), seen: false, text: '离线正文 ' + options.uid, attachments: [], to: [] };
  },
};
const app = await createServer({ dataDir, port: 0, mailService: service });
let browser;
try {
  app.configStore.addAccount({ label: 'Live', provider: 'custom', email: 'test@example.org', secret: randomUUID(),
    imap: { host: 'example.org', port: 993, secure: true }, smtp: { host: 'example.org', port: 465, secure: true } });
  assert.equal((await fetch(app.url + '/api/cache')).status, 403);
  browser = await launchUiBrowser();
  const page = await browser.newPage({ viewport: { width: 1300, height: 800 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.setDefaultTimeout(6000);
  await page.goto(app.url);
  const item = uid => page.locator('.message-row[data-uid="' + uid + '"]');
  await item(3).waitFor();
  for (let i = 0; i < 50 && reads.length < 3; i++) await page.waitForTimeout(100);
  assert.deepEqual(reads.map(r => r.uid), [3,2,1]);
  assert.ok(reads.every(r => r.prefetch && r.peek && r.validity === '7'));
  await page.waitForTimeout(100);
  online = false;
  await page.addInitScript(() => Object.defineProperty(navigator, 'onLine', { value: false }));
  await page.reload();
  await item(2).click();
  await page.getByText('离线正文 2', { exact: true }).waitFor();
  await page.locator('.folder-btn[data-path="Archive"]').click();
  await page.locator('.reader-subject').waitFor({ state: 'detached' });
  await page.locator('.folder-btn[data-path="INBOX"]').click();
  await page.getByText('离线正文 2', { exact: true }).waitFor();
  assert.equal(reads.length, 3);
  assert.deepEqual(errors, []);
  console.log('空闲预取 3 封、保持未读、离线重开并读取缓存正文通过。');
} finally {
  await browser?.close();
  await app.close();
  await rm(dataDir, { recursive: true, force: true });
}
