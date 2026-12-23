import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { createServer } from '../test-support/server.js';
import { MailService } from '../test-support/mail/service.js';
import { normalizeOutgoingAttachments } from '../test-support/mail/smtp.js';
import {
  buildSearchQuery,
  calculatePageRange,
  extractTextFromSourcePrefix,
  formatListMessage,
  hasAttachmentParts,
  htmlToPlainText,
  inlineCidImages,
  isTrashFolder,
  makeSnippet,
} from '../test-support/mail/imap.js';
import {
  buildContentDisposition,
  sanitizeAttachmentFilename,
  sanitizeMailHtml,
} from '../test-support/security.js';

const accountBody = {
  label: '工作 QQ',
  provider: 'qq',
  email: 'user@qq.com',
  secret: 'auth-code-123',
};

function createFakeMailService() {
  const calls = {
    listFolders: [],
    listMessages: [],
    getMessage: [],
    getRawMessage: [],
    setMessageFlags: [],
    setMessageFlagsBatch: [],
    deleteMessage: [],
    deleteMessages: [],
    moveMessages: [],
    downloadAttachment: [],
    sendMessage: [],
  };
  return {
    calls,
    async validateAccount() {
      return { ok: true };
    },
    async listFolders(id, options) {
      calls.listFolders.push({ id, options });
      return [
        { path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox', unread: 2, messages: 5 },
        { path: 'Sent', name: 'Sent', specialUse: '\\Sent', unread: 0, messages: 1 },
      ];
    },
    async listMessages(id, options) {
      calls.listMessages.push({ id, options });
      return {
        messages: [
          {
            uid: 42,
            subject: '测试邮件',
            from: { name: 'Alice', address: 'alice@example.com' },
            date: '2025-12-01T02:00:00.000Z',
            seen: false,
            flagged: true,
            snippet: '摘要内容',
          },
        ],
        page: options.page,
        pageSize: options.pageSize,
        hasMore: false,
        total: 1,
      };
    },
    async getMessage(id, options) {
      calls.getMessage.push({ id, options });
      return {
        uid: options.uid,
        folder: options.folder,
        subject: '详情',
        from: { name: 'Alice', address: 'alice@example.com' },
        to: [],
        cc: [],
        date: '2025-12-01T02:00:00.000Z',
        seen: true,
        flagged: false,
        text: '正文',
        html: '<p>正文</p>',
        attachments: [],
        blockedRemoteImages: options.allowRemoteImages ? 0 : 1,
      };
    },
    async getRawMessage(id, options) {
      calls.getRawMessage.push({ id, options });
      return {
        source: Buffer.from('Subject: 原文\r\n\r\n邮件正文'),
        subject: '测试原文',
      };
    },
    async setMessageFlags(id, options) {
      calls.setMessageFlags.push({ id, options });
      return { seen: options.seen ?? true, flagged: options.flagged ?? false };
    },
    async setMessageFlagsBatch(id, options) {
      calls.setMessageFlagsBatch.push({ id, options });
      return { updated: options.uids.length };
    },
    async deleteMessage(id, options) {
      calls.deleteMessage.push({ id, options });
      return { deleted: true };
    },
    async deleteMessages(id, options) {
      calls.deleteMessages.push({ id, options });
      return { deleted: true, count: options.uids.length };
    },
    async moveMessages(id, options) {
      calls.moveMessages.push({ id, options });
      return { moved: true, count: options.uids.length, folder: options.target };
    },
    async downloadAttachment(id, options) {
      calls.downloadAttachment.push({ id, options });
      return {
        filename: '../../中文 附件.pdf',
        contentType: 'application/pdf',
        content: Buffer.from('%PDF-demo'),
      };
    },
    async sendMessage(id, message) {
      calls.sendMessage.push({ id, message });
      return { ok: true };
    },
  };
}

async function startServer(t, { mailService = createFakeMailService() } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailite-mail-api-'));
  const instance = await createServer({ dataDir, mailService, port: 0, csrfToken: 'test-csrf-token' });
  t.after(async () => {
    await instance.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return { instance, dataDir, mailService };
}

function writeHeaders(instance, extra = {}) {
  return {
    'x-csrf-token': instance.csrfToken,
    'content-type': 'application/json',
    ...extra,
  };
}

async function createAccount(instance) {
  const res = await fetch(`${instance.url}/api/accounts`, {
    method: 'POST',
    headers: writeHeaders(instance),
    body: JSON.stringify(accountBody),
  });
  assert.equal(res.status, 201);
  return (await res.json()).account;
}

test('GET 文件夹列表调用 mailService 并返回未读数', async (t) => {
  const fake = createFakeMailService();
  const { instance } = await startServer(t, { mailService: fake });
  const account = await createAccount(instance);

  const res = await fetch(`${instance.url}/api/accounts/${account.id}/folders`);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.folders.length, 2);
  assert.equal(data.folders[0].path, 'INBOX');
  assert.equal(data.folders[0].unread, 2);
  assert.equal(fake.calls.listFolders.length, 1);
  assert.equal(fake.calls.listFolders[0].id, account.id);
});

test('GET 文件夹列表在客户端断开后取消服务请求', async (t) => {
  const fake = createFakeMailService();
  let aborted = false;
  fake.listFolders = async (id, { signal } = {}) => {
    await new Promise((resolve, reject) => {
      const cancel = () => {
        aborted = true;
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      };
      if (signal?.aborted) return cancel();
      signal?.addEventListener('abort', cancel, { once: true });
    });
    return [];
  };
  const { instance } = await startServer(t, { mailService: fake });
  const account = await createAccount(instance);
  const controller = new AbortController();
  const request = fetch(`${instance.url}/api/accounts/${account.id}/folders`, { signal: controller.signal });
  await new Promise(resolve => setTimeout(resolve, 20));
  controller.abort();
  await assert.rejects(request, error => error?.name === 'AbortError');
  for (let attempt = 0; attempt < 20 && !aborted; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(aborted, true);
});

test('GET 邮件列表透传 folder/page/pageSize/search/unreadOnly/flaggedOnly 并返回分页信息', async (t) => {
  const fake = createFakeMailService();
  const { instance } = await startServer(t, { mailService: fake });
  const account = await createAccount(instance);

  const res = await fetch(
    `${instance.url}/api/accounts/${account.id}/messages?folder=Sent&page=2&pageSize=5&search=${encodeURIComponent('会议')}&unreadOnly=1&flaggedOnly=1`,
  );
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.page, 2);
  assert.equal(data.pageSize, 5);
  assert.equal(data.messages[0].uid, 42);
  assert.deepEqual(fake.calls.listMessages[0].options, {
    folder: 'Sent',
    page: 2,
    pageSize: 5,
    search: '会议',
    unreadOnly: true,
    flaggedOnly: true,
  });

  const defaults = await fetch(`${instance.url}/api/accounts/${account.id}/messages`);
  assert.equal(defaults.status, 200);
  assert.deepEqual(fake.calls.listMessages[1].options, {
    folder: 'INBOX',
    page: 1,
    pageSize: 20,
    search: '',
    unreadOnly: false,
    flaggedOnly: false,
  });
});

test('GET 邮件详情透传 UID、文件夹与远程图片开关', async (t) => {
  const fake = createFakeMailService();
  const { instance } = await startServer(t, { mailService: fake });
  const account = await createAccount(instance);

  const res = await fetch(
    `${instance.url}/api/accounts/${account.id}/messages/42?folder=INBOX&allowRemoteImages=1`,
  );
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.uid, 42);
  assert.equal(data.allowRemoteImages, undefined);
  assert.deepEqual(fake.calls.getMessage[0].options, {
    folder: 'INBOX',
    uid: 42,
    allowRemoteImages: true,
  });

  await fetch(`${instance.url}/api/accounts/${account.id}/messages/42`);
  assert.equal(fake.calls.getMessage[1].options.allowRemoteImages, false);
});

test('GET 邮件原文返回 message/rfc822 与 .eml 下载文件名', async (t) => {
  const fake = createFakeMailService();
  const { instance } = await startServer(t, { mailService: fake });
  const account = await createAccount(instance);

  const res = await fetch(`${instance.url}/api/accounts/${account.id}/messages/42/raw?folder=INBOX`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'message/rfc822');
  const disposition = res.headers.get('content-disposition') || '';
  assert.match(disposition, /^attachment;/);
  assert.match(disposition, /filename\*=UTF-8''.+/);
  assert.match(disposition, /%E6%B5%8B%E8%AF%95%E5%8E%9F%E6%96%87-42\.eml/);
  assert.equal(await res.text(), 'Subject: 原文\r\n\r\n邮件正文');
  assert.deepEqual(fake.calls.getRawMessage[0].options, { folder: 'INBOX', uid: 42 });

  const bad = await fetch(`${instance.url}/api/accounts/${account.id}/messages/0/raw`);
  assert.equal(bad.status, 400);
});

test('POST 标志位与删除操作使用 CSRF 校验并透传参数', async (t) => {
  const fake = createFakeMailService();
  const { instance } = await startServer(t, { mailService: fake });
  const account = await createAccount(instance);

  const flags = await fetch(`${instance.url}/api/accounts/${account.id}/messages/42/flags`, {
    method: 'POST',
    headers: writeHeaders(instance),
    body: JSON.stringify({ folder: 'INBOX', seen: true, flagged: false }),
  });
  assert.equal(flags.status, 200);
  assert.deepEqual(await flags.json(), { seen: true, flagged: false });
  assert.deepEqual(fake.calls.setMessageFlags[0].options, {
    folder: 'INBOX',
    uid: 42,
    seen: true,
    flagged: false,
  });

  const deleted = await fetch(`${instance.url}/api/accounts/${account.id}/messages/42/delete`, {
    method: 'POST',
    headers: writeHeaders(instance),
    body: JSON.stringify({ folder: 'INBOX', permanent: true }),
  });
  assert.equal(deleted.status, 200);
  assert.deepEqual(fake.calls.deleteMessage[0].options, {
    folder: 'INBOX',
    uid: 42,
    permanent: true,
  });

  const missingCsrf = await fetch(`${instance.url}/api/accounts/${account.id}/messages/42/delete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ folder: 'INBOX' }),
  });
  assert.equal(missingCsrf.status, 403);
  assert.equal(fake.calls.deleteMessage.length, 1);
});

test('附件下载返回安全响应头、二进制内容且不泄露路径', async (t) => {
  const fake = createFakeMailService();
  const { instance } = await startServer(t, { mailService: fake });
  const account = await createAccount(instance);

  const res = await fetch(`${instance.url}/api/accounts/${account.id}/messages/42/attachments/0?folder=INBOX`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/pdf');
  assert.equal(res.headers.get('cache-control'), 'no-store');

  const disposition = res.headers.get('content-disposition');
  assert.match(disposition, /^attachment; filename="[^"]+"; filename\*=UTF-8''/);
  assert.match(disposition, /%E4%B8%AD%E6%96%87%20%E9%99%84%E4%BB%B6\.pdf/);
  assert.equal(disposition.includes('..'), false);

  const buffer = Buffer.from(await res.arrayBuffer());
  assert.equal(buffer.toString('utf8'), '%PDF-demo');
  assert.deepEqual(fake.calls.downloadAttachment[0].options, { folder: 'INBOX', uid: 42, index: 0 });
});

test('POST 发送邮件成功透传，附件超限映射为 400 中文错误', async (t) => {
  const fake = createFakeMailService();
  const { instance } = await startServer(t, { mailService: fake });
  const account = await createAccount(instance);

  const attachment = {
    filename: 'a.txt',
    contentType: 'text/plain',
    contentBase64: Buffer.from('hello').toString('base64'),
  };
  const ok = await fetch(`${instance.url}/api/accounts/${account.id}/send`, {
    method: 'POST',
    headers: writeHeaders(instance),
    body: JSON.stringify({ to: 'a@example.com', cc: 'b@example.com', bcc: 'c@example.com', subject: '主题', text: '正文', attachments: [attachment] }),
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { ok: true });
  assert.equal(fake.calls.sendMessage[0].message.to, 'a@example.com');
  assert.equal(fake.calls.sendMessage[0].message.bcc, 'c@example.com');
  assert.equal(fake.calls.sendMessage[0].message.attachments.length, 1);

  fake.sendMessage = async () => {
    throw Object.assign(new Error('附件总大小超过 10MB 限制。'), { status: 400 });
  };
  const tooLarge = await fetch(`${instance.url}/api/accounts/${account.id}/send`, {
    method: 'POST',
    headers: writeHeaders(instance),
    body: JSON.stringify({ to: 'a@example.com', subject: '主题', text: '正文', attachments: [] }),
  });
  assert.equal(tooLarge.status, 400);
  assert.match((await tooLarge.json()).error, /10MB/);
});

function sendFiles(instance, id, files, { count = files.length, csrf = true } = {}) {
  const form = new FormData();
  form.append('message', JSON.stringify({
    to: 'team@example.com', subject: '品牌提案', text: '正文\n下一行', attachmentCount: count,
  }));
  for (const file of files) form.append('attachment', file);
  return fetch(`${instance.url}/api/accounts/${id}/send`, {
    method: 'POST',
    headers: csrf ? { 'x-csrf-token': instance.csrfToken } : {},
    body: form,
  });
}

test('multipart 发信保留中文文件名、二进制内容和顺序，继续兼容旧版附件', async t => {
  const { instance, mailService } = await startServer(t);
  const account = await createAccount(instance);
  const bytes = Buffer.from([0, 1, 10, 13, 255, 254, 128, 0]);
  const files = [
    new File([bytes], '设计 方案.pdf', { type: 'application/pdf' }),
    new File(['第二份'], '说明.txt', { type: 'text/plain' }),
  ];
  const response = await sendFiles(instance, account.id, files);
  assert.equal(response.status, 200);
  const { id, message } = mailService.calls.sendMessage[0];
  assert.equal(id, account.id);
  assert.equal(message.text, '正文\n下一行');
  assert.equal(message.subject, '品牌提案');
  const attachments = normalizeOutgoingAttachments(message.attachments);
  assert.deepEqual(attachments.map(item => item.filename), ['设计 方案.pdf', '说明.txt']);
  assert.equal(attachments[0].contentType, 'application/pdf');
  assert(attachments[0].content.equals(bytes));
  assert.equal(attachments[1].content.toString(), '第二份');
  const legacy = normalizeOutgoingAttachments([{
    filename: files[0].name, contentType: files[0].type, contentBase64: bytes.toString('base64'),
  }]);
  assert.deepEqual(legacy[0], attachments[0]);
});

test('本地邮件服务缺少明确回执时不返回发送成功', async t => {
  const { instance, mailService } = await startServer(t);
  const { id } = await createAccount(instance);
  mailService.sendMessage = async () => undefined;
  const response = await fetch(`${instance.url}/api/accounts/${id}/send`, {
    method: 'POST',
    headers: writeHeaders(instance),
    body: JSON.stringify({ to: 'a@example.com', text: '正文' }),
  });
  assert.equal(response.status, 502);
  assert.match((await response.json()).error, /无法确认/);
});

test('multipart 发信缺少令牌、缺件、空件或超限时拒绝整封邮件', async t => {
  const { instance, mailService } = await startServer(t);
  const { id } = await createAccount(instance);
  const item = new File(['x'], 'note.txt');
  assert.equal((await sendFiles(instance, id, [item], { csrf: false })).status, 403);
  for (const [files, count, reason] of [
    [[], 1, /数量不匹配/],
    [[item], 2, /数量不匹配/],
    [[new File([], 'empty.txt')], 1, /附件为空/],
    [[item, item, item, item], 4, /最多只能添加/],
    [[new File([Buffer.alloc(10 * 1024 * 1024)], 'full.bin'), item], 2, /10MB/],
  ]) {
    const response = await sendFiles(instance, id, files, { count });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, reason);
  }
  assert.equal(mailService.calls.sendMessage.length, 0);
});

test('账户不存在返回 404，参数非法返回 400', async (t) => {
  const fake = createFakeMailService();
  const { instance } = await startServer(t, { mailService: fake });

  const missing = await fetch(`${instance.url}/api/accounts/not-exist/folders`);
  assert.equal(missing.status, 404);
  assert.match((await missing.json()).error, /账户不存在/);

  const account = await createAccount(instance);

  const badPage = await fetch(`${instance.url}/api/accounts/${account.id}/messages?page=abc`);
  assert.equal(badPage.status, 400);
  assert.match((await badPage.json()).error, /页码/);

  const badSize = await fetch(`${instance.url}/api/accounts/${account.id}/messages?pageSize=100`);
  assert.equal(badSize.status, 400);
  assert.match((await badSize.json()).error, /每页数量/);

  const badUid = await fetch(`${instance.url}/api/accounts/${account.id}/messages/abc`);
  assert.equal(badUid.status, 400);
  assert.match((await badUid.json()).error, /UID/);

  const badFlag = await fetch(`${instance.url}/api/accounts/${account.id}/messages/42/flags`, {
    method: 'POST',
    headers: writeHeaders(instance),
    body: JSON.stringify({ folder: 'INBOX', seen: 'yes' }),
  });
  assert.equal(badFlag.status, 400);
  assert.match((await badFlag.json()).error, /布尔值/);

  const badIndex = await fetch(`${instance.url}/api/accounts/${account.id}/messages/42/attachments/-1`);
  assert.equal(badIndex.status, 400);
  assert.match((await badIndex.json()).error, /附件序号/);
});

test('sanitizeMailHtml 移除脚本、事件属性与危险链接', () => {
  const { html } = sanitizeMailHtml(
    '<script>alert(1)</script><p onclick="alert(2)">Hi <a href="javascript:alert(3)">link</a></p>' +
      '<iframe src="https://evil.example"></iframe><object data="x"></object><embed src="x">',
  );
  assert.doesNotMatch(html, /script|onclick|javascript:|iframe|object|embed/i);
  assert.match(html, /Hi/);
  assert.match(html, /link/);
});

test('sanitizeMailHtml 允许安全样式并移除 url()/position', () => {
  const { html } = sanitizeMailHtml(
    '<div style="color:#ff0000;font-weight:bold;text-align:center;padding:12px;width:640px;border-radius:6px;background:#2563eb;background-image:linear-gradient(#2563eb,#1d4ed8);position:fixed;background-image:url(javascript:alert(1))">正文</div>',
  );
  assert.match(html, /color:\s*#ff0000/i);
  assert.match(html, /font-weight:\s*bold/i);
  assert.match(html, /padding:\s*12px/i);
  assert.match(html, /width:\s*640px/i);
  assert.match(html, /border-radius:\s*6px/i);
  assert.match(html, /background:\s*#2563eb/i);
  assert.doesNotMatch(html, /url\(|position|javascript:/i);
});

test('sanitizeMailHtml 保留安全渐变并移除背景图片 URL', () => {
  const { html } = sanitizeMailHtml(
    '<a href="https://example.com" style="background:linear-gradient(#fff,#eee);background-image:url(https://example.com/bg.png)">按钮</a>',
  );
  assert.match(html, /background:linear-gradient\(#fff,#eee\)/i);
  assert.doesNotMatch(html, /background-image|https:\/\/example\.com\/bg\.png/i);
});

test('sanitizeMailHtml 默认阻止远程图片并按需放行', () => {
  const input = '<p><img src="https://example.com/a.png" alt="图"></p>';

  const blocked = sanitizeMailHtml(input);
  assert.equal(blocked.blockedRemoteImages, 1);
  assert.doesNotMatch(blocked.html, /https:\/\/example\.com/);
  assert.match(blocked.html, /data:image\/gif;base64/);

  const allowed = sanitizeMailHtml(input, { allowRemoteImages: true });
  assert.equal(allowed.blockedRemoteImages, 0);
  assert.match(allowed.html, /https:\/\/example\.com\/a\.png/);

  const dataImage = sanitizeMailHtml('<img src="data:image/png;base64,aGVsbG8=">');
  assert.equal(dataImage.blockedRemoteImages, 0);
  assert.match(dataImage.html, /data:image\/png/);
});

test('附件文件名去除路径与控制字符，Content-Disposition 同时兼容 ASCII 与中文', () => {
  assert.equal(sanitizeAttachmentFilename('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeAttachmentFilename('..\\..\\secret.txt'), 'secret.txt');
  assert.equal(sanitizeAttachmentFilename('a\u0000b.txt'), 'ab.txt');
  assert.equal(sanitizeAttachmentFilename('..'), 'attachment');

  const disposition = buildContentDisposition('中文 附件.pdf');
  assert.match(disposition, /^attachment; filename="[^"]+"; filename\*=UTF-8''/);
  assert.match(disposition, /%E4%B8%AD%E6%96%87%20%E9%99%84%E4%BB%B6\.pdf/);
  assert.equal(/[\r\n]/.test(disposition), false);
});

test('SMTP 附件数量与总大小校验', () => {
  const small = { filename: 'a.txt', contentBase64: Buffer.from('hello').toString('base64') };
  assert.equal(normalizeOutgoingAttachments([small]).length, 1);

  assert.throws(
    () => normalizeOutgoingAttachments([small, small, small, small]),
    /最多只能添加 3 个附件/,
  );

  const oversized = Buffer.alloc(10 * 1024 * 1024 + 1).toString('base64');
  assert.throws(
    () => normalizeOutgoingAttachments([{ filename: 'big.bin', contentBase64: oversized }]),
    /10MB/,
  );

  const normalized = normalizeOutgoingAttachments([{ filename: '../x.txt', contentBase64: small.contentBase64 }]);
  assert.equal(normalized[0].filename, 'x.txt');
  assert.equal(normalized[0].content.toString('utf8'), 'hello');
});

test('IMAP 纯辅助函数：分页范围、搜索构造、摘要与废件箱识别', () => {
  assert.deepEqual(calculatePageRange({ page: 1, pageSize: 20, total: 50 }), {
    start: 31,
    end: 50,
    offset: 0,
    empty: false,
  });
  assert.deepEqual(calculatePageRange({ page: 2, pageSize: 20, total: 50 }), {
    start: 11,
    end: 30,
    offset: 20,
    empty: false,
  });
  assert.equal(calculatePageRange({ page: 4, pageSize: 20, total: 50 }).empty, true);

  assert.deepEqual(buildSearchQuery('会议'), {
    or: [{ subject: '会议' }, { from: '会议' }, { to: '会议' }],
  });
  assert.deepEqual(buildSearchQuery('会议', { unreadOnly: true }), {
    or: [{ subject: '会议' }, { from: '会议' }, { to: '会议' }],
    seen: false,
  });
  assert.deepEqual(buildSearchQuery('', { unreadOnly: true }), { seen: false });
  assert.deepEqual(buildSearchQuery('', { flaggedOnly: true }), { flagged: true });
  assert.deepEqual(buildSearchQuery('会议', { unreadOnly: true, flaggedOnly: true }), {
    or: [{ subject: '会议' }, { from: '会议' }, { to: '会议' }],
    seen: false,
    flagged: true,
  });
  assert.deepEqual(buildSearchQuery(''), {});
  assert.equal(makeSnippet('  你好\n\n 世界  '), '你好 世界');
  assert.match(htmlToPlainText('<p>Hello<br>世界&nbsp;!</p>'), /Hello/);

  assert.equal(isTrashFolder('[Gmail]/Trash'), true);
  assert.equal(isTrashFolder('其他文件夹/已删除'), true);
  assert.equal(isTrashFolder('废件箱'), true);
  assert.equal(isTrashFolder('INBOX'), false);
});

test('截断前缀摘要：multipart/alternative 的 base64 文本分片', () => {
  const plain = '这是一封测试邮件，用来验证列表摘要的兜底解析。';
  const raw = [
    'Subject: 测试摘要',
    'Content-Type: multipart/alternative; boundary="b1"',
    '',
    '--b1',
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(plain, 'utf8').toString('base64'),
    '--b1',
    'Content-Type: text/html; charset="UTF-8"',
    '',
    '<p>HTML 版本</p>',
    '--b1--',
    '',
  ].join('\r\n');
  assert.equal(extractTextFromSourcePrefix(Buffer.from(raw)), plain);
});

test('截断前缀摘要：quoted-printable 与 HTML 转纯文本', () => {
  const raw = [
    'Content-Type: multipart/mixed; boundary=abc',
    '',
    '--abc',
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    '<p>=E4=BD=A0=E5=A5=BD&nbsp;=E4=B8=96=E7=95=8C</p>',
  ].join('\r\n');
  assert.equal(extractTextFromSourcePrefix(raw), '你好 世界');
});

test('截断前缀摘要：未闭合的 style 块不会进入摘要', () => {
  const raw = [
    'Content-Type: text/html; charset=UTF-8',
    '',
    '<style>@font-face{font-family:X;src:url(x.woff2)}',
  ].join('\r\n');
  assert.equal(extractTextFromSourcePrefix(raw), '');
});

test('截断前缀摘要：纯文本分片中的 HTML 与条件注释会被清理', () => {
  const raw = Buffer.from(
    [
      'Content-Type: text/plain; charset=UTF-8',
      '',
      '<!--[if !mso]><!--> Black Friday Sale 96 <div style="display:none">隐藏</div><p>可见正文</p> <!--<![endif]-->',
    ].join('\r\n'),
    'utf8',
  );
  const text = extractTextFromSourcePrefix(raw);
  assert.ok(text.includes('Black Friday Sale'));
  assert.ok(text.includes('可见正文'));
  assert.ok(!text.includes('<div'));
  assert.ok(!text.includes('<!--'));
});

test('截断前缀摘要：末尾未闭合的标签会被移除', () => {
  const raw = Buffer.from(
    'Content-Type: text/plain; charset=UTF-8\r\n\r\n正文内容 <div style="display:none',
    'utf8',
  );
  assert.equal(extractTextFromSourcePrefix(raw), '正文内容');
});

test('截断前缀摘要：单部分纯文本、base64 残缺与非法输入', () => {
  const raw = Buffer.from(
    'Subject: x\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n直接从正文提取的摘要',
    'utf8',
  );
  assert.equal(extractTextFromSourcePrefix(raw), '直接从正文提取的摘要');

  const base = Buffer.from('不完整编码也能解析', 'utf8').toString('base64');
  const truncated = [
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    base.slice(0, base.length - 3),
  ].join('\r\n');
  assert.ok(extractTextFromSourcePrefix(truncated).startsWith('不完整'));

  assert.equal(extractTextFromSourcePrefix(''), '');
  assert.equal(extractTextFromSourcePrefix('没有头部与正文分隔的内容'), '');
});

test('hasAttachmentParts 识别嵌套附件并忽略内嵌图片与正文', () => {
  assert.equal(hasAttachmentParts(null), false);
  assert.equal(hasAttachmentParts({ type: 'text/plain' }), false);
  assert.equal(
    hasAttachmentParts({
      type: 'multipart/alternative',
      childNodes: [{ type: 'text/plain' }, { type: 'text/html' }],
    }),
    false,
  );
  assert.equal(
    hasAttachmentParts({
      type: 'multipart/mixed',
      childNodes: [
        {
          type: 'multipart/related',
          childNodes: [
            { type: 'text/html' },
            { type: 'image/png', disposition: 'inline', dispositionParameters: { filename: 'logo.png' } },
          ],
        },
        { type: 'application/pdf', disposition: 'attachment', dispositionParameters: { filename: '报表.pdf' } },
      ],
    }),
    true,
  );
  assert.equal(hasAttachmentParts({ type: 'text/csv', parameters: { name: '数据.csv' } }), true);
  assert.equal(hasAttachmentParts({ type: 'image/jpeg', disposition: 'inline' }), false);
});

test('formatListMessage 解析收件人，供已发送与草稿列表展示', () => {
  const message = formatListMessage({
    uid: 42,
    envelope: {
      subject: '周报',
      from: [{ name: '我', address: 'me@example.com' }],
      to: [
        { name: '张三', address: 'zhang@example.com' },
        { name: '', address: 'li@example.com' },
      ],
    },
    internalDate: new Date('2026-12-15T09:00:00Z'),
    flags: new Set(['\\Seen']),
    bodyStructure: { type: 'text/plain' },
  });
  assert.equal(message.uid, 42);
  assert.equal(message.subject, '周报');
  assert.deepEqual(message.from, { name: '我', address: 'me@example.com' });
  assert.deepEqual(message.to, [
    { name: '张三', address: 'zhang@example.com' },
    { name: '', address: 'li@example.com' },
  ]);
  assert.equal(message.seen, true);
  assert.equal(message.hasAttachments, false);
});

test('MailService.sendMessage 校验必填项并调用注入的发信实现', async () => {
  const account = {
    id: 'a1',
    label: '我',
    email: 'me@example.com',
    secret: 'secret-value',
    imap: { host: 'imap.example.com', port: 993, secure: true },
    smtp: { host: 'smtp.example.com', port: 465, secure: true },
  };
  const captured = [];
  const service = new MailService({
    configStore: { getAccountWithSecret: (id) => (id === 'a1' ? account : null) },
    smtpSend: async (receivedAccount, message) => {
      captured.push({ receivedAccount, message });
    },
  });

  await assert.rejects(() => service.sendMessage('a1', { subject: 'hi', text: 'x' }), /收件人/);
  await assert.rejects(() => service.sendMessage('a1', { to: '', cc: '', bcc: '', subject: 'hi', text: 'x' }), /收件人/);
  await assert.rejects(() => service.sendMessage('a1', { to: 'a@example.com' }), /主题或正文/);
  await assert.rejects(() => service.sendMessage('missing', { to: 'a@example.com', text: 'x' }), /账户不存在/);

  const result = await service.sendMessage('a1', { to: ' a@example.com ', cc: '', subject: 'hi', text: 'x' });
  assert.deepEqual(result, { ok: true });
  assert.equal(captured[0].message.to, 'a@example.com');
  assert.equal(captured[0].receivedAccount.secret, 'secret-value');

  // 仅密送也可发送，地址会透传到 SMTP 实现。
  const bccOnly = await service.sendMessage('a1', { bcc: ' c@example.com ', subject: 'hi', text: 'x' });
  assert.deepEqual(bccOnly, { ok: true });
  assert.equal(captured[1].message.to, '');
  assert.equal(captured[1].message.bcc, 'c@example.com');
});

test('内嵌 cid 图片转为 data URL，未知或非图片 cid 保持不变', () => {
  const image = Buffer.from('fake-image');
  const html = [
    '<p>你好</p>',
    '<img src="cid:logo%40example.com">',
    '<img src="cid:unknown">',
    '<img src="cid:doc@example.com">',
  ].join('');

  const replaced = inlineCidImages(html, [
    { contentId: '<logo@example.com>', contentType: 'image/png', content: image },
    { contentId: '<doc@example.com>', contentType: 'application/pdf', content: image },
  ]);

  assert.match(replaced, /src="data:image\/png;base64,/);
  assert.match(replaced, /src="cid:unknown"/);
  assert.match(replaced, /src="cid:doc@example.com"/);
  assert.equal(inlineCidImages(html, []), html);
});

test('MailService.markFolderRead 调用注入的全文件夹已读实现', async () => {
  const account = {
    id: 'a1',
    label: '我',
    email: 'me@example.com',
    secret: 'secret-value',
    imap: { host: 'imap.example.com', port: 993, secure: true },
    smtp: { host: 'smtp.example.com', port: 465, secure: true },
  };
  const calls = [];
  const service = new MailService({
    configStore: { getAccountWithSecret: (id) => (id === 'a1' ? account : null) },
    imap: {
      markFolderRead: async (receivedAccount, payload) => {
        calls.push({ receivedAccount, payload });
        return { ok: true, folder: payload.folder };
      },
    },
  });

  const result = await service.markFolderRead('a1', { folder: 'Archive' });
  assert.deepEqual(result, { ok: true, folder: 'Archive' });
  assert.equal(calls[0].payload.folder, 'Archive');

  const fallback = await service.markFolderRead('a1', {});
  assert.equal(fallback.folder, 'INBOX');
});

test('MailService.moveMessage 校验目标文件夹并调用注入的移动实现', async () => {
  const account = {
    id: 'a1',
    label: '我',
    email: 'me@example.com',
    secret: 'secret-value',
    imap: { host: 'imap.example.com', port: 993, secure: true },
    smtp: { host: 'smtp.example.com', port: 465, secure: true },
  };
  const calls = [];
  const service = new MailService({
    configStore: { getAccountWithSecret: (id) => (id === 'a1' ? account : null) },
    imap: {
      moveMessage: async (receivedAccount, payload) => {
        calls.push({ receivedAccount, payload });
        return { moved: true, folder: payload.target };
      },
    },
  });

  await assert.rejects(() => service.moveMessage('a1', { folder: 'INBOX', uid: 1 }), /目标文件夹/);
  await assert.rejects(
    () => service.moveMessage('a1', { folder: 'INBOX', uid: 1, target: 'INBOX' }),
    /已在该文件夹/,
  );

  const result = await service.moveMessage('a1', { folder: 'INBOX', uid: 42, target: 'Archive' });
  assert.deepEqual(result, { moved: true, folder: 'Archive' });
  assert.deepEqual(calls[0].payload, { folder: 'INBOX', uid: 42, target: 'Archive' });
});

test('MailService 批量操作校验 UID 列表并调用注入实现', async () => {
  const account = {
    id: 'a1',
    label: '我',
    email: 'me@example.com',
    secret: 'secret-value',
    imap: { host: 'imap.example.com', port: 993, secure: true },
    smtp: { host: 'smtp.example.com', port: 465, secure: true },
  };
  const calls = [];
  const service = new MailService({
    configStore: { getAccountWithSecret: (id) => (id === 'a1' ? account : null) },
    imap: {
      setFlagsBatch: async (receivedAccount, payload) => {
        calls.push({ type: 'flags', payload });
        return { updated: payload.uids.length };
      },
      deleteMessages: async (receivedAccount, payload) => {
        calls.push({ type: 'delete', payload });
        return { deleted: true, count: payload.uids.length };
      },
      moveMessages: async (receivedAccount, payload) => {
        calls.push({ type: 'move', payload });
        return { moved: true, count: payload.uids.length };
      },
    },
  });

  await assert.rejects(() => service.setMessageFlagsBatch('a1', { uids: [] }), /请选择/);
  await assert.rejects(() => service.setMessageFlagsBatch('a1', { uids: [1] }), /请指定/);
  await assert.rejects(() => service.deleteMessages('a1', { uids: [0] }), /UID/);
  await assert.rejects(
    () => service.moveMessages('a1', { uids: [1], target: 'INBOX' }),
    /已在该文件夹/,
  );

  const flags = await service.setMessageFlagsBatch('a1', {
    folder: 'INBOX',
    uids: [2, 2, 3],
    seen: true,
    flagged: false,
  });
  assert.deepEqual(flags, { updated: 2 });
  assert.deepEqual(calls[0].payload, { folder: 'INBOX', uids: [2, 3], seen: true, flagged: false });

  const deleted = await service.deleteMessages('a1', { uids: [4, 5], permanent: true });
  assert.deepEqual(deleted, { deleted: true, count: 2 });
  assert.deepEqual(calls[1].payload, { folder: 'INBOX', uids: [4, 5], permanent: true });

  const moved = await service.moveMessages('a1', { uids: [6], target: 'Archive' });
  assert.deepEqual(moved, { moved: true, count: 1 });
  assert.deepEqual(calls[2].payload, { folder: 'INBOX', uids: [6], target: 'Archive' });
});



test('高级搜索组合地址、主题、未读和含结束日的收件区间，拒绝错误日期', async (t) => {
  const fake = createFakeMailService();
  const { instance } = await startServer(t, { mailService: fake });
  const account = await createAccount(instance);
  const url = instance.url + '/api/accounts/' + account.id + '/messages?';
  const result = await fetch(url + 'from=alice&to=bob&subject=demo&since=2024-02-29&until=2024-02-29&unreadOnly=1');
  assert.equal(result.status, 200);
  assert.deepEqual(buildSearchQuery('', fake.calls.listMessages[0].options), {
    from: 'alice', to: 'bob', subject: 'demo', seen: false,
    since: new Date('2024-02-29'), before: new Date('2024-03-01'),
  });
  for (const invalid of ['since=2025-02-29', 'until=invalid', 'since=2026-01-02&until=2026-01-01']) {
    assert.equal((await fetch(url + invalid)).status, 400);
  }
  assert.equal(fake.calls.listMessages.length, 1);
});

test('快速列表、摘要和收件箱状态请求只传递指定 UID 和选项', async t => {
  const fake = createFakeMailService();
  const { instance } = await startServer(t, { mailService: fake });
  const account = await createAccount(instance);
  const base = instance.url + '/api/accounts/' + account.id;
  const seen = [];
  fake.listFolders = async (_, options) => {
    seen.push(options.inboxOnly);
    return [];
  };
  await fetch(base + '/folders?inboxOnly=1');
  await fetch(base + '/folders');
  assert.deepEqual(seen, [true, false]);
  const queries = ['known=3,5', 'previews=7'];
  const normalized = [];
  const service = new MailService({
    configStore: { getAccountWithSecret: () => account },
    imap: { listMessages: async (_, options) => normalized.push(options.sync) },
  });
  for (const query of queries) {
    await fetch(base + '/messages?fast=1&validity=99&' + query);
    await service.listMessages(account.id, fake.calls.listMessages.at(-1).options);
  }
  assert.deepEqual(normalized, [{ validity: '99', known: [3, 5] }, { validity: '99', previews: [7] }]);
  await assert.rejects(service.listMessages(account.id, { sync: { previews: ['1:*'] } }), /UID/);
});

test('高级搜索按需透传邮件头分页标识，拒绝错误 UID 和缺失的文件夹版本', async t => {
  const { instance, mailService } = await startServer(t);
  const account = await createAccount(instance);
  const normalized = [];
  const service = new MailService({
    configStore: { getAccountWithSecret: () => account },
    imap: { listMessages: async (_, options) => {
      normalized.push(options);
      return { messages: [] };
    } },
  });
  mailService.listMessages = (...args) => service.listMessages(...args);
  const url = instance.url + '/api/accounts/' + account.id + '/messages?headersOnly=1&from=team';
  for (const suffix of ['', '&page=2&beforeUid=123&validity=45']) {
    assert.equal((await fetch(url + suffix)).status, 200);
  }
  assert.deepEqual(normalized.map(row => row.headerPage), [{}, { beforeUid: 123, validity: '45' }]);
  assert.deepEqual(normalized[1].filters, { from: 'team' });
  for (const suffix of ['&beforeUid=1:*&validity=45', '&beforeUid=1', '&beforeUid=0&validity=1']) {
    assert.equal((await fetch(url + suffix)).status, 400);
  }
  assert.equal(normalized.length, 2);
  const regular = url.split('?')[0] + '?page=2&unreadOnly=1&beforeUid=123';
  assert.equal((await fetch(regular)).status, 400);
  assert.equal((await fetch(regular + '&validity=45')).status, 200);
  assert.deepEqual(normalized[2].cursor, { beforeUid: 123, validity: '45' });
  assert.equal(normalized[2].headerPage, undefined);
  assert.equal(normalized[2].unreadOnly, true);
});

test('断开搜索请求时通知本地邮件服务，后续请求继续可用', async t => {
  const { instance, mailService } = await startServer(t);
  const { id } = await createAccount(instance);
  let started, cancelled;
  const received = new Promise(resolve => { started = resolve; });
  const stopped = new Promise(resolve => { cancelled = resolve; });
  const original = mailService.listMessages;
  mailService.listMessages = async (_, options, { signal }) => {
    started();
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    cancelled();
    signal.throwIfAborted();
  };
  const url = instance.url + '/api/accounts/' + id + '/messages?search=demo';
  const controller = new AbortController();
  const pending = fetch(url, { signal: controller.signal });
  await received;
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  let timer;
  try {
    await Promise.race([stopped, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('搜索请求取消未通知服务端')), 2000);
    })]);
  } finally {
    clearTimeout(timer);
  }
  mailService.listMessages = original;
  assert.equal((await fetch(url)).status, 200);
});

test('Gmail 建连和问候超时只提示网络问题，认证失败单独提示', async () => {
  const account = { provider: 'gmail' };
  let code;
  const service = new MailService({
    configStore: { getAccountWithSecret: () => account },
    imap: { listFolders: async () => { throw Object.assign(new Error('Command failed'), { code, authenticationFailed: code === 'AUTH' }); } },
  });
  for (code of ['CONNECT_TIMEOUT', 'GREETING_TIMEOUT', 'ETIMEOUT']) {
    await assert.rejects(service.listFolders('demo'), error => {
      assert.equal(error.status, 502);
      assert.match(error.message, /超时.*imap\.gmail\.com:993/);
      assert.doesNotMatch(error.message, /授权码|密码/);
      return true;
    });
  }
  code = 'AUTH';
  await assert.rejects(service.listFolders('demo'), /认证失败/);
});

test('sanitizeMailHtml 保留邮件内部样式和布局类名，同时清除 CSS 外链与危险定位', () => {
  const { html } = sanitizeMailHtml(`
    <style>
      .mail-card { width: 640px; border-collapse: separate; padding: 18px; }
      @media (max-width: 600px) { .mail-card { width: 100%; } }
      @import url(https://evil.example/x.css);
      .cover { position: fixed; background: url(https://evil.example/a); }
    </style>
    <table id="mail-root" class="mail-card"><tr><td style="letter-spacing:1px">内容</td></tr></table>
    <script>bad()</script>`);
  assert.match(html, /<style>/i);
  assert.match(html, /\.mail-card/);
  assert.match(html, /class="mail-card"/);
  assert.match(html, /id="mail-root"/);
  assert.match(html, /border-collapse: separate/i);
  assert.doesNotMatch(html, /@import|evil\\.example|position:\\s*fixed|<script/i);
});

test('sanitizeMailHtml 保留常见营销邮件的排版标签与表格属性', () => {
  const { html } = sanitizeMailHtml(
    '<center role="presentation"><table width="640" bgcolor="#fff"><tr><td align="center" valign="top">' +
      '<font face="Arial"><small>提示</small><sup>1</sup></font></td></tr></table></center>',
  );
  assert.match(html, /<center[^>]*role="presentation"/i);
  assert.match(html, /<table[^>]*width="640"[^>]*bgcolor="#fff"/i);
  assert.match(html, /<td[^>]*align="center"[^>]*valign="top"/i);
  assert.match(html, /<font[^>]*face="Arial"/i);
  assert.match(html, /<small>提示<\/small><sup>1<\/sup>/i);
});
