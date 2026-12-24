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
        self.pool.lock().unwrap().clear();
        self.directories.lock().unwrap().clear();
        *self.stats.lock().unwrap() = json!({});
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
        ["network", "stats"] => return Ok(reply(s.stats.lock().unwrap().clone())),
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
    let lane = pool::lane(path, &m);
    let key = (id.to_owned(), lane);
    let start = std::time::Instant::now();
    let mut cached = {
        let mut idle = s.pool.lock().unwrap();
        idle.retain(|_, entry| entry.used.elapsed() < Duration::from_secs(90));
        idle.remove(&key)
    };
    let mut retried = false;
    let mut reused = false;
    let mut skipped = false;
    let (result, mut entry) = loop {
        if network != s.network.load(Ordering::SeqCst) {
            return Err("网络设置或账号已更改，请重试。".into());
        }
        let mut entry = if let Some(mut conn) = cached.take() {
            if conn.used.elapsed() >= Duration::from_secs(15) {
                if conn.session.noop().is_err() {
                    retried = true;
                    continue;
                }
                conn.selected = None;
            }
            reused = true;
            conn
        } else {
            pool::Connection {
                session: transport::connect(s, &a, &secret, settings)?,
                used: std::time::Instant::now(),
                selected: None,
            }
        };
        if network != s.network.load(Ordering::SeqCst) {
            return Err("网络设置或账号已更改，请重试。".into());
        }
        let result = messages::execute(
            s,
            &mut entry.session,
            id,
            path,
            &p,
            &v,
            generation,
            &mut entry.selected,
            &mut skipped,
        );
        match result {
            Err(e) if !retried && pool::retry(reused, &m, path, &p, &e) => {
                retried = true;
                skipped = false;
            }
            Err(e) => return Err(e),
            Ok(result) => break (result, entry),
        }
    };
    if entry.session.take_all_unsolicited().len() > 0 {
        entry.selected = None;
    }
    entry.used = std::time::Instant::now();
    let mut idle = s.pool.lock().unwrap();
    if network == s.network.load(Ordering::SeqCst) {
        idle.insert(key, entry);
        let mut stats = s.stats.lock().unwrap();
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
    }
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
