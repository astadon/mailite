use aes_gcm::{
    aead::{Aead, KeyInit},
    Aes256Gcm, Nonce,
};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value as V};
use sha2::{Digest, Sha256};
use std::{
    cell::RefCell,
    collections::{BTreeSet, HashMap},
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
const SCHEMA: &str = "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA auto_vacuum=INCREMENTAL; PRAGMA busy_timeout=2000;
    CREATE TABLE IF NOT EXISTS entries(account TEXT,folder TEXT,kind TEXT,slot TEXT,touched INTEGER,weight INTEGER,items INTEGER,payload TEXT,PRIMARY KEY(account,folder,kind,slot));
    CREATE INDEX IF NOT EXISTS by_age ON entries(touched);
    CREATE INDEX IF NOT EXISTS by_account_kind_age ON entries(account, kind, touched);";
const TOUCH_INTERVAL_MS: i64 = 60_000;
const MB: u64 = 1024 * 1024;
fn digest(v: V) -> String {
    format!("{:x}", Sha256::digest(v.to_string()))
}
fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
fn ids(v: &V) -> Vec<u64> {
    v.as_array()
        .into_iter()
        .flatten()
        .filter_map(V::as_u64)
        .collect()
}
pub struct Cache {
    db: Connection,
    key: [u8; 32],
    limit: u64,
    touched_at: RefCell<HashMap<String, i64>>,
}
impl Cache {
    pub fn open(dir: &Path) -> Result<Self> {
        let key = std::fs::read(dir.join("key.bin"))?
            .try_into()
            .map_err(|_| "key")?;
        let file = dir.join("mail-cache.sqlite");
        let db = Connection::open(&file)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o600))?;
        }
        db.execute_batch(SCHEMA)?;
        Ok(Self {
            db,
            key,
            limit: 0,
            touched_at: RefCell::new(HashMap::new()),
        })
    }
    fn bytes(&self) -> Result<u64> {
        Ok(self
            .db
            .query_row("SELECT coalesce(sum(weight),0) FROM entries", [], |r| {
                r.get(0)
            })?)
    }
    fn drop_list(&self, id: &str, f: &str) -> Result<()> {
        self.db.execute(
            "DELETE FROM entries WHERE account=? AND folder=? AND kind IN ('list','header')",
            [id, f],
        )?;
        Ok(())
    }
    fn trim(&self) -> Result<()> {
        let mut bytes = self.bytes()?;
        while bytes > self.limit {
            let (id,f,kind,row,weight):(String,String,String,i64,u64)=self.db.query_row("SELECT account,folder,kind,rowid,weight FROM entries ORDER BY kind='header',touched,rowid LIMIT 1",[],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?)))?;
            if kind == "list" {
                self.drop_list(&id, &f)?;
                bytes = self.bytes()?;
            } else {
                self.db
                    .execute("DELETE FROM entries WHERE rowid=?", [row])?;
                bytes = bytes.saturating_sub(weight);
            }
        }
        Ok(())
    }
    fn get(&self, id: &str, f: &str, k: &str, s: &str) -> Result<V> {
        let args = [id, f, k, s];
        let payload: Option<String> = self
            .db
            .query_row(
                "SELECT payload FROM entries WHERE account=? AND folder=? AND kind=? AND slot=?",
                args,
                |r| r.get(0),
            )
            .optional()?;
        let Some(payload) = payload else {
            return Ok(V::Null);
        };
        let mut rec = crate::config::decrypt_secret_with_key(&self.key, &payload)
            .ok()
            .and_then(|v| serde_json::from_str::<V>(&v).ok())
            .unwrap_or_default();
        if rec["key"] != digest(json!(args)) {
            if k == "list" {
                self.drop_list(id, f)?;
            } else {
                self.remove(args)?;
            }
            return Ok(V::Null);
        }
        if k != "header" {
            let ts = now();
            let cache_key = format!("{id}\0{f}\0{k}\0{s}");
            let mut map = self.touched_at.borrow_mut();
            let should_touch = map
                .get(&cache_key)
                .map_or(true, |&prev| ts.saturating_sub(prev) >= TOUCH_INTERVAL_MS);
            if should_touch {
                if map.len() > 1024 {
                    map.clear();
                }
                map.insert(cache_key, ts);
                drop(map);
                self.db.execute(
                    "UPDATE entries SET touched=? WHERE account=? AND folder=? AND kind=? AND slot=?",
                    params![ts, id, f, k, s],
                )?;
            }
        }
        Ok(rec["data"].take())
    }
    fn remove(&self, args: [&str; 4]) -> Result<()> {
        self.db.execute(
            "DELETE FROM entries WHERE account=? AND folder=? AND kind=? AND slot=?",
            args,
        )?;
        Ok(())
    }
    fn put(&self, id: &str, f: &str, k: &str, s: &str, data: &V) -> Result<()> {
        let mut iv = [0; 12];
        getrandom::fill(&mut iv).map_err(|_| "random")?;
        let plain = json!({"key":digest(json!([id,f,k,s])),"data":data}).to_string();
        let encrypted = Aes256Gcm::new((&self.key).into())
            .encrypt(Nonce::from_slice(&iv), plain.as_bytes())
            .map_err(|_| "encrypt")?;
        let (body, tag) = encrypted.split_at(encrypted.len() - 16);
        let payload = format!(
            "v1:{}:{}:{}",
            B64.encode(iv),
            B64.encode(tag),
            B64.encode(body)
        );
        if payload.len() as u64 > self.limit.min(8 * MB) {
            return Err("oversize".into());
        }
        self.db.execute(
            "INSERT OR REPLACE INTO entries VALUES(?,?,?,?,?,?,?,?)",
            params![
                id,
                f,
                k,
                s,
                now(),
                payload.len(),
                data["uids"].as_array().map_or(0, Vec::len),
                payload
            ],
        )?;
        if k == "body" {
            self.db.execute("DELETE FROM entries WHERE rowid IN (SELECT rowid FROM entries WHERE account=? AND kind='body' ORDER BY touched DESC,rowid DESC LIMIT -1 OFFSET 200)",[id])?;
        }
        Ok(())
    }
    fn index(&self, id: &str, f: &str) -> Result<V> {
        let old = self.get(id, f, "list", "")?;
        let Some(rows) = old["messages"].as_array() else {
            return Ok(old);
        };
        let mut uids = Vec::new();
        for row in rows {
            let uid = row["uid"].as_u64().ok_or("uid")?;
            uids.push(uid);
            self.put(id, f, "header", &digest(json!([old["validity"], uid])), row)?;
        }
        uids.sort_unstable_by(|a, b| b.cmp(a));
        let idx = json!({"uids":uids,"total":old["total"],"validity":old["validity"]});
        self.put(id, f, "list", "", &idx)?;
        Ok(idx)
    }
    fn save(&self, id: &str, f: &str, old: &V, r: &V, boundary: u64) -> Result<()> {
        let v = &r["validity"];
        if v.is_null() || v == "" {
            return Ok(());
        }
        let same = old["validity"] == *v;
        let previous: BTreeSet<_> = if same {
            ids(&old["uids"]).into_iter().collect()
        } else {
            BTreeSet::new()
        };
        let slot = |uid: u64| digest(json!([v, uid]));
        if let Some(previews) = r["previews"].as_array() {
            for p in previews {
                let uid = p["uid"].as_u64().ok_or("uid")?;
                if !previous.contains(&uid) {
                    continue;
                }
                let mut row = self.get(id, f, "header", &slot(uid))?;
                if !row.is_object() {
                    continue;
                }
                if p["hasAttachments"].is_boolean() {
                    row["hasAttachments"] = p["hasAttachments"].clone();
                }
                row["snippet"] = p["snippet"].clone();
                row["previewLoaded"] = json!(true);
                self.put(id, f, "header", &slot(uid), &row)?;
            }
            return Ok(());
        }
        let rows = r["messages"].as_array().ok_or("messages")?;
        let delta = r["incremental"] == true;
        if delta
            && (!same
                || previous.last().copied() != r["afterUid"].as_u64()
                || old["total"] != r["previousTotal"]
                || old["total"]
                    .as_u64()
                    .and_then(|n| n.checked_add(rows.len() as u64))
                    != r["total"].as_u64())
        {
            return Ok(());
        }
        if boundary > 0 && !previous.contains(&boundary) {
            return Ok(());
        }
        if !same {
            self.db
                .execute("DELETE FROM entries WHERE account=? AND folder=?", [id, f])?;
        }
        let next = r["nextBeforeUid"].as_u64().unwrap_or(0);
        let tail = r["hasMore"] == true && previous.contains(&next);
        let mut kept: BTreeSet<_> = previous
            .iter()
            .copied()
            .filter(|&u| delta || (boundary > 0 && u >= boundary) || (tail && u < next))
            .collect();
        for item in rows {
            kept.insert(item["uid"].as_u64().ok_or("uid")?);
        }
        let total = r["total"].as_u64().ok_or("total")?;
        let uids: Vec<_> = kept
            .into_iter()
            .rev()
            .take(total.min(1000) as usize)
            .collect();
        let kept: BTreeSet<_> = uids.iter().copied().collect();
        for &uid in previous.difference(&kept) {
            self.remove([id, f, "header", &slot(uid)])?;
        }
        for item in rows {
            let uid = item["uid"].as_u64().ok_or("uid")?;
            if !kept.contains(&uid) {
                continue;
            }
            let mut prior = if previous.contains(&uid) {
                self.get(id, f, "header", &slot(uid))?
            } else {
                V::Null
            };
            let mut row = item.clone();
            if item["unchanged"] == true {
                if !previous.contains(&uid) || !prior.is_object() {
                    return Err("missing header".into());
                }
                for key in ["seen", "flagged"] {
                    prior[key] = item[key].clone();
                }
                row = prior;
            } else if prior["previewLoaded"] == true && item["previewLoaded"] != true {
                row["snippet"] = prior["snippet"].clone();
                row["previewLoaded"] = json!(true);
            }
            self.put(id, f, "header", &slot(uid), &row)?;
        }
        self.put(
            id,
            f,
            "list",
            "",
            &json!({"uids":uids,"validity":v,"total":total}),
        )?;
        let mut left = 1000 - uids.len();
        let mut stmt=self.db.prepare("SELECT folder,items FROM entries WHERE account=? AND kind='list' AND folder<>? ORDER BY touched DESC")?;
        let other = stmt
            .query_map([id, f], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, usize>(1)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for (folder, n) in other {
            if n > left {
                self.drop_list(id, &folder)?;
            } else {
                left -= n;
            }
        }
        Ok(())
    }
    pub fn call(&mut self, op: &str, args: &V) -> Result<V> {
        let tx = self.db.unchecked_transaction()?;
        let id = args[0].as_str().unwrap_or_default();
        let f = digest(json!(args[1].as_str().unwrap_or_default()));
        let mut out = V::Null;
        let mut vacuum = false;
        match op {
            "resize" => {
                self.limit = args[0].as_u64().ok_or("limit")?.min(1024) * MB;
                if self.limit == 0 {
                    self.db.execute("DELETE FROM entries", [])?;
                    self.touched_at.borrow_mut().clear();
                    vacuum = true;
                }
            }
            "clear" => {
                self.db
                    .execute("DELETE FROM entries WHERE ?1='' OR account=?1", [id])?;
                self.touched_at.borrow_mut().clear();
                vacuum = true;
            }
            "clearBodies" => {
                self.db
                    .execute("DELETE FROM entries WHERE kind='body'", [])?;
                self.touched_at.borrow_mut().clear();
                vacuum = true;
            }
            "bytes" => out = json!(self.bytes()?),
            _ if self.limit == 0 => {}
            "folders" => self.put(id, &digest(json!("")), "folders", "", &args[1])?,
            "body" => {
                if !args[2].is_null() && args[2] != "" {
                    let s = digest(json!([args[2], args[3], args[4]]));
                    if args[5].is_object() {
                        self.put(id, &f, "body", &s, &args[5])?;
                    } else {
                        out = self.get(id, &f, "body", &s)?;
                    }
                }
            }
            "snapshot" | "saveList" | "change" => {
                let mut idx = self.index(id, &f)?;
                let v = idx["validity"].clone();
                let uids = ids(&idx["uids"]);
                let slot = |u: u64| digest(json!([v, u]));
                if op == "saveList" {
                    self.save(id, &f, &idx, &args[2], args[3].as_u64().unwrap_or(0))?;
                } else if op == "snapshot" {
                    out = json!({});
                    let folders = self.get(id, &digest(json!("")), "folders", "")?;
                    if !folders.is_null() {
                        out["folders"] = folders;
                    }
                    let before = args[3].as_u64().unwrap_or(0);
                    let start = if before == 0 {
                        Some(0)
                    } else {
                        uids.iter().position(|&u| u == before)
                    };
                    if let Some(i) = start.filter(|_| idx.is_object()) {
                        let mut rows = Vec::new();
                        for &u in uids.iter().skip(i).take(
                            args[2].as_u64().unwrap_or(1000).min(1000) as usize
                                + usize::from(before != 0),
                        ) {
                            let row = self.get(id, &f, "header", &slot(u))?;
                            if row.is_null() {
                                break;
                            }
                            rows.push(row);
                        }
                        out["list"] = json!({"validity":v,"total":idx["total"],"messages":rows});
                    }
                } else if idx.is_object() {
                    let targets = if args[2].is_null() {
                        uids.clone()
                    } else {
                        ids(&args[2])
                    };
                    if args[3].is_object() {
                        for u in targets {
                            let mut row = self.get(id, &f, "header", &slot(u))?;
                            if !row.is_object() {
                                continue;
                            }
                            for k in ["seen", "flagged"] {
                                if args[3][k].is_boolean() {
                                    row[k] = args[3][k].clone();
                                }
                            }
                            self.put(id, &f, "header", &slot(u), &row)?;
                        }
                    } else {
                        let removed: BTreeSet<_> = targets.into_iter().collect();
                        let kept: Vec<_> = uids.iter().filter(|u| !removed.contains(u)).collect();
                        idx["total"] = json!(idx["total"]
                            .as_u64()
                            .unwrap_or(0)
                            .saturating_sub((uids.len() - kept.len()) as u64));
                        idx["uids"] = json!(kept);
                        for u in removed {
                            self.remove([id, &f, "header", &slot(u)])?;
                            for remote in [false, true] {
                                self.remove([id, &f, "body", &digest(json!([v, u, remote]))])?;
                            }
                        }
                        self.put(id, &f, "list", "", &idx)?;
                    }
                }
            }
            _ => return Err("operation".into()),
        }
        if matches!(op, "resize" | "change" | "saveList" | "folders")
            || (op == "body" && args[5].is_object())
        {
            self.trim()?;
            vacuum = true;
        }
        tx.commit()?;
        if vacuum {
            let _ = self.db.execute_batch("PRAGMA incremental_vacuum(64);");
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> Cache {
        let dir = std::env::temp_dir().join(super::super::token().unwrap());
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(dir.join("key.bin"), [7; 32]).unwrap();
        let mut cache = Cache::open(&dir).unwrap();
        cache.db = Connection::open_in_memory().unwrap();
        std::fs::remove_dir_all(dir).unwrap();
        cache.db.execute_batch(SCHEMA).unwrap();
        cache.call("resize", &json!([100])).unwrap();
        cache
    }
    #[test]
    fn delta_preserves_tail_and_rejects_stale_boundary() {
        let mut c = fixture();
        c.call(
            "saveList",
            &json!(["a","INBOX",{"validity":"v","total":2,"messages":[{"uid":1},{"uid":4}]}]),
        )
        .unwrap();
        for uid in [7, 9] {
            c.call("saveList",&json!(["a","INBOX",{"validity":"v","incremental":true,"afterUid":4,"previousTotal":2,"total":3,"messages":[{"uid":uid}]}])).unwrap();
        }
        assert_eq!(
            c.call("snapshot", &json!(["a", "INBOX", 10, 0])).unwrap()["list"]["messages"],
            json!([{"uid":7},{"uid":4},{"uid":1}])
        );
    }
    #[test]
    fn old_snapshot_and_incremental_pages() {
        let mut c = fixture();
        let f = digest(json!("收件箱"));
        c.put("a",&f,"list","",&json!({"validity":"v","total":3,"messages":[{"uid":2},{"uid":3,"subject":"private-subject"}]})).unwrap();
        let snap = json!(["a", "收件箱", 10, 0]);
        assert_eq!(
            c.call("snapshot", &snap).unwrap()["list"]["messages"][0]["uid"],
            3
        );
        c.call(
            "saveList",
            &json!(["a","收件箱",{"validity":"v","total":3,"messages":[{"uid":1}]},2]),
        )
        .unwrap();
        c.call(
            "saveList",
            &json!(["a","收件箱",{"validity":"v","previews":[{"uid":2,"snippet":"preview"}]}]),
        )
        .unwrap();
        let page = c.call("snapshot", &json!(["a", "收件箱", 1, 2])).unwrap();
        assert_eq!(
            page["list"]["messages"],
            json!([{"uid":2,"snippet":"preview","previewLoaded":true},{"uid":1}])
        );
        c.call("change", &json!(["a","收件箱",null,{"seen":true}]))
            .unwrap();
        assert_eq!(
            c.call("snapshot", &snap).unwrap()["list"]["messages"][2]["seen"],
            true
        );
        assert_eq!(
            c.db.query_row(
                "SELECT count(*) FROM entries WHERE payload LIKE '%private-subject%'",
                [],
                |r| r.get::<_, u64>(0)
            )
            .unwrap(),
            0
        );
        assert!(c.call("saveList",&json!(["a","收件箱",{"validity":"v","total":1,"messages":[{"uid":99,"unchanged":true}]}])).is_err());
        assert_eq!(c.call("snapshot", &snap).unwrap()["list"]["total"], 3);
        c.call(
            "saveList",
            &json!(["a","收件箱",{"validity":"new","total":1,"messages":[{"uid":2}]}]),
        )
        .unwrap();
        assert_eq!(
            c.call("snapshot", &snap).unwrap()["list"]["messages"],
            json!([{"uid":2}])
        );
    }
    #[test]
    fn body_boundaries_eviction_and_clear() {
        let mut c = fixture();
        for id in ["a", "b"] {
            c.call(
                "saveList",
                &json!([id,"INBOX",{"validity":"x","total":1,"messages":[{"uid":1}]}]),
            )
            .unwrap();
            for remote in [true, false] {
                c.call("body", &json!([id,"INBOX","x",1,remote,{"text":id}]))
                    .unwrap();
            }
        }
        let body = json!(["b", "INBOX", "x", 1, false]);
        assert!(c
            .call("body", &json!(["a", "INBOX", "y", 1, false]))
            .unwrap()
            .is_null());
        c.call("change", &json!(["a", "INBOX", [1]])).unwrap();
        for remote in [true, false] {
            assert!(c
                .call("body", &json!(["a", "INBOX", "x", 1, remote]))
                .unwrap()
                .is_null());
        }
        assert_eq!(c.call("body", &body).unwrap()["text"], "b");
        c.call("clearBodies", &json!([])).unwrap();
        assert!(c.call("body", &body).unwrap().is_null());
        assert!(c.bytes().unwrap() > 0);
        c.limit = 1;
        c.trim().unwrap();
        assert_eq!(c.bytes().unwrap(), 0);
        c.call("resize", &json!([0])).unwrap();
        c.call("folders", &json!(["a",[{"path":"INBOX"}]])).unwrap();
        assert_eq!(c.bytes().unwrap(), 0);
    }
}
