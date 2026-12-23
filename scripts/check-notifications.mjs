import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../test-support/server.js';
import { launchUiBrowser } from './ui-browser.mjs';

const dataDir = await mkdtemp(join(tmpdir(), 'mailite-notifications-'));
const watchers = new Map();
const unread = new Map();
const mailService = {
  watchInbox(id, signal, notify) {
    watchers.set(id, notify);
    notify(unread.get(id), true);
    return new Promise(resolve => signal.addEventListener('abort', () => {
      watchers.delete(id);
      resolve(true);
    }, { once: true }));
  },
  async listFolders(id) {
    return [{ path: 'INBOX', unread: unread.get(id) }];
  },
  async listMessages(id, { page, pageSize }) {
    const total = unread.get(id);
    const messages = Array.from({ length: total }, (_, index) => ({
      uid: total - index, subject: '邮件 ' + (total - index), seen: false, previewLoaded: true,
    }));
    return { messages, page, pageSize, total, validity: '1', hasMore: false };
  },
};
const app = await createServer({ port: 0, dataDir, mailService });
let browser;
try {
  function add(label, email) {
    const account = app.configStore.addAccount({
      label, email, provider: 'custom', secret: randomUUID(),
      imap: { host: 'example.org', port: 993, secure: true },
      smtp: { host: 'example.org', port: 465, secure: true },
    });
    unread.set(account.id, 1);
    return account;
  }
  const work = add('工作邮箱', 'work@example.org');
  const personal = add('个人邮箱', 'personal@example.org');
  app.configStore.updatePreferences({
    notifications: true,
    settings: {
      startup: work.id, refresh: 600, preload: false, showFrom: false, showSubject: false,
      profiles: { [personal.id]: { notify: false, sync: true, color: '#123abc' } },
    },
  });
  browser = await launchUiBrowser();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.addInitScript(() => {
    window.mailNotifications = [];
    window.Notification = class {
      static permission = 'granted';
      constructor(title) { window.mailNotifications.push(title); }
    };
  });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(6000);
  await page.goto(app.url);

  const row = account => page.locator('.account-main[data-id="' + account.id + '"]');
  const badge = (account, count) => row(account).getByText(String(count), { exact: true }).waitFor();
  const arrive = async (account, count) => {
    const notify = watchers.get(account.id);
    assert.ok(notify, '账号应保持实时监听');
    unread.set(account.id, count);
    notify(count, false);
    await badge(account, count);
  };
  const notices = () => page.evaluate(() => window.mailNotifications.filter(title => title.startsWith('新邮件')));
  const dialog = page.locator('.modal.settings');
  const tab = name => dialog.getByRole('button', { name, exact: true }).click();
  const openNotifications = async () => {
    await page.locator('#settings-btn').click();
    await tab('消息通知');
  };
  const control = account => dialog.locator('#pref-account-notify-' + account.id);
  const saved = () => dialog.locator('.pref-status').getByText('已保存', { exact: true }).waitFor();
  const global = dialog.getByRole('switch', { name: '新邮件系统通知', exact: true });
  const paused = dialog.getByText(/总开关已关闭/);

  await Promise.all([badge(work, 1), badge(personal, 1)]);
  await openNotifications();
  assert.equal(await control(work).isChecked(), true);
  assert.equal(await control(personal).isChecked(), false);
  assert.equal(await dialog.getByText(personal.email, { exact: true }).count(), 1);
  await page.keyboard.press('Escape');
  await arrive(personal, 2);
  assert.deepEqual(await notices(), []);
  await arrive(work, 2);
  await page.waitForFunction(() => window.mailNotifications.includes('新邮件 · 工作邮箱'));
  assert.deepEqual(await notices(), ['新邮件 · 工作邮箱']);

  await openNotifications();
  await control(personal).check();
  await saved();
  assert.deepEqual(await notices(), ['新邮件 · 工作邮箱']);
  await global.uncheck();
  await paused.waitFor();
  await control(work).uncheck();
  await saved();
  await tab('账号管理');
  const workDetails = dialog.locator('.pref-account').filter({ hasText: work.email });
  await workDetails.locator('summary').click();
  assert.equal(await workDetails.getByRole('switch', { name: '新邮件通知' }).isChecked(), false);
  assert.deepEqual(app.configStore.getPreferences().settings.profiles[personal.id], {
    notify: true, sync: true, color: '#123abc',
  });

  await page.reload();
  await Promise.all([badge(work, 2), badge(personal, 2)]);
  await openNotifications();
  await paused.waitFor();
  assert.equal(await global.isChecked(), false);
  assert.equal(await control(work).isChecked(), false);
  assert.equal(await control(personal).isChecked(), true);
  await page.keyboard.press('Escape');
  await arrive(personal, 3);
  assert.deepEqual(await notices(), []);

  await openNotifications();
  await global.check();
  await paused.waitFor({ state: 'hidden' });
  await page.keyboard.press('Escape');
  await arrive(work, 3);
  await page.locator('.message-row[data-uid="3"]').waitFor();
  assert.deepEqual(await notices(), []);
  await arrive(personal, 4);
  await page.waitForFunction(() => window.mailNotifications.includes('新邮件 · 个人邮箱'));
  assert.deepEqual(await notices(), ['新邮件 · 个人邮箱']);

  await openNotifications();
  await tab('账号管理');
  const personalDetails = dialog.locator('.pref-account').filter({ hasText: personal.email });
  await personalDetails.locator('summary').click();
  await personalDetails.getByRole('switch', { name: '新邮件通知' }).uncheck();
  await saved();
  await tab('消息通知');
  assert.equal(await control(personal).isChecked(), false);
  await page.setViewportSize({ width: 320, height: 500 });
  assert.ok(await dialog.locator('.pref-panel').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  assert.deepEqual(errors, []);
  console.log('分账号通知、全局开关、同步设置、未读计数和持久化通过。');
} finally {
  await browser?.close();
  await app.close();
  await rm(dataDir, { recursive: true, force: true });
}
