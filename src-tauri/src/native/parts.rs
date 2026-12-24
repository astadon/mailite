// Fetch ordinary multipart messages without transferring unrelated attachments.
// A section is always derived from the server's BODYSTRUCTURE, never from user input.
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use imap_proto::{BodyStructure as B, ContentEncoding as E, MessageSection, SectionPath};
use mail_parser::decoders::{base64::base64_decode, quoted_printable::quoted_printable_decode};
use std::io::{Read, Write};

fn decode_filename(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.contains("=?") {
        let synthetic = format!("Subject: {trimmed}\r\n\r\n");
        if let Some(msg) = mail_parser::MessageParser::default().parse(synthetic.as_bytes()) {
            if let Some(decoded) = msg.subject() {
                if !decoded.is_empty() {
                    return decoded.to_owned();
                }
            }
        }
    }
    if let Some((charset_lang, encoded)) = trimmed.split_once("''") {
        let charset = charset_lang.split('\'').next().unwrap_or_default();
        if charset.is_empty() || charset.eq_ignore_ascii_case("utf-8") {
            if let Ok(decoded) = percent_encoding::percent_decode_str(encoded).decode_utf8() {
                return decoded.into_owned();
            }
        }
    }
    trimmed.to_owned()
}

fn extract_filename(common: &imap_proto::BodyContentCommon<'_>) -> Option<String> {
    let params = common
        .disposition
        .as_ref()
        .and_then(|d| d.params.as_ref())
        .into_iter()
        .flatten()
        .chain(common.ty.params.iter().flatten());
    let mut star_parts: Vec<(usize, String)> = Vec::new();
    let mut plain: Option<String> = None;
    for (k, v) in params {
        let lower = k.to_ascii_lowercase();
        if lower == "filename*" || lower == "name*" {
            return Some(decode_filename(v));
        }
        if let Some(rest) = lower
            .strip_prefix("filename*")
            .or_else(|| lower.strip_prefix("name*"))
        {
            let idx_str = rest.trim_end_matches('*');
            if let Ok(idx) = idx_str.parse::<usize>() {
                star_parts.push((idx, v.to_string()));
                continue;
            }
        }
        if plain.is_none() && (lower == "filename" || lower == "name") {
            plain = Some(decode_filename(v));
        }
    }
    if !star_parts.is_empty() {
        star_parts.sort_by_key(|(idx, _)| *idx);
        let joined: String = star_parts.into_iter().map(|(_, v)| v).collect();
        return Some(decode_filename(&joined));
    }
    plain
}
struct Part {
    path: Vec<u32>,
    number: String,
    kind: String,
    cid: Option<String>,
    size: u32,
    filename: Option<String>,
    encoding: E<'static>,
    body: bool,
}
fn plan(b: &B, path: Vec<u32>, parts: &mut Vec<Part>) -> Option<()> {
    if path.len() > 16 || parts.len() > 100 {
        return None;
    }
    let (common, other) = match b {
        B::Message { .. } => return None,
        B::Multipart { bodies, common, .. } => {
            if !matches!(
                common.ty.subtype.to_ascii_lowercase().as_str(),
                "alternative" | "mixed" | "related"
            ) {
                return None;
            }
            for (i, node) in bodies.iter().enumerate() {
                let mut next = path.clone();
                next.push(i as u32 + 1);
                plan(node, next, parts)?
            }
            return Some(());
        }
        B::Basic { common, other, .. } | B::Text { common, other, .. } => (common, other),
    };
    if path.is_empty() {
        return None;
    }
    let disposition = common.disposition.as_ref();
    let file = disposition.is_some_and(|d| d.ty.eq_ignore_ascii_case("attachment"));
    let name = extract_filename(common);
    let kind = format!("{}/{}", common.ty.ty, common.ty.subtype).to_ascii_lowercase();
    let body = !file && name.is_none() && matches!(kind.as_str(), "text/plain" | "text/html");
    if body && parts.iter().any(|p| p.body && p.kind == kind) {
        return None;
    }
    let cid = other
        .id
        .as_ref()
        .filter(|_| !file && kind.starts_with("image/"))
        .map(|s| s.trim_matches(['<', '>']).to_owned());
    let number = path
        .iter()
        .map(u32::to_string)
        .collect::<Vec<_>>()
        .join(".");
    let encoding = match other.transfer_encoding {
        E::Base64 => E::Base64,
        E::QuotedPrintable => E::QuotedPrintable,
        E::SevenBit | E::EightBit | E::Binary => E::Binary,
        _ => return None,
    };
    parts.push(Part {
        path,
        number,
        kind,
        cid,
        size: other.octets,
        filename: name,
        encoding,
        body,
    });
    Some(())
}
fn bytes(part: &Part, f: &imap::types::Fetch) -> Option<Vec<u8>> {
    let data = f.section(&SectionPath::Part(part.path.clone(), None))?;
    match part.encoding {
        E::Base64 => base64_decode(data),
        E::QuotedPrintable => quoted_printable_decode(data),
        _ => Some(data.to_vec()),
    }
}
pub fn fetch_attachment<T: Read + Write>(
    c: &mut imap::Session<T>,
    uid: u32,
    index: usize,
    number: &str,
) -> Result<Option<(String, Vec<u8>)>> {
    let rows = c
        .uid_fetch(uid.to_string(), "(UID BODYSTRUCTURE)")
        .map_err(super::messages::err)?;
    let row = rows
        .iter()
        .find(|r| r.uid == Some(uid))
        .ok_or("邮件已不存在")?;
    let mut parts = vec![];
    if row
        .bodystructure()
        .and_then(|b| plan(b, vec![], &mut parts))
        .is_none()
        || !parts.iter().any(|p| p.body)
    {
        return Ok(None);
    }
    let file = parts
        .iter()
        .filter(|p| !p.body)
        .nth(index)
        .filter(|f| f.number == number)
        .ok_or("附件已变化，请重新打开邮件")?;
    let rows = c
        .uid_fetch(uid.to_string(), format!("(UID BODY.PEEK[{}])", file.number))
        .map_err(super::messages::err)?;
    let data = rows
        .iter()
        .find(|f| f.uid == Some(uid))
        .and_then(|f| bytes(file, f))
        .ok_or("附件解码失败")?;
    let name = file
        .filename
        .clone()
        .unwrap_or_else(|| "attachment".to_owned());
    Ok(Some((name, data)))
}

pub fn fetch<T: Read + Write>(c: &mut imap::Session<T>, uid: u32) -> Result<Option<Value>> {
    let rows = c
        .uid_fetch(
            uid.to_string(),
            "(UID FLAGS INTERNALDATE BODYSTRUCTURE BODY.PEEK[HEADER])",
        )
        .map_err(super::messages::err)?;
    let row = rows
        .iter()
        .find(|r| r.uid == Some(uid))
        .ok_or("邮件已不存在")?;
    let mut parts = vec![];
    if row
        .bodystructure()
        .and_then(|b| plan(b, vec![], &mut parts))
        .is_none()
        || !parts.iter().any(|p| p.body)
    {
        return Ok(None);
    }
    let files: Vec<&Part> = parts.iter().filter(|p| !p.body).collect();
    let mut m = super::messages::metadata(
        row,
        mime::parse(row.header().ok_or("缺少邮件头")?, None).ok_or("无法解析邮件头")?,
    );
    let mut query = String::from("(UID");
    for p in parts.iter().filter(|p| p.body) {
        query.push_str(&format!(
            " BODY.PEEK[{}.MIME] BODY.PEEK[{}]",
            p.number, p.number
        ))
    }
    query.push(')');
    let rows = c
        .uid_fetch(uid.to_string(), query)
        .map_err(super::messages::err)?;
    let row = rows
        .iter()
        .find(|f| f.uid == Some(uid))
        .ok_or("邮件不存在")?;
    for p in parts.iter().filter(|p| p.body) {
        let Some(hdr) = row.section(&SectionPath::Part(
            p.path.clone(),
            Some(MessageSection::Mime),
        )) else {
            return Ok(None);
        };
        let Some(data) = row.section(&SectionPath::Part(p.path.clone(), None)) else {
            return Ok(None);
        };
        let mut raw = hdr.to_vec();
        if !raw.ends_with(b"\r\n\r\n") {
            raw.extend(b"\r\n")
        }
        raw.extend(data);
        let Some(parsed) = mime::parse(&raw, None) else {
            return Ok(None);
        };
        let key = if p.kind == "text/plain" {
            "text"
        } else {
            "html"
        };
        if parsed[key] == "" && !data.is_empty() {
            return Ok(None);
        }
        m[key] = parsed[key].clone();
    }
    let html_lower = api::string(&m["html"]).to_ascii_lowercase();
    let inline_targets: Vec<&Part> = files
        .iter()
        .copied()
        .filter(|file| {
            file.cid.as_ref().is_some_and(|id| {
                file.size <= 2 * 1024 * 1024
                    && html_lower.contains(&format!("cid:{}", id.to_ascii_lowercase()))
            })
        })
        .collect();
    let mut inline_data = std::collections::HashMap::new();
    if !inline_targets.is_empty() {
        let mut cid_query = String::from("(UID");
        for file in &inline_targets {
            cid_query.push_str(&format!(" BODY.PEEK[{}]", file.number));
        }
        cid_query.push(')');
        let rows = c
            .uid_fetch(uid.to_string(), cid_query)
            .map_err(super::messages::err)?;
        if let Some(fetched) = rows.iter().find(|f| f.uid == Some(uid)) {
            for file in &inline_targets {
                if let Some(data) = bytes(file, fetched) {
                    inline_data.insert(file.number.as_str(), STANDARD.encode(data));
                }
            }
        }
    }
    let mut meta = vec![];
    for file in files {
        let mut item = json!({"filename":file.filename,"contentType":file.kind,"contentId":file.cid,"part":file.number,"size":file.size});
        if let Some(encoded) = inline_data.remove(file.number.as_str()) {
            item["base64"] = json!(encoded);
        }
        meta.push(item)
    }
    m["attachments"] = json!(meta);
    Ok(Some(m))
}

#[test]
fn attachment_is_requested_separately() {
    use std::{
        io::{BufRead, BufReader},
        net::{TcpListener, TcpStream},
    };
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let server = std::thread::spawn(move || {
        let mut s = BufReader::new(listener.accept().unwrap().0);
        s.get_mut()
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        s.get_mut().write_all(b"* OK hello\r\n").unwrap();
        for i in 0..5 {
            let mut line = String::new();
            s.read_line(&mut line).unwrap();
            let (tag, cmd) = line.split_once(' ').unwrap();
            let data = match i {
                0 => String::new(),
                1 | 3 => {
                    assert!(cmd.contains("BODYSTRUCTURE"));
                    let h =
                        "Subject: Sample\r\nContent-Type: multipart/mixed; boundary=abc\r\n\r\n";
                    format!("* 1 FETCH (UID 9 FLAGS () BODYSTRUCTURE ((\"TEXT\" \"PLAIN\" NIL NIL NIL \"7BIT\" 5 1)(\"APPLICATION\" \"OCTET-STREAM\" (\"NAME\" \"file.bin\") NIL NIL \"BASE64\" 4) \"MIXED\") BODY[HEADER] {{{}}}\r\n{h})\r\n",h.len())
                }
                2 => {
                    assert!(cmd.contains("BODY.PEEK[1]") && !cmd.contains("PEEK[2]"));
                    let h = "Content-Type: text/plain\r\n\r\n";
                    format!(
                        "* 1 FETCH (UID 9 BODY[1.MIME] {{{}}}\r\n{h} BODY[1] {{5}}\r\nhello)\r\n",
                        h.len()
                    )
                }
                _ => {
                    assert!(cmd.contains("BODY.PEEK[2]"));
                    String::from("* 1 FETCH (UID 9 BODY[2] {4}\r\nAP8B)\r\n")
                }
            };
            write!(s.get_mut(), "{data}{tag} OK done\r\n").unwrap();
        }
    });
    let tcp = TcpStream::connect(addr).unwrap();
    tcp.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
    let mut client = imap::Client::new(tcp);
    client.read_greeting().unwrap();
    let mut session = client.login("user", "fixture").unwrap();
    let detail = fetch(&mut session, 9).unwrap().unwrap();
    assert_eq!(detail["text"], "hello");
    assert_eq!(detail["attachments"][0]["part"], "2");
    let (name, raw_bytes) = fetch_attachment(&mut session, 9, 0, "2").unwrap().unwrap();
    assert_eq!(name, "file.bin");
    assert_eq!(raw_bytes, vec![0, 255, 1]);
    server.join().unwrap();
}

#[test]
fn inline_cid_images_are_batched_and_filenames_decoded() {
    use std::{
        io::{BufRead, BufReader},
        net::{TcpListener, TcpStream},
    };
    assert_eq!(
        decode_filename("=?UTF-8?B?5rWL6K+V5paH5qGjLnBkZg==?="),
        "测试文档.pdf"
    );
    assert_eq!(
        decode_filename("UTF-8''%E6%8A%A5%E5%91%8A.docx"),
        "报告.docx"
    );
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let server = std::thread::spawn(move || {
        let mut s = BufReader::new(listener.accept().unwrap().0);
        s.get_mut()
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        s.get_mut().write_all(b"* OK hello\r\n").unwrap();
        for i in 0..4 {
            let mut line = String::new();
            s.read_line(&mut line).unwrap();
            let (tag, cmd) = line.split_once(' ').unwrap();
            let data = match i {
                0 => String::new(),
                1 => {
                    let h =
                        "Subject: Inline\r\nContent-Type: multipart/related; boundary=abc\r\n\r\n";
                    format!(
                        "* 1 FETCH (UID 10 FLAGS () BODYSTRUCTURE ((\"TEXT\" \"HTML\" NIL NIL NIL \"7BIT\" 35 1)(\"IMAGE\" \"PNG\" (\"NAME\" \"a.png\") \"<img1>\" NIL \"BASE64\" 4)(\"IMAGE\" \"PNG\" (\"NAME\" \"b.png\") \"<img2>\" NIL \"BASE64\" 4) \"RELATED\") BODY[HEADER] {{{}}}\r\n{h})\r\n",
                        h.len()
                    )
                }
                2 => {
                    let h = "Content-Type: text/html\r\n\r\n";
                    let b = "<img src=\"cid:img1\"><img src=\"CID:IMG2\">";
                    format!(
                        "* 1 FETCH (UID 10 BODY[1.MIME] {{{}}}\r\n{h} BODY[1] {{{}}}\r\n{b})\r\n",
                        h.len(),
                        b.len()
                    )
                }
                _ => {
                    assert!(
                        cmd.contains("BODY.PEEK[2]") && cmd.contains("BODY.PEEK[3]"),
                        "expected batched CID fetch, got: {cmd}"
                    );
                    String::from("* 1 FETCH (UID 10 BODY[2] {4}\r\nAQID BODY[3] {4}\r\nBAUG)\r\n")
                }
            };
            write!(s.get_mut(), "{data}{tag} OK done\r\n").unwrap();
        }
    });
    let tcp = TcpStream::connect(addr).unwrap();
    tcp.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
    let mut client = imap::Client::new(tcp);
    client.read_greeting().unwrap();
    let mut session = client.login("user", "fixture").unwrap();
    let detail = fetch(&mut session, 10).unwrap().unwrap();
    assert_eq!(detail["attachments"][0]["base64"], "AQID");
    assert_eq!(detail["attachments"][1]["base64"], "BAUG");
    server.join().unwrap();
}
