import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaults, quietNow, validateSettings } from '../public/preferences.js';
import { ConfigStore } from '../test-support/config.js';
import { networkFor } from '../test-support/mail/network.js';
import { createReaderCache } from '../public/loading.js';
import { createMailboxCache } from '../public/mailbox-cache.js';
import { MailService } from '../test-support/mail/service.js';

test('设置按字段合并，拒绝非法值与快捷键冲突，重置保留账号和凭据', t => {
  const dataDir = mkdtempSync(join(tmpdir(),'mailite-test-'));
  t.after(()=>rmSync(dataDir,{recursive:true,force:true}));
  const store = new ConfigStore({dataDir});
  const account = store.addAccount({provider:'custom',email:'demo@example.com',secret:'test-fixture',imap:{},smtp:{},signature:'Example'});
  store.updatePreferences({settings:{theme:'dark',profiles:{[account.id]:{sync:false}}}});
  store.updatePreferences({settings:{refresh:0}});
  for (const patch of [{refresh:1},{port:0},{proxy:'invalid'},{keys:{j:'k'}},{host:'a@b'}, {credentials:'bad'}, {profiles:{a:{secret:'test-invalid'}}}]) {
    assert.throws(()=>store.updatePreferences({settings:patch}));
  }
  const loaded = new ConfigStore({dataDir});
  assert.equal(loaded.getPreferences().settings.theme,'dark');
  assert.equal(loaded.getPreferences().settings.refresh,0);
  loaded.updatePreferences({settings:structuredClone(defaults)});
  assert.deepEqual(loaded.getPreferences().settings,defaults);
  assert.equal(loaded.getAccountWithSecret(account.id).secret,'test-fixture');
  assert.equal(loaded.getAccount(account.id).signature,'Example');
  assert.doesNotThrow(()=>validateSettings({keys:{j:'n'}}));
});

test('勿扰时段可跨午夜，结束时立即恢复',()=>{
  const prefs = {...defaults, quiet:true};
  const at = h => quietNow(prefs,new Date(2026,1,1,h));
  assert.deepEqual([at(21),at(22),at(0),at(7),at(8)],[false,true,true,true,false]);
  prefs.start='09:00'; prefs.end='18:00';
  assert.deepEqual([at(9),at(18)],[true,false]);
});

test('代理范围隔离，系统代理不可用时不会悄悄直连',async()=>{
  const gmail = {provider:'gmail',id:'g'}, qq = {provider:'qq',id:'q'};
  const system = () => 'socks5://127.0.0.1:7890';
  assert.equal(defaults.proxy, 'system');
  assert.equal(defaults.scope, 'gmail');
  assert.equal((await networkFor(gmail, {}, system)).proxy, system());
  assert.equal((await networkFor(qq, {}, system)).proxy, undefined);
  assert.equal((await networkFor(gmail, {proxy:'direct'}, system)).proxy, undefined);
  const p = {proxy:'socks5',port:1080};
  assert.equal((await networkFor(gmail,p)).proxy,'socks5://127.0.0.1:1080');
  assert.equal((await networkFor(qq,p)).proxy,undefined);
  Object.assign(p,{proxy:'http',scope:'selected',proxyAccounts:['q']});
  assert.equal((await networkFor(qq,p)).proxy,'http://127.0.0.1:1080');
  assert.equal((await networkFor(gmail,p)).proxy,undefined);
  await assert.rejects(networkFor(qq,{proxy:'system',scope:'all'},()=>''),/代理/);
});

test('IMAP、SMTP 验证与实际读信使用相同网络偏好，手动已读保留 peek',async()=>{
  const account={provider:'gmail',id:'g',email:'test@example.com',secret:'test-fixture',imap:{},smtp:{}};
  const configStore={getPreferences:()=>({settings:{proxy:'http',ip:'ipv4',timeout:30,retries:2}}), getAccountWithSecret:()=>account};
  const verify = async opts => {
    assert.equal(opts.proxy,'http://127.0.0.1:7890');
    assert.equal(opts.timeoutMs,30000);
    assert.equal(opts.ip,'ipv4');
    assert.equal(opts.retries,2);
  };
  const service=new MailService({configStore,imapVerify:verify,smtpVerify:verify,imap:{
    async getMessage(a,req) { await verify(a.network); return req; },
  }});
  await service.validateAccount(account);
  assert.equal((await service.getMessage('g',{uid:11,folder:'INBOX',peek:true})).peek,true);
});

test('关闭正文缓存不会留下内容，列表缓存按设置过期',async()=>{
  const reader=createReaderCache(async()=>({seen:true,text:'text'}),{ttl:0});
  await reader.read('a',{uid:1},{seen:true});
  assert.equal(reader.bytes(),0);
  let now=100;
  const list=createMailboxCache({listMessages:async()=>({messages:[]})},()=>now,60000);
  await list.refresh('a','INBOX',20);
  assert.ok(list.read('a','INBOX',20));
  now+=60000;
  assert.equal(list.read('a','INBOX',20),undefined);
});

test('本地代理能接收到 IMAP 和 SMTP 的 HTTP CONNECT 与 SOCKS5 握手', async t => {
  const { createServer } = await import('node:net');
  const { verifyImapConnection } = await import('../test-support/mail/imap.js');
  const { verifySmtpConnection } = await import('../test-support/mail/smtp.js');
  const seen = [];
  const server = createServer(socket => {
    socket.on('error', () => {});
    socket.once('data', chunk => {
      if (chunk[0] === 5) {
        seen.push('SOCKS5');
        socket.end(Buffer.from([5,255]));
      } else {
        seen.push(chunk.toString().split(' HTTP/')[0]);
        socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
      }
    });
  });
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  for (const type of ['http','socks5']) {
    for (const [verify,port] of [[verifyImapConnection,993],[verifySmtpConnection,465]]) {
      await assert.rejects(verify({host:'mail.invalid',port,secure:true,user:'demo',pass:'test-fixture',timeoutMs:1500,
        proxy:type+'://127.0.0.1:'+server.address().port,retries:0}));
    }
  }
  assert.deepEqual(seen,['CONNECT mail.invalid:993','CONNECT mail.invalid:465','SOCKS5','SOCKS5']);
});
