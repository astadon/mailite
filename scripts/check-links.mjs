import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../src/server.js';
import { sanitizeMailHtml } from '../src/security.js';
import { launchUiBrowser } from './ui-browser.mjs';

const browser = await launchUiBrowser();
const dataDir = await mkdtemp(join(tmpdir(), 'mailite-links-'));
const opened = [];
const action = 'https://example.com/unsubscribe?token=x%2By%3D&list=2#confirm';
const messages = [1, 2].map(uid => ({ uid, seen: true, subject: '示例 ' + uid, from: { address: 'news@example.com' }, previewLoaded: true }));
const mailService = {
  async validateAccount(account) {
    assert.deepEqual(account.imap, { host: 'imap.163.com', port: 993, secure: true });
    assert.deepEqual(account.smtp, { host: 'smtp.163.com', port: 465, secure: true });
  },
  async listFolders() { return [{ path: 'INBOX', unread: 0 }]; },
  async listMessages() { return { messages, total: 2, page: 1, pageSize: 20, hasMore: false }; },
  async getMessage(id, { uid }) {
    const html = sanitizeMailHtml(`<a href="${action.replace('&','&amp;')}"><span>取消订阅</span></a>
      <a href="//example.com/a"><b>官网</b></a>
      <a href="mailto:stop@example.com?subject=unsubscribe">邮件退订</a>
      <a href="javascript:void(0)">无效链接</a>`).html;
    return { ...messages.find(m => m.uid === Number(uid)), text: '详情 https://example.com/plain', html: Number(uid) === 1 ? html : '', attachments: [], to: [], cc: [] };
  },
};
const app = await createServer({ port: 0, dataDir, mailService });
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.context().route('https://example.com/**', route => route.fulfill({ body: 'mock' }));
  page.on('popup', popup => opened.push(popup));
  await page.goto(app.url);
  await page.locator('#onboarding').waitFor();
  await page.locator('[data-provider="163"]').click();
  assert.equal(await page.locator('.modal select').inputValue(), '163');
  await page.locator('.modal input[type=email]').fill('demo' + '@163.com');
  await page.locator('.modal input[type=password]').fill('test-only');
  await page.getByRole('button', { name: '验证并添加' }).click();
  await page.locator('.account-main .netease').waitFor();
  const open = uid => page.locator(`.message-row[data-uid="${uid}"] .message-item`).click();
  await open(1);
  const frame = page.frameLocator('.mail-html');
  const trigger = async (click, expected) => {
    const [popup] = await Promise.all([page.waitForEvent('popup'), click()]);
    await popup.waitForURL(expected);
    assert.equal(popup.url(), expected);
    assert.equal(await popup.evaluate(() => window.opener === null), true);
    await popup.close();
    assert.equal(page.url(), app.url + '/');
  };
  await trigger(() => frame.getByText('取消订阅').click(), action);
  await trigger(() => frame.locator('a[href="https://example.com/a"]').press('Enter'), 'https://example.com/a');
  assert.equal(await frame.getByText('邮件退订').getAttribute('href'), 'mailto:stop@example.com?subject=unsubscribe');
  assert.equal(await frame.getByText('无效链接').getAttribute('href'), null);
  await open(2);
  await trigger(() => page.locator('.mail-text a').click(), 'https://example.com/plain');
  assert.equal(opened.length, 3);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('mailite-link-failed', { detail: 'https://example.com/plain' })));
  await page.getByRole('button', { name: '复制链接' }).waitFor();
  assert.deepEqual(errors, []);
  console.log('163 账户添加、退订链接参数、回车打开、mailto、纯文本和打开失败提示通过。');
} finally {
  await browser.close();
  await app.close();
  await rm(dataDir, { recursive: true, force: true });
}
