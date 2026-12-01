//! Experimental exact decomposition of quoted OR phrases. SQLite computes the
//! individual contributions; Rust only adds them in original phrase order.
//! The caller owns the read snapshot and invalidates the cache on any write.
use crate::{
    sqlite::{Db, Result},
    Rank,
};
use std::collections::HashMap;

const MAX_BYTES: usize = 8 * 1024 * 1024;
const MAX_ENTRIES: usize = 24;
const MAX_ROWS: usize = 20000;
struct Term {
    scope: String,
    phrase: String,
    rows: Vec<Rank>,
    bytes: usize,
}
#[derive(Default)]
pub struct Terms {
    entries: Vec<Term>,
    bytes: usize,
    registered: bool,
}
impl Terms {
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
    pub fn clear(&mut self) {
        self.entries.clear();
        self.bytes = 0;
    }
    fn insert(&mut self, term: Term) {
        while self.entries.len() >= MAX_ENTRIES || self.bytes + term.bytes > MAX_BYTES {
            self.bytes -= self.entries.remove(0).bytes;
        }
        self.bytes += term.bytes;
        self.entries.push(term);
    }
    pub fn rank(&mut self, db: &Db, scope: &str, query: &str) -> Result<Option<Vec<Rank>>> {
        let Some(phrases) = phrases(query) else {
            return Ok(None);
        };
        let mut lists = Vec::with_capacity(phrases.len());
        let mut missing = Vec::new();
        for phrase in &phrases {
            if let Some(i) = self
                .entries
                .iter()
                .position(|t| t.scope == scope && t.phrase == *phrase)
            {
                let entry = self.entries.remove(i);
                self.entries.push(entry);
            } else if !missing.contains(phrase) {
                missing.push(*phrase);
            }
        }
        if missing.len() > 1 {
            if !self.registered {
                crate::phrase_aux::register(db)?;
                self.registered = true;
            }
            let query = missing.join(" OR ");
            let mut batch: Vec<Term> = missing
                .iter()
                .map(|phrase| Term {
                    scope: scope.to_owned(),
                    phrase: (*phrase).to_owned(),
                    rows: Vec::new(),
                    bytes: scope.len() + phrase.len() + 128,
                })
                .collect();
            let mut bytes = batch.iter().map(|term| term.bytes).sum::<usize>();
            let mut stmt = db.prepare("SELECT d.document_id, zhiyuan_phrase_scores(retrieval_documents_fts) FROM retrieval_documents_fts JOIN retrieval_documents d ON d.rowid=retrieval_documents_fts.rowid WHERE retrieval_documents_fts MATCH ? AND d.scope=?")?;
            let complete = stmt.query(&[&query, scope], |result| {
                while result.step()? {
                    let id = result.text(0)?;
                    let scores = result.blob(1)?;
                    if scores.len() != batch.len() * 8 {
                        return Ok(false);
                    }
                    for (term, raw) in batch.iter_mut().zip(scores.chunks_exact(8)) {
                        let score =
                            f64::from_ne_bytes(raw.try_into().map_err(|_| "Bad phrase score")?);
                        if score == 0.0 {
                            continue;
                        }
                        if !score.is_finite() || score < 0.0 {
                            return Ok(false);
                        }
                        let cost = id.len() + 48;
                        bytes += cost;
                        if term.rows.len() >= MAX_ROWS || bytes > MAX_BYTES {
                            return Ok(false);
                        }
                        term.bytes += cost;
                        term.rows.push(Rank {
                            id: id.clone(),
                            score,
                        });
                    }
                }
                Ok(true)
            })?;
            if !complete {
                return Ok(None);
            }
            for term in batch {
                self.insert(term);
            }
        } else if let Some(phrase) = missing.first() {
            let mut rows = Vec::new();
            let mut bytes = scope.len() + phrase.len() + 128;
            let mut stmt = db.prepare("SELECT d.document_id, bm25(retrieval_documents_fts,5.0,1.0) FROM retrieval_documents_fts JOIN retrieval_documents d ON d.rowid=retrieval_documents_fts.rowid WHERE retrieval_documents_fts MATCH ? AND d.scope=? LIMIT 20001")?;
            let complete = stmt.query(&[phrase, scope], |result| {
                while result.step()? {
                    let id = result.text(0)?;
                    bytes += id.len() + 48;
                    if rows.len() >= MAX_ROWS || bytes > MAX_BYTES {
                        return Ok(false);
                    }
                    rows.push(Rank {
                        id,
                        score: -result.double(1),
                    });
                }
                Ok(true)
            })?;
            if !complete {
                return Ok(None);
            }
            self.insert(Term {
                scope: scope.to_owned(),
                phrase: (*phrase).to_owned(),
                rows,
                bytes,
            });
        }
        for phrase in &phrases {
            let Some(entry) = self
                .entries
                .iter()
                .find(|t| t.scope == scope && t.phrase == *phrase)
            else {
                return Ok(None);
            };
            lists.push(&entry.rows);
        }
        let mut sums = HashMap::<&str, f64>::new();
        for list in lists {
            for row in list {
                *sums.entry(&row.id).or_insert(0.0) += row.score;
            }
        }
        let mut scores: Vec<_> = sums.into_iter().collect();
        let compare =
            |a: &(&str, f64), b: &(&str, f64)| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(b.0));
        if scores.len() > 200 {
            scores.select_nth_unstable_by(200, compare);
            scores.truncate(200);
        }
        scores.sort_unstable_by(compare);
        Ok(Some(
            scores
                .into_iter()
                .map(|(id, score)| Rank {
                    id: id.to_owned(),
                    score,
                })
                .collect(),
        ))
    }
}
// Only the generated quoted OR grammar, no operators, embedded quotes,
// prefix terms, column filters or punctuation. SQLite handles everything else.
fn phrases(query: &str) -> Option<Vec<&str>> {
    let terms: Vec<_> = query.split(" OR ").collect();
    if !(2..=12).contains(&terms.len()) {
        return None;
    }
    for term in &terms {
        let word = term.strip_prefix('"')?.strip_suffix('"')?;
        if word.is_empty() || !word.chars().all(|ch| ch.is_alphanumeric()) {
            return None;
        }
    }
    Some(terms)
}
