// 共享进行中的请求。失败也移除，下一次操作可以立即重试。
export function singleFlight(fetchValue) {
  const pending = new Map();
  return (key, ...args) => {
    if (!pending.has(key)) {
      pending.set(key, Promise.resolve().then(() => fetchValue(key, ...args))
        .finally(() => pending.delete(key)));
    }
    return pending.get(key);
  };
}

export async function mapLimited(items, limit, task) {
  const results = [];
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// 仅保留当前文件夹的短期正文。未读邮件必须访问 IMAP 以设置已读。
export function createReaderCache(fetchMessage, { ttl = 60000, capacity = 12 } = {}) {
  const entries = new Map();
  let generation = 0;
  const fetchOnce = singleFlight((key, id, options) => fetchMessage(id, options));
  const keyFor = (id, { folder, uid, allowRemoteImages }) =>
    JSON.stringify([generation, id, folder, uid, allowRemoteImages]);

  function getCached(id, options, row) {
    if (!row?.seen) return null;
    const key = keyFor(id, options);
    const cached = entries.get(key);
    if (!cached || cached.expires <= Date.now()) return null;
    entries.delete(key);
    entries.set(key, cached);
    return { ...cached.message, flagged: Boolean(row.flagged) };
  }

  return {
    bytes: () => new Blob([JSON.stringify([...entries.values()])]).size - 2,
    getCached,
    clear() {
      generation++;
      entries.clear();
    },
    async read(id, options, row) {
      const cached = getCached(id, options, row);
      if (cached) return cached;
      const version = generation;
      const key = keyFor(id, options);
      entries.delete(key);
      // A → B → A 时，不能让最后一次点击复用已取消的第一次请求。
      const message = options.signal ? await fetchMessage(id, options) : await fetchOnce(key, id, options);
      options.signal?.throwIfAborted();
      if (ttl && generation === version && message.seen &&
          (message.html?.length || 0) + (message.text?.length || 0) <= 512 * 1024) {
        entries.set(key, { message: { ...message }, expires: Date.now() + ttl });
        if (entries.size > capacity) entries.delete(entries.keys().next().value);
      }
      return { ...message };
    },
  };
}
