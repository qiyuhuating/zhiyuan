use napi::{bindgen_prelude::AsyncTask, Env, Task};
use napi_derive::napi;
use sha2::{Digest, Sha256};
use std::io::Read;

#[napi(object)]
pub struct Segment {
    pub heading: String,
    pub body: String,
    pub char_start: u32,
    pub char_end: u32,
}
#[napi(object)]
pub struct MarkdownFile {
    pub revision: String,
    pub bytes: u32,
    pub segments: Vec<Segment>,
}
fn whitespace(c: char) -> bool {
    matches!(c,'\u{0009}'..='\u{000d}'|'\u{0020}'|'\u{00a0}'|'\u{1680}'|'\u{2000}'..='\u{200a}'|'\u{2028}'|'\u{2029}'|'\u{202f}'|'\u{205f}'|'\u{3000}'|'\u{feff}')
}
fn heading(body: &str) -> Option<&str> {
    let hashes = body.bytes().take_while(|&b| b == b'#').count();
    if !(1..=6).contains(&hashes) {
        return None;
    }
    let rest = &body[hashes..];
    if !rest.starts_with(whitespace) {
        return None;
    }
    let title = rest.trim_start_matches(whitespace);
    if title.is_empty() || title.contains(['\n', '\r', '\u{2028}', '\u{2029}']) {
        return None;
    }
    Some(title)
}
fn split(text: &str) -> Vec<Segment> {
    let mut out = Vec::new();
    let mut current_heading = "";
    let mut at = 0;
    let mut utf16 = 0usize;
    while at < text.len() {
        while text.as_bytes().get(at) == Some(&b'\n') {
            at += 1;
            utf16 += 1;
        }
        if at == text.len() {
            break;
        }
        let start = at;
        let mut end = text.len();
        for (offset, _) in text[start..].match_indices('\n') {
            let newline = start + offset;
            // The lookahead is newline, any ECMAScript whitespace, newline.
            // Stop at the second newline rather than scanning the blank run.
            if text[newline + 1..]
                .chars()
                .take_while(|&c| whitespace(c))
                .any(|c| c == '\n')
            {
                end = newline;
                break;
            }
        }
        let raw = &text[start..end];
        let raw_len = raw.encode_utf16().count();
        let body = raw.trim_matches(whitespace);
        if !body.is_empty() {
            if let Some(title) = heading(body) {
                current_heading = title;
            } else {
                out.push(Segment {
                    heading: current_heading.to_owned(),
                    body: body.to_owned(),
                    char_start: utf16 as u32,
                    char_end: (utf16 + raw_len) as u32,
                });
            }
        }
        utf16 += raw_len;
        at = end;
    }
    out
}
pub struct ReadMarkdownTask(String);
impl Task for ReadMarkdownTask {
    type Output = Option<MarkdownFile>;
    type JsValue = Option<MarkdownFile>;
    fn compute(&mut self) -> napi::Result<Self::Output> {
        const LIMIT: u64 = 8 * 1024 * 1024;
        // The JS fallback preserves its existing IO errors and invalid UTF-8
        // replacement semantics. Limit native allocation even on growing files.
        let Ok(file) = std::fs::File::open(&self.0) else {
            return Ok(None);
        };
        let mut bytes = Vec::new();
        if file.take(LIMIT + 1).read_to_end(&mut bytes).is_err() || bytes.len() as u64 > LIMIT {
            return Ok(None);
        }
        let Ok(text) = std::str::from_utf8(&bytes) else {
            return Ok(None);
        };
        Ok(Some(MarkdownFile {
            revision: format!("sha256:{:x}", Sha256::digest(&bytes)),
            bytes: bytes.len() as u32,
            segments: split(text),
        }))
    }
    fn resolve(&mut self, _: Env, value: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(value)
    }
}
#[napi]
pub fn read_markdown_file(path: String) -> AsyncTask<ReadMarkdownTask> {
    AsyncTask::new(ReadMarkdownTask(path))
}
