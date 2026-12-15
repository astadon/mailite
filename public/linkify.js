/**
 * 纯文本链接拆分：把文本切成普通文本与 http(s) 链接片段。
 * 不依赖 DOM，便于直接在 node:test 中覆盖。
 */

const URL_PATTERN = /https?:\/\/[^\s<>"'，。；！？、（）【】「」『』《》]+/gi;

/** 去掉链接末尾的英文标点，避免把句号、右括号带进地址。 */
function trimTrailingPunctuation(url) {
  return url.replace(/[),.;!?]+$/, '');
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
    if (!url) continue;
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
