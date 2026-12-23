mod native;
use native::Gateway;
mod config;
#[allow(dead_code)]
mod native_mail;
mod updates;

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
#[cfg(debug_assertions)]
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tauri::{Manager, RunEvent, State, WebviewUrl, WebviewWindowBuilder};

use config::{ConfigStore, PublicAccount};

struct AppState {
    store: Arc<Mutex<ConfigStore>>,
}

struct ServerState {
    port: u16,
    _gateway: Gateway,
}
#[tauri::command]
fn set_unread_badge(window: tauri::WebviewWindow, count: i64) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    window
        .set_badge_count((count > 0).then_some(count))
        .map_err(|e| e.to_string())?;
    #[cfg(not(target_os = "macos"))]
    let _ = (window, count);
    Ok(())
}

#[tauri::command]
fn list_accounts(state: State<'_, AppState>) -> Result<Vec<PublicAccount>, String> {
    let store = state
        .store
        .lock()
        .map_err(|_| "配置状态不可用，请重启应用。".to_string())?;
    Ok(store.list_public_accounts())
}

/// 选择一个空闲的回环端口，避免与已运行的 `npm start` 冲突。
fn pick_port() -> u16 {
    TcpListener::bind(("127.0.0.1", 0))
        .and_then(|listener| listener.local_addr())
        .map(|address| address.port())
        .unwrap_or(3789)
}

/// 通过健康检查确认本地服务已就绪，避免窗口先于服务打开出现连接失败。
fn server_ready(port: u16) -> bool {
    let address: SocketAddr = match format!("127.0.0.1:{port}").parse() {
        Ok(value) => value,
        Err(_) => return false,
    };
    let mut stream = match TcpStream::connect_timeout(&address, Duration::from_millis(300)) {
        Ok(value) => value,
        Err(_) => return false,
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(800)));
    let request =
        format!("GET /api/health HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut response = String::new();
    if stream.read_to_string(&mut response).is_err() {
        return false;
    }
    response.starts_with("HTTP/1.0 200") || response.starts_with("HTTP/1.1 200")
}

fn wait_until_ready(port: u16) -> bool {
    let deadline = Instant::now() + Duration::from_secs(20);
    while Instant::now() < deadline {
        if server_ready(port) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(120));
    }
    false
}

fn external_allowed(url: &tauri::Url) -> bool {
    match url.scheme() {
        "http" | "https" => {
            url.host().is_some() && url.username().is_empty() && url.password().is_none()
        }
        "mailto" => {
            !url.path().to_ascii_lowercase().contains("%0a")
                && !url.path().to_ascii_lowercase().contains("%0d")
        }
        _ => false,
    }
}

fn local_navigation(url: &tauri::Url, port: u16) -> bool {
    url.scheme() == "http" && url.host_str() == Some("127.0.0.1") && url.port() == Some(port)
}

// WKWebView 可能先调用导航策略，再决定是否创建窗口。拒绝外部导航时立即交给系统。
fn open_external(app: &tauri::AppHandle, url: &tauri::Url) {
    if !external_allowed(url) {
        return;
    }
    let app = app.clone();
    let url = url.to_string();
    std::thread::spawn(move || {
        #[cfg(target_os = "macos")]
        let opener = "/usr/bin/open";
        #[cfg(target_os = "windows")]
        let opener = "explorer.exe";
        #[cfg(all(unix, not(target_os = "macos")))]
        let opener = "xdg-open";
        let result = Command::new(opener).arg(&url).status();
        if !matches!(result, Ok(status) if status.success()) {
            if let Some(window) = app.get_webview_window("main") {
                if let Ok(value) = serde_json::to_string(&url) {
                    let _ = window.eval(format!(
                        "window.dispatchEvent(new CustomEvent('mailite-link-failed', {{detail: {value}}}))"
                    ));
                }
            }
        }
    });
}

fn create_main_window(app: &tauri::AppHandle, port: u16) -> Result<(), String> {
    let url = tauri::Url::parse(&format!("http://127.0.0.1:{port}/"))
        .map_err(|error| format!("本地服务地址不合法：{error}"))?;
    let navigation_app = app.clone();
    let popup_app = app.clone();
    WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
        .title("轻邮 Mailite · Rust")
        .inner_size(1280.0, 820.0)
        .min_inner_size(960.0, 640.0)
        // 让 WebView 将文件拖放交给页面处理，写信窗口才能收到原始文件。
        .disable_drag_drop_handler()
        // 主窗口只允许停留或跳转到本机服务，外部链接交给系统浏览器。
        .on_navigation(move |target| {
            if local_navigation(target, port) {
                return true;
            }
            open_external(&navigation_app, target);
            false
        })
        .on_new_window(move |target, _features| {
            open_external(&popup_app, &target);
            tauri::webview::NewWindowResponse::Deny
        })
        .build()
        .map_err(|error| format!("无法创建应用窗口：{error}"))?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(debug_assertions)]
    if std::env::args().nth(1).as_deref() == Some("--serve") {
        let mut args = std::env::args().skip(2);
        let requested: u16 = args.next().unwrap().parse().expect("端口无效");
        let public = PathBuf::from(args.next().expect("缺少前端资源路径"));
        let store = Arc::new(Mutex::new(ConfigStore::open(None).expect("配置初始化失败")));
        let port = if TcpListener::bind(("127.0.0.1", requested)).is_ok() {
            requested
        } else {
            pick_port()
        };
        let _gateway = native::start(port, public, store).expect("启动 Rust 服务失败");
        assert!(wait_until_ready(port));
        println!("轻邮 Mailite 已启动：http://127.0.0.1:{port}");
        loop {
            std::thread::park();
        }
    }

    let store = ConfigStore::open(None).expect("初始化配置失败");

    let app = tauri::Builder::default()
        .manage(AppState {
            store: Arc::new(Mutex::new(store)),
        })
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(updates::Updates::default())
        .invoke_handler(tauri::generate_handler![
            list_accounts,
            set_unread_badge,
            updates::check_update,
            updates::download_update,
            updates::cancel_update,
            updates::install_update
        ])
        .setup(|app| {
            let port = pick_port();
            // The WebView runs on a random loopback port. Grant only this origin our commands.
            let capability = serde_json::json!({
                "identifier": "mailite-loopback",
                "windows": ["main"],
                "local": false,
                "remote": { "urls": [format!("http://127.0.0.1:{port}/")] },
                "permissions": ["mailite-desktop"]
            })
            .to_string();
            app.add_capability(capability.as_str())?;
            #[cfg(debug_assertions)]
            let public = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../public");
            #[cfg(not(debug_assertions))]
            let public = app.path().resource_dir()?.join("public");
            let gateway = native::start(port, public, app.state::<AppState>().store.clone())?;
            if !wait_until_ready(port) {
                return Err("本地服务启动超时。".into());
            }
            app.manage(ServerState {
                port,
                _gateway: gateway,
            });
            create_main_window(app.handle(), port)?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("启动轻邮桌面端失败");

    app.run(|app_handle, event| match event {
        #[cfg(target_os = "macos")]
        RunEvent::Reopen {
            has_visible_windows,
            ..
        } => {
            if !has_visible_windows {
                if let Some(state) = app_handle.try_state::<ServerState>() {
                    if let Some(window) = app_handle.get_webview_window("main") {
                        let _ = window.show();
                        let _ = window.set_focus();
                    } else {
                        let _ = create_main_window(app_handle, state.port);
                    }
                }
            }
        }
        _ => {}
    });
}

#[cfg(test)]
mod link_tests {
    use super::*;

    #[test]
    fn restrict_navigation_and_preserve_signed_links() {
        let local = tauri::Url::parse("http://127.0.0.1:3789/").unwrap();
        assert!(local_navigation(&local, 3789));
        assert!(!local_navigation(&local, 3790));
        for value in [
            "https://example.com/stop?a=x%2By&b=2#confirm",
            "http://example.com/",
            "mailto:stop@example.com?subject=unsubscribe",
        ] {
            let url = tauri::Url::parse(value).unwrap();
            assert!(external_allowed(&url));
            assert!(!local_navigation(&url, 3789));
            assert_eq!(url.as_str(), value);
        }
        for value in [
            "file:///tmp/test",
            "javascript:void(0)",
            "data:text/plain,test",
            "mailto:a%0ab",
        ] {
            assert!(!external_allowed(&tauri::Url::parse(value).unwrap()));
        }
    }
}
