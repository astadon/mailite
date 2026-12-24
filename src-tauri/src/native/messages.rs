use super::api::{get, reply, string, Params};
use super::*;
use base64::{engine::general_purpose::STANDARD_NO_PAD as b64, Engine};
use imap::types::{Fetch, Flag};
use imap_proto::{BodyStructure as B, NameAttribute as N};
fn encode(name: &str) -> String {
    let mut out = String::new();
    let mut buf = Vec::new();
    for c in name.chars().chain(['\0']) {
        if !c.is_ascii() {
            for n in c.encode_utf16(&mut [0; 2]) {
                buf.extend(n.to_be_bytes())
            }
            continue;
        }
        if !buf.is_empty() {
            out.push('&');
            out.push_str(&b64.encode(&buf).replace('/', ","));
            out.push('-');
            buf.clear()
        }
        if c != '\0' {
            out.push(c);
            if c == '&' {
                out.push('-')
            }
        }
    }
    out
}
fn decode(name: &str) -> String {
    let mut out = String::new();
    let mut rest = name;
    while let Some((prefix, tail)) = rest.split_once('&') {
        let Some((raw, next)) = tail.split_once('-') else {
            break;
        };
        out.push_str(prefix);
        rest = next;
        if raw.is_empty() {
            out.push('&');
            continue;
        }
        let Ok(bytes) = b64.decode(raw.replace(',', "/")) else {
            return name.into();
        };
        out.push_str(&String::from_utf16_lossy(
            &bytes
                .chunks_exact(2)
                .map(|v| u16::from_be_bytes([v[0], v[1]]))
                .collect::<Vec<_>>(),
        ));
    }
    out.push_str(rest);
    out
}
pub(super) fn err(e: imap::Error) -> String {
    if matches!(
        e,
        imap::Error::Io(_) | imap::Error::ConnectionLost | imap::Error::Bye(_)
    ) {
        return pool::LOST.into();
    }
    "IMAP 操作失败，请检查网络、授权码或文件夹权限。".into()
}
fn folders<T: std::io::Read + std::io::Write>(
    c: &mut imap::Session<T>,
    only: bool,
    status: bool,
) -> Result<Vec<Value>> {
    let mut names = vec![];
    if only {
        names.push(("INBOX".to_owned(), "INBOX".to_owned(), Some("Inbox".into())))
    } else {
        for n in c.list(Some(""), Some("*")).map_err(err)?.iter() {
            if n.attributes().contains(&N::NoSelect) {
                continue;
            }
            let path = decode(n.name());
            let name = path
                .rsplit(n.delimiter().unwrap_or("/"))
                .next()
                .unwrap_or(&path)
                .to_owned();
            let special = n
                .attributes()
                .iter()
                .find_map(|x| match x {
                    N::Trash | N::Sent | N::Drafts | N::Junk | N::Archive | N::Flagged | N::All => {
                        Some(format!("{x:?}"))
                    }
                    _ => None,
                })
                .or_else(|| match name.to_ascii_lowercase().as_str() {
                    "inbox" => Some("Inbox".into()),
                    "trash" | "deleted items" | "已删除" | "废纸篓" => Some("Trash".into()),
                    "sent" | "已发送" => Some("Sent".into()),
                    "草稿箱" => Some("Drafts".into()),
                    "垃圾邮件" => Some("Junk".into()),
                    _ => None,
                });
            names.push((path, name, special));
        }
    }
    let mut out = vec![];
    for (path, name, special) in names {
        let mut row =
            json!({"path":path,"name":name,"specialUse":special.map(|x|format!("\\{x}"))});
        if status {
            match c.status(encode(&path), "(MESSAGES UNSEEN)") {
                Ok(m) => {
                    row["messages"] = json!(m.exists);
                    row["unread"] = json!(m.unseen.unwrap_or_default())
                }
                Err(e) if only => return Err(err(e)),
                _ => {}
            }
        }
        out.push(row)
    }
    out.sort_by_key(|x| x["specialUse"] != "\\Inbox");
    Ok(out)
}
#[derive(Clone, Default)]
pub(super) struct Directory {
    rows: Vec<Value>,
    checked: HashMap<String, std::time::Instant>,
    revision: u64,
}

impl Directory {
    fn merge(&mut self, rows: Vec<Value>, force: bool) {
        let old: HashMap<_, _> = self.rows.iter().map(|r| (string(&r["path"]), r)).collect();
        self.rows = rows
            .into_iter()
            .map(|mut row| {
                if let Some(prev) = old.get(string(&row["path"])) {
                    for key in ["unread", "messages"] {
                        if row[key].is_null() && prev[key].is_number() {
                            row[key] = prev[key].clone();
                        }
                    }
                }
                row
            })
            .collect();
        self.checked
            .retain(|_, time| !force && time.elapsed() < Duration::from_secs(120));
        self.revision += 1;
    }

    fn missing(&self) -> impl Iterator<Item = usize> + '_ {
        self.rows.iter().enumerate().filter_map(|(i, r)| {
            let path = string(&r["path"]);
            (!path.eq_ignore_ascii_case("INBOX") && !self.checked.contains_key(path)).then_some(i)
        })
    }
}

// Never hold the directory lock over an IMAP round trip. Each background
// request covers a bounded group and can be abandoned when switching accounts.
fn progressive<T: std::io::Read + std::io::Write>(
    s: &Service,
    c: &mut imap::Session<T>,
    id: &str,
    p: &Params,
    generation: u64,
) -> Result<Response> {
    let mut dir = s
        .directories
        .lock()
        .unwrap()
        .get(id)
        .cloned()
        .unwrap_or_default();
    let revision = dir.revision;
    let detail = p.contains_key("revision");
    if detail {
        if revision == 0 || get(p, "revision").parse::<u64>().ok() != Some(revision) {
            return Ok(reply(json!({"folders":[]})));
        }
        for i in dir.missing().take(5).collect::<Vec<_>>() {
            let row = &mut dir.rows[i];
            let path = string(&row["path"]).to_owned();
            match c.status(encode(&path), "(MESSAGES UNSEEN)") {
                Ok(m) => {
                    row["messages"] = json!(m.exists);
                    row["unread"] = json!(m.unseen.unwrap_or_default());
                }
                Err(imap::Error::No(_) | imap::Error::Bad(_)) => {}
                Err(e) => return Err(err(e)),
            }
            dir.checked.insert(path, std::time::Instant::now());
        }
    } else {
        let mut rows = folders(c, false, false)?;
        let inbox = folders(c, true, true)?.remove(0);
        if let Some(row) = rows
            .iter_mut()
            .find(|r| string(&r["path"]).eq_ignore_ascii_case("INBOX"))
        {
            row["messages"] = inbox["messages"].clone();
            row["unread"] = inbox["unread"].clone();
        } else {
            rows.insert(0, inbox);
        }
        dir.merge(rows, get(p, "force") == "1");
    }
    let more = dir.missing().next().is_some();
    let mut dirs = s.directories.lock().unwrap();
    let current = generation == s.generation.load(Ordering::Acquire)
        && dirs.get(id).map_or(0, |d| d.revision) == revision;
    if current {
        dirs.insert(id.into(), dir.clone());
        drop(dirs);
        if !more || !detail {
            let _ = s.db("folders", json!([id, dir.rows]));
        }
    }
    Ok(reply(
        json!({"folders":dir.rows, "revision":dir.revision, "more":more && current}),
    ))
}

fn search(p: &Params) -> Result<String> {
    let mut terms = vec![];
    for k in ["search", "from", "to", "subject"] {
        let x = get(p, k).trim();
        if x.is_empty() {
            continue;
        }
        if x.contains(['\r', '\n', '\0']) || x.len() > 1024 {
            return Err("搜索内容不合法".into());
        }
        let q = format!("\"{}\"", x.replace('\\', "\\\\").replace('"', "\\\""));
        terms.push(if k == "search" {
            format!("OR SUBJECT {q} OR FROM {q} TO {q}")
        } else {
            format!("{} {q}", k.to_uppercase())
        })
    }
    for (k, term) in [("since", "SINCE"), ("until", "BEFORE")] {
        if let Some(x) = p.get(k) {
            let mut date =
                chrono::NaiveDate::parse_from_str(x, "%Y-%m-%d").map_err(|_| "日期无效")?;
            if k == "until" {
                date = date.succ_opt().ok_or("日期无效")?
            }
            terms.push(format!("{} {}", term, date.format("%d-%b-%Y")))
        }
    }
    if get(p, "unreadOnly") == "1" {
        terms.push("UNSEEN".into())
    }
    if get(p, "flaggedOnly") == "1" {
        terms.push("FLAGGED".into())
    }
    let q = terms.join(" ");
    Ok(if q.is_ascii() {
        q
    } else {
        format!("CHARSET UTF-8 {q}")
    })
}
fn attachment(b: &B) -> bool {
    match b {
        B::Multipart { bodies, .. } => bodies.iter().any(attachment),
        B::Message { .. } => true,
        B::Basic { common, .. } | B::Text { common, .. } => {
            common
                .disposition
                .as_ref()
                .is_some_and(|d| d.ty.eq_ignore_ascii_case("attachment"))
                || common.ty.ty.eq_ignore_ascii_case("application")
        }
    }
}
pub(super) fn metadata(f: &Fetch, mut m: Value) -> Value {
    m["uid"] = json!(f.uid);
    m["seen"] = json!(f.flags().contains(&Flag::Seen));
    m["flagged"] = json!(f.flags().contains(&Flag::Flagged));
    m["from"] = if m["from"]["value"][0].is_object() {
        m["from"]["value"][0].clone()
    } else {
        json!({"address":"","name":""})
    };
    for k in ["to", "cc"] {
        m[k] = m[k]["value"].clone()
    }
    if m["subject"].is_null() {
        m["subject"] = json!("")
    }
    if let Some(date) = f.internal_date() {
        m["date"] = json!(date.to_rfc3339())
    }
    m
}
fn list<T: std::io::Read + std::io::Write>(
    c: &mut imap::Session<T>,
    p: &Params,
    validity: &str,
    count: u32,
) -> Result<Value> {
    let page = get(p, "page").parse::<usize>().unwrap_or(1).max(1);
    let size = get(p, "pageSize")
        .parse::<usize>()
        .unwrap_or(20)
        .clamp(1, 50);
    let before = get(p, "beforeUid").parse::<u32>().unwrap_or_default();
    let oldest = get(p, "oldest") == "1";
    let previews = get(p, "previews");
    let q = search(p)?;
    let mut total = count as usize;
    let mut more = false;
    let mut uid = true;
    // Verify the UID range before downloading headers. A simultaneous expunge
    // can hide arrivals in the difference between the two EXISTS counts.
    let after = get(p, "afterUid").parse::<u32>().unwrap_or_default();
    let previous = get(p, "previousTotal").parse::<u32>().unwrap_or_default();
    let delta = p.contains_key("afterUid");
    let set = if delta {
        if after == 0
            || after == u32::MAX
            || validity.is_empty()
            || get(p, "validity") != validity
            || !(1..=50).contains(&count.saturating_sub(previous))
            || previous == 0
            || before != 0
            || oldest
            || !q.is_empty()
            || !previews.is_empty()
            || page != 1
        {
            return Ok(json!({"incremental":false}));
        }
        let ids = c.uid_search(format!("UID {}:*", after + 1)).map_err(err)?;
        if ids.len() != (count - previous) as usize || ids.iter().any(|uid| *uid <= after) {
            return Ok(json!({"incremental":false}));
        }
        ids.iter().map(u32::to_string).collect::<Vec<_>>().join(",")
    } else if !previews.is_empty() {
        if get(p, "validity") != validity {
            return Ok(json!({"previews":[]}));
        }
        previews
            .split(',')
            .take(50)
            .map(valid_uid)
            .collect::<Result<Vec<_>>>()?
            .join(",")
    } else if q.is_empty() && before == 0 {
        uid = false;
        let offset = (page - 1).saturating_mul(size);
        if offset >= total {
            String::new()
        } else {
            more = offset + size < total;
            if oldest {
                format!("{}:{}", offset + 1, (offset + size).min(total))
            } else {
                let end = total - offset;
                format!("{}:{}", end.saturating_sub(size) + 1, end)
            }
        }
    } else {
        let mut ids = c
            .uid_search(if q.is_empty() { "ALL" } else { &q })
            .map_err(err)?
            .into_iter()
            .collect::<Vec<_>>();
        total = ids.len();
        ids.sort_unstable();
        if !oldest {
            ids.reverse()
        }
        if before != 0 {
            ids.retain(|u| if oldest { *u > before } else { *u < before })
        }
        let offset = if before != 0 {
            0
        } else {
            (page - 1).saturating_mul(size)
        };
        more = ids.len().saturating_sub(offset) > size;
        ids.into_iter()
            .skip(offset)
            .take(size)
            .map(|u| u.to_string())
            .collect::<Vec<_>>()
            .join(",")
    };
    let mut rows = vec![];
    if !set.is_empty() {
        let query = if delta && get(p, "deferStructure") == "1" {
            "(UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[HEADER])"
        } else if delta || (get(p, "headersOnly") == "1" && previews.is_empty()) {
            "(UID FLAGS INTERNALDATE RFC822.SIZE BODYSTRUCTURE BODY.PEEK[HEADER])"
        } else {
            "(UID FLAGS INTERNALDATE RFC822.SIZE BODYSTRUCTURE BODY.PEEK[HEADER] BODY.PEEK[]<0.8192>)"
        };
        let result = if uid {
            c.uid_fetch(set, query)
        } else {
            c.fetch(set, query)
        }
        .map_err(err)?;
        for f in result.iter() {
            if f.uid.is_none() || f.header().is_none() {
                continue;
            }
            let Some(mut m) = mime::parse(f.header().unwrap(), None) else {
                continue;
            };
            let snippet = f
                .body()
                .and_then(|raw| mail_parser::MessageParser::default().parse(raw))
                .and_then(|msg| {
                    msg.body_text(0).map(|v| {
                        v.split_whitespace()
                            .collect::<Vec<_>>()
                            .join(" ")
                            .chars()
                            .take(180)
                            .collect::<String>()
                    })
                })
                .unwrap_or_default();
            if !previews.is_empty() {
                rows.push(json!({"uid":f.uid,"snippet":snippet,"hasAttachments":f.bodystructure().is_some_and(attachment)}));
                continue;
            }
            m = metadata(f, m);
            for k in ["html", "attachments", "text", "cc"] {
                m.as_object_mut().unwrap().remove(k);
            }
            m["snippet"] = json!(snippet);
            m["previewLoaded"] = json!(f.body().is_some());
            m["size"] = json!(f.size);
            m["hasAttachments"] = json!(f.bodystructure().is_some_and(attachment));
            rows.push(m);
        }
    }
    if !previews.is_empty() {
        return Ok(json!({"previews":rows,"validity":validity}));
    }
    rows.sort_by_key(|m| m["uid"].as_u64());
    if !oldest {
        rows.reverse()
    }
    if delta {
        if rows.len() != (count - previous) as usize
            || rows
                .iter()
                .any(|row| row["uid"].as_u64().unwrap_or(0) <= after as u64)
            || rows.windows(2).any(|pair| pair[0]["uid"] == pair[1]["uid"])
        {
            return Ok(json!({"incremental":false}));
        }
        return Ok(
            json!({"incremental":true,"afterUid":after,"previousTotal":previous,"messages":rows,
            "total":total,"page":1,"pageSize":size,"validity":validity}),
        );
    }
    let next = rows.last().map(|m| m["uid"].clone());
    Ok(
        json!({"messages":rows,"page":page,"pageSize":size,"total":total,"hasMore":more,"validity":validity,"nextBeforeUid":next}),
    )
}
fn valid_uid(s: &str) -> Result<String> {
    s.parse::<u32>()
        .ok()
        .filter(|x| *x > 0)
        .map(|x| x.to_string())
        .ok_or("邮件编号无效".into())
}
fn download(name: &str, bytes: Vec<u8>) -> Result<Response> {
    let name = name.replace(['\\', '/', '\n', '\r', '\0'], "_");
    let encoded = percent_encoding::utf8_percent_encode(&name, percent_encoding::NON_ALPHANUMERIC);
    Ok((
        [
            ("content-type", "application/octet-stream".to_owned()),
            (
                "content-disposition",
                format!("attachment; filename*=UTF-8''{encoded}"),
            ),
        ],
        bytes,
    )
        .into_response())
}
pub fn execute<T: std::io::Read + std::io::Write>(
    s: &Service,
    c: &mut imap::Session<T>,
    id: &str,
    path: &[&str],
    p: &Params,
    v: &Value,
    generation: u64,
    selected: &mut Option<(String, imap::types::Mailbox)>,
    skipped: &mut bool,
) -> Result<Response> {
    let current = || s.generation.load(Ordering::Acquire) == generation;
    if path == ["folders"] {
        let only = get(p, "inboxOnly") == "1";
        if !only && get(p, "progressive") == "1" {
            return progressive(s, c, id, p, generation);
        }
        let rows = folders(c, only, true)?;
        if !only && current() {
            let _ = s.db("folders", json!([id, rows]));
        }
        return Ok(reply(json!({"folders":rows})));
    }
    let folder = v["folder"]
        .as_str()
        .or_else(|| p.get("folder").map(String::as_str))
        .unwrap_or("INBOX");
    if folder.is_empty() || folder.chars().any(char::is_control) {
        return Err("文件夹无效".into());
    }
    let supplied = v["validity"].as_u64().map(|v| v.to_string());
    let expected = supplied
        .as_deref()
        .or_else(|| v["validity"].as_str())
        .unwrap_or(get(p, "validity"));
    *skipped = pool::reusable(path, p, folder, expected, selected);
    let mailbox = if *skipped {
        selected.as_ref().unwrap().1.clone()
    } else {
        let m = c.select(encode(folder)).map_err(err)?;
        *selected = Some((folder.into(), m.clone()));
        m
    };
    let validity = mailbox
        .uid_validity
        .map(|v| v.to_string())
        .unwrap_or_default();
    if !expected.is_empty()
        && expected != validity
        && (path.len() > 1 || p.contains_key("beforeUid"))
    {
        return Ok(error(StatusCode::CONFLICT, "文件夹已变化，请刷新后重试。"));
    }
    if path == ["messages"] {
        let r = list(c, p, &validity, mailbox.exists)?;
        let before = get(p, "beforeUid").parse::<u32>().unwrap_or_default();
        if current()
            && search(p)?.is_empty()
            && get(p, "oldest") != "1"
            && (before > 0 || r["page"] == 1 || r["previews"].is_array())
        {
            let _ = s.db("saveList", json!([id, folder, r, before]));
        }
        return Ok(reply(r));
    }
    if path == ["folders", "read"] {
        if mailbox.exists > 0 {
            c.store("1:*", "+FLAGS.SILENT (\\Seen)").map_err(err)?;
        }
        s.generation.fetch_add(1, Ordering::SeqCst);
        if let Some(dir) = s.directories.lock().unwrap().get_mut(id) {
            // Inbox STATUS is always live. Retain unaffected label counts.
            dir.checked.remove(folder);
            if let Some(target) = v["target"].as_str() {
                dir.checked.remove(target);
            }
            if path.last() == Some(&"delete") {
                dir.checked.clear();
            }
        }
        let _ = s.db("change", json!([id,folder,null,{"seen":true}]));
        return Ok(reply(json!({"ok":true,"folder":folder})));
    }
    if matches!(path.get(2), Some(&"move" | &"delete" | &"flags")) {
        let ids = if path[1] == "batch" {
            v["uids"]
                .as_array()
                .filter(|x| !x.is_empty() && x.len() <= 1000)
                .ok_or("请选择邮件")?
                .iter()
                .map(|u| valid_uid(&u.to_string()))
                .collect::<Result<Vec<_>>>()?
        } else {
            vec![valid_uid(path[1])?]
        };
        let set = ids.join(",");
        let ids = ids
            .iter()
            .map(|u| u.parse::<u32>().unwrap())
            .collect::<Vec<_>>();
        let mut result = json!({"uid":ids[0],"count":ids.len(),"updated":ids.len()});
        if path[2] == "flags" {
            let mut confirmed = None;
            for (key, flag) in [("seen", "Seen"), ("flagged", "Flagged")] {
                if let Some(add) = v[key].as_bool() {
                    let sign = if add { "+" } else { "-" };
                    let mode = if ids.len() == 1 {
                        "FLAGS"
                    } else {
                        "FLAGS.SILENT"
                    };
                    let response = c
                        .uid_store(&set, format!("{sign}{mode} (\\{flag})"))
                        .map_err(err)?;
                    confirmed = response.iter().find(|f| f.uid == Some(ids[0])).map(|f| {
                        (
                            f.flags().contains(&Flag::Seen),
                            f.flags().contains(&Flag::Flagged),
                        )
                    });
                    result[key] = json!(add)
                }
            }
            if ids.len() == 1 {
                let (seen, flagged) = match confirmed {
                    Some(flags) => flags,
                    None => {
                        let flags = c.uid_fetch(&set, "(UID FLAGS)").map_err(err)?;
                        let f = flags
                            .iter()
                            .find(|x| x.uid == Some(ids[0]))
                            .ok_or("邮件已不存在")?;
                        (
                            f.flags().contains(&Flag::Seen),
                            f.flags().contains(&Flag::Flagged),
                        )
                    }
                };
                result["seen"] = json!(seen);
                result["flagged"] = json!(flagged);
            }
        } else {
            let caps = c.capabilities().map_err(err)?;
            let mut target = string(&v["target"]).to_owned();
            if path[2] == "delete" {
                result["deleted"] = json!(true);
                if v["permanent"] == true {
                    if !caps.has_str("UIDPLUS") {
                        return Err("服务器不支持安全的单封永久删除。".into());
                    }
                    c.uid_store(&set, "+FLAGS.SILENT (\\Deleted)")
                        .map_err(err)?;
                    c.uid_expunge(&set).map_err(err)?;
                    target.clear();
                } else {
                    target = folders(c, false, false)?
                        .iter()
                        .find(|f| f["specialUse"] == "\\Trash")
                        .and_then(|f| f["path"].as_str())
                        .ok_or("找不到废件箱，未删除邮件。")?
                        .into();
                    result["trash"] = json!(target);
                }
            } else if target.is_empty() {
                return Err("请选择目标文件夹。".into());
            }
            if !target.is_empty() {
                if target == folder || target.chars().any(char::is_control) {
                    return Err("目标文件夹无效".into());
                }
                if caps.has_str("MOVE") {
                    c.uid_mv(&set, encode(&target)).map_err(err)?;
                } else if caps.has_str("UIDPLUS") {
                    c.uid_copy(&set, encode(&target)).map_err(err)?;
                    c.uid_store(&set, "+FLAGS.SILENT (\\Deleted)")
                        .map_err(|_| "已复制，原邮件未移除，请刷新。")?;
                    c.uid_expunge(&set)
                        .map_err(|_| "已复制，原邮件清理未完成，请刷新。")?;
                } else {
                    return Err("服务器不支持安全移动。".into());
                }
                result["folder"] = json!(target);
                result["moved"] = json!(true);
            }
        }
        s.generation.fetch_add(1, Ordering::SeqCst);
        if let Some(dir) = s.directories.lock().unwrap().get_mut(id) {
            // Inbox STATUS is always live. Retain unaffected label counts.
            dir.checked.remove(folder);
            if let Some(target) = v["target"].as_str() {
                dir.checked.remove(target);
            }
            if path.last() == Some(&"delete") {
                dir.checked.clear();
            }
        }
        let patch = if path[2] == "flags" {
            result.clone()
        } else {
            Value::Null
        };
        let _ = s.db("change", json!([id, folder, ids, patch]));
        return Ok(reply(result));
    }
    let uid = valid_uid(path[1])?.parse::<u32>().unwrap();
    if get(p, "prefetch") == "1" {
        let info = c
            .uid_fetch(uid.to_string(), "(UID RFC822.SIZE)")
            .map_err(err)?;
        if !info
            .iter()
            .any(|f| f.uid == Some(uid) && f.size.is_some_and(|n| n > 0 && n <= 524288))
        {
            return Ok(error(StatusCode::PAYLOAD_TOO_LARGE, "大邮件按需读取。"));
        }
    }
    let request = if path.len() == 4 && p.contains_key("part") {
        Some((
            path[3].parse::<usize>().map_err(|_| "附件编号错误")?,
            get(p, "part"),
        ))
    } else {
        None
    };
    let partial = if request.is_some() || (path.len() == 2 && get(p, "compact") != "1") {
        parts::fetch(c, uid, request)?
    } else {
        None
    };
    let mut m = if let Some(m) = partial {
        if request.is_some() {
            use base64::{engine::general_purpose::STANDARD, Engine};
            return download(
                m["filename"].as_str().unwrap_or("attachment"),
                STANDARD
                    .decode(string(&m["base64"]))
                    .map_err(|_| "附件解码失败")?,
            );
        }
        m
    } else {
        let rows = c
            .uid_fetch(uid.to_string(), "(UID FLAGS INTERNALDATE BODY.PEEK[])")
            .map_err(err)?;
        let row = rows
            .iter()
            .find(|f| f.uid == Some(uid))
            .ok_or("邮件不存在。")?;
        let raw = row.body().ok_or("服务器未返回邮件内容")?;
        if path.get(2) == Some(&"raw") {
            return download(&format!("{uid}.eml"), raw.to_vec());
        }
        if path.len() == 4 {
            use base64::{engine::general_purpose::STANDARD, Engine};
            let i = path[3].parse::<usize>().map_err(|_| "附件编号错误")?;
            let m = mime::parse(raw, Some(i)).ok_or("解析附件失败")?;
            let file = &m["attachments"][i];
            let data = STANDARD
                .decode(file["base64"].as_str().ok_or("附件不存在")?)
                .map_err(|_| "附件损坏")?;
            return download(file["filename"].as_str().unwrap_or("attachment"), data);
        }
        metadata(row, mime::parse(raw, None).ok_or("无法解析邮件")?)
    };
    m["folder"] = json!(folder);
    let remote = get(p, "allowRemoteImages") == "1";
    mime::clean(&mut m, remote);
    if get(p, "peek") != "1" && get(p, "prefetch") != "1" && m["seen"] == false {
        c.uid_store(uid.to_string(), "+FLAGS.SILENT (\\Seen)")
            .map_err(err)?;
        m["seen"] = json!(true);
        if current() {
            let _ = s.db("change", json!([id,folder,[uid],{"seen":true}]));
        }
    }
    let enabled = s.store.lock().unwrap().preferences()["settings"]["bodyCache"] != 0;
    if enabled && current() && !validity.is_empty() {
        let _ = s.db("body", json!([id, folder, validity, uid, remote, m]));
    }
    Ok(reply(m))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::net::{TcpListener, TcpStream};
    #[test]
    fn mailbox_and_search() {
        for name in ["邮件&工作/已发送", "INBOX", "[Gmail]/所有邮件", "📨"] {
            assert_eq!(decode(&encode(name)), name)
        }
        let p = Params::from([
            ("from".into(), "张三".into()),
            ("until".into(), "2024-02-29".into()),
        ]);
        assert_eq!(
            search(&p).unwrap(),
            "CHARSET UTF-8 FROM \"张三\" BEFORE 01-Mar-2024"
        );
        assert!(search(&Params::from([("to".into(), "a\r\nb".into())])).is_err());
        assert!(valid_uid("1:*").is_err());
    }
    #[test]
    fn status_cache_is_bounded_and_inbox_is_always_fresh() {
        let mut dir = Directory::default();
        dir.merge(
            vec![
                json!({"path":"INBOX","unread":3}),
                json!({"path":"A","unread":4}),
            ],
            false,
        );
        dir.checked.insert("A".into(), std::time::Instant::now());
        let rows = vec![
            json!({"path":"INBOX","unread":1}),
            json!({"path":"A"}),
            json!({"path":"B"}),
        ];
        dir.merge(rows.clone(), false);
        assert_eq!(dir.rows[0]["unread"], 1);
        assert_eq!(dir.rows[1]["unread"], 4);
        assert_eq!(dir.missing().collect::<Vec<_>>(), vec![2]);
        dir.merge(rows, true);
        assert_eq!(dir.missing().collect::<Vec<_>>(), vec![1, 2]);
    }
    #[test]
    fn loopback_imap() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let thread = std::thread::spawn(move || {
            let mut r = BufReader::new(listener.accept().unwrap().0);
            r.get_mut()
                .set_read_timeout(Some(Duration::from_secs(4)))
                .unwrap();
            r.get_mut().write_all(b"* OK ready\r\n").unwrap();
            for command in [
                "LOGIN",
                "STATUS",
                "SELECT",
                "FETCH",
                "UID SEARCH",
                "UID FETCH",
                "UID SEARCH",
                "UID FETCH",
            ] {
                let mut line = String::new();
                r.read_line(&mut line).unwrap();
                let (tag, request) = line.split_once(' ').unwrap();
                assert!(request.starts_with(command), "{request}");
                let response = match command {
                    "STATUS" => "* STATUS INBOX (MESSAGES 2 UNSEEN 1)\r\n".into(),
                    "SELECT" => "* 2 EXISTS\r\n* OK [UIDVALIDITY 77] valid\r\n".into(),
                    "UID SEARCH" if request.contains("UID 9:*") => "* SEARCH 9\r\n".into(),
                    "UID SEARCH" => "* SEARCH 8 9 10\r\n".into(),
                    "FETCH" | "UID FETCH" => {
                        let (seq, uid) = if command == "FETCH" {
                            assert!(request.starts_with("FETCH 2:2 "));
                            (2, 9)
                        } else if request.starts_with("UID FETCH 9 ") {
                            assert!(!request.contains("BODY.PEEK[]"));
                            assert!(!request.contains("BODYSTRUCTURE"));
                            (2, 9)
                        } else {
                            assert!(request.starts_with("UID FETCH 8 "));
                            (1, 8)
                        };
                        let hdr = "From: Sender <a@example.com>\r\nSubject: Hello\r\n\r\n";
                        let body = format!("{hdr}test snippet");
                        format!("* {seq} FETCH (UID {uid} FLAGS (\\Flagged) RFC822.SIZE 80 BODY[HEADER] {{{}}}\r\n{hdr} BODY[]<0> {{{}}}\r\n{body})\r\n",hdr.len(),body.len())
                    }
                    _ => String::new(),
                };
                write!(r.get_mut(), "{response}{tag} OK complete\r\n").unwrap();
            }
        });
        let stream = TcpStream::connect(addr).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(4)))
            .unwrap();
        let mut client = imap::Client::new(stream);
        client.read_greeting().unwrap();
        let mut c = client.login("fake", "fixture").unwrap();
        assert_eq!(folders(&mut c, true, true).unwrap()[0]["unread"], 1);
        let mailbox = c.select("INBOX").unwrap();
        assert_eq!(mailbox.uid_validity, Some(77));
        let selected = Some(("INBOX".into(), mailbox));
        let flags = ["messages", "9", "flags"];
        assert!(pool::reusable(
            &flags,
            &Params::new(),
            "INBOX",
            "77",
            &selected
        ));
        assert!(!pool::reusable(
            &flags,
            &Params::new(),
            "INBOX",
            "78",
            &selected
        ));
        assert!(!pool::reusable(
            &flags,
            &Params::new(),
            "other",
            "77",
            &selected
        ));
        assert!(!pool::reusable(
            &["messages"],
            &Params::new(),
            "INBOX",
            "77",
            &selected
        ));
        let mut p = Params::from([("pageSize".into(), "1".into())]);
        let page = list(&mut c, &p, "77", 2).unwrap();
        assert_eq!(page["messages"][0]["uid"], 9);
        assert_eq!(page["messages"][0]["subject"], "Hello");
        assert_eq!(page["messages"][0]["snippet"], "test snippet");
        assert_eq!(page["messages"][0]["flagged"], true);
        p.insert("beforeUid".into(), "9".into());
        assert_eq!(list(&mut c, &p, "77", 3).unwrap()["messages"][0]["uid"], 8);
        p.remove("beforeUid");
        p.insert("deferStructure".into(), "1".into());
        p.insert("afterUid".into(), "8".into());
        p.insert("previousTotal".into(), "1".into());
        p.insert("validity".into(), "77".into());
        assert_eq!(list(&mut c, &p, "78", 2).unwrap()["incremental"], false);
        assert_eq!(list(&mut c, &p, "77", 52).unwrap()["incremental"], false);
        let delta = list(&mut c, &p, "77", 2).unwrap();
        assert_eq!(delta["incremental"], true);
        assert_eq!(delta["messages"][0]["uid"], 9);
        thread.join().unwrap();
    }
}
