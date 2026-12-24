// Public API contract. Reject unknown paths and methods before dispatch.
use axum::http::{Method, StatusCode};
pub fn check(path: &str, method: &Method) -> Result<(), StatusCode> {
    let parts: Vec<_> = path.split('/').skip(2).collect();
    if parts
        .iter()
        .any(|p| p.is_empty() || matches!(*p, "." | ".."))
    {
        return Err(StatusCode::NOT_FOUND);
    }
    let allowed = match parts.as_slice() {
        ["health" | "session" | "inbox-events"]
        | ["network", "stats"]
        | ["settings", "info"]
        | ["accounts", _, "folders" | "messages"]
        | ["accounts", _, "messages", _]
        | ["accounts", _, "messages", _, "raw"]
        | ["accounts", _, "messages", _, "attachments", _] => method == Method::GET,
        ["notifications"]
        | ["network", "reset"]
        | ["accounts", _, "test" | "send"]
        | ["accounts", _, "folders", "read"]
        | ["accounts", _, "messages", _, "flags" | "delete" | "move"] => method == Method::POST,
        ["accounts"] => matches!(*method, Method::GET | Method::POST),
        ["accounts", _] => matches!(*method, Method::PUT | Method::DELETE),
        ["cache"] => matches!(*method, Method::GET | Method::DELETE),
        ["contacts"] => matches!(*method, Method::GET | Method::PUT | Method::DELETE),
        ["drafts"] => matches!(*method, Method::GET | Method::PUT | Method::DELETE),
        ["preferences"] => matches!(*method, Method::GET | Method::PUT),
        _ => return Err(StatusCode::NOT_FOUND),
    };
    if allowed {
        Ok(())
    } else {
        Err(StatusCode::METHOD_NOT_ALLOWED)
    }
}
#[test]
fn route_contract() {
    for path in [
        "messages/5/raw",
        "messages/5/attachments/0",
        "messages/5",
        "folders",
        "messages",
    ] {
        assert!(check(&format!("/api/accounts/a/{path}"), &Method::GET).is_ok());
    }
    for id in ["batch", "7"] {
        for op in ["flags", "move", "delete"] {
            let path = format!("/api/accounts/a/messages/{id}/{op}");
            assert!(check(&path, &Method::POST).is_ok());
            assert_eq!(
                check(&path, &Method::GET),
                Err(StatusCode::METHOD_NOT_ALLOWED)
            );
        }
    }
    assert_eq!(
        check("/api/unknown", &Method::GET),
        Err(StatusCode::NOT_FOUND)
    );
}
