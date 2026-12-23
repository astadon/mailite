// Fetch ordinary multipart messages without transferring unrelated attachments.
// A section is always derived from the server's BODYSTRUCTURE, never from user input.
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use imap_proto::{BodyStructure as B, ContentEncoding as E, MessageSection, SectionPath};
use mail_parser::decoders::{base64::base64_decode, quoted_printable::quoted_printable_decode};
use std::io::{Read, Write};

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
    let name = disposition
        .and_then(|d| d.params.as_ref())
        .into_iter()
        .flatten()
        .chain(common.ty.params.iter().flatten())
        .find(|(k, _)| k.eq_ignore_ascii_case("name") || k.eq_ignore_ascii_case("filename"))
        .map(|(_, v)| v.to_string());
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
pub fn fetch<T: Read + Write>(
    c: &mut imap::Session<T>,
    uid: u32,
    request: Option<(usize, &str)>,
) -> Result<Option<Value>> {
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
    let mut files = parts.iter().filter(|p| !p.body);
    if let Some((index, number)) = request {
        let file = files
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
        return Ok(Some(
            json!({"filename":file.filename,"base64":STANDARD.encode(data)}),
        ));
    }
    if !parts.iter().any(|p| !p.body) {
        return Ok(None);
    }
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
    let mut meta = vec![];
    for file in files {
        let mut item = json!({"filename":file.filename,"contentType":file.kind,"contentId":file.cid,"part":file.number,"size":file.size});
        if file.cid.as_ref().is_some_and(|id| {
            file.size <= 2 * 1024 * 1024 && api::string(&m["html"]).contains(&format!("cid:{id}"))
        }) {
            let rows = c
                .uid_fetch(uid.to_string(), format!("(UID BODY.PEEK[{}])", file.number))
                .map_err(super::messages::err)?;
            if let Some(data) = rows
                .iter()
                .find(|f| f.uid == Some(uid))
                .and_then(|f| bytes(file, f))
            {
                item["base64"] = json!(STANDARD.encode(data))
            }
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
    let detail = fetch(&mut session, 9, None).unwrap().unwrap();
    assert_eq!(detail["text"], "hello");
    assert_eq!(detail["attachments"][0]["part"], "2");
    let file = fetch(&mut session, 9, Some((0, "2"))).unwrap().unwrap();
    assert_eq!(file["base64"], "AP8B");
    server.join().unwrap();
}
