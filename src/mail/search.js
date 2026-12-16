import { MailError } from './errors.js';

// IMAP 使用收件日，BEFORE 不包含指定日。界面两端均包含当天。
export function searchFilters(params) {
  const filters = {};
  for (const key of ['from', 'to', 'subject']) {
    const value = params.get(key)?.trim();
    if (!value) continue;
    if (value.length > 256 || /[\r\n\0]/.test(value)) throw new MailError(400, '搜索字段过长或包含非法字符。');
    filters[key] = value;
  }
  for (const key of ['since', 'until']) {
    const value = params.get(key);
    if (!value) continue;
    const date = new Date(value);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(date.getTime()) ||
        date.toISOString().slice(0, 10) !== value || value > '9999-12-30') {
      throw new MailError(400, '收件日期无效。');
    }
    if (key === 'since') filters.since = date;
    else filters.before = new Date(date.getTime() + 86400000);
  }
  if (filters.since >= filters.before) throw new MailError(400, '起始日期不能晚于结束日期。');
  return Object.keys(filters).length ? { filters } : {};
}
