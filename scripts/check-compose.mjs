// 浏览器通过真实本地 HTTP 服务提交表单，邮件协议由内存实现接管。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { launchUiBrowser } from './ui-browser.mjs';
import { createServer } from '../test-support/server.js';
import { normalizeOutgoingAttachments } from '../test-support/mail/smtp.js';

const dir = await mkdtemp(path.join(tmpdir(), 'mailite-compose-'));
const sent = [];
const transfers = [];
let releaseFirst;
const firstPending = new Promise(resolve => { releaseFirst = resolve; });
const service = {
  async listFolders() { return [{ path: 'INBOX', unread: 0 }]; },
  async listMessages() { return { messages: [], page: 1, total: 0, hasMore: false }; },
  async sendMessage(id, message) {
    sent.push({ id, ...message, attachments: normalizeOutgoingAttachments(message.attachments) });
    if (sent.length === 1) {
      await firstPending;
      throw Object.assign(new Error('暂时无法投递'), { status: 502 });
    }
    return { ok: true };
  },
};
const app = await createServer({ dataDir: dir, port: 0, mailService: service });
app.server.on('request', req => {
  if (req.url.endsWith('/send')) transfers.push({ bytes: Number(req.headers['content-length']), type: req.headers['content-type'] });
});
let browser;
try {
  const account = app.configStore.addAccount({
    email: 'studio@example.com', label: '设计工作室', provider: 'gmail', secret: randomUUID(),
    imap: { host: 'imap.example.com', port: 993, secure: true },
    smtp: { host: 'smtp.example.com', port: 465, secure: true },
  });
  browser = await launchUiBrowser();
  const page = await browser.newPage({ reducedMotion: 'reduce', viewport: { width: 1220, height: 770 } });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(app.url);
  await page.locator('#list-empty').waitFor();
  await page.evaluate(id => {
    localStorage.setItem('mailite:contacts:' + id, JSON.stringify([
      { name: 'Doe, Taylor', address: 'taylor@example.com' },
      { name: '林然', address: 'lin@example.com' },
    ]));
  }, account.id);
  await page.locator('#compose-btn').click();
  const modal = page.locator('[aria-labelledby="compose-title"]');
  const to = modal.locator('input[role=combobox]').first();
  const subject = modal.getByPlaceholder('邮件主题');
  const send = modal.locator('[type=submit]');
  const cc = modal.locator('input[role=combobox]').nth(1);
  const bcc = modal.locator('input[role=combobox]').nth(2);
  const text = modal.locator('textarea');
  const file = modal.locator('.attachment-input');
  const picked = modal.locator('.picked-attachment');
  const add = modal.locator('.attachment-add');
  const alert = modal.locator('.form-error');
  const content = '大家好，\n\n附件是本轮调整后的提案。请在周四前告诉我你的意见。\n\n谢谢！';
  const viewport = async (width, height, colorScheme = 'light') => {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const fits = await modal.evaluate(el => {
      const visible = node => {
        const r = node.getBoundingClientRect();
        return r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth &&
          node.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
      };
      return [...el.querySelectorAll('.modal-close, .modal-footer button, .form-error:not([hidden])')].every(visible) &&
        [el, el.querySelector('form'), el.querySelector('.modal-body')].every(node => node.scrollWidth <= node.clientWidth + 1);
    });
    assert(fits, `窗口 ${width}×${height} 的操作按钮或发送结果被裁切`);
  };
  assert.equal(await modal.locator('.compose-sender').textContent(), account.email);
  await to.fill('taylor');
  await modal.getByRole('option').waitFor();
  await to.press('ArrowDown');
  await to.press('Enter');
  const recipient = '"Doe, Taylor" <taylor@example.com>';
  assert.equal(await to.inputValue(), recipient + ', ');
  assert.equal(await to.getAttribute('aria-expanded'), 'false');
  await to.press('Enter');
  assert(await subject.evaluate(el => document.activeElement === el));
  await subject.fill('冬季品牌提案｜第三轮设计评审');
  await text.fill(content);
  await subject.press('Enter');
  assert(await text.evaluate(el => document.activeElement === el));
  await text.evaluate(el => {
    for (const key of ['Escape', 'Enter']) {
      el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, ctrlKey: true, isComposing: true }));
    }
  });
  assert.equal(await page.locator('.modal').count(), 1);
  assert.equal(transfers.length, 0);
  await modal.getByRole('button', { name: '添加抄送' }).click();
  await cc.fill('taylor');
  assert.equal(await cc.getAttribute('aria-expanded'), 'false', '不重复推荐其他栏已填写的联系人');
  await cc.fill('lin');
  await modal.getByRole('option', { name: /林然/ }).click();
  assert.equal(await cc.inputValue(), '林然 <lin@example.com>, ');
  await modal.getByRole('button', { name: '添加密送' }).click();
  await bcc.fill('missing-address');
  await send.click();
  await modal.getByText(/地址格式不正确/).waitFor();
  assert.equal(transfers.length, 0);
  await bcc.fill('');
  await bcc.evaluate(el => {
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: { getData: () => 'team@example.com\r\nadmin@example.com' },
    });
    el.dispatchEvent(event);
  });
  assert.equal(await bcc.inputValue(), 'team@example.com, admin@example.com');

  // 从正文拖入文件。固定修改时间便于模拟重复拖入同一文件。
  const drop = entries => text.evaluate((el, entries) => {
    const files = entries.map(([name, size]) => new File([new Uint8Array(size)], name, { lastModified: 1 }));
    for (const type of ['dragenter', 'dragover', 'drop']) {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', { value: { types: ['Files'], files } });
      if (el.dispatchEvent(event)) throw Error('拖放文件时未阻止默认的浏览器操作');
    }
  }, entries);
  const longName = '设计提案与评审记录'.repeat(10) + '.pdf';
  await drop([[longName, 42], [longName, 42], ['空文件.txt', 0]]);
  assert.equal(await picked.count(), 1);
  await modal.getByText(/已跳过同名/).waitFor();
  await modal.getByText(/已跳过空文件/).waitFor();
  assert.equal(await picked.locator('.name').getAttribute('title'), longName);
  await drop([[longName, 50], ['参考图.png', 128], ['超出数量.pdf', 1]]);
  assert.equal(await picked.count(), 3);
  assert(await add.isDisabled());
  await modal.getByText(/最多添加 3 个/).waitFor();
  await viewport(320, 480, 'dark');
  await viewport(390, 640);
  await viewport(960, 640, 'dark');
  await picked.first().getByRole('button').click();
  assert(await add.isEnabled());
  for (let i = 0; i < 2; i++) await picked.first().getByRole('button').click();
  const buffer = Buffer.alloc(10 * 1024 * 1024, 42);
  const filename = '品牌方案.pdf';
  await file.setInputFiles({ name: filename, mimeType: 'application/pdf', buffer });
  assert(await add.isDisabled());
  await drop([['超出大小.txt', 1]]);
  await modal.getByText(/超过 10 MB/).waitFor();
  assert.equal(await picked.count(), 1);
  await viewport(960, 640);

  const sending = page.waitForRequest(req => req.url().endsWith('/send'));
  const failed = page.waitForResponse(res => res.url().endsWith('/send'));
  await send.click();
  await sending;
  assert(await send.isDisabled());
  await modal.locator('form').evaluate(form => form.requestSubmit());
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.modal').count(), 1);
  releaseFirst();
  await failed;
  await alert.waitFor();
  assert.equal(sent.length, 1);
  assert.equal(await text.inputValue(), content);
  assert.equal(await picked.count(), 1);
  await viewport(320, 480, 'dark');
  await viewport(960, 640);
  const retry = page.waitForResponse(res => res.url().endsWith('/send'));
  await text.press('Control+Enter');
  await retry;
  await modal.waitFor({ state: 'detached' });
  assert.equal(sent.length, 2);
  assert.equal(transfers.length, 2);
  for (const transfer of transfers) {
    assert.match(transfer.type, /^multipart\/form-data;/);
    assert(transfer.bytes >= buffer.length && transfer.bytes < buffer.length + 2048);
  }
  for (const message of sent) {
    assert.equal(message.id, account.id);
    assert.equal(message.to, recipient);
    assert.equal(message.cc, '林然 <lin@example.com>');
    assert.equal(message.bcc, 'team@example.com, admin@example.com');
    assert.equal(message.text, content);
    assert.equal(message.attachments.length, 1);
    const [attachment] = message.attachments;
    assert.equal(attachment.filename, filename);
    assert.equal(attachment.contentType, 'application/pdf');
    assert(attachment.content.equals(buffer));
  }
  assert.deepEqual(errors, []);
  console.log(`写信回归通过，普通回车未发送，320–960px 窗口操作可见，模拟失败及重试保留原文和附件。10 MiB 附件的单次本地请求为 ${transfers[0].bytes} 字节。`);
} finally {
  releaseFirst();
  await browser?.close();
  await app.close();
  await rm(dir, { recursive: true, force: true });
}
