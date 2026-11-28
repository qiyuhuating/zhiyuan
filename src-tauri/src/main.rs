#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    fs::{self, File, OpenOptions},
    io::{BufRead, BufReader, Read, Write},
    os::windows::process::CommandExt,
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicU16, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::webview::NewWindowResponse;
use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};

struct Host(Mutex<Option<Child>>);

impl Host {
    fn stop(&self) {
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

fn requested_project() -> Result<Option<PathBuf>, Box<dyn std::error::Error>> {
    let mut args = std::env::args_os().skip(1);
    match args.next() {
        None => Ok(None),
        Some(flag) if flag == "--project" => {
            let path = args.next().ok_or("Missing --project directory")?;
            if args.next().is_some() {
                return Err("Unexpected desktop arguments".into());
            }
            let path = PathBuf::from(path);
            Ok(Some(if path.is_absolute() {
                path
            } else {
                std::env::current_dir()?.join(path)
            }))
        }
        Some(_) => Err("Usage: zhiyuan.exe [--project <directory>]".into()),
    }
}

fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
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
    let allowed_port = Arc::new(AtomicU16::new(0));
    let navigation_port = allowed_port.clone();
    let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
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
        .build()?;
    let mut command = Command::new(resources.join("node.exe"));
    command.arg(resources.join("runtime.mjs")).arg(&data);
    if let Some(project) = requested_project()? {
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
    let stdout = child.stdout.take().ok_or("Missing runtime stdout")?;
    let stderr = child.stderr.take().ok_or("Missing runtime stderr")?;
    app.manage(Host(Mutex::new(Some(child))));
    let (tx, rx) = mpsc::channel();
    let stdout_log = log.clone();
    thread::spawn(move || drain_output(stdout, stdout_log, Some(tx)));
    thread::spawn(move || drain_output(stderr, log, None));
    let handle = app.handle().clone();
    thread::spawn(move || {
        match rx.recv_timeout(Duration::from_secs(180)) {
            Ok((port, token)) => {
                allowed_port.store(port, Ordering::Release);
                if let Ok(url) = format!("http://127.0.0.1:{port}/__zhiyuan/start/{token}").parse()
                {
                    if window.navigate(url).is_ok() {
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
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .setup(setup)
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
