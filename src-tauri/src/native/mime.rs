use base64::{engine::general_purpose::STANDARD, Engine};
use mail_parser::{
    decoders::{base64::base64_decode, quoted_printable::quoted_printable_decode},
    Address, Encoding, MessageParser, MimeHeaders, PartType,
};
use serde_json::{json, Value};

fn addresses(input: Option<&Address<'_>>) -> Value {
    let values: Vec<_> = input.into_iter().flat_map(|a| a.iter())
        .map(|a| json!({"name":a.name.as_deref().unwrap_or_default(),"address":a.address.as_deref().unwrap_or_default()})).collect();
    json!({"value":values})
}

pub fn parse(raw: &[u8], requested: Option<usize>) -> Option<Value> {
    let msg = MessageParser::default().parse(raw)?;
    let mut files = Vec::new();
    for (index, part) in msg.attachments().enumerate() {
        let ty = part
            .content_type()
            .and_then(|t| Some(format!("{}/{}", t.c_type, t.c_subtype.as_deref()?)))
            .unwrap_or_else(|| "application/octet-stream".into());
        // Text attachments must retain their original charset on download.
        let decoded;
        let bytes = if matches!(part.body, PartType::Text(_) | PartType::Html(_)) {
            let data = raw.get(part.offset_body as usize..part.offset_end as usize)?;
            match part.encoding {
                Encoding::None => data,
                Encoding::Base64 => {
                    decoded = base64_decode(data)?;
                    &decoded
                }
                Encoding::QuotedPrintable => {
                    decoded = quoted_printable_decode(data)?;
                    &decoded
                }
            }
        } else {
            part.contents()
        };
        let cid = part.content_id();
        let mut item = json!({"filename":part.attachment_name(),"contentType":ty,"contentId":cid,"size":bytes.len()});
        if requested == Some(index)
            || (requested.is_none()
                && cid.is_some()
                && ty.starts_with("image/")
                && bytes.len() <= 2 * 1024 * 1024)
        {
            item["base64"] = Value::String(STANDARD.encode(bytes));
        }
        files.push(item);
    }
    let html = msg
        .html_bodies()
        .filter_map(|p| match &p.body {
            PartType::Html(s) => Some(s.as_ref()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n");
    let text = msg
        .text_bodies()
        .filter_map(|p| match &p.body {
            PartType::Text(s) => Some(s.as_ref()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n");
    Some(
        json!({"subject":msg.subject(),"from":addresses(msg.from()),"to":addresses(msg.to()),"cc":addresses(msg.cc()),
        "date":msg.date().map(|d|d.to_rfc3339()),"html":html,"text":text,"attachments":files}),
    )
}

#[test]
fn non_utf8_attachment_is_not_transcoded() {
    for (transfer, body) in [("quoted-printable", "caf=E9"), ("base64", "Y2Fm6Q==")] {
        let raw=format!("MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=abc\r\n\r\n--abc\r\nContent-Type: text/plain\r\n\r\ntext\r\n--abc\r\nContent-Disposition: attachment; filename=test.txt\r\nContent-Type: text/plain; charset=iso-8859-1\r\nContent-Transfer-Encoding: {transfer}\r\n\r\n{body}\r\n--abc--\r\n");
        let data = parse(raw.as_bytes(), Some(0)).unwrap();
        assert_eq!(data["attachments"][0]["base64"], "Y2Fm6Q==");
    }
}

fn safe_css(s: &str) -> bool {
    let lower = s.to_ascii_lowercase();
    ![
        "url",
        "@import",
        "expression",
        "javascript",
        "image-set",
        "behavior",
        "-moz-binding",
        "position:fixed",
        "/*",
        "\\",
        "<",
        ">",
    ]
    .iter()
    .any(|bad| lower.contains(bad))
}
pub fn clean(msg: &mut Value, remote: bool) {
    use std::{
        borrow::Cow,
        sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        },
    };
    let mut cid = std::collections::HashMap::new();
    if let Some(files) = msg["attachments"].as_array_mut() {
        for (i, file) in files.iter_mut().enumerate() {
            file["index"] = json!(i);
            if !file["filename"].is_string() {
                file["filename"] = json!(format!("附件{}", i + 1))
            }
            file["inline"] = json!(file["contentId"].is_string());
            if let Some(data) = file.as_object_mut().and_then(|f| f.remove("base64")) {
                if let (Some(id), Some(ty), Some(b)) = (
                    file["contentId"].as_str(),
                    file["contentType"].as_str(),
                    data.as_str(),
                ) {
                    if matches!(
                        ty,
                        "image/png" | "image/jpeg" | "image/gif" | "image/webp" | "image/bmp"
                    ) {
                        cid.insert(format!("cid:{id}"), format!("data:{ty};base64,{b}"));
                    }
                }
            }
        }
    }
    let blocked = Arc::new(AtomicUsize::new(0));
    let count = blocked.clone();
    let mut sanitizer = ammonia::Builder::default();
    sanitizer
        .add_tags(&["center", "font"])
        .add_generic_attributes(&[
            "style",
            "class",
            "id",
            "bgcolor",
            "color",
            "align",
            "valign",
            "width",
            "height",
            "cellpadding",
            "cellspacing",
            "border",
            "face",
            "size",
            "dir",
        ])
        .url_relative(ammonia::UrlRelative::Deny)
        .add_url_schemes(&["cid", "data"])
        .attribute_filter(move |_, k, v| {
            let lower = v.trim().to_ascii_lowercase();
            match k {
                "style" if !safe_css(v) => None,
                "href"
                    if !["http://", "https://", "mailto:"]
                        .iter()
                        .any(|s| lower.starts_with(s)) =>
                {
                    None
                }
                "src" if lower.starts_with("cid:") => cid.get(v).cloned().map(Cow::Owned),
                "src" if lower.starts_with("https://") || lower.starts_with("http://") => {
                    if remote {
                        Some(Cow::Borrowed(v))
                    } else {
                        count.fetch_add(1, Ordering::Relaxed);
                        None
                    }
                }
                "src"
                    if ![
                        "data:image/png;base64,",
                        "data:image/gif;base64,",
                        "data:image/jpeg;base64,",
                        "data:image/webp;base64,",
                    ]
                    .iter()
                    .any(|s| lower.starts_with(s)) =>
                {
                    None
                }
                _ => Some(Cow::Borrowed(v)),
            }
        });
    let html = msg["html"].as_str().unwrap_or("");
    let mut out = String::new();
    static STYLE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let style =
        STYLE.get_or_init(|| regex::Regex::new(r"(?is)<style\b[^>]*>(.*?)</style\s*>").unwrap());
    for m in style.captures_iter(html) {
        if safe_css(&m[1]) {
            out.push_str("<style>");
            out.push_str(&m[1]);
            out.push_str("</style>")
        }
    }
    out.push_str(&sanitizer.clean(html).to_string());
    if msg["text"] == "" {
        msg["text"] = json!(mail_parser::decoders::html::html_to_text(html));
    }
    msg["html"] = json!(out);
    msg["blockedRemoteImages"] = json!(blocked.load(Ordering::Relaxed));
}
#[test]
fn html_privacy() {
    let mut v = json!({"text":"","html":r#"<style>.a{color:red}</style><script>bad()</script><img src="cid:x"><img src="https://example.com/t"><a href="javascript:bad()">bad</a><a href="https://example.com/?a=1">ok</a><div style="background:url(https://example.com/t)">text</div>"#,"attachments":[{"contentId":"x","base64":"AQID","contentType":"image/png"}]});
    clean(&mut v, false);
    let html = v["html"].as_str().unwrap();
    assert!(
        html.contains("data:image/png;base64,AQID")
            && html.contains("color:red")
            && html.contains("https://example.com/?a=1"),
        "{html}"
    );
    assert!(!html.contains("script") && !html.contains("example.com/t"));
    assert_eq!(v["blockedRemoteImages"], 1);
}
