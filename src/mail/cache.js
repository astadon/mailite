import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { chmodSync } from 'node:fs';
import { defaults } from '../../public/preferences.js';

const requireModule = createRequire(import.meta.url);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const MB = 1024 * 1024;

// 数据库仅保存可重建的数据。目录名、主题、地址、摘要与正文都在加密负载内。
export function openMailCache(store) {
  let db;
  try {
    const Database = process.versions.bun ? requireModule('bun:sqlite').Database : requireModule('better-sqlite3');
    const file = join(store.dataDir, 'mail-cache.sqlite');
    db = new Database(file);
    chmodSync(file, 0o600);
    db.exec(`PRAGMA auto_vacuum=FULL;
      PRAGMA busy_timeout=500;
      CREATE TABLE IF NOT EXISTS entries (
        account TEXT, folder TEXT, kind TEXT, slot TEXT, touched INTEGER, weight INTEGER, items INTEGER,
        payload TEXT, PRIMARY KEY(account,folder,kind,slot)
      );
      CREATE INDEX IF NOT EXISTS by_age ON entries(touched);`);
  } catch {
    db?.close();
    console.warn('[mailite] 本地邮件缓存不可用，继续使用内存缓存。');
    return null;
  }
  const sql = statement => db.prepare(statement);
  const get = sql('SELECT payload FROM entries WHERE account=? AND folder=? AND kind=? AND slot=?');
  const touch = sql('UPDATE entries SET touched=? WHERE account=? AND folder=? AND kind=? AND slot=?');
  const put = sql('INSERT OR REPLACE INTO entries VALUES (?,?,?,?,?,?,?,?)');
  const remove = sql('DELETE FROM entries WHERE rowid=?');
  const total = sql('SELECT coalesce(sum(weight),0) AS bytes FROM entries');
  const discard = sql('DELETE FROM entries WHERE account=? AND folder=?');
  const versions = new Map();
  let generation = 0;
  let limit;
  function version(id) { return generation + ':' + (versions.get(id) || 0); }
  function read(id, folder, kind, slot = '') {
    if (!limit) return;
    const key = [id, digest(folder), kind, slot];
    const row = get.get(...key);
    if (!row) return;
    let record;
    try {
      record = JSON.parse(store.decryptSecret(row.payload));
      if (record.key !== digest(key)) throw Error('cache key mismatch');
    } catch {
      if (kind === 'list') dropList.run(id, key[1]);
      else dropSlot.run(...key);
      return;
    }
    if (kind !== 'header') touch.run(Date.now(), ...key);
    return record.data;
  }
  const dropList = sql("DELETE FROM entries WHERE account=? AND folder=? AND kind IN ('list','header')");
  const dropSlot = sql('DELETE FROM entries WHERE account=? AND folder=? AND kind=? AND slot=?');
  function trim() {
    let bytes = total.get().bytes;
    if (bytes <= limit) return;
    // 邮件头与对应的加密索引共同淘汰，避免留下指向缺失行的索引。
    for (const row of sql("SELECT rowid,account,folder,kind,weight FROM entries WHERE kind<>'header' ORDER BY touched,rowid").all()) {
      if (row.kind === 'list') {
        dropList.run(row.account, row.folder);
        bytes = total.get().bytes;
      } else {
        remove.run(row.rowid);
        bytes -= row.weight;
      }
      if (bytes <= limit) break;
    }
  }
  function write(id, folder, kind, data, slot = '') {
    if (!limit) return;
    const key = [id, digest(folder), kind, slot];
    const payload = store.encryptSecret(JSON.stringify({ key: digest(key), data }));
    if (payload.length > Math.min(limit, 8 * MB)) {
      if (kind === 'header') throw Error('Oversized header');
      return;
    }
    put.run(...key, Date.now(), payload.length, data.uids?.length || 0, payload);
    if (kind === 'header') return;
    if (kind === 'body') {
      sql("DELETE FROM entries WHERE rowid IN (SELECT rowid FROM entries WHERE account=? AND kind='body' ORDER BY touched DESC,rowid DESC LIMIT -1 OFFSET 200)").run(id);
    }
    trim();
  }
  function clear(id) {
    if (id) {
      versions.set(id, (versions.get(id) || 0) + 1);
      sql('DELETE FROM entries WHERE account=?').run(id);
    } else {
      generation++;
      db.exec('DELETE FROM entries');
    }
  }
  function resize(mb) {
    limit = mb * MB;
    if (!limit) clear();
    else trim();
  }
  resize(store.getPreferences().settings?.diskCache ?? defaults.diskCache);
  const headerKey = (validity, uid) => digest([validity, uid]);
  function indexFor(id, folder) {
    const index = read(id, folder, 'list');
    if (!index?.messages) return index;
    // 首次访问旧版快照时在当前事务内拆分，升级后仍可离线阅读。
    const { validity, total, messages } = index;
    for (const row of messages) write(id, folder, 'header', row, headerKey(validity, row.uid));
    const migrated = { validity, total, uids: messages.map(row => row.uid).sort((a, b) => b - a) };
    write(id, folder, 'list', migrated);
    return migrated;
  }

  function patchRows(id, folder, index, uids, patch) {
    let changed = false;
    for (const uid of uids) {
      const slot = headerKey(index.validity, uid);
      const row = read(id, folder, 'header', slot);
      if (!row) continue;
      const update = patch(row);
      if (Object.keys(update).every(key => update[key] === row[key])) continue;
      write(id, folder, 'header', { ...row, ...update }, slot);
      changed = true;
    }
    if (changed) trim();
    return changed;
  }

  const saveList = db.transaction((id, folder, result, boundary) => {
    if (!limit || !result.validity) return;
    const old = indexFor(id, folder);
    const { validity, total, messages } = result;
    const same = old?.validity === validity;
    if (result.previews) {
      if (!same) return;
      const snippets = new Map(result.previews.map(row => [row.uid, row.snippet]));
      patchRows(id, folder, old, snippets.keys(), row => ({ snippet: snippets.get(row.uid), previewLoaded: true }));
      return;
    }
    if (!Array.isArray(messages)) return;
    const previous = new Set(same ? old.uids : []);
    if (boundary && !previous.has(Number(boundary))) return;
    if (messages.some(row => row.unchanged && !previous.has(row.uid))) return;
    const folderKey = digest(folder);
    if (!same) discard.run(id, folderKey);
    const order = boundary ? old.uids.filter(uid => uid >= Number(boundary)) : [];
    for (const item of messages) order.push(item.uid);
    if (result.hasMore && previous.has(result.nextBeforeUid)) {
      order.push(...old.uids.filter(uid => uid < result.nextBeforeUid));
    }
    const uids = [...new Set(order)].sort((a, b) => b - a).slice(0, Math.min(total, 1000));
    const kept = new Set(uids);
    for (const uid of previous) {
      if (!kept.has(uid)) dropSlot.run(id, folderKey, 'header', headerKey(validity, uid));
    }
    for (const item of messages) {
      if (!kept.has(item.uid)) continue;
      const slot = headerKey(validity, item.uid);
      const prior = previous.has(item.uid) && read(id, folder, 'header', slot);
      let row = item;
      if (item.unchanged) {
        if (!prior) continue;
        if (prior.seen === item.seen && prior.flagged === item.flagged) continue;
        row = { ...prior, seen: item.seen, flagged: item.flagged };
      } else if (prior?.previewLoaded && !item.previewLoaded) {
        row = { ...item, snippet: prior.snippet, previewLoaded: true };
      }
      write(id, folder, 'header', row, slot);
    }
    write(id, folder, 'list', { validity, total, uids });
    let remaining = 1000 - uids.length;
    for (const entry of sql("SELECT folder,items FROM entries WHERE account=? AND kind='list' AND folder<>? ORDER BY touched DESC").all(id, folderKey)) {
      if (entry.items > remaining) dropList.run(id, entry.folder);
      else remaining -= entry.items;
    }
  });

  const change = db.transaction((id, folder, uids, flags) => {
    const index = indexFor(id, folder);
    if (!index) return;
    if (flags) {
      const update = {};
      for (const key of ['seen', 'flagged']) if (typeof flags[key] === 'boolean') update[key] = flags[key];
      if (!patchRows(id, folder, index, uids || index.uids, () => update)) return;
    } else {
      const removed = new Set(uids);
      const kept = index.uids.filter(uid => !removed.has(uid));
      index.total -= index.uids.length - kept.length;
      index.uids = kept;
      const folderKey = digest(folder);
      for (const uid of removed) {
        dropSlot.run(id, folderKey, 'header', headerKey(index.validity, uid));
        for (const remote of [true, false]) {
          dropSlot.run(id, folderKey, 'body', digest([index.validity, uid, remote]));
        }
      }
      write(id, folder, 'list', index);
    }
    versions.set(id, (versions.get(id) || 0) + 1);
  });

  const snapshot = db.transaction((id, folder, count = 1000, before = 0) => {
    const folders = read(id, '', 'folders');
    const index = indexFor(id, folder);
    if (!index) return { folders };
    const { validity, total, uids } = index;
    const start = before ? uids.indexOf(before) : 0;
    if (start < 0) return { folders };
    const messages = [];
    for (const uid of uids.slice(start, start + count + Number(Boolean(before)))) {
      const row = read(id, folder, 'header', headerKey(validity, uid));
      if (!row) break;
      messages.push(row);
    }
    return { folders, list: { validity, total, messages } };
  });
  return {
    version, resize, clear, change, saveList, snapshot,
    clearBodies() { generation++; db.exec("DELETE FROM entries WHERE kind='body'"); },
    bytes: () => total.get().bytes,
    folders: (id, folders) => write(id, '', 'folders', folders),
    body(id, folder, validity, uid, remote, message) {
      if (!validity) return;
      const slot = digest([validity, uid, remote]);
      if (message) return write(id, folder, 'body', message, slot);
      return read(id, folder, 'body', slot);
    },
    close: () => db.close(),
  };
}
