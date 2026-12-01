//! Bounded global postings cache. FTS5 supplies actual phrase frequencies,
//! including tokenizer normalization and multi-token phrases. No shadow tables.
use crate::{
    sqlite::{Db, Result},
    Rank,
};
use std::collections::{HashMap, HashSet};
const LIMIT: usize = 8 * 1024 * 1024;
const MAX_TERMS: usize = 24;
const MAX_ROWS: usize = 20000;
struct Identity {
    scope: String,
    id: String,
    refs: usize,
    len: u32,
}
struct Term {
    phrase: String,
    slots: Vec<u32>,
    frequencies: Vec<u32>,
    scores: Vec<f64>,
    scored_stats: Option<(i64, i64)>,
    bytes: usize,
}
#[derive(Default)]
pub struct RawTerms {
    terms: Vec<Term>,
    stats: Option<(i64, i64)>,
    registered: bool,
    bytes: usize,
    slots: HashMap<i64, u32>,
    identities: Vec<Option<Identity>>,
    free: Vec<u32>,
}
struct Doc {
    rowid: i64,
    len: i64,
    freq: Vec<f64>,
}
pub struct Change {
    scope: String,
    id: String,
    old: Option<Doc>,
}
fn decode(bytes: &[u8]) -> Result<Vec<f64>> {
    if bytes.len() % 8 != 0 {
        return Err("Invalid FTS5 frequency blob".into());
    }
    bytes
        .chunks_exact(8)
        .map(|raw| {
            Ok(f64::from_ne_bytes(
                raw.try_into().map_err(|_| "Bad frequency")?,
            ))
        })
        .collect()
}
fn phrases(query: &str) -> Option<Vec<&str>> {
    let terms: Vec<_> = query.split(" OR ").collect();
    if !(2..=12).contains(&terms.len()) {
        return None;
    }
    for term in &terms {
        let word = term.strip_prefix('"')?.strip_suffix('"')?;
        if word.is_empty() || !word.chars().all(|c| c.is_alphanumeric()) {
            return None;
        }
    }
    Some(terms)
}
impl RawTerms {
    pub fn clear(&mut self) {
        self.terms.clear();
        self.stats = None;
        self.bytes = 0;
        self.slots.clear();
        self.identities.clear();
        self.free.clear();
    }
    // Cold queries use SQLite; promote overlapping query sequences only
    // after observing writes, or when enough cached phrases already exist.
    pub fn should_reuse(&self, query: &str, previous: &str, writes: u8) -> bool {
        let Some(wanted) = phrases(query) else {
            return false;
        };
        let cached = wanted
            .iter()
            .filter(|p| self.terms.iter().any(|t| t.phrase == **p))
            .count();
        if cached >= 2 {
            return true;
        }
        writes >= 2
            && phrases(previous)
                .is_some_and(|old| wanted.iter().filter(|p| old.contains(p)).count() >= 2)
    }
    pub fn is_empty(&self) -> bool {
        self.terms.is_empty() || self.stats.is_none()
    }
    fn register(&mut self, db: &Db) -> Result<()> {
        if !self.registered {
            crate::phrase_aux::register(db)?;
            self.registered = true;
        }
        Ok(())
    }
    fn within_budget(&self) -> bool {
        self.bytes <= LIMIT && self.terms.iter().all(|t| t.slots.len() <= MAX_ROWS)
    }
    fn remove_first(&mut self) {
        let term = self.terms.remove(0);
        self.bytes -= term.bytes;
        for slot in term.slots {
            self.release_slot(slot);
        }
        self.prune_slots();
    }
    fn slot(&mut self, rowid: i64, scope: &str, id: &str, len: u32) -> u32 {
        if let Some(&slot) = self.slots.get(&rowid) {
            return slot;
        }
        let slot = self.free.pop().unwrap_or(self.identities.len() as u32);
        let identity = Identity {
            scope: scope.to_owned(),
            id: id.to_owned(),
            refs: 0,
            len,
        };
        self.bytes += scope.len() + id.len() + 96;
        if slot as usize == self.identities.len() {
            self.identities.push(Some(identity));
        } else {
            self.identities[slot as usize] = Some(identity);
        }
        self.slots.insert(rowid, slot);
        slot
    }
    fn release_slot(&mut self, slot: u32) {
        if let Some(id) = self.identities[slot as usize].as_mut() {
            id.refs -= 1;
        }
    }
    fn prune_slots(&mut self) {
        // Only run on eviction or batch removal, never per posting.
        self.slots.retain(|_, slot| {
            if self.identities[*slot as usize]
                .as_ref()
                .is_some_and(|id| id.refs == 0)
            {
                let id = self.identities[*slot as usize].take().unwrap();
                self.bytes -= id.scope.len() + id.id.len() + 96;
                self.free.push(*slot);
                false
            } else {
                true
            }
        });
    }
    pub fn rank(
        &mut self,
        db: &Db,
        scope: &str,
        query: &str,
        max_fill: usize,
    ) -> Result<Option<Vec<Rank>>> {
        let Some(phrases) = phrases(query) else {
            return Ok(None);
        };
        let mut missing = Vec::new();
        for p in &phrases {
            if let Some(i) = self.terms.iter().position(|t| t.phrase == *p) {
                let term = self.terms.remove(i);
                self.terms.push(term);
            } else if !missing.contains(p) {
                missing.push(*p);
            }
        }
        if !missing.is_empty() && max_fill == 0 {
            return Ok(None);
        }
        missing.truncate(max_fill);
        if !missing.is_empty() {
            self.register(db)?;
            let expression = missing.join(" OR ");
            let mut batch: Vec<Term> = missing
                .iter()
                .map(|p| Term {
                    phrase: (*p).to_owned(),
                    slots: Vec::new(),
                    frequencies: Vec::new(),
                    scores: Vec::new(),
                    scored_stats: None,
                    bytes: p.len() + 128,
                })
                .collect();
            let mut stats = self.stats;
            let mut bytes = 0usize;
            let mut stmt=db.prepare("SELECT d.rowid,d.scope,d.document_id,zhiyuan_phrase_scores(retrieval_documents_fts,1) FROM retrieval_documents_fts JOIN retrieval_documents d ON d.rowid=retrieval_documents_fts.rowid WHERE retrieval_documents_fts MATCH ?")?;
            let complete = stmt.query(&[&expression], |rows| {
                while rows.step()? {
                    let rowid = rows.integer(0);
                    let scope = rows.text(1)?;
                    let id = rows.text(2)?;
                    let values = decode(rows.blob(3)?)?;
                    if values.len() != 3 + 2 * batch.len() {
                        return Ok(false);
                    }
                    let current = (values[0] as i64, values[1] as i64);
                    if stats.is_some_and(|v| v != current) {
                        return Ok(false);
                    }
                    stats = Some(current);
                    let len = values[2] as u32;
                    let slot = self.slot(rowid, &scope, &id, len);
                    for (i, term) in batch.iter_mut().enumerate() {
                        let freq = values[4 + 2 * i];
                        if freq == 0.0 {
                            continue;
                        }
                        if !freq.is_finite() || freq < 0.0 || freq > u32::MAX as f64 {
                            return Ok(false);
                        }
                        bytes += 16;
                        if bytes + self.bytes > LIMIT || term.slots.len() >= MAX_ROWS {
                            return Ok(false);
                        }
                        term.bytes += 16;
                        term.slots.push(slot);
                        term.frequencies.push(freq as u32);
                        self.identities[slot as usize].as_mut().unwrap().refs += 1;
                    }
                }
                Ok(true)
            })?;
            if !complete {
                self.clear();
                return Ok(None);
            }
            if stats.is_none() {
                self.clear();
                return Ok(None);
            }
            self.stats = stats;
            for term in batch {
                while self.terms.len() >= MAX_TERMS {
                    self.remove_first();
                }
                self.bytes += term.bytes;
                self.terms.push(term);
                while !self.within_budget() {
                    self.remove_first();
                }
            }
        }
        let Some((n, total)) = self.stats else {
            return Ok(None);
        };
        if n <= 0 || total <= 0 {
            return Ok(Some(Vec::new()));
        }
        let avg = total as f64 / n as f64;
        let mut sums = vec![0.0f64; self.identities.len()];
        let stats = (n, total);
        // Preserve phrase accumulation order. Cached contributions are valid
        // only for the exact global statistics and unchanged postings.
        for phrase in phrases {
            let Some(term) = self.terms.iter_mut().find(|t| t.phrase == phrase) else {
                return Ok(None);
            };
            if term.scored_stats != Some(stats) {
                let hits = term.slots.len() as f64;
                let exact_idf = ((n as f64 - hits + 0.5) / (hits + 0.5)).ln();
                let idf = if exact_idf <= 0.0 { 1e-6 } else { exact_idf };
                term.scores.clear();
                term.scores
                    .extend(
                        term.slots
                            .iter()
                            .zip(&term.frequencies)
                            .map(|(&slot, &freq)| {
                                let len =
                                    self.identities[slot as usize].as_ref().unwrap().len as f64;
                                let freq = freq as f64;
                                idf * ((freq * (1.2 + 1.0))
                                    / (freq + 1.2 * (1.0 - 0.75 + 0.75 * len / avg)))
                            }),
                    );
                term.scored_stats = Some(stats);
            }
            for (&slot, &score) in term.slots.iter().zip(&term.scores) {
                sums[slot as usize] += score;
            }
        }
        let mut ranked: Vec<_> = sums
            .into_iter()
            .enumerate()
            .filter_map(|(slot, score)| {
                if score == 0.0 {
                    return None;
                }
                let id = self.identities[slot].as_ref()?;
                (id.scope == scope).then_some((id.id.as_str(), score))
            })
            .collect();
        let cmp = |a: &(&str, f64), b: &(&str, f64)| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(b.0));
        if ranked.len() > 200 {
            ranked.select_nth_unstable_by(200, cmp);
            ranked.truncate(200);
        }
        ranked.sort_unstable_by(cmp);
        Ok(Some(
            ranked
                .into_iter()
                .map(|(id, score)| Rank {
                    id: id.to_owned(),
                    score,
                })
                .collect(),
        ))
    }
    fn read_doc(&self, db: &Db, scope: &str, id: &str, with_freq: bool) -> Result<Option<Doc>> {
        let mut stmt =
            db.prepare("SELECT rowid FROM retrieval_documents WHERE scope=? AND document_id=?")?;
        let Some(rowid) = stmt.query(&[scope, id], |rows| {
            if rows.step()? {
                Ok(Some(rows.integer(0)))
            } else {
                Ok(None)
            }
        })?
        else {
            return Ok(None);
        };
        let key = rowid.to_string();
        let len=db.prepare("SELECT zhiyuan_length(retrieval_documents_fts) FROM retrieval_documents_fts WHERE rowid=CAST(? AS INTEGER)")?.query(&[&key],|rows|{
            if !rows.step()?{return Err("Missing FTS5 document".into())}
            Ok(rows.integer(0))
        })?;
        if !with_freq {
            return Ok(Some(Doc {
                rowid,
                len,
                freq: Vec::new(),
            }));
        }
        let mut freq = Vec::with_capacity(self.terms.len());
        for chunk in self.terms.chunks(12) {
            let expr = chunk
                .iter()
                .map(|t| t.phrase.as_str())
                .collect::<Vec<_>>()
                .join(" OR ");
            let mut stmt=db.prepare("SELECT zhiyuan_frequencies(retrieval_documents_fts) FROM retrieval_documents_fts WHERE retrieval_documents_fts MATCH ? AND rowid=CAST(? AS INTEGER)")?;
            stmt.query(&[&expr, &key], |rows| {
                if rows.step()? {
                    let values = decode(rows.blob(0)?)?;
                    if values.len() != chunk.len() {
                        return Err("Invalid FTS5 phrase count".into());
                    }
                    freq.extend(values);
                } else {
                    freq.resize(freq.len() + chunk.len(), 0.0);
                }
                Ok(())
            })?;
        }
        Ok(Some(Doc { rowid, len, freq }))
    }
    pub fn capture(
        &self,
        db: &Db,
        scope: &str,
        ids: impl Iterator<Item = String>,
    ) -> Result<Vec<Change>> {
        let mut seen = HashSet::new();
        let mut changes = Vec::new();
        for id in ids {
            if !seen.insert(id.clone()) {
                continue;
            }
            let old = self.read_doc(db, scope, &id, false)?;
            changes.push(Change {
                scope: scope.to_owned(),
                id,
                old,
            });
        }
        Ok(changes)
    }
    pub fn apply(&mut self, db: &Db, changes: Vec<Change>) -> Result<()> {
        let Some((mut n, mut total)) = self.stats else {
            return Ok(());
        };
        for change in changes {
            let new = self.read_doc(db, &change.scope, &change.id, true)?;
            if let Some(old) = change.old {
                n -= 1;
                total -= old.len;
                if let Some(&slot) = self.slots.get(&old.rowid) {
                    let mut refs = 0usize;
                    for term in &mut self.terms {
                        if let Some(i) = term.slots.iter().position(|&p| p == slot) {
                            term.slots.swap_remove(i);
                            term.frequencies.swap_remove(i);
                            term.scored_stats = None;
                            term.bytes -= 16;
                            self.bytes -= 16;
                            refs += 1;
                        }
                    }
                    self.identities[slot as usize].as_mut().unwrap().refs -= refs;
                }
            }
            if let Some(new) = new {
                n += 1;
                total += new.len;
                let slot = self.slot(new.rowid, &change.scope, &change.id, new.len as u32);
                self.identities[slot as usize].as_mut().unwrap().len = new.len as u32;
                if new
                    .freq
                    .iter()
                    .any(|f| !f.is_finite() || *f < 0.0 || *f > u32::MAX as f64)
                {
                    self.clear();
                    return Ok(());
                }
                for (term, freq) in self.terms.iter_mut().zip(new.freq) {
                    if freq > 0.0 {
                        term.slots.push(slot);
                        term.frequencies.push(freq as u32);
                        term.scored_stats = None;
                        term.bytes += 8;
                        self.bytes += 16;
                        self.identities[slot as usize].as_mut().unwrap().refs += 1;
                    }
                }
            }
        }
        self.prune_slots();
        if n < 0 || total < 0 || !self.within_budget() {
            self.clear();
        } else {
            self.stats = Some((n, total));
        }
        Ok(())
    }
}
