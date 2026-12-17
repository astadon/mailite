// 所有网络请求均由测试接管，模拟两个账户具有相同的 UID。
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const browser = await chromium.launch({ channel: 'chrome' });
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  const errors = [];
  const requests = [];
  let sends = 0;
  let reads = 0;
  let releaseFolders, releaseRefresh;
  const foldersPending = new Promise(resolve => { releaseFolders = resolve; });
  const refreshPending = new Promise(resolve => { releaseRefresh = resolve; });
  let holdRefresh = false;
  let releaseFlag;
  const delayed = new Promise(resolve => { releaseFlag = resolve; });
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (url.href === 'https://images.example.com/mail.svg') {
      return route.fulfill({
        contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="32"><rect width="64" height="32"/></svg>',
      });
    }
    if (url.origin !== 'http://localhost:3789') return route.abort();
    if (path === '/') return route.fulfill({ path: 'public/index.html' });
    if (/^\/[\w-]+\.(js|css)$/.test(path)) return route.fulfill({ path: 'public' + path });
    const id = path.split('/')[3];
    const message = {
      uid: 1, folder: 'INBOX', subject: 'Test ' + id,
      from: { address: 'sender@example.com' }, date: '2026-01-01', seen: true,
      flagged: false, text: 'hello', to: [], cc: [], attachments: [],
    };
    requests.push(path + url.search);
    let json = {};
    if (path === '/api/session') json = { csrfToken: 'test' };
    if (path === '/api/accounts') {
      json.accounts = ['a', 'b'].map(id => ({ id, email: id + '.long-mail-address@example.com', provider: 'gmail' }));
    }
    if (path.endsWith('/folders') && id === 'a' && !url.search) await foldersPending;
    if (path.endsWith('/folders')) json.folders = [{ path: 'INBOX', name: 'INBOX', unread: 0 }];
    if (path.endsWith('/messages')) {
      json = { messages: [message], total: 1, page: 1, pageSize: 20, hasMore: false, validity: '9' };
      if (url.searchParams.has('previews')) {
        json = { previews: [{ uid: 1, snippet: '摘要 ' + id }] };
      } else if (url.searchParams.has('known')) {
        if (holdRefresh && id === 'b') await refreshPending;
        json.messages = [{ uid: 1, unchanged: true, seen: true, flagged: false }];
      }
    }
    if (path.endsWith('/messages/1')) {
      reads++;
      assert.equal(url.searchParams.get('allowRemoteImages'), '1');
      json = { ...message, html: '<img src="https://images.example.com/mail.svg" alt="远程图片">' };
    }
    if (path.endsWith('/flags')) {
      await delayed;
      json = { flagged: true };
    }
    if (path.endsWith('/send') && ++sends === 1) {
      return route.fulfill({ status: 502, json: { error: '超时' } });
    }
    await route.fulfill({ json });
  });
  await page.goto('http://localhost:3789');
  assert.equal(await page.locator('#unified, #remote-images, #local-drafts').count(), 0);
  await page.locator('.message-item').getByText('Test a').waitFor();
  await page.getByText('摘要 a').waitFor();
  releaseFolders();
  const click = selector => page.locator(selector).first().click();
  for (let i = 0; i < 2; i++) {
    await click('.message-item');
    await page.waitForSelector('[data-action="reply"]');
  }
  assert.equal(reads, 1);
  await page.mouse.move(0, 0);
  assert.equal(await page.locator('.reply-group button').count(), 3);
  assert.equal(await page.locator('.account-email').first().evaluate(el =>
    getComputedStyle(el).whiteSpace === 'nowrap' && el.scrollWidth > el.clientWidth &&
    el.closest('button').title === el.textContent), true);
  assert.equal(await page.locator('.message-check-wrap').evaluate(el => getComputedStyle(el).opacity), '0');
  await page.locator('.message-row').hover();
  await page.locator('.message-check').check();
  await page.mouse.move(0, 0);
  assert.equal(await page.locator('.message-check-wrap').evaluate(el => getComputedStyle(el).opacity), '1');
  await page.locator('.message-check').uncheck();
  for (const colorScheme of ['dark', 'light']) {
    await page.emulateMedia({ colorScheme });
    const paper = await page.locator('.reader-article').evaluate(el => getComputedStyle(el).backgroundColor);
    assert.equal(paper, colorScheme === 'dark' ? 'rgb(27, 32, 44)' : 'rgb(255, 255, 255)');
  }
  assert(await page.locator('.message-snippet').evaluate(el =>
    el.getBoundingClientRect().top >= el.previousElementSibling.getBoundingClientRect().bottom));

  const image = page.frameLocator('.mail-html').locator('img');
  await image.waitFor({ state: 'visible' });
  assert.equal(await image.evaluate(img => img.naturalWidth), 64);
  assert.equal(await page.locator('.blocked-banner, [data-action="show-images"]').count(), 0);
  await click('[data-action="reply"]');
  await page.waitForFunction(() => document.activeElement === document.querySelector('textarea'));
  await page.fill('textarea', 'saved reply');
  await click('.modal-close');
  await page.getByText('丢弃并关闭').waitFor();
  await page.keyboard.press('Escape');
  await page.getByText('丢弃并关闭').waitFor({ state: 'detached' });
  assert.equal(await page.inputValue('textarea'), 'saved reply');
  await click('button[type=submit]');
  await page.getByText(/发送结果暂时/).waitFor();
  assert.equal(await page.inputValue('textarea'), 'saved reply');
  await click('button[type=submit]');
  await page.waitForSelector('.modal', { state: 'detached' });
  assert.equal(sends, 2);
  assert.equal(await page.evaluate(() => Object.keys(localStorage).some(k => k.startsWith('mailite:draft:'))), false);

  const pending = page.waitForRequest(req => req.url().endsWith('/flags'));
  await click('[data-action="toggle-star"]');
  await pending;
  await click('[data-action="select-account"][data-id="b"]');
  await page.locator('.message-item').getByText('Test b').click();
  await page.locator('#reader').getByText('Test b').waitFor();
  assert(requests.some(url => url.includes('/b/messages/1')));
  const finished = page.waitForResponse(res => res.url().endsWith('/flags'));
  releaseFlag();
  await (await finished).finished();
  await click('#advanced');
  await page.fill('input[name=from]', 'sender@example.com');
  await page.fill('input[name=until]', '2026-01-31');
  await click('.inbox-search button');
  await page.locator('.mail-result').waitFor();
  assert(requests.some(url => url.includes('from=sender%40example.com') && url.includes('until=2026-01-31')));
  await page.check('[name=attachments]');
  await click('.inbox-search button');
  await page.getByText('已显示 0 封').waitFor();
  await click('.modal-close');
  assert.equal(await page.locator('.message-item.is-flagged').count(), 0);
  await page.waitForSelector('[data-action="reply"]');
  assert(requests.some(url => url.includes('allowRemoteImages=1')));
  await click('[data-action="select-account"][data-id="a"]');
  await page.locator('.message-item').getByText('Test a').waitFor();
  holdRefresh = true;
  const revalidated = page.waitForRequest(req => req.url().includes('/b/messages?') && req.url().includes('known=1'));
  const elapsed = await page.evaluate(async () => {
    const start = performance.now();
    document.querySelector('[data-action="select-account"][data-id="b"]').click();
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    if (!document.querySelector('.message-item')?.textContent.includes('Test b')) throw Error('缓存未及时显示');
    return Math.round(performance.now() - start);
  });
  await revalidated;
  releaseRefresh();
  console.log('切回账户到缓存列表绘制约 ' + elapsed + ' ms（模拟邮箱，刷新尚未返回）');
  assert(requests.some(url => url.includes('/b/folders?inboxOnly=1')));
  // 用两封邮件验证阅读、勾选和键盘定位互不覆盖。
  await page.route('**/messages?*', route => {
    const messages = [2, 1].map(uid => ({
      uid, subject: 'Row ' + uid, from: { address: 'sender@example.com' },
      date: '2026-01-01', seen: true, snippet: 'Preview',
    }));
    return route.fulfill({ json: { messages, total: 2, page: 1, pageSize: 20, hasMore: false } });
  });
  let finishFirst;
  const firstPending = new Promise(resolve => { finishFirst = resolve; });
  await page.route('**/messages/2?*', async route => {
    await firstPending;
    await route.fulfill({ json: { uid: 2, subject: 'Row 2', seen: true, text: 'Late reply' } });
  });
  await page.reload();
  const rows = page.locator('.message-row');
  await rows.first().locator('.avatar').click();
  assert.equal(await rows.first().locator('.message-item').getAttribute('aria-current'), 'true');
  await page.keyboard.press('ArrowDown');
  await page.waitForSelector('[data-action="reply"]');
  finishFirst();
  assert.equal(await rows.last().locator('.message-item').getAttribute('aria-current'), 'true');
  await rows.first().hover();
  await rows.first().locator('.message-check').check();
  assert.equal(await rows.evaluateAll(items => items.every(row =>
    getComputedStyle(row.querySelector('.avatar-wrap')).opacity === '1')), true);
  assert.equal(await page.locator('.is-open.is-checked').count(), 0);
  assert.equal(await page.locator('.message-row.is-checked').count(), 1);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.message-row.is-checked').count(), 0);
  await rows.last().locator('.avatar').click();
  await page.keyboard.press('u');
  assert.equal(await page.locator('.message-row:is(.is-open, .is-active)').count(), 0);
  await page.keyboard.press('ArrowUp');
  assert.equal(await rows.last().locator('.message-item:focus').count(), 1);
  await page.keyboard.press('Enter');
  assert.equal(await rows.last().locator('[aria-current="true"]').count(), 1);
  assert.deepEqual(errors, []);
  console.log('浏览器回归通过：正文缓存、关闭写信确认、发送失败与重试、跨账户延迟响应、当前文件夹高级搜索和默认加载远程图片。');
} finally {
  await browser.close();
}
