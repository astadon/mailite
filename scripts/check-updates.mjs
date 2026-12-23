import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../test-support/server.js';
import { launchUiBrowser } from './ui-browser.mjs';

const dataDir = await mkdtemp(join(tmpdir(), 'mailite-updates-'));
const mailService = {
  async listFolders() {
    return Array.from({length: 40}, (_, i) => ({path: i ? 'Folder ' + i : 'INBOX', unread: 0}));
  },
  async listMessages() {
    return {messages: [], page: 1, total: 0, hasMore: false};
  },
};
const app = await createServer({ port: 0, dataDir, mailService });
const browser = await launchUiBrowser();
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.setDefaultTimeout(5000);
  await page.addInitScript(() => {
    window.calls = [];
    window.__TAURI_INTERNALS__ = {
      async invoke(cmd, args) {
        window.calls.push({cmd,args});
        if (cmd === 'check_update') {
          if (window.fail) throw 'network';
          if (!args.preview) return null;
          return {version:'0.2.8-beta.1',current:'0.2.7',date:'2026-12-24',size:1048576,notes:'<b>说明</b>'};
        }
        if (cmd === 'download_update') {
          if (window.bad) throw 'signature';
          return new Promise((resolve,reject) => {
            window.complete = resolve;
            window.cancel = () => reject('cancelled');
          });
        }
        if (cmd === 'cancel_update') window.cancel();
        if (cmd === 'install_update') throw 'install';
      },
    };
  });
  await page.goto(app.url);
  await page.locator('#onboarding').waitFor();
  await page.locator('#settings-btn').click();
  await page.locator('.pref-nav-item').last().click();
  const click = name => page.locator('#modal-root').getByRole('button',{name,exact:true}).click();
  const update = page.locator('#sidebar-update button');
  assert.equal(await update.isVisible(),false);
  await click('检查更新');
  await page.getByText(/已是最新版本/).waitFor();
  await page.evaluate(()=>window.fail=true);
  await click('检查更新');
  await page.getByText(/无法连接更新服务/).waitFor();
  await page.evaluate(()=>window.fail=false);
  await page.locator('[name=updateChannel]').selectOption('preview');
  await click('检查更新');
  assert.equal(await page.locator('.update-notes').textContent(),'<b>说明</b>');
  await click('跳过此版本');
  await click('检查更新');
  await click('立即更新');
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent('mailite-progress',{detail:[524288,1048576]})));
  await page.getByText(/50%/).waitFor();
  await click('取消下载');
  await page.evaluate(()=>window.bad=true);
  await click('立即更新');
  await page.getByText(/更新签名校验失败/).first().waitFor();
  assert.equal(await page.evaluate(()=>window.calls.some(c=>c.cmd==='install_update')),false);
  await page.evaluate(()=>window.bad=false);
  await click('重试下载');
  await click('后台下载');
  await page.locator('.settings .modal-close').click();
  assert.equal((await update.textContent()).trim(),'查看下载进度');
  await update.click();
  await page.getByRole('heading',{name:'正在下载更新'}).waitFor();
  await click('后台下载');
  await page.evaluate(()=>window.complete());
  await page.locator('#sidebar-update').getByRole('button',{name:'安装更新',exact:true}).click();
  await click('立即重启更新');
  await page.locator('.update-dialog .update-failed').waitFor();
  assert.equal(await page.evaluate(()=>window.calls.filter(c=>c.cmd==='install_update').length),1);
  await click('稍后安装');
  await page.locator('#settings-btn').click();
  await page.locator('.pref-nav-item').last().click();
  await page.locator('[name=updateAuto]').uncheck();
  await page.locator('.pref-status').filter({hasText:'已保存'}).waitFor();
  assert.equal(app.configStore.getPreferences().settings.updateAuto,false);
  await page.clock.install();
  await page.reload();
  await page.locator('#onboarding').waitFor();
  await page.clock.fastForward(31000);
  const checks = () => page.evaluate(()=>window.calls.filter(c=>c.cmd === 'check_update').length);
  assert.equal(await checks(),0);
  await page.locator('#settings-btn').click();
  await page.locator('.pref-nav-item').last().click();
  await page.locator('[name=updateAuto]').check();
  await page.locator('[name=updateFrequency]').selectOption('startup');
  await page.locator('.pref-status').filter({hasText:'已保存'}).waitFor();
  await page.locator('.settings .modal-close').click();
  await page.clock.fastForward(61000);
  await page.waitForFunction(()=>window.calls.some(c=>c.cmd === 'check_update'));
  assert.equal(await checks(),1);
  assert.equal(await page.locator('.update-dialog').count(),0);
  await page.clock.fastForward(61000);
  assert.equal(await checks(),1);
  assert.equal(await update.isVisible(),false);
  app.configStore.addAccount({
    label:'Test', provider:'custom', email:'test@example.org', secret:randomUUID(),
    imap:{host:'example.org',port:993,secure:true}, smtp:{host:'example.org',port:465,secure:true},
  });
  app.configStore.updatePreferences({settings:{updateSkip:'',updateLast:0}});
  await page.setViewportSize({width:1280,height:720});
  await page.reload();
  await page.locator('#folder-list button').last().waitFor({state:'attached'});
  await page.clock.fastForward(31000);
  const sidebarUpdate = page.locator('#sidebar #sidebar-update').getByRole('button',{name:'更新到 v0.2.8-beta.1'});
  await sidebarUpdate.waitFor();
  assert.equal(await page.locator('.update-dialog').count(),0);
  const sidebar = page.locator('#sidebar');
  const footerBefore = await sidebarUpdate.boundingBox();
  const scroll = await sidebar.locator('.sidebar-content').evaluate(list => {
    list.scrollTop = list.scrollHeight;
    return list.scrollTop;
  });
  assert.ok(scroll > 0);
  assert.equal((await sidebarUpdate.boundingBox()).y,footerBefore.y);
  assert.ok(footerBefore.y + footerBefore.height <= 720);
  await sidebarUpdate.click();
  await page.getByRole('heading',{name:'发现新版本'}).waitFor();
  await click('关闭');
  await page.setViewportSize({width:720,height:660});
  await page.locator('#sidebar-toggle').click();
  await sidebarUpdate.click();
  await page.getByRole('heading',{name:'发现新版本'}).waitFor();
  assert.deepEqual(errors,[]);
  console.log('更新检查、通道、跳过、取消、签名失败、后台下载、安装失败恢复、偏好保存和侧栏底部入口通过。');
} finally {
  await browser.close();
  await app.close();
  await rm(dataDir,{recursive:true,force:true});
}
