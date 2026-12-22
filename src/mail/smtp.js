import socks from 'socks';
import { scheduleConnection } from './scheduler.js';
import nodemailer from 'nodemailer';

import { sanitizeAttachmentFilename } from '../security.js';
import { MailError } from './errors.js';

export const SMTP_TIMEOUT_MS = 20000;
export const MAX_ATTACHMENTS = 3;
export const MAX_ATTACHMENT_TOTAL_BYTES = 10 * 1024 * 1024;

/** 创建 SMTP transporter；后续 Task 5 发信可复用该工厂。 */
export function createSmtpTransport({
  host,
  port,
  secure,
  user,
  pass,
  timeoutMs = 15000,
  localAddress, proxy,
}) {
  const transport = nodemailer.createTransport({
    proxy,
    host,
    port,
    secure: Boolean(secure),
    auth: { user, pass },
    connectionTimeout: timeoutMs,
    greetingTimeout: timeoutMs,
    socketTimeout: timeoutMs,
    tls: { rejectUnauthorized: true },
    ...(localAddress ? { localAddress } : {}),
  });
  if (proxy?.startsWith('socks')) transport.set('proxy_socks_module', socks);
  return transport;
}

/**
 * 连接阶段失败时是否应改用 IPv4 重试。
 * 某些网络下 QQ 邮箱等服务器的 IPv6 地址会在 TLS 握手时被重置，
 * 而 IPv4 正常；认证失败或已进入发送阶段时不能重试，避免重复发信。
 */
export function shouldRetrySmtpWithIPv4(error) {
  const command = String(error?.command || '');
  if (command === 'CONN') return true;
  if (command) return false;
  return /before secure TLS connection was established|Client network socket disconnected/i.test(
    String(error?.message || ''),
  );
}

async function verifyOnce(options) {
  const transporter = createSmtpTransport(options);
  try {
    await transporter.verify();
  } finally {
    transporter.close();
  }
}

/** 校验 SMTP 登录是否可用；优先使用默认网络，连接失败时回退到 IPv4。 */
async function connectWithFallback(base, operation) {
  const { retries = 1, ip = 'auto', proxy } = base;
  for (let i = 0; ; i++) {
    const v6 = ip === 'ipv6' ? i % 2 === 0 : ip === 'ipv4' && i % 2 === 1;
    const localAddress = proxy || (!i && ip === 'auto') ? undefined : v6 ? '::' : '0.0.0.0';
    try { return await operation({ ...base, localAddress }); }
    catch (error) {
      if (i >= retries || !shouldRetrySmtpWithIPv4(error) || /CERT|TLS_CERT/.test(error.code)) throw error;
    }
  }
}
export async function verifySmtpConnection(options) {
  return connectWithFallback(options, verifyOnce);
}

/**
 * 校验并解码待发送附件：最多 3 个、解码后总计不超过 10MB。
 * 该函数为纯函数（不做网络 IO），便于离线测试。
 */
export function normalizeOutgoingAttachments(attachments = []) {
  if (!Array.isArray(attachments)) {
    throw new MailError(400, '附件格式不正确。');
  }
  if (attachments.length > MAX_ATTACHMENTS) {
    throw new MailError(400, `最多只能添加 ${MAX_ATTACHMENTS} 个附件。`);
  }

  let totalBytes = 0;
  const normalized = attachments.map((attachment, index) => {
    if (!attachment || typeof attachment !== 'object') {
      throw new MailError(400, `第 ${index + 1} 个附件格式不正确。`);
    }
    // 桌面版直接传递文件字节，兼容早期客户端的 Base64 JSON。
    let content = attachment.content;
    if (!Buffer.isBuffer(content)) {
      const encoded = attachment.contentBase64;
      if (typeof encoded !== 'string' || !encoded.length) {
        throw new MailError(400, `第 ${index + 1} 个附件内容为空。`);
      }
      if (encoded.length > Math.ceil(MAX_ATTACHMENT_TOTAL_BYTES / 3) * 4 + 8) {
        throw new MailError(400, '附件总大小超过 10MB 限制。');
      }
      content = Buffer.from(encoded, 'base64');
    }
    if (!content.length) throw new MailError(400, `第 ${index + 1} 个附件内容为空。`);
    totalBytes += content.length;
    return {
      filename: sanitizeAttachmentFilename(attachment.filename || `附件${index + 1}`),
      contentType: typeof attachment.contentType === 'string' && attachment.contentType
        ? attachment.contentType
        : 'application/octet-stream',
      content,
    };
  });

  if (totalBytes > MAX_ATTACHMENT_TOTAL_BYTES) {
    throw new MailError(400, '附件总大小超过 10MB 限制。');
  }
  return normalized;
}

function withTimeout(promise, timeoutMs, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new MailError(502, message)), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** 使用账户 SMTP 发送纯文本邮件；from 使用账户邮箱与显示名。 */
export async function sendPlainMail(account, { to, cc, bcc, subject, text, attachments = [] }, options = {}) {
  const timeoutMs = options.timeoutMs || SMTP_TIMEOUT_MS;
  const normalizedAttachments = normalizeOutgoingAttachments(attachments);
  const transportOptions = {
    ...account.network,
    host: account.smtp.host,
    port: account.smtp.port,
    secure: account.smtp.secure,
    user: account.email,
    pass: account.secret,
    timeoutMs,
  };
  const message = {
    from: { name: account.label || '', address: account.email },
    to,
    cc: cc || undefined,
    bcc: bcc || undefined,
    subject,
    text,
    attachments: normalizedAttachments,
  };

  const sendOnce = async (optionsForTransport) => {
    const transporter = createSmtpTransport(optionsForTransport);
    try {
      return await withTimeout(
        transporter.sendMail(message),
        timeoutMs,
        `邮件发送超时（${Math.round(timeoutMs / 1000)} 秒），请检查网络后重试。`,
      );
    } finally {
      transporter.close();
    }
  };

  return scheduleConnection(() => connectWithFallback(transportOptions, sendOnce),
    { priority: 0, concurrency: account.network?.concurrency });
}
