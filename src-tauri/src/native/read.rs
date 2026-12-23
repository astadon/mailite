use super::{error, Service};
use axum::{
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};

use serde_json::json;
use std::{collections::HashMap, sync::Arc};
pub async fn cached(s: Arc<Service>, query: &str) -> Option<Response> {
    let params = tauri::Url::parse(&format!("http://127.0.0.1/?{query}"))
        .ok()?
        .query_pairs()
        .into_owned()
        .collect::<HashMap<_, _>>();
    tokio::task::spawn_blocking(move || {
        let id = params.get("id").map(String::as_str).unwrap_or_default();
        if !id.is_empty()
            && !s
                .store
                .lock()
                .ok()?
                .list_public_accounts()
                .iter()
                .any(|a| a.id == id)
        {
            return Some(error(StatusCode::NOT_FOUND, "账户不存在。"));
        }
        let mut guard = s.cache.lock().ok()?;
        let cache = guard.as_mut()?;
        let get = |k: &str| params.get(k).map(String::as_str).unwrap_or_default();
        let id = get("id");
        if id.is_empty() {
            return Some(
                Json(json!({"bytes":cache.call("bytes",&json!([])).ok()?})).into_response(),
            );
        }
        let folder = match get("folder") {
            "" => "INBOX",
            name => name,
        };
        let result = if params.contains_key("uid") {
            let uid = get("uid").parse::<u64>().ok()?;
            let message = cache
                .call(
                    "body",
                    &json!([id, folder, get("validity"), uid, get("remote") == "1"]),
                )
                .ok()?;
            if message.is_null() {
                json!({})
            } else {
                json!({"message":message})
            }
        } else {
            let count = get("count")
                .parse::<i64>()
                .ok()
                .filter(|v| *v != 0)
                .unwrap_or(1000)
                .clamp(1, 1000);
            let before = get("before").parse::<u64>().unwrap_or(0);
            let snapshot = cache
                .call("snapshot", &json!([id, folder, count, before]))
                .ok()?;
            if snapshot.is_null() {
                json!({})
            } else {
                snapshot
            }
        };
        Some(Json(result).into_response())
    })
    .await
    .ok()
    .flatten()
}
