use super::*;
use crate::native_mail::{provider_email_matches, provider_preset};
use axum::extract::{FromRequest, Multipart};
use axum::response::IntoResponse;
pub type Params = HashMap<String, String>;
pub type Files = Vec<(String, String, Vec<u8>)>;
pub fn string(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
pub fn get<'a>(p: &'a Params, k: &str) -> &'a str {
    p.get(k).map(String::as_str).unwrap_or_default()
}
fn retire_connections(conns: Vec<pool::Connection>) {
    if conns.is_empty() {
        return;
    }
    std::thread::spawn(move || {
        for mut conn in conns {
            let _ = conn.session.logout();
        }
    });
}

impl Service {
    pub(super) fn db(&self, op: &str, args: Value) -> Result<Value> {
        self.cache
            .lock()
            .map_err(|_| "缓存不可用")?
            .as_mut()
            .ok_or("缓存不可用")?
            .call(op, &args)
            .map_err(|_| "操作缓存失败".into())
    }
    fn reset(&self) {
        self.network.fetch_add(1, Ordering::SeqCst);
        self.generation.fetch_add(1, Ordering::SeqCst);
        transport::clear_proxy_cache();
        inbox::interrupt(self);
        let evicted: Vec<_> = self
            .pool
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .drain()
            .map(|(_, conn)| conn)
            .collect();
        retire_connections(evicted);
        self.directories
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        *self.stats.lock().unwrap_or_else(|e| e.into_inner()) = json!({});
    }
    fn invalidate(&self, id: &str) -> Result<()> {
        self.generation.fetch_add(1, Ordering::SeqCst);
        self.db("clear", json!([id]))?;
        Ok(())
    }
}
async fn payload(req: Request) -> Result<(Value, Files)> {
    if header(req.headers(), "content-type").starts_with("multipart/form-data") {
        if !req.uri().path().ends_with("/send") {
            return Err("不支持附件".into());
        }
        let mut form = Multipart::from_request(req, &())
            .await
            .map_err(|_| "无法解析附件")?;
        let mut v = Value::Null;
        let mut files = Vec::new();
        let mut size = 0;
        while let Some(field) = form.next_field().await.map_err(|_| "附件过大或损坏")? {
            match field.name() {
                Some("message") if v.is_null() => {
                    v = serde_json::from_slice(&field.bytes().await.map_err(|_| "邮件数据错误")?)
                        .map_err(|_| "邮件格式错误")?;
                }
                Some("attachment") => {
                    let name = field.file_name().unwrap_or("attachment").to_owned();
                    let ty = field
                        .content_type()
                        .unwrap_or("application/octet-stream")
                        .to_owned();
                    let bytes = field.bytes().await.map_err(|_| "附件错误")?;
                    size += bytes.len();
                    if size > 10 * 1024 * 1024 || files.len() >= 50 {
                        return Err("附件过多或超过 10 MiB".into());
                    }
                    files.push((name, ty, bytes.to_vec()));
                }
                _ => return Err("邮件格式错误".into()),
            }
        }
        if v["attachmentCount"].as_u64() != Some(files.len() as u64) {
            return Err("附件不完整".into());
        }
        return Ok((v, files));
    }
    let buf = to_bytes(req.into_body(), 1024 * 1024)
        .await
        .map_err(|_| "请求过大")?;
    let body: Value = if buf.is_empty() {
        json!({})
    } else {
        serde_json::from_slice(&buf).map_err(|_| "请求内容错误")?
    };
    if !body.is_object() {
        return Err("请求格式不正确".into());
    }
    Ok((body, vec![]))
}
pub async fn dispatch(s: Arc<Service>, req: Request) -> Response {
    let path = req.uri().path().to_owned();
    if path == "/api/inbox-events" {
        return inbox::stream(s);
    }
    let method = req.method().clone();
    let p: Params = tauri::Url::parse(&format!(
        "http://localhost/?{}",
        req.uri().query().unwrap_or("")
    ))
    .unwrap()
    .query_pairs()
    .into_owned()
    .collect();
    let (v, files) = match payload(req).await {
        Ok(x) => x,
        Err(e) => return error(StatusCode::BAD_REQUEST, &e),
    };
    match spawn_blocking(move || handle_api(&s, &path, method, p, v, files)).await {
        Ok(Ok(reply)) => reply,
        Ok(Err(msg)) => error(
            if msg == "账户不存在。" {
                StatusCode::NOT_FOUND
            } else {
                StatusCode::BAD_REQUEST
            },
            &msg,
        ),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "操作失败"),
    }
}
pub fn reply(v: Value) -> Response {
    Json(v).into_response()
}
fn handle_api(
    s: &Service,
    path: &str,
    m: Method,
    p: Params,
    v: Value,
    files: Files,
) -> Result<Response> {
    let parts = path
        .trim_start_matches("/api/")
        .split('/')
        .collect::<Vec<_>>();
    let store = || s.store.lock().map_err(|_| "配置不可用");
    let prefs = store()?.preferences();
    let settings = &prefs["settings"];
    match parts.as_slice() {
        ["accounts"] if m == Method::GET => {
            return Ok(reply(
                json!({"accounts":store()?.list_public_accounts(),"realtime":true,"progressiveFolders":true,"localCache":true,"prefetch":true}),
            ))
        }
        ["preferences"] => {
            if m == Method::GET {
                return Ok(reply(json!({"preferences":prefs})));
            }
            let next = store()?.patch(&v)?;
            if let Some(n) = v["settings"]["diskCache"].as_u64() {
                s.generation.fetch_add(1, Ordering::SeqCst);
                s.db("resize", json!([n]))?;
            }
            if v["settings"]["remote"] == false || v["settings"]["bodyCache"] == 0 {
                s.generation.fetch_add(1, Ordering::SeqCst);
                s.db("clearBodies", json!([]))?;
            }
            if [
                "proxy",
                "host",
                "port",
                "ip",
                "timeout",
                "scope",
                "proxyAccounts",
                "profiles",
                "refresh",
                "fallbackProxy",
            ]
            .iter()
            .any(|k| !v["settings"][*k].is_null() && settings[*k] != next["settings"][*k])
            {
                s.reset()
            }
            return Ok(reply(json!({"preferences":next})));
        }
        ["network", "stats"] => {
            return Ok(reply(
                s.stats.lock().unwrap_or_else(|e| e.into_inner()).clone(),
            ))
        }
        ["network", "reset"] => {
            s.reset();
            return Ok(reply(json!({"ok":true})));
        }
        ["cache"] => {
            if m == Method::DELETE {
                s.invalidate(get(&p, "id"))?;
                return Ok(reply(json!({"ok":true})));
            }
            return Err("缓存读取失败".into());
        }
        ["contacts"] => {
            if m == Method::GET {
                let all = store()?.load_contacts()?;
                let id = get(&p, "id");
                if id.is_empty() {
                    return Ok(reply(json!({"contacts": all})));
                }
                let list = all.get(id).cloned().unwrap_or_else(|| Value::Array(vec![]));
                return Ok(reply(json!({"contacts": list})));
            }
            if m == Method::PUT {
                let account_id = string(&v["accountId"]);
                let list = v["contacts"].as_array().ok_or("联系人格式不正确。")?;
                let saved = store()?.save_contacts(account_id, list)?;
                return Ok(reply(json!({"contacts": saved})));
            }
            if m == Method::DELETE {
                let id = get(&p, "id");
                store()?.delete_contacts((!id.is_empty()).then_some(id))?;
                return Ok(reply(json!({"ok": true})));
            }
            return Err("不支持的请求方法。".into());
        }
        ["drafts"] => {
            if m == Method::GET {
                let all = store()?.load_drafts()?;
                let id = get(&p, "id");
                let key = get(&p, "key");
                if !id.is_empty() && !key.is_empty() {
                    let draft = all
                        .get(id)
                        .and_then(|bucket| bucket.get(key))
                        .cloned()
                        .unwrap_or(Value::Null);
                    return Ok(reply(json!({"draft": draft})));
                }
                if !id.is_empty() {
                    let bucket = all.get(id).cloned().unwrap_or_else(|| json!({}));
                    return Ok(reply(json!({"drafts": bucket})));
                }
                return Ok(reply(json!({"drafts": all})));
            }
            if m == Method::PUT {
                let account_id = string(&v["accountId"]);
                let key = string(&v["key"]);
                let saved = store()?.save_draft(account_id, key, &v["draft"])?;
                return Ok(reply(json!({"draft": saved})));
            }
            if m == Method::DELETE {
                let id = get(&p, "id");
                let key = get(&p, "key");
                store()?.delete_draft(
                    (!id.is_empty()).then_some(id),
                    (!key.is_empty()).then_some(key),
                )?;
                return Ok(reply(json!({"ok": true})));
            }
            return Err("不支持的请求方法。".into());
        }
        _ => {}
    }
    let id = parts.get(1).copied().unwrap_or_default();
    if m == Method::DELETE {
        store()?.delete(id)?;
        s.reset();
        s.invalidate(id)?;
        return Ok(reply(json!({"ok":true})));
    }
    let generation = s.generation.load(Ordering::SeqCst);
    let network = s.network.load(Ordering::SeqCst);
    let new = parts.len() == 1;
    let (mut a, mut secret) = if new {
        let provider = string(&v["provider"]).to_lowercase();
        let email = string(&v["email"]).trim();
        if email.parse::<lettre::Address>().is_err() || !provider_email_matches(&provider, email) {
            return Err("邮箱地址与服务商不匹配。".into());
        }
        let (imap, smtp) = if provider == "custom" {
            (server(&v["imap"])?, server(&v["smtp"])?)
        } else {
            let preset = provider_preset(&provider).ok_or("不支持的服务商")?;
            (preset.imap, preset.smtp)
        };
        (
            PublicAccount {
                id: token()?[..32].to_owned(),
                provider,
                label: email.into(),
                email: email.into(),
                signature: String::new(),
                imap,
                smtp,
                created_at: chrono::Utc::now().to_rfc3339(),
            },
            String::new(),
        )
    } else {
        store()?.credentials(id)?
    };
    if parts.get(2) == Some(&"test") {
        transport::connect(s, &a, &secret, settings)?;
        transport::smtp(&a, &secret, settings, None)?;
        return Ok(reply(json!({"ok":true})));
    }
    if new || m == Method::PUT {
        if let Some(label) = v["label"].as_str() {
            a.label = label.trim().chars().take(100).collect();
            if a.label.is_empty() {
                a.label = a.email.clone()
            }
        }
        if let Some(sig) = v["signature"].as_str() {
            a.signature = sig.chars().take(2000).collect()
        }
        let pass = string(&v["secret"]).trim();
        if !pass.is_empty() {
            secret = pass.into()
        }
        if secret.is_empty() || secret.contains(['\n', '\r', '\0']) {
            return Err("请填写有效的授权码".into());
        }
        if !new {
            if v.get("imap").is_some() {
                a.imap = server(&v["imap"])?
            }
            if v.get("smtp").is_some() {
                a.smtp = server(&v["smtp"])?
            }
        }
        let changed = new || !pass.is_empty() || v.get("imap").is_some() || v.get("smtp").is_some();
        if changed {
            transport::connect(s, &a, &secret, settings)?;
            transport::smtp(&a, &secret, settings, None)?;
        }

        let mut db = store()?;
        if !new && network != s.network.load(Ordering::SeqCst) {
            return Err("账号设置已变化，请重试".into());
        }
        db.save_account(&a, &secret, new)?;
        s.reset();
        if changed && !new {
            s.invalidate(id)?
        }
        return Ok((
            if new {
                StatusCode::CREATED
            } else {
                StatusCode::OK
            },
            Json(json!({"account":a})),
        )
            .into_response());
    }
    if parts[2] == "send" {
        transport::smtp(&a, &secret, settings, Some((&v, files)))?;
        return Ok(reply(json!({"ok":true})));
    }
    let path = &parts[2..];
    let use_body_structure = a.provider != "qq"
        && !a
            .imap
            .host
            .trim_end_matches('.')
            .eq_ignore_ascii_case("imap.qq.com");
    let lane = pool::lane(path, &m);
    let key = (id.to_owned(), lane);
    let start = std::time::Instant::now();
    let mut cached = {
        let mut idle = s.pool.lock().unwrap_or_else(|e| e.into_inner());
        let mut expired = Vec::new();
        let stale_keys: Vec<_> = idle
            .iter()
            .filter(|(_, entry)| entry.used.elapsed() >= Duration::from_secs(90))
            .map(|(k, _)| k.clone())
            .collect();
        for stale in stale_keys {
            if let Some(conn) = idle.remove(&stale) {
                expired.push(conn);
            }
        }
        let taken = idle.remove(&key);
        drop(idle);
        retire_connections(expired);
        taken
    };
    let mut reconnected = false;
    let ((result, mut entry, reused, skipped), replayed) =
        pool::read_with_recovery(&m, path, &p, |params| {
            let check_network = || {
                if network == s.network.load(Ordering::SeqCst) {
                    Ok(())
                } else {
                    Err("网络设置或账号已更改，请重试。".to_string())
                }
            };
            check_network()?;
            // Taking the idle entry only once also drops a broken socket before
            // starting a new login. A failed NOOP never consumes the read retry.
            let usable = cached.take().and_then(|mut conn| {
                if conn.used.elapsed() >= Duration::from_secs(15) {
                    if conn.session.noop().is_err() {
                        reconnected = true;
                        return None;
                    }
                    conn.selected = None;
                }
                Some(conn)
            });
            let reused = usable.is_some();
            let mut entry = match usable {
                Some(conn) => conn,
                None => {
                    check_network()?;
                    pool::Connection {
                        session: transport::connect(s, &a, &secret, settings)?,
                        used: std::time::Instant::now(),
                        selected: None,
                    }
                }
            };
            check_network()?;
            let mut skipped = false;
            let result = messages::execute(
                s,
                &mut entry.session,
                &messages::RequestContext {
                    id,
                    path,
                    params,
                    body: &v,
                    generation,
                    use_body_structure,
                },
                &mut entry.selected,
                &mut skipped,
            )?;
            Ok((result, entry, reused, skipped))
        })?;
    let retried = reconnected || replayed;
    if entry.session.take_all_unsolicited().len() > 0 {
        entry.selected = None;
    }
    entry.used = std::time::Instant::now();
    let mut idle = s.pool.lock().unwrap_or_else(|e| e.into_inner());
    let mut retired = Vec::new();
    if network == s.network.load(Ordering::SeqCst) {
        if let Some(replaced) = idle.insert(key, entry) {
            retired.push(replaced);
        }
        let mut stats = s.stats.lock().unwrap_or_else(|e| e.into_inner());
        let row = &mut stats[id];
        for (key, add) in [
            ("requests", true),
            ("reused", reused && !retried),
            ("reconnects", retried),
            ("savedSelect", skipped),
        ] {
            row[key] = json!(row[key].as_u64().unwrap_or(0) + u64::from(add));
        }
        row[match lane {
            pool::Lane::Body => "bodyMs",
            pool::Lane::Write => "writeMs",
            pool::Lane::List => "listMs",
            pool::Lane::Folders => "folderMs",
        }] = json!(start.elapsed().as_millis());
    } else {
        retired.push(entry);
    }
    drop(idle);
    retire_connections(retired);
    Ok(result)
}
fn server(v: &Value) -> Result<crate::config::ServerConfig> {
    let a: crate::config::ServerConfig =
        serde_json::from_value(v.clone()).map_err(|_| "服务器配置无效")?;
    if a.port == 0
        || a.host.is_empty()
        || !a
            .host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b".-:".contains(&b))
    {
        return Err("请检查服务器地址和端口".into());
    }
    Ok(a)
}
