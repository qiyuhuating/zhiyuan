#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    fs::{self, File, OpenOptions},
    io::{BufRead, BufReader, Read, Write},
    os::windows::process::CommandExt,
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU16, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
mod native_http;
mod native_workbench;
mod native_session;
mod native_library;

use native_workbench::NativeFocus;
use tauri::webview::NewWindowResponse;
use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};

struct Host(Mutex<Option<Child>>, AtomicBool);

fn startup_trace(log: &Arc<Mutex<File>>, start: Instant, stage: &str) {
    if std::env::var_os("ZHIYUAN_STARTUP_TRACE").is_none() {
        return;
    }
    if let Ok(mut file) = log.lock() {
        let _ = writeln!(file, "STARTUP_TRACE host pid={} stage={} ms={:.3}", std::process::id(), stage, start.elapsed().as_secs_f64()*1000.0);
    }
}

impl Host {
    fn stop(&self) {
        self.1.store(true, Ordering::Release);
        if let Ok(mut guard) = self.0.lock() {
            if let Some(mut child) = guard.take() {
                drop(child.stdin.take());
                let deadline = Instant::now() + Duration::from_secs(3);
                while Instant::now() < deadline {
                    if matches!(child.try_wait(), Ok(Some(_))) {
                        return;
                    }
                    thread::sleep(Duration::from_millis(50));
                }
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}
impl Drop for Host {
    fn drop(&mut self) {
        self.stop();
    }
}

fn drain_output(
    stream: impl Read,
    log: Arc<Mutex<File>>,
    mut ready: Option<mpsc::Sender<(u16, String)>>,
    started: Instant,
) {
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        if let Some(payload) = line.trim().strip_prefix("ZHIYUAN_READY ") {
            let mut parts = payload.split_whitespace();
            if let (Some(port), Some(token), None) = (parts.next(), parts.next(), parts.next()) {
                if let Ok(port) = port.parse::<u16>() {
                    if port > 0 && token.len() == 64 && token.bytes().all(|b| b.is_ascii_hexdigit())
                    {
                        if let Some(sender) = ready.take() {
                            startup_trace(&log, started, "sidecar-ready-received");
                            let _ = sender.send((port, token.to_owned()));
                        }
                    }
                }
            }
            // Never persist the one-use bootstrap token.
            continue;
        }
        if let Ok(mut file) = log.lock() {
            if file.metadata().map(|m| m.len()).unwrap_or(0) + line.len() as u64 > 4 * 1024 * 1024 {
                let _ = file.set_len(0);
            }
            let _ = file.write_all(line.as_bytes());
        }
    }
}

fn desktop_args() -> Result<(bool, bool, Option<PathBuf>), Box<dyn std::error::Error>> {
    let mut args = std::env::args_os().skip(1);
    let mut native = false;
    let mut library = false;
    let mut project = None;
    while let Some(flag) = args.next() {
        if (flag == "--native" || flag == "--native-library") && !native {
            native = true;
            library = flag == "--native-library";
        } else if flag == "--project" && project.is_none() {
            let path = PathBuf::from(args.next().ok_or("Missing --project directory")?);
            project = Some(if path.is_absolute() {
                path
            } else {
                std::env::current_dir()?.join(path)
            });
        } else {
            return Err("Usage: zhiyuan.exe [--native | --native-library] [--project <directory>]".into());
        }
    }
    Ok((native, library, project))
}

fn build_studio_window(
    app: &tauri::AppHandle,
    url: WebviewUrl,
    navigation_port: Arc<AtomicU16>,
) -> tauri::Result<tauri::WebviewWindow> {
    WebviewWindowBuilder::new(app, "main", url)
        .title("纸鸢")
        .inner_size(1360.0, 880.0)
        .min_inner_size(840.0, 600.0)
        .on_navigation(move |url| {
            let port = navigation_port.load(Ordering::Acquire);
            let startup_page = (url.scheme() == "tauri" && url.host_str() == Some("localhost"))
                || (url.scheme() == "http" && url.host_str() == Some("tauri.localhost"));
            startup_page
                || (port != 0
                    && url.scheme() == "http"
                    && url.host_str() == Some("127.0.0.1")
                    && url.port() == Some(port))
        })
        .on_new_window(|url, _| {
            if url.scheme() == "https" && url.username().is_empty() && url.password().is_none() {
                let _ = Command::new("explorer.exe").arg(url.as_str()).spawn();
            }
            NewWindowResponse::Deny
        })
        .build()
}

fn open_native_studio(app: &tauri::AppHandle, port: u16, token: &str) -> Result<(), String> {
    let url = format!("http://127.0.0.1:{port}/__zhiyuan/start/{token}")
        .parse()
        .map_err(|_| "Invalid Studio URL".to_owned())?;
    build_studio_window(
        app,
        WebviewUrl::External(url),
        Arc::new(AtomicU16::new(port)),
    )
    .map(|_| ())
    .map_err(|_| "无法创建 WebView2，请检查运行环境。".to_owned())
}

fn launch_sidecar(
    app: &tauri::AppHandle,
    resources: &std::path::Path,
    data: &std::path::Path,
    project: Option<&std::path::Path>,
    log: Arc<Mutex<File>>,
    started: Instant,
) -> Result<mpsc::Receiver<(u16, String)>, Box<dyn std::error::Error>> {
    let host = app.state::<Host>();
    let mut slot = host.0.lock().map_err(|_| "Host lock poisoned")?;
    if host.1.load(Ordering::Acquire) || slot.is_some() { return Err("Runtime unavailable".into()); }
    let mut command = Command::new(resources.join("node.exe"));
    command.arg(resources.join("runtime.mjs")).arg(&data);
    if let Some(project) = project {
        command.arg(dunce::simplified(&project));
    }
    let mut child = command
        .current_dir(&data)
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .creation_flags(0x08000000)
        .spawn()?;
    startup_trace(&log, started, "sidecar-spawned");
    let stdout = child.stdout.take().ok_or("Missing runtime stdout")?;
    let stderr = child.stderr.take().ok_or("Missing runtime stderr")?;
    *slot = Some(child);
    drop(slot);
    let (tx, rx) = mpsc::channel();
    let stdout_log = log.clone();
    thread::spawn(move || drain_output(stdout, stdout_log, Some(tx), started));
    let stderr_log = log.clone();
    thread::spawn(move || drain_output(stderr, stderr_log, None, started));
    Ok(rx)
}

fn setup(app: &mut tauri::App, started: Instant) -> Result<(), Box<dyn std::error::Error>> {
    let resources = app.path().resource_dir()?.join("runtime");
    let resources = dunce::simplified(&resources).to_owned();
    let data = app.path().app_local_data_dir()?;
    let data = dunce::simplified(&data).to_owned();
    fs::create_dir_all(&data)?;
    let log = Arc::new(Mutex::new(
        OpenOptions::new()
            .create(true)
            .append(true)
            .open(data.join("desktop.log"))?,
    ));
    startup_trace(&log, started, "setup-entered");
    let (native, library, project) = desktop_args()?;
    let focus = NativeFocus::default();
    app.manage(focus.clone());
    let allowed_port = Arc::new(AtomicU16::new(0));
    app.manage(Host(Mutex::new(None), AtomicBool::new(false)));
    if native {
        let handle = app.handle().clone();
        let root = project.clone().unwrap_or_else(|| data.join("workspace"));
        let launch = move || launch_sidecar(&handle, &resources, &data, project.as_deref(), log, started)
            .map_err(|error| error.to_string());
        native_workbench::start(app.handle().clone(), root, Box::new(launch), focus, library);
        return Ok(());
    }
    let rx = launch_sidecar(app.handle(), &resources, &data, project.as_deref(), log.clone(), started)?;
    // The sidecar can load configuration and bind loopback while WebView2 initializes.
    startup_trace(&log, started, "webview-create-begin");
    let window = build_studio_window(
        app.handle(),
        WebviewUrl::App("index.html".into()),
        allowed_port.clone(),
    )?;
    startup_trace(&log, started, "window-created");
    let handle = app.handle().clone();
    thread::spawn(move || {
        match rx.recv_timeout(Duration::from_secs(180)) {
            Ok((port, token)) => {
                startup_trace(&log, started, "sidecar-ready-observed");
                allowed_port.store(port, Ordering::Release);
                if let Ok(url) = format!("http://127.0.0.1:{port}/__zhiyuan/start/{token}").parse()
                {
                    if window.navigate(url).is_ok() {
                        startup_trace(&log, started, "navigation-dispatched");
                        return;
                    }
                }
            }
            Err(_) => {}
        }
        handle.state::<Host>().stop();
        let _ = window.eval("document.getElementById('status').textContent='启动失败。请查看应用数据目录中的 desktop.log。';");
    });
    Ok(())
}

fn main() {
    let started = Instant::now();
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            } else if let Some(native) = app.try_state::<NativeFocus>() {
                native.focus();
            }
        }))
        .setup(move |app| setup(app, started))
        .build(tauri::generate_context!())
        .expect("Failed to start Zhiyuan");
    app.run(|app, event| {
        if matches!(event, RunEvent::Exit) {
            if let Some(host) = app.try_state::<Host>() {
                host.stop();
            }
        }
    });
}