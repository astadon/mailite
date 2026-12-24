use super::*;
use tokio::sync::mpsc;
type Sender = mpsc::Sender<Result<String, std::convert::Infallible>>;
pub fn stream(s: Arc<Service>) -> Response {
    let (tx, rx) = mpsc::channel(128);
    tokio::spawn(async move {
        let mut last = None;
        let mut active = Vec::new();
        while !tx.is_closed() {
            let epoch = s.network.load(Ordering::Acquire);
            if last != Some(epoch) {
                last = Some(epoch);
                active.clear();
                let (accounts, prefs) = {
                    let store = s.store.lock().unwrap();
                    (store.list_public_accounts(), store.preferences())
                };
                let o = &prefs["settings"];
                for a in accounts {
                    if o["refresh"] == 0 || o["profiles"][&a.id]["sync"] == false {
                        continue;
                    }
                    let state = s.clone();
                    let send = tx.clone();
                    let settings = o.clone();
                    active.push(spawn_blocking(move || {
                        listen(state, a, settings, epoch, send)
                    }));
                }
            }
            tokio::select! {_=tx.closed()=>break,_=tokio::time::sleep(Duration::from_secs(2))=>{}}
        }
    });
    (
        [("content-type", "application/x-ndjson")],
        Body::from_stream(tokio_stream::wrappers::ReceiverStream::new(rx)),
    )
        .into_response()
}
fn listen(s: Arc<Service>, a: PublicAccount, o: Value, epoch: u64, tx: Sender) {
    let current = || !tx.is_closed() && s.network.load(Ordering::Acquire) == epoch;
    let send = |v: Value| current() && tx.blocking_send(Ok(format!("{v}\n"))).is_ok();
    let mut backoff = 3;
    while current() {
        let started = std::time::Instant::now();
        let Ok((_, secret)) = s.store.lock().unwrap().credentials(&a.id) else {
            return;
        };
        if let Ok(mut c) = transport::connect(&s, &a, &secret, &o) {
            if let Ok(inbox) = c.select("INBOX") {
                if c.capabilities().is_ok_and(|caps| caps.has_str("IDLE")) {
                    if !send(json!({"id":a.id,"ready":true,"count":inbox.exists})) {
                        return;
                    }
                    while current() {
                        let result = c
                            .idle()
                            .timeout(Duration::from_secs(45))
                            .keepalive(false)
                            .wait_while(|event| {
                                use imap::types::UnsolicitedResponse::*;
                                match event {
                                    Exists(count) => {
                                        send(json!({"id":a.id,"count":count}));
                                    }
                                    Fetch { .. } | Expunge(_) | Vanished { .. } => {
                                        send(json!({"id":a.id,"reconcile":true}));
                                    }
                                    _ => {}
                                }
                                current()
                            });
                        if result.is_err() {
                            break;
                        }
                    }
                }
            }
        }
        if !send(json!({"id":a.id,"disconnected":true})) {
            return;
        }
        if started.elapsed() > Duration::from_secs(60) {
            backoff = 3;
        }
        for _ in 0..backoff {
            if !current() {
                return;
            }
            std::thread::sleep(Duration::from_secs(1));
        }
        backoff = (backoff * 2).min(60);
    }
}
