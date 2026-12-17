/**
 * 最近联系人：解析、合并、匹配与补全的纯函数集合。
 * 不依赖 DOM 与 localStorage，便于直接在 node:test 中覆盖。
 */

const DEFAULT_LIMIT = 100;

/**
 * 把单个联系人值解析为 { name, address }。
 * 支持 "张三 <zhang@example.com>"、`"Doe, John" <john@example.com>` 与裸邮箱地址。
 * 无法解析出有效邮箱时返回 null。
 */
export function parseContact(value) {
  let name = '';
  let raw = '';

  if (typeof value === 'string') {
    raw = value.trim();
  } else if (value && typeof value === 'object') {
    name = typeof value.name === 'string' ? value.name.trim() : '';
    raw = typeof value.address === 'string' ? value.address.trim() : '';
  }

  if (!raw) return null;

  const wrapped = /^("(?:[^"\\]|\\.|"")*"\s*|[^"<>@]*)<([^<>]+)>$/.exec(raw);
  if (wrapped) {
    const address = wrapped[2].trim();
    if (!isAddress(address)) return null;
    const outer = stripQuotes(wrapped[1].trim());
    return { name: outer || name, address };
  }

  if (!isAddress(raw)) return null;
  return { name, address: raw };
}

function isAddress(value) {
  return value.includes('@') && !/[\s<>]/.test(value);
}

function stripQuotes(value) {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\(["\\])|""/g, (_, escaped) => escaped || '"');
  }
  return value;
}

// 引号里的英文逗号和中文分号属于显示名，不能拆成另一个收件人。
function recipientParts(text) {
  const value = String(text ?? '');
  const parts = [];
  let start = 0;
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (quoted && char === '\\') i++;
    else if (char === '"') quoted = !quoted;
    else if (!quoted && ',;，；\r\n'.includes(char)) {
      parts.push(value.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(value.slice(start));
  return parts;
}

export function validateRecipients(text) {
  const values = recipientParts(text).map(part => part.trim()).filter(Boolean);
  const invalid = values.filter(part => {
    const contact = parseContact(part);
    return !contact || !/^[^\s@",;，；]+@[^\s@",;，；]+\.[^\s@",;，；]{2,}$/.test(contact.address);
  });
  return { value: values.join(', '), invalid };
}

/** 解析收件人文本（半角/全角逗号、分号或换行分隔），按邮箱去重并保持出现顺序。 */
export function parseRecipientText(text) {
  const result = [];
  const seen = new Set();
  for (const part of recipientParts(text)) {
    const contact = parseContact(part);
    if (!contact) continue;
    const key = contact.address.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(contact);
  }
  return result;
}

/** 拆分收件人输入：返回最后一个分隔符之前的 prefix 与正在输入的 fragment。 */
export function splitRecipientInput(text) {
  const value = String(text ?? '');
  const tail = recipientParts(value).at(-1);
  const boundary = value.length - tail.length - 1;
  const leading = /^\s*/.exec(tail)[0];
  return {
    prefix: value.slice(0, boundary + 1) + leading,
    fragment: tail.slice(leading.length),
  };
}

/**
 * 合并联系人：incoming 视为最新，排在 existing 之前，按邮箱（不区分大小写）去重。
 * 重复项会补全缺失的姓名，并保留较新的 lastUsed。
 */
export function mergeContacts(existing, incoming, { limit = DEFAULT_LIMIT, now = Date.now() } = {}) {
  const entries = [];
  const index = new Map();

  const add = (value, lastUsed) => {
    const contact = parseContact(value);
    if (!contact) return;
    const key = contact.address.toLowerCase();
    const prev = index.get(key);
    if (prev) {
      if (!prev.name && contact.name) prev.name = contact.name;
      if (lastUsed > prev.lastUsed) prev.lastUsed = lastUsed;
      return;
    }
    const entry = { name: contact.name, address: contact.address, lastUsed };
    index.set(key, entry);
    entries.push(entry);
  };

  const incomingList = Array.isArray(incoming) ? incoming : [];
  const existingList = Array.isArray(existing) ? existing : [];
  for (const item of incomingList) add(item, now);
  for (const item of existingList) {
    const lastUsed = Number.isFinite(item?.lastUsed) ? item.lastUsed : 0;
    add(item, lastUsed);
  }

  const max = Number.isFinite(limit) && limit >= 0 ? Math.floor(limit) : DEFAULT_LIMIT;
  return entries.slice(0, max);
}

/**
 * 按输入片段匹配联系人：邮箱完整匹配 > 邮箱前缀 > 姓名前缀 > 邮箱包含 > 姓名包含，
 * 同分时最近使用的优先。exclude 中的邮箱不会出现在结果里。
 */
export function matchContacts(contacts, fragment, { limit = 6, exclude = [] } = {}) {
  const needle = String(fragment ?? '').trim().toLowerCase();
  if (!needle) return [];

  const excluded = new Set(
    (Array.isArray(exclude) ? exclude : [])
      .map((item) => String(item || '').trim().toLowerCase())
      .filter(Boolean),
  );

  const matched = [];
  for (const item of Array.isArray(contacts) ? contacts : []) {
    if (!item || typeof item.address !== 'string') continue;
    const address = item.address.trim();
    const key = address.toLowerCase();
    if (!isAddress(address) || excluded.has(key)) continue;

    const name = typeof item.name === 'string' ? item.name.trim() : '';
    const nameKey = name.toLowerCase();
    let score = -1;
    if (key === needle) score = 0;
    else if (key.startsWith(needle)) score = 1;
    else if (nameKey.startsWith(needle)) score = 2;
    else if (key.includes(needle)) score = 3;
    else if (nameKey.includes(needle)) score = 4;
    if (score < 0) continue;

    matched.push({
      score,
      lastUsed: Number.isFinite(item.lastUsed) ? item.lastUsed : 0,
      contact: { name, address },
    });
  }

  matched.sort(
    (a, b) =>
      a.score - b.score ||
      b.lastUsed - a.lastUsed ||
      a.contact.address.localeCompare(b.contact.address),
  );

  const max = Number.isFinite(limit) && limit >= 0 ? Math.floor(limit) : 6;
  return matched.slice(0, max).map((entry) => entry.contact);
}

/** 把联系人格式化为可再次解析的文本："姓名 <邮箱>" 或裸邮箱。 */
export function formatContact(contact) {
  const parsed = parseContact(contact);
  if (!parsed) return '';
  if (!parsed.name) return parsed.address;
  const name = /["@\\,;，；<>]/.test(parsed.name)
    ? `"${parsed.name.replace(/["\\]/g, '\\$&')}"`
    : parsed.name;
  return `${name} <${parsed.address}>`;
}

/** 用选中的联系人替换输入末尾正在输入的部分，并补上分隔符便于继续输入。 */
export function applyContact(text, contact) {
  const formatted = formatContact(contact);
  if (!formatted) return String(text ?? '');
  const { prefix } = splitRecipientInput(text);
  return `${prefix}${formatted}, `;
}
