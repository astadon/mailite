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
