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

// 以邮箱代次隔离 UID，保留跨文件夹的正文。
export function createReaderCache(fetchMessage, { ttl = 900000, capacity = 50, maxBytes = 16 * 1024 * 1024 } = {}) {
  const entries = new Map();
  let generation = 0;
  let bytes = 0;
  function remove(key) {
    bytes -= entries.get(key)?.size || 0;
    entries.delete(key);
  }
  const revisions = new Map();
  const fetchOnce = singleFlight((key, id, options) => fetchMessage(id, options));
  const keyFor = (id, { folder, validity, uid, allowRemoteImages }) =>
    JSON.stringify([generation, id, revisions.get(id), folder, validity, uid, allowRemoteImages]);

  function getCached(id, options, row) {
    if (options.force || !row || (!row.seen && !options.validity)) return null;
    const key = keyFor(id, options);
    const cached = entries.get(key);
    if (!cached) return null;
    if (cached.expires <= Date.now()) {
      remove(key);
      return null;
    }
    entries.delete(key);
    entries.set(key, cached);
    return { ...cached.message, fromCache: true, seen: Boolean(row.seen), flagged: Boolean(row.flagged) };
  }

  return {
    bytes: () => bytes,
    getCached,
    clear(id) {
      if (id) {
        revisions.set(id, (revisions.get(id) || 0) + 1);
        for (const key of entries.keys()) if (JSON.parse(key)[1] === id) remove(key);
        return;
      }
      revisions.clear();
      generation++;
      entries.clear();
      bytes = 0;
    },
    async read(id, options, row) {
      const cached = getCached(id, options, row);
      if (cached) return cached;
      const key = keyFor(id, options);
      remove(key);
      // A → B → A 时，不能让最后一次点击复用已取消的第一次请求。
      const message = options.signal ? await fetchMessage(id, options) : await fetchOnce(key, id, options);
      options.signal?.throwIfAborted();
      if (ttl && key === keyFor(id, options) && (message.seen || options.validity) &&
          (message.html?.length || 0) + (message.text?.length || 0) <= 512 * 1024) {
        const size = 2 * JSON.stringify(message).length;
        remove(key);
        if (size <= maxBytes) {
          bytes += size;
          entries.set(key, { message: { ...message }, expires: Date.now() + ttl, size });
          while (entries.size > capacity || bytes > maxBytes) remove(entries.keys().next().value);
        }
      }
      return message.fromCache ? { ...message, seen: !!row?.seen, flagged: !!row?.flagged } : { ...message };
    },
  };
}
