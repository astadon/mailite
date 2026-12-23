import { planParts, readParts } from './parts.js';
import { createHash } from 'node:crypto';

import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';

import { sanitizeMailHtml } from '../security.js';
import { MailError } from './errors.js';
import { scheduleConnection } from './scheduler.js';
import { connectImap, forgetAddresses } from './imap-connect.js';
import { searchWindow } from './search.js';

export const IMAP_TIMEOUT_MS = 20000;
const SNIPPET_FETCH_BYTES = 8192;
const SNIPPET_MAX_LENGTH = 160;
const IDLE_CONNECTION_MS = 5 * 60 * 1000;

export function createImapClient({ host, port, secure, user, pass, timeoutMs = 15000,
  connectionTimeout = timeoutMs, proxy, servername, transport, watch = false }) {
  return new ImapFlow({
    host,
    servername, proxy, transport,
    port,
    secure: Boolean(secure),
    auth: { user, pass },
    ...(['imap.163.com', 'imap.126.com'].includes(servername || host)
      ? { clientInfo: { name: 'Mailite', vendor: 'Mailite' } } : {}),
    logger: false,
    connectionTimeout,
    greetingTimeout: timeoutMs,
    socketTimeout: watch ? 360000 : timeoutMs,
    ...(watch ? { autoIdleDelay: 100, maxIdleTime: 240000 } : {}),
    tls: { rejectUnauthorized: true },
  });
}

// ImapFlow 在 SELECT/EXAMINE 后自动进入 IDLE，并按 maxIdleTime 续期。
export async function watchImapInbox(account, timeoutMs, signal, notify) {
  let client;
  const stop = () => client?.close();
  signal.addEventListener('abort', stop, { once: true });
  try {
    signal.throwIfAborted();
    await scheduleConnection(() => connectImap({ ...accountCredentials(account, timeoutMs), signal }, options => {
      signal.throwIfAborted();
      client = createImapClient({ ...options, watch: true });
      return client;
    }), { ...account.network, priority: 2, signal });
    signal.throwIfAborted();
    if (!client.capabilities.has('IDLE')) return false;
    const closed = new Promise(resolve => client.once('close', () => resolve(true)));
    const box = await client.mailboxOpen('INBOX', { readOnly: true });
    signal.throwIfAborted();
    const report = (count, ready) => {
      if (signal.aborted) return;
      const pooled = imapPool.get(poolKey(account, 'mail'))?.client;
      if (pooled) inboxCounts.set(pooled, count);
      notify(count, ready);
    };
    client.on('exists', ({ count, prevCount }) => {
      if (count > prevCount) report(count, false);
    });
    report(box.exists, true);
    return await closed;
  } finally {
    signal.removeEventListener('abort', stop);
    stop();
  }
}

function accountCredentials(account, timeoutMs) {
  return {
    ...account.network,
    accountId: account.id,
    host: account.imap.host,
    port: account.imap.port,
    secure: account.imap.secure,
    user: account.email,
    pass: account.secret,
    timeoutMs,
  };
}

/** 同一账户按用途复用 IMAP 连接，避免每次操作都重新 TCP/TLS 握手与登录。 */
const imapPool = new Map();
const inboxCounts = new WeakMap();

function poolKey(account, channel) {
  return connectionKey(account) + '|' + channel + '|' + JSON.stringify(account.network);
}

function connectionKey(account) {
  const host = account?.imap?.host || '';
  const port = account?.imap?.port || '';
  const user = account?.email || '';
  const id = account?.id || `${host}:${port}:${user}`;
  // 凭据指纹参与键名：修改授权码后自动使用新连接，旧连接到期后关闭。
  const fingerprint = createHash('sha256').update(String(account?.secret || '')).digest('hex').slice(0, 12);
  return `${id}|${host}|${port}|${user}|${fingerprint}`;
}

function dropPoolEntry(entry) {
  clearTimeout(entry.timer);
  entry.timer = null;
  if (imapPool.get(entry.key) === entry) imapPool.delete(entry.key);
}

function closePoolEntry(entry) {
  entry.state = 'closed';
  dropPoolEntry(entry);
  try {
    const closing = entry.client.logout();
    if (closing && typeof closing.catch === 'function') {
      closing.catch(() => {
        try {
          entry.client.close();
        } catch {
          // 关闭失败忽略。
        }
      });
    }
  } catch {
    try {
      entry.client.close();
    } catch {
      // 关闭失败忽略。
    }
  }
}

export function resetConnections() {
  forgetAddresses();
  for (const entry of imapPool.values()) {
    dropPoolEntry(entry);
    entry.retired = true;
    if (entry.active === 0 && entry.state === 'open') closePoolEntry(entry);
    if (entry.active === 0 && entry.state === 'connecting') entry.handshake.abort();
  }
}

function scheduleIdleClose(entry) {
  clearTimeout(entry.timer);
  entry.timer = setTimeout(() => {
    entry.timer = null;
    if (entry.state !== 'open' || entry.active > 0) return;
    closePoolEntry(entry);
  }, IDLE_CONNECTION_MS);
  if (typeof entry.timer.unref === 'function') entry.timer.unref();
}

function createPoolEntry(account, timeoutMs, key, channel, priority) {
  const entry = {
    key,
    client: null,
    state: 'connecting',
    active: 0,
    timer: null,
    connecting: null,
    handshake: new AbortController(),
  };
  const onClosed = () => {
    entry.state = 'closed';
    dropPoolEntry(entry);
  };
  const credentials = accountCredentials(account, timeoutMs);
  if (entry.handshake) credentials.signal = entry.handshake.signal;
  entry.connecting = scheduleConnection(() => connectImap(credentials, createImapClient),
    { priority, concurrency: credentials.concurrency, signal: credentials.signal })
    .then(client => {
      entry.client = client;
      client.on('close', onClosed);
      client.on('error', onClosed);
      entry.state = 'open';
      if (entry.active === 0) closePoolEntry(entry);
      return entry;
    })
    .catch((error) => {
      entry.state = 'closed';
      dropPoolEntry(entry);
      throw error;
    });
  return entry;
}

async function acquirePoolEntry(account, timeoutMs, channel, signal, priority = 1) {
  signal?.throwIfAborted();
  const key = poolKey(account, channel);
  let entry = imapPool.get(key);
  if (entry?.state === 'connecting') {
    scheduleConnection.promote(entry.handshake.signal, priority);
  }
  // 新点击可能在上一请求的断开通知之前到达，不让它排在旧 FETCH 后面。
  if (channel === 'reader' && entry?.state === 'open' && entry.active > 0) {
    entry.retired = true;
    dropPoolEntry(entry);
    entry = null;
  }
  if (entry && entry.state === 'open' && !entry.client.usable) {
    closePoolEntry(entry);
    entry = null;
  }
  if (entry && entry.state === 'closed') {
    dropPoolEntry(entry);
    entry = null;
  }
  if (!entry) {
    entry = createPoolEntry(account, timeoutMs, key, channel, priority);
    imapPool.set(key, entry);
  }
  // 握手中的等待者也持有连接。旧轮询取消时不能登出前台正在等待的连接。
  clearTimeout(entry.timer);
  entry.timer = null;
  entry.active++;
  try {
    if (entry.state === 'connecting') await waitForConnection(entry.connecting, signal);
    signal?.throwIfAborted();
    return entry;
  } catch (error) {
    releasePoolEntry(entry);
    throw error;
  }
}

function waitForConnection(connecting, signal) {
  if (!signal) return connecting;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason || new DOMException('请求已取消', 'AbortError'));
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    connecting.then(
      value => {
        signal.removeEventListener('abort', abort);
        resolve(value);
      },
      error => {
        signal.removeEventListener('abort', abort);
        reject(error);
      },
    );
  });
}

function releasePoolEntry(entry) {
  entry.active = Math.max(0, entry.active - 1);
  // 快速切信可接管尚未登录的连接。短暂等待后仍无读者则撤销握手。
  if (entry.state === 'connecting' && entry.handshake && !entry.active) {
    entry.timer = setTimeout(() => {
      if (entry.active || entry.state !== 'connecting') return;
      dropPoolEntry(entry);
      entry.handshake.abort();
    }, 200);
    entry.timer.unref?.();
  }
  if (entry.state === 'open' && entry.active === 0) {
    if (entry.retired) closePoolEntry(entry);
    else scheduleIdleClose(entry);
  }
}

/** 同一条连接允许并发命令，邮箱锁由 ImapFlow 内部排队协调；空闲 5 分钟后自动登出释放。 */
async function withImapClient(account, fn, { timeoutMs = IMAP_TIMEOUT_MS, channel = 'mail', signal, priority } = {}) {
  const entry = await acquirePoolEntry(account, timeoutMs, channel, signal, priority);
  // 只有当前读取独占连接时才中断正在执行的命令，避免影响并发写入。
  const cancel = () => {
    if (entry.active === 1 && entry.state === 'open') discardConnection(entry);
  };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    signal?.throwIfAborted();
    return await fn(entry.client);
  } finally {
    signal?.removeEventListener('abort', cancel);
    releasePoolEntry(entry);
  }
}

/** 连接 IMAP 并只读打开 INBOX，用于校验账户可用性。 */
export async function verifyImapConnection({ timeoutMs = 15000, ...options }) {
  const client = await scheduleConnection(() => connectImap({ ...options, timeoutMs }, createImapClient), options);
  try {
    const lock = await client.getMailboxLock('INBOX', { readOnly: true });
    lock.release();
  } finally {
    try {
      await client.logout();
    } catch {
      try {
        client.close();
      } catch {
        // 关闭失败忽略，避免覆盖原始错误。
      }
    }
  }
}

function toCount(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

function toIsoDate(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** 将 HTML 转为可读纯文本，用于纯文本兜底与摘要。 */
export function htmlToPlainText(html) {
  let value = String(html || '');
  value = value
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    // 截断的 HTML 可能没有闭合标签：去掉未闭合的样式/脚本尾部。
    .replace(/<(script|style)\b[\s\S]*$/i, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote|pre)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    // 前缀在标签中间被截断时，去掉末尾不完整的标签。
    .replace(/<[a-z!/][^>]*$/i, ' ');
  value = value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
    const key = entity.toLowerCase();
    if (key.startsWith('#x')) {
      const code = Number.parseInt(key.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    if (key.startsWith('#')) {
      const code = Number.parseInt(key.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    const named = {
      amp: '&',
      lt: '<',
      gt: '>',
      quot: '"',
      apos: "'",
      nbsp: ' ',
    };
    return Object.prototype.hasOwnProperty.call(named, key) ? named[key] : match;
  });
  return value
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n\n')
    .trim();
}

/** 压缩空白并截断为列表摘要。 */
export function makeSnippet(text, maxLength = SNIPPET_MAX_LENGTH) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  if (value.length <= maxLength) return value;
  return `${value.slice(0, maxLength)}…`;
}

/** 搜索主题、发件人或收件人；可按未读（unreadOnly）与星标（flaggedOnly）筛选。中文会由 ImapFlow 以 UTF-8 literal 发送。 */
export function buildSearchQuery(term, { unreadOnly = false, flaggedOnly = false, filters } = {}) {
  const value = String(term || '').trim();
  const query = { ...filters };
  if (value) query.or = [{ subject: value }, { from: value }, { to: value }];
  if (unreadOnly) query.seen = false;
  if (flaggedOnly) query.flagged = true;
  return query;
}

/** 根据邮件总数计算某页对应的序号范围（IMAP 序号从 1 开始，越大越新）。 */
export function calculatePageRange({ page = 1, pageSize = 20, total = 0 } = {}) {
  const offset = (page - 1) * pageSize;
  const count = Number.isFinite(total) && total > 0 ? total : 0;
  if (count === 0 || offset >= count) {
    return { start: 0, end: 0, offset, empty: true };
  }
  const end = count - offset;
  const start = Math.max(1, end - pageSize + 1);
  return { start, end, offset, empty: false };
}

/** 判断文件夹路径是否指向废件箱（specialUse 或常见名称）。 */
export function isTrashFolder(folder) {
  const value = String(folder || '');
  const name = value.split(/[\\/]/).filter(Boolean).pop() || value;
  return /^(trash|deleted(\s+messages)?|已删除(邮件)?|废件箱)$/i.test(name);
}

function isTrashSpecialUse(specialUse) {
  return typeof specialUse === 'string' && /^\\trash$/i.test(specialUse);
}

function formatAddressList(addressObject) {
  if (!addressObject) return [];
  const entries = Array.isArray(addressObject) ? addressObject : [addressObject];
  const result = [];
  for (const entry of entries) {
    if (Array.isArray(entry?.value)) {
      // mailparser 的地址结构：{ value: [{ name, address }] }
      for (const value of entry.value) {
        result.push({ name: value?.name || '', address: value?.address || '' });
      }
    } else if (entry && (entry.name || entry.address)) {
      // IMAP envelope 的地址结构：{ name, address }
      result.push({ name: entry.name || '', address: entry.address || '' });
    }
  }
  return result;
}

/** 递归判断 BODYSTRUCTURE 是否包含附件；内嵌图片（image/*）不计为附件。 */
export function hasAttachmentParts(structure) {
  if (!structure || typeof structure !== 'object') return false;
  const children = Array.isArray(structure.childNodes) ? structure.childNodes : [];
  const type = String(structure.type || '').toLowerCase();
  if (type.startsWith('multipart/') || children.length > 0) {
    return children.some((child) => hasAttachmentParts(child));
  }
  if (String(structure.disposition || '').toLowerCase() === 'attachment') return true;
  const filename = structure.dispositionParameters?.filename || structure.parameters?.name || '';
  return Boolean(String(filename).trim()) && !type.startsWith('image/');
}

export function formatListMessage(message) {
  const envelope = message.envelope || {};
  const from = formatAddressList(envelope.from)[0] || { name: '', address: '' };
  return {
    uid: message.uid,
    subject: envelope.subject || '',
    from,
    to: formatAddressList(envelope.to),
    date: toIsoDate(message.internalDate || envelope.date),
    seen: Boolean(message.flags?.has('\\Seen')),
    flagged: Boolean(message.flags?.has('\\Flagged')),
    ...(message.size ? { size: message.size } : {}),
    hasAttachments: hasAttachmentParts(message.bodyStructure),
    snippet: '',
  };
}

function parseHeaderBlock(block) {
  const headers = new Map();
  let currentName = '';
  for (const line of String(block || '').split(/\r?\n/)) {
    if (!line) continue;
    if (/^[ \t]/.test(line)) {
      if (currentName) headers.set(currentName, `${headers.get(currentName)} ${line.trim()}`);
      continue;
    }
    const index = line.indexOf(':');
    if (index <= 0) continue;
    currentName = line.slice(0, index).trim().toLowerCase();
    headers.set(currentName, line.slice(index + 1).trim());
  }
  return headers;
}

/** 读取头部参数，如 Content-Type 中的 boundary 或 charset。 */
function headerParameter(value, name) {
  const match = String(value || '').match(new RegExp(`${name}\\s*=\\s*"?([^";]+)"?`, 'i'));
  return match ? match[1].trim() : '';
}

function decodeTransferBody(content, headers) {
  const encoding = (headers.get('content-transfer-encoding') || '').trim().toLowerCase();
  const charset = headerParameter(headers.get('content-type'), 'charset').toLowerCase();
  const toText = (buffer) => buffer.toString(!charset || /^utf-?8$/.test(charset) ? 'utf8' : 'latin1');

  if (encoding === 'base64') {
    // 前缀可能截断在编码中间：去掉非法字符与残缺的尾部 quartet 再解码。
    const clean = String(content).replace(/[^a-z0-9+/=]/gi, '');
    const trimmed = clean.replace(/=+$/, '');
    const aligned = trimmed.slice(0, trimmed.length - (trimmed.length % 4));
    return toText(Buffer.from(aligned, 'base64'));
  }
  if (encoding === 'quoted-printable') {
    const decoded = String(content)
      .replace(/=\r?\n/g, '')
      .replace(/=([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
    return toText(Buffer.from(decoded, 'latin1'));
  }
  return toText(Buffer.from(String(content), 'latin1'));
}

/** 按 MIME 分界拆分正文；前缀被截断时返回已出现的分片（最多 6 个）。 */
function splitMimeParts(body, boundary) {
  const marker = `--${boundary}`;
  const parts = [];
  let cursor = body.indexOf(marker);
  while (cursor !== -1 && parts.length < 6) {
    const lineEnd = body.indexOf('\n', cursor + marker.length);
    if (lineEnd === -1) break;
    const next = body.indexOf(marker, lineEnd + 1);
    const end = next === -1 ? body.length : next;
    parts.push(body.slice(lineEnd + 1, end));
    cursor = next;
  }
  return parts;
}

function cleanSnippetText(value) {
  let text = String(value || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/[\u200b-\u200d\ufeff\ufffd]/g, '');
  // 少数纯文本分片里夹带 HTML 片段（可能被截断在标签中间），统一转成可读文本。
  if (/<\/?[a-z][^>]*(>|$)/i.test(text)) {
    text = htmlToPlainText(text);
  }
  return text
    // 去掉纯文本正文里的自动链接尖括号与图片替代文本，避免摘要出现噪声。
    .replace(/<https?:\/\/[^>]*>/gi, ' ')
    .replace(/\[image:[^\]]*\]/gi, ' ')
    // 截断处可能留下不完整的 quoted-printable 转义，如 “=8”。
    .replace(/=[0-9a-f]{0,2}$/i, '')
    .trim();
}

function extractEntityText(block, depth = 0) {
  if (!block || depth > 4) return '';
  const split = block.search(/\r?\n\r?\n/);
  if (split === -1) return '';
  const separator = /^\r?\n\r?\n/.exec(block.slice(split));
  const headers = parseHeaderBlock(block.slice(0, split));
  const content = block.slice(split + (separator ? separator[0].length : 2));
  const contentType = headers.get('content-type') || 'text/plain';
  const type = contentType.split(';')[0].trim().toLowerCase();

  if (type.startsWith('multipart/')) {
    const boundary = headerParameter(contentType, 'boundary');
    if (!boundary) return '';
    for (const part of splitMimeParts(content, boundary)) {
      const text = extractEntityText(part, depth + 1);
      if (text) return text;
    }
    return '';
  }
  if (!type.startsWith('text/')) return '';
  const decoded = decodeTransferBody(content, headers);
  return cleanSnippetText(type === 'text/html' ? htmlToPlainText(decoded) : decoded);
}

/**
 * 从被截断的原始消息前缀中尽量提取正文文本。
 * Gmail 等服务的头部很长，4096 字节往往还没到正文；这里兼容 multipart、
 * base64、quoted-printable 与 text/html，作为摘要解析失败时的兜底。
 */
export function extractTextFromSourcePrefix(source) {
  if (!source) return '';
  const raw = Buffer.isBuffer(source) ? source.toString('latin1') : String(source);
  const split = raw.search(/\r?\n\r?\n/);
  if (split === -1) return '';
  const separator = /^\r?\n\r?\n/.exec(raw.slice(split));
  const headers = parseHeaderBlock(raw.slice(0, split));
  const body = raw.slice(split + (separator ? separator[0].length : 2));
  const contentType = headers.get('content-type') || 'text/plain';
  const type = contentType.split(';')[0].trim().toLowerCase();

  if (type.startsWith('multipart/')) {
    const boundary = headerParameter(contentType, 'boundary');
    if (!boundary) return '';
    for (const part of splitMimeParts(body, boundary)) {
      const text = extractEntityText(part);
      if (text) return text;
    }
    return '';
  }
  if (!type.startsWith('text/')) return '';
  const decoded = decodeTransferBody(body, headers);
  return cleanSnippetText(type === 'text/html' ? htmlToPlainText(decoded) : decoded);
}

async function extractSnippet(source) {
  if (!source || source.length === 0) return '';
  // 达到抓取上限说明邮件被截断，直接用前缀解析，避免 mailparser 在残缺 MIME 上反复失败。
  if (source.length >= SNIPPET_FETCH_BYTES) {
    const prefixText = extractTextFromSourcePrefix(source);
    if (prefixText) return makeSnippet(prefixText);
  }
  try {
    const parsed = await simpleParser(source, {
      keepCidLinks: true,
      checksumAlgo: false,
      skipTextToHtml: true,
    });
    const text = parsed.text || htmlToPlainText(parsed.html || '');
    if (text.trim()) return makeSnippet(text);
  } catch {
    // 截断的多部分邮件无法被 mailparser 解析，走下面的前缀兜底。
  }
  return makeSnippet(extractTextFromSourcePrefix(source));
}

function sortByDateDesc(messages) {
  return messages.sort((a, b) => {
    const aTime = a.date ? new Date(a.date).getTime() : 0;
    const bTime = b.date ? new Date(b.date).getTime() : 0;
    if (aTime !== bTime) return bTime - aTime;
    return b.uid - a.uid;
  });
}

const FOLDER_STATUS_QUERY = { unseen: true, messages: true };

function buildFolderEntry(entry) {
  const status = entry.status && !entry.status.error ? entry.status : null;
  return {
    path: entry.path,
    name: entry.name || entry.path,
    specialUse: entry.specialUse || (entry.path === 'INBOX' ? '\\Inbox' : null),
    unread: toCount(status?.unseen),
    messages: toCount(status?.messages),
  };
}

/** 列表未附带状态时（服务器不支持 LIST-STATUS）单独查询一次。 */
async function ensureFolderStatus(client, entry) {
  if (entry.status) return entry;
  try {
    entry.status = await client.status(entry.path, FOLDER_STATUS_QUERY);
  } catch {
    // 单个文件夹状态失败时不整体失败，未读数按 0 处理。
  }
  return entry;
}

/** 列出可选（非 \Noselect）文件夹及未读数/邮件数；优先用 LIST-STATUS 一次取回全部状态。 */
export async function listImapFolders(account, options = {}) {
  return withImapClient(
    account,
    async (client) => {
      options.signal?.throwIfAborted();
      if (options.inboxOnly) {
        const status = await client.status('INBOX', FOLDER_STATUS_QUERY);
        options.signal?.throwIfAborted();
        return [buildFolderEntry({ path: 'INBOX', name: 'INBOX', status })];
      }
      const entries = await client.list({ statusQuery: FOLDER_STATUS_QUERY });
      options.signal?.throwIfAborted();
      const selected = [];
      const seen = new Set();
      for (const entry of entries || []) {
        if (!entry?.path || seen.has(entry.path)) continue;
        if (entry.flags?.has('\\Noselect')) continue;
        seen.add(entry.path);
        selected.push(entry);
      }
      if (!seen.has('INBOX')) {
        selected.unshift({ path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox' });
      }
      const ready = await Promise.all(selected.map(async (entry) => {
        options.signal?.throwIfAborted();
        const result = await ensureFolderStatus(client, entry);
        options.signal?.throwIfAborted();
        return result;
      }));
      return ready.map((entry) => buildFolderEntry(entry));
    },
    // Gmail 标签较多时逐个 STATUS 会阻塞读信，目录使用独立的可复用连接。
    options.inboxOnly ? { ...options, priority: 2 } : account.provider === 'gmail' ? { ...options, channel: 'folders' } : options,
  );
}

const LIST_HEADERS = { size: true, uid: true, flags: true, envelope: true, internalDate: true, bodyStructure: true };

// 高级搜索只显示邮件头，省去每封最多 8 KiB 的正文前缀和 MIME 解析。
async function fetchListRows(client, range, { uid, headersOnly, signal }) {
  signal?.throwIfAborted();
  const fields = { ...LIST_HEADERS };
  if (!headersOnly) fields.source = { start: 0, maxLength: SNIPPET_FETCH_BYTES };
  const raw = await client.fetchAll(range, fields, { uid });
  signal?.throwIfAborted();
  const messages = raw.map(formatListMessage);
  if (!headersOnly) {
    await Promise.all(raw.map(async (message, index) => {
      messages[index].snippet = await extractSnippet(message.source);
    }));
  }
  return sortByDateDesc(messages);
}

// 普通首页只取邮件头。UIDVALIDITY 一致时，已缓存邮件仅同步可变标志。
export async function fetchFirstPage(client, range, { known = [], validity } = {}) {
  const current = String(client.mailbox.uidValidity || '');
  const reusable = new Set(current && current === validity ? known : []);
  const headers = { ...LIST_HEADERS };
  const raw = await client.fetchAll(
    `${range.start}:${range.end}`, reusable.size ? { uid: true, flags: true } : headers, { uid: false },
  );
  if (!reusable.size) return sortByDateDesc(raw.map(formatListMessage));
  const missing = raw.filter(m => !reusable.has(m.uid)).map(m => m.uid);
  const added = missing.length ? await client.fetchAll(missing, headers, { uid: true }) : [];
  const byUid = new Map(added.map(m => [m.uid, formatListMessage(m)]));
  return raw.map(m => reusable.has(m.uid) ? {
    uid: m.uid, unchanged: true,
    seen: Boolean(m.flags?.has('\\Seen')), flagged: Boolean(m.flags?.has('\\Flagged')),
  } : byUid.get(m.uid)).filter(Boolean);
}

// 同一 UIDVALIDITY 下从上页最小 UID 继续。新信到达或前页被删除都不会改变边界。
export async function fetchListPage(client, request, signal) {
  signal?.throwIfAborted();
  const { page, pageSize, search, unreadOnly, flaggedOnly, filters, sync, headerPage } = request;
  const validity = String(client.mailbox?.uidValidity || '');
  const boundary = headerPage || request.cursor;
  const beforeUid = boundary?.beforeUid;
  if (beforeUid && boundary.validity !== validity) {
    throw new MailError(409, headerPage ? '文件夹已重建，请重新搜索。' : '文件夹已重建，请重新加载。');
  }
  const headersOnly = Boolean(headerPage);
  const query = buildSearchQuery(search, { unreadOnly, flaggedOnly, filters });
  const total = toCount(client.mailbox?.exists);
  if (request.oldest) {
    // 普通收件箱按序号取一页，避免每次翻页都下载整个邮箱的 UID。
    if (!Object.keys(query).length) {
      const anchor = beforeUid && await client.fetchOne(String(beforeUid), { uid: true }, { uid: true });
      signal?.throwIfAborted();
      if (!beforeUid || anchor?.seq) {
        const start = beforeUid ? anchor.seq + 1 : (page - 1) * pageSize + 1;
        const end = Math.min(total, start + pageSize - 1);
        const messages = start <= end
          ? await fetchListRows(client, `${start}:${end}`, { uid: false, headersOnly, signal }) : [];
        return { messages: messages.reverse(), page, pageSize, total, validity, hasMore: end < total,
          nextBeforeUid: messages.length ? Math.max(...messages.map(row => row.uid)) : undefined };
      }
    }
    // 筛选结果或已删除的边界按 UID 继续。
    const matches = await client.search(Object.keys(query).length ? query : { all: true }, { uid: true, strict: true });
    signal?.throwIfAborted();
    if (!Array.isArray(matches)) throw new MailError(502, '服务器未返回搜索结果');
    let start = (page - 1) * pageSize;
    if (beforeUid) {
      start = matches.findIndex(uid => uid > beforeUid);
      if (start < 0) start = matches.length;
    }
    const uids = matches.slice(start, start + pageSize);
    const messages = uids.length ? await fetchListRows(client, uids, { uid: true, headersOnly, signal }) : [];
    return { messages: messages.reverse(), page, pageSize, total: matches.length, validity,
      hasMore: start + pageSize < matches.length, nextBeforeUid: uids.at(-1) };
  }
  let end = total - (page - 1) * pageSize;
  if (!Object.keys(query).length && beforeUid) {
    // 优先按锚点序号取一页。边界邮件已被移除时才搜索更早的 UID。
    const anchor = await client.fetchOne(String(beforeUid), { uid: true }, { uid: true });
    if (anchor?.seq) end = anchor.seq - 1;
    else if (beforeUid > 1) query.uid = `1:${beforeUid - 1}`;
    else end = 0;
  }
  if (Object.keys(query).length) {
    signal?.throwIfAborted();
    const matches = await client.search(query, { uid: true, strict: true });
    signal?.throwIfAborted();
    if (!Array.isArray(matches)) throw new MailError(502, '邮件服务器未返回搜索结果，请重试。');
    const { uids, hasMore } = searchWindow(matches, page, pageSize, beforeUid);
    const messages = uids.length ? await fetchListRows(client, uids, { uid: true, headersOnly, signal }) : [];
    return {
      messages, page, pageSize, hasMore, total: query.uid ? total : matches.length,
      validity, nextBeforeUid: uids.at(-1),
    };
  }

  const range = calculatePageRange({ pageSize, total: end });
  if (range.empty) return { messages: [], page, pageSize, hasMore: false, total, validity };
  if (sync && page === 1 && !headersOnly && !beforeUid) {
    const messages = await fetchFirstPage(client, range, sync);
    const nextBeforeUid = messages.length ? Math.min(...messages.map(row => row.uid)) : undefined;
    return { messages, page, pageSize, validity, nextBeforeUid, hasMore: pageSize < total, total };
  }
  const messages = await fetchListRows(client, `${range.start}:${range.end}`, { uid: false, headersOnly, signal });
  const nextBeforeUid = messages.length ? Math.min(...messages.map(row => row.uid)) : undefined;
  return {
    messages, page, pageSize, hasMore: range.start > 1, total,
    validity, nextBeforeUid,
  };
}

/** 分页获取邮件列表；无搜索/筛选时用序号范围，搜索或筛选时用 UID 倒序分页。 */
export async function listImapMessages(account, request, options = {}) {
  const { folder, sync } = request;
  return withImapClient(
    account,
    async (client) => {
      // 复用连接上已经发出的命令要正常结束，取消的查询不再占用下一次 FETCH。
      options.signal?.throwIfAborted();
      const lock = await client.getMailboxLock(folder, { readOnly: true });
      try {
        options.signal?.throwIfAborted();
        const validity = String(client.mailbox?.uidValidity || '');
        if (sync?.previews) {
          if (sync.validity !== validity) return { previews: [] };
          const raw = await client.fetchAll(sync.previews, {
            uid: true, source: { start: 0, maxLength: SNIPPET_FETCH_BYTES },
          }, { uid: true });
          const previews = await Promise.all(raw.map(async m => ({
            uid: m.uid, snippet: await extractSnippet(m.source),
          })));
          return { previews };
        }
        // 监听连接可能先收到 EXISTS，复用的读信连接尚未更新序号上限。
        if (folder.toUpperCase() === 'INBOX' && request.page === 1 && inboxCounts.has(client)) {
          const expected = inboxCounts.get(client);
          inboxCounts.delete(client);
          if (client.mailbox.exists !== expected) await client.noop();
          options.signal?.throwIfAborted();
        }
        return await fetchListPage(client, request, options.signal);
      } finally {
        lock.release();
      }
    },
    sync?.previews ? { ...options, priority: 3 } : options,
  );
}

const MAX_INLINE_IMAGE_BYTES = 2 * 1024 * 1024;

function normalizeContentId(value) {
  let result = String(value || '').trim();
  try {
    result = decodeURIComponent(result);
  } catch {
    // 保留原值，交由后续匹配失败处理。
  }
  return result.replace(/^<|>$/g, '').trim();
}

/**
 * 将 HTML 中以 cid: 引用的内嵌图片替换为 data URL，避免邮件正文出现裂图。
 * 仅处理 2MB 以内的 image/* 附件，未知或过大的 cid 保持原样。
 */
export function inlineCidImages(html, attachments = []) {
  if (typeof html !== 'string' || html === '' || !Array.isArray(attachments) || attachments.length === 0) {
    return html;
  }

  const dataUrls = new Map();
  for (const attachment of attachments) {
    const contentId = normalizeContentId(attachment?.contentId).toLowerCase();
    const contentType = String(attachment?.contentType || '');
    const content = attachment?.content;
    if (!contentId || !/^image\//i.test(contentType)) continue;
    if (!Buffer.isBuffer(content) || content.length === 0 || content.length > MAX_INLINE_IMAGE_BYTES) continue;
    dataUrls.set(contentId, `data:${contentType};base64,${content.toString('base64')}`);
  }
  if (dataUrls.size === 0) return html;

  return html.replace(/cid:([^"'\s<>)]+)/gi, (original, encodedId) => {
    const contentId = normalizeContentId(encodedId).toLowerCase();
    return dataUrls.get(contentId) || original;
  });
}

function attachmentMetadata(parsed) {
  return (parsed.attachments || []).map((attachment, index) => ({
    index,
    ...(attachment.part ? { part: attachment.part } : {}),
    filename: attachment.filename || `附件${index + 1}`,
    size: Number.isFinite(attachment.size) ? attachment.size : attachment.content?.length || 0,
    contentType: attachment.contentType || 'application/octet-stream',
    inline: Boolean(attachment.contentId),
  }));
}

// 正文独占 reader 通道。只对复用连接上的只读阶段做一次断线恢复。
function discardConnection(entry) {
  entry.state = 'closed';
  dropPoolEntry(entry);
  entry.client.close();
}

async function probeReader(client) {
  let timer;
  try {
    await Promise.race([
      client.noop(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error('Reader timeout'), { code: 'ETIMEOUT' })), 2000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function withReader(account, { signal, timeoutMs = IMAP_TIMEOUT_MS, prefetch }, read) {
  for (let attempt = 0; ; attempt++) {
    // 空闲预读和点击共用读信连接，忙碌时前台可直接换用新连接。
    const current = imapPool.get(poolKey(account, 'reader'));
    if (prefetch && current?.active) throw new DOMException('正在前台读信', 'AbortError');
    const entry = await acquirePoolEntry(account, timeoutMs, 'reader', signal, prefetch ? 3 : 0);
    const reused = entry.lastRead != null;
    let canReplay = reused && !attempt && account.network?.retries !== 0;
    const cancel = () => {
      if (entry.active === 1 && entry.state === 'open') discardConnection(entry);
    };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      signal?.throwIfAborted();
      if (reused && Date.now() - entry.lastRead >= 15000) await probeReader(entry.client);
      signal?.throwIfAborted();
      const result = await read(entry.client, () => { canReplay = false; });
      entry.lastRead = Date.now();
      return result;
    } catch (error) {
      signal?.throwIfAborted();
      const disconnected = !entry.client.usable || ['NoConnection','ConnectionClosed','ECONNRESET',
        'EPIPE','ETIMEDOUT','ETIMEOUT','ESOCKETTIMEDOUT'].includes(error?.code);
      if (!disconnected || error instanceof MailError || error?.authenticationFailed) throw error;
      cancel();
      if (!canReplay) throw error;
    } finally {
      signal?.removeEventListener('abort', cancel);
      releasePoolEntry(entry);
    }
  }
}

/** 获取整封邮件详情，将未读邮件标记为已读，并用 security 层消毒 HTML。 */
export async function fetchImapMessage(account, { folder, uid, peek = false, allowRemoteImages = false, validity: expected, prefetch, compact }, options = {}) {
  const { signal } = options;
  let validity;
  return withReader(account, { ...options, prefetch }, async (client, stopReplay) => {
    const lock = await client.getMailboxLock(folder, { readOnly: Boolean(peek || prefetch) });
    try {
      signal?.throwIfAborted();
      const current = client.mailbox?.uidValidity;
      if ((expected && String(current) !== expected) || (validity != null && current !== validity)) {
        throw new MailError(409, '文件夹已重建，请刷新列表。');
      }
      validity = current;
      const query = compact && !prefetch ? { source: true } : { bodyStructure: true, envelope: true, size: true };
      let raw = await client.fetchOne(String(uid), { uid: true, flags: true, ...query }, { uid: true });
      signal?.throwIfAborted();
      if (!raw) throw new MailError(404, '邮件不存在或已被删除。');
      const plan = planParts(raw.bodyStructure);
      if (prefetch && (plan ? plan.body.some(node => node.size > 524288) : raw.size > 524288)) {
        throw new MailError(413, '大邮件按需读取。');
      }
      let parsed;
      if (plan) {
        try { parsed = await readParts(client, raw, plan, signal); }
        catch (error) {
          if (signal?.aborted || !client.usable || !['NO','BAD'].includes(error.responseStatus)) throw error;
        }
      }
      if (!parsed) {
        signal?.throwIfAborted();
        if (!raw.source) {
          if (prefetch && (!raw.size || raw.size > 524288)) throw new MailError(413, '大邮件按需读取。');
          raw = await client.fetchOne(String(uid), { uid: true, flags: true, source: true }, { uid: true });
        }
        if (!raw?.source) throw new MailError(404, '邮件不存在或已被删除。');
        parsed = await simpleParser(raw.source, { keepCidLinks: true, skipTextToHtml: true });
      }
      signal?.throwIfAborted();
      stopReplay();
      let seen = Boolean(raw.flags?.has('\\Seen'));
      const flagged = Boolean(raw.flags?.has('\\Flagged'));
      if (!seen && !peek && !prefetch) {
        try {
          await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true, silent: true });
          seen = true;
        } catch {
          // 标记已读失败不阻止阅读正文。
        }
      }

      signal?.throwIfAborted();
      const htmlWithInlineImages = inlineCidImages(parsed.html || '', parsed.attachments || []);
      const sanitized = sanitizeMailHtml(htmlWithInlineImages, {
        allowRemoteImages: Boolean(allowRemoteImages),
      });
      const text = parsed.text && parsed.text.trim() ? parsed.text : htmlToPlainText(parsed.html || '');
      const fromList = formatAddressList(parsed.from);

      return {
        uid: raw.uid,
        folder,
        subject: parsed.subject || '',
        from: fromList[0] || { name: '', address: '' },
        to: formatAddressList(parsed.to),
        cc: formatAddressList(parsed.cc),
        date: toIsoDate(parsed.date || raw.internalDate),
        seen,
        flagged,
        text,
        html: sanitized.html,
        attachments: attachmentMetadata(parsed),
        blockedRemoteImages: sanitized.blockedRemoteImages,
      };
    } finally {
      lock.release();
    }
  });
}

function checkValidity(client, validity) {
  if (validity && String(client.mailbox?.uidValidity) !== validity) {
    throw new MailError(409, '文件夹已重建，请刷新后重新选择邮件。');
  }
}

/** 获取整封邮件的原始 RFC822 内容，用于下载 .eml 原文。 */
export async function fetchImapRawMessage(account, { validity, folder, uid }, options = {}) {
  return withImapClient(
    account,
    async (client) => {
      const lock = await client.getMailboxLock(folder, { readOnly: true });
      try {
        checkValidity(client, validity);
        const raw = await client.fetchOne(
          String(uid),
          { uid: true, envelope: true, source: true },
          { uid: true },
        );
        if (!raw || !raw.source) throw new MailError(404, '邮件不存在或已被删除。');
        return { source: raw.source, subject: raw.envelope?.subject || '' };
      } finally {
        lock.release();
      }
    },
    options,
  );
}

/** 更新已读/星标标志位，并返回当前状态。 */
export async function updateImapFlags(account, { validity, folder, uid, seen, flagged }, options = {}) {
  return withImapClient(
    account,
    async (client) => {
      const lock = await client.getMailboxLock(folder);
      try {
        checkValidity(client, validity);
        const add = [];
        const remove = [];
        if (typeof seen === 'boolean') (seen ? add : remove).push('\\Seen');
        if (typeof flagged === 'boolean') (flagged ? add : remove).push('\\Flagged');
        if (!add.length && !remove.length) throw new MailError(400, '请指定要修改的邮件状态。');

        if (add.length) await client.messageFlagsAdd(String(uid), add, { uid: true, silent: true });
        if (remove.length) await client.messageFlagsRemove(String(uid), remove, { uid: true, silent: true });

        const current = await client.fetchOne(String(uid), { uid: true, flags: true }, { uid: true });
        if (!current) throw new MailError(404, '邮件不存在或已被删除。');
        return {
          seen: Boolean(current.flags?.has('\\Seen')),
          flagged: Boolean(current.flags?.has('\\Flagged')),
        };
      } finally {
        lock.release();
      }
    },
    options,
  );
}

async function findTrashFolder(client) {
  const folders = await client.list();
  const special = (folders || []).find((entry) => isTrashSpecialUse(entry.specialUse));
  if (special) return special.path;
  const named = (folders || []).find(
    (entry) => entry?.path && !entry.flags?.has('\\Noselect') && isTrashFolder(entry.path),
  );
  return named ? named.path : null;
}

/** 非废件箱移动到废件箱，废件箱或 permanent=true 时永久删除。 */
export async function deleteImapMessage(account, { validity, folder, uid, permanent = false }, options = {}) {
  return withImapClient(
    account,
    async (client) => {
      const lock = await client.getMailboxLock(folder);
      try {
        checkValidity(client, validity);
        if (permanent || isTrashFolder(folder)) {
          const deleted = await client.messageDelete(String(uid), { uid: true });
          if (!deleted) throw new MailError(404, '邮件不存在或已被删除。');
          return { deleted: true };
        }

        const trashPath = await findTrashFolder(client);
        if (!trashPath) throw new MailError(400, '未找到废件箱。');
        const moved = await client.messageMove(String(uid), trashPath, { uid: true });
        if (!moved) throw new MailError(404, '邮件不存在或已被删除。');
        // 返回废件箱中的新 UID，供前端「撤销删除」使用。
        return { deleted: true, trash: trashPath, newUid: moved.uidMap?.get(Number(uid)) ?? null };
      } finally {
        lock.release();
      }
    },
    options,
  );
}

/** 将文件夹内所有邮件标记为已读。 */
export async function markFolderRead(account, { folder } = {}, options = {}) {
  return withImapClient(
    account,
    async (client) => {
      const lock = await client.getMailboxLock(folder);
      try {
        await client.messageFlagsAdd('1:*', ['\\Seen'], { uid: false });
        return { ok: true, folder };
      } finally {
        lock.release();
      }
    },
    options,
  );
}

/** 将邮件移动到指定文件夹。 */
export async function moveImapMessage(account, { validity, folder, uid, target }, options = {}) {
  const destination = String(target || '').trim();
  if (!destination) throw new MailError(400, '请选择目标文件夹。');
  return withImapClient(
    account,
    async (client) => {
      const folders = await client.list();
      if (!folders.some((entry) => entry?.path === destination)) {
        throw new MailError(404, '目标文件夹不存在。');
      }
      const lock = await client.getMailboxLock(folder);
      try {
        checkValidity(client, validity);
        const moved = await client.messageMove(String(uid), destination, { uid: true });
        if (!moved) throw new MailError(404, '邮件不存在或已被移动。');
        return { moved: true, folder: destination, newUid: moved.uidMap?.get(Number(uid)) ?? null };
      } finally {
        lock.release();
      }
    },
    options,
  );
}

/** 批量修改多封邮件的已读/星标状态。 */
export async function updateImapFlagsBatch(account, { validity, folder, uids, seen, flagged }, options = {}) {
  return withImapClient(
    account,
    async (client) => {
      const lock = await client.getMailboxLock(folder);
      try {
        checkValidity(client, validity);
        const add = [];
        const remove = [];
        if (typeof seen === 'boolean') (seen ? add : remove).push('\\Seen');
        if (typeof flagged === 'boolean') (flagged ? add : remove).push('\\Flagged');
        if (!add.length && !remove.length) throw new MailError(400, '请指定要修改的邮件状态。');

        const sequence = uids.join(',');
        if (add.length) await client.messageFlagsAdd(sequence, add, { uid: true, silent: true });
        if (remove.length) await client.messageFlagsRemove(sequence, remove, { uid: true, silent: true });
        return { updated: uids.length };
      } finally {
        lock.release();
      }
    },
    options,
  );
}

/** 批量删除多封邮件；非废件箱默认移入废件箱。 */
export async function deleteImapMessages(account, { validity, folder, uids, permanent = false }, options = {}) {
  return withImapClient(
    account,
    async (client) => {
      const lock = await client.getMailboxLock(folder);
      try {
        checkValidity(client, validity);
        const sequence = uids.join(',');
        if (permanent || isTrashFolder(folder)) {
          const deleted = await client.messageDelete(sequence, { uid: true });
          if (!deleted) throw new MailError(404, '邮件不存在或已被删除。');
          return { deleted: true, count: uids.length };
        }

        const trashPath = await findTrashFolder(client);
        if (!trashPath) throw new MailError(400, '未找到废件箱。');
        const moved = await client.messageMove(sequence, trashPath, { uid: true });
        if (!moved) throw new MailError(404, '邮件不存在或已被删除。');
        // items 记录每封邮件在废件箱中的新 UID，供前端「撤销删除」使用。
        return {
          deleted: true,
          count: uids.length,
          trash: trashPath,
          items: uids.map((uid) => ({ uid, newUid: moved.uidMap?.get(Number(uid)) ?? null })),
        };
      } finally {
        lock.release();
      }
    },
    options,
  );
}

/** 批量移动多封邮件到指定文件夹。 */
export async function moveImapMessages(account, { validity, folder, uids, target }, options = {}) {
  const destination = String(target || '').trim();
  if (!destination) throw new MailError(400, '请选择目标文件夹。');
  return withImapClient(
    account,
    async (client) => {
      const folders = await client.list();
      if (!folders.some((entry) => entry?.path === destination)) {
        throw new MailError(404, '目标文件夹不存在。');
      }
      const lock = await client.getMailboxLock(folder);
      try {
        checkValidity(client, validity);
        const moved = await client.messageMove(uids.join(','), destination, { uid: true });
        if (!moved) throw new MailError(404, '邮件不存在或已被移动。');
        return {
          moved: true,
          count: uids.length,
          folder: destination,
          items: uids.map((uid) => ({ uid, newUid: moved.uidMap?.get(Number(uid)) ?? null })),
        };
      } finally {
        lock.release();
      }
    },
    options,
  );
}

/** 仅下载目标 MIME 段，旧版元数据沿用整封解析。 */
export async function downloadImapAttachment(account, { validity, folder, uid, index, part }, options = {}) {
  return withImapClient(
    account,
    async (client) => {
      const lock = await client.getMailboxLock(folder, { readOnly: true });
      try {
        checkValidity(client, validity);
        if (part) {
          const meta = await client.fetchOne(String(uid), { bodyStructure: true }, { uid: true });
          const file = planParts(meta?.bodyStructure)?.files[index];
          if (!file || file.part !== part) throw new MailError(409, '附件已变化，请重新打开邮件。');
          const data = await client.downloadMany(String(uid), [part], { uid: true });
          if (!data[part]?.content) throw new MailError(404, '附件不存在。');
          return { filename: file.filename, contentType: file.contentType, content: data[part].content };
        }
        const raw = await client.fetchOne(String(uid), { uid: true, source: true }, { uid: true });
        if (!raw || !raw.source) throw new MailError(404, '邮件不存在或已被删除。');
        const parsed = await simpleParser(raw.source, { keepCidLinks: true, checksumAlgo: false });
        const attachment = parsed.attachments?.[index];
        if (!attachment) throw new MailError(400, '附件不存在。');
        return {
          filename: attachment.filename || `附件${index + 1}`,
          contentType: attachment.contentType || 'application/octet-stream',
          content: attachment.content,
        };
      } finally {
        lock.release();
      }
    },
    options,
  );
}
