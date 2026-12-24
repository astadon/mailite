/**
 * 纯文本链接拆分：把文本切成普通文本与 http(s) 链接片段。
 * 不依赖 DOM，便于直接在 node:test 中覆盖。
 */

const URL_PATTERN = /https?:\/\/[^\s<>"'，。；！？、（）【】「」『』《》]+/gi;

/** 去掉链接末尾的英文标点，同时保留地址中成对匹配的括号（如维基百科链接）。 */
function trimTrailingPunctuation(url) {
  let result = url;
  while (result.length > 0) {
    const last = result[result.length - 1];
    if (',.;!?'.includes(last)) {
      result = result.slice(0, -1);
      continue;
    }
    if (last === ')') {
      const opens = (result.match(/\(/g) || []).length;
      const closes = (result.match(/\)/g) || []).length;
      if (closes > opens) {
        result = result.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return result;
}

function isValidHttpUrl(value) {
  try {
    const parsed = new URL(value);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

export function splitLinks(text) {
  const value = String(text ?? '');
  if (!value) return [];
  const parts = [];
  let cursor = 0;
  URL_PATTERN.lastIndex = 0;
  let match;
  while ((match = URL_PATTERN.exec(value)) !== null) {
    const url = trimTrailingPunctuation(match[0]);
    if (!url || !isValidHttpUrl(url)) continue;
    if (match.index > cursor) {
      parts.push({ type: 'text', value: value.slice(cursor, match.index) });
    }
    parts.push({ type: 'link', value: url });
    cursor = match.index + url.length;
    URL_PATTERN.lastIndex = cursor;
  }
  if (cursor === 0) return [{ type: 'text', value }];
  if (cursor < value.length) parts.push({ type: 'text', value: value.slice(cursor) });
  return parts;
}
