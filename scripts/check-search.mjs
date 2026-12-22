// 隔离模拟邮箱和延迟响应，不连接真实邮件服务器。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { launchUiBrowser } from './ui-browser.mjs';

const browser = await launchUiBrowser();
let releaseSlow, releaseRefresh;
const slow = new Promise(resolve => { releaseSlow = resolve; });
const refresh = new Promise(resolve => { releaseRefresh = resolve; });
try {
  const page = await browser.newPage({ viewport: { width: 960, height: 640 }, reducedMotion: 'reduce' });
  page.setDefaultTimeout(5000);
  const csrfToken = randomUUID();
  const errors = [];
  const primary = [];
  const advanced = [];
  const reads = [];
  let waitForHome = false;
  let failNext = true;
  const row = (uid, subject, hasAttachments = false) => ({
    uid, subject, folder: 'INBOX', date: new Date(Date.now() - uid * 60000).toISOString(),
    from: { name: '林然', address: 'studio@example.com' }, to: [{ address: 'team@example.com' }],
    previewLoaded: true, seen: uid % 2 === 0, flagged: uid % 3 === 0, hasAttachments,
  });
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (url.origin !== 'http://localhost:3789') return route.abort();
    if (path === '/') return route.fulfill({ path: 'public/index.html' });
    if (/^\/[\w-]+\.(js|css)$/.test(path)) return route.fulfill({ path: 'public' + path });
    const params = url.searchParams;
    let json = {};
    if (path === '/api/session') json = { csrfToken };
    if (path === '/api/accounts') json.accounts = [{ id: 'a', email: 'team@example.com', provider: 'gmail' }];
    if (path.endsWith('/folders')) json.folders = [{ path: 'INBOX', unread: 1 }];
    if (path.endsWith('/messages')) {
      if (params.get('headersOnly') === '1') {
        advanced.push(Object.fromEntries(params));
        const number = Number(params.get('page'));
        const term = params.get('subject') || '';
        if (term === '旧查询') await slow;
        if (term === '失效' && number === 2) return route.fulfill({ status: 409, json: { error: '文件夹已重建，请重新搜索。' } });
        if (term === '品牌' && number === 2 && failNext) {
          failNext = false;
          return route.fulfill({ status: 502, json: { error: '模拟网络中断' } });
        }
        const start = 500 - (number - 1) * 20;
        const messages = Array.from({ length: 20 }, (_, i) =>
          row(start - i, term + '提案 · ' + (i + 1), term === '附件' ? number === 4 && !i : i === 0));
        if (term === '品牌' && number === 2) messages.unshift(row(481, '重复行'));
        json = { messages, page: number, pageSize: 20, hasMore: number < (term === '附件' ? 4 : 2),
          validity: '21', nextBeforeUid: start - 19 };
      } else {
        primary.push(Object.fromEntries(params));
        const search = params.get('search');
        if (!search && waitForHome && !params.has('unreadOnly')) await refresh;
        json = { messages: [row(1, search || '首页邮件')], page: 1, total: 1, hasMore: false, validity: '21' };
      }
    }
    const detail = path.match(/\/messages\/(\d+)$/);
    if (detail) {
      const uid = Number(detail[1]);
      reads.push(uid);
      json = { ...row(uid, '打开搜索命中'), seen: true, text: '搜索结果正文' };
    }
    await route.fulfill({ json });
  });
  await page.goto('http://localhost:3789');
  const input = page.locator('#search-input');
  const inbox = page.locator('.message-item');
  const unread = page.locator('#unread-toggle');
  const dialog = page.locator('.search-dialog');
  const subject = dialog.locator('[name=subject]');
  const submit = dialog.locator('[type=submit]');
  const results = dialog.locator('.mail-result');
  const more = dialog.locator('.search-more');
  const attachments = dialog.locator('[name=attachments]');
  const feedback = dialog.getByRole('status');
  await inbox.getByText('首页邮件').waitFor();

  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.keyboard.press('Control+f');
  assert(await input.evaluate(el => document.activeElement === el));
  await input.evaluate(el => {
    el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    el.value = 'pin';
    el.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true }));
  });
  await page.waitForTimeout(450);
  assert.equal(primary.length, 1, '候选拼音不发起查询');
  await input.evaluate(el => {
    el.value = '品牌';
    el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    el.dispatchEvent(new InputEvent('input', { bubbles: true }));
  });
  await unread.click();
  await inbox.locator('.message-subject').getByText('品牌').waitFor();
  await page.waitForTimeout(420);
  assert.equal(primary.length, 2);
  assert.equal(primary[1].search, '品牌');
  assert.equal(primary[1].unreadOnly, '1');
  await input.press('ArrowDown');
  assert(await inbox.evaluate(el => document.activeElement === el));
  await unread.click();
  await page.locator('#message-list:not([aria-busy]) .message-item').waitFor();
  waitForHome = true;
  const nextRefresh = page.waitForRequest(req => req.url().includes('/messages?') && req.url().includes('fast=1'));
  await page.locator('#search-clear').click();
  await nextRefresh;
  assert(await inbox.getByText('首页邮件').isVisible(), '清除时先展示首页缓存');
  assert(await input.evaluate(el => document.activeElement === el));
  releaseRefresh();
  await page.locator('#message-list:not([aria-busy])').waitFor();

  await input.fill('保留条件');
  await input.press('Enter');
  await inbox.locator('.message-subject').getByText('保留条件').waitFor();
  await page.locator('#advanced').focus();
  await page.keyboard.press('Control+Shift+f');
  await page.waitForFunction(() => document.activeElement?.name === 'subject');
  const startY = (await subject.boundingBox()).y;
  await subject.fill('旧查询');
  const old = page.waitForRequest(req => new URL(req.url()).searchParams.get('subject') === '旧查询');
  await submit.click();
  await old;
  assert(await submit.isDisabled());
  await subject.fill(' 品牌 ');
  await dialog.locator('[name=since]').fill('2026-12-12');
  await dialog.locator('[name=until]').fill('2026-12-01');
  await submit.click();
  await dialog.getByText(/起始日不能晚于/).waitFor();
  releaseSlow();
  await dialog.locator('[name=until]').fill('2026-12-17');
  await subject.press('Enter');
  await results.first().waitFor();
  assert.equal(advanced.length, 2);
  assert.equal(advanced.at(-1).subject, '品牌');
  assert.equal(advanced.at(-1).until, '2026-12-17');
  assert.equal(await results.count(), 20);
  assert(Math.abs((await subject.boundingBox()).y - startY) < 1, '结果出现时搜索条件不跳动');
  assert.equal(await results.locator('mark').count(), 20);
  await attachments.check();
  assert.equal(await results.count(), 1);
  await attachments.uncheck();
  assert.equal(await results.count(), 20);
  assert.equal(advanced.length, 2, '本地切换附件不重复拉取');
  await results.first().evaluate(el => { window.initialResult = el; });
  await more.click();
  await dialog.getByText('模拟网络中断').waitFor();
  assert.equal(await results.count(), 20);
  await more.click();
  await results.nth(39).waitFor();
  assert.equal(await results.count(), 40);
  assert(await results.first().evaluate(el => el === window.initialResult));
  assert.deepEqual(advanced.slice(2).map(item => [item.page, item.beforeUid, item.validity]),
    [['2', '481', '21'], ['2', '481', '21']]);
  await subject.focus();
  await subject.press('ArrowDown');
  assert(await results.first().evaluate(el => el === document.activeElement));
  await page.keyboard.press('ArrowDown');
  assert(await results.nth(1).evaluate(el => el === document.activeElement));
  await page.keyboard.press('ArrowUp');
  const beforeOpen = primary.length;
  await page.keyboard.press('Enter');
  await page.locator('#reader').getByText('搜索结果正文').waitFor();
  assert.equal(primary.length, beforeOpen);
  assert.equal(await input.inputValue(), '保留条件');
  assert.deepEqual(reads, [500]);

  await page.locator('#advanced').click();
  await subject.fill('附件');
  await attachments.check();
  const beforeScan = advanced.length;
  await submit.click();
  await feedback.getByText(/已检查 60 封/).waitFor();
  assert.equal(advanced.length - beforeScan, 3);
  await more.click();
  await results.first().waitFor();
  assert.equal(await results.count(), 1);
  assert.equal(await results.first().getAttribute('data-uid'), '440');
  await subject.fill('失效');
  assert.equal(await results.count(), 0);
  await submit.click();
  await more.click();
  await feedback.getByText(/文件夹已重建/).waitFor();
  assert.equal(await results.count(), 0);
  await dialog.locator('[type=reset]').click();
  assert.equal(await subject.inputValue(), '');
  assert(!await attachments.isChecked());
  assert(await feedback.isHidden());

  for (const [width, height, colorScheme] of [[1220, 770, 'light'], [960, 640, 'dark'], [390, 640, 'light'], [320, 480, 'dark']]) {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme });
    await subject.fill('品牌');
    await submit.click();
    await results.first().waitFor();
    assert(await dialog.evaluate(el => {
      const nodes = [el, ...el.querySelectorAll('.modal-body, form, .mail-tools, .inbox-results, .search-feedback')];
      return nodes.every(node => node.scrollWidth <= node.clientWidth + 1);
    }), `${width}×${height} 出现横向滚动`);
    await dialog.locator('[type=reset]').click();
  }
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  assert.deepEqual(errors, []);
  console.log('搜索回归通过，拼音选词加筛选仅请求 1 次，保留分页节点，打开结果无需重载列表，覆盖迟到响应、附件扫描、重试和窄窗口。');
} finally {
  releaseSlow();
  releaseRefresh();
  await browser.close();
}
