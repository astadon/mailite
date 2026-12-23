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

fn send_with(v: Value, os: &str, run: impl FnOnce(&mut Command) -> bool) -> Option<Value> {
    let (title, body) = clean(&v)?;
    let mut cmd = match os {
        "macos" => {
            let mut c = Command::new("/usr/bin/osascript");
            c.args(["-e","on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run","--"]);
            c
        }
        "linux" => {
            let mut c = Command::new("notify-send");
            c.arg("--");
            c
        }
        _ => return Some(json!({"sent":false,"reason":"unsupported"})),
    };
    Some(if run(cmd.args([title, body])) {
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
    assert_eq!(
        send_with(data, "windows", |_| unreachable!()).unwrap()["reason"],
        "unsupported"
    );
}
