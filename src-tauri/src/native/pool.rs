use super::{
    api::{get, Params},
    *,
};
use std::time::Instant;

pub(super) struct Connection {
    pub session: transport::Session,
    pub used: Instant,
    pub selected: Option<(String, imap::types::Mailbox)>,
}

#[derive(Clone, Copy, Eq, PartialEq, Debug, Hash)]
pub(super) enum Lane {
    Body,
    List,
    Write,
    Folders,
}

pub(super) fn lane(path: &[&str], method: &Method) -> Lane {
    match (method, path) {
        (&Method::GET, ["folders"]) => Lane::Folders,
        (&Method::GET, ["messages"]) => Lane::List,
        (&Method::GET, _) => Lane::Body,
        _ => Lane::Write,
    }
}

// A SELECT snapshot contains an outdated EXISTS count. Reuse it only for
// UID-addressed commands in the same mailbox epoch, never sequence pagination.
pub(super) fn reusable(
    path: &[&str],
    p: &Params,
    folder: &str,
    expected: &str,
    selected: &Option<(String, imap::types::Mailbox)>,
) -> bool {
    let uid_only = matches!(
        path,
        ["messages", _, "flags"]
            | ["messages", _]
            | ["messages", _, "raw"]
            | ["messages", _, "attachments", _]
    ) || (path == ["messages"]
        && !get(p, "previews").is_empty()
        && !p.contains_key("afterUid"));
    uid_only
        && expected.parse::<u32>().is_ok_and(|v| {
            v > 0
                && selected
                    .as_ref()
                    .is_some_and(|(name, m)| name == folder && m.uid_validity == Some(v))
        })
}

pub(super) const LOST: &str = "IMAP 连接已断开，请重试。";

pub(super) fn retry(reused: bool, method: &Method, path: &[&str], p: &Params, error: &str) -> bool {
    reused
        && method == Method::GET
        && error == LOST
        && (path.len() != 2 || get(p, "peek") == "1" || get(p, "prefetch") == "1")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn independent_connections_and_safe_retry() {
        let list = ["messages"];
        let body = ["messages", "5"];
        let flags = ["messages", "5", "flags"];
        assert_ne!(lane(&list, &Method::GET), lane(&flags, &Method::POST));
        assert_ne!(lane(&list, &Method::GET), lane(&body, &Method::GET));
        assert_ne!(lane(&list, &Method::GET), lane(&["folders"], &Method::GET));
        let p = Params::new();
        assert!(retry(true, &Method::GET, &list, &p, LOST));
        assert!(!retry(false, &Method::GET, &list, &p, LOST));
        assert!(!retry(true, &Method::POST, &flags, &p, LOST));
        assert!(!retry(true, &Method::GET, &body, &p, LOST));
        assert!(!retry(true, &Method::GET, &list, &p, "权限不足"));
    }
}
