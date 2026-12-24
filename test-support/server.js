import { connectionStats, removeStats } from './mail/imap-connect.js';
import { resetConnections } from './mail/imap.js';
import { resetSystemProxy } from './mail/network.js';
import { openMailCache } from './mail/cache.js';
import { createInboxHub } from './mail/inbox-watch.js';
import { validateSettings } from '../public/preferences.js';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import packageInfo from '../package.json' with { type: 'json' };
import { searchFilters } from './mail/search.js';
import { ConfigStore } from './config.js';
import { createMailService } from './mail/service.js';
import { MAX_ATTACHMENTS, MAX_ATTACHMENT_TOTAL_BYTES } from './mail/smtp.js';
import { sendNativeNotification } from './notifications.js';
import { normalizeAccountInput, normalizeAccountUpdate } from './providers.js';
import { buildContentDisposition, generateCsrfToken, isAllowedOrigin, tokensMatch } from './security.js';

const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const DEFAULT_PORT = 3789;
const MAX_PORT_ATTEMPTS = 20;
const MAX_BODY_BYTES = 15 * 1024 * 1024;

const CSP =
  "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https: http:; frame-src 'self'; object-src 'none'; base-uri 'none'";

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * 创建并启动仅监听 127.0.0.1 的 HTTP 服务。
 * 测试可注入 dataDir / mailService / notify / csrfToken / port。
 */
export async function createServer({
  dataDir,
  mailService,
  notify = sendNativeNotification,
  port = DEFAULT_PORT,
  csrfToken = generateCsrfToken(),
  publicDir = PUBLIC_DIR,
} = {}) {
  const publicRoot = path.resolve(publicDir);
  const configStore = new ConfigStore({ dataDir });
  const service = mailService || createMailService({ configStore });
  const server = http.createServer();
  const cache = openMailCache(configStore);
  function cached(task) {
    if (!cache) return;
    try { return task(cache); } catch {
      console.warn('[mailite] 本地缓存操作失败，将从邮箱同步。');
    }
  }
  const hub = createInboxHub(configStore, service, mailService ? undefined : resetConnections);
  let actualPort = port;

  const applySecurityHeaders = (res) => {
    res.setHeader('Content-Security-Policy', CSP);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
  };

  const assertCsrf = (req) => {
    const token = req.headers['x-csrf-token'];
    if (typeof token !== 'string' || !tokensMatch(token, csrfToken)) {
      throw new HttpError(403, 'CSRF 校验未通过，请刷新页面后重试。');
    }
    const origin = req.headers.origin;
    if (origin && !isAllowedOrigin(String(origin), actualPort)) {
      throw new HttpError(403, '请求来源不被允许。');
    }
  };

  const requireAccount = (id) => {
    const account = configStore.getAccount(id);
    if (!account) throw new HttpError(404, '账户不存在。');
    return account;
  };

  const callService = async (task) => {
    try {
      return await task();
    } catch (error) {
      throw toHttpError(error);
    }
  };

  const handleAccounts = async (req, res, pathname, requestUrl) => {
    const method = req.method || 'GET';

    if (pathname === '/api/accounts') {
      if (method === 'GET') {
        return sendJson(res, 200, { accounts: configStore.listAccounts(), realtime: Boolean(service.watchInbox), localCache: Boolean(cache), prefetch: Boolean(service.supportsPrefetch) });
      }
      if (method === 'POST') {
        assertCsrf(req);
        const body = await readJsonBody(req);
        const normalized = normalizeAccountInput(body);
        if (!normalized.ok) throw new HttpError(400, normalized.error);
        try {
          await service.validateAccount(normalized.account);
        } catch (error) {
          throw new HttpError(400, errorMessage(error, '账户连接验证失败。'));
        }
        const account = configStore.addAccount(normalized.account);
        hub.sync();
        return sendJson(res, 201, { account });
      }
      throw new HttpError(405, '不支持的请求方法。');
    }

    const testMatch = pathname.match(/^\/api\/accounts\/([^/]+)\/test$/);
    if (testMatch) {
      if (method !== 'POST') throw new HttpError(405, '不支持的请求方法。');
      assertCsrf(req);
      const id = decodeId(testMatch[1]);
      const account = configStore.getAccountWithSecret(id);
      if (!account) throw new HttpError(404, '账户不存在。');
      try {
        await service.validateAccount(account);
      } catch (error) {
        throw new HttpError(400, errorMessage(error, '账户连接验证失败。'));
      }
      return sendJson(res, 200, { ok: true });
    }

    const foldersMatch = pathname.match(/^\/api\/accounts\/([^/]+)\/folders$/);
    if (foldersMatch) {
      if (method !== 'GET') throw new HttpError(405, '不支持的请求方法。');
      const id = decodeId(foldersMatch[1]);
      requireAccount(id);
      const cacheVersion = cache?.version(id);
      const controller = new AbortController();
      const cancel = () => controller.abort();
      req.once('aborted', cancel);
      res.once('close', cancel);
      try {
        const folders = await callService(() => service.listFolders(id, {
          inboxOnly: requestUrl.searchParams.get('inboxOnly') === '1',
          signal: controller.signal,
        }));
        if (!controller.signal.aborted && cacheVersion === cache?.version(id) && requestUrl.searchParams.get('inboxOnly') !== '1') {
          cached(db => db.folders(id, folders));
        }
        if (!controller.signal.aborted) return sendJson(res, 200, { folders });
      } catch (error) {
        if (!controller.signal.aborted) throw error;
      } finally {
        req.off('aborted', cancel);
        res.off('close', cancel);
      }
      return;
    }

    const messagesMatch = pathname.match(/^\/api\/accounts\/([^/]+)\/messages$/);
    if (messagesMatch) {
      if (method !== 'GET') throw new HttpError(405, '不支持的请求方法。');
      const id = decodeId(messagesMatch[1]);
      requireAccount(id);
      const folder = requestUrl.searchParams.get('folder') || 'INBOX';
      const page = parseIntegerParam(requestUrl.searchParams.get('page'), 1, '页码');
      const pageSize = parseIntegerParam(requestUrl.searchParams.get('pageSize'), 20, '每页数量');
      if (page < 1) throw new HttpError(400, '页码必须大于 0。');
      if (pageSize < 1 || pageSize > 50) throw new HttpError(400, '每页数量必须在 1-50 之间。');
      const search = requestUrl.searchParams.get('search') || '';
      const unreadOnly = requestUrl.searchParams.get('unreadOnly') === '1';
      const flaggedOnly = requestUrl.searchParams.get('flaggedOnly') === '1';
      const params = requestUrl.searchParams;
      const boundary = { beforeUid: params.get('beforeUid'), validity: params.get('validity') };
      const paging = params.get('headersOnly') === '1' ? { headerPage: boundary }
        : params.has('beforeUid') ? { cursor: boundary } : {};
      const sync = params.get('fast') === '1' ? {
        validity: params.get('validity') || '',
        ...(params.has('afterUid') ? { afterUid: Number(params.get('afterUid')), previousTotal: Number(params.get('previousTotal')) } : {}),
        known: params.get('known')?.split(','),
        previews: params.get('previews')?.split(','),
      } : null;
      const cacheVersion = cache?.version(id);
      const controller = new AbortController();
      const cancel = () => controller.abort();
      // Bun 在客户端断开时触发请求的 aborted，Node 还会关闭响应。
      req.once('aborted', cancel);
      res.once('close', cancel);
      try {
        const result = await callService(() =>
          service.listMessages(id, {
            folder, page, pageSize, search, unreadOnly, flaggedOnly,
            ...(params.get('oldest') === '1' ? { oldest: true } : {}), ...searchFilters(params), ...(sync ? { sync } : {}), ...paging,
          }, { signal: controller.signal, background: params.get('background') === '1' }),
        );
        if (!controller.signal.aborted && cacheVersion === cache?.version(id) && !search && !unreadOnly && !flaggedOnly &&
            !searchFilters(params).filters && params.get('oldest') !== '1' && (page === 1 || boundary.beforeUid)) {
          cached(db => db.saveList(id, folder, result.previews ? { ...result, validity: sync?.validity } : result, boundary.beforeUid));
        }
        if (!controller.signal.aborted) return sendJson(res, 200, result);
      } catch (error) {
        if (!controller.signal.aborted) throw error;
      } finally {
        req.off('aborted', cancel);
        res.off('close', cancel);
      }
      return;
    }

    const batchFlagsMatch = pathname.match(/^\/api\/accounts\/([^/]+)\/messages\/batch\/flags$/);
    if (batchFlagsMatch) {
      if (method !== 'POST') throw new HttpError(405, '不支持的请求方法。');
      assertCsrf(req);
      const id = decodeId(batchFlagsMatch[1]);
      requireAccount(id);
      const body = await readJsonObject(req);
      const result = await callService(() =>
        service.setMessageFlagsBatch(id, {
          ...(body.validity ? { validity: String(body.validity) } : {}),
          folder: typeof body.folder === 'string' ? body.folder : 'INBOX',
          uids: body.uids,
          seen: optionalBoolean(body.seen, 'seen'),
          flagged: optionalBoolean(body.flagged, 'flagged'),
        }),
      );
      cached(db => db.change(id, body.folder || 'INBOX', body.uids, body));
      return sendJson(res, 200, result);
    }

    const batchDeleteMatch = pathname.match(/^\/api\/accounts\/([^/]+)\/messages\/batch\/delete$/);
    if (batchDeleteMatch) {
      if (method !== 'POST') throw new HttpError(405, '不支持的请求方法。');
      assertCsrf(req);
      const id = decodeId(batchDeleteMatch[1]);
      requireAccount(id);
      const body = await readJsonObject(req);
      const result = await callService(() =>
        service.deleteMessages(id, {
          ...(body.validity ? { validity: String(body.validity) } : {}),
          folder: typeof body.folder === 'string' ? body.folder : 'INBOX',
          uids: body.uids,
          permanent: optionalBoolean(body.permanent, 'permanent') === true,
        }),
      );
      cached(db => db.change(id, body.folder || 'INBOX', body.uids));
      return sendJson(res, 200, result);
    }

    const batchMoveMatch = pathname.match(/^\/api\/accounts\/([^/]+)\/messages\/batch\/move$/);
    if (batchMoveMatch) {
      if (method !== 'POST') throw new HttpError(405, '不支持的请求方法。');
      assertCsrf(req);
      const id = decodeId(batchMoveMatch[1]);
      requireAccount(id);
      const body = await readJsonObject(req);
      if (typeof body.target !== 'string' || !body.target.trim()) {
        throw new HttpError(400, '请选择目标文件夹。');
      }
      const result = await callService(() =>
        service.moveMessages(id, {
          ...(body.validity ? { validity: String(body.validity) } : {}),
          folder: typeof body.folder === 'string' ? body.folder : 'INBOX',
          uids: body.uids,
          target: body.target.trim(),
        }),
      );
      cached(db => db.change(id, body.folder || 'INBOX', body.uids));
      return sendJson(res, 200, result);
    }

    const flagsMatch = pathname.match(/^\/api\/accounts\/([^/]+)\/messages\/([^/]+)\/flags$/);
    if (flagsMatch) {
      if (method !== 'POST') throw new HttpError(405, '不支持的请求方法。');
      assertCsrf(req);
      const id = decodeId(flagsMatch[1]);
      requireAccount(id);
      const uid = parseIntegerParam(flagsMatch[2], NaN, '邮件 UID');
      if (!(uid > 0)) throw new HttpError(400, '邮件 UID 不合法。');
      const body = await readJsonObject(req);
      const result = await callService(() =>
        service.setMessageFlags(id, {
          ...(body.validity ? { validity: String(body.validity) } : {}),
          folder: typeof body.folder === 'string' ? body.folder : 'INBOX',
          uid,
          seen: optionalBoolean(body.seen, 'seen'),
          flagged: optionalBoolean(body.flagged, 'flagged'),
        }),
      );
      cached(db => db.change(id, body.folder || 'INBOX', [uid], body));
      return sendJson(res, 200, result);
    }

    const deleteMatch = pathname.match(/^\/api\/accounts\/([^/]+)\/messages\/([^/]+)\/delete$/);
    if (deleteMatch) {
      if (method !== 'POST') throw new HttpError(405, '不支持的请求方法。');
      assertCsrf(req);
      const id = decodeId(deleteMatch[1]);
      requireAccount(id);
      const uid = parseIntegerParam(deleteMatch[2], NaN, '邮件 UID');
      if (!(uid > 0)) throw new HttpError(400, '邮件 UID 不合法。');
      const body = await readJsonObject(req);
      const result = await callService(() =>
        service.deleteMessage(id, {
          ...(body.validity ? { validity: String(body.validity) } : {}),
          folder: typeof body.folder === 'string' ? body.folder : 'INBOX',
          uid,
          permanent: optionalBoolean(body.permanent, 'permanent') === true,
        }),
      );
      cached(db => db.change(id, body.folder || 'INBOX', [uid]));
      return sendJson(res, 200, result);
    }

    const markFolderReadMatch = pathname.match(/^\/api\/accounts\/([^/]+)\/folders\/read$/);
    if (markFolderReadMatch) {
      if (method !== 'POST') throw new HttpError(405, '不支持的请求方法。');
      assertCsrf(req);
      const id = decodeId(markFolderReadMatch[1]);
      requireAccount(id);
      const body = await readJsonObject(req);
      if (typeof body.folder !== 'string' || !body.folder.trim()) {
        throw new HttpError(400, '文件夹不能为空。');
      }
      const result = await callService(() =>
        service.markFolderRead(id, { folder: body.folder.trim() }),
      );
      cached(db => db.change(id, body.folder || 'INBOX', null, { seen: true }));
      return sendJson(res, 200, result);
    }

    const moveMatch = pathname.match(/^\/api\/accounts\/([^/]+)\/messages\/([^/]+)\/move$/);
    if (moveMatch) {
      if (method !== 'POST') throw new HttpError(405, '不支持的请求方法。');
      assertCsrf(req);
      const id = decodeId(moveMatch[1]);
      requireAccount(id);
      const uid = parseIntegerParam(moveMatch[2], NaN, '邮件 UID');
      if (!(uid > 0)) throw new HttpError(400, '邮件 UID 不合法。');
      const body = await readJsonObject(req);
      if (typeof body.target !== 'string' || !body.target.trim()) {
        throw new HttpError(400, '请选择目标文件夹。');
      }
      const result = await callService(() =>
        service.moveMessage(id, {
          ...(body.validity ? { validity: String(body.validity) } : {}),
          folder: typeof body.folder === 'string' ? body.folder : 'INBOX',
          uid,
          target: body.target.trim(),
        }),
      );
      cached(db => db.change(id, body.folder || 'INBOX', [uid]));
      return sendJson(res, 200, result);
    }

    const attachmentMatch = pathname.match(/^\/api\/accounts\/([^/]+)\/messages\/([^/]+)\/attachments\/([^/]+)$/);
    if (attachmentMatch) {
      if (method !== 'GET') throw new HttpError(405, '不支持的请求方法。');
      const id = decodeId(attachmentMatch[1]);
      requireAccount(id);
      const uid = parseIntegerParam(attachmentMatch[2], NaN, '邮件 UID');
      if (!(uid > 0)) throw new HttpError(400, '邮件 UID 不合法。');
      const index = parseIntegerParam(attachmentMatch[3], NaN, '附件序号');
      if (!(index >= 0)) throw new HttpError(400, '附件序号不合法。');
      const folder = requestUrl.searchParams.get('folder') || 'INBOX';
      const part = requestUrl.searchParams.get('part');
      const validity = requestUrl.searchParams.get('validity');
      const attachment = await callService(() => service.downloadAttachment(id, { folder, uid, ...(validity ? { validity } : {}), index, ...(part ? { part } : {}) }));
      return sendAttachment(res, attachment, index);
    }

    const rawMessageMatch = pathname.match(/^\/api\/accounts\/([^/]+)\/messages\/([^/]+)\/raw$/);
    if (rawMessageMatch) {
      if (method !== 'GET') throw new HttpError(405, '不支持的请求方法。');
      const id = decodeId(rawMessageMatch[1]);
      requireAccount(id);
      const uid = parseIntegerParam(rawMessageMatch[2], NaN, '邮件 UID');
      if (!(uid > 0)) throw new HttpError(400, '邮件 UID 不合法。');
      const folder = requestUrl.searchParams.get('folder') || 'INBOX';
      const validity = requestUrl.searchParams.get('validity');
      const result = await callService(() => service.getRawMessage(id, { folder, uid, ...(validity ? { validity } : {}) }));
      const source = Buffer.isBuffer(result?.source) ? result.source : Buffer.from(result?.source || '');
      if (source.length === 0) throw new HttpError(404, '邮件不存在或已被删除。');
      const subjectName = String(result?.subject || '')
        .trim()
        .replace(/\s+/g, ' ')
        .slice(0, 80);
      const filename = `${subjectName || '邮件'}-${uid}.eml`;
      res.statusCode = 200;
      res.setHeader('Content-Type', 'message/rfc822');
      res.setHeader('Content-Disposition', buildContentDisposition(filename));
      res.setHeader('Content-Length', source.length);
      res.setHeader('Cache-Control', 'no-store');
      res.end(source);
      return;
    }

    const messageMatch = pathname.match(/^\/api\/accounts\/([^/]+)\/messages\/([^/]+)$/);
    if (messageMatch) {
      if (method !== 'GET') throw new HttpError(405, '不支持的请求方法。');
      const id = decodeId(messageMatch[1]);
      requireAccount(id);
      const uid = parseIntegerParam(messageMatch[2], NaN, '邮件 UID');
      if (!(uid > 0)) throw new HttpError(400, '邮件 UID 不合法。');
      const folder = requestUrl.searchParams.get('folder') || 'INBOX';
      const allowRemoteImages = ['1', 'true', 'yes'].includes(
        String(requestUrl.searchParams.get('allowRemoteImages') || '').toLowerCase(),
      );
      const cacheVersion = cache?.version(id);
      const controller = new AbortController();
      const cancel = () => controller.abort();
      req.once('aborted', cancel);
      res.once('close', cancel);
      try {
        const validity = requestUrl.searchParams.get('validity') || '';
        const prefetch = requestUrl.searchParams.get('prefetch') === '1';
        const message = await callService(() => service.getMessage(id, {
          folder, uid, allowRemoteImages, ...(validity ? { validity } : {}),
          ...(requestUrl.searchParams.get('compact') === '1' ? { compact: true } : {}),
          ...(prefetch ? { prefetch } : {}), ...(prefetch || requestUrl.searchParams.get('peek') === '1' ? { peek: true } : {}),
        }, { signal: controller.signal }));
        if (!controller.signal.aborted && cacheVersion === cache?.version(id) && validity && message?.uid === uid) {
          cached(db => {
            if (configStore.getPreferences().settings?.bodyCache !== 0) db.body(id, folder, validity, uid, allowRemoteImages, message);
            if (!prefetch && message.seen && requestUrl.searchParams.get('peek') !== '1') db.change(id, folder, [uid], { seen: true });
          });
        }
        if (!controller.signal.aborted) return sendJson(res, 200, message);
      } catch (error) {
        if (!controller.signal.aborted) throw error;
      } finally {
        req.off('aborted', cancel);
        res.off('close', cancel);
      }
    }

    const sendMatch = pathname.match(/^\/api\/accounts\/([^/]+)\/send$/);
    if (sendMatch) {
      if (method !== 'POST') throw new HttpError(405, '不支持的请求方法。');
      assertCsrf(req);
      const id = decodeId(sendMatch[1]);
      requireAccount(id);
      const body = await readOutgoingMessage(req);
      const result = await callService(() =>
        service.sendMessage(id, {
          to: body.to,
          cc: body.cc,
          bcc: body.bcc,
          subject: body.subject,
          text: body.text,
          attachments: body.attachments === undefined ? [] : body.attachments,
        }),
      );
      if (result?.ok !== true) throw new HttpError(502, '发送结果暂时无法确认。');
      return sendJson(res, 200, result);
    }

    const detailMatch = pathname.match(/^\/api\/accounts\/([^/]+)$/);
    if (detailMatch) {
      const id = decodeId(detailMatch[1]);

      if (method === 'DELETE') {
        assertCsrf(req);
        cached(db => db.clear(id));
        if (!configStore.deleteAccount(id)) throw new HttpError(404, '账户不存在。');
        removeStats(id);
        hub.sync();
        return sendJson(res, 200, { ok: true });
      }

      if (method === 'PUT') {
        assertCsrf(req);
        const existing = configStore.getAccountWithSecret(id);
        if (!existing) throw new HttpError(404, '账户不存在。');
        const body = await readJsonObject(req);
        const normalized = normalizeAccountUpdate(body);
        if (!normalized.ok) throw new HttpError(400, normalized.error);
        const update = normalized.update;

        // 仅修改显示名称无需联网校验；修改凭据或服务器配置时先验证连接。
        if (update.secret || update.imap || update.smtp) {
          const candidate = {
            ...existing,
            secret: update.secret || existing.secret,
            imap: update.imap || existing.imap,
            smtp: update.smtp || existing.smtp,
          };
          try {
            await service.validateAccount(candidate);
          } catch (error) {
            throw new HttpError(400, errorMessage(error, '账户连接验证失败。'));
          }
        }

        const account = configStore.updateAccount(id, update);
        if (update.imap || update.secret) cached(db => db.clear(id));
        hub.sync(id);
        if (!account) throw new HttpError(404, '账户不存在。');
        return sendJson(res, 200, { account });
      }

      throw new HttpError(405, '不支持的请求方法。');
    }

    throw new HttpError(404, '接口不存在。');
  };

  const handleApi = async (req, res, requestUrl) => {
    const { pathname } = requestUrl;
    const method = req.method || 'GET';

    if (pathname === '/api/health' && method === 'GET') {
      return sendJson(res, 200, { ok: true, name: 'mailite', version: packageInfo.version });
    }
    if (pathname === '/api/session' && method === 'GET') {
      return sendJson(res, 200, { csrfToken });
    }
    if (pathname === '/api/inbox-events' && method === 'GET' && service.watchInbox) {
      assertCsrf(req);
      return hub.subscribe(req, res);
    }
    if (pathname === '/api/network/stats' && method === 'GET') {
      assertCsrf(req);
      const entries = configStore.listAccounts().map(({ id }) => [id, connectionStats(id)]);
      return sendJson(res, 200, Object.fromEntries(entries));
    }
    if (pathname === '/api/network/reset' && method === 'POST') {
      assertCsrf(req);
      resetSystemProxy();
      resetConnections();
      hub.sync(true);
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === '/api/cache') {
      assertCsrf(req);
      const params = requestUrl.searchParams;
      const id = params.get('id');
      if (id) requireAccount(id);
      if (method === 'DELETE') {
        cache?.clear(id);
        return sendJson(res, 200, { ok: true });
      }
      if (method !== 'GET') throw new HttpError(405, '不支持的请求方法。');
      if (!id) return sendJson(res, 200, { bytes: cached(db => db.bytes()) || 0 });
      const folder = params.get('folder') || 'INBOX';
      if (params.has('uid')) {
        const message = cached(db => db.body(id, folder, params.get('validity'), Number(params.get('uid')), params.get('remote') === '1'));
        return sendJson(res, 200, { message });
      }
      const count = Math.max(1, Math.min(1000, Number(params.get('count')) || 1000));
      const before = Number(params.get('before')) || 0;
      return sendJson(res, 200, cached(db => db.snapshot(id, folder, count, before)) || {});
    }
    if (pathname === '/api/settings/info' && method === 'GET') {
      assertCsrf(req);
      return sendJson(res, 200, { dataDir: configStore.dataDir, version: packageInfo.version });
    }
    if (pathname === '/api/preferences') {
      if (method === 'GET') {
        return sendJson(res, 200, { preferences: configStore.getPreferences() });
      }
      if (method === 'PUT') {
        assertCsrf(req);
        const body = await readJsonObject(req);
        if (body.notifications !== undefined && typeof body.notifications !== 'boolean') {
          throw new HttpError(400, '通知设置必须是布尔值。');
        }
        if (
          body.accountOrder !== undefined &&
          (!Array.isArray(body.accountOrder) ||
            body.accountOrder.some((id) => typeof id !== 'string' || !id.trim()))
        ) {
          throw new HttpError(400, '账户排序格式不正确。');
        }
        if (body.settings !== undefined) {
          try { validateSettings(body.settings); } catch (error) { throw new HttpError(400, error.message); }
        }
        const preferences = configStore.updatePreferences({
          settings: body.settings,
          notifications: body.notifications,
          accountOrder: body.accountOrder,
        });
        if (body.settings?.diskCache != null) cached(db => db.resize(body.settings.diskCache));
        if (body.settings?.bodyCache === 0) cached(db => db.clearBodies());
        if (body.settings) {
          const reconnect = ['proxy','host','port','scope','proxyAccounts','ip','timeout','retries','fallbackProxy','concurrency']
            .some(key => key in body.settings);
          if (reconnect) {
            resetConnections();
            resetSystemProxy();
          }
          hub.sync(reconnect);
        }
        return sendJson(res, 200, { preferences });
      }
      throw new HttpError(405, '不支持的请求方法。');
    }
    if (pathname === '/api/notifications') {
      if (method !== 'POST') throw new HttpError(405, '不支持的请求方法。');
      assertCsrf(req);
      const body = await readJsonObject(req);
      const title = typeof body.title === 'string' ? body.title.trim() : '';
      if (!title) throw new HttpError(400, '通知标题不能为空。');
      const result = notify({ title, body: typeof body.body === 'string' ? body.body : '' });
      return sendJson(res, 202, result);
    }
    if (pathname === '/api/accounts' || pathname.startsWith('/api/accounts/')) {
      return handleAccounts(req, res, pathname, requestUrl);
    }

    throw new HttpError(404, '接口不存在。');
  };

  const handleRequest = async (req, res) => {
    applySecurityHeaders(res);
    // 校验 Host，防止 DNS 重绑定把本机服务暴露给恶意域名。
    const host = String(req.headers.host || '').toLowerCase();
    if (host !== `127.0.0.1:${actualPort}` && host !== `localhost:${actualPort}`) {
      throw new HttpError(403, '拒绝访问：仅允许通过本机地址访问。');
    }
    const requestUrl = new URL(req.url, 'http://127.0.0.1');

    if (requestUrl.pathname.startsWith('/api/')) {
      res.setHeader('Cache-Control', 'no-store');
      return handleApi(req, res, requestUrl);
    }
    return serveStatic(req, res, requestUrl, publicRoot);
  };

  server.on('request', (req, res) => {
    handleRequest(req, res).catch((error) => {
      respondError(res, error);
    });
  });

  actualPort = await listen(server, port);

  return {
    server,
    configStore,
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}`,
    csrfToken,
    close: () => { hub.close(); return closeServer(server).finally(() => cache?.close()); },
  };
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(body));
  res.end(body);
}

function respondError(res, error) {
  if (res.headersSent) {
    res.end();
    return;
  }
  if (error instanceof HttpError) {
    sendJson(res, error.status, { error: error.message });
    return;
  }
  // 只记录摘要，不输出堆栈与凭据。
  console.error(`[mailite] 请求处理失败：${error?.message || '未知错误'}`);
  sendJson(res, 500, { error: '服务器内部错误，请稍后重试。' });
}

function errorMessage(error, fallback) {
  const message = error instanceof Error ? error.message : '';
  return message ? message.replace(/\s+/g, ' ').trim().slice(0, 300) : fallback;
}

function toHttpError(error) {
  if (error instanceof HttpError) return error;
  const status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599
    ? error.status
    : 502;
  return new HttpError(status, errorMessage(error, '邮件操作失败，请稍后重试。'));
}

function parseIntegerParam(raw, fallback, label) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  const value = String(raw).trim();
  if (!/^\d+$/.test(value)) throw new HttpError(400, `${label}不合法。`);
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new HttpError(400, `${label}不合法。`);
  return number;
}

function optionalBoolean(value, label) {
  if (value === undefined) return undefined;
  if (typeof value === 'boolean') return value;
  throw new HttpError(400, `${label} 必须是布尔值。`);
}

async function readJsonObject(req) {
  const body = await readJsonBody(req);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, '请求体格式不正确。');
  }
  return body;
}

function sendAttachment(res, attachment, index) {
  const content = Buffer.isBuffer(attachment?.content)
    ? attachment.content
    : Buffer.from(attachment?.content || '');
  const filename = attachment?.filename || `附件${index + 1}`;
  res.statusCode = 200;
  res.setHeader('Content-Type', attachment?.contentType || 'application/octet-stream');
  res.setHeader('Content-Disposition', buildContentDisposition(filename));
  res.setHeader('Content-Length', content.length);
  res.setHeader('Cache-Control', 'no-store');
  res.end(content);
}

function decodeId(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, '账户 ID 不合法。');
  }
}

async function readOutgoingMessage(req) {
  const contentType = req.headers['content-type'] || '';
  if (!/^multipart\/form-data\s*;/i.test(contentType)) return readJsonObject(req);

  const buffer = await readRequestBody(req);
  let message, files;
  try {
    const form = await new Response(buffer, { headers: { 'Content-Type': contentType } }).formData();
    message = JSON.parse(form.get('message'));
    files = form.getAll('attachment');
  } catch {
    throw new HttpError(400, '邮件表单格式不正确。');
  }
  if (!message || !files.length || files.length !== message.attachmentCount ||
      files.some(file => typeof file === 'string' || !file.size)) {
    throw new HttpError(400, '附件为空或数量不匹配，请重新选择附件。');
  }
  if (files.length > MAX_ATTACHMENTS) throw new HttpError(400, `最多只能添加 ${MAX_ATTACHMENTS} 个附件。`);
  if (files.reduce((total, file) => total + file.size, 0) > MAX_ATTACHMENT_TOTAL_BYTES) {
    throw new HttpError(400, '附件总大小超过 10MB 限制。');
  }
  const attachments = await Promise.all(files.map(async file => ({
    filename: file.name,
    contentType: file.type,
    content: Buffer.from(await file.arrayBuffer()),
  })));
  return { ...message, attachments };
}

async function readJsonBody(req) {
  const buffer = await readRequestBody(req);
  if (!buffer.length) return {};
  try {
    return JSON.parse(buffer.toString('utf8'));
  } catch {
    throw new HttpError(400, '请求体不是合法的 JSON。');
  }
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      reject(new HttpError(413, '请求体过大（上限 15MB）。'));
      req.resume();
      return;
    }

    const chunks = [];
    let size = 0;
    let settled = false;

    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
      req.resume();
    };

    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        fail(new HttpError(413, '请求体过大（上限 15MB）。'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, size));
    });
    req.on('error', (error) => fail(error));
  });
}

async function serveStatic(req, res, requestUrl, publicRoot) {
  const method = req.method || 'GET';
  if (method !== 'GET' && method !== 'HEAD') {
    throw new HttpError(405, '不支持的请求方法。');
  }

  let pathname;
  try {
    pathname = decodeURIComponent(requestUrl.pathname);
  } catch {
    throw new HttpError(400, '请求地址不合法。');
  }
  if (pathname === '/' || pathname === '') pathname = '/index.html';

  const filePath = path.resolve(publicRoot, `.${pathname}`);
  if (filePath !== publicRoot && !filePath.startsWith(publicRoot + path.sep)) {
    throw new HttpError(404, '页面不存在。');
  }

  let data;
  try {
    data = await fs.readFile(filePath);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'EISDIR') {
      throw new HttpError(404, '页面不存在。');
    }
    throw error;
  }

  res.statusCode = 200;
  res.setHeader('Content-Type', MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream');
  res.setHeader('Content-Length', data.length);
  res.setHeader('Cache-Control', 'no-cache');
  res.end(method === 'HEAD' ? undefined : data);
}

function listen(server, startPort) {
  return new Promise((resolve, reject) => {
    let attempt = 0;
    let currentPort = startPort;

    const onListening = () => {
      server.removeListener('error', onError);
      const address = server.address();
      resolve(typeof address === 'object' && address ? address.port : currentPort);
    };

    const onError = (error) => {
      if (error?.code === 'EADDRINUSE' && attempt < MAX_PORT_ATTEMPTS) {
        attempt += 1;
        currentPort += 1;
        server.listen(currentPort, '127.0.0.1');
        return;
      }
      server.removeListener('listening', onListening);
      reject(error);
    };

    server.on('error', onError);
    server.on('listening', onListening);
    server.listen(currentPort, '127.0.0.1');
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
  });
}
