use serde_json::{json, Value};
use std::process::Command;

fn limit(s: &str, n: usize) -> String {
    let mut left = n;
    s.chars()
        .take_while(|c| {
            if c.len_utf16() <= left {
                left -= c.len_utf16();
                true
            } else {
                false
            }
        })
        .collect()
}
fn clean(v: &Value) -> Option<(String, String)> {
    let title = limit(
        &v["title"]
            .as_str()?
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" "),
        120,
    );
    let body = limit(
        v["body"]
            .as_str()
            .unwrap_or_default()
            .replace("\r\n", "\n")
            .replace('\r', "\n")
            .trim(),
        500,
    );
    (!title.is_empty() && !title.contains('\0') && !body.contains('\0')).then_some((title, body))
}
pub fn send(v: Value) -> Option<Value> {
    send_with(v, std::env::consts::OS, |cmd| {
        cmd.output().is_ok_and(|r| r.status.success())
    })
}

const WINDOWS_TOAST_SCRIPT: &str = concat!(
    "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null;",
    "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null;",
    "$t = [System.Security.SecurityElement]::Escape($env:MAILITE_NOTIFY_TITLE);",
    "$b = [System.Security.SecurityElement]::Escape($env:MAILITE_NOTIFY_BODY);",
    "$xml = New-Object Windows.Data.Xml.Dom.XmlDocument;",
    "$xml.LoadXml(\"<toast><visual><binding template='ToastText02'><text id='1'>$t</text><text id='2'>$b</text></binding></visual></toast>\");",
    "$toast = [Windows.UI.Notifications.ToastNotification]::new($xml);",
    "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Mailite').Show($toast)"
);

fn send_with(v: Value, os: &str, run: impl FnOnce(&mut Command) -> bool) -> Option<Value> {
    let (title, body) = clean(&v)?;
    let mut cmd = match os {
        "macos" => {
            let mut c = Command::new("/usr/bin/osascript");
            c.args([
                "-e",
                "on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run",
                "--",
                &title,
                &body,
            ]);
            c
        }
        "linux" => {
            let mut c = Command::new("notify-send");
            c.args(["--", &title, &body]);
            c
        }
        "windows" => {
            let mut c = Command::new("powershell.exe");
            c.args([
                "-NoProfile",
                "-NonInteractive",
                "-WindowStyle",
                "Hidden",
                "-Command",
                WINDOWS_TOAST_SCRIPT,
            ])
            .env("MAILITE_NOTIFY_TITLE", &title)
            .env("MAILITE_NOTIFY_BODY", &body);
            c
        }
        _ => return Some(json!({"sent":false,"reason":"unsupported"})),
    };
    Some(if run(&mut cmd) {
        json!({"sent":true})
    } else {
        json!({"sent":false,"reason":"failed"})
    })
}
#[test]
fn text_limits() {
    assert!(clean(&json!({"title":"  "})).is_none());
    assert_eq!(
        clean(&json!({"title":" a\n b ","body":" x\r\ny "})),
        Some(("a b".into(), "x\ny".into()))
    );
    assert_eq!(limit(&"😄".repeat(100), 119).encode_utf16().count(), 118);
}

#[test]
fn notification_delivery() {
    let data = json!({"title":"-test", "body":"Quoted 'text' 😄"});
    for (os, program, success) in [
        ("macos", "/usr/bin/osascript", true),
        ("linux", "notify-send", false),
    ] {
        let result = send_with(data.clone(), os, |cmd| {
            assert_eq!(cmd.get_program(), program);
            let args = cmd.get_args().collect::<Vec<_>>();
            assert_eq!(
                &args[args.len() - 3..],
                &["--", "-test", "Quoted 'text' 😄"]
            );
            success
        })
        .unwrap();
        assert_eq!(result["sent"], success);
    }
    let win = send_with(data.clone(), "windows", |cmd| {
        assert_eq!(cmd.get_program(), "powershell.exe");
        let envs: std::collections::HashMap<_, _> = cmd
            .get_envs()
            .filter_map(|(k, v)| Some((k.to_str()?, v?.to_str()?)))
            .collect();
        assert_eq!(envs.get("MAILITE_NOTIFY_TITLE"), Some(&"-test"));
        assert_eq!(envs.get("MAILITE_NOTIFY_BODY"), Some(&"Quoted 'text' 😄"));
        true
    })
    .unwrap();
    assert_eq!(win["sent"], true);
    assert_eq!(
        send_with(data, "freebsd", |_| unreachable!()).unwrap()["reason"],
        "unsupported"
    );
}
