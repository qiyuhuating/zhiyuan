mod context_files;
mod markdown_file;
pub use context_files::read_context_files;
mod phrase_aux;
mod raw_rank;
pub use markdown_file::read_markdown_file;
mod sqlite;
mod term_rank;
use napi::{bindgen_prelude::AsyncTask, Env, Error, Task};
use napi_derive::napi;
use sqlite::{Db, Result};
use std::{
    collections::{HashMap, HashSet},
    sync::{
        atomic::{AtomicU64, Ordering},
        LazyLock, Mutex,
    },
};

// Only two retained indexes, with a JS idle-close lifecycle. No V8 worker.
static INDEXES: LazyLock<Mutex<Vec<(String, Index)>>> = LazyLock::new(|| Mutex::new(Vec::new()));

#[napi(object)]
pub struct Document {
    pub id: String,
    pub kind: String,
    pub source: String,
    pub title: String,
    pub body: String,
    pub title_tokens: String,
    pub body_tokens: String,
    pub metadata_json: String,
    pub content_hash: String,
}
#[napi(object)]
pub struct SearchRequest {
    pub path: String,
    pub scope: String,
    pub revision: String,
    pub base_revision: Option<String>,
    pub match_query: String,
    pub known_result: Option<String>,
    pub reuse_terms: Option<bool>,
    pub reuse_raw: Option<bool>,
    pub adaptive_raw: Option<bool>,
    pub documents: Option<Vec<Document>>,
    pub removed: Vec<String>,
    // Schema and upsert are shared with the Node implementation.
    pub schema: String,
    pub upsert: String,
}
#[napi(object)]
#[derive(Clone)]
pub struct Rank {
    pub id: String,
    pub score: f64,
}
#[napi(object)]
pub struct SearchResult {
    pub ranks: Option<Vec<Rank>>,
    pub needs_full: bool,
    pub result_id: Option<String>,
}
fn missing() -> SearchResult {
    SearchResult {
        ranks: None,
        needs_full: true,
        result_id: None,
    }
}

fn revision(db: &Db, scope: &str, expected: &str) -> Result<bool> {
    let mut stmt =
        db.prepare("SELECT 1 FROM retrieval_scope_revisions WHERE scope=? AND revision=?")?;
    stmt.query(&[scope, expected], |rows| rows.step())
}

fn update(
    db: &Db,
    req: &SearchRequest,
    docs: &[Document],
    check_terms: bool,
    mut raw: Option<&mut raw_rank::RawTerms>,
) -> Result<(bool, bool)> {
    db.transaction(true, || {
        if let Some(base) = &req.base_revision {
            if !revision(db, &req.scope, base)? { return Ok((false, false)); }
        }
        let raw_changes=if let Some(cache)=raw.as_deref_mut(){
            if req.base_revision.is_some()&&docs.len()+req.removed.len()<=16&&!cache.is_empty(){
                Some(cache.capture(db,&req.scope,docs.iter().map(|d|d.id.clone()).chain(req.removed.iter().cloned()))?)
            }else{cache.clear();None}
        }else{None};
        let mut terms_unchanged = check_terms && req.base_revision.is_some() && req.removed.is_empty();
        let mut existing = HashMap::new();
        if req.base_revision.is_none() {
            let mut stmt = db.prepare("SELECT document_id, content_hash FROM retrieval_documents WHERE scope=?")?;
            stmt.query(&[&req.scope], |rows| {
                while rows.step()? { existing.insert(rows.text(0)?, rows.text(1)?); }
                Ok(())
            })?;
        }
        let mut upsert = db.prepare(&req.upsert)?;
        let mut token_check = if terms_unchanged { Some(db.prepare("SELECT 1 FROM retrieval_documents WHERE scope=? AND document_id=? AND title_tokens=? AND body_tokens=?")?) } else { None };
        let mut keep = HashSet::new();
        for doc in docs {
            if !keep.insert(doc.id.as_str()) { return Err("Duplicate document ID".into()); }
            if existing.get(&doc.id) == Some(&doc.content_hash) { continue; }
            if terms_unchanged {
                terms_unchanged = token_check.as_mut().ok_or("Missing token comparison")?.query(
                    &[&req.scope, &doc.id, &doc.title_tokens, &doc.body_tokens], |rows| rows.step())?;
            }
            upsert.run(&[&doc.id, &req.scope, &doc.kind, &doc.source, &doc.title, &doc.body,
                &doc.title_tokens, &doc.body_tokens, &doc.metadata_json, &doc.content_hash])?;
        }
        let mut delete = db.prepare("DELETE FROM retrieval_documents WHERE scope=? AND document_id=?")?;
        if req.base_revision.is_some() {
            for id in &req.removed { delete.run(&[&req.scope, id])?; }
        } else {
            for id in existing.keys().filter(|id| !keep.contains(id.as_str())) { delete.run(&[&req.scope, id])?; }
        }
        db.prepare("INSERT INTO retrieval_scope_revisions(scope, revision) VALUES (?,?) ON CONFLICT(scope) DO UPDATE SET revision=excluded.revision")?.run(&[&req.scope, &req.revision])?;
        if let (Some(cache),Some(changes))=(raw,raw_changes){cache.apply(db,changes)?;}
        Ok((true, terms_unchanged))
    })
}

fn ranked_snapshot(db: &Db, req: &SearchRequest) -> Result<SearchResult> {
    db.transaction(false, || {
        if !revision(db, &req.scope, &req.revision)? { return Ok(missing()); }
        let mut ranks = Vec::new();
        if !req.match_query.is_empty() {
            let mut stmt = db.prepare("SELECT d.document_id, bm25(retrieval_documents_fts,5.0,1.0) AS rank FROM retrieval_documents_fts JOIN retrieval_documents d ON d.rowid=retrieval_documents_fts.rowid WHERE retrieval_documents_fts MATCH ? AND d.scope=? ORDER BY rank ASC,d.document_id ASC LIMIT 200")?;
            stmt.query(&[&req.match_query, &req.scope], |rows| {
                while rows.step()? { ranks.push(Rank { id: rows.text(0)?, score: -rows.double(1) }); }
                Ok(())
            })?;
        }
        Ok(SearchResult { ranks: Some(ranks), needs_full: false, result_id: None })
    })
}

fn search_tracked(
    db: &Db,
    req: &SearchRequest,
    check_terms: bool,
    raw: Option<&mut raw_rank::RawTerms>,
    use_raw: bool,
) -> Result<(SearchResult, bool)> {
    let result = ranked_snapshot(db, req)?;
    if !result.needs_full {
        return Ok((result, true));
    }
    let Some(docs) = &req.documents else {
        return Ok((result, true));
    };
    let mut raw = raw;
    let (updated, terms_unchanged) = update(db, req, docs, check_terms, raw.as_deref_mut())?;
    if !updated {
        return Ok((missing(), true));
    }
    if use_raw {
        if let Some(cache) = raw {
            {
                let ranked = db.transaction(false, || {
                    if !revision(db, &req.scope, &req.revision)? {
                        return Ok(None);
                    }
                    cache.rank(
                        db,
                        &req.scope,
                        &req.match_query,
                        if req.reuse_raw == Some(true) { 12 } else { 0 },
                    )
                })?;
                if let Some(ranks) = ranked {
                    return Ok((
                        SearchResult {
                            ranks: Some(ranks),
                            needs_full: false,
                            result_id: None,
                        },
                        terms_unchanged,
                    ));
                }
            }
        }
    }
    Ok((ranked_snapshot(db, req)?, terms_unchanged))
}
fn search(db: &Db, req: &SearchRequest) -> Result<SearchResult> {
    search_tracked(db, req, false, None, false).map(|(result, _)| result)
}

// BM25 uses statistics across the whole FTS table, not just the requested
// scope. Invalidate all ranks on any external commit or local write.
const RANK_CACHE_LIMIT: usize = 8;
const RANK_CACHE_BYTES: usize = 512 * 1024;
static NEXT_RESULT: AtomicU64 = AtomicU64::new(1);
struct CachedRanks {
    id: String,
    scope: String,
    revision: String,
    query: String,
    ranks: Vec<Rank>,
    bytes: usize,
}
struct Index {
    db: Db,
    version: Option<i64>,
    ranks: Vec<CachedRanks>,
    terms: term_rank::Terms,
    raw: raw_rank::RawTerms,
    last_query: String,
    writes: u8,
}
impl Index {
    fn open(req: &SearchRequest) -> Result<Self> {
        let db = Db::open(&req.path)?;
        db.exec(&req.schema)?;
        Ok(Self {
            db,
            version: None,
            ranks: Vec::new(),
            terms: term_rank::Terms::default(),
            raw: raw_rank::RawTerms::default(),
            last_query: String::new(),
            writes: 0,
        })
    }
    fn search(&mut self, req: &SearchRequest) -> Result<SearchResult> {
        let before = self.db.data_version()?;
        if self.version != Some(before) {
            self.ranks.clear();
            self.terms.clear();
            self.raw.clear();
            self.version = Some(before);
        }
        if let Some(i) = self.ranks.iter().position(|entry| {
            entry.scope == req.scope
                && entry.revision == req.revision
                && entry.query == req.match_query
        }) {
            let entry = self.ranks.remove(i);
            let result = SearchResult {
                ranks: if req.known_result.as_deref() == Some(entry.id.as_str()) {
                    None
                } else {
                    Some(entry.ranks.clone())
                },
                needs_full: false,
                result_id: Some(entry.id.clone()),
            };
            self.ranks.push(entry);
            return Ok(result);
        }
        if req.documents.is_some() {
            self.writes = self.writes.saturating_add(1);
        }
        let use_raw = req.reuse_raw == Some(true)
            || (req.adaptive_raw == Some(true)
                && self
                    .raw
                    .should_reuse(&req.match_query, &self.last_query, self.writes));
        if req.adaptive_raw == Some(true)
            && !req.match_query.is_empty()
            && req.match_query.len() <= 8192
        {
            self.last_query.clone_from(&req.match_query);
        }
        // A request carrying documents may mutate the shared FTS corpus.
        // Clear before execution even if it later fails or rolls back.
        if req.documents.is_some() {
            self.ranks.clear();
        }
        let mut result = if (req.reuse_terms == Some(true) || use_raw) && req.documents.is_none() {
            let ranked = self.db.transaction(false, || {
                if !revision(&self.db, &req.scope, &req.revision)? {
                    return Ok(None);
                }
                if self.db.data_version()? != before {
                    self.terms.clear();
                    self.raw.clear();
                    return Ok(None);
                }
                if use_raw {
                    self.raw.rank(
                        &self.db,
                        &req.scope,
                        &req.match_query,
                        if req.reuse_raw == Some(true) { 12 } else { 1 },
                    )
                } else {
                    self.terms.rank(&self.db, &req.scope, &req.match_query)
                }
            })?;
            if let Some(ranks) = ranked {
                SearchResult {
                    ranks: Some(ranks),
                    needs_full: false,
                    result_id: None,
                }
            } else {
                search(&self.db, req)?
            }
        } else {
            let (result, unchanged) = search_tracked(
                &self.db,
                req,
                !self.terms.is_empty(),
                Some(&mut self.raw),
                use_raw,
            )?;
            if !unchanged {
                self.terms.clear();
            }
            result
        };
        let after = self.db.data_version()?;
        if after != before {
            self.ranks.clear();
            self.terms.clear();
            self.raw.clear();
            self.version = Some(after);
            // Do not publish a potentially mixed-snapshot experimental rank.
            return if use_raw || (req.reuse_terms == Some(true) && req.documents.is_none()) {
                ranked_snapshot(&self.db, req)
            } else {
                Ok(result)
            };
        }
        if let Some(ranks) = &result.ranks {
            let bytes = req.scope.len()
                + req.revision.len()
                + req.match_query.len()
                + ranks.iter().map(|rank| rank.id.len() + 48).sum::<usize>()
                + 128;
            if bytes <= RANK_CACHE_BYTES {
                while self.ranks.len() >= RANK_CACHE_LIMIT
                    || self.ranks.iter().map(|entry| entry.bytes).sum::<usize>() + bytes
                        > RANK_CACHE_BYTES
                {
                    self.ranks.remove(0);
                }
                let id = NEXT_RESULT.fetch_add(1, Ordering::Relaxed).to_string();
                result.result_id = Some(id.clone());
                self.ranks.push(CachedRanks {
                    id,
                    scope: req.scope.clone(),
                    revision: req.revision.clone(),
                    query: req.match_query.clone(),
                    ranks: ranks.clone(),
                    bytes,
                });
            }
        }
        Ok(result)
    }
}

pub struct SearchTask(SearchRequest);
impl Task for SearchTask {
    type Output = SearchResult;
    type JsValue = SearchResult;
    fn compute(&mut self) -> napi::Result<SearchResult> {
        let result = (|| -> Result<SearchResult> {
            let req = &self.0;
            if req.path == ":memory:" {
                let db = Db::open(&req.path)?;
                db.exec(&req.schema)?;
                return search(&db, req);
            }
            let mut cache = INDEXES.lock().map_err(|_| "SQLite cache lock poisoned")?;
            let mut db = if let Some(i) = cache.iter().position(|(path, _)| path == &req.path) {
                cache.remove(i).1
            } else {
                Index::open(req)?
            };
            let result = db.search(req);
            if result.is_ok() {
                if cache.len() >= 2 {
                    cache.remove(0);
                }
                cache.push((req.path.clone(), db));
            }
            result
        })();
        result.map_err(Error::from_reason)
    }
    fn resolve(&mut self, _: Env, result: SearchResult) -> napi::Result<SearchResult> {
        Ok(result)
    }
}
#[napi]
pub fn search_native(request: SearchRequest) -> AsyncTask<SearchTask> {
    AsyncTask::new(SearchTask(request))
}

pub struct ReleaseTask(Option<String>);
impl Task for ReleaseTask {
    type Output = ();
    type JsValue = ();
    fn compute(&mut self) -> napi::Result<()> {
        let mut cache = INDEXES
            .lock()
            .map_err(|_| Error::from_reason("SQLite cache lock poisoned"))?;
        if let Some(path) = &self.0 {
            cache.retain(|(key, _)| key != path);
        } else {
            cache.clear();
        }
        Ok(())
    }
    fn resolve(&mut self, _: Env, _: ()) -> napi::Result<()> {
        Ok(())
    }
}
#[napi]
pub fn release_native(path: Option<String>) -> AsyncTask<ReleaseTask> {
    AsyncTask::new(ReleaseTask(path))
}
#[napi]
pub fn sqlite_version() -> String {
    unsafe { std::ffi::CStr::from_ptr(libsqlite3_sys::sqlite3_libversion()) }
        .to_string_lossy()
        .into_owned()
}
#[napi(object)]
pub struct CheckpointReport {
    pub frames: i32,
    pub checkpointed: i32,
    pub busy: bool,
}
pub struct CheckpointTask(String);
impl Task for CheckpointTask {
    type Output = CheckpointReport;
    type JsValue = CheckpointReport;
    fn compute(&mut self) -> napi::Result<CheckpointReport> {
        let (frames, checkpointed, busy) =
            Db::checkpoint_existing(&self.0).map_err(Error::from_reason)?;
        Ok(CheckpointReport {
            frames,
            checkpointed,
            busy,
        })
    }
    fn resolve(&mut self, _: Env, report: CheckpointReport) -> napi::Result<CheckpointReport> {
        Ok(report)
    }
}
// Experimental maintenance primitive, not on the default query/update path.
#[napi]
pub fn checkpoint_native(path: String) -> AsyncTask<CheckpointTask> {
    AsyncTask::new(CheckpointTask(path))
}
pub struct ConfirmResultTask(String);
impl Task for ConfirmResultTask {
    type Output = bool;
    type JsValue = bool;
    fn compute(&mut self) -> napi::Result<bool> {
        let indexes = INDEXES
            .lock()
            .map_err(|_| Error::from_reason("SQLite cache lock poisoned"))?;
        for (_, index) in indexes.iter() {
            if index.ranks.iter().any(|entry| entry.id == self.0) {
                return index
                    .db
                    .data_version()
                    .map(|v| index.version == Some(v))
                    .map_err(Error::from_reason);
            }
        }
        Ok(false)
    }
    fn resolve(&mut self, _: Env, valid: bool) -> napi::Result<bool> {
        Ok(valid)
    }
}
#[napi]
pub fn confirm_native_result(token: String) -> AsyncTask<ConfirmResultTask> {
    AsyncTask::new(ConfirmResultTask(token))
}
