import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../test-support/server.js';
import { sanitizeMailHtml } from '../test-support/security.js';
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
    const html = sanitizeMailHtml(`<style>
      .cta { display:inline-block; padding:10px 18px; background:#1457cb; color:#fff; }
      @media (max-width:480px) { .cta { padding:8px 12px; } }
      </style><div style="width:640px;min-width:640px;background:#fff">
      <img width="640" style="max-width:80px" alt="标志" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7">
      <table width="640" style="min-width:640px" cellspacing="0"><tr><td align="right">
      <a class="cta" href="${action.replace('&','&amp;')}"><span>取消订阅</span></a></td></tr></table></div>
      <a href="//example.com/a"><b>官网</b></a>
      <a href="mailto:stop@example.com?subject=unsubscribe">邮件退订</a>
      <a href="javascript:void(0)">无效链接</a>`).html + '<a class="cached-cta" href="https://example.com/cached-no-target">历史缓存按钮</a>';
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
  const dialog = page.locator('.account-modal');
  const provider = dialog.getByLabel('服务商', { exact: true });
  await provider.selectOption('126');
  assert.equal(await page.locator('.modal input[type=email]').getAttribute('placeholder'), '你的邮箱名@126.com');
  await page.locator('.modal input[type=email]').fill('demo' + '@126.com');
  assert.equal(await page.locator('.modal .provider-links a').getAttribute('href'), 'https://mail.126.com/');
  await provider.selectOption('163');
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme });
    await provider.selectOption('qq');
    await provider.focus();
    const controls = await dialog.locator('.modal-body > .field :is(select, input)').evaluateAll(nodes =>
      nodes.map(node => {
        const css = getComputedStyle(node);
        return [node.offsetHeight, node.offsetWidth, css.borderRadius, css.paddingLeft, css.fontSize];
      }));
    assert.equal(controls.length, 4);
    assert.equal(controls[0][0], 38);
    assert(controls.every(control => String(control) === String(controls[0])));
    await provider.selectOption('gmail');
    assert.equal(await dialog.locator('.provider-links > *').count(), 2);
  }
  await page.setViewportSize({ width: 320, height: 480 });
  await provider.selectOption('custom');
  await dialog.locator('.advanced input[type=number]').last().scrollIntoViewIfNeeded();
  assert(await dialog.evaluate(el => {
    const body = el.querySelector('.modal-body');
    const footer = el.querySelector('.modal-footer').getBoundingClientRect();
    return body.scrollTop > 0 && body.scrollWidth <= body.clientWidth &&
      footer.bottom <= innerHeight && footer.top >= body.getBoundingClientRect().bottom - 1;
  }));
  await page.setViewportSize({ width: 1280, height: 800 });
  await provider.selectOption('163');
  await page.emulateMedia({ colorScheme: 'light' });
  await page.locator('.modal input[type=email]').fill('demo' + '@163.com');
  await page.locator('.modal input[type=password]').fill('test-only');
  await page.getByRole('button', { name: '验证并添加' }).click();
  await page.locator('.account-main .netease').waitFor();
  const open = uid => page.locator(`.message-row[data-uid="${uid}"] .message-item`).click();
  await open(1);
  const frame = page.frameLocator('.mail-html');
  await frame.locator('table').waitFor();
  for (const width of [360, 820, 320, 820]) {
    await page.emulateMedia({ colorScheme: width <= 360 ? 'dark' : 'light' });
    const samples = await page.locator('.mail-html').evaluate(async (el, width) => {
      el.style.width = width + 'px';
      const doc = el.contentDocument;
      const samples = [];
      for (let i = 0; i < 8; i++) {
        await new Promise(resolve => requestAnimationFrame(resolve));
        if (i < 3) continue;
        const link = doc.querySelector('.cta');
        const style = getComputedStyle(link);
        samples.push([doc.body.scrollWidth, doc.querySelector('table').offsetWidth,
          Math.round(link.getBoundingClientRect().right), style.color, style.paddingLeft, doc.images[0].offsetWidth]);
      }
      return samples;
    }, width);
    const expected = Math.min(640, width);
    assert.deepEqual(samples, Array(5).fill([width, expected, expected - 1,
      'rgb(255, 255, 255)', width <= 480 ? '12px' : '18px', 80]));
  }
  await page.locator('.mail-html').evaluate(el => el.style.removeProperty('width'));
  const trigger = async (click, expected) => {
    const [popup] = await Promise.all([page.waitForEvent('popup'), click()]);
    await popup.waitForURL(expected);
    assert.equal(popup.url(), expected);
    assert.equal(await popup.evaluate(() => window.opener === null), true);
    await popup.close();
    assert.equal(page.url(), app.url + '/');
  };
  await trigger(() => frame.getByText('取消订阅').click(), action);
  await trigger(() => frame.getByText('历史缓存按钮').click(), 'https://example.com/cached-no-target');
  await trigger(() => frame.locator('a[href="https://example.com/a"]').press('Enter'), 'https://example.com/a');
  assert.equal(await frame.getByText('邮件退订').getAttribute('href'), 'mailto:stop@example.com?subject=unsubscribe');
  assert.equal(await frame.getByText('无效链接').getAttribute('href'), null);
  await open(2);
  await trigger(() => page.locator('.mail-text a').click(), 'https://example.com/plain');
  assert.equal(opened.length, 4);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('mailite-link-failed', { detail: 'https://example.com/plain' })));
  await page.getByRole('button', { name: '复制链接' }).waitFor();
  assert.deepEqual(errors, []);
  console.log('163 账户添加、正文宽度恢复、按钮配色、退订链接参数、回车打开、mailto、纯文本和打开失败提示通过。');
} finally {
  await browser.close();
  await app.close();
  await rm(dataDir, { recursive: true, force: true });
}
