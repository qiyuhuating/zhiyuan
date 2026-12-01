//! Fast, read-only preview of ordinary committed chat transcripts.
//! Unsupported or interrupted sessions must use the authoritative Studio engine.
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{self, Read},
    path::Path,
    sync::Arc,
};

const MAX_FILE: u64 = 8 * 1024 * 1024;
const MAX_TOTAL: u64 = 32 * 1024 * 1024;
const MAX_SESSIONS: usize = 256;
type Preview<T> = Result<T, String>;

fn fail<T>() -> Preview<T> {
    Err("Requires Studio session recovery".into())
}
fn number(value: &Value) -> Preview<u64> {
    value
        .as_u64()
        .filter(|n| *n <= 9_007_199_254_740_991)
        .ok_or_else(|| "Invalid event number".into())
}
fn string(value: &Value) -> Preview<&str> {
    value
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Invalid event string".into())
}
fn keys(value: &Value, allowed: &[&str]) -> bool {
    value
        .as_object()
        .is_some_and(|obj| obj.keys().all(|k| allowed.contains(&k.as_str())))
}
fn metadata_exists(path: &Path) -> Preview<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.to_string()),
    }
}
fn safe_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}
fn js_whitespace(c: char) -> bool {
    matches!(c, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}
fn text(value: &Value, assistant: bool) -> Preview<String> {
    if let Some(s) = value.as_str() {
        return Ok(s.to_owned());
    }
    let blocks = value.as_array().ok_or("Unsupported content")?;
    let mut result = String::new();
    for block in blocks {
        // The Win32 transcript already excludes private reasoning. Preserve
        // that presentation without exposing model-only content.
        if assistant
            && matches!(
                block["type"].as_str(),
                Some("thinking" | "redacted_thinking")
            )
        {
            continue;
        }
        if block["type"] != "text" || !keys(block, &["type", "text"]) {
            return fail();
        }
        result.push_str(block["text"].as_str().ok_or("Invalid text block")?);
    }
    Ok(result)
}
fn parse(id: &str, raw: &str) -> Preview<(Value, Option<String>)> {
    let mut session = Value::Null;
    let mut messages = Vec::new();
    let mut last_seq = None;
    let mut request: Option<String> = None;
    let mut last_committed = None;
    let mut requests = HashSet::new();
    let mut uuids = HashSet::new();
    let mut updated = 0;
    for line in raw
        .lines()
        .filter(|line| !line.trim_matches(js_whitespace).is_empty())
    {
        let event: Value = serde_json::from_str(line).map_err(|e| e.to_string())?;
        if event["version"] != 1 || event["sessionId"] != id {
            return fail();
        }
        let seq = number(&event["seq"])?;
        if last_seq.is_some_and(|last| seq <= last) {
            return fail();
        }
        last_seq = Some(seq);
        let timestamp = number(&event["timestamp"])?;
        updated = updated.max(timestamp);
        match event["type"].as_str() {
            Some("session_created") if session.is_null() => {
                if !keys(
                    &event,
                    &[
                        "version",
                        "sessionId",
                        "seq",
                        "timestamp",
                        "type",
                        "bookId",
                        "sessionKind",
                        "profileId",
                        "workId",
                        "title",
                        "createdAt",
                        "updatedAt",
                        "modelOverride",
                        "serviceOverride",
                    ],
                ) || event.get("bookId") != Some(&Value::Null)
                    || event["sessionKind"] != "chat"
                    || event.get("workId").is_some_and(|v| !v.is_null())
                    || event.get("profileId").is_some_and(|v| v != "general")
                    || event
                        .get("title")
                        .is_some_and(|v| !v.is_null() && !v.is_string())
                {
                    return fail();
                }
                let mut row = json!({"sessionId":id,"bookId":null,"sessionKind":"chat","workId":null,"title":event["title"],"createdAt":number(&event["createdAt"])?});
                for name in ["profileId", "modelOverride", "serviceOverride"] {
                    if let Some(value) = event.get(name) {
                        string(value)?;
                        row[name] = value.clone();
                    }
                }
                updated = updated.max(number(&event["updatedAt"])?);
                session = row;
            }
            Some("session_metadata_updated") if !session.is_null() && request.is_none() => {
                if !keys(
                    &event,
                    &[
                        "version",
                        "sessionId",
                        "seq",
                        "timestamp",
                        "type",
                        "title",
                        "updatedAt",
                        "modelOverride",
                        "serviceOverride",
                    ],
                ) {
                    return fail();
                }
                if let Some(title) = event.get("title") {
                    if !title.is_null() && !title.is_string() {
                        return fail();
                    }
                    session["title"] = title.clone();
                }
                for name in ["modelOverride", "serviceOverride"] {
                    if let Some(value) = event.get(name) {
                        string(value)?;
                        session[name] = value.clone();
                    }
                }
                updated = updated.max(number(&event["updatedAt"])?);
            }
            Some("request_started") if !session.is_null() && request.is_none() => {
                if !keys(
                    &event,
                    &[
                        "version",
                        "sessionId",
                        "seq",
                        "timestamp",
                        "type",
                        "requestId",
                        "sessionKind",
                        "profileId",
                        "workId",
                        "input",
                    ],
                ) || !event["input"].is_string()
                    || event.get("sessionKind").is_some_and(|v| v != "chat")
                    || event.get("profileId").is_some_and(|v| v != "general")
                    || event.get("workId").is_some_and(|v| !v.is_null())
                {
                    return fail();
                }
                let id = string(&event["requestId"])?;
                if !requests.insert(id.to_owned()) {
                    return fail();
                }
                request = Some(id.to_owned());
            }
            Some("message")
                if request.as_deref() == event["requestId"].as_str() && request.is_some() =>
            {
                if !keys(
                    &event,
                    &[
                        "version",
                        "sessionId",
                        "seq",
                        "timestamp",
                        "type",
                        "requestId",
                        "uuid",
                        "parentUuid",
                        "role",
                        "visibility",
                        "piTurnIndex",
                        "message",
                        "display",
                    ],
                ) {
                    return fail();
                }
                let uuid = string(&event["uuid"])?;
                if !uuids.insert(uuid.to_owned()) {
                    return fail();
                }
                if let Some(parent) = event.get("parentUuid").and_then(Value::as_str) {
                    if parent.is_empty() || parent == uuid || !uuids.contains(parent) {
                        return fail();
                    }
                } else if event.get("parentUuid") != Some(&Value::Null) {
                    return fail();
                }
                if let Some(index) = event.get("piTurnIndex") {
                    number(index)?;
                }
                if event.get("visibility").is_some_and(|v| v != "conversation") {
                    return fail();
                }
                let role = string(&event["role"])?;
                if !matches!(role, "user" | "assistant" | "system")
                    || event["message"]["role"] != role
                {
                    return fail();
                }
                let content = text(&event["message"]["content"], role == "assistant")?;
                let mut content = content;
                if let Some(display) = event.get("display") {
                    // Plain completion envelopes are common. Attachments, tool
                    // executions, and reasoning stay with the canonical engine.
                    if role != "assistant" || !keys(display, &["completion"]) {
                        return fail();
                    }
                    let completion = &display["completion"];
                    if !keys(completion, &["status", "message"])
                        || !matches!(
                            completion["status"].as_str(),
                            Some("answered" | "delivered" | "needs_input" | "blocked")
                        )
                    {
                        return fail();
                    }
                    content = completion["message"]
                        .as_str()
                        .ok_or("Invalid completion")?
                        .to_owned();
                }
                if !content.is_empty() {
                    messages.push(json!({"role":role,"content":content,"timestamp":timestamp}));
                }
            }
            Some("request_committed")
                if request.is_some() && request.as_deref() == event["requestId"].as_str() =>
            {
                if !keys(
                    &event,
                    &[
                        "version",
                        "sessionId",
                        "seq",
                        "timestamp",
                        "type",
                        "requestId",
                    ],
                ) {
                    return fail();
                }
                last_committed = request.take();
            }
            _ => return fail(),
        }
    }
    if session.is_null() || request.is_some() {
        return fail();
    }
    if session["title"].is_null() {
        if let Some(first) = messages.iter().find(|m| m["role"] == "user") {
            let value = first["content"]
                .as_str()
                .unwrap_or("")
                .split(js_whitespace)
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(" ");
            if !value.is_empty() {
                session["title"] = Value::String(value);
            }
        }
    }
    session["updatedAt"] = updated.into();
    session["messages"] = Value::Array(messages);
    Ok((session, last_committed))
}

pub(crate) fn no_pending_recovery(root: &Path) -> Preview<()> {
    // The normal recovery engine owns all repairs. Preview never interprets
    // a project with a pending atomic file transaction.
    let mut directories = vec![root.to_owned()];
    let mut visited = 0;
    while let Some(dir) = directories.pop() {
        visited += 1;
        if visited > 4096 {
            return fail();
        }
        for entry in fs::read_dir(dir).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let kind = entry.file_type().map_err(|e| e.to_string())?;
            if !kind.is_dir() {
                continue;
            }
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if name.starts_with(".inkos-file-txn-") {
                return fail();
            }
            if !name.starts_with('.') && name != "node_modules" {
                directories.push(entry.path());
            }
        }
    }
    Ok(())
}
// Cache exact source bytes, not timestamps alone. A changed file is the only
// file reparsed; unchanged files are never cloned into the summary response.
const CACHE_BYTES: usize = 4 * 1024 * 1024;
const CACHE_ENTRIES: usize = 64;
struct CachedSession {
    raw: String,
    session: Arc<Value>,
    committed: Option<String>,
    cost: usize,
}
#[derive(Default)]
pub struct SessionIndex {
    entries: HashMap<String, CachedSession>,
    bytes: usize,
}
impl SessionIndex {
    pub fn clear(&mut self) {
        self.entries.clear();
        self.bytes = 0;
    }
    fn remove(&mut self, id: &str) {
        if let Some(entry) = self.entries.remove(id) {
            self.bytes -= entry.cost;
        }
    }
    fn decode(&mut self, id: &str, raw: String, completed: Option<String>) -> Preview<Arc<Value>> {
        if let Some(entry) = self.entries.get(id) {
            if entry.raw == raw {
                if completed.is_some() && completed != entry.committed {
                    return fail();
                }
                return Ok(Arc::clone(&entry.session));
            }
        }
        self.remove(id);
        let (session, committed) = parse(id, &raw)?;
        if completed.is_some() && completed != committed {
            return fail();
        }
        let session = Arc::new(session);
        // Account for the raw input, decoded text, and per-message JSON objects.
        let cost = raw.len().saturating_mul(3).saturating_add(
            session["messages"]
                .as_array()
                .map_or(0, |a| a.len().saturating_mul(512)),
        );
        if cost <= CACHE_BYTES {
            if self.entries.len() >= CACHE_ENTRIES || self.bytes + cost > CACHE_BYTES {
                self.clear();
            }
            self.bytes += cost;
            self.entries.insert(
                id.to_owned(),
                CachedSession {
                    raw,
                    session: Arc::clone(&session),
                    committed,
                    cost,
                },
            );
        }
        Ok(session)
    }
}
fn read_session(
    index: &mut SessionIndex,
    root: &Path,
    id: &str,
    budget: &mut u64,
) -> Preview<Arc<Value>> {
    if !safe_id(id) {
        return fail();
    }
    if metadata_exists(&root.join(".inkos/tasks").join(format!("{id}.json")))? {
        return fail();
    }
    let transport = root.join(".inkos/chat-requests").join(format!("{id}.json"));
    let completed = if metadata_exists(&transport)? {
        // Completed requests need no live reconciliation for this read-only preview.
        let file = fs::File::open(transport).map_err(|e| e.to_string())?;
        let mut raw = Vec::new();
        file.take(65537)
            .read_to_end(&mut raw)
            .map_err(|e| e.to_string())?;
        if raw.len() > 65536 {
            return fail();
        }
        let state: Value = serde_json::from_slice(&raw).map_err(|e| e.to_string())?;
        if state["sessionId"] != id
            || state["status"] != "completed"
            || !state["startedAt"].is_number()
        {
            return fail();
        }
        Some(string(&state["requestId"])?.to_owned())
    } else {
        None
    };
    let path = root.join(".inkos/sessions").join(format!("{id}.jsonl"));
    let file = fs::File::open(&path).map_err(|e| e.to_string())?;
    let before = file.metadata().map_err(|e| e.to_string())?;
    if !before.is_file() || before.len() > MAX_FILE || before.len() > *budget {
        return fail();
    }
    let mut raw = String::new();
    file.take(before.len() + 1)
        .read_to_string(&mut raw)
        .map_err(|e| e.to_string())?;
    let after = fs::metadata(path).map_err(|e| e.to_string())?;
    if raw.len() as u64 != before.len()
        || before.len() != after.len()
        || before.modified().ok() != after.modified().ok()
    {
        return fail();
    }
    *budget -= before.len();
    index.decode(id, raw, completed)
}
pub(crate) fn check_project(root: &Path) -> Preview<()> {
    if !root.join("inkos.json").is_file() {
        return fail();
    }
    no_pending_recovery(root)
}
pub fn list(index: &mut SessionIndex, root: &Path) -> Preview<Value> {
    check_project(root)?;
    let entries = match fs::read_dir(root.join(".inkos/sessions")) {
        Ok(entries) => entries,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            index.clear();
            return Ok(json!({"sessions":[]}));
        }
        Err(e) => return Err(e.to_string()),
    };
    let mut rows = Vec::new();
    let mut budget = MAX_TOTAL;
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name();
        let name = name.to_str().ok_or("Unsupported session filename")?;
        let Some(id) = name.strip_suffix(".jsonl") else {
            continue;
        };
        if rows.len() >= MAX_SESSIONS || !entry.file_type().map_err(|e| e.to_string())?.is_file() {
            return fail();
        }
        let session = read_session(index, root, id, &mut budget)?;
        let count = session["messages"].as_array().unwrap().len();
        let mut summary: serde_json::Map<String, Value> = session
            .as_object()
            .unwrap()
            .iter()
            .filter(|(key, _)| key.as_str() != "messages")
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect();
        summary.insert("messageCount".into(), count.into());
        rows.push(Value::Object(summary));
    }
    let live: HashSet<&str> = rows
        .iter()
        .filter_map(|row| row["sessionId"].as_str())
        .collect();
    index.entries.retain(|id, _| live.contains(id.as_str()));
    index.bytes = index.entries.values().map(|entry| entry.cost).sum();
    rows.sort_by(|a, b| {
        b["updatedAt"]
            .as_u64()
            .cmp(&a["updatedAt"].as_u64())
            .then_with(|| a["sessionId"].as_str().cmp(&b["sessionId"].as_str()))
    });
    Ok(json!({"sessions":rows}))
}
pub fn detail(index: &mut SessionIndex, root: &Path, id: &str) -> Preview<Value> {
    check_project(root)?;
    let mut budget = MAX_FILE;
    let session = read_session(index, root, id, &mut budget)?;
    Ok(json!({"session":session.as_ref(),"chatRequest":null}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn plain_chat_and_unsupported_events() {
        let raw = r#"{"version":1,"sessionId":"a","seq":1,"timestamp":1,"type":"session_created","bookId":null,"sessionKind":"chat","profileId":"general","title":null,"createdAt":1,"updatedAt":1}
{"version":1,"sessionId":"a","seq":2,"timestamp":2,"type":"request_started","requestId":"r","input":"hi"}
{"version":1,"sessionId":"a","seq":3,"timestamp":3,"type":"message","requestId":"r","uuid":"u","parentUuid":null,"role":"user","message":{"role":"user","content":"你好   世界"}}
{"version":1,"sessionId":"a","seq":4,"timestamp":4,"type":"message","requestId":"r","uuid":"v","parentUuid":"u","role":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"回答"}]}}
{"version":1,"sessionId":"a","seq":5,"timestamp":5,"type":"request_committed","requestId":"r"}"#;
        let (value, committed) = parse("a", raw).unwrap();
        assert_eq!(committed.as_deref(), Some("r"));
        assert_eq!(value["title"], "你好 世界");
        assert_eq!(value["messages"].as_array().unwrap().len(), 2);
        assert_eq!(value["updatedAt"], 5);
        assert!(parse("a", raw.rsplit_once('\n').unwrap().0).is_err());
        assert!(parse(
            "a",
            &raw.replace("\"type\":\"text\"", "\"type\":\"toolCall\"")
        )
        .is_err());
        assert!(parse("b", raw).is_err());
        let mut index = SessionIndex::default();
        let first = index.decode("a", raw.to_owned(), Some("r".into())).unwrap();
        let same = index.decode("a", raw.to_owned(), Some("r".into())).unwrap();
        assert!(Arc::ptr_eq(&first, &same));
        let changed = raw.replace("你好   世界", "新消息");
        let replacement = index.decode("a", changed, Some("r".into())).unwrap();
        assert!(!Arc::ptr_eq(&first, &replacement));
        assert_eq!(replacement["title"], "新消息");
        assert!(index
            .decode("a", raw.to_owned(), Some("wrong".into()))
            .is_err());
        assert!(index
            .decode("a", raw.rsplit_once('\n').unwrap().0.to_owned(), None)
            .is_err());
    }
}
