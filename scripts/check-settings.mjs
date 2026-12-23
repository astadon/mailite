import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../test-support/server.js';
import { launchUiBrowser } from './ui-browser.mjs';

const dataDir = await mkdtemp(join(tmpdir(), 'mailite-settings-'));
const reads = [], lists = [], errors = [], flags = [], deleted = [];
const message = { uid: 12, seen: false, subject: '测试', from: { address: 'sender@example.com' }, previewLoaded: true };
const mailService = {
  async validateAccount() {},
  async setMessageFlags(id,args) { flags.push(args); return {seen:args.seen}; },
  async deleteMessage(id,args) { deleted.push(args.uid); return {trash:'Trash', newUid:1}; },
  async listFolders() { return [{ path:'INBOX', unread:1 }]; },
  async listMessages(id, args) {
    lists.push(args);
    return { messages:[message,{...message,uid:13}], page:1, pageSize:args.pageSize, total:2, hasMore:false };
  },
  async getMessage(id,args) {
    reads.push(args);
    return { ...message, uid:args.uid, folder:'INBOX', text:'模拟正文', blockedRemoteImages:!args.allowRemoteImages };
  },
};
const browser = await launchUiBrowser();
const app = await createServer({ port:0,dataDir,mailService });
try {
  const page = await browser.newPage({viewport:{width:1280,height:810}});
  page.setDefaultTimeout(4500);
  page.on('pageerror',error => {errors.push(error.message);console.error(error.message);});
  await page.goto(app.url);
  await page.locator('#onboarding').waitFor();
  const dialog = page.locator('.modal.settings');
  const tab = n => dialog.locator('.pref-nav-item').nth(n).click();
  const field = name => dialog.locator('[name="'+name+'"]');
  const saved = () => dialog.locator('.pref-status').filter({hasText:'已保存'}).waitFor();
  await page.locator('#settings-btn').click();
  assert.equal(await dialog.locator('.pref-nav-item').count(),10);
  for (let n=0; n<10; n++) {
    await tab(n);
    assert.equal(await dialog.locator('h3').innerText(),await dialog.locator('[aria-current]').innerText());
  }
  await tab(5);
  await dialog.getByText('添加邮箱账号后可在这里设置通知。').waitFor();
  await tab(0);
  await field('language').selectOption('en');
  assert.equal(await dialog.locator('h3').innerText(),'General');
  assert.equal(await page.locator('#compose-btn').textContent(),'Compose');
  await field('language').selectOption('zh');
  await field('pageSize').selectOption('30');
  await field('refresh').selectOption('0');
  await tab(1);
  await dialog.locator('[data-mode=dark]').click();
  await field('bodySize').selectOption('19');
  assert.equal(await page.locator('html').getAttribute('data-theme'),'dark');
  if (process.env.MAILITE_SCREENSHOTS) await dialog.screenshot({path:'/tmp/mailite-settings-dark.png'});
  await tab(3);
  await field('seenDelay').selectOption('-1');
  await field('remote').uncheck();
  await field('oldest').check();
  await tab(4);
  await field('signature').fill('Test signature');
  await field('signature').blur();
  await field('cc').check();
  await tab(6);
  await field('proxy').selectOption('socks5');
  await field('scope').selectOption('selected');
  await field('port').fill('1080');
  await field('port').blur();
  await tab(8);
  await dialog.locator('.pref-key').nth(1).fill('w');
  await dialog.locator('.pref-key').nth(1).blur();
  await saved();
  await page.reload();
  await page.locator('#onboarding').waitFor();
  await page.keyboard.press('Control+,');
  assert.equal(await field('pageSize').inputValue(),'30');
  await tab(6);
  assert.equal(await field('port').inputValue(),'1080');
  await tab(1);
  await dialog.locator('[data-mode=light]').click();
  await saved();
  if (process.env.MAILITE_SCREENSHOTS) await dialog.screenshot({path:'/tmp/mailite-settings-light.png'});
  await page.setViewportSize({width:320,height:500});
  for(let n=0;n<10;n++) {
    await tab(n);
    assert(await dialog.locator('.pref-panel').evaluate(el => el.scrollWidth <= el.clientWidth+1),'panel '+n);
  }
  await page.keyboard.press('Escape');
  await page.setViewportSize({width:1280,height:800});
  await page.locator('[data-provider="163"]').click();
  await page.waitForFunction(()=>document.querySelector('.account-modal')?.contains(document.activeElement));
  await page.locator('.modal input[type=email]').fill('demo'+'@163.com');
  await page.locator('.modal input[type=password]').fill('test-only');
  assert.equal(await page.locator('.modal input[type=email]').inputValue(),'demo'+'@163.com');
  await page.getByRole('button',{name:'验证并添加'}).click();
  await page.locator('.message-item').first().click().catch(async error => {
    console.error('Settings fixture',lists.length,await page.locator('.form-error,.list-status,.toast').allTextContents());
    throw error;
  });
  await page.locator('.mail-text').waitFor();
  assert.equal(reads.at(-1).peek,true);
  assert.equal(reads.at(-1).allowRemoteImages,false);
  assert.equal(lists.at(-1).oldest,true);
  assert.equal(lists.at(-1).pageSize,30);
  assert.equal(await page.locator('.mail-text').evaluate(el=>getComputedStyle(el).fontSize),'19px');
  await page.getByText('仅本次加载远程图片').click();
  await page.locator('.mail-text').waitFor();
  assert.equal(reads.at(-1).allowRemoteImages,true);
  await page.keyboard.press('w');
  assert.match(await page.locator('.compose-modal textarea').inputValue(),/Test signature/);
  await page.keyboard.press('Escape');
  await page.locator('#settings-btn').click();
  await tab(1);
  await field('pane').selectOption('bottom');
  assert(await page.evaluate(()=>document.querySelector('.reader-pane').offsetTop > document.querySelector('.list-pane').offsetTop));
  await field('pane').selectOption('hidden');
  assert(await page.locator('.list-pane').isHidden());
  await field('pane').selectOption('right');
  await tab(3);
  await field('confirmDelete').uncheck();
  await field('seenDelay').selectOption('3');
  await saved();
  await page.keyboard.press('Escape');
  await page.locator('.reader-toolbar [data-action=delete-message]').click();
  await page.waitForFunction(()=>document.querySelector('.reader-article')?.dataset.uid==='13');
  await page.waitForResponse(r=>r.url().includes('/messages/13/flags'),{timeout:6500});
  assert.deepEqual(deleted,[12]);
  assert.deepEqual(flags.map(row=>row.uid),[13]);
  await page.locator('#settings-btn').click();
  await tab(2);
  await dialog.locator('summary').click();
  await dialog.getByText('测试连接').click();
  await dialog.locator('.pref-result').filter({hasText:'ms'}).waitFor();
  await tab(7);
  await dialog.locator('code').filter({hasText:'mailite-settings-'}).waitFor();
  await dialog.getByText('恢复默认',{exact:true}).click();
  await page.locator('.modal.narrow').getByText('恢复默认',{exact:true}).click();
  await page.waitForFunction(()=>document.documentElement.dataset.mode==='system');
  await tab(0);
  assert.equal(await field('pageSize').inputValue(),'20');
  await page.keyboard.press('Escape');
  await page.locator('.account-main').waitFor();
  assert.deepEqual(errors,[]);
  console.log('设置回归通过，覆盖全部分类、窄屏、持久化、手动已读、图片授权、快捷键、诊断和重置。');
} finally {
  await browser.close();
  await app.close();
  await rm(dataDir,{recursive:true,force:true});
}
