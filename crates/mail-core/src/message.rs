//! Message parsing (via mail-parser), composing (via mail-builder) and the
//! text helpers that make conversations readable.

use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};

use mail_parser::{Address, HeaderValue, MessageParser, MimeHeaders};
use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Addr {
    pub name: String,
    pub email: String,
}

impl Addr {
    pub fn display(&self) -> &str {
        if self.name.is_empty() { &self.email } else { &self.name }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct MessageMeta {
    pub message_id: String,
    pub in_reply_to: Vec<String>,
    pub references: Vec<String>,
    pub subject: String,
    pub from: Addr,
    pub to: Vec<Addr>,
    pub cc: Vec<Addr>,
    pub date: i64,
    pub has_attachments: bool,
    pub snippet: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct AttachmentInfo {
    pub name: String,
    pub mime: String,
    pub size: usize,
    /// Why this file type is dangerous (see `safety`), if it is.
    #[serde(default)]
    pub danger: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct Body {
    pub text: Option<String>,
    pub html: Option<String>,
    pub attachments: Vec<AttachmentInfo>,
}

fn conv(a: &mail_parser::Addr) -> Addr {
    Addr {
        name: a.name.as_deref().unwrap_or("").trim().to_string(),
        email: a.address.as_deref().unwrap_or("").trim().to_lowercase(),
    }
}

fn addrs(a: Option<&Address>) -> Vec<Addr> {
    match a {
        Some(Address::List(list)) => list.iter().map(conv).collect(),
        Some(Address::Group(groups)) => groups.iter().flat_map(|g| g.addresses.iter().map(conv)).collect(),
        None => Vec::new(),
    }
}

/// The Bcc recipients a message names (your sent copies keep them; mail
/// you receive never shows them).
pub fn bcc_of(raw: &[u8]) -> Vec<Addr> {
    MessageParser::default().parse_headers(raw).map(|m| addrs(m.bcc())).unwrap_or_default()
}

/// A message id as stored: no angle brackets, and no whitespace (ids can't
/// contain any, but some senders fold long ones across lines; a line break
/// inside a conversation key doesn't survive the trip to the page and back).
pub(crate) fn clean_id(s: &str) -> String {
    s.trim().trim_start_matches('<').trim_end_matches('>').chars().filter(|c| !c.is_whitespace()).collect()
}

fn ids(v: &HeaderValue) -> Vec<String> {
    let clean = |s: &str| clean_id(s);
    match v {
        HeaderValue::Text(t) => vec![clean(t)],
        HeaderValue::TextList(l) => l.iter().map(|s| clean(s)).collect(),
        _ => Vec::new(),
    }
    .into_iter()
    .filter(|s| !s.is_empty())
    .collect()
}

/// Parses headers (and the body, if present) into the fields we index.
/// Works with header-only fetches as well as full messages.
pub fn parse_meta(raw: &[u8]) -> MessageMeta {
    let Some(msg) = MessageParser::default().parse(raw) else {
        return MessageMeta { message_id: synthetic_id(raw), ..Default::default() };
    };
    let from = addrs(msg.from()).into_iter().next().unwrap_or_default();
    let date = msg.date().map(|d| d.to_timestamp()).unwrap_or(0);
    let subject = msg.subject().unwrap_or("").trim().to_string();
    let mut message_id = clean_id(msg.message_id().unwrap_or(""));
    if message_id.is_empty() {
        message_id = synthetic_id(format!("{}|{}|{}", from.email, date, subject).as_bytes());
    }
    let multipart_mixed = msg
        .content_type()
        .is_some_and(|ct| ct.ctype().eq_ignore_ascii_case("multipart") && ct.subtype().is_some_and(|s| s.eq_ignore_ascii_case("mixed")));
    let snippet = msg.body_text(0).map(|t| snippet_of(&t)).unwrap_or_default();
    MessageMeta {
        message_id,
        in_reply_to: ids(msg.in_reply_to()),
        references: ids(msg.references()),
        subject,
        from,
        to: addrs(msg.to()),
        cc: addrs(msg.cc()),
        date,
        has_attachments: msg.attachment_count() > 0 || multipart_mixed,
        snippet,
    }
}

/// An attachment's file name; unnamed parts get one from their type (an
/// invitation sent inline becomes "invitation.ics").
fn part_name(p: &mail_parser::MessagePart) -> String {
    if let Some(n) = p.attachment_name() {
        return n.to_string();
    }
    let calendar = p.content_type().is_some_and(|c| c.ctype().eq_ignore_ascii_case("text") && c.subtype().is_some_and(|s| s.eq_ignore_ascii_case("calendar")));
    if calendar { "invitation.ics" } else { "attachment" }.to_string()
}

pub fn parse_body(raw: &[u8]) -> Body {
    let Some(msg) = MessageParser::default().parse(raw) else { return Body::default() };
    let attachments = msg
        .attachments()
        .map(|p| AttachmentInfo {
            danger: crate::safety::attachment_risk(p.attachment_name().unwrap_or("")),
            name: part_name(p),
            mime: p
                .content_type()
                .map(|c| match c.subtype() {
                    Some(s) => format!("{}/{}", c.ctype(), s),
                    None => c.ctype().to_string(),
                })
                .unwrap_or_else(|| "application/octet-stream".into()),
            size: p.contents().len(),
        })
        .collect();
    Body {
        text: msg.body_text(0).map(|t| t.into_owned()),
        // Only a real text/html part: body_html() also converts plain text to
        // HTML, which would bypass plain-text handling (folded quotes).
        html: match msg.html_part(0).map(|p| &p.body) {
            Some(mail_parser::PartType::Html(h)) => Some(h.to_string()),
            _ => None,
        },
        attachments,
    }
}

/// The decoded contents of attachment `index` (as listed by `parse_body`).
pub fn attachment_bytes(raw: &[u8], index: usize) -> Option<(String, Vec<u8>)> {
    let msg = MessageParser::default().parse(raw)?;
    let part = msg.attachments().nth(index)?;
    Some((part_name(part), part.contents().to_vec()))
}

/// Every attachment's (name, contents), in `parse_body` order, from one
/// parse of the message (asking for each by index parses it each time).
pub fn all_attachments(raw: &[u8]) -> Vec<(String, Vec<u8>)> {
    let Some(msg) = MessageParser::default().parse(raw) else { return Vec::new() };
    msg.attachments().map(|p| (part_name(p), p.contents().to_vec())).collect()
}

fn synthetic_id(seed: &[u8]) -> String {
    let mut h = DefaultHasher::new();
    seed.hash(&mut h);
    format!("{:016x}@carteiro.local", h.finish())
}

/// First ~160 chars of the new (non-quoted) part, whitespace collapsed.
pub fn snippet_of(text: &str) -> String {
    let (new, _) = split_quoted(text);
    let collapsed = new.split_whitespace().collect::<Vec<_>>().join(" ");
    collapsed.chars().take(160).collect()
}

/// Splits a plain-text reply into (what the sender wrote, quoted history).
/// Recognizes `>` quoting, "On ... wrote:" (Gmail, macOS/iOS Mail), and Outlook's
/// "-----Original Message-----" / "From: ... Sent:" blocks.
pub fn split_quoted(text: &str) -> (String, String) {
    let lines: Vec<&str> = text.lines().collect();
    // tail_quoted[i]: lines[i..] are all quoted or blank.
    let mut tail_quoted = vec![true; lines.len() + 1];
    for i in (0..lines.len()).rev() {
        let t = lines[i].trim();
        tail_quoted[i] = tail_quoted[i + 1] && (t.is_empty() || t.starts_with('>'));
    }
    let mut cut = lines.len();
    for (i, l) in lines.iter().enumerate() {
        let t = l.trim();
        let next = lines.get(i + 1).map(|n| n.trim()).unwrap_or("");
        let header = t == "-----Original Message-----"
            || t.starts_with("________________________________")
            || (t.starts_with("On ") && t.ends_with("wrote:"))
            || (t.starts_with("On ") && !t.ends_with('.') && next.ends_with("wrote:") && next.len() < 120)
            || (t.starts_with("From:") && (next.starts_with("Sent:") || next.starts_with("Date:")));
        if header || (t.starts_with('>') && tail_quoted[i]) {
            cut = i;
            break;
        }
    }
    if cut == 0 {
        return (text.trim_end().to_string(), String::new());
    }
    (lines[..cut].join("\n").trim_end().to_string(), lines[cut..].join("\n").trim().to_string())
}

/// Parses "Name <a@b>, c@d; ..." into addresses; one that isn't valid is an error.
pub fn parse_address_list(input: &str) -> Result<Vec<Addr>> {
    address_entries(input).into_iter().map(|e| e.map_err(|p| Error::Other(format!("invalid email address: {p}")))).collect()
}

/// The valid addresses of a list still being typed (a draft's), leaving out
/// whatever isn't an address yet.
pub fn parse_address_list_lenient(input: &str) -> Vec<Addr> {
    address_entries(input).into_iter().flatten().collect()
}

/// Each entry of an address list: an address, or the text that isn't one.
fn address_entries(input: &str) -> Vec<std::result::Result<Addr, String>> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    let mut parts = Vec::new();
    for c in input.chars() {
        match c {
            '"' => {
                in_quotes = !in_quotes;
                cur.push(c);
            }
            ',' | ';' if !in_quotes => parts.push(std::mem::take(&mut cur)),
            _ => cur.push(c),
        }
    }
    parts.push(cur);
    for p in parts {
        let p = p.trim();
        if p.is_empty() {
            continue;
        }
        let (name, email) = match (p.rfind('<'), p.rfind('>')) {
            (Some(a), Some(b)) if a < b => (p[..a].trim().trim_matches('"').trim().to_string(), p[a + 1..b].trim().to_string()),
            _ => (String::new(), p.to_string()),
        };
        let valid = email.contains('@')
            && !email.starts_with('@')
            && !email.ends_with('@')
            && !email.chars().any(|c| c.is_whitespace() || c.is_control() || c == '<' || c == '>');
        out.push(if valid { Ok(Addr { name, email }) } else { Err(p.to_string()) });
    }
    out
}

/// The reverse of `parse_address_list`: names with commas and the like are
/// quoted, others (accents included) are left readable.
pub fn format_address_list(list: &[Addr]) -> String {
    let one = |a: &Addr| {
        let name = a.name.replace(['"', '\r', '\n'], "");
        if name.is_empty() {
            a.email.clone()
        } else if name.contains([',', ';', '<', '>', '@']) {
            format!("\"{name}\" <{}>", a.email)
        } else {
            format!("{name} <{}>", a.email)
        }
    };
    list.iter().map(one).collect::<Vec<_>>().join(", ")
}

pub struct Outgoing<'a> {
    pub from: &'a Addr,
    pub to: &'a [Addr],
    pub cc: &'a [Addr],
    /// Only for drafts, which must remember them: never set when sending.
    pub bcc: &'a [Addr],
    pub subject: &'a str,
    pub text: &'a str,
    pub in_reply_to: Option<&'a str>,
    pub references: &'a [String],
    /// An iCalendar REPLY sent along (answering an invitation).
    pub calendar: Option<&'a str>,
    /// Attachments.
    pub files: &'a [OutgoingFile],
}

#[derive(Debug, Clone)]
pub struct OutgoingFile {
    pub name: String,
    pub mime: String,
    pub data: Vec<u8>,
}

/// One attachment as a MIME part (headers and base64 body).
fn file_part(f: &OutgoingFile) -> String {
    let token = |t: &str| !t.is_empty() && t.bytes().all(|b| b.is_ascii_alphanumeric() || b"!#$&-^_.+".contains(&b));
    let (kind, sub) = f.mime.split_once('/').unwrap_or_default();
    // Messages and multiparts can't be base64; as a plain file they can.
    let known = token(kind) && token(sub) && !kind.eq_ignore_ascii_case("message") && !kind.eq_ignore_ascii_case("multipart");
    let mime = if known { f.mime.as_str() } else { "application/octet-stream" };
    let name: String = f.name.chars().map(|c| if c.is_control() || c == '/' || c == '\\' { '_' } else { c }).collect();
    let file_name = if name.is_ascii() {
        format!("filename=\"{}\"", name.replace('"', "'"))
    } else {
        // RFC 2231, for accents.
        let pct: String = name.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-._".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect();
        format!("filename*=UTF-8''{pct}")
    };
    let b64 = crate::b64::encode(&f.data);
    let mut out = String::with_capacity(b64.len() + b64.len() / 38 + 300);
    out.push_str(&format!("Content-Type: {mime}\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment;\r\n {file_name}\r\n\r\n"));
    let mut rest = b64.as_str();
    while !rest.is_empty() {
        let (line, more) = rest.split_at(rest.len().min(76));
        out.push_str(line);
        out.push_str("\r\n");
        rest = more;
    }
    out
}

// ---- writing (RFC 5322 / 2045 / 2047) ------------------------------------------

/// RFC 2047 encoded-word(s) when needed, so non-ASCII survives any server.
fn encode_header_text(s: &str) -> String {
    if s.bytes().all(|b| (0x20..0x7f).contains(&b)) {
        return s.to_string();
    }
    // Split on char boundaries so each encoded word stays under 75 chars.
    let mut words = Vec::new();
    let mut chunk = String::new();
    for c in s.chars() {
        if chunk.len() + c.len_utf8() > 45 {
            words.push(format!("=?UTF-8?B?{}?=", crate::b64::encode(&chunk)));
            chunk.clear();
        }
        chunk.push(c);
    }
    if !chunk.is_empty() {
        words.push(format!("=?UTF-8?B?{}?=", crate::b64::encode(&chunk)));
    }
    words.join("\r\n ")
}

fn format_addr(a: &Addr) -> String {
    if a.name.is_empty() {
        return a.email.clone();
    }
    let atext = |c: char| c.is_ascii_alphanumeric() || c == ' ' || "!#$%&'*+-/=?^_`{|}~".contains(c);
    let name = if a.name.chars().all(atext) {
        a.name.clone()
    } else if a.name.is_ascii() {
        format!("\"{}\"", a.name.replace('\\', "\\\\").replace('"', "\\\""))
    } else {
        encode_header_text(&a.name)
    };
    format!("{name} <{}>", a.email)
}

/// "Name: a, b, c" folded at commas to stay under 78 columns.
fn address_header(name: &str, list: &[Addr]) -> String {
    let mut out = format!("{name}: ");
    let mut col = out.len();
    for (i, a) in list.iter().enumerate() {
        let item = format_addr(a);
        if i > 0 {
            out.push(',');
            col += 1;
            if col + item.len() + 1 > 78 {
                out.push_str("\r\n ");
                col = 1;
            } else {
                out.push(' ');
                col += 1;
            }
        }
        out.push_str(&item);
        col += item.len();
    }
    out
}

/// RFC 5322 date, always in UTC ("Mon, 09 Nov 2026 09:30:00 +0000").
pub fn rfc2822_date(ts: i64) -> String {
    const DAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    let days = ts.div_euclid(86400);
    let (y, m, d) = crate::ical::civil_from_days(days);
    let s = ts.rem_euclid(86400);
    format!(
        "{}, {d:02} {} {y} {:02}:{:02}:{:02} +0000",
        DAYS[(days + 4).rem_euclid(7) as usize],
        MONTHS[m as usize - 1],
        s / 3600,
        s % 3600 / 60,
        s % 60
    )
}

/// Quoted-printable (RFC 2045 6.7) with CRLF line endings.
pub fn quoted_printable(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + text.len() / 8);
    for (i, line) in text.split('\n').enumerate() {
        if i > 0 {
            out.push_str("\r\n");
        }
        let line = line.strip_suffix('\r').unwrap_or(line);
        let bytes = line.as_bytes();
        let mut col = 0;
        for (j, &b) in bytes.iter().enumerate() {
            let last = j + 1 == bytes.len();
            let enc = match b {
                b'=' => true,
                b' ' | b'\t' => last, // trailing whitespace must be encoded
                33..=126 => false,
                _ => true,
            };
            let piece = if enc { format!("={b:02X}") } else { (b as char).to_string() };
            if col + piece.len() > 75 {
                out.push_str("=\r\n");
                col = 0;
            }
            out.push_str(&piece);
            col += piece.len();
        }
    }
    out
}

/// Builds an RFC 5322 message. Returns (Message-ID, bytes).
pub fn build_message(m: &Outgoing<'_>) -> Result<(String, Vec<u8>)> {
    let domain = m.from.email.rsplit('@').next().unwrap_or("localhost");
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
    let mut rand = [0u8; 12];
    ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut rand).map_err(|_| Error::Other("no randomness".into()))?;
    let mid = format!("{}.{}@{}", now.as_secs(), crate::b64::encode_with(rand, crate::b64::URL_SAFE, false), domain);

    for a in std::iter::once(m.from).chain(m.to).chain(m.cc).chain(m.bcc) {
        crate::net::check_line(&a.name)?;
        crate::net::check_line(&a.email)?;
    }
    for r in m.references.iter().chain(m.in_reply_to.map(|_| &m.from.email)) {
        crate::net::check_line(r)?;
    }
    crate::net::check_line(m.subject)?;

    let mut h = vec![
        format!("Date: {}", rfc2822_date(now.as_secs() as i64)),
        format!("From: {}", format_addr(m.from)),
    ];
    if !m.to.is_empty() {
        h.push(address_header("To", m.to));
    }
    if !m.cc.is_empty() {
        h.push(address_header("Cc", m.cc));
    }
    if !m.bcc.is_empty() {
        h.push(address_header("Bcc", m.bcc));
    }
    h.push(format!("Subject: {}", encode_header_text(m.subject)));
    h.push(format!("Message-ID: <{mid}>"));
    if let Some(parent) = m.in_reply_to {
        h.push(format!("In-Reply-To: <{parent}>"));
    }
    if !m.references.is_empty() {
        h.push(format!("References: {}", m.references.iter().map(|r| format!("<{r}>")).collect::<Vec<_>>().join("\r\n ")));
    }
    h.push("MIME-Version: 1.0".into());
    let mut out;
    match m.calendar {
        None if !m.files.is_empty() => {
            let boundary = format!("=_carteiro_{}", crate::b64::encode_with(&mid, crate::b64::URL_SAFE, false).chars().rev().take(24).collect::<String>());
            h.push(format!("Content-Type: multipart/mixed; boundary=\"{boundary}\""));
            out = h.join("\r\n");
            out.push_str(&format!(
                "\r\n\r\n--{boundary}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n{}\r\n",
                quoted_printable(m.text)
            ));
            for f in m.files {
                out.push_str(&format!("--{boundary}\r\n"));
                out.push_str(&file_part(f));
            }
            out.push_str(&format!("--{boundary}--\r\n"));
        }
        None => {
            h.push("Content-Type: text/plain; charset=utf-8".into());
            h.push("Content-Transfer-Encoding: quoted-printable".into());
            out = h.join("\r\n");
            out.push_str("\r\n\r\n");
            out.push_str(&quoted_printable(m.text));
            out.push_str("\r\n");
        }
        Some(ics) => {
            // Calendars read the text/calendar alternative; people the text.
            let boundary = format!("=_carteiro_{}", crate::b64::encode_with(&mid, crate::b64::URL_SAFE, false).chars().take(24).collect::<String>());
            h.push(format!("Content-Type: multipart/alternative; boundary=\"{boundary}\""));
            out = h.join("\r\n");
            out.push_str(&format!(
                "\r\n\r\n--{boundary}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n{}\r\n--{boundary}\r\nContent-Type: text/calendar; method=REPLY; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n{}\r\n--{boundary}--\r\n",
                quoted_printable(m.text),
                quoted_printable(ics)
            ));
        }
    }
    Ok((mid, out.into_bytes()))
}

#[cfg(test)]
mod tests {
    use super::*;

    const RAW: &[u8] = b"Message-ID: <abc@x>\r\nIn-Reply-To: <p@x>\r\nReferences: <r@x> <p@x>\r\nFrom: Ann Smith <ANN@Example.com>\r\nTo: bob@example.com, \"Cee\" <c@example.com>\r\nSubject: Re: Plans\r\nDate: Tue, 1 Oct 2024 10:00:00 +0000\r\n\r\nSounds good!\r\n\r\nOn Mon, Bob wrote:\r\n> what about friday?\r\n";

    #[test]
    fn parses_meta() {
        let m = parse_meta(RAW);
        assert_eq!(m.message_id, "abc@x");
        assert_eq!(m.in_reply_to, vec!["p@x"]);
        assert_eq!(m.references, vec!["r@x", "p@x"]);
        assert_eq!(m.from, Addr { name: "Ann Smith".into(), email: "ann@example.com".into() });
        assert_eq!(m.to.len(), 2);
        assert_eq!(m.subject, "Re: Plans");
        assert_eq!(m.date, 1727776800);
        assert_eq!(m.snippet, "Sounds good!");
    }

    #[test]
    fn attachments_round_trip() {
        let me = Addr { name: String::new(), email: "me@x.org".into() };
        let data: Vec<u8> = (0..10_000u32).map(|i| (i * 7 % 256) as u8).collect();
        let f = |name: &str, mime: &str, data: &[u8]| OutgoingFile { name: name.into(), mime: mime.into(), data: data.into() };
        let files = [
            f("relatório \"final\".pdf", "application/pdf", &data),
            f("a\r\nX-Evil: 1/b.txt", "text/plain\r\nX-Evil: 1", b"hi"),
            f("mail.eml", "message/rfc822", b"Subject: x\r\n\r\ny"),
            f("empty", "", b""),
        ];
        let (_, raw) = build_message(&Outgoing { from: &me, to: &[], cc: &[], bcc: &[], subject: "s", text: "Olá", in_reply_to: None, references: &[], calendar: None, files: &files }).unwrap();
        assert!(!raw.windows(9).any(|w| w == b"\r\nX-Evil"), "no injected header");
        assert_eq!(parse_body(&raw).text.unwrap().trim_end(), "Olá");
        assert!(parse_meta(&raw).has_attachments);
        let got = all_attachments(&raw);
        assert_eq!(got.iter().map(|g| g.0.as_str()).collect::<Vec<_>>(), ["relatório \"final\".pdf", "a__X-Evil: 1_b.txt", "mail.eml", "empty"]);
        for (g, f) in got.iter().zip(&files) {
            assert_eq!(g.1, f.data, "{}", f.name);
        }
    }

    // Message ids a sender folded across lines, padded or mangled: the
    // whitespace goes (ids can't contain any) so the key is one plain line.
    #[test]
    fn message_ids_lose_folding_and_whitespace() {
        let cases: &[(&[u8], &str)] = &[
            // An encoded word folded mid-id (as some senders do).
            (b"Message-ID: <AEE.1.H?=\r\n =?UTF-8?Q?mail.jo=5Fdoe@example.net>\r\n", "AEE.1.H?==?UTF-8?Q?mail.jo=5Fdoe@example.net"),
            (b"Message-ID:\r\n <abc@x>\r\n", "abc@x"),
            (b"Message-ID: <abc\r\n\t@x>\r\n", "abc@x"),
            (b"Message-ID: <a b@x>\r\n", "ab@x"),
            (b"Message-ID:   <abc@x>   \r\n", "abc@x"),
            (b"Message-ID: abc@x\r\n", "abc@x"),
            (b"Message-ID: <abc@x>\n", "abc@x"),
        ];
        for (head, want) in cases {
            let raw = [*head, &b"From: a@x\r\nSubject: s\r\n\r\nbody\r\n"[..]].concat();
            let m = parse_meta(&raw);
            assert_eq!(m.message_id, *want, "{}", String::from_utf8_lossy(head));
        }
    }

    #[test]
    fn reference_ids_lose_folding_too() {
        let raw = b"Message-ID: <r@x>\r\nIn-Reply-To: <AEE.1.H?=\r\n =?UTF-8?Q?mail@v>\r\nReferences: <one\r\n @x>\r\n <AEE.1.H?=\r\n =?UTF-8?Q?mail@v>\r\nFrom: a@x\r\n\r\nhi\r\n";
        let m = parse_meta(raw);
        assert_eq!(m.in_reply_to, vec!["AEE.1.H?==?UTF-8?Q?mail@v"]);
        assert!(m.references.iter().all(|r| !r.chars().any(char::is_whitespace)), "{:?}", m.references);
        assert!(m.references.contains(&"AEE.1.H?==?UTF-8?Q?mail@v".to_string()), "{:?}", m.references);
    }

    #[test]
    fn clean_id_keeps_ordinary_ids() {
        for id in ["abc@x", "CAB7xq+Zk9-w@mail.example.com", "f00dcafe-1234@example.org", "x.y_z=1@[127.0.0.1]"] {
            assert_eq!(clean_id(&format!("<{id}>")), id);
            assert_eq!(clean_id(id), id);
        }
        assert_eq!(clean_id("<>"), "");
        assert_eq!(clean_id(" \r\n\t "), "");
    }

    #[test]
    fn bcc_from_sent_copies() {
        let raw = b"From: me@x.org\r\nTo: a@x.org\r\nBcc: Boss <boss@x.org>, c@x.org\r\nSubject: s\r\n\r\nhi\r\n";
        let b = bcc_of(raw);
        assert_eq!(b.iter().map(|a| a.email.as_str()).collect::<Vec<_>>(), ["boss@x.org", "c@x.org"]);
        assert_eq!(b[0].name, "Boss");
        assert!(bcc_of(b"From: a@x\r\nSubject: s\r\n\r\nhi\r\n").is_empty());
    }

    #[test]
    fn synthesizes_missing_message_id() {
        let m = parse_meta(b"From: a@b\r\nSubject: x\r\n\r\nhi");
        assert!(m.message_id.ends_with("@carteiro.local"));
    }

    #[test]
    fn splits_quotes() {
        let (n, q) = split_quoted("Yes.\n\nOn Tue, 1 Oct 2024, Bob <b@x> wrote:\n> hi\n> there\n");
        assert_eq!(n, "Yes.");
        assert!(q.starts_with("On Tue"));

        let (n, q) = split_quoted("Ok\r\n\r\n-----Original Message-----\r\nFrom: x\r\n");
        assert_eq!(n, "Ok");
        assert!(q.contains("Original"));

        let (n, _) = split_quoted("Ok\n\nFrom: Bob\nSent: Monday\nSubject: x\n");
        assert_eq!(n, "Ok");

        // Interleaved replies keep everything.
        let (n, q) = split_quoted("> q1\nanswer1\n> q2\nanswer2");
        assert_eq!(n, "> q1\nanswer1\n> q2\nanswer2");
        assert!(q.is_empty());
    }

    #[test]
    fn parses_address_lists() {
        let l = parse_address_list("\"Smith, Ann\" <ann@x.org>; bob@y.org,").unwrap();
        assert_eq!(l, vec![Addr { name: "Smith, Ann".into(), email: "ann@x.org".into() }, Addr { name: "".into(), email: "bob@y.org".into() }]);
        assert!(parse_address_list("not an address").is_err());
    }

    #[test]
    fn writes_non_ascii_safely() {
        let from = Addr { name: "Gabriel Carvalho, Jr.".into(), email: "g@x.org".into() };
        let to = vec![Addr { name: "José Ñúñez".into(), email: "j@y.org".into() }];
        let body = "Olá! Preço = 10€\nline with trailing space \n.dot";
        let (_, bytes) = build_message(&Outgoing {
            from: &from,
            to: &to,
            cc: &[],
            bcc: &[],
            subject: "Reunião — próxima semana",
            text: body,
            in_reply_to: None,
            references: &[],
            calendar: None,
            files: &[],
        })
        .unwrap();
        assert!(bytes.is_ascii(), "message must be 7-bit on the wire");
        let msg = MessageParser::default().parse(&bytes).unwrap();
        assert_eq!(msg.subject(), Some("Reunião — próxima semana"));
        assert_eq!(msg.body_text(0).unwrap().replace("\r\n", "\n").trim_end_matches('\n'), body);
        let m = parse_meta(&bytes);
        assert_eq!(m.from.name, "Gabriel Carvalho, Jr.");
        assert_eq!(m.to[0].name, "José Ñúñez");
        assert!(m.date > 0);
    }

    #[test]
    fn rejects_header_injection() {
        let from = Addr { name: "x".into(), email: "x@y.org".into() };
        let r = build_message(&Outgoing { from: &from, to: &[], cc: &[], bcc: &[], subject: "hi\r\nBcc: victim@z.org", text: "", in_reply_to: None, references: &[], calendar: None, files: &[] });
        assert!(r.is_err());
    }

    #[test]
    fn dates() {
        assert_eq!(rfc2822_date(1794216600), "Mon, 09 Nov 2026 09:30:00 +0000");
    }

    #[test]
    fn builds_reply_that_parses_back() {
        let from = Addr { name: "Me".into(), email: "me@x.org".into() };
        let to = vec![Addr { name: "".into(), email: "you@y.org".into() }];
        let refs = vec!["r@x".to_string(), "p@x".to_string()];
        let (mid, bytes) = build_message(&Outgoing {
            from: &from,
            to: &to,
            cc: &[],
            bcc: &[],
            subject: "Re: Plans",
            text: "Sure",
            in_reply_to: Some("p@x"),
            references: &refs,
            calendar: None,
            files: &[],
        })
        .unwrap();
        let m = parse_meta(&bytes);
        assert_eq!(m.message_id, mid);
        assert_eq!(m.in_reply_to, vec!["p@x"]);
        assert_eq!(m.references, refs);
        assert_eq!(m.to, to);
    }
}

#[cfg(test)]
mod body_tests {
    use super::*;

    #[test]
    fn plain_text_mail_has_no_html_body() {
        let plain = parse_body(b"Subject: x\r\nContent-Type: text/plain\r\n\r\nHello\r\n> quoted\r\n");
        assert_eq!(plain.html, None);
        assert!(plain.text.unwrap().contains("> quoted"));
        let alt = parse_body(b"Subject: x\r\nContent-Type: multipart/alternative; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nHi\r\n--b\r\nContent-Type: text/html\r\n\r\n<p>Hi</p>\r\n--b--\r\n");
        assert_eq!(alt.html.as_deref().map(str::trim), Some("<p>Hi</p>"));
    }
}

#[cfg(test)]
mod injection_tests {
    use super::*;

    #[test]
    fn encoded_line_breaks_never_become_headers() {
        // "Invoice\r\nBcc: attacker@evil.example", hidden in an encoded word.
        let raw = b"From: a@x.org\r\nSubject: =?UTF-8?B?SW52b2ljZQ0KQmNjOiBhdHRhY2tlckBldmlsLmV4YW1wbGU=?=\r\n\r\nbody";
        let meta = parse_meta(raw);
        let from = Addr { name: String::new(), email: "me@x.org".into() };
        let to = [Addr { name: String::new(), email: "a@x.org".into() }];
        let out = Outgoing { from: &from, to: &to, cc: &[], bcc: &[], subject: &meta.subject, text: "hi", in_reply_to: None, references: &[], calendar: None, files: &[] };
        match build_message(&out) {
            Err(_) => {}
            Ok((_, msg)) => {
                let headers = String::from_utf8_lossy(&msg).split("\r\n\r\n").next().unwrap_or("").to_ascii_lowercase();
                assert!(!headers.lines().any(|l| l.starts_with("bcc:")), "injected header: {headers}");
            }
        }
    }

    #[test]
    fn writes_invitation_replies_and_names_inline_invitations() {
        let from = Addr { name: "Me".into(), email: "me@y.org".into() };
        let to = [Addr { name: String::new(), email: "ana@x.org".into() }];
        let ics = "BEGIN:VCALENDAR\r\nMETHOD:REPLY\r\nBEGIN:VEVENT\r\nUID:u\r\nDTSTART:20261117T100000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
        let (_, bytes) = build_message(&Outgoing { from: &from, to: &to, cc: &[], bcc: &[], subject: "Accepted: Sync", text: "Me has accepted.", in_reply_to: None, references: &[], calendar: Some(ics), files: &[] }).unwrap();
        let text = String::from_utf8_lossy(&bytes);
        assert!(text.contains("multipart/alternative") && text.contains("text/calendar; method=REPLY"));
        let parts = crate::invites::calendar_parts(&bytes);
        assert_eq!(parts.len(), 1, "a calendar finds the reply");
        assert_eq!(crate::ical::calendar_method(&parts[0]), "REPLY");
        assert_eq!(parse_body(&bytes).text.as_deref().map(str::trim), Some("Me has accepted."));
        // An invitation sent inline is listed under a useful name.
        let inline = b"From: a@x.org\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nhi\r\n--b\r\nContent-Type: text/calendar; method=REQUEST\r\n\r\nBEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n--b--\r\n";
        assert!(parse_body(inline).attachments.iter().any(|a| a.name == "invitation.ics"));
    }
}
