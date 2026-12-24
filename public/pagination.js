// 本地移除邮件后，重取未填满的一页以补齐向前移动的邮件。
export function resumePage(count, pageSize) {
  return Math.floor(count / pageSize) + 1;
}

export function mergePage(previous, received, data, requestedPage, defaultSize) {
  const rows = new Map(previous.map(row => [row.uid, row]));
  for (const row of received) {
    if (!rows.has(row.uid)) rows.set(row.uid, row);
  }
  const page = Number.isFinite(data.page) ? data.page : requestedPage;
  const pageSize = Number.isFinite(data.pageSize) ? data.pageSize : defaultSize;
  const total = Number.isFinite(data.total) ? data.total : rows.size;
  const hasMore = data.hasMore ?? (page * pageSize < total);
  return { messages: [...rows.values()], page, nextPage: page + 1, pageSize, total, hasMore };
}

// 手动刷新多页时先在内存中拼好结果，任一页失败都不替换当前列表。
const MAX_REFRESH_PAGES = 5;

export async function refreshLoadedPages(first, previous, boundary, fetchHeaders, oldest = false, maxPages = MAX_REFRESH_PAGES) {
  if (!boundary || first.validity !== boundary.validity || !first.nextBeforeUid || !first.hasMore) return first;
  const old = new Map(previous.map(row => [row.uid, row]));
  const rows = new Map(first.messages.map(row => [row.uid, row]));
  let current = first;
  let page = 1;
  // 新邮件可能将原来的末行推到下一页。以原 UID 边界为准，不按显示日期推断位置。
  while (page < maxPages && current.hasMore && (oldest ? current.nextBeforeUid < boundary.beforeUid : current.nextBeforeUid > boundary.beforeUid)) {
    const beforeUid = current.nextBeforeUid;
    const next = await fetchHeaders(++page, { beforeUid, validity: first.validity });
    if (next.validity !== first.validity) {
      throw Object.assign(new Error('文件夹已重建，请重新加载。'), { status: 409 });
    }
    if (next.hasMore && !(next.nextBeforeUid > 0 && (oldest ? next.nextBeforeUid > beforeUid : next.nextBeforeUid < beforeUid))) {
      throw new Error('邮件分页位置未更新，请重试。');
    }
    for (const row of next.messages) {
      const saved = old.get(row.uid);
      if (!rows.has(row.uid)) rows.set(row.uid, saved
        ? { ...row, snippet: saved.snippet, previewLoaded: saved.previewLoaded } : row);
    }
    current = next;
  }
  return { ...current, page, messages: [...rows.values()] };
}

// 只有首页与原有 UID 连续重叠且数量吻合时才直接合并。
// 同时发生删除、一次到达超过一页等情况交给 refreshLoadedPages 补齐。
export function mergeInboxHead(first, state) {
  const { messages, listCursor, total, page, hasMore } = state;
  if (!listCursor || first.validity !== listCursor.validity || !first.hasMore) return null;
  const delta = first.total - total;
  if (delta < 0 || delta >= first.messages.length) return null;
  const old = new Set(messages.map(row => row.uid));
  const highest = messages.reduce((max, row) => Math.max(max, row.uid), 0);
  const fresh = first.messages.filter(row => !old.has(row.uid));
  if (fresh.length !== delta || fresh.some(row => row.uid <= highest)) return null;
  const head = new Set(first.messages.map(row => row.uid));
  if (messages.some(row => row.uid >= first.nextBeforeUid && !head.has(row.uid))) return null;
  const merged = [...first.messages, ...messages.filter(row => !head.has(row.uid))];
  if (merged.length > first.total || hasMore !== (merged.length < first.total)) return null;
  return { ...first, messages: merged, page, hasMore, nextBeforeUid: listCursor.beforeUid };
}
