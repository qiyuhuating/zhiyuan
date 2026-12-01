use serde_json::Value;
use std::{
    ffi::c_void,
    io,
    ptr::{null, null_mut},
};
use windows_sys::Win32::Networking::WinHttp::*;

pub fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(Some(0)).collect()
}

struct Handle(*mut c_void);
impl Handle {
    fn new(value: *mut c_void) -> io::Result<Self> {
        if value.is_null() {
            Err(io::Error::last_os_error())
        } else {
            Ok(Self(value))
        }
    }
}
impl Drop for Handle {
    fn drop(&mut self) {
        unsafe {
            WinHttpCloseHandle(self.0);
        }
    }
}
fn check(value: i32) -> io::Result<()> {
    if value == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

pub struct Client {
    port: u16,
    token: String,
}
impl Client {
    pub fn new(port: u16, token: String) -> Self {
        Self { port, token }
    }
    pub fn port(&self) -> u16 {
        self.port
    }
    pub fn token(&self) -> &str {
        &self.token
    }
    pub fn get(&self, path: &str) -> Result<Value, String> {
        let body = self.request("GET", path, None)?;
        serde_json::from_slice(&body).map_err(|e| e.to_string())
    }
    pub fn handoff(&self, id: &str, draft: &str) -> Result<(), String> {
        let body = serde_json::to_vec(&serde_json::json!({"sessionId": id, "draft": draft}))
            .map_err(|e| e.to_string())?;
        self.request("POST", "/__zhiyuan/native-handoff", Some(&body))
            .map(|_| ())
    }
    fn request(&self, method: &str, path: &str, body: Option<&[u8]>) -> Result<Vec<u8>, String> {
        self.request_inner(method, path, body)
            .map_err(|e| e.to_string())
    }
    fn request_inner(&self, method: &str, path: &str, body: Option<&[u8]>) -> io::Result<Vec<u8>> {
        // Only the private loopback service; no proxy, redirects, or inherited cookies.
        unsafe {
            let agent = Handle::new(WinHttpOpen(
                wide("Zhiyuan Native").as_ptr(),
                WINHTTP_ACCESS_TYPE_NO_PROXY,
                null(),
                null(),
                0,
            ))?;
            check(WinHttpSetTimeouts(agent.0, 2000, 2000, 5000, 5000))?;
            let connection = Handle::new(WinHttpConnect(
                agent.0,
                wide("127.0.0.1").as_ptr(),
                self.port,
                0,
            ))?;
            let req = Handle::new(WinHttpOpenRequest(
                connection.0,
                wide(method).as_ptr(),
                wide(path).as_ptr(),
                null(),
                null(),
                null(),
                0,
            ))?;
            let policy = WINHTTP_OPTION_REDIRECT_POLICY_NEVER;
            check(WinHttpSetOption(
                req.0,
                WINHTTP_OPTION_REDIRECT_POLICY,
                (&policy as *const u32).cast(),
                4,
            ))?;
            let headers = wide(&format!("Cookie: zhiyuan_desktop_session={}\r\nContent-Type: application/json\r\nX-Zhiyuan-Native: 1\r\n", self.token));
            let bytes = body.unwrap_or(&[]);
            check(WinHttpSendRequest(
                req.0,
                headers.as_ptr(),
                u32::MAX,
                if bytes.is_empty() {
                    null()
                } else {
                    bytes.as_ptr().cast()
                },
                bytes.len() as u32,
                bytes.len() as u32,
                0,
            ))?;
            check(WinHttpReceiveResponse(req.0, null_mut()))?;
            let mut status = 0u32;
            let mut len = 4u32;
            check(WinHttpQueryHeaders(
                req.0,
                WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                null(),
                (&mut status as *mut u32).cast(),
                &mut len,
                null_mut(),
            ))?;
            if !(200..300).contains(&status) {
                return Err(io::Error::other(format!("HTTP {status}")));
            }
            let mut result = Vec::new();
            let mut buffer = [0u8; 16384];
            loop {
                let mut read = 0;
                check(WinHttpReadData(
                    req.0,
                    buffer.as_mut_ptr().cast(),
                    buffer.len() as u32,
                    &mut read,
                ))?;
                if read == 0 {
                    break;
                }
                if result.len() + read as usize > 32 * 1024 * 1024 {
                    return Err(io::Error::other(
                        "Session exceeds native preview limit; open Studio.",
                    ));
                }
                result.extend_from_slice(&buffer[..read as usize]);
            }
            Ok(result)
        }
    }
}
pub fn encode_id(id: &str) -> String {
    let mut result = String::new();
    for b in id.bytes() {
        if b.is_ascii_alphanumeric() || b == b'-' || b == b'_' {
            result.push(b as char);
        } else {
            result.push_str(&format!("%{b:02X}"));
        }
    }
    result
}
