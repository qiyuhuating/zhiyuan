//! FTS5 auxiliary function: one outer MATCH scan, exact per-phrase BM25.
//! FTS5 supplies token counts, phrase instances and global document frequency.
//! Formula and accumulation order follow SQLite's fts5Bm25Function.
use crate::sqlite::{Db, Result};
use libsqlite3_sys as ffi;
use std::ffi::c_void;

const MAX: usize = 12;
struct Stats {
    n: usize,
    avgdl: f64,
    rows: i64,
    tokens: i64,
    hits: [i64; MAX],
    idf: [f64; MAX],
}
unsafe extern "C" fn drop_stats(p: *mut c_void) {
    if !p.is_null() {
        unsafe {
            drop(Box::from_raw(p.cast::<Stats>()));
        }
    }
}
unsafe extern "C" fn count(
    _: *const ffi::Fts5ExtensionApi,
    _: *mut ffi::Fts5Context,
    p: *mut c_void,
) -> i32 {
    unsafe {
        *p.cast::<i64>() += 1;
    }
    ffi::SQLITE_OK
}
unsafe extern "C" fn contributions(
    api: *const ffi::Fts5ExtensionApi,
    fts: *mut ffi::Fts5Context,
    ctx: *mut ffi::sqlite3_context,
    argc: i32,
    argv: *mut *mut ffi::sqlite3_value,
) {
    // All callbacks are mandatory on SQLite's bundled FTS5 API v1.
    let raw = argc == 1 && unsafe { ffi::sqlite3_value_int(*argv) } != 0;
    let result = unsafe { calculate(&*api, fts, raw) };
    match result {
        Ok((values, n)) => unsafe {
            ffi::sqlite3_result_blob(
                ctx,
                values.as_ptr().cast(),
                (n * 8) as i32,
                ffi::SQLITE_TRANSIENT(),
            );
        },
        Err(code) => unsafe {
            ffi::sqlite3_result_error_code(ctx, code);
        },
    }
}
unsafe fn calculate(
    api: &ffi::Fts5ExtensionApi,
    fts: *mut ffi::Fts5Context,
    raw: bool,
) -> std::result::Result<([f64; 3 + MAX * 2], usize), i32> {
    macro_rules! check {
        ($e:expr) => {{
            let rc = $e;
            if rc != ffi::SQLITE_OK {
                return Err(rc);
            }
        }};
    }
    unsafe {
        let mut data = api.xGetAuxdata.ok_or(ffi::SQLITE_ERROR)?(fts, 0).cast::<Stats>();
        if data.is_null() {
            let n = api.xPhraseCount.ok_or(ffi::SQLITE_ERROR)?(fts) as usize;
            if n == 0 || n > MAX {
                return Err(ffi::SQLITE_ERROR);
            }
            let (mut rows, mut tokens) = (0i64, 0i64);
            check!(api.xRowCount.ok_or(ffi::SQLITE_ERROR)?(fts, &mut rows));
            check!(api.xColumnTotalSize.ok_or(ffi::SQLITE_ERROR)?(
                fts,
                -1,
                &mut tokens
            ));
            if rows <= 0 || tokens <= 0 {
                return Err(ffi::SQLITE_ERROR);
            }
            let mut stats = Box::new(Stats {
                n,
                avgdl: tokens as f64 / rows as f64,
                idf: [0.0; MAX],
                rows,
                tokens,
                hits: [0; MAX],
            });
            for i in 0..if raw { 0 } else { n } {
                let mut hits = 0i64;
                check!(api.xQueryPhrase.ok_or(ffi::SQLITE_ERROR)?(
                    fts,
                    i as i32,
                    (&mut hits as *mut i64).cast(),
                    Some(count)
                ));
                let idf = ((rows as f64 - hits as f64 + 0.5) / (hits as f64 + 0.5)).ln();
                stats.hits[i] = hits;
                stats.idf[i] = if idf <= 0.0 { 1e-6 } else { idf };
            }
            let set = api.xSetAuxdata.ok_or(ffi::SQLITE_ERROR)?;
            data = Box::into_raw(stats);
            // SQLite calls the destructor even if xSetAuxdata fails.
            check!(set(fts, data.cast(), Some(drop_stats)));
        }
        let stats = &*data;
        let mut freq = [0.0; MAX];
        let mut instances = 0;
        check!(api.xInstCount.ok_or(ffi::SQLITE_ERROR)?(
            fts,
            &mut instances
        ));
        let inst = api.xInst.ok_or(ffi::SQLITE_ERROR)?;
        for i in 0..instances {
            let (mut phrase, mut column, mut offset) = (0, 0, 0);
            check!(inst(fts, i, &mut phrase, &mut column, &mut offset));
            if phrase < 0 || phrase as usize >= stats.n {
                return Err(ffi::SQLITE_CORRUPT);
            }
            freq[phrase as usize] += if column == 0 { 5.0 } else { 1.0 };
        }
        let mut length = 0;
        check!(api.xColumnSize.ok_or(ffi::SQLITE_ERROR)?(
            fts,
            -1,
            &mut length
        ));
        let mut result = [0.0; 3 + MAX * 2];
        if raw {
            result[0] = stats.rows as f64;
            result[1] = stats.tokens as f64;
            result[2] = length as f64;
            for i in 0..stats.n {
                result[3 + 2 * i] = stats.hits[i] as f64;
                result[4 + 2 * i] = freq[i];
            }
            return Ok((result, 3 + 2 * stats.n));
        }
        for i in 0..stats.n {
            result[i] = stats.idf[i]
                * ((freq[i] * (1.2 + 1.0))
                    / (freq[i] + 1.2 * (1.0 - 0.75 + 0.75 * length as f64 / stats.avgdl)));
        }
        Ok((result, stats.n))
    }
}
pub fn register(db: &Db) -> Result<()> {
    db.register_fts(c"zhiyuan_phrase_scores", Some(contributions))?;
    db.register_fts(c"zhiyuan_length", Some(length))?;
    db.register_fts(c"zhiyuan_frequencies", Some(frequencies))
}
unsafe extern "C" fn length(
    api: *const ffi::Fts5ExtensionApi,
    fts: *mut ffi::Fts5Context,
    ctx: *mut ffi::sqlite3_context,
    _: i32,
    _: *mut *mut ffi::sqlite3_value,
) {
    let mut n = 0;
    let rc = unsafe {
        match (*api).xColumnSize {
            Some(f) => f(fts, -1, &mut n),
            None => ffi::SQLITE_ERROR,
        }
    };
    unsafe {
        if rc == ffi::SQLITE_OK {
            ffi::sqlite3_result_int(ctx, n)
        } else {
            ffi::sqlite3_result_error_code(ctx, rc)
        }
    }
}
unsafe extern "C" fn frequencies(
    api: *const ffi::Fts5ExtensionApi,
    fts: *mut ffi::Fts5Context,
    ctx: *mut ffi::sqlite3_context,
    _: i32,
    _: *mut *mut ffi::sqlite3_value,
) {
    let result = (|| -> std::result::Result<([f64; MAX], usize), i32> {
        unsafe {
            let api = &*api;
            let n = api.xPhraseCount.ok_or(ffi::SQLITE_ERROR)?(fts) as usize;
            if n > MAX {
                return Err(ffi::SQLITE_ERROR);
            }
            let mut count = 0;
            let rc = api.xInstCount.ok_or(ffi::SQLITE_ERROR)?(fts, &mut count);
            if rc != ffi::SQLITE_OK {
                return Err(rc);
            }
            let mut freq = [0.0; MAX];
            for i in 0..count {
                let (mut phrase, mut column, mut offset) = (0, 0, 0);
                let rc = api.xInst.ok_or(ffi::SQLITE_ERROR)?(
                    fts,
                    i,
                    &mut phrase,
                    &mut column,
                    &mut offset,
                );
                if rc != ffi::SQLITE_OK {
                    return Err(rc);
                }
                if phrase < 0 || phrase as usize >= n {
                    return Err(ffi::SQLITE_CORRUPT);
                }
                freq[phrase as usize] += if column == 0 { 5.0 } else { 1.0 };
            }
            Ok((freq, n))
        }
    })();
    unsafe {
        match result {
            Ok((values, n)) => ffi::sqlite3_result_blob(
                ctx,
                values.as_ptr().cast(),
                (n * 8) as i32,
                ffi::SQLITE_TRANSIENT(),
            ),
            Err(rc) => ffi::sqlite3_result_error_code(ctx, rc),
        }
    }
}
