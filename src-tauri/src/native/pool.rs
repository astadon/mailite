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

// A connection can disappear during the first FETCH, even after a successful
// login. Only replay side-effect-free operations, once, on a new session.
pub(super) fn read_with_recovery<T>(
    method: &Method,
    path: &[&str],
    p: &Params,
    mut attempt: impl FnMut(&Params) -> Result<T>,
) -> Result<(T, bool)> {
    let safe = method == Method::GET
        && match path {
            ["folders"]
            | ["messages"]
            | ["messages", _, "raw"]
            | ["messages", _, "attachments", _] => true,
            ["messages", _] => get(p, "peek") == "1" || get(p, "prefetch") == "1",
            _ => false,
        };
    match attempt(p) {
        Ok(value) => Ok((value, false)),
        Err(e) if safe && e == LOST => {
            let mut retry = p.clone();
            // The fast list already fills in missing snippets asynchronously.
            if path == ["messages"] && get(p, "fast") == "1" && !p.contains_key("previews") {
                retry.insert("headersOnly".into(), "1".into());
                retry.insert("recovered".into(), "1".into());
            }
            std::thread::sleep(Duration::from_millis(250));
            attempt(&retry).map(|value| (value, true))
        }
        Err(e) => Err(e),
    }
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
        for (method, path, reason, calls) in [
            (Method::GET, list.as_slice(), LOST, 2),
            (Method::POST, flags.as_slice(), LOST, 1),
            (Method::GET, body.as_slice(), LOST, 1),
            (Method::GET, list.as_slice(), "权限不足", 1),
        ] {
            let mut count = 0;
            let result = read_with_recovery(&method, path, &p, |_| {
                count += 1;
                Err::<(), _>(reason.to_string())
            });
            assert_eq!(result.unwrap_err(), reason);
            assert_eq!(count, calls);
        }
    }
}
