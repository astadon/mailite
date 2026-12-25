use base64::{engine::general_purpose::STANDARD, Engine};
use mail_parser::{
    decoders::{base64::base64_decode, quoted_printable::quoted_printable_decode},
    Address, Encoding, HeaderValue, MessageParser, MimeHeaders, PartType,
};
use serde_json::{json, Value};

pub(super) fn format_message_id(raw: &str) -> Option<String> {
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

fn extract_references(value: &HeaderValue<'_>) -> Vec<String> {
    let mut out = Vec::new();
    match value {
        HeaderValue::Text(s) => {
            for token in s.split_whitespace() {
                if let Some(id) = format_message_id(token) {
                    out.push(id);
                }
            }
        }
        HeaderValue::TextList(list) => {
            for entry in list {
                for token in entry.split_whitespace() {
                    if let Some(id) = format_message_id(token) {
                        out.push(id);
                    }
                }
            }
        }
        _ => {}
    }
    out
}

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
    let message_id = msg.message_id().and_then(format_message_id);
    let references = extract_references(msg.references());
    Some(
        json!({"subject":msg.subject(),"from":addresses(msg.from()),"to":addresses(msg.to()),"cc":addresses(msg.cc()),
        "date":msg.date().map(|d|d.to_rfc3339()),"messageId":message_id,"references":references,"html":html,"text":text,"attachments":files}),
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
    let compact: String = lower.chars().filter(|c| !c.is_ascii_whitespace()).collect();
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
    .any(|bad| lower.contains(bad) || compact.contains(bad))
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
                        cid.insert(
                            format!("cid:{}", id.to_ascii_lowercase()),
                            format!("data:{ty};base64,{b}"),
                        );
                    }
                }
            }
        }
    }
    fn rewrite_relative(raw: &str) -> Option<Cow<'_, str>> {
        let trimmed = raw.trim();
        if trimmed.starts_with("//") && !trimmed.starts_with("///") {
            Some(Cow::Owned(format!("https:{trimmed}")))
        } else {
            None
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
        .url_relative(ammonia::UrlRelative::Custom(Box::new(rewrite_relative)))
        .add_url_schemes(&["cid", "data"])
        .set_tag_attribute_value("a", "target", "_blank")
        .attribute_filter(move |_, k, v| {
            let trimmed = v.trim();
            let lower = trimmed.to_ascii_lowercase();
            let proto_relative = trimmed.starts_with("//") && !trimmed.starts_with("///");
            match k {
                "style" if !safe_css(v) => None,
                "href" if proto_relative => Some(Cow::Owned(format!("https:{trimmed}"))),
                "href"
                    if !["http://", "https://", "mailto:"]
                        .iter()
                        .any(|s| lower.starts_with(s)) =>
                {
                    None
                }
                "src" if lower.starts_with("cid:") => cid.get(&lower).cloned().map(Cow::Owned),
                "src"
                    if proto_relative
                        || lower.starts_with("https://")
                        || lower.starts_with("http://") =>
                {
                    if remote {
                        Some(if proto_relative {
                            Cow::Owned(format!("https:{trimmed}"))
                        } else {
                            Cow::Borrowed(trimmed)
                        })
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
    let mut v = json!({"text":"","html":r#"<style>.a{color:red}</style><style>.bad{position : fixed}</style><script>bad()</script><img src="CID:X"><img src="https://example.com/t"><img src="//example.com/p.png"><a href="javascript:bad()">bad</a><a href="https://example.com/?a=1">ok</a><a href="//example.com/rel">rel</a><div style="background:url(https://example.com/t)">text</div><div style="position : fixed">x</div>"#,"attachments":[{"contentId":"x","base64":"AQID","contentType":"image/png"}]});
    clean(&mut v, false);
    let html = v["html"].as_str().unwrap();
    assert!(
        html.contains("data:image/png;base64,AQID")
            && html.contains("color:red")
            && html.contains("https://example.com/?a=1")
            && html.contains("https://example.com/rel")
            && html.contains(r#"target="_blank""#)
            && html.contains(r#"rel="noopener noreferrer""#),
        "{html}"
    );
    assert!(
        !html.contains("script")
            && !html.contains("example.com/t")
            && !html.contains("example.com/p.png")
            && !html.contains("position"),
        "{html}"
    );
    assert_eq!(v["blockedRemoteImages"], 2);
}

#[test]
fn extracts_threading_headers() {
    let raw = concat!(
        "Message-ID: <msg-2@example.com>\r\n",
        "References: <msg-0@example.com> <msg-1@example.com>\r\n",
        "Subject: Re: Thread\r\n",
        "\r\n",
        "body"
    );
    let data = parse(raw.as_bytes(), None).unwrap();
    assert_eq!(data["messageId"], "<msg-2@example.com>");
    assert_eq!(
        data["references"],
        json!(["<msg-0@example.com>", "<msg-1@example.com>"])
    );
}
