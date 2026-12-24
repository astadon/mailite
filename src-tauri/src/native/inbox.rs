use super::*;
use std::net::{Shutdown, TcpStream};
use tokio::sync::{broadcast, mpsc};

#[derive(Default)]
struct HubState {
    subscribers: usize,
    running: bool,
    sockets: Vec<TcpStream>,
}

pub(super) struct InboxHub {
    tx: broadcast::Sender<String>,
    state: Mutex<HubState>,
}

impl InboxHub {
    pub fn new() -> Self {
        let (tx, _) = broadcast::channel(128);
        Self {
            tx,
            state: Mutex::new(HubState::default()),
        }
    }

    pub fn interrupt(&self) {
        let sockets = {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            std::mem::take(&mut st.sockets)
        };
        for socket in sockets {
            let _ = socket.shutdown(Shutdown::Both);
        }
    }

    fn register_socket(&self, socket: TcpStream) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.subscribers == 0 {
            let _ = socket.shutdown(Shutdown::Both);
            return;
        }
        st.sockets.push(socket);
    }

    fn has_subscribers(&self) -> bool {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .subscribers
            > 0
    }
}

pub(super) fn interrupt(s: &Service) {
    s.inbox.interrupt();
}

pub fn stream(s: Arc<Service>) -> Response {
    let mut sub = s.inbox.tx.subscribe();
    let should_start = {
        let mut st = s.inbox.state.lock().unwrap_or_else(|e| e.into_inner());
        st.subscribers += 1;
        if !st.running {
            st.running = true;
            true
        } else {
            false
        }
    };
    if should_start {
        let state = s.clone();
        tokio::spawn(async move { supervise(state).await });
    }
    let (tx, rx) = mpsc::channel::<Result<String, std::convert::Infallible>>(64);
    let hub_service = s.clone();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = tx.closed() => break,
                msg = sub.recv() => {
                    match msg {
                        Ok(line) => {
                            if tx.send(Ok(line)).await.is_err() {
                                break;
                            }
                        }
                        Err(broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(broadcast::error::RecvError::Closed) => break,
                    }
                }
            }
        }
        let drop_sockets = {
            let mut st = hub_service
                .inbox
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            st.subscribers = st.subscribers.saturating_sub(1);
            st.subscribers == 0
        };
        if drop_sockets {
            hub_service.inbox.interrupt();
        }
    });
    (
        [("content-type", "application/x-ndjson")],
        Body::from_stream(tokio_stream::wrappers::ReceiverStream::new(rx)),
    )
        .into_response()
}

async fn supervise(s: Arc<Service>) {
    let mut last = None;
    loop {
        if !s.inbox.has_subscribers() {
            let mut st = s.inbox.state.lock().unwrap_or_else(|e| e.into_inner());
            if st.subscribers == 0 {
                st.running = false;
                let sockets = std::mem::take(&mut st.sockets);
                drop(st);
                for socket in sockets {
                    let _ = socket.shutdown(Shutdown::Both);
                }
                return;
            }
        }
        let epoch = s.network.load(Ordering::Acquire);
        if last != Some(epoch) {
            if last.is_some() {
                s.inbox.interrupt();
            }
            last = Some(epoch);
            let (accounts, prefs) = {
                let store = s.store.lock().unwrap_or_else(|e| e.into_inner());
                (store.list_public_accounts(), store.preferences())
            };
            let o = &prefs["settings"];
            for a in accounts {
                if o["refresh"] == 0 || o["profiles"][&a.id]["sync"] == false {
                    continue;
                }
                let state = s.clone();
                let settings = o.clone();
                spawn_blocking(move || listen(state, a, settings, epoch));
            }
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

fn listen(s: Arc<Service>, a: PublicAccount, o: Value, epoch: u64) {
    let current = || s.inbox.has_subscribers() && s.network.load(Ordering::Acquire) == epoch;
    let send = |v: Value| {
        if !current() {
            return false;
        }
        let _ = s.inbox.tx.send(format!("{v}\n"));
        true
    };
    let mut backoff = 3;
    while current() {
        let started = std::time::Instant::now();
        let Ok((_, secret)) = s
            .store
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .credentials(&a.id)
        else {
            return;
        };
        if let Ok((mut c, handle)) = transport::connect_interruptible(&s, &a, &secret, &o) {
            s.inbox.register_socket(handle);
            if current() {
                if let Ok(inbox) = c.select("INBOX") {
                    if c.capabilities().is_ok_and(|caps| caps.has_str("IDLE")) {
                        if !send(json!({"id":a.id,"ready":true,"count":inbox.exists})) {
                            let _ = c.logout();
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
            let _ = c.logout();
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
