/**
 * 邮件业务错误：携带建议的 HTTP 状态码与中文摘要。
 * 服务层抛出该错误，HTTP 层据此映射响应，避免把原始协议错误直接暴露给前端。
 */
export class MailError extends Error {
  constructor(status, message, code) {
    super(message);
    this.name = 'MailError';
    this.status = status;
    if (code) this.code = code;
  }
}

/** 从任意错误中提取可安全展示的中文摘要，并移除可能出现的凭据。 */
export function safeErrorMessage(error, fallback, secret = '') {
  let message = error instanceof Error ? error.message : String(error || '');
  message = message.replace(/\s+/g, ' ').trim();
  if (secret) {
    message = message.split(String(secret)).join('***');
  }
  return message ? message.slice(0, 300) : fallback;
}
