//! Bounded Windows snapshot read. Native metadata is used only as a
//! file identity (not a content hash); recent files are always reread.
use napi::{bindgen_prelude::AsyncTask, Env, Task};
use napi_derive::napi;
#[napi(object)]
pub struct ContextFileRequest {
    pub path: String,
    pub known: Option<String>,
    pub optional: bool,
}
#[napi(object)]
pub struct ContextFile {
    pub fingerprint: Option<String>,
    pub text: Option<String>,
}
pub struct ContextTask(Vec<ContextFileRequest>);

#[cfg(windows)]
fn read_batch(requests: &[ContextFileRequest]) -> Option<Vec<ContextFile>> {
    use std::{
        ffi::c_void,
        fs::File,
        io::Read,
        os::windows::io::AsRawHandle,
        time::{SystemTime, UNIX_EPOCH},
    };
    #[repr(C)]
    struct Basic {
        created: i64,
        accessed: i64,
        written: i64,
        changed: i64,
        attributes: u32,
    }
    #[repr(C)]
    struct Id {
        volume: u64,
        id: [u8; 16],
    }
    #[repr(C)]
    struct Standard {
        allocation: i64,
        size: i64,
        links: u32,
        delete_pending: u8,
        directory: u8,
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GetFileInformationByHandleEx(
            handle: *mut c_void,
            class: i32,
            out: *mut c_void,
            size: u32,
        ) -> i32;
    }
    fn info<T>(f: &File, class: i32) -> Option<T> {
        let mut out = std::mem::MaybeUninit::<T>::zeroed();
        let ok = unsafe {
            GetFileInformationByHandleEx(
                f.as_raw_handle(),
                class,
                out.as_mut_ptr().cast(),
                std::mem::size_of::<T>() as u32,
            )
        };
        if ok == 0 {
            return None;
        }
        Some(unsafe { out.assume_init() })
    }
    fn fingerprint(f: &File) -> Option<(String, bool, u64)> {
        let basic: Basic = info(f, 0)?;
        let standard: Standard = info(f, 1)?;
        let id: Id = info(f, 18)?;
        if standard.directory != 0
            || standard.delete_pending != 0
            || standard.size < 0
            || id.id == [0; 16]
            || basic.changed <= 0
            || basic.written <= 0
        {
            return None;
        }
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .ok()?
            .as_nanos()
            / 100
            + 116444736000000000u128;
        let stable = (basic.changed.max(basic.written) as u128).saturating_add(20_000_000) <= now;
        Some((
            format!(
                "{}:{:02x?}:{}:{}:{}",
                id.volume, id.id, standard.size, basic.written, basic.changed
            ),
            stable,
            standard.size as u64,
        ))
    }
    if requests.len() > 5 {
        return None;
    }
    let mut total = 0u64;
    let mut result = Vec::with_capacity(requests.len());
    for request in requests {
        let mut file = match File::open(&request.path) {
            Ok(f) => f,
            Err(e) if request.optional && e.kind() == std::io::ErrorKind::NotFound => {
                result.push(ContextFile {
                    fingerprint: Some("missing".into()),
                    text: if request.known.as_deref() == Some("missing") {
                        None
                    } else {
                        Some(String::new())
                    },
                });
                continue;
            }
            Err(_) => return None,
        };
        let (before, stable, size) = fingerprint(&file)?;
        if stable && request.known.as_deref() == Some(&before) {
            result.push(ContextFile {
                fingerprint: Some(before),
                text: None,
            });
            continue;
        }
        if size > 8 * 1024 * 1024 {
            return None;
        }
        let mut bytes = Vec::with_capacity(size as usize);
        (&mut file)
            .take(8 * 1024 * 1024 + 1)
            .read_to_end(&mut bytes)
            .ok()?;
        total += bytes.len() as u64;
        if bytes.len() > 8 * 1024 * 1024 || total > 16 * 1024 * 1024 {
            return None;
        }
        let text = String::from_utf8(bytes).ok()?;
        let (after, _, _) = fingerprint(&File::open(&request.path).ok()?)?;
        if after != before {
            return None;
        }
        result.push(ContextFile {
            fingerprint: stable.then_some(before),
            text: Some(text),
        });
    }
    Some(result)
}
#[cfg(not(windows))]
fn read_batch(_: &[ContextFileRequest]) -> Option<Vec<ContextFile>> {
    None
}
impl Task for ContextTask {
    type Output = Option<Vec<ContextFile>>;
    type JsValue = Option<Vec<ContextFile>>;
    fn compute(&mut self) -> napi::Result<Self::Output> {
        Ok(read_batch(&self.0))
    }
    fn resolve(&mut self, _: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(output)
    }
}
#[napi]
pub fn read_context_files(requests: Vec<ContextFileRequest>) -> AsyncTask<ContextTask> {
    AsyncTask::new(ContextTask(requests))
}
