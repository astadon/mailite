use crate::{stop_server, ServerState};
use reqwest::{Client, Url};
use semver::Version;
use serde_json::{json, Value};
use std::fs;
use std::io::Write;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, State, WebviewWindow};
use tauri_plugin_updater::{Update, UpdaterExt};
use tokio::sync::Notify;

const REPO: &str = "https://github.com/astadon/mailite/releases/download";
const RELEASES: &str = "https://api.github.com/repos/astadon/mailite/releases?per_page=100";
const LIMIT: u64 = 256 * 1024 * 1024;
type Result<T> = std::result::Result<T, &'static str>;

struct Offer {
    update: Update,
    client: Client,
    size: u64,
    ready: bool,
}

#[derive(Default)]
pub struct Updates {
    offer: tokio::sync::Mutex<Option<Offer>>,
    cancel: Mutex<Option<Arc<Notify>>>,
}

fn client(proxy: &str) -> Result<Client> {
    let mut builder = Client::builder()
        .https_only(true)
        .connect_timeout(Duration::from_secs(12))
        .read_timeout(Duration::from_secs(30))
        .user_agent(concat!("Mailite/", env!("CARGO_PKG_VERSION")));
    match proxy {
        "system" => (),
        "direct" => builder = builder.no_proxy(),
        _ => {
            let url = Url::parse(proxy).map_err(|_| "proxy")?;
            if !matches!(url.scheme(), "http" | "socks5")
                || url.host().is_none()
                || !url.username().is_empty()
                || url.password().is_some()
            {
                return Err("proxy");
            }
            builder = builder.proxy(reqwest::Proxy::all(proxy).map_err(|_| "proxy")?);
        }
    }
    builder.build().map_err(|_| "network")
}

async fn read_json(client: &Client, url: &str) -> Result<Value> {
    let mut res = client
        .get(url)
        .timeout(Duration::from_secs(25))
        .send()
        .await
        .map_err(|_| "network")?;
    if !res.status().is_success() {
        return Err("server");
    }
    let mut data = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|_| "network")? {
        if data.len() + chunk.len() > 4 * 1024 * 1024 {
            return Err("manifest");
        }
        data.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&data).map_err(|_| "manifest")
}

fn newest(releases: &Value, preview: bool, current: &Version) -> Result<Option<Version>> {
    let rows = releases.as_array().ok_or("manifest")?;
    Ok(rows
        .iter()
        .filter_map(|row| {
            if row["draft"] != false || (!preview && row["prerelease"] != false) {
                return None;
            }
            let version = Version::parse(row["tag_name"].as_str()?.strip_prefix('v')?).ok()?;
            if !version.build.is_empty()
                || (!preview && !version.pre.is_empty())
                || !version.cmp_precedence(current).is_gt()
            {
                return None;
            }
            row["assets"]
                .as_array()?
                .iter()
                .any(|a| a["name"] == "latest.json" && a["state"] == "uploaded")
                .then_some(version)
        })
        .max())
}

fn target() -> Result<&'static str> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => Ok("darwin-aarch64"),
        ("windows", "x86_64") => Ok("windows-x86_64"),
        _ => Err("platform"),
    }
}

#[tauri::command]
pub async fn check_update(
    app: AppHandle,
    state: State<'_, Updates>,
    preview: bool,
    proxy: String,
) -> Result<Value> {
    let mut slot = state.offer.try_lock().map_err(|_| "busy")?;
    let client = client(&proxy)?;
    let current = &app.package_info().version;
    let releases = read_json(&client, RELEASES).await?;
    let Some(version) = newest(&releases, preview, current)? else {
        *slot = None;
        return Ok(Value::Null);
    };
    let base = format!("{REPO}/v{version}/");
    let manifest = read_json(&client, &format!("{base}latest.json")).await?;
    if manifest["version"] != version.to_string() {
        return Err("manifest");
    }
    let platform = target()?;
    let entry = &manifest["platforms"][platform];
    let size = entry["size"]
        .as_u64()
        .filter(|n| (1..=LIMIT).contains(n))
        .ok_or("manifest")?;
    let filename = if cfg!(windows) {
        "Mailite_x64-setup.exe"
    } else {
        "Mailite.app.tar.gz"
    };
    if entry["url"] != format!("{base}{filename}") {
        return Err("manifest");
    }
    let handle = app.clone();
    let updater = app
        .updater_builder()
        .target(platform)
        .on_before_exit(move || {
            stop_server(&handle.state::<ServerState>());
            handle.cleanup_before_exit();
        })
        .build()
        .map_err(|_| "platform")?;
    let update = updater
        .restore_update(manifest)
        .map_err(|_| "manifest")?
        .ok_or("manifest")?;
    if update.download_url.as_str() != format!("{base}{filename}") {
        return Err("manifest");
    }
    let info = json!({"version": update.version, "current": current.to_string(), "size": size,
        "notes": update.body.as_deref().unwrap_or("").chars().take(8000).collect::<String>(),
        "date": update.raw_json["pub_date"]});
    *slot = Some(Offer {
        update,
        client,
        size,
        ready: false,
    });
    Ok(info)
}

fn package(app: &AppHandle) -> Result<std::path::PathBuf> {
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|_| "disk")?
        .join("updates");
    fs::create_dir_all(&dir).map_err(|_| "disk")?;
    Ok(dir.join("package.part"))
}

fn verified(offer: &Offer, path: &Path) -> Result<Vec<u8>> {
    if fs::metadata(path).map_err(|_| "disk")?.len() != offer.size {
        return Err("size");
    }
    let data = fs::read(path).map_err(|_| "disk")?;
    if offer.update.verify(&data).is_err() {
        let _ = fs::remove_file(path);
        return Err("signature");
    }
    Ok(data)
}

// A mirror is a build-time setting only. The manifest and signing key stay authoritative.
fn mirror_url(source: &Url, mirror: &str) -> Option<Url> {
    let root = Url::parse(mirror).ok()?;
    if root.scheme() != "https"
        || !root.username().is_empty()
        || root.password().is_some()
        || root.query().is_some()
        || root.fragment().is_some()
    {
        return None;
    }
    let suffix = source.as_str().strip_prefix(REPO)?.strip_prefix('/')?;
    Url::parse(&format!(
        "{}/{}",
        root.as_str().trim_end_matches('/'),
        suffix
    ))
    .ok()
}

async fn transfer(offer: &Offer, path: &Path, window: &WebviewWindow) -> Result<()> {
    let source = &offer.update.download_url;
    if let Some(mirror) =
        option_env!("MAILITE_UPDATE_CDN").and_then(|root| mirror_url(source, root))
    {
        match transfer_from(offer, path, window, mirror).await {
            Err("network" | "server" | "size" | "signature") => (),
            result => return result,
        }
    }
    transfer_from(offer, path, window, source.clone()).await
}

async fn transfer_from(offer: &Offer, path: &Path, window: &WebviewWindow, url: Url) -> Result<()> {
    let meta = path.with_extension("signature");
    let mut offset = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    if offset > offer.size
        || fs::read_to_string(&meta).ok().as_ref() != Some(&offer.update.signature)
    {
        fs::File::create(path).map_err(|_| "disk")?;
        fs::write(meta, &offer.update.signature).map_err(|_| "disk")?;
        offset = 0;
    }
    if offset < offer.size {
        let mut request = offer.client.get(url);
        if offset > 0 {
            request = request.header("Range", format!("bytes={offset}-"));
        }
        let mut res = request.send().await.map_err(|_| "network")?;
        match res.status().as_u16() {
            200 => offset = 0,
            206 if res
                .headers()
                .get("content-range")
                .and_then(|v| v.to_str().ok())
                == Some(format!("bytes {offset}-{}/{}", offer.size - 1, offer.size).as_str()) =>
            {
                ()
            }
            416 => {
                let _ = fs::remove_file(path);
                return Err("size");
            }
            _ => return Err("server"),
        }
        let mut file = fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(offset == 0)
            .append(offset > 0)
            .open(path)
            .map_err(|_| "disk")?;
        let mut last = Instant::now();
        let start = last;
        let mut received = offset;
        while let Some(chunk) = res.chunk().await.map_err(|_| "network")? {
            received += chunk.len() as u64;
            if received > offer.size {
                return Err("size");
            }
            file.write_all(&chunk).map_err(|_| "disk")?;
            if last.elapsed().as_millis() >= 150 || received == offer.size {
                let speed =
                    (received - offset) * 1000 / (start.elapsed().as_millis() as u64).max(1);
                let _ = window.eval(format!("window.dispatchEvent(new CustomEvent('mailite-progress',{{detail:[{received},{speed}]}}))"));
                last = Instant::now();
            }
        }
        file.sync_all().map_err(|_| "disk")?;
    }
    verified(offer, path).map(|_| ())
}

#[tauri::command]
pub async fn download_update(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, Updates>,
    version: String,
) -> Result<()> {
    let mut slot = state.offer.try_lock().map_err(|_| "busy")?;
    let offer = slot
        .as_mut()
        .filter(|o| o.update.version == version)
        .ok_or("expired")?;
    let path = package(&app)?;
    let cancel = Arc::new(Notify::new());
    *state.cancel.lock().unwrap() = Some(cancel.clone());
    let result = tokio::select! {
        biased;
        _ = cancel.notified() => Err("cancelled"),
        result = transfer(offer, &path, &window) => result,
    };
    *state.cancel.lock().unwrap() = None;
    offer.ready = result.is_ok();
    result
}

#[tauri::command]
pub fn cancel_update(state: State<'_, Updates>) {
    if let Some(cancel) = state.cancel.lock().unwrap().as_ref() {
        cancel.notify_one();
    }
}

#[tauri::command]
pub async fn install_update(
    app: AppHandle,
    state: State<'_, Updates>,
    version: String,
) -> Result<()> {
    let slot = state.offer.try_lock().map_err(|_| "busy")?;
    let offer = slot
        .as_ref()
        .filter(|o| o.ready && o.update.version == version)
        .ok_or("expired")?;
    let path = package(&app)?;
    let bytes = verified(offer, &path)?;
    if offer.update.install(bytes).is_err() {
        #[cfg(windows)]
        {
            let server = app.state::<ServerState>();
            let mut child = server.child.lock().unwrap();
            if child.is_none() {
                *child = crate::spawn_server(&app, server.port).ok();
                crate::wait_until_ready(server.port);
            }
        }
        return Err("install");
    }
    let _ = fs::remove_file(path);
    stop_server(&app.state::<ServerState>());
    app.restart()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mirror_preserves_version_and_requires_https() {
        let url = Url::parse(&format!("{REPO}/v0.2.7/Mailite.app.tar.gz")).unwrap();
        assert!(mirror_url(&url, "http://example.org").is_none());
        assert_eq!(
            mirror_url(&url, "https://example.org/updates/")
                .unwrap()
                .as_str(),
            "https://example.org/updates/v0.2.7/Mailite.app.tar.gz"
        );
    }

    #[test]
    fn channels_exclude_drafts_unsigned_releases_and_downgrades() {
        let current = Version::parse("0.2.7").unwrap();
        let rows = json!([
            {"tag_name":"v0.2.8-beta.2","prerelease":true,"draft":false,"assets":[{"name":"latest.json","state":"uploaded"}]},
            {"tag_name":"v0.2.8-beta.10","prerelease":true,"draft":false,"assets":[{"name":"latest.json","state":"uploaded"}]},
            {"tag_name":"v0.2.9","prerelease":false,"draft":true,"assets":[{"name":"latest.json","state":"uploaded"}]},
            {"tag_name":"v0.3.0","prerelease":false,"draft":false,"assets":[]},
            {"tag_name":"v0.2.6","prerelease":false,"draft":false,"assets":[{"name":"latest.json","state":"uploaded"}]}
        ]);
        assert_eq!(newest(&rows, false, &current).unwrap(), None);
        assert_eq!(
            newest(&rows, true, &current).unwrap().unwrap().to_string(),
            "0.2.8-beta.10"
        );
        let mut stable = rows;
        stable[2]["draft"] = json!(false);
        for preview in [true, false] {
            let next = newest(&stable, preview, &current).unwrap().unwrap();
            assert_eq!(next.to_string(), "0.2.9");
            assert_eq!(newest(&stable, preview, &next).unwrap(), None);
        }
    }
}
