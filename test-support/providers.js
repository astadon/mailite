const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export const PROVIDER_PRESETS = {
  qq: {
    id: 'qq',
    label: 'QQ 邮箱',
    imap: { host: 'imap.qq.com', port: 993, secure: true },
    smtp: { host: 'smtp.qq.com', port: 465, secure: true },
    secretHint: 'QQ 邮箱需在网页版「设置 → 账户」中开启 IMAP/SMTP 服务，并使用系统生成的授权码（不是 QQ 密码）。',
  },
  '163': {
    id: '163',
    label: '网易 163 邮箱',
    imap: { host: 'imap.163.com', port: 993, secure: true },
    smtp: { host: 'smtp.163.com', port: 465, secure: true },
    secretHint: '登录网易 163 邮箱网页版，在「设置 → POP3/SMTP/IMAP」中开启 IMAP/SMTP 服务，生成客户端授权码。',
  },
  '126': {
    id: '126',
    label: '网易 126 邮箱',
    imap: { host: 'imap.126.com', port: 993, secure: true },
    smtp: { host: 'smtp.126.com', port: 465, secure: true },
    secretHint: '登录网易 126 邮箱网页版，在「设置 → POP3/SMTP/IMAP」中开启 IMAP/SMTP 服务，生成客户端授权码。',
  },
  gmail: {
    id: 'gmail',
    label: 'Gmail',
    imap: { host: 'imap.gmail.com', port: 993, secure: true },
    smtp: { host: 'smtp.gmail.com', port: 465, secure: true },
    secretHint: 'Gmail 需开启两步验证，并使用 Google 账户生成的 16 位「应用专用密码」。',
  },
};

export function getProviderPreset(id) {
  return PROVIDER_PRESETS[String(id || '').toLowerCase()] || null;
}

export function isValidEmail(email) {
  return typeof email === 'string' && EMAIL_PATTERN.test(email);
}

export function normalizeServerConfig(input, name) {
  if (!input || typeof input !== 'object') {
    return { ok: false, error: `请填写 ${name} 服务器配置。` };
  }
  const host = typeof input.host === 'string' ? input.host.trim() : '';
  if (!host) {
    return { ok: false, error: `${name} 服务器地址不能为空。` };
  }
  const port = typeof input.port === 'string' && input.port.trim() !== '' ? Number(input.port) : input.port;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, error: `${name} 端口必须是 1-65535 之间的整数。` };
  }
  if (typeof input.secure !== 'boolean') {
    return { ok: false, error: `${name} 加密方式（secure）必须为布尔值。` };
  }
  return { ok: true, value: { host, port, secure: input.secure } };
}

/**
 * 校验并归一化账户更新参数（仅 label / secret / imap / smtp 可变）。
 * 返回 { ok: true, update } 或 { ok: false, error }（中文错误）。
 */
export function normalizeAccountUpdate(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: '请求参数不合法。' };
  }

  const update = {};

  if (input.label !== undefined) {
    if (typeof input.label !== 'string') {
      return { ok: false, error: '显示名称必须是字符串。' };
    }
    update.label = input.label.trim().slice(0, 100);
  }

  if (input.signature !== undefined) {
    if (typeof input.signature !== 'string') {
      return { ok: false, error: '邮件签名必须是字符串。' };
    }
    update.signature = input.signature.trim().slice(0, 2000);
  }

  if (input.secret !== undefined) {
    if (typeof input.secret !== 'string') {
      return { ok: false, error: '授权码或密码必须是字符串。' };
    }
    const secret = input.secret.trim();
    if (secret) update.secret = secret;
  }

  for (const key of ['imap', 'smtp']) {
    if (input[key] === undefined) continue;
    const result = normalizeServerConfig(input[key], key.toUpperCase());
    if (!result.ok) return result;
    update[key] = result.value;
  }

  if (Object.keys(update).length === 0) {
    return { ok: false, error: '没有需要更新的内容。' };
  }

  return { ok: true, update };
}

/**
 * 校验并归一化新增账户参数。
 * 返回 { ok: true, account } 或 { ok: false, error }（中文错误）。
 */
export function normalizeAccountInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: '请求参数不合法。' };
  }

  const provider = String(input.provider || '').trim().toLowerCase();
  if (!provider) {
    return { ok: false, error: '请选择邮箱服务商。' };
  }
  if (provider !== 'custom' && !getProviderPreset(provider)) {
    return { ok: false, error: '不支持的服务商类型。' };
  }

  const email = typeof input.email === 'string' ? input.email.trim() : '';
  if (!email) {
    return { ok: false, error: '请填写邮箱地址。' };
  }
  if (!isValidEmail(email)) {
    return { ok: false, error: '邮箱地址格式不正确。' };
  }

  if (provider === '163' && !/^[^@]+@163\.com$/i.test(email)) {
    return { ok: false, error: '请填写以 @163.com 结尾的完整邮箱地址。' };
  }
  if (provider === '126' && !/^[^@]+@126\.com$/i.test(email)) {
    return { ok: false, error: '请填写以 @126.com 结尾的完整邮箱地址。' };
  }
  const secret = typeof input.secret === 'string' ? input.secret.trim() : '';
  if (!secret) {
    return { ok: false, error: '请填写授权码或密码。' };
  }

  let imap;
  let smtp;
  if (provider === 'custom') {
    const imapResult = normalizeServerConfig(input.imap, 'IMAP');
    if (!imapResult.ok) return imapResult;
    const smtpResult = normalizeServerConfig(input.smtp, 'SMTP');
    if (!smtpResult.ok) return smtpResult;
    imap = imapResult.value;
    smtp = smtpResult.value;
  } else {
    const preset = getProviderPreset(provider);
    imap = { ...preset.imap };
    smtp = { ...preset.smtp };
  }

  const label = typeof input.label === 'string' && input.label.trim() ? input.label.trim().slice(0, 100) : email;
  const signature = typeof input.signature === 'string' ? input.signature.trim().slice(0, 2000) : '';

  return {
    ok: true,
    account: { label, provider, email, secret, imap, smtp, signature },
  };
}
