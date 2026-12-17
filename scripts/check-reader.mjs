// 邮件、慢图片和故障均由测试模拟，无需连接真实邮箱。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { launchUiBrowser } from './ui-browser.mjs';

const browser = await launchUiBrowser();
try {
  const page = await browser.newPage({ viewport: { width: 1220, height: 770 } });
  page.setDefaultTimeout(5000);
  const csrfToken = randomUUID();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const requests = [];
  const messages = Array.from({ length: 12 }, (_, i) => ({
    uid: 12 - i, folder: 'INBOX', subject: '冬季品牌提案 · 第 ' + (i + 1) + ' 轮设计评审',
    date: new Date(Date.now() - i * 60000).toISOString(), seen: i === 0, flagged: false,
    from: { name: 'North Studio', address: 'design@example.com' },
    to: [{ address: 'team@example.com' }], cc: [], attachments: [],
    snippet: '更新了主视觉和移动端留白，请查看最新方案。', previewLoaded: true,
  }));
  messages[7].to = Array.from({ length: 36 }, (_, index) => ({ address: 'team' + index + '@example.com' }));
  let releaseImage, releaseBody;
  const slowImage = new Promise(resolve => { releaseImage = resolve; });
  const slowBody = new Promise(resolve => { releaseBody = resolve; });
  let fail = true;
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (url.href === 'https://images.example.com/slow.svg') {
      await slowImage;
      return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="420" height="320"><rect width="420" height="320" fill="#2563eb"/></svg>' });
    }
    if (url.origin !== 'http://localhost:3789') return route.abort();
    if (path === '/') return route.fulfill({ path: 'public/index.html' });
    if (/^\/[\w-]+\.(js|css)$/.test(path)) return route.fulfill({ path: 'public' + path });
    let json = {};
    if (path === '/api/session') json = { csrfToken };
    if (path === '/api/accounts') json.accounts = [{ id: 'demo', email: 'team@example.com', provider: 'gmail' }];
    if (path.endsWith('/folders')) json.folders = [{ path: 'INBOX', unread: 11 }, { path: 'Archive' }];
    if (path.endsWith('/messages')) json = { messages, total: 12, page: 1, pageSize: 20, hasMore: false, validity: '1' };
    const detail = path.match(/\/messages\/(\d+)$/);
    if (detail) {
      const uid = Number(detail[1]);
      requests.push(uid);
      if (uid === 5) await slowBody;
      if (uid === 4 && fail) return route.fulfill({ status: 503, json: { error: '邮件服务器暂时无响应，请稍后重试。' } });
      const html = uid === 12
        ? '<p>这段正文可以先读。</p><img src="https://images.example.com/slow.svg" alt="品牌提案"><p>正文末尾。</p>'
        : uid === 3 ? '<p>' + '窄窗口下的邮件正文需要正确换行。'.repeat(150) + '</p>' : '';
      json = { ...messages.find(row => row.uid === uid), seen: true, text: '邮件内容 ' + uid, html };
    }
    await route.fulfill({ json });
  });
  await page.goto('http://localhost:3789');
  const row = uid => page.locator(`.message-row[data-uid="${uid}"]`);
  const open = uid => row(uid).locator('.message-item').click();
  const imageRequest = page.waitForRequest('https://images.example.com/slow.svg');
  await open(12);
  await imageRequest;
  const start = Date.now();
  // 在图片请求保持挂起时检查前两帧，慢图不应阻塞文字和操作栏。
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await page.locator('.mail-html-frame.is-ready').count(), 1);
  assert.equal(await page.locator('.reader-footer-actions').isVisible(), true);
  const frame = page.frameLocator('.mail-html');
  assert.equal(await frame.getByText('这段正文可以先读。').isVisible(), true);
  assert.equal(await frame.locator('img').evaluate(img => img.complete), false);
  console.log('模拟远程图片尚未返回，正文和操作栏已可见，检查耗时', Date.now() - start, 'ms');
  releaseImage();
  await page.waitForFunction(() => document.querySelector('.mail-html').clientHeight >= 320);
  const original = await page.locator('.mail-html').elementHandle();
  await open(12);
  assert.equal(await original.evaluate(el => el.isConnected), true);
  await page.evaluate(() => {
    for (let i = 0; i < 6; i++) document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  });
  await page.getByText('邮件内容 6', { exact: true }).waitFor();
  assert.deepEqual(requests, [12, 6]);
  assert.equal(await page.locator('.message-row.is-unread').count(), 10);
  console.log('连续 6 次导航只新增 1 次正文请求，跳过的 5 封保留未读。');
  await open(5);
  const getTop = () => page.locator('.reader-subject').evaluate(el => el.getBoundingClientRect().top);
  const pos = await getTop();
  assert.equal(await page.locator('#reader').getAttribute('aria-busy'), 'true');
  assert.equal(await page.locator('.reader-actions [data-action]').count(), 0);
  const details = page.locator('.reader-recipients details');
  const summary = details.locator('summary');
  assert.equal(await summary.textContent(), '收件人（36）');
  assert.equal(await details.locator('.recipient-addresses').isVisible(), false);
  await summary.click();
  assert.equal(await details.locator('.recipient-addresses').isVisible(), true);
  releaseBody();
  await page.getByText('邮件内容 5', { exact: true }).waitFor();
  assert.equal(await getTop(), pos);
  assert.equal(await details.locator('.recipient-addresses').isVisible(), true);
  assert.equal(await page.locator('#reader').getAttribute('aria-busy'), null);
  await open(4);
  await page.locator('[data-action="retry-open-message"]').waitFor();
  assert.equal(await page.locator('.reader-subject').textContent(), messages[8].subject);
  assert.equal(await page.locator('.reader-error').isVisible(), true);
  await page.setViewportSize({ width: 320, height: 700 });
  await page.locator('.reader-error').waitFor({ state: 'visible' });
  assert.equal(await page.locator('.reader-actions').evaluate(el => el.clientHeight <= 40), true);
  await page.setViewportSize({ width: 1220, height: 770 });
  fail = false;
  await page.locator('[data-action="retry-open-message"]').click();
  await page.getByText('邮件内容 4', { exact: true }).waitFor();
  await open(3);
  await page.locator('.mail-html-frame.is-ready').waitFor();
  const frameHeight = () => page.locator('.mail-html').evaluate(el => el.clientHeight);
  const height = await frameHeight();
  await page.setViewportSize({ width: 1800, height: 770 });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.waitForFunction(previous => document.querySelector('.mail-html').clientHeight < previous, height);
  const heights = await page.locator('.mail-html').evaluate(async el => {
    const samples = [];
    for (let i = 0; i < 5; i++) {
      await new Promise(resolve => requestAnimationFrame(resolve));
      samples.push([el.clientHeight, el.contentDocument.body.scrollHeight]);
    }
    return samples;
  });
  assert(heights.every(([view, body]) => Math.abs(view - body) <= 1), JSON.stringify(heights));
  assert.equal(new Set(heights.map(([view]) => view)).size, 1);
  console.log('扩大窗口前后正文高度', height, await frameHeight());
  await page.locator('#reader').evaluate(el => { el.scrollTop = 180; });
  await open(3);
  assert.equal(await page.locator('#reader').evaluate(el => el.scrollTop), 180);
  // 命中缓存时应直接显示，避免短暂插入骨架和禁用工具栏。
  await open(4);
  assert.equal(await page.locator('.mail-text').textContent(), '邮件内容 4');
  assert.equal(requests.filter(uid => uid === 4).length, 2);
  await page.evaluate(() => {
    for (const key of ['ArrowDown', 'ArrowDown', 'u']) {
      document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    }
  });
  await page.locator('.reader-placeholder').waitFor();
  await page.waitForTimeout(180);
  assert.equal(requests.includes(2), false);
  assert.equal(await page.locator('.reader-placeholder svg').count(), 1);
  assert.equal(await page.locator('#reader').getAttribute('aria-busy'), null);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
