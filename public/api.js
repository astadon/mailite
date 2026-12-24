/**
 * 与本地 Mailite 服务通信的轻量封装。
 * - 首次需要写操作时读取一次 /api/session 的 csrfToken
 * - 所有 POST / DELETE 自动携带 X-CSRF-Token
 * - 服务重启导致令牌失效时自动重新获取并重试一次
 */

let csrfToken = '';
let sessionPromise = null;

export class ApiError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

async function fetchSession(force = false) {
  if (force) {
    csrfToken = '';
    sessionPromise = null;
  }
  if (csrfToken) return csrfToken;
  if (!sessionPromise) {
    sessionPromise = fetch('/api/session', { headers: { Accept: 'application/json' } })
      .then(async (response) => {
        if (!response.ok) {
          throw new ApiError('无法获取安全令牌，请刷新页面后重试。', response.status);
        }
        const data = await response.json();
        csrfToken = typeof data?.csrfToken === 'string' ? data.csrfToken : '';
        if (!csrfToken) throw new ApiError('安全令牌缺失，请刷新页面后重试。', 500);
        return csrfToken;
      })
      .finally(() => {
        sessionPromise = null;
      });
  }
  return sessionPromise;
}

/** 预热会话令牌；失败不抛出，等待后续请求再提示。 */
export async function initSession() {
  try {
    await fetchSession();
  } catch {
    // 服务未就绪时由具体请求给出中文错误。
  }
}

const writes = new Set();
export async function finishWrites() {
  while (writes.size) await Promise.allSettled([...writes]);
}

export async function request(path, options = {}) {
  const pending = performRequest(path, options);
  if (!options.method || ['GET','HEAD'].includes(options.method)) return pending;
  writes.add(pending);
  try { return await pending; }
  finally { writes.delete(pending); }
}

async function performRequest(path, { method = 'GET', body, signal, retry = true, protectedRead = false } = {}) {
  const headers = { Accept: 'application/json' };
  let payload;

  if (body instanceof FormData) {
    // 由浏览器生成 multipart 边界，附件无需在主线程读取和转码。
    payload = body;
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }

  const isWrite = method !== 'GET' && method !== 'HEAD';
  if (isWrite || protectedRead) {
    headers['X-CSRF-Token'] = await fetchSession();
  }

  let response;
  try {
    response = await fetch(path, { method, headers, signal, body: payload });
  } catch (error) {
    // 账号切换、搜索和后台轮询会主动取消旧请求。保留 AbortError，
    // 让调用方安静地丢弃它，而不是显示“无法连接本地服务”。
    if (error?.name === 'AbortError') throw error;
    throw new ApiError('无法连接本地服务，请确认 Mailite 仍在运行。', 0);
  }

  const contentType = response.headers.get('content-type') || '';
  let data = null;
  if (contentType.includes('application/json')) {
    try {
      data = await response.json();
    } catch {
      data = null;
    }
  }

  if (!response.ok) {
    const message =
      data && typeof data.error === 'string' && data.error
        ? data.error
        : `请求失败（HTTP ${response.status}），请稍后重试。`;

    if ((isWrite || protectedRead) && retry && response.status === 403 && /CSRF/i.test(message)) {
      await fetchSession(true);
      return request(path, { method, body, signal, protectedRead, retry: false });
    }

    throw new ApiError(message, response.status);
  }

  return data;
}

export const api = {
  /** 全局偏好设置（新邮件系统通知开关等） */
  networkStats: (signal) => request('/api/network/stats', { protectedRead: true, signal }),
  resetNetwork: () => request('/api/network/reset', { method: 'POST' }),
  localMail: (params, signal) => request('/api/cache?' + new URLSearchParams(params), { protectedRead: true, signal }),
  clearLocalMail: id => request('/api/cache' + (id ? '?id=' + encodeURIComponent(id) : ''), { method: 'DELETE' }),
  getContacts: id => request('/api/contacts' + (id ? '?id=' + encodeURIComponent(id) : ''), { protectedRead: true }),
  saveContacts: (accountId, contacts) => request('/api/contacts', { method: 'PUT', body: { accountId, contacts } }),
  clearContacts: id => request('/api/contacts' + (id ? '?id=' + encodeURIComponent(id) : ''), { method: 'DELETE' }),
  getDraft: (id, key, signal) => {
    const query = new URLSearchParams();
    if (id) query.set('id', id);
    if (key) query.set('key', key);
    return request('/api/drafts' + (query.size ? '?' + query : ''), { protectedRead: true, signal });
  },
  saveDraft: (accountId, key, draft) => request('/api/drafts', { method: 'PUT', body: { accountId, key, draft } }),
  deleteDraft: (id, key) => {
    const query = new URLSearchParams();
    if (id) query.set('id', id);
    if (key) query.set('key', key);
    return request('/api/drafts' + (query.size ? '?' + query : ''), { method: 'DELETE' });
  },
  settingsInfo: (signal) => request('/api/settings/info', { protectedRead: true, signal }),
  getPreferences: () => request('/api/preferences'),

  /** 更新全局偏好设置 */
  updatePreferences: (preferences) => request('/api/preferences', { method: 'PUT', body: preferences }),

  /** 发送桌面系统通知（由本地服务调用系统通知通道） */
  sendNotification: (payload) => request('/api/notifications', { method: 'POST', body: payload }),

  /** 账户列表 */
  listAccounts: () => request('/api/accounts'),

  /** 新增账户（服务端会先验证 IMAP/SMTP 连接） */
  addAccount: (account) => request('/api/accounts', { method: 'POST', body: account }),

  /** 更新账户（显示名称 / 凭据 / 自定义服务器配置） */
  updateAccount: (id, payload) =>
    request(`/api/accounts/${encodeURIComponent(id)}`, { method: 'PUT', body: payload }),

  /** 重新测试账户连接 */
  testAccount: (id) => request(`/api/accounts/${encodeURIComponent(id)}/test`, { method: 'POST' }),

  /** 删除账户 */
  deleteAccount: (id) => request(`/api/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  /** 文件夹列表 */
  listFolders: (id, inboxOnly = false, signal, options) => {
    const params = new URLSearchParams();
    if (inboxOnly) params.set('inboxOnly', '1');
    else if (options) {
      params.set('progressive', '1');
      if (options.force) params.set('force', '1');
      if (options.revision) params.set('revision', options.revision);
    }
    return request(`/api/accounts/${encodeURIComponent(id)}/folders${params.size ? '?' + params : ''}`, { signal });
  },

  /** 邮件列表（unreadOnly 只看未读，flaggedOnly 只看星标） */
  listMessages: (id, { folder, page, pageSize, search, signal, background, oldest, filters, sync, headerPage, cursor, unreadOnly = false, flaggedOnly = false }) => {
    const query = new URLSearchParams();
    query.set('folder', folder);
    query.set('page', String(page));
    query.set('pageSize', String(pageSize));
    if (background) query.set('background', '1');
    if (oldest) query.set('oldest','1');
    if (headerPage) query.set('headersOnly', '1');
    const boundary = headerPage || cursor;
    if (boundary?.beforeUid) {
      query.set('beforeUid', String(boundary.beforeUid));
      query.set('validity', boundary.validity);
    }
    if (sync) {
      query.set('fast', '1');
      if (sync.validity) query.set('validity', sync.validity);
      if (sync.afterUid) {
        query.set('afterUid', sync.afterUid);
        query.set('previousTotal', sync.previousTotal);
        if (sync.deferStructure) query.set('deferStructure', '1');
      }
      if (sync.known?.length) query.set('known', sync.known.join(','));
      if (sync.previews?.length) query.set('previews', sync.previews.join(','));
    }
    for (const key of ['from', 'to', 'subject', 'since', 'until']) {
      if (filters?.[key]) query.set(key, filters[key]);
    }
    if (search) query.set('search', search);
    if (unreadOnly) query.set('unreadOnly', '1');
    if (flaggedOnly) query.set('flaggedOnly', '1');
    return request(`/api/accounts/${encodeURIComponent(id)}/messages?${query.toString()}`, { signal });
  },

  /** 邮件详情（allowRemoteImages 为真时放行远程图片） */
  getMessage: (id, { folder, uid, peek, signal, allowRemoteImages = false, validity, prefetch, compact }) => {
    const query = new URLSearchParams();
    query.set('folder', folder);
    if (validity) query.set('validity', validity);
    if (prefetch) query.set('prefetch', '1');
    if (compact) query.set('compact', '1');
    if (peek) query.set('peek', '1');
    if (allowRemoteImages) query.set('allowRemoteImages', '1');
    return request(
      `/api/accounts/${encodeURIComponent(id)}/messages/${encodeURIComponent(uid)}?${query.toString()}`,
      { signal },
    );
  },

  /** 修改已读 / 星标状态 */
  setFlags: (id, { validity, folder, uid, seen, flagged }) => {
    const body = { validity, folder, uid };
    if (typeof seen === 'boolean') body.seen = seen;
    if (typeof flagged === 'boolean') body.flagged = flagged;
    return request(`/api/accounts/${encodeURIComponent(id)}/messages/${encodeURIComponent(uid)}/flags`, {
      method: 'POST',
      body,
    });
  },

  /** 删除邮件（permanent 为真时永久删除） */
  deleteMessage: (id, { validity, folder, uid, permanent = false }) =>
    request(`/api/accounts/${encodeURIComponent(id)}/messages/${encodeURIComponent(uid)}/delete`, {
      method: 'POST',
      body: { validity, folder, uid, permanent },
    }),

  /** 批量修改已读 / 星标状态 */
  batchSetFlags: (id, { validity, folder, uids, seen, flagged }) => {
    const body = { validity, folder, uids };
    if (typeof seen === 'boolean') body.seen = seen;
    if (typeof flagged === 'boolean') body.flagged = flagged;
    return request(`/api/accounts/${encodeURIComponent(id)}/messages/batch/flags`, {
      method: 'POST',
      body,
    });
  },

  /** 批量删除邮件（permanent 为真时永久删除） */
  batchDeleteMessages: (id, { validity, folder, uids, permanent = false }) =>
    request(`/api/accounts/${encodeURIComponent(id)}/messages/batch/delete`, {
      method: 'POST',
      body: { validity, folder, uids, permanent },
    }),

  /** 批量移动邮件到指定文件夹 */
  batchMoveMessages: (id, { validity, folder, uids, target }) =>
    request(`/api/accounts/${encodeURIComponent(id)}/messages/batch/move`, {
      method: 'POST',
      body: { validity, folder, uids, target },
    }),

  /** 将文件夹内全部邮件标记为已读 */
  markFolderRead: (id, folder, validity) =>
    request(`/api/accounts/${encodeURIComponent(id)}/folders/read`, {
      method: 'POST',
      body: { folder, validity },
    }),

  /** 移动邮件到指定文件夹 */
  moveMessage: (id, { validity, folder, uid, target }) =>
    request(`/api/accounts/${encodeURIComponent(id)}/messages/${encodeURIComponent(uid)}/move`, {
      method: 'POST',
      body: { validity, folder, uid, target },
    }),

  /** 发送邮件 */
  sendMessage: (id, { attachments = [], ...message }) => {
    const path = `/api/accounts/${encodeURIComponent(id)}/send`;
    if (!attachments.length) return request(path, { method: 'POST', body: message });
    const form = new FormData();
    form.append('message', JSON.stringify({ ...message, attachmentCount: attachments.length }));
    for (const file of attachments) form.append('attachment', file);
    return request(path, { method: 'POST', body: form });
  },
};

/** 附件下载地址（GET，无需 CSRF）。 */
export function attachmentUrl(accountId, { validity, folder, uid, index, part }) {
  const query = new URLSearchParams();
  query.set('folder', folder);
  if (validity) query.set('validity', validity);
  if (part) query.set('part', part);
  return `/api/accounts/${encodeURIComponent(accountId)}/messages/${encodeURIComponent(uid)}/attachments/${encodeURIComponent(
    index,
  )}?${query.toString()}`;
}

/** 邮件原文（.eml）下载地址（GET，无需 CSRF）。 */
export function rawMessageUrl(accountId, { validity, folder, uid }) {
  const query = new URLSearchParams();
  query.set('folder', folder);
  if (validity) query.set('validity', validity);
  return `/api/accounts/${encodeURIComponent(accountId)}/messages/${encodeURIComponent(uid)}/raw?${query.toString()}`;
}

// 令牌只放在请求头，不进入 URL 和访问日志。
export async function watchInboxes(signal, receive, disconnected) {
  let retry = 1000;
  while (!signal.aborted) {
    let reader;
    try {
      const response = await fetch('/api/inbox-events', {
        signal, headers: { 'X-CSRF-Token': await fetchSession() },
      });
      if (response.status === 403) await fetchSession(true);
      if (!response.ok) throw new ApiError('无法监听收件箱', response.status);
      reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let pending = '';
      const emitLine = (line) => {
        if (!line || signal.aborted) return;
        try {
          receive(JSON.parse(line));
        } catch {
          // 单条消息解析或回调异常不应打断实时流连接。
        }
      };
      while (!signal.aborted) {
        const { value, done } = await reader.read();
        if (done) {
          emitLine(pending.trim());
          break;
        }
        retry = 1000;
        const lines = (pending + value).split('\n');
        pending = lines.pop();
        for (const line of lines) emitLine(line);
      }
    } catch {
      // 服务重启或网络中断时仍由定时刷新兜底。
    } finally {
      if (!signal.aborted) disconnected?.();
      await reader?.cancel().catch(() => {});
    }
    if (signal.aborted) return;
    const jittered = Math.round(retry * (0.75 + Math.random() * 0.5));
    await new Promise(resolve => {
      const finish = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, jittered);
      signal.addEventListener('abort', finish, { once: true });
    });
    retry = Math.min(30000, retry * 2);
  }
}
