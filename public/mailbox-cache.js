import { singleFlight } from './loading.js';

// 仅缓存未筛选的第一页，搜索、未读、星标和分页沿用完整查询。
export function createMailboxCache(api, now = Date.now, ttl = 300_000) {
  const pages = new Map();
  const directory = new Map();
  const versions = new Map();
  const keyOf = (id, folder, pageSize) => JSON.stringify([id, folder, pageSize]);

  function savePage(id, folder, pageSize, data) {
    const key = keyOf(id, folder, pageSize);
    const size = 2 * JSON.stringify(data).length;
    pages.delete(key);
    if (size > 8 * 1024 * 1024) return;
    pages.set(key, { id, folder, data, time: now(), size });
    let bytes = [...pages.values()].reduce((sum, page) => sum + page.size, 0);
    while (pages.size > 32 || bytes > 8 * 1024 * 1024) {
      const oldest = pages.keys().next().value;
      bytes -= pages.get(oldest).size;
      pages.delete(oldest);
    }
  }

  function read(id, folder, pageSize) {
    const key = keyOf(id, folder, pageSize);
    const page = pages.get(key);
    if (page && now() - page.time < ttl) return page.data;
    pages.delete(key);
  }

  function invalidate(id) {
    versions.set(id, (versions.get(id) || 0) + 1);
    directory.delete(id);
    for (const [key, page] of pages) {
      if (page.id === id) pages.delete(key);
    }
  }

  // 阅读和标志位操作不改变首页成员，保留邮件头、附件标记和摘要。
  function updateFlags(id, folder, uids, flags) {
    versions.set(id, (versions.get(id) || 0) + 1);
    if (typeof flags.seen === 'boolean') directory.delete(id);
    for (const page of pages.values()) {
      if (page.id !== id || page.folder !== folder) continue;
      page.data.messages = page.data.messages.map(row => {
        if (uids && !uids.includes(row.uid)) return row;
        return { ...row, seen: flags.seen ?? row.seen, flagged: flags.flagged ?? row.flagged };
      });
    }
  }

  async function requestPage(_, id, folder, pageSize, version, signal, background) {
    const previous = read(id, folder, pageSize);
    const known = new Map(previous?.messages.map(row => [row.uid, row]));
    const sync = { validity: previous?.validity, known: [...known.keys()] };
    const data = await api.listMessages(id, { folder, page: 1, pageSize, sync, ...(signal ? { signal, background } : {}) });
    signal?.throwIfAborted();
    data.messages = data.messages.map(row => {
      if (!row.unchanged) return row;
      const old = known.get(row.uid);
      if (!old || !sync.validity || data.validity !== sync.validity) throw Error('邮件标识已变化，请刷新。');
      if (old.seen === row.seen && old.flagged === row.flagged) return old;
      return { ...old, seen: row.seen, flagged: row.flagged };
    }).sort((a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0) || b.uid - a.uid);
    if (version === versions.get(id)) savePage(id, folder, pageSize, data);
    return data;
  }
  const fetchPage = singleFlight(requestPage);

  const fetchFolders = singleFlight(async (_, id, version, signal) => {
    const data = await api.listFolders(id, false, signal);
    if (version === versions.get(id)) directory.set(id, { time: now(), folders: data.folders });
    return data;
  });

  return {
    bytes: () => new Blob([JSON.stringify([...pages.values(), ...directory.values()])]).size - 2,
    read, invalidate, updateFlags,
    seed(id, folder, pageSize, data) {
      if (!data.validity || !data.messages.length) return;
      savePage(id, folder, pageSize, data);
    },
    updateInboxUnread(id, unread) {
      // 后台 STATUS 只更新收件箱，不延长其他目录的有效期。
      const inbox = directory.get(id)?.folders?.find(folder => folder.path.toUpperCase() === 'INBOX');
      if (inbox) inbox.unread = unread;
    },
    folders(id) {
      const entry = directory.get(id);
      if (entry && now() - entry.time < 60_000) return entry.folders;
      directory.delete(id);
    },
    refreshFolders(id, signal, options) {
      const version = versions.get(id);
      // 可取消的前台请求不能复用旧的 singleFlight，否则旧账号的 AbortError
      // 可能被刚切回的同一账号复用。
      if (signal) {
        return api.listFolders(id, false, signal, options).then(data => {
          if (version === versions.get(id)) directory.set(id, { time: now(), folders: data.folders });
          return data;
        });
      }
      return fetchFolders(JSON.stringify([id, version]), id, version, signal);
    },
    refresh(id, folder, pageSize, signal, background = false) {
      if (signal) return requestPage(null, id, folder, pageSize, versions.get(id), signal, background);
      const version = versions.get(id);
      return fetchPage(JSON.stringify([id, folder, pageSize, version]), id, folder, pageSize, version);
    },
  };
}
