//! Native first window. The existing loopback API remains authoritative.
use crate::native_http::{encode_id, wide, Client};
use serde_json::Value;
use std::{
    cell::RefCell,
    collections::HashMap,
    ffi::OsString,
    fs, io,
    os::windows::ffi::OsStringExt,
    ptr::{null, null_mut},
    sync::{
        atomic::{AtomicIsize, Ordering},
        mpsc, Arc,
    },
    thread,
    time::Duration,
};
use tauri::AppHandle;
use windows_sys::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM},
    Graphics::Gdi::{GetStockObject, COLOR_WINDOW, DEFAULT_GUI_FONT},
    System::LibraryLoader::GetModuleHandleW,
    UI::{
        Controls::{
            Dialogs::{
                GetSaveFileNameW, OFN_EXPLORER, OFN_NOCHANGEDIR, OFN_OVERWRITEPROMPT,
                OFN_PATHMUSTEXIST, OPENFILENAMEW,
            },
            EM_LIMITTEXT,
        },
        Input::KeyboardAndMouse::EnableWindow,
        WindowsAndMessaging::*,
    },
};
const LIST: usize = 101;
const REFRESH: usize = 102;
const SAVE: usize = 103;
const OPEN: usize = 104;
const LIBRARY: usize = 105;
const FOCUS: u32 = WM_APP + 1;
const WORKER_EVENT: u32 = WM_APP + 2;

#[derive(Clone, Default)]
pub struct NativeFocus(pub Arc<AtomicIsize>);
impl NativeFocus {
    pub fn focus(&self) {
        let hwnd = self.0.load(Ordering::Acquire) as HWND;
        if !hwnd.is_null() {
            unsafe {
                PostMessageW(hwnd, FOCUS, 0, 0);
            }
        }
    }
}

#[derive(Clone)]
struct Session {
    id: String,
    title: String,
    label: String,
    can_open: bool,
}
enum Request {
    Refresh,
    Library,
    Detail(String),
    Open(Option<(String, String)>),
}
enum Event {
    List(Vec<Session>),
    Library(String),
    Detail(String, String),
    Error(String),
    Opened,
}

fn sessions(value: Value) -> Result<Vec<Session>, String> {
    let rows = value["sessions"].as_array().ok_or("Invalid session list")?;
    Ok(rows
        .iter()
        .filter_map(|row| {
            let id = row["sessionId"].as_str()?.to_owned();
            let title = row["title"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or("Untitled")
                .to_owned();
            let kind = row["sessionKind"].as_str().unwrap_or("chat");
            let book = row["bookId"].as_str();
            let can_open = book.is_some()
                || matches!(kind, "chat" | "book-create")
                || (kind == "work" && row["workId"].is_string() && row["profileId"].is_string());
            let scope = book.or(row["workId"].as_str()).unwrap_or(kind);
            let label = format!(
                "{title}  [{} · {}]",
                scope,
                row["messageCount"].as_u64().unwrap_or(0)
            );
            Some(Session {
                id,
                title,
                label,
                can_open,
            })
        })
        .collect())
}

fn transcript(value: Value) -> Result<String, String> {
    let rows = value["session"]["messages"]
        .as_array()
        .ok_or("Invalid session detail")?;
    let mut chunks = Vec::new();
    let mut size = 0;
    for row in rows.iter().rev() {
        let mut chunk = format!(
            "{}\r\n",
            match row["role"].as_str() {
                Some("user") => "用户",
                Some("assistant") => "纸鸢",
                _ => "系统",
            }
        );
        if let Some(content) = row["content"].as_str() {
            if content.len() > 1024 * 1024 {
                break;
            }
            chunk.push_str(&content.replace("\r\n", "\n").replace('\n', "\r\n"));
        }
        if let Some(tools) = row["toolExecutions"].as_array() {
            for tool in tools {
                chunk.push_str(&format!(
                    "\r\n[{} · {}]",
                    tool["label"]
                        .as_str()
                        .or(tool["tool"].as_str())
                        .unwrap_or("Tool"),
                    tool["status"].as_str().unwrap_or("")
                ));
            }
        }
        chunk.push_str("\r\n\r\n");
        if size + chunk.len() > 1024 * 1024 {
            break;
        }
        size += chunk.len();
        chunks.push(chunk);
    }
    let mut result = String::new();
    if chunks.len() < rows.len() {
        result.push_str("[仅显示最近的文本，完整记录可在 Studio 中查看]\r\n\r\n");
    }
    for chunk in chunks.into_iter().rev() {
        result.push_str(&chunk);
    }
    if result.is_empty() {
        result.push_str("暂无消息。");
    }
    Ok(result)
}

type Launch = Box<dyn FnOnce() -> Result<mpsc::Receiver<(u16, String)>, String> + Send>;

fn require_client<'a>(
    client: &'a mut Option<Client>,
    launch: &mut Option<Launch>,
) -> Result<&'a Client, String> {
    if client.is_none() {
        let start = launch.take().ok_or("运行时已退出，请重新打开。")?;
        let ready = start()?;
        let (port, token) = ready
            .recv_timeout(Duration::from_secs(180))
            .map_err(|_| "运行时启动失败，请检查 desktop.log。")?;
        *client = Some(Client::new(port, token));
    }
    Ok(client.as_ref().unwrap())
}

fn refresh(
    root: &std::path::Path,
    index: &mut crate::native_session::SessionIndex,
    client: &mut Option<Client>,
    launch: &mut Option<Launch>,
) -> Result<Event, String> {
    if client.is_none() {
        if let Ok(value) = crate::native_session::list(index, root) {
            return sessions(value).map(Event::List);
        }
    }
    index.clear();
    require_client(client, launch)?
        .get("/api/v1/sessions?all=1")
        .and_then(sessions)
        .map(Event::List)
}

fn library(
    root: &std::path::Path,
    index: &mut crate::native_session::SessionIndex,
    client: &mut Option<Client>,
    launch: &mut Option<Launch>,
) -> Result<Event, String> {
    if client.is_none() {
        if let Ok(text) = crate::native_library::read(root) {
            return Ok(Event::Library(text));
        }
    }
    index.clear();
    require_client(client, launch)?
        .get("/api/v1/startup-library")
        .and_then(crate::native_library::from_api)
        .map(Event::Library)
}

fn worker(
    app: AppHandle,
    root: std::path::PathBuf,
    launch: Launch,
    requests: mpsc::Receiver<Request>,
    events: mpsc::Sender<Event>,
    window: isize,
    start_library: bool,
) {
    let mut launch = Some(launch);
    let mut client = None;
    let mut index = crate::native_session::SessionIndex::default();
    let send = |result: Result<Event, String>| {
        if events.send(result.unwrap_or_else(Event::Error)).is_err() {
            return false;
        }
        unsafe { PostMessageW(window as HWND, WORKER_EVENT, 0, 0) != 0 }
    };
    if !send(if start_library {
        library(&root, &mut index, &mut client, &mut launch)
    } else {
        refresh(&root, &mut index, &mut client, &mut launch)
    }) {
        return;
    }
    while let Ok(request) = requests.recv() {
        let result = match request {
            Request::Refresh => refresh(&root, &mut index, &mut client, &mut launch),
            Request::Library => library(&root, &mut index, &mut client, &mut launch),
            Request::Detail(id) => {
                let local = if client.is_none() {
                    crate::native_session::detail(&mut index, &root, &id).ok()
                } else {
                    None
                };
                let value = match local {
                    Some(value) => Ok(value),
                    None => {
                        index.clear();
                        require_client(&mut client, &mut launch).and_then(|client| {
                            client.get(&format!("/api/v1/sessions/{}", encode_id(&id)))
                        })
                    }
                };
                value.and_then(transcript).map(|t| Event::Detail(id, t))
            }
            Request::Open(handoff) => {
                let result = (|| -> Result<(), String> {
                    let client = require_client(&mut client, &mut launch)?;
                    if let Some((id, draft)) = handoff {
                        client.handoff(&id, &draft)?;
                    }
                    let handle = app.clone();
                    let done = events.clone();
                    let port = client.port();
                    let token = client.token().to_owned();
                    app.run_on_main_thread(move || {
                        let result = crate::open_native_studio(&handle, port, &token);
                        if done
                            .send(match result {
                                Ok(()) => Event::Opened,
                                Err(e) => Event::Error(e),
                            })
                            .is_ok()
                        {
                            unsafe {
                                PostMessageW(window as HWND, WORKER_EVENT, 0, 0);
                            }
                        }
                    })
                    .map_err(|error| error.to_string())
                })();
                match result {
                    Ok(()) => continue,
                    Err(error) => Err(error),
                }
            }
        };
        if !send(result) {
            break;
        }
    }
}

struct Ui {
    list: HWND,
    transcript: HWND,
    input: HWND,
    heading: HWND,
    draft_label: HWND,
    status: HWND,
    refresh: HWND,
    library: HWND,
    library_visible: bool,
    save: HWND,
    open: HWND,
    rows: Vec<Session>,
    selected: Option<String>,
    drafts: HashMap<String, String>,
    requests: mpsc::Sender<Request>,
    events: mpsc::Receiver<Event>,
    opened: bool,
    opening: bool,
    ready: bool,
}
thread_local! { static UI: RefCell<Option<Ui>> = const {RefCell::new(None)}; }

unsafe fn control(parent: HWND, class: &str, label: &str, style: u32, id: usize) -> HWND {
    let hwnd = CreateWindowExW(
        0,
        wide(class).as_ptr(),
        wide(label).as_ptr(),
        WS_CHILD | WS_VISIBLE | style,
        0,
        0,
        0,
        0,
        parent,
        id as _,
        GetModuleHandleW(null()),
        null(),
    );
    if !hwnd.is_null() {
        SendMessageW(
            hwnd,
            WM_SETFONT,
            GetStockObject(DEFAULT_GUI_FONT as i32) as WPARAM,
            1,
        );
    }
    hwnd
}
unsafe fn set_text(hwnd: HWND, text: &str) {
    SetWindowTextW(hwnd, wide(text).as_ptr());
}
unsafe fn get_text(hwnd: HWND) -> String {
    let len = GetWindowTextLengthW(hwnd).max(0);
    let mut buf = vec![0u16; len as usize + 1];
    let n = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32).max(0);
    String::from_utf16_lossy(&buf[..n as usize])
}
unsafe fn prompt(hwnd: HWND, text: &str) -> bool {
    MessageBoxW(
        hwnd,
        wide(text).as_ptr(),
        wide("纸鸢").as_ptr(),
        MB_YESNO | MB_ICONQUESTION | MB_DEFBUTTON2,
    ) == IDYES
}
unsafe fn layout(hwnd: HWND, ui: &Ui) {
    let mut rect = RECT::default();
    GetClientRect(hwnd, &mut rect);
    let w = rect.right.max(700);
    let h = rect.bottom.max(480);
    let margin = 16;
    let gap = 12;
    let left = (w / 4).clamp(210, 340);
    let x = margin + left + gap;
    let right = w - x - margin;
    let bottom = h - 44;
    let edit_height = (h / 4).clamp(100, 240);
    let edit_y = bottom - edit_height - 14;
    let read_y = 42;
    let read_h = (edit_y - read_y - 34).max(120);
    for (child, cx, cy, cw, ch) in [
        (ui.heading, margin, 14, w - 32, 24),
        (ui.list, margin, 42, left, bottom - 100),
        (ui.refresh, margin, bottom - 48, (left - gap) / 2, 32),
        (
            ui.library,
            margin + (left - gap) / 2 + gap,
            bottom - 48,
            (left - gap) / 2,
            32,
        ),
        (ui.transcript, x, read_y, right, read_h),
        (ui.draft_label, x, edit_y - 24, right, 22),
        (ui.input, x, edit_y, right, edit_height),
        (ui.status, margin, bottom + 10, (w - 380).max(180), 24),
        (ui.save, w - 342, bottom + 4, 144, 32),
        (ui.open, w - 186, bottom + 4, 170, 32),
    ] {
        MoveWindow(child, cx, cy, cw, ch, 1);
    }
}
impl Ui {
    unsafe fn remember(&mut self) {
        if let Some(id) = &self.selected {
            let draft = get_text(self.input);
            if draft.is_empty() {
                self.drafts.remove(id);
            } else {
                self.drafts.insert(id.clone(), draft);
            }
        }
    }
    unsafe fn status(&self, text: &str) {
        set_text(self.status, text);
    }
    unsafe fn request(&mut self, hwnd: HWND, request: Request) {
        if self.requests.send(request).is_err() {
            self.apply(hwnd, Event::Error("运行时已退出，请重新打开。".into()));
        }
    }
    unsafe fn select(&mut self, hwnd: HWND, index: usize) {
        let Some(row) = self.rows.get(index).cloned() else {
            return;
        };
        self.remember();
        self.library_visible = false;
        set_text(self.library, "作品库");
        set_text(self.refresh, "刷新会话");
        self.selected = Some(row.id.clone());
        set_text(
            self.input,
            self.drafts.get(&row.id).map(String::as_str).unwrap_or(""),
        );
        set_text(self.transcript, "正在读取会话…");
        EnableWindow(self.input, 1);
        EnableWindow(self.save, 1);
        self.status(&row.title);
        self.request(hwnd, Request::Detail(row.id));
    }
    unsafe fn toggle_library(&mut self, hwnd: HWND) {
        if !self.ready {
            return;
        }
        self.remember();
        self.selected = None;
        set_text(self.input, "");
        EnableWindow(self.input, 0);
        EnableWindow(self.save, 0);
        self.library_visible = !self.library_visible;
        if self.library_visible {
            SendMessageW(self.list, LB_SETCURSEL, usize::MAX, 0);
            set_text(self.library, "会话");
            set_text(self.refresh, "刷新作品");
            set_text(self.transcript, "正在读取作品库…");
            self.request(hwnd, Request::Library);
        } else {
            set_text(self.library, "作品库");
            set_text(self.refresh, "刷新会话");
            set_text(self.transcript, "正在读取会话…");
            self.request(hwnd, Request::Refresh);
        }
    }
    unsafe fn apply(&mut self, hwnd: HWND, event: Event) {
        match event {
            Event::List(rows) => {
                if self.library_visible {
                    return;
                }
                self.remember();
                let previous = self.selected.clone();
                self.rows = rows;
                SendMessageW(self.list, LB_RESETCONTENT, 0, 0);
                for row in &self.rows {
                    SendMessageW(
                        self.list,
                        LB_ADDSTRING,
                        0,
                        wide(&row.label).as_ptr() as LPARAM,
                    );
                }
                self.ready = true;
                EnableWindow(self.refresh, 1);
                EnableWindow(self.library, 1);
                EnableWindow(self.open, 1);
                let index = previous
                    .as_ref()
                    .and_then(|id| self.rows.iter().position(|row| &row.id == id))
                    .or_else(|| (!self.rows.is_empty()).then_some(0));
                self.selected = None;
                if let Some(index) = index {
                    SendMessageW(self.list, LB_SETCURSEL, index, 0);
                    self.select(hwnd, index);
                } else {
                    set_text(self.transcript, "暂无会话。打开 Studio 开始创作。");
                    set_text(self.input, "");
                    EnableWindow(self.input, 0);
                    EnableWindow(self.save, 0);
                    self.status("会话已加载");
                }
            }
            Event::Library(text) => {
                if self.library_visible {
                    set_text(self.transcript, &text);
                    self.ready = true;
                    EnableWindow(self.refresh, 1);
                    EnableWindow(self.library, 1);
                    EnableWindow(self.open, 1);
                    self.status("作品库已加载 · 只读预览");
                }
            }
            Event::Detail(id, text) => {
                if self.selected.as_ref() == Some(&id) {
                    set_text(self.transcript, &text);
                    self.status("会话已加载 · 纯文本预览");
                }
            }
            Event::Error(error) => {
                self.opening = false;
                EnableWindow(self.list, 1);
                EnableWindow(self.refresh, 1);
                EnableWindow(self.library, 1);
                self.ready = true;
                EnableWindow(self.open, 1);
                EnableWindow(self.input, self.selected.is_some() as i32);
                EnableWindow(self.save, self.selected.is_some() as i32);
                self.status(&error);
            }
            Event::Opened => {
                self.opened = true;
                DestroyWindow(hwnd);
            }
        }
    }
    unsafe fn open(&mut self, hwnd: HWND) {
        if self.opening || !self.ready {
            return;
        }
        self.remember();
        let selected = self
            .selected
            .as_ref()
            .and_then(|id| self.rows.iter().find(|row| &row.id == id));
        let handoff = selected.filter(|row| row.can_open).map(|row| {
            (
                row.id.clone(),
                self.drafts.get(&row.id).cloned().unwrap_or_default(),
            )
        });
        if self
            .drafts
            .keys()
            .any(|id| handoff.as_ref().map(|(selected, _)| selected) != Some(id))
            && !prompt(
                hwnd,
                "其他未交接草稿将丢失。请先保存，或确认继续打开 Studio。",
            )
        {
            return;
        }
        self.opening = true;
        EnableWindow(self.list, 0);
        EnableWindow(self.refresh, 0);
        EnableWindow(self.library, 0);
        EnableWindow(self.open, 0);
        EnableWindow(self.input, 0);
        EnableWindow(self.save, 0);
        self.status("正在启动完整 Studio…");
        self.request(hwnd, Request::Open(handoff));
    }
    unsafe fn save(&mut self, hwnd: HWND) {
        let text = get_text(self.input);
        let mut path = [0u16; 32768];
        let name = wide("draft.txt");
        path[..name.len()].copy_from_slice(&name);
        let filter: Vec<u16> = "Text files (*.txt)\0*.txt\0All files (*.*)\0*.*\0\0"
            .encode_utf16()
            .collect();
        let ext = wide("txt");
        let mut dialog = OPENFILENAMEW {
            lStructSize: std::mem::size_of::<OPENFILENAMEW>() as u32,
            hwndOwner: hwnd,
            lpstrFilter: filter.as_ptr(),
            lpstrFile: path.as_mut_ptr(),
            nMaxFile: path.len() as u32,
            lpstrDefExt: ext.as_ptr(),
            Flags: OFN_EXPLORER | OFN_NOCHANGEDIR | OFN_OVERWRITEPROMPT | OFN_PATHMUSTEXIST,
            ..std::mem::zeroed()
        };
        if GetSaveFileNameW(&mut dialog) != 0 {
            let len = path.iter().position(|&c| c == 0).unwrap_or(path.len());
            match fs::write(OsString::from_wide(&path[..len]), text.as_bytes()) {
                Ok(()) => self.status("草稿已保存为 UTF-8 文本。"),
                Err(e) => self.status(&format!("保存失败：{e}")),
            }
        }
    }
}
unsafe extern "system" fn window_proc(hwnd: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    match msg {
        WM_SIZE => {
            UI.with(|s| {
                if let Ok(state) = s.try_borrow() {
                    if let Some(ui) = state.as_ref() {
                        layout(hwnd, ui);
                    }
                }
            });
            0
        }
        WM_GETMINMAXINFO => {
            let mm = &mut *(l as *mut MINMAXINFO);
            mm.ptMinTrackSize.x = 760;
            mm.ptMinTrackSize.y = 560;
            0
        }
        WM_COMMAND => {
            let id = w & 0xffff;
            let notification = (w >> 16) & 0xffff;
            if (id == LIST && notification == LBN_SELCHANGE as usize)
                || (matches!(id, REFRESH | SAVE | OPEN | LIBRARY) && notification == 0)
            {
                UI.with(|s| {
                    if let Ok(mut state) = s.try_borrow_mut() {
                        if let Some(ui) = state.as_mut() {
                            if ui.opening {
                                return;
                            }
                            match id {
                                LIST => {
                                    let index = SendMessageW(ui.list, LB_GETCURSEL, 0, 0);
                                    if index >= 0 {
                                        ui.select(hwnd, index as usize);
                                    }
                                }
                                REFRESH => {
                                    ui.status("正在刷新…");
                                    ui.request(
                                        hwnd,
                                        if ui.library_visible {
                                            Request::Library
                                        } else {
                                            Request::Refresh
                                        },
                                    );
                                }
                                LIBRARY => ui.toggle_library(hwnd),
                                SAVE => ui.save(hwnd),
                                OPEN => ui.open(hwnd),
                                _ => {}
                            }
                        }
                    }
                });
            }
            0
        }
        WORKER_EVENT => {
            UI.with(|s| {
                if let Ok(mut state) = s.try_borrow_mut() {
                    if let Some(ui) = state.as_mut() {
                        while let Ok(event) = ui.events.try_recv() {
                            ui.apply(hwnd, event);
                            if ui.opened {
                                break;
                            }
                        }
                    }
                }
            });
            0
        }
        FOCUS => {
            ShowWindow(hwnd, SW_RESTORE);
            SetForegroundWindow(hwnd);
            0
        }
        WM_CLOSE => {
            UI.with(|s| {
                if let Ok(mut state) = s.try_borrow_mut() {
                    if let Some(ui) = state.as_mut() {
                        if ui.opening {
                            return;
                        }
                        ui.remember();
                        if ui.drafts.is_empty()
                            || prompt(hwnd, "关闭原生工作台将丢弃未交接草稿。确定关闭？")
                        {
                            DestroyWindow(hwnd);
                        }
                    }
                }
            });
            0
        }
        WM_DESTROY => {
            PostQuitMessage(0);
            0
        }
        _ => DefWindowProcW(hwnd, msg, w, l),
    }
}

pub fn start(
    app: AppHandle,
    root: std::path::PathBuf,
    launch: Launch,
    focus: NativeFocus,
    start_library: bool,
) {
    thread::spawn(
        move || match run(app.clone(), root, launch, focus, start_library) {
            Ok(true) => {}
            Ok(false) => app.exit(0),
            Err(e) => {
                unsafe {
                    MessageBoxW(
                        null_mut(),
                        wide(&format!("原生工作台启动失败：{e}")).as_ptr(),
                        wide("纸鸢").as_ptr(),
                        MB_OK | MB_ICONERROR,
                    );
                }
                app.exit(1);
            }
        },
    );
}
fn run(
    app: AppHandle,
    root: std::path::PathBuf,
    launch: Launch,
    focus: NativeFocus,
    start_library: bool,
) -> io::Result<bool> {
    let (requests, rx) = mpsc::channel();
    let (tx, events) = mpsc::channel();
    unsafe {
        let instance = GetModuleHandleW(null());
        let class = wide("ZhiyuanNativeWorkbench");
        let wc = WNDCLASSW {
            lpfnWndProc: Some(window_proc),
            hInstance: instance,
            lpszClassName: class.as_ptr(),
            hbrBackground: (COLOR_WINDOW as usize + 1) as _,
            ..Default::default()
        };
        if RegisterClassW(&wc) == 0 {
            return Err(io::Error::last_os_error());
        }
        let hwnd = CreateWindowExW(
            0,
            class.as_ptr(),
            wide("纸鸢 · 原生工作台").as_ptr(),
            WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN,
            CW_USEDEFAULT,
            CW_USEDEFAULT,
            1100,
            760,
            null_mut(),
            null_mut(),
            instance,
            null(),
        );
        if hwnd.is_null() {
            return Err(io::Error::last_os_error());
        }
        let list = control(
            hwnd,
            "LISTBOX",
            "",
            LBS_NOTIFY as u32 | LBS_NOINTEGRALHEIGHT as u32 | WS_BORDER | WS_VSCROLL | WS_TABSTOP,
            LIST,
        );
        let transcript = control(
            hwnd,
            "EDIT",
            "正在读取本地会话…",
            ES_MULTILINE as u32
                | ES_READONLY as u32
                | ES_AUTOVSCROLL as u32
                | WS_BORDER
                | WS_VSCROLL,
            0,
        );
        let input = control(
            hwnd,
            "EDIT",
            "",
            ES_MULTILINE as u32
                | ES_AUTOVSCROLL as u32
                | ES_WANTRETURN as u32
                | WS_BORDER
                | WS_VSCROLL
                | WS_TABSTOP,
            0,
        );
        let heading = control(hwnd, "STATIC", "会话     /     纸鸢原生工作台", 0, 0);
        let draft_label = control(hwnd, "STATIC", "草稿 · 不会自动发送", 0, 0);
        let status = control(hwnd, "STATIC", "正在读取本地会话…", 0, 0);
        let refresh = control(
            hwnd,
            "BUTTON",
            if start_library {
                "刷新作品"
            } else {
                "刷新会话"
            },
            WS_TABSTOP,
            REFRESH,
        );
        let library = control(
            hwnd,
            "BUTTON",
            if start_library { "会话" } else { "作品库" },
            WS_TABSTOP,
            LIBRARY,
        );
        let save = control(hwnd, "BUTTON", "另存为文本", WS_TABSTOP, SAVE);
        let open = control(hwnd, "BUTTON", "打开完整 Studio", WS_TABSTOP, OPEN);
        if [
            list,
            transcript,
            input,
            heading,
            draft_label,
            status,
            refresh,
            library,
            save,
            open,
        ]
        .iter()
        .any(|h| h.is_null())
        {
            DestroyWindow(hwnd);
            return Err(io::Error::last_os_error());
        }
        SendMessageW(input, EM_LIMITTEXT, 32768, 0);
        for child in [input, refresh, library, save, open] {
            EnableWindow(child, 0);
        }
        let ui = Ui {
            list,
            transcript,
            input,
            heading,
            draft_label,
            status,
            refresh,
            library,
            library_visible: start_library,
            save,
            open,
            rows: vec![],
            selected: None,
            drafts: HashMap::new(),
            requests,
            events,
            opened: false,
            opening: false,
            ready: false,
        };
        layout(hwnd, &ui);
        UI.with(|s| *s.borrow_mut() = Some(ui));
        focus.0.store(hwnd as isize, Ordering::Release);
        ShowWindow(hwnd, SW_SHOW);
        let window = hwnd as isize;
        thread::spawn(move || worker(app, root, launch, rx, tx, window, start_library));
        let mut msg: MSG = std::mem::zeroed();
        while GetMessageW(&mut msg, null_mut(), 0, 0) > 0 {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        focus.0.store(0, Ordering::Release);
        let opened = UI.with(|s| s.borrow_mut().take().is_some_and(|ui| ui.opened));
        Ok(opened)
    }
}
