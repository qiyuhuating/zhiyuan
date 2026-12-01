//! Narrow SQLite FFI: owned connection/statement lifetimes, explicit binding,
//! no extension loading. All blocking calls run on libuv's native pool.
use libsqlite3_sys as ffi;
use std::{
    cell::RefCell,
    collections::HashMap,
    ffi::{CStr, CString},
    path::Path,
    ptr, slice,
};

pub type Result<T> = std::result::Result<T, String>;

const STATEMENT_LIMIT: usize = 12;
pub struct Db(
    *mut ffi::sqlite3,
    RefCell<HashMap<String, *mut ffi::sqlite3_stmt>>,
);
// SQLite FULLMUTEX; callers hold the index cache mutex for the entire job.
unsafe impl Send for Db {}
impl Drop for Db {
    fn drop(&mut self) {
        unsafe {
            for (_, stmt) in self.1.get_mut().drain() {
                ffi::sqlite3_finalize(stmt);
            }
            ffi::sqlite3_close(self.0);
        }
    }
}
impl Db {
    pub fn open(path: &str) -> Result<Self> {
        if path != ":memory:" {
            if let Some(parent) = Path::new(path).parent() {
                std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
        }
        let path = CString::new(path).map_err(|_| "NUL in SQLite path")?;
        let mut raw = ptr::null_mut();
        let code = unsafe {
            ffi::sqlite3_open_v2(
                path.as_ptr(),
                &mut raw,
                ffi::SQLITE_OPEN_READWRITE | ffi::SQLITE_OPEN_CREATE | ffi::SQLITE_OPEN_FULLMUTEX,
                ptr::null(),
            )
        };
        if raw.is_null() {
            return Err(format!("SQLite open failed ({code})"));
        }
        let db = Self(raw, RefCell::new(HashMap::new()));
        db.check(code)?;
        db.check(unsafe { ffi::sqlite3_busy_timeout(raw, 5000) })?;
        // Rebuildable retrieval projection only. A 4096-page checkpoint
        // interval reduces frequent synchronous checkpoints; authoritative
        // Goal/Episode stores retain their existing durability policy.
        db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY; PRAGMA cache_size=-512; PRAGMA foreign_keys=ON; PRAGMA wal_autocheckpoint=4096;")?;
        Ok(db)
    }
    // Separate connection, existing database only. PASSIVE never waits for
    // readers/writers to release their locks. The caller must drain the task
    // before closing/resetting the underlying index.
    pub fn checkpoint_existing(path: &str) -> Result<(i32, i32, bool)> {
        let path = CString::new(path).map_err(|_| "NUL in SQLite path")?;
        let mut raw = ptr::null_mut();
        let code = unsafe {
            ffi::sqlite3_open_v2(
                path.as_ptr(),
                &mut raw,
                ffi::SQLITE_OPEN_READWRITE | ffi::SQLITE_OPEN_FULLMUTEX,
                ptr::null(),
            )
        };
        if raw.is_null() {
            return Err(format!("SQLite open failed ({code})"));
        }
        let db = Self(raw, RefCell::new(HashMap::new()));
        db.check(code)?;
        db.exec("PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=0;")?;
        let mut frames = -1;
        let mut checkpointed = -1;
        let code = unsafe {
            ffi::sqlite3_wal_checkpoint_v2(
                raw,
                c"main".as_ptr(),
                ffi::SQLITE_CHECKPOINT_PASSIVE,
                &mut frames,
                &mut checkpointed,
            )
        };
        if code != ffi::SQLITE_BUSY {
            db.check(code)?;
        }
        Ok((frames, checkpointed, code == ffi::SQLITE_BUSY))
    }
    fn check(&self, code: i32) -> Result<()> {
        if code == ffi::SQLITE_OK {
            return Ok(());
        }
        let message = unsafe { CStr::from_ptr(ffi::sqlite3_errmsg(self.0)) }.to_string_lossy();
        Err(format!("SQLite {code}: {message}"))
    }
    pub fn exec(&self, sql: &str) -> Result<()> {
        let sql = CString::new(sql).map_err(|_| "NUL in SQL")?;
        self.check(unsafe {
            ffi::sqlite3_exec(self.0, sql.as_ptr(), None, ptr::null_mut(), ptr::null_mut())
        })
    }
    pub fn prepare(&self, sql: &str) -> Result<Stmt<'_>> {
        if let Some(raw) = self.1.borrow_mut().remove(sql) {
            return Ok(Stmt {
                db: self,
                raw,
                sql: sql.to_owned(),
            });
        }
        let c_sql = CString::new(sql).map_err(|_| "NUL in SQL")?;
        let mut raw = ptr::null_mut();
        self.check(unsafe {
            ffi::sqlite3_prepare_v3(
                self.0,
                c_sql.as_ptr(),
                -1,
                ffi::SQLITE_PREPARE_PERSISTENT as u32,
                &mut raw,
                ptr::null_mut(),
            )
        })?;
        if raw.is_null() {
            return Err("Empty SQL statement".into());
        }
        Ok(Stmt {
            db: self,
            raw,
            sql: sql.to_owned(),
        })
    }
    pub fn register_fts(&self, name: &CStr, function: ffi::fts5_extension_function) -> Result<()> {
        let mut api: *mut ffi::fts5_api = ptr::null_mut();
        {
            let stmt = self.prepare("SELECT fts5(?1)")?;
            self.check(unsafe {
                ffi::sqlite3_bind_pointer(
                    stmt.raw,
                    1,
                    (&mut api as *mut *mut ffi::fts5_api).cast(),
                    c"fts5_api_ptr".as_ptr(),
                    None,
                )
            })?;
            let rc = unsafe { ffi::sqlite3_step(stmt.raw) };
            if rc != ffi::SQLITE_ROW && rc != ffi::SQLITE_DONE {
                self.check(rc)?;
            }
        }
        if api.is_null() {
            return Err("FTS5 API unavailable".into());
        }
        let register =
            unsafe { (*api).xCreateFunction }.ok_or("FTS5 function registration unavailable")?;
        self.check(unsafe { register(api, name.as_ptr(), ptr::null_mut(), function, None) })
    }
    pub fn data_version(&self) -> Result<i64> {
        self.prepare("PRAGMA data_version")?.query(&[], |rows| {
            if !rows.step()? {
                return Err("Missing SQLite data_version".into());
            }
            Ok(rows.integer(0))
        })
    }
    pub fn transaction<T>(&self, write: bool, action: impl FnOnce() -> Result<T>) -> Result<T> {
        self.exec(if write { "BEGIN IMMEDIATE" } else { "BEGIN" })?;
        let result = action().and_then(|value| {
            self.exec("COMMIT")?;
            Ok(value)
        });
        if result.is_err() && unsafe { ffi::sqlite3_get_autocommit(self.0) } == 0 {
            self.exec("ROLLBACK")?;
        }
        result
    }
}
pub struct Stmt<'a> {
    db: &'a Db,
    raw: *mut ffi::sqlite3_stmt,
    sql: String,
}
impl Drop for Stmt<'_> {
    fn drop(&mut self) {
        unsafe {
            ffi::sqlite3_reset(self.raw);
            ffi::sqlite3_clear_bindings(self.raw);
            let mut cache = self.db.1.borrow_mut();
            if cache.len() < STATEMENT_LIMIT && !cache.contains_key(&self.sql) {
                cache.insert(std::mem::take(&mut self.sql), self.raw);
            } else {
                ffi::sqlite3_finalize(self.raw);
            }
        }
    }
}

// STATIC bindings may borrow the request strings only until reset/clear.
// The private guard holds those borrows and clears even on errors or unwind.
// A row reader cannot outlive the closure or expose SQLite-owned pointers.
struct Bound<'s, 'db, 'v> {
    stmt: &'s mut Stmt<'db>,
    _values: &'v [&'v str],
}
impl Drop for Bound<'_, '_, '_> {
    fn drop(&mut self) {
        unsafe {
            ffi::sqlite3_reset(self.stmt.raw);
            ffi::sqlite3_clear_bindings(self.stmt.raw);
        }
    }
}
impl Stmt<'_> {
    pub fn query<T>(
        &mut self,
        values: &[&str],
        action: impl FnOnce(&mut Rows<'_>) -> Result<T>,
    ) -> Result<T> {
        let guard = Bound {
            stmt: self,
            _values: values,
        };
        let raw = guard.stmt.raw;
        for (i, value) in values.iter().enumerate() {
            let size = i32::try_from(value.len()).map_err(|_| "SQLite value too long")?;
            guard.stmt.db.check(unsafe {
                ffi::sqlite3_bind_text(
                    raw,
                    (i + 1) as i32,
                    value.as_ptr().cast(),
                    size,
                    ffi::SQLITE_STATIC(),
                )
            })?;
        }
        action(&mut Rows {
            db: guard.stmt.db,
            raw,
        })
    }
    pub fn run(&mut self, values: &[&str]) -> Result<()> {
        self.query(values, |rows| {
            if rows.step()? {
                return Err("Unexpected SQLite row".into());
            }
            Ok(())
        })
    }
}
pub struct Rows<'a> {
    db: &'a Db,
    raw: *mut ffi::sqlite3_stmt,
}
impl Rows<'_> {
    pub fn step(&mut self) -> Result<bool> {
        let code = unsafe { ffi::sqlite3_step(self.raw) };
        match code {
            ffi::SQLITE_ROW => Ok(true),
            ffi::SQLITE_DONE => Ok(false),
            _ => Err(format!(
                "SQLite {code}: {}",
                unsafe { CStr::from_ptr(ffi::sqlite3_errmsg(self.db.0)) }.to_string_lossy()
            )),
        }
    }
    pub fn text(&self, column: i32) -> Result<String> {
        let ptr = unsafe { ffi::sqlite3_column_text(self.raw, column) };
        if ptr.is_null() {
            return Err("Unexpected NULL SQLite text".into());
        }
        let bytes = unsafe { ffi::sqlite3_column_bytes(self.raw, column) } as usize;
        String::from_utf8(unsafe { slice::from_raw_parts(ptr, bytes) }.to_vec())
            .map_err(|e| e.to_string())
    }
    pub fn blob(&self, column: i32) -> Result<&[u8]> {
        let raw = unsafe { ffi::sqlite3_column_blob(self.raw, column) };
        let len = unsafe { ffi::sqlite3_column_bytes(self.raw, column) } as usize;
        if len == 0 {
            return Ok(&[]);
        }
        if raw.is_null() {
            return Err("Unexpected NULL blob".into());
        }
        Ok(unsafe { slice::from_raw_parts(raw.cast(), len) })
    }
    pub fn integer(&self, column: i32) -> i64 {
        unsafe { ffi::sqlite3_column_int64(self.raw, column) }
    }
    pub fn double(&self, column: i32) -> f64 {
        unsafe { ffi::sqlite3_column_double(self.raw, column) }
    }
}
