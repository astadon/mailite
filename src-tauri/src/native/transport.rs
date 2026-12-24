use super::api::{string, Files};
use super::*;
use crate::config::ServerConfig;
use lettre::{
    message::{Attachment, Mailbox, Mailboxes, MultiPart, SinglePart},
    Message,
};
use native_tls::{TlsConnector, TlsStream};
use std::sync::Mutex as StdMutex;
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::{TcpStream, ToSocketAddrs},
    time::Instant,
};

type Tls = TlsStream<TcpStream>;
pub type Session = imap::Session<Tls>;
type Proxy = (String, u16, bool);

static PROXY_CACHE: StdMutex<Option<(Instant, Option<Proxy>)>> = StdMutex::new(None);
const PROXY_CACHE_TTL: Duration = Duration::from_secs(5);

pub fn clear_proxy_cache() {
    *PROXY_CACHE.lock().unwrap_or_else(|e| e.into_inner()) = None;
}

fn system_proxy() -> Option<Proxy> {
    {
        let guard = PROXY_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((at, cached)) = guard.as_ref() {
            if at.elapsed() < PROXY_CACHE_TTL {
                return cached.clone();
            }
        }
    }
    let detected = detect_system_proxy();
    *PROXY_CACHE.lock().unwrap_or_else(|e| e.into_inner()) =
        Some((Instant::now(), detected.clone()));
    detected
}

fn detect_system_proxy() -> Option<Proxy> {
    #[cfg(target_os = "macos")]
    if let Ok(out) = std::process::Command::new("/usr/sbin/scutil")
        .arg("--proxy")
        .output()
    {
        let data = String::from_utf8_lossy(&out.stdout);
        let map: HashMap<_, _> = data
            .lines()
            .filter_map(|l| l.trim().split_once(" : "))
            .collect();
        for key in ["SOCKS", "HTTPS", "HTTP"] {
            if map.get(format!("{key}Enable").as_str()) == Some(&"1") {
                return Some((
                    map.get(format!("{key}Proxy").as_str())?.to_string(),
                    map.get(format!("{key}Port").as_str())?.parse().ok()?,
                    key == "SOCKS",
                ));
            }
        }
    }
    #[cfg(windows)]
    {
        let read = |name: &str| {
            std::process::Command::new("reg")
                .args([
                    "query",
                    r"HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings",
                    "/v",
                    name,
                ])
                .output()
                .ok()
                .and_then(|o| {
                    String::from_utf8_lossy(&o.stdout)
                        .split_whitespace()
                        .last()
                        .map(String::from)
                })
        };
        if read("ProxyEnable").as_deref() == Some("0x1") {
            if let Some(server) = read("ProxyServer") {
                for entry in server.split(';') {
                    let (typ, addr) = entry.split_once('=').unwrap_or(("http", entry));
                    if let Some((host, port)) = addr.rsplit_once(':') {
                        if let Ok(p) = port.parse() {
                            return Some((host.into(), p, typ == "socks"));
                        }
                    }
                }
            }
        }
    }
    for k in [
        "ALL_PROXY",
        "all_proxy",
        "HTTPS_PROXY",
        "https_proxy",
        "HTTP_PROXY",
        "http_proxy",
    ] {
        if let Ok(v) = std::env::var(k) {
            if let Ok(url) = tauri::Url::parse(&v) {
                if matches!(url.scheme(), "http" | "socks5" | "socks5h") {
                    return Some((
                        url.host_str()?.into(),
                        url.port_or_known_default()?,
                        url.scheme().starts_with("socks"),
                    ));
                }
            }
        }
    }
    None
}
fn applies(a: &PublicAccount, o: &Value) -> bool {
    match string(&o["scope"]) {
        "all" => {}
        "selected"
            if o["proxyAccounts"]
                .as_array()
                .is_some_and(|ids| ids.iter().any(|x| x == &a.id)) => {}
        "selected" => return false,
        _ if a.provider != "gmail" => return false,
        _ => {}
    }
    true
}
fn proxy(a: &PublicAccount, o: &Value) -> Option<Proxy> {
    if !applies(a, o) {
        return None;
    }
    match string(&o["proxy"]) {
        "direct" => None,
        "http" | "socks5" => Some((
            string(&o["host"]).into(),
            o["port"].as_u64().unwrap_or(7890) as u16,
            o["proxy"] == "socks5",
        )),
        _ => system_proxy(),
    }
}
fn io_error(_: std::io::Error) -> String {
    "邮件服务器连接已断开或超时。".into()
}
fn line(r: &mut impl BufRead) -> Result<String> {
    let mut buf = String::new();
    if r.take(8192).read_line(&mut buf).map_err(io_error)? == 0 || !buf.ends_with('\n') {
        return Err("服务器响应不完整。".into());
    }
    Ok(buf)
}
fn dial(c: &ServerConfig, o: &Value, proxy: Option<&Proxy>) -> Result<TcpStream> {
    let timeout = Duration::from_secs(o["timeout"].as_u64().unwrap_or(20).clamp(5, 60));
    let (h, p) = proxy
        .map(|(h, p, _)| (h.as_str(), *p))
        .unwrap_or((&c.host, c.port));
    let mut ips = (h, p)
        .to_socket_addrs()
        .map_err(|_| "无法解析服务器地址")?
        .collect::<Vec<_>>();
    ips.sort_by_key(|x| x.is_ipv6() != (o["ip"] == "ipv6"));
    let start = Instant::now();
    let mut socket = ips
        .iter()
        .find_map(|ip| {
            TcpStream::connect_timeout(
                ip,
                timeout
                    .saturating_sub(start.elapsed())
                    .min(Duration::from_secs(6)),
            )
            .ok()
        })
        .ok_or("连接服务器超时，请检查代理设置。")?;
    socket.set_read_timeout(Some(timeout)).map_err(io_error)?;
    socket.set_write_timeout(Some(timeout)).map_err(io_error)?;
    if let Some((_, _, socks)) = proxy {
        if *socks {
            socket.write_all(&[5, 1, 0]).map_err(io_error)?;
            let mut head = [0; 4];
            socket.read_exact(&mut head[..2]).map_err(io_error)?;
            if head[..2] != [5, 0] || c.host.len() > 255 {
                return Err("SOCKS5 代理验证失败".into());
            }
            let mut buf = vec![5, 1, 0, 3, c.host.len() as u8];
            buf.extend(c.host.as_bytes());
            buf.extend(c.port.to_be_bytes());
            socket.write_all(&buf).map_err(io_error)?;
            socket.read_exact(&mut head).map_err(io_error)?;
            if head[..2] != [5, 0] {
                return Err("SOCKS5 代理连接失败".into());
            }
            let len = match head[3] {
                1 => 4,
                4 => 16,
                3 => {
                    socket.read_exact(&mut head[..1]).map_err(io_error)?;
                    head[0] as usize
                }
                _ => return Err("代理响应无效".into()),
            };
            socket.read_exact(&mut vec![0; len + 2]).map_err(io_error)?;
        } else {
            let target = format!("{}:{}", c.host, c.port);
            write!(
                socket,
                "CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n\r\n"
            )
            .map_err(io_error)?;
            let mut reader = BufReader::new(&mut socket);
            if line(&mut reader)?.split_whitespace().nth(1) != Some("200") {
                return Err("HTTP 代理拒绝连接。".into());
            }
            for _ in 0..100 {
                if line(&mut reader)?.trim().is_empty() {
                    return Ok(socket);
                }
            }
            return Err("代理响应过长".into());
        }
    }
    Ok(socket)
}
fn smtp_reply(r: &mut impl BufRead) -> Result<(u16, String)> {
    let mut text = String::new();
    for _ in 0..100 {
        let l = line(r)?;
        text.push_str(&l);
        if l.as_bytes().get(3) == Some(&b' ') {
            return Ok((
                l.get(..3)
                    .ok_or("SMTP 响应无效")?
                    .parse()
                    .map_err(|_| "SMTP 响应无效")?,
                text,
            ));
        }
    }
    Err("SMTP 响应过长".into())
}
fn open_with_socket(
    a: &PublicAccount,
    o: &Value,
    outgoing: bool,
) -> Result<(Tls, TcpStream, &'static str)> {
    let c = if outgoing { &a.smtp } else { &a.imap };
    if c.host.contains(['\r', '\n', '\0']) {
        return Err("无效地址".into());
    }
    let via = proxy(a, o);
    if applies(a, o) && matches!(string(&o["proxy"]), "" | "system") && via.is_none() {
        return Err("未检测到系统静态代理，请设置代理或选择直连。".into());
    }
    let mut route = if via.is_some() { "proxy" } else { "direct" };
    let mut result = dial(c, o, via.as_ref());
    for _ in 0..o["retries"].as_u64().unwrap_or(1).min(3) {
        if result.is_ok() {
            break;
        }
        result = dial(c, o, via.as_ref());
    }
    if result.is_err()
        && applies(a, o)
        && o["proxy"] == "direct"
        && via.is_none()
        && o["fallbackProxy"] == true
    {
        if let Some(backup) = system_proxy() {
            result = dial(c, o, Some(&backup));
            route = "fallback";
        }
    }
    let mut tcp = result?;
    if !c.secure {
        let mut r = BufReader::new(&mut tcp);
        if outgoing {
            if smtp_reply(&mut r)?.0 != 220 {
                return Err("SMTP 服务不可用".into());
            }
            r.get_mut()
                .write_all(b"EHLO mailite.local\r\n")
                .map_err(io_error)?;
            if smtp_reply(&mut r)?.0 != 250 {
                return Err("SMTP 问候失败".into());
            }
            r.get_mut().write_all(b"STARTTLS\r\n").map_err(io_error)?;
            if smtp_reply(&mut r)?.0 != 220 {
                return Err("SMTP 拒绝升级加密".into());
            }
        } else {
            if !line(&mut r)?.starts_with("* OK") {
                return Err("IMAP 服务不可用".into());
            }
            r.get_mut()
                .write_all(b"A0 STARTTLS\r\n")
                .map_err(io_error)?;
            if !line(&mut r)?.to_uppercase().starts_with("A0 OK ") {
                return Err("IMAP 拒绝升级加密".into());
            }
        }
    }
    let handle = tcp.try_clone().map_err(io_error)?;
    let tls = TlsConnector::new()
        .map_err(|_| "初始化 TLS 失败")?
        .connect(&c.host, tcp)
        .map_err(|_| "邮件服务器 TLS 握手失败，请检查网络或证书。")?;
    Ok((tls, handle, route))
}

fn open(a: &PublicAccount, o: &Value, outgoing: bool) -> Result<(Tls, &'static str)> {
    let (tls, _, route) = open_with_socket(a, o, outgoing)?;
    Ok((tls, route))
}

pub fn connect_interruptible(
    s: &Service,
    a: &PublicAccount,
    password: &str,
    o: &Value,
) -> Result<(Session, TcpStream)> {
    let now = Instant::now();
    let (tls, handle, route) = open_with_socket(a, o, false)?;
    let mut client = imap::Client::new(tls);
    if a.imap.secure {
        client.read_greeting().map_err(|_| "IMAP 问候失败")?;
    } else {
        client.greeting_read = true;
    }
    let mut session = client
        .login(&a.email, password)
        .map_err(|_| "IMAP 登录失败，请检查授权码和 IMAP 设置。")?;
    if matches!(a.provider.as_str(), "163" | "126") {
        let _ = session.run_command_and_check_ok(format!(
            r#"ID ("name" "Mailite" "version" "{}" "vendor" "Mailite")"#,
            env!("CARGO_PKG_VERSION")
        ));
    }
    let mut stats = s.stats.lock().unwrap_or_else(|e| e.into_inner());
    stats[&a.id]["route"] = json!(route);
    stats[&a.id]["elapsed"] = json!(now.elapsed().as_millis());
    Ok((session, handle))
}

pub fn connect(s: &Service, a: &PublicAccount, password: &str, o: &Value) -> Result<Session> {
    connect_interruptible(s, a, password, o).map(|(session, _)| session)
}
fn split_recipients(raw: &str) -> Vec<String> {
    let mut parts = Vec::new();
    let mut current = String::new();
    let mut quoted = false;
    let mut escaped = false;
    for ch in raw.chars() {
        if escaped {
            current.push(ch);
            escaped = false;
            continue;
        }
        if quoted && ch == '\\' {
            current.push(ch);
            escaped = true;
            continue;
        }
        if ch == '"' {
            quoted = !quoted;
            current.push(ch);
            continue;
        }
        if !quoted && matches!(ch, ',' | ';' | '，' | '；') {
            let trimmed = current.trim();
            if !trimmed.is_empty() {
                parts.push(trimmed.to_owned());
            }
            current.clear();
        } else {
            current.push(ch);
        }
    }
    let trimmed = current.trim();
    if !trimmed.is_empty() {
        parts.push(trimmed.to_owned());
    }
    parts
}

fn normalize_msg_id(raw: &str) -> Option<String> {
    let clean = raw
        .trim()
        .trim_start_matches('<')
        .trim_end_matches('>')
        .trim();
    if clean.is_empty()
        || clean.len() > 512
        || !clean.contains('@')
        || clean
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '<' | '>'))
    {
        return None;
    }
    Some(format!("<{clean}>"))
}

fn compose(a: &PublicAccount, v: &Value, files: Files) -> Result<Message> {
    let mut msg = Message::builder().from(Mailbox::new(
        Some(a.label.clone()),
        a.email.parse().map_err(|_| "发件地址错误")?,
    ));
    for k in ["to", "cc", "bcc"] {
        let raw = string(&v[k]).trim();
        if raw.is_empty() {
            continue;
        }
        if raw.contains(['\r', '\n']) {
            return Err("收件地址错误".into());
        }
        for entry in split_recipients(raw) {
            for address in entry
                .parse::<Mailboxes>()
                .map_err(|_| "收件地址格式不正确")?
            {
                msg = match k {
                    "cc" => msg.cc(address),
                    "bcc" => msg.bcc(address),
                    _ => msg.to(address),
                }
            }
        }
    }
    let subject = string(&v["subject"]);
    if subject.contains(['\r', '\n']) || a.label.contains(['\r', '\n']) {
        return Err("标题或发件人包含换行符".into());
    }
    msg = msg.subject(subject);
    if let Some(reply_id) = v["inReplyTo"].as_str().and_then(normalize_msg_id) {
        msg = msg.in_reply_to(reply_id);
    }
    let refs: Vec<String> = match &v["references"] {
        Value::Array(items) => items
            .iter()
            .filter_map(Value::as_str)
            .filter_map(normalize_msg_id)
            .take(32)
            .collect(),
        Value::String(s) => s
            .split_whitespace()
            .filter_map(normalize_msg_id)
            .take(32)
            .collect(),
        _ => Vec::new(),
    };
    if !refs.is_empty() {
        msg = msg.references(refs.join(" "));
    }
    let text = string(&v["text"]).to_owned();
    if files.is_empty() {
        msg.singlepart(SinglePart::plain(text))
    } else {
        let mut body = MultiPart::mixed().singlepart(SinglePart::plain(text));
        for (name, ty, data) in files {
            let safe = name.replace(['\r', '\n', '"', '/', '\\'], "_");
            body = body.singlepart(
                Attachment::new(safe).body(
                    data,
                    ty.parse()
                        .unwrap_or_else(|_| "application/octet-stream".parse().unwrap()),
                ),
            );
        }
        msg.multipart(body)
    }
    .map_err(|_| "请检查收件地址和邮件内容。".into())
}
pub fn smtp(
    a: &PublicAccount,
    secret: &str,
    o: &Value,
    input: Option<(&Value, Files)>,
) -> Result<()> {
    let msg = input.map(|(v, f)| compose(a, v, f)).transpose()?;
    let (stream, _) = open(a, o, true)?;
    submit(stream, a.smtp.secure, &a.email, secret, msg)
}
fn submit<T: Read + Write>(
    stream: T,
    greeting: bool,
    email: &str,
    secret: &str,
    msg: Option<Message>,
) -> Result<()> {
    use base64::{engine::general_purpose::STANDARD as b64, Engine};
    let mut r = BufReader::new(stream);
    if greeting && smtp_reply(&mut r)?.0 != 220 {
        return Err("SMTP 服务不可用".into());
    }
    let mut cmd = |line: &str, ok: &[u16]| -> Result<String> {
        write!(r.get_mut(), "{line}\r\n").map_err(io_error)?;
        let (code, response) = smtp_reply(&mut r)?;
        if !ok.contains(&code) {
            return Err(format!("SMTP 请求被拒绝（{code}），请检查账号或收件地址。"));
        }
        Ok(response)
    };
    let extensions = cmd("EHLO mailite.local", &[250])?.to_uppercase();
    if extensions.contains("PLAIN") {
        cmd(
            &format!("AUTH PLAIN {}", b64.encode(format!("\0{email}\0{secret}"))),
            &[235],
        )?;
    } else {
        cmd("AUTH LOGIN", &[334])?;
        cmd(&b64.encode(email), &[334])?;
        cmd(&b64.encode(secret), &[235])?;
    }
    if let Some(mail) = msg {
        cmd(&format!("MAIL FROM:<{email}>"), &[250])?;
        for address in mail.envelope().to() {
            cmd(&format!("RCPT TO:<{address}>"), &[250, 251])?;
        }
        cmd("DATA", &[354])?;
        let raw = mail.formatted();
        let mut wire = Vec::with_capacity(raw.len() + 5);
        for line in raw.split_inclusive(|b| *b == b'\n') {
            if line.starts_with(b".") {
                wire.push(b'.');
            }
            wire.extend_from_slice(line);
        }
        if !raw.ends_with(b"\r\n") {
            wire.extend_from_slice(b"\r\n");
        }
        wire.extend_from_slice(b".\r\n");
        r.get_mut().write_all(&wire).map_err(io_error)?;
        if smtp_reply(&mut r)
            .map_err(|_| "发送结果无法确认，请先检查已发送邮件。")?
            .0
            != 250
        {
            return Err("SMTP 未接受邮件".into());
        }
    }
    let _ = r.get_mut().write_all(b"QUIT\r\n");
    Ok(())
}
#[test]
fn loopback_smtp() {
    use std::net::TcpListener;
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = l.local_addr().unwrap();
    let thread = std::thread::spawn(move || {
        let mut r = BufReader::new(l.accept().unwrap().0);
        r.get_mut()
            .set_read_timeout(Some(Duration::from_secs(4)))
            .unwrap();
        r.get_mut().write_all(b"220 test\r\n").unwrap();
        for (expected, response) in [
            ("EHLO", "250 AUTH PLAIN"),
            ("AUTH PLAIN", "235 ok"),
            ("MAIL FROM", "250 ok"),
            ("RCPT TO:<recv@example.com>", "250 ok"),
            ("RCPT TO:<hidden@example.com>", "250 ok"),
            ("DATA", "354 ready"),
        ] {
            assert!(line(&mut r).unwrap().starts_with(expected));
            write!(r.get_mut(), "{response}\r\n").unwrap();
        }
        let mut text = String::new();
        loop {
            let l = line(&mut r).unwrap();
            if l == ".\r\n" {
                break;
            }
            text.push_str(&l)
        }
        assert!(!text.contains("hidden@example.com"));
        assert!(text.contains("file.bin"));
        assert!(text.contains("AP8B"));
        r.get_mut().write_all(b"250 sent\r\n").unwrap();
    });
    let server = ServerConfig {
        host: "localhost".into(),
        port: 465,
        secure: true,
    };
    let a = PublicAccount {
        id: "id".into(),
        email: "sender@example.com".into(),
        provider: "custom".into(),
        imap: server.clone(),
        smtp: server,
        label: "测试".into(),
        signature: String::new(),
        created_at: String::new(),
    };
    let msg=compose(&a,&json!({"to":"recv@example.com","bcc":"hidden@example.com","subject":"测试","text":"hello"}),vec![("file.bin".into(),"application/octet-stream".into(),vec![0,255,1])]).unwrap();
    submit(
        TcpStream::connect(addr).unwrap(),
        true,
        &a.email,
        "mock",
        Some(msg),
    )
    .unwrap();
    thread.join().unwrap();

    let threaded = compose(
        &a,
        &json!({
            "to": r#""张三；研发" <z@example.com>; "Doe, Taylor" <t@example.com>"#,
            "subject": "Re: 测试",
            "text": "reply",
            "inReplyTo": "<parent@example.com>",
            "references": ["<root@example.com>", "<parent@example.com>"]
        }),
        vec![],
    )
    .unwrap();
    let wire = String::from_utf8(threaded.formatted()).unwrap();
    assert!(wire.contains("In-Reply-To: <parent@example.com>"), "{wire}");
    assert!(
        wire.contains("References: <root@example.com> <parent@example.com>"),
        "{wire}"
    );
    assert_eq!(threaded.envelope().to().len(), 2);
}
