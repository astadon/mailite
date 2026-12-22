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
      sql('DELETE FROM entries WHERE account=? AND folder=? AND kind=? AND slot=?').run(...key);
      return;
    }
    touch.run(Date.now(), ...key);
    return record.data;
  }
  function trim() {
    let bytes = total.get().bytes;
    if (bytes <= limit) return;
    for (const row of sql('SELECT rowid,weight FROM entries ORDER BY touched,rowid').all()) {
      remove.run(row.rowid);
      bytes -= row.weight;
      if (bytes <= limit) break;
    }
  }
  function write(id, folder, kind, data, slot = '') {
    if (!limit) return;
    const key = [id, digest(folder), kind, slot];
    const payload = store.encryptSecret(JSON.stringify({ key: digest(key), data }));
    if (payload.length > Math.min(limit, 8 * MB)) return;
    put.run(...key, Date.now(), payload.length, data.messages?.length || 0, payload);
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
  const saveList = db.transaction((id, folder, result, boundary) => {
    const old = read(id, folder, 'list');
    if (result.previews) {
      if (!old || old.validity !== result.validity) return;
      const snippets = new Map(result.previews.map(row => [row.uid, row.snippet]));
      for (const row of old.messages) if (snippets.has(row.uid)) {
        row.snippet = snippets.get(row.uid);
        row.previewLoaded = true;
      }
      write(id, folder, 'list', old);
      return;
    }
    if (!result.validity || !Array.isArray(result.messages)) return;
    const same = old?.validity === result.validity;
    if (boundary && (!same || !old.messages.some(row => row.uid === Number(boundary)))) return;
    if (!same) discard.run(id, digest(folder));
    const previous = new Map(same ? old.messages.map(row => [row.uid, row]) : []);
    const rows = boundary ? old.messages.filter(row => row.uid >= Number(boundary)) : [];
    for (const item of result.messages) {
      const prior = previous.get(item.uid);
      if (item.unchanged && !prior) return;
      if (item.unchanged) rows.push({ ...prior, seen: item.seen, flagged: item.flagged });
      else if (prior?.previewLoaded && !item.previewLoaded) rows.push({ ...item, snippet: prior.snippet, previewLoaded: true });
      else rows.push(item);
    }
    if (same && result.hasMore && result.nextBeforeUid && previous.has(result.nextBeforeUid)) {
      rows.push(...old.messages.filter(row => row.uid < result.nextBeforeUid));
    }
    const messages = [...new Map(rows.map(row => [row.uid,row])).values()].slice(0, Math.min(result.total, 1000));
    write(id, folder, 'list', { validity: result.validity, total: result.total, messages });
    let remaining = 1000 - messages.length;
    for (const entry of sql("SELECT rowid,items FROM entries WHERE account=? AND kind='list' AND folder<>? ORDER BY touched DESC").all(id,digest(folder))) {
      const count = entry.items;
      if (count > remaining) remove.run(entry.rowid);
      else remaining -= count;
    }
  });
  function change(id, folder, uids, flags) {
    const page = read(id, folder, 'list');
    if (!page) return;
    const matches = row => !uids || uids.includes(row.uid);
    if (flags) {
      const changed = page.messages.some(row => matches(row) && ['seen', 'flagged'].some(
        key => typeof flags[key] === 'boolean' && row[key] !== flags[key]));
      if (!changed) return;
      for (const row of page.messages) if (matches(row)) {
        if (typeof flags.seen === 'boolean') row.seen = flags.seen;
        if (typeof flags.flagged === 'boolean') row.flagged = flags.flagged;
      }
    } else {
      const before = page.messages.length;
      page.messages = page.messages.filter(row => !matches(row));
      page.total -= before - page.messages.length;
      for (const uid of uids) for (const remote of [true,false]) {
        sql("DELETE FROM entries WHERE account=? AND folder=? AND kind='body' AND slot=?").run(id,digest(folder),digest([page.validity,uid,remote]));
      }
    }
    versions.set(id, (versions.get(id) || 0) + 1);
    write(id, folder, 'list', page);
  }
  return {
    version, resize, clear, change, saveList,
    clearBodies() { generation++; db.exec("DELETE FROM entries WHERE kind='body'"); },
    bytes: () => total.get().bytes,
    folders: (id, folders) => write(id, '', 'folders', folders),
    snapshot(id, folder) {
      return { folders: read(id, '', 'folders'), list: read(id, folder, 'list') };
    },
    body(id, folder, validity, uid, remote, message) {
      if (!validity) return;
      const slot = digest([validity, uid, remote]);
      if (message) return write(id, folder, 'body', message, slot);
      return read(id, folder, 'body', slot);
    },
    close: () => db.close(),
  };
}
