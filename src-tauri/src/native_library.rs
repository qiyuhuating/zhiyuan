//! Read-only native library overview. Work files remain authoritative; this
//! intentionally does not implement editing or the full Studio API schema.
use serde_json::Value;
use std::{
    collections::{BTreeSet, HashMap},
    fs,
    io::{self, Read},
    path::Path,
};

type Result<T> = std::result::Result<T, String>;
const MAX_WORKS: usize = 4096;
const MAX_JSON: u64 = 4 * 1024 * 1024;

fn read_json(path: &Path) -> Result<Option<Value>> {
    let file = match fs::File::open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.to_string()),
    };
    let mut bytes = Vec::new();
    file.take(MAX_JSON + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 > MAX_JSON {
        return Err("作品元数据超出原生预览上限".into());
    }
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|e| e.to_string())
}
fn field<'a>(value: &'a Value, key: &str) -> Result<&'a str> {
    value[key]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 4096)
        .ok_or_else(|| format!("无效作品字段：{key}"))
}
fn line(s: &str) -> String {
    s.chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect()
}
fn chapter_progress(source: &Path) -> Result<u64> {
    let directory = source.join("chapters");
    let Some(index) = read_json(&directory.join("index.json"))? else {
        return Ok(0);
    };
    let rows = index.as_array().ok_or("章节索引不是数组")?;
    let indexed = rows
        .iter()
        .map(|row| {
            row["number"]
                .as_u64()
                .filter(|n| *n > 0 && *n <= 9_007_199_254_740_991)
                .ok_or("无效章节序号")
        })
        .collect::<std::result::Result<BTreeSet<_>, _>>()?;
    let entries = match fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(0),
        Err(e) => return Err(e.to_string()),
    };
    let mut files = BTreeSet::new();
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name();
        if let Some((digits, _)) = name.to_string_lossy().split_once('_') {
            if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) {
                files.insert(digits.parse::<u64>().map_err(|_| "章节序号超出范围")?);
            }
        }
    }
    if indexed != files {
        return Err("章节索引与文件不一致，需要 Studio 检查".into());
    }
    Ok((1..).take_while(|number| indexed.contains(number)).count() as u64)
}

struct Row {
    id: String,
    updated: String,
    label: String,
}
fn work_label(work: &Value, chapters: Option<u64>, incomplete: bool) -> Result<String> {
    let profile = field(work, "profileId")?;
    let title = line(field(work, "title")?);
    let status = line(field(work, "status")?);
    let kind = match profile {
        "longform-novel" => "长篇小说",
        "interactive-film" => "互动影片",
        "short-fiction" => "短篇",
        other => other,
    };
    let progress = if incomplete {
        " · 尚未初始化".to_owned()
    } else {
        chapters.map(|n| format!(" · {n} 章")).unwrap_or_default()
    };
    Ok(format!("{title}  [{} · {status}{progress}]", line(kind)))
}
fn read_work(dir: &Path) -> Result<Option<Row>> {
    let Some(manifest) = read_json(&dir.join("work.json"))? else {
        return Ok(None);
    };
    let id = field(&manifest, "id")?;
    if dir.file_name().and_then(|n| n.to_str()) != Some(id)
        || manifest["version"] != 2
        || !matches!(
            manifest["status"].as_str(),
            Some("draft" | "active" | "archived")
        )
        || !manifest["artifacts"].is_array()
        || !manifest["lineage"].is_array()
        || !manifest["metadata"].is_object()
    {
        return Err("作品清单需要 Studio 校验".into());
    }
    let source = dir.join("source");
    let (chapters, incomplete) = if field(&manifest, "profileId")? == "longform-novel" {
        match read_json(&source.join("book.json"))? {
            Some(book) => {
                if field(&book, "id")? != id {
                    return Err("作品 ID 不一致".into());
                }
                field(&book, "title")?;
                (Some(chapter_progress(&source)?), false)
            }
            None => (None, true),
        }
    } else {
        (None, false)
    };
    Ok(Some(Row {
        id: id.to_owned(),
        updated: field(&manifest, "updatedAt")?.to_owned(),
        label: work_label(&manifest, chapters, incomplete)?,
    }))
}
fn render(mut rows: Vec<Row>) -> String {
    rows.sort_by(|a, b| b.updated.cmp(&a.updated).then_with(|| a.id.cmp(&b.id)));
    let mut text = format!(
        "作品库 · {} 个作品\r\n只读本地预览，编辑和完整校验请打开 Studio。\r\n\r\n",
        rows.len()
    );
    for row in rows {
        if text.len() + row.label.len() > 1024 * 1024 {
            text.push_str("[其余作品请在 Studio 中查看]\r\n");
            break;
        }
        text.push_str(&row.label);
        text.push_str("\r\n");
    }
    text
}
pub fn read(root: &Path) -> Result<String> {
    crate::native_session::check_project(root)?;
    let entries = match fs::read_dir(root.join("works")) {
        Ok(entries) => entries,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(render(Vec::new())),
        Err(e) => return Err(e.to_string()),
    };
    let mut dirs = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        if entry.file_type().map_err(|e| e.to_string())?.is_dir() {
            if dirs.len() >= MAX_WORKS {
                return Err("作品数量超出原生预览上限".into());
            }
            dirs.push(entry.path());
        }
    }
    let chunk = dirs.len().div_ceil(8).max(1);
    let rows = std::thread::scope(|scope| -> Result<Vec<Row>> {
        let tasks: Vec<_> = dirs
            .chunks(chunk)
            .map(|part| {
                scope.spawn(move || -> Result<Vec<Row>> {
                    let mut rows = Vec::new();
                    for dir in part {
                        if let Some(row) = read_work(dir)? {
                            rows.push(row);
                        }
                    }
                    Ok(rows)
                })
            })
            .collect();
        let mut rows = Vec::new();
        for task in tasks {
            rows.extend(task.join().map_err(|_| "作品读取线程异常")??);
        }
        Ok(rows)
    })?;
    Ok(render(rows))
}
pub fn from_api(value: Value) -> Result<String> {
    let works = value["works"]["works"].as_array().ok_or("无效作品列表")?;
    let books = value["books"]["books"].as_array().ok_or("无效小说列表")?;
    let progress: HashMap<&str, u64> = books
        .iter()
        .filter_map(|book| Some((book["id"].as_str()?, book["chaptersWritten"].as_u64()?)))
        .collect();
    let incomplete = value["books"]["incompleteWorkIds"]
        .as_array()
        .ok_or("无效未初始化作品列表")?;
    let mut rows = Vec::new();
    for work in works {
        let id = field(work, "id")?;
        rows.push(Row {
            id: id.to_owned(),
            updated: field(work, "updatedAt")?.to_owned(),
            label: work_label(
                work,
                progress.get(id).copied(),
                incomplete.iter().any(|v| v.as_str() == Some(id)),
            )?,
        });
    }
    Ok(render(rows))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn preview_matches_api_and_detects_inconsistent_chapters() {
        let root = std::env::temp_dir().join(format!(
            "zhiyuan-native-library-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let dir = root.join("works/book/source/chapters");
        fs::create_dir_all(&dir).unwrap();
        struct Cleanup(std::path::PathBuf);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        let _cleanup = Cleanup(root.clone());
        fs::write(root.join("inkos.json"), "{}").unwrap();
        let manifest = serde_json::json!({"version":2,"id":"book","title":"测试作品","profileId":"longform-novel","status":"active","updatedAt":"2026-01-01","artifacts":[],"lineage":[],"metadata":{}});
        fs::write(root.join("works/book/work.json"), manifest.to_string()).unwrap();
        fs::write(
            root.join("works/book/source/book.json"),
            r#"{"id":"book","title":"测试作品"}"#,
        )
        .unwrap();
        fs::write(dir.join("index.json"), r#"[{"number":1}]"#).unwrap();
        fs::write(dir.join("0001_title.md"), "正文").unwrap();
        let expected = from_api(serde_json::json!({"works":{"works":[manifest]},"books":{"books":[{"id":"book","chaptersWritten":1}],"incompleteWorkIds":[]}})).unwrap();
        assert_eq!(read(&root).unwrap(), expected);
        assert!(expected.contains("1 章"));
        fs::rename(dir.join("0001_title.md"), dir.join("0002_title.md")).unwrap();
        assert!(read(&root).is_err());
        fs::rename(dir.join("0002_title.md"), dir.join("0001_title.md")).unwrap();
        fs::create_dir(root.join(".inkos-file-txn-test")).unwrap();
        assert!(read(&root).is_err());
    }
}
