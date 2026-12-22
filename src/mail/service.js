import { connectionIssue } from './imap-connect.js';
import { networkFor } from './network.js';
import { verifyImapConnection } from './imap.js';
import * as imapApi from './imap.js';
import { verifySmtpConnection, sendPlainMail } from './smtp.js';
import { MailError, safeErrorMessage } from './errors.js';

export const DEFAULT_TIMEOUT_MS = 20000;
export const MAIL_TIMEOUT_MS = 20000;
const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 50;

class MailTimeoutError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MailTimeoutError';
  }
}

const PROVIDER_HINTS = {
  '163': '登录网易 163 邮箱网页版，在「设置 → POP3/SMTP/IMAP」中开启 IMAP/SMTP 服务，生成客户端授权码。',
  '126': '登录网易 126 邮箱网页版，在「设置 → POP3/SMTP/IMAP」中开启 IMAP/SMTP 服务，生成客户端授权码。',
  qq: 'QQ 邮箱请先在网页版「设置 → 账户」中开启 IMAP/SMTP 服务，并使用系统生成的授权码（不是 QQ 登录密码）。',
  gmail: 'Gmail 请先开启两步验证，再在 Google 账户「安全性 → 应用专用密码」中生成 16 位密码。',
  custom: '请确认服务器地址、端口、加密方式与账号密码正确，并确认服务商已开启 IMAP/SMTP。',
};

function withTimeout(promise, timeoutMs, stage) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new MailTimeoutError(`${stage} 连接超时`)), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function isTimeoutError(error) {
  return (
    error instanceof MailTimeoutError ||
    error?.code === 'ETIMEDOUT' ||
    error?.code === 'ESOCKETTIMEDOUT' ||
    error?.code === 'ETIMEOUT' ||
    error?.code === 'CONNECT_TIMEOUT' ||
    error?.code === 'GREETING_TIMEOUT' ||
    /timed?\s*out|timeout/i.test(String(error?.message || ''))
  );
}

function isAuthError(error) {
  return (
    error?.authenticationFailed === true ||
    error?.responseCode === 535 ||
    error?.responseCode === 530 ||
    /auth|credential|invalid login|login failed|username.*password|password.*incorrect/i.test(
      String(error?.message || ''),
    )
  );
}

function isNetworkError(error) {
  const code = String(error?.code || '');
  if (['ECONNECTION', 'ESOCKET', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET'].includes(code)) {
    return true;
  }
  return /connect|network|getaddrinfo|socket|dns/i.test(String(error?.message || ''));
}

function normalizeFolder(folder) {
  if (typeof folder !== 'string' || folder.trim() === '') return 'INBOX';
  return folder.trim();
}

function normalizeInteger(value, fallback, label) {
  if (value === undefined || value === null || value === '') return fallback;
  const number = Number(value);
  if (!Number.isInteger(number)) throw new MailError(400, `${label}不合法。`);
  return number;
}

function normalizeUid(uid) {
  const number = normalizeInteger(uid, NaN, '邮件 UID');
  if (!Number.isSafeInteger(number) || number <= 0) throw new MailError(400, '邮件 UID 不合法。');
  return number;
}

function normalizeAttachmentIndex(index) {
  const number = normalizeInteger(index, NaN, '附件序号');
  if (!Number.isSafeInteger(number) || number < 0) throw new MailError(400, '附件序号不合法。');
  return number;
}

const MAX_BATCH_UIDS = 100;

function normalizeUidList(uids) {
  if (!Array.isArray(uids) || uids.length === 0) throw new MailError(400, '请选择要操作的邮件。');
  if (uids.length > MAX_BATCH_UIDS) throw new MailError(400, `一次最多操作 ${MAX_BATCH_UIDS} 封邮件。`);
  return [...new Set(uids.map((uid) => normalizeUid(uid)))];
}

function normalizeAddressField(value) {
  if (Array.isArray(value)) {
    return value.map((item) => String(item).trim()).filter(Boolean).join(', ');
  }
  if (typeof value === 'string') return value.trim();
  return '';
}

/**
 * 邮件业务门面：协议细节在 imap.js / smtp.js 中，本类负责账户解密、参数校验与中文错误映射。
 */
export class MailService {
  supportsPrefetch = true;
  #configStore;
  #imapVerify;
  #smtpVerify;
  #timeoutMs;
  #mailTimeoutMs;
  #imap;
  #smtpSend;

  constructor({
    configStore = null,
    imapVerify = verifyImapConnection,
    smtpVerify = verifySmtpConnection,
    imap = {},
    smtpSend = sendPlainMail,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    mailTimeoutMs = MAIL_TIMEOUT_MS,
  } = {}) {
    this.#configStore = configStore;
    this.#imapVerify = imapVerify;
    this.#smtpVerify = smtpVerify;
    this.#timeoutMs = timeoutMs;
    this.#mailTimeoutMs = mailTimeoutMs;
    this.#imap = {
      listFolders: imap.listFolders || imapApi.listImapFolders,
      listMessages: imap.listMessages || imapApi.listImapMessages,
      getMessage: imap.getMessage || imapApi.fetchImapMessage,
      getRawMessage: imap.getRawMessage || imapApi.fetchImapRawMessage,
      setFlags: imap.setFlags || imapApi.updateImapFlags,
      setFlagsBatch: imap.setFlagsBatch || imapApi.updateImapFlagsBatch,
      deleteMessage: imap.deleteMessage || imapApi.deleteImapMessage,
      deleteMessages: imap.deleteMessages || imapApi.deleteImapMessages,
      moveMessage: imap.moveMessage || imapApi.moveImapMessage,
      moveMessages: imap.moveMessages || imapApi.moveImapMessages,
      markFolderRead: imap.markFolderRead || imapApi.markFolderRead,
      downloadAttachment: imap.downloadAttachment || imapApi.downloadImapAttachment,
    };
    this.#smtpSend = smtpSend;
  }

  async validateAccount(account) {
    if (!account || !account.email || !account.secret || !account.imap || !account.smtp) {
      throw new Error('账户信息不完整，无法验证连接。');
    }

    const network = await networkFor(account, this.#configStore?.getPreferences?.().settings);
    const timeoutMs = network.timeoutMs || this.#timeoutMs;
    const credentials = { ...network, accountId: account.id, user: account.email, pass: account.secret, timeoutMs };
    try {
      await withTimeout(this.#imapVerify({ ...account.imap, ...credentials }), timeoutMs, 'IMAP');
    } catch (error) {
      throw new Error(this.#describeError(error, 'IMAP', account, timeoutMs));
    }

    try {
      await withTimeout(this.#smtpVerify({ ...account.smtp, ...credentials }), timeoutMs, 'SMTP');
    } catch (error) {
      throw new Error(this.#describeError(error, 'SMTP', account, timeoutMs));
    }

    return { ok: true };
  }

  #describeError(error, stage, account, timeoutMs) {
    if (stage === 'IMAP' && !isAuthError(error) && connectionIssue(error)) return 'IMAP ' + connectionIssue(error);
    const hint = PROVIDER_HINTS[account.provider] || PROVIDER_HINTS.custom;
    if (isTimeoutError(error)) {
      const seconds = Math.round(timeoutMs / 1000);
      return `${stage} 连接超时（${seconds} 秒），请检查网络或服务器设置。`;
    }
    if (isAuthError(error)) {
      return `${stage} 认证失败：邮箱账号或授权码不正确。${hint}`;
    }
    let detail = String(error?.message || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    if (account.secret) {
      detail = detail.split(account.secret).join('***');
    }
    return detail ? `${stage} 连接失败：${detail}。${hint}` : `${stage} 连接失败，请检查网络与服务器设置。${hint}`;
  }

  async #requireAccount(accountId) {
    if (!this.#configStore) {
      throw new MailError(500, '邮件服务未初始化账户存储。');
    }
    const account = this.#configStore.getAccountWithSecret(accountId);
    if (!account) throw new MailError(404, '账户不存在。');
    return { ...account, network: await networkFor(account, this.#configStore.getPreferences?.().settings) };
  }

  #mapImapError(error, action, account) {
    if (error instanceof MailError) return error;
    const issue = connectionIssue(error);
    if (issue && !isAuthError(error)) {
      const target = account.provider === 'gmail' ? 'imap.gmail.com:993 的' : '';
      return new MailError(502, 'IMAP ' + issue + '，请检查' + target + '网络与代理设置。');
    }
    if (isTimeoutError(error)) {
      const seconds = Math.round((account?.network?.timeoutMs || this.#mailTimeoutMs) / 1000);
      const hint = account?.provider === 'gmail'
        ? '请检查网络能否连接 imap.gmail.com:993。'
        : '请检查网络或服务器设置。';
      return new MailError(502, `IMAP ${action}超时（${seconds} 秒）。${hint}`);
    }
    if (isAuthError(error)) {
      return new MailError(400, 'IMAP 认证失败：邮箱账号或授权码不正确，请重新添加账户。');
    }
    const detail = safeErrorMessage(error, '', account?.secret);
    if (/no such mailbox|mailbox.*(not found|does not exist)|unknown mailbox/i.test(detail)) {
      return new MailError(400, '文件夹不存在或不可访问。');
    }
    if (/message.*(not found|does not exist)|no such message/i.test(detail)) {
      return new MailError(404, '邮件不存在或已被删除。');
    }
    if (detail) {
      console.error(`[mailite] IMAP ${action}失败：${detail}`);
    }
    return new MailError(502, `IMAP ${action}失败，请稍后重试。`);
  }

  #mapSmtpError(error, account) {
    if (error instanceof MailError) return error;
    if (isTimeoutError(error)) {
      return new MailError(502, '邮件发送超时，请先确认投递情况再决定是否重试。');
    }
    if (isAuthError(error)) {
      return new MailError(400, 'SMTP 认证失败：邮箱账号或授权码不正确，请重新添加账户。');
    }
    if (isNetworkError(error)) {
      return new MailError(502, '无法连接 SMTP 服务器，请检查网络或服务器设置。');
    }
    const detail = safeErrorMessage(error, '', account?.secret);
    if (detail) console.error(`[mailite] SMTP 发送失败：${detail}`);
    return new MailError(502, '邮件发送失败，请稍后重试。');
  }

  async watchInbox(accountId, signal, notify) {
    const account = await this.#requireAccount(accountId);
    return imapApi.watchImapInbox(account, account.network.timeoutMs || this.#mailTimeoutMs, signal, notify);
  }

  async listFolders(accountId, { inboxOnly = false, signal } = {}) {
    const account = await this.#requireAccount(accountId);
    try {
      return await this.#imap.listFolders(account, { timeoutMs: account.network.timeoutMs || this.#mailTimeoutMs, inboxOnly, signal });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw this.#mapImapError(error, '获取文件夹', account);
    }
  }

  async listMessages(accountId, request = {}, { signal, background } = {}) {
    const { folder, page, pageSize, search, unreadOnly, flaggedOnly, filters, sync, headerPage } = request;
    const account = await this.#requireAccount(accountId);
    const normalized = {
      folder: normalizeFolder(folder),
      page: normalizeInteger(page, 1, '页码'),
      pageSize: normalizeInteger(pageSize, DEFAULT_PAGE_SIZE, '每页数量'),
      ...(request.oldest ? { oldest: true } : {}),
      ...(filters ? { filters } : {}),
      search: typeof search === 'string' ? search.trim() : '',
      unreadOnly: unreadOnly === true,
      flaggedOnly: flaggedOnly === true,
    };
    const boundary = headerPage || request.cursor;
    if (boundary) {
      const key = headerPage ? 'headerPage' : 'cursor';
      normalized[key] = {};
      if (boundary.beforeUid != null || !headerPage) {
        const beforeUid = normalizeUid(boundary.beforeUid);
        const validity = String(boundary.validity || '');
        if (beforeUid > 0xffffffff || !/^[1-9]\d{0,9}$/.test(validity)) {
          throw new MailError(400, '分页标识不合法。');
        }
        normalized[key] = { beforeUid, validity };
      }
    }
    if (sync) {
      normalized.sync = { validity: String(sync.validity || '') };
      if (sync.known) normalized.sync.known = normalizeUidList(sync.known);
      if (sync.previews) normalized.sync.previews = normalizeUidList(sync.previews);
    }
    if (normalized.page < 1) throw new MailError(400, '页码必须大于 0。');
    if (normalized.pageSize < 1 || normalized.pageSize > MAX_PAGE_SIZE) {
      throw new MailError(400, `每页数量必须在 1-${MAX_PAGE_SIZE} 之间。`);
    }
    try {
      return await this.#imap.listMessages(account, normalized, { ...(background ? { priority: 4 } : {}), timeoutMs: account.network.timeoutMs || this.#mailTimeoutMs, signal });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw this.#mapImapError(error, '获取邮件列表', account);
    }
  }

  async getMessage(accountId, { folder, uid, peek = false, allowRemoteImages = false, validity, prefetch, compact } = {}, { signal } = {}) {
    const account = await this.#requireAccount(accountId);
    const normalized = {
      folder: normalizeFolder(folder),
      uid: normalizeUid(uid),
      ...(peek || prefetch ? { peek: true } : {}),
      ...(validity ? { validity } : {}),
      ...(prefetch ? { prefetch: true } : {}),
      ...(compact ? { compact: true } : {}),
      allowRemoteImages: Boolean(allowRemoteImages),
    };
    try {
      return await this.#imap.getMessage(account, normalized, { signal, timeoutMs: account.network.timeoutMs || this.#mailTimeoutMs });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw this.#mapImapError(error, '读取邮件', account);
    }
  }

  async getRawMessage(accountId, { validity, folder, uid } = {}) {
    const account = await this.#requireAccount(accountId);
    const normalized = {
      ...(validity ? { validity } : {}),
      folder: normalizeFolder(folder),
      uid: normalizeUid(uid),
    };
    try {
      return await this.#imap.getRawMessage(account, normalized, { timeoutMs: account.network.timeoutMs || this.#mailTimeoutMs });
    } catch (error) {
      throw this.#mapImapError(error, '下载邮件原文', account);
    }
  }

  async setMessageFlags(accountId, { validity, folder, uid, seen, flagged } = {}) {
    const account = await this.#requireAccount(accountId);
    const normalized = {
      ...(validity ? { validity } : {}),
      folder: normalizeFolder(folder),
      uid: normalizeUid(uid),
      seen: typeof seen === 'boolean' ? seen : undefined,
      flagged: typeof flagged === 'boolean' ? flagged : undefined,
    };
    if (normalized.seen === undefined && normalized.flagged === undefined) {
      throw new MailError(400, '请指定要修改的邮件状态。');
    }
    try {
      return await this.#imap.setFlags(account, normalized, { timeoutMs: account.network.timeoutMs || this.#mailTimeoutMs });
    } catch (error) {
      throw this.#mapImapError(error, '修改邮件状态', account);
    }
  }

  async setMessageFlagsBatch(accountId, { validity, folder, uids, seen, flagged } = {}) {
    const account = await this.#requireAccount(accountId);
    const normalized = {
      ...(validity ? { validity } : {}),
      folder: normalizeFolder(folder),
      uids: normalizeUidList(uids),
      seen: typeof seen === 'boolean' ? seen : undefined,
      flagged: typeof flagged === 'boolean' ? flagged : undefined,
    };
    if (normalized.seen === undefined && normalized.flagged === undefined) {
      throw new MailError(400, '请指定要修改的邮件状态。');
    }
    try {
      return await this.#imap.setFlagsBatch(account, normalized, { timeoutMs: account.network.timeoutMs || this.#mailTimeoutMs });
    } catch (error) {
      throw this.#mapImapError(error, '批量修改邮件状态', account);
    }
  }

  async deleteMessage(accountId, { validity, folder, uid, permanent = false } = {}) {
    const account = await this.#requireAccount(accountId);
    const normalized = {
      ...(validity ? { validity } : {}),
      folder: normalizeFolder(folder),
      uid: normalizeUid(uid),
      permanent: Boolean(permanent),
    };
    try {
      return await this.#imap.deleteMessage(account, normalized, { timeoutMs: account.network.timeoutMs || this.#mailTimeoutMs });
    } catch (error) {
      throw this.#mapImapError(error, '删除邮件', account);
    }
  }

  async deleteMessages(accountId, { validity, folder, uids, permanent = false } = {}) {
    const account = await this.#requireAccount(accountId);
    const normalized = {
      ...(validity ? { validity } : {}),
      folder: normalizeFolder(folder),
      uids: normalizeUidList(uids),
      permanent: Boolean(permanent),
    };
    try {
      return await this.#imap.deleteMessages(account, normalized, { timeoutMs: account.network.timeoutMs || this.#mailTimeoutMs });
    } catch (error) {
      throw this.#mapImapError(error, '批量删除邮件', account);
    }
  }

  async moveMessages(accountId, { validity, folder, uids, target } = {}) {
    const account = await this.#requireAccount(accountId);
    const destination = typeof target === 'string' ? target.trim() : '';
    if (!destination) throw new MailError(400, '请选择目标文件夹。');
    const normalized = {
      ...(validity ? { validity } : {}),
      folder: normalizeFolder(folder),
      uids: normalizeUidList(uids),
      target: destination,
    };
    if (normalized.target === normalized.folder) {
      throw new MailError(400, '邮件已在该文件夹中。');
    }
    try {
      return await this.#imap.moveMessages(account, normalized, { timeoutMs: account.network.timeoutMs || this.#mailTimeoutMs });
    } catch (error) {
      throw this.#mapImapError(error, '批量移动邮件', account);
    }
  }

  async markFolderRead(accountId, { folder } = {}) {
    const account = await this.#requireAccount(accountId);
    const normalizedFolder = normalizeFolder(folder);
    try {
      return await this.#imap.markFolderRead(account, { folder: normalizedFolder }, {
        timeoutMs: account.network.timeoutMs || this.#mailTimeoutMs,
      });
    } catch (error) {
      throw this.#mapImapError(error, '标记已读', account);
    }
  }

  async moveMessage(accountId, { validity, folder, uid, target } = {}) {
    const account = await this.#requireAccount(accountId);
    const destination = typeof target === 'string' ? target.trim() : '';
    if (!destination) throw new MailError(400, '请选择目标文件夹。');
    const normalized = {
      ...(validity ? { validity } : {}),
      folder: normalizeFolder(folder),
      uid: normalizeUid(uid),
      target: destination,
    };
    if (normalized.target === normalized.folder) {
      throw new MailError(400, '邮件已在该文件夹中。');
    }
    try {
      return await this.#imap.moveMessage(account, normalized, { timeoutMs: account.network.timeoutMs || this.#mailTimeoutMs });
    } catch (error) {
      throw this.#mapImapError(error, '移动邮件', account);
    }
  }

  async downloadAttachment(accountId, { validity, folder, uid, index, part } = {}) {
    const account = await this.#requireAccount(accountId);
    const normalized = {
      ...(validity ? { validity } : {}),
      folder: normalizeFolder(folder),
      uid: normalizeUid(uid),
      index: normalizeAttachmentIndex(index),
      ...(part ? { part } : {}),
    };
    try {
      return await this.#imap.downloadAttachment(account, normalized, { timeoutMs: account.network.timeoutMs || this.#mailTimeoutMs });
    } catch (error) {
      throw this.#mapImapError(error, '下载附件', account);
    }
  }

  async sendMessage(accountId, { to, cc, bcc, subject, text, attachments = [] } = {}) {
    const account = await this.#requireAccount(accountId);
    const normalizedTo = normalizeAddressField(to);
    const normalizedCc = normalizeAddressField(cc);
    const normalizedBcc = normalizeAddressField(bcc);
    if (!normalizedTo && !normalizedCc && !normalizedBcc) {
      throw new MailError(400, '请填写收件人。');
    }
    const normalizedSubject = typeof subject === 'string' ? subject.trim() : '';
    const normalizedText = typeof text === 'string' ? text : '';
    if (!normalizedSubject && !normalizedText.trim()) {
      throw new MailError(400, '请填写主题或正文。');
    }

    try {
      await this.#smtpSend(
        account,
        {
          to: normalizedTo,
          cc: normalizedCc,
          bcc: normalizedBcc,
          subject: normalizedSubject,
          text: normalizedText,
          attachments,
        },
        { timeoutMs: account.network.timeoutMs || this.#mailTimeoutMs },
      );
    } catch (error) {
      throw this.#mapSmtpError(error, account);
    }
    return { ok: true };
  }
}

export function createMailService(options) {
  return new MailService(options);
}
