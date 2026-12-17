// 使用本地模拟分页，记录真实 DOM 节点的去留，避免用机器相关的耗时作门槛。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { launchUiBrowser } from './ui-browser.mjs';

const browser = await launchUiBrowser();
try {
  const page = await browser.newPage({ viewport: { width: 1220, height: 760 } });
  page.setDefaultTimeout(5000);
  const csrfToken = randomUUID();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const now = Date.now();
  let refreshed = false;
  let failRefresh = false;
  let holdPage = false;
  let pageRequests = 0;
  let pageFailure = 0;
  const boundaries = [];
  let releasePage;
  const delayedPage = new Promise(resolve => { releasePage = resolve; });
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (url.origin !== 'http://localhost:3789') return route.abort();
    if (path === '/') return route.fulfill({ path: 'public/index.html' });
    if (/^\/[\w-]+\.(js|css)$/.test(path)) return route.fulfill({ path: 'public' + path });
    let json = {};
    if (path === '/api/session') json = { csrfToken };
    if (path === '/api/accounts') json.accounts = [{ id: 'demo', email: 'team@example.com', provider: 'gmail' }];
    if (path.endsWith('/folders')) {
      if (failRefresh) return route.fulfill({ status: 502, json: { error: '连接超时，请检查网络。' } });
      json.folders = [{ path: 'INBOX', unread: refreshed ? 1 : 3 }, { path: 'Archive' }];
    }
    if (path.endsWith('/messages')) {
      const number = Number(url.searchParams.get('page'));
      if (failRefresh) return route.fulfill({ status: 503, json: { error: '模拟网络中断' } });
      if (number > 1) {
        boundaries.push([url.searchParams.get('beforeUid'), url.searchParams.get('validity')]);
        if (pageFailure) return route.fulfill({ status: pageFailure, json: { error: '加载下一页超时，请检查网络。' } });
      }
      if (holdPage && number === 2) {
        pageRequests++;
        await delayedPage;
      }
      const messages = Array.from({ length: 20 }, (_, index) => {
        const uid = 300 - (number - 1) * 20 - index + Number(refreshed);
        return {
          uid, subject: '项目进度更新 · ' + uid, snippet: '查看本周的设计进度与后续安排。',
          from: { name: '设计协作小组', address: 'design@example.com' },
          seen: uid % 3 !== 0, flagged: refreshed && uid === 299, previewLoaded: true,
          date: new Date(now - (301 - uid) * 60000).toISOString(),
        };
      });
      json = { messages, page: number, total: 220, pageSize: 20, hasMore: number < 11, validity: '1', nextBeforeUid: messages.at(-1).uid };
    }
    await route.fulfill({ json });
  });
  await page.goto('http://localhost:3789');
  const rows = page.locator('.message-row');
  await rows.nth(19).waitFor({ state: 'attached' });
  const first = rows.first();
  const top = () => first.evaluate(el => el.getBoundingClientRect().top);
  for (const [width, colorScheme] of [[901, 'dark'], [390, 'light'], [1220, 'light']]) {
    await page.setViewportSize({ width, height: 760 });
    await page.emulateMedia({ colorScheme });
    const before = await top();
    await first.hover();
    await first.locator('.message-check').check();
    assert.equal(await top(), before);
    assert.equal(await page.locator('#batch-bar').evaluate(el => el.scrollWidth <= el.clientWidth), true);
    assert.equal(await page.locator('.list-head-actions').isVisible(), false);
    await page.keyboard.press('Escape');
    assert.equal(await top(), before);
  }
  const before = await top();
  await first.hover();
  await first.locator('.message-check').check();
  const shift = await top() - before;
  await rows.nth(4).locator('.message-check').click({ modifiers: ['Shift'] });
  assert.equal(await page.locator('.message-row.is-checked').count(), 5);
  await rows.nth(2).locator('.message-check').click({ modifiers: ['Shift'] });
  assert.equal(await page.locator('.message-row.is-checked').count(), 2);
  await page.keyboard.press('Escape');
  const list = page.locator('#message-list');
  // 刷新时顶部插入一封，并修改现有邮件的星标，原有选择和阅读位置应保留。
  const anchored = page.locator('.message-row[data-uid="296"]');
  await anchored.hover();
  await anchored.locator('.message-check').check();
  await list.evaluate(el => { el.scrollTop = 322; });
  const original = await anchored.elementHandle();
  const y = await anchored.evaluate(el => el.getBoundingClientRect().top);
  const inbox = page.locator('.folder-btn[data-path="INBOX"]');
  const oldInbox = await inbox.elementHandle();
  await inbox.focus();
  refreshed = true;
  await page.locator('#refresh-btn').evaluate(el => el.click());
  await page.locator('.message-row[data-uid="301"]').waitFor({ state: 'attached' });
  assert.equal(await original.evaluate(el => el.isConnected), true);
  assert.equal(await anchored.evaluate(el => el.getBoundingClientRect().top), y);
  assert.equal(await anchored.locator('.message-check').isChecked(), true);
  assert.equal(await page.locator('.message-row[data-uid="299"] .row-quick.is-star').getAttribute('title'), '取消星标');
  await inbox.locator('.unread-badge').filter({ hasText: /^1$/ }).waitFor();
  assert.ok(await oldInbox.evaluate(el => el === document.activeElement));
  failRefresh = true;
  await page.locator('#refresh-btn').click();
  await page.getByText(/刷新失败，已保留当前邮件/).waitFor();
  const warning = page.locator('#folder-warning');
  await warning.waitFor();
  assert.match(await warning.innerText(), /目录未更新/);
  assert.equal(await page.locator('.folder-btn').count(), 2);
  assert.ok(await oldInbox.evaluate(el => el.isConnected));
  failRefresh = false;
  await warning.locator('button').focus();
  await page.keyboard.press('Enter');
  await warning.waitFor({ state: 'hidden' });
  assert.ok(await oldInbox.evaluate(el => el === document.activeElement));
  assert.equal(await original.evaluate(el => el.isConnected), true);
  assert.equal(await anchored.evaluate(el => el.getBoundingClientRect().top), y);
  assert.equal(await anchored.locator('.message-check').isChecked(), true);
  await page.keyboard.press('Escape');
  await list.evaluate(el => {
    window.removed = 0;
    new MutationObserver(records => {
      for (const record of records) window.removed += record.removedNodes.length;
    }).observe(el, { childList: true });
    el.querySelector('.message-item').focus();
  });
  const more = page.locator('#load-more-btn');
  pageFailure = 502;
  await more.evaluate(el => el.click());
  await page.locator('.load-more.has-error').waitFor();
  assert.equal(await more.textContent(), '重试加载');
  assert.equal(await rows.count(), 20);
  assert.equal(await page.locator('.message-item:focus').count(), 1);
  await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(boundaries.length, 1);
  await list.evaluate(el => { el.scrollTop = 0; });
  pageFailure = 0;
  const start = Date.now();
  for (let number = 2; number <= 11; number++) {
    await page.locator('#load-more-btn').evaluate(el => el.click());
    await rows.nth(number * 20 - 1).waitFor({ state: 'attached' });
  }
  const result = await page.evaluate(() => ({
    removed: window.removed, focus: document.activeElement.dataset.uid,
  }));
  console.log({ shift, ...result, elapsed: Date.now() - start });
  assert.deepEqual(boundaries.slice(0, 3), [['282', '1'], ['282', '1'], ['262', '1']]);
  assert.equal(result.removed, 0);
  assert.equal(result.focus, '301');
  assert.equal(await rows.count(), 220);
  await page.locator('#select-all').click();
  await page.getByRole('button', { name: '选择前 100 封' }).click();
  assert.equal(await page.locator('.message-row.is-checked').count(), 100);
  await rows.nth(100).locator('.message-check').click();
  assert.equal(await rows.nth(100).locator('.message-check').isChecked(), false);
  assert.equal(await page.locator('.message-row.is-checked').count(), 100);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.message-row.is-checked').count(), 0);
  // 键盘到达末行时滚动已发起预取，按下方向键应等待并进入下一页。
  holdPage = true;
  await page.reload();
  await rows.nth(19).waitFor({ state: 'attached' });
  const nextPage = page.waitForRequest(req => new URL(req.url()).searchParams.get('page') === '2');
  await page.keyboard.press('ArrowUp');
  await nextPage;
  await page.keyboard.press('ArrowDown');
  releasePage();
  await page.locator('.message-row[data-uid="281"] .message-item:focus').waitFor();
  assert.equal(pageRequests, 1);
  assert.equal(await rows.count(), 40);
  await rows.first().locator('.message-check').check({ force: true });
  await inbox.click();
  assert.equal(await rows.count(), 40);
  assert.ok(await rows.first().locator('.message-check').isChecked());
  failRefresh = true;
  await page.locator('#refresh-btn').click();
  await page.locator('#refresh-btn:not([aria-busy])').waitFor();
  assert.equal(await rows.count(), 40);
  assert.ok(await rows.first().locator('.message-check').isChecked());
  failRefresh = false;
  const secondPageRow = rows.nth(24);
  await secondPageRow.locator('.message-check').check({ force: true });
  const position = await list.evaluate(el => el.scrollTop);
  for (const status of [502, 0]) {
    pageFailure = status;
    const request = page.waitForRequest(req => req.url().includes('headersOnly=1') && req.url().includes('beforeUid=282'));
    await page.locator('#refresh-btn').click();
    await request;
    await page.locator('#refresh-btn:not([aria-busy])').waitFor();
    assert.equal(await rows.count(), 40);
    assert.ok(await secondPageRow.locator('.message-check').isChecked());
    assert.equal(await list.evaluate(el => el.scrollTop), position);
  }
  pageFailure = 409;
  await more.click();
  await page.waitForFunction(() => document.querySelectorAll('.message-row').length === 20);
  assert.equal(await page.locator('.message-row.is-checked').count(), 0);
  pageFailure = 0;
  // 冷启动两处同时失败时，列表重试应一起恢复目录，不能留下失效的侧栏。
  failRefresh = true;
  await page.reload();
  await warning.waitFor();
  const retryList = page.locator('[data-action="retry-load"]');
  await retryList.waitFor();
  assert.equal(await page.locator('.folder-skeleton').count(), 0);
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme });
    for (const box of [warning, page.locator('#list-status .state-box')]) {
      assert.ok(await box.evaluate(el => el.scrollWidth <= el.clientWidth));
    }
  }
  failRefresh = false;
  await retryList.click();
  await warning.waitFor({ state: 'hidden' });
  await inbox.waitFor();
  await rows.nth(19).waitFor({ state: 'attached' });
  assert.deepEqual(errors, []);
  console.log('列表回归通过，已验证分页复用、刷新锚点、连续勾选、选择上限与不同窗口的布局。');
} finally {
  await browser.close();
}
