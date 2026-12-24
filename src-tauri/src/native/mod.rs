use std::future::IntoFuture;
mod api;
mod inbox;
mod messages;
mod parts;
mod pool;
mod transport;
use crate::config::{ConfigStore, PublicAccount};
use std::collections::HashMap;
type Result<T, E = String> = std::result::Result<T, E>;
type Store = Arc<Mutex<ConfigStore>>;
mod cache;
mod mime;
mod notify;
mod read;
mod routes;
use axum::{
    body::{to_bytes, Body},
    extract::{Request, State},
    http::{HeaderMap, Method, StatusCode},
    response::{IntoResponse, Response},
    Json, Router,
};
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use subtle::ConstantTimeEq;
use tokio::task::spawn_blocking;

struct Service {
    data: PathBuf,
    public: PathBuf,
    port: u16,
    store: Store,
    generation: AtomicU64,
    network: AtomicU64,
    stats: Mutex<Value>,
    pool: Mutex<HashMap<(String, pool::Lane), pool::Connection>>,
    directories: Mutex<HashMap<String, messages::Directory>>,
    inbox: inbox::InboxHub,
    csrf: String,
    cache: Mutex<Option<cache::Cache>>,
}
fn token() -> Result<String, String> {
    let mut buf = [0; 32];
    getrandom::fill(&mut buf).map_err(|_| "初始化本地服务失败")?;
    Ok(buf.iter().map(|b| format!("{b:02x}")).collect())
}
fn header<'a>(h: &'a HeaderMap, k: &str) -> &'a str {
    h.get(k).and_then(|v| v.to_str().ok()).unwrap_or("")
}
fn matches_token(h: &HeaderMap, k: &str, v: &str) -> bool {
    bool::from(header(h, k).as_bytes().ct_eq(v.as_bytes()))
}
fn error(code: StatusCode, msg: &str) -> Response {
    (code, Json(json!({"error":msg}))).into_response()
}
async fn route(s: Arc<Service>, req: Request) -> Response {
    let host = header(req.headers(), "host");
    if ![
        format!("127.0.0.1:{}", s.port),
        format!("localhost:{}", s.port),
    ]
    .iter()
    .any(|x| x == host)
    {
        return error(StatusCode::FORBIDDEN, "拒绝访问：仅允许通过本机地址访问。");
    }
    let path = req.uri().path();
    if !path.starts_with('/') {
        return error(StatusCode::BAD_REQUEST, "请求地址不合法。");
    }
    let method = req.method();
    if !path.starts_with("/api/") {
        if !matches!(*method, Method::GET | Method::HEAD) {
            return error(StatusCode::METHOD_NOT_ALLOWED, "不支持的请求方法。");
        }
        let file = if path == "/" {
            "index.html"
        } else {
            &path[1..]
        };
        if !file
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
            || file.starts_with('.')
        {
            return error(StatusCode::NOT_FOUND, "页面不存在。");
        }
        let mime = match file.rsplit('.').next() {
            Some("html") => "text/html; charset=utf-8",
            Some("js") => "text/javascript; charset=utf-8",
            Some("css") => "text/css; charset=utf-8",
            Some("svg") => "image/svg+xml",
            _ => return error(StatusCode::NOT_FOUND, "页面不存在。"),
        };
        let file = s.public.join(file);
        return match spawn_blocking(move || std::fs::read(file)).await {
            Ok(Ok(data)) => (
                [("content-type", mime), ("cache-control", "no-cache")],
                data,
            )
                .into_response(),
            _ => error(StatusCode::NOT_FOUND, "页面不存在。"),
        };
    }
    if let Err(code) = routes::check(path, method) {
        return error(
            code,
            if code == StatusCode::NOT_FOUND {
                "接口不存在。"
            } else {
                "不支持的请求方法。"
            },
        );
    }
    if path == "/api/health" && method == Method::GET {
        return Json(json!({"ok":true,"name":"mailite","version":env!("CARGO_PKG_VERSION")}))
            .into_response();
    }
    if path == "/api/session" && method == Method::GET {
        return Json(json!({"csrfToken":s.csrf})).into_response();
    }
    let origin = header(req.headers(), "origin");
    if req.headers().contains_key("origin")
        && origin != format!("http://127.0.0.1:{}", s.port)
        && origin != format!("http://localhost:{}", s.port)
    {
        return error(StatusCode::FORBIDDEN, "请求来源不被允许。");
    }
    if (method != Method::GET
        || matches!(
            path,
            "/api/cache"
                | "/api/contacts"
                | "/api/drafts"
                | "/api/settings/info"
                | "/api/network/stats"
                | "/api/inbox-events"
        ))
        && !matches_token(req.headers(), "x-csrf-token", &s.csrf)
    {
        return error(StatusCode::FORBIDDEN, "CSRF 校验未通过，请刷新页面后重试。");
    }
    if path == "/api/cache" && method == Method::GET {
        if let Some(reply) = read::cached(s.clone(), req.uri().query().unwrap_or_default()).await {
            return reply;
        }
    }
    if path == "/api/settings/info" && method == Method::GET {
        return Json(json!({"dataDir":s.data,"version":env!("CARGO_PKG_VERSION")})).into_response();
    }
    if path == "/api/notifications" && method == Method::POST {
        let Ok(body) = to_bytes(req.into_body(), 15 * 1024 * 1024).await else {
            return error(StatusCode::PAYLOAD_TOO_LARGE, "请求内容过大。");
        };
        let Ok(value) = serde_json::from_slice::<Value>(&body) else {
            return error(StatusCode::BAD_REQUEST, "请求参数不合法。");
        };
        return match spawn_blocking(move || notify::send(value)).await {
            Ok(Some(result)) => (StatusCode::ACCEPTED, Json(result)).into_response(),
            _ => error(StatusCode::BAD_REQUEST, "通知标题不能为空。"),
        };
    }
    api::dispatch(s, req).await
}
async fn handle(State(s): State<Arc<Service>>, req: Request) -> Response {
    let mut res = route(s, req).await;
    let headers = res.headers_mut();
    headers.insert("content-security-policy","default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https: http:; frame-src 'self'; object-src 'none'; base-uri 'none'".parse().unwrap());
    headers.insert("x-content-type-options", "nosniff".parse().unwrap());
    headers.insert("x-frame-options", "DENY".parse().unwrap());
    headers.insert("referrer-policy", "no-referrer".parse().unwrap());
    headers
        .entry("cache-control")
        .or_insert("no-store".parse().unwrap());
    res
}

pub struct Gateway {
    stop: Option<tokio::sync::oneshot::Sender<()>>,
}
impl Drop for Gateway {
    fn drop(&mut self) {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
    }
}
pub fn start(port: u16, public: PathBuf, store: Store) -> Result<(Gateway, u16), String> {
    let config = store.lock().map_err(|_| "配置不可用")?;
    let data = config.data_dir().to_owned();
    let mut cache = cache::Cache::open(&data).map_err(|_| "打开缓存失败")?;
    cache
        .call(
            "resize",
            &json!([config.preferences()["settings"]["diskCache"]
                .as_u64()
                .unwrap_or(500)]),
        )
        .map_err(|_| "初始化缓存失败")?;
    drop(config);
    let fail = |_| "启动 Rust 服务失败。".to_owned();
    for asset in ["index.html", "app.js", "styles.css"] {
        if !public.join(asset).is_file() {
            return Err("缺少桌面页面资源。".into());
        }
    }
    let listener = std::net::TcpListener::bind(("127.0.0.1", port)).map_err(fail)?;
    let bound_port = listener.local_addr().map_err(fail)?.port();
    listener.set_nonblocking(true).map_err(fail)?;
    let s = Arc::new(Service {
        port: bound_port,
        public,
        data,
        store,
        generation: AtomicU64::new(0),
        network: AtomicU64::new(0),
        stats: Mutex::new(json!({})),
        pool: Mutex::new(HashMap::new()),
        directories: Mutex::new(HashMap::new()),
        inbox: inbox::InboxHub::new(),
        csrf: token()?,
        cache: Mutex::new(Some(cache)),
    });
    let (tx, rx) = tokio::sync::oneshot::channel();
    let gateway = Gateway { stop: Some(tx) };
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .map_err(fail)?;
    let state = s.clone();
    std::thread::spawn(move || {
        rt.block_on(async move {
            if let Ok(listener) = tokio::net::TcpListener::from_std(listener) {
                let app = Router::new()
                    .fallback(handle)
                    .layer(axum::extract::DefaultBodyLimit::max(15 * 1024 * 1024))
                    .with_state(state);
                tokio::select! {_ = axum::serve(listener,app).into_future()=>{},_ = rx=>{}}
            }
        })
    });
    Ok((gateway, bound_port))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn standalone_http() {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(Mutex::new(
            ConfigStore::open(Some(dir.path().into())).unwrap(),
        ));
        let (_gateway, port) = start(
            0,
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../public"),
            store,
        )
        .unwrap();
        assert!(crate::wait_until_ready(port));
        let rt = tokio::runtime::Runtime::new().unwrap();
        rt.block_on(async {
            let base = format!("http://127.0.0.1:{port}/api");
            let client = reqwest::Client::builder().no_proxy().build().unwrap();
            let get = |path: &str| client.get(format!("{base}/{path}"));
            assert_eq!(get("cache").send().await.unwrap().status(), 403);
            let session: Value = serde_json::from_slice(
                &get("session").send().await.unwrap().bytes().await.unwrap(),
            )
            .unwrap();
            let token = session["csrfToken"].as_str().unwrap();
            let save = || {
                client
                    .put(format!("{base}/preferences"))
                    .header("x-csrf-token", token)
                    .body(r#"{"settings":{"theme":"dark"}}"#)
            };
            assert_eq!(
                save()
                    .header("origin", "https://example.com")
                    .send()
                    .await
                    .unwrap()
                    .status(),
                403
            );
            assert_eq!(save().send().await.unwrap().status(), 200);
            assert_eq!(get("accounts").send().await.unwrap().status(), 200);
            assert_eq!(
                get("cache")
                    .header("x-csrf-token", token)
                    .send()
                    .await
                    .unwrap()
                    .status(),
                200
            );
            assert_eq!(get("contacts").send().await.unwrap().status(), 403);
            assert_eq!(
                client
                    .put(format!("{base}/contacts"))
                    .header("x-csrf-token", token)
                    .body(r#"{"accountId":"acc1","contacts":[{"name":"Alice","address":"alice@example.com","lastUsed":123}]}"#)
                    .send()
                    .await
                    .unwrap()
                    .status(),
                200
            );
            let contacts_res: Value = serde_json::from_slice(
                &get("contacts")
                    .header("x-csrf-token", token)
                    .send()
                    .await
                    .unwrap()
                    .bytes()
                    .await
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(
                contacts_res["contacts"]["acc1"][0]["address"],
                "alice@example.com"
            );
            assert_eq!(
                client
                    .delete(format!("{base}/contacts"))
                    .header("x-csrf-token", token)
                    .send()
                    .await
                    .unwrap()
                    .status(),
                200
            );
            assert_eq!(get("drafts").send().await.unwrap().status(), 403);
            assert_eq!(
                client
                    .put(format!("{base}/drafts"))
                    .header("x-csrf-token", token)
                    .body(r#"{"accountId":"acc1","key":"new","draft":{"to":"bob@example.com","subject":"Draft","text":"Body"}}"#)
                    .send()
                    .await
                    .unwrap()
                    .status(),
                200
            );
            let draft_res: Value = serde_json::from_slice(
                &get("drafts?id=acc1&key=new")
                    .header("x-csrf-token", token)
                    .send()
                    .await
                    .unwrap()
                    .bytes()
                    .await
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(draft_res["draft"]["subject"], "Draft");
            assert_eq!(
                client
                    .delete(format!("{base}/drafts?id=acc1&key=new"))
                    .header("x-csrf-token", token)
                    .send()
                    .await
                    .unwrap()
                    .status(),
                200
            );
        });
        assert_eq!(
            ConfigStore::open(Some(dir.path().into()))
                .unwrap()
                .preferences()["settings"]["theme"],
            "dark"
        );
    }
}
