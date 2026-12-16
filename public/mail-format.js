export function normalizeAddress(value) {
  let item = Array.isArray(value) ? value[0] : value;
  if (typeof value === 'string') item = value;
  if (typeof item === 'string') {
    const address = item.trim();
    return address ? { name: '', address } : null;
  }
  if (!item || typeof item !== 'object') return null;
  const name = typeof item.name === 'string' ? item.name.trim() : '';
  const address = typeof item.address === 'string' ? item.address.trim() : '';
  if (!name && !address) return null;
  return { name, address };
}

export function fromLabel(value, { full = false } = {}) {
  const address = normalizeAddress(value);
  if (!address) return '未知发件人';
  if (full) {
    return address.name && address.address
      ? `${address.name} <${address.address}>`
      : address.address || address.name;
  }
  return address.name || address.address || '未知发件人';
}

/** 将搜索词在文本中高亮显示，命中部分使用 <mark>。 */
export function fillHighlightedText(node, text, term) {
  node.replaceChildren();
  const source = String(text || '');
  const query = String(term || '').trim();
  if (!query) {
    node.textContent = source;
    return;
  }
  const lowered = source.toLowerCase();
  const needle = query.toLowerCase();
  let cursor = 0;
  let index = lowered.indexOf(needle);
  if (index === -1) {
    node.textContent = source;
    return;
  }
  while (index !== -1) {
    if (index > cursor) node.append(document.createTextNode(source.slice(cursor, index)));
    const mark = document.createElement('mark');
    mark.className = 'search-hit';
    mark.textContent = source.slice(index, index + needle.length);
    node.append(mark);
    cursor = index + needle.length;
    index = lowered.indexOf(needle, cursor);
  }
  if (cursor < source.length) node.append(document.createTextNode(source.slice(cursor)));
}

/** 清理主题里的不可见控制字符，避免列表和阅读区出现方块占位。 */
export function displaySubject(value) {
  const text = String(value || '')
    .replace(/[\u200b-\u200d\ufeff\ufffc]/g, '')
    .trim();
  return text || '（无主题）';
}

/** 收件人展示名：优先姓名，其次地址，多个用顿号连接。 */
export function recipientNames(value) {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  return list
    .map((item) => normalizeAddress(item))
    .filter(Boolean)
    .map((address) => address.name || address.address)
    .join('、');
}

export function joinAddresses(value) {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  return list
    .map((item) => normalizeAddress(item))
    .filter(Boolean)
    .map((address) =>
      address.name && address.address ? `${address.name} <${address.address}>` : address.address || address.name,
    )
    .join('、');
}

export function parseDate(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function pad2(number) {
  return String(number).padStart(2, '0');
}

export function formatListTime(value) {
  const date = parseDate(value);
  if (!date) return '未知时间';
  const now = new Date();
  const startOfDay = (item) => new Date(item.getFullYear(), item.getMonth(), item.getDate()).getTime();
  const diffDays = Math.round((startOfDay(now) - startOfDay(date)) / 86400000);
  if (diffDays === 0) return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  if (diffDays === 1) return '昨天';
  if (date.getFullYear() === now.getFullYear()) return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

export function formatFullTime(value) {
  const date = parseDate(value);
  if (!date) return '未知时间';
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(
    date.getHours(),
  )}:${pad2(date.getMinutes())}`;
}

export function formatSize(bytes) {
  const size = Number(bytes);
  if (!Number.isFinite(size) || size < 0) return '';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export function addressStrings(value) {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  return list
    .map((item) => normalizeAddress(item))
    .filter(Boolean)
    .map((item) => item.address || item.name)
    .filter(Boolean);
}

export function uniqueAddressStrings(values, excludedValues = []) {
  const excluded = new Set(
    excludedValues.map((item) => String(item || '').trim().toLowerCase()).filter(Boolean),
  );
  const seen = new Set();
  const result = [];
  for (const value of values) {
    const address = String(value || '').trim();
    const key = address.toLowerCase();
    if (!key || seen.has(key) || excluded.has(key)) continue;
    seen.add(key);
    result.push(address);
  }
  return result;
}

export function prefixSubject(subject, prefix) {
  const value = typeof subject === 'string' ? subject.trim() : '';
  if (!value) return prefix;
  const pattern = prefix === 'Re:' ? /^re\s*:/i : /^fwd?\s*:/i;
  return pattern.test(value) ? value : `${prefix} ${value}`;
}

export function buildReplyQuote(message, mode = 'reply') {
  const from = fromLabel(message.from, { full: true });
  const time = formatFullTime(message.date);
  const body = typeof message.text === 'string' ? message.text : '';
  const heading = mode === 'forward' ? '--------- 转发邮件 ---------' : '--------- 原邮件 ---------';
  const lines = [`发件人：${from}`, `时间：${time}`];
  if (mode === 'forward') {
    const to = joinAddresses(message.to);
    const cc = joinAddresses(message.cc);
    if (to) lines.push(`收件人：${to}`);
    if (cc) lines.push(`抄送：${cc}`);
  }
  return `\n\n${heading}\n${lines.join('\n')}\n\n${body}`;
}
