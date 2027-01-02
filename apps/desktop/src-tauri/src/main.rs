#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod workspace;

use codex_mobile_bridge::{
    host::Host, paths::Paths, updates, usage::UsageQuery, BridgeError, Result,
};
use serde_json::{json, Value};
use std::{path::PathBuf, sync::Arc, time::Duration};
use tauri::{Manager, State};
use tauri_plugin_autostart::ManagerExt as AutostartExt;
use tauri_plugin_opener::OpenerExt;
use tokio::sync::Mutex;

struct AppState {
    host: Arc<Host>,
    binaries: PathBuf,
    update_operation: Mutex<()>,
    workspace_open: Mutex<()>,
    workspace_layout: std::sync::Mutex<workspace::WorkspaceLayout>,
}
#[tauri::command]
async fn status(state: State<'_, AppState>) -> Result<Value> {
    state.host.status().await
}
#[tauri::command]
#[allow(clippy::too_many_arguments)] // 保持现有 Tauri 命令参数，日期筛选为可选扩展。
async fn read_usage(
    state: State<'_, AppState>,
    period: &str,
    time_zone: &str,
    thread_id: Option<&str>,
    threads: bool,
    search: Option<&str>,
    cursor: Option<&str>,
    date: Option<&str>,
) -> Result<Value> {
    let app =
        state.host.app().await.ok_or_else(|| {
            BridgeError::unavailable("连接服务未启动，请在手机连接页启动后重试。")
        })?;
    let query =
        UsageQuery::parse(period, time_zone, std::time::SystemTime::now().into())?.on_day(date)?;
    let usage = app.usage().await?;
    let thread = thread_id.map(str::to_string);
    let search = search.unwrap_or("").to_string();
    let cursor = cursor.map(str::to_string);
    tokio::task::spawn_blocking(move || {
        if threads {
            usage.threads(&query, 30, &search, cursor.as_deref())
        } else {
            usage.overview(&query, thread.as_deref())
        }
    })
    .await
    .map_err(|error| BridgeError::unavailable(error.to_string()))?
}
#[tauri::command]
fn get_autostart(app: tauri::AppHandle) -> Result<bool> {
    app.autolaunch()
        .is_enabled()
        .map_err(|e| BridgeError::unavailable(e.to_string()))
}
#[tauri::command]
fn set_autostart(app: tauri::AppHandle, enabled: bool) -> Result<bool> {
    let manager = app.autolaunch();
    if enabled {
        manager.enable()
    } else {
        manager.disable()
    }
    .map_err(|e| BridgeError::unavailable(e.to_string()))?;
    manager
        .is_enabled()
        .map_err(|e| BridgeError::unavailable(e.to_string()))
}
#[tauri::command]
async fn start_service(state: State<'_, AppState>) -> Result<Value> {
    state.host.start().await?;
    state.host.connect_desktop(state.binaries.clone()).await;
    state.host.status().await
}
#[tauri::command]
async fn configure_relay(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    url: &str,
    name: &str,
) -> Result<Value> {
    let _opening = state.workspace_open.lock().await;
    let previous = state.host.status().await?;
    state.host.configure_relay(url, name, "").await?;
    let current = state.host.status().await?;
    if previous["relay"]["url"] != current["relay"]["url"] {
        if let Some(view) = app.get_webview("workspace-remote") {
            view.close().map_err(|error| {
                codex_mobile_bridge::BridgeError::unavailable(error.to_string())
            })?;
        }
    }
    Ok(current)
}
#[tauri::command]
async fn relay_approval(state: State<'_, AppState>, login_key: Option<&str>) -> Result<Value> {
    state.host.relay_approval(login_key).await
}
#[tauri::command]
async fn link_relay_desktop(state: State<'_, AppState>) -> Result<Value> {
    state.host.link_relay_desktop().await
}
#[tauri::command]
async fn begin_relay_login(app: tauri::AppHandle, state: State<'_, AppState>) -> Result<Value> {
    let result = state.host.begin_relay_login().await?;
    let url = result["url"]
        .as_str()
        .ok_or_else(|| BridgeError::unavailable("登录地址无效。"))?;
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|error| BridgeError::unavailable(error.to_string()))?;
    Ok(result)
}
#[tauri::command]
async fn poll_relay_login(state: State<'_, AppState>) -> Result<bool> {
    state.host.poll_relay_login().await
}
#[tauri::command]
async fn cancel_relay_login(state: State<'_, AppState>) -> Result<()> {
    state.host.cancel_relay_login().await
}
#[tauri::command]
async fn logout_relay_account(app: tauri::AppHandle, state: State<'_, AppState>) -> Result<()> {
    state.host.logout_relay_account().await?;
    if let Some(view) = app.get_webview("workspace-remote") {
        view.close()
            .map_err(|error| BridgeError::unavailable(error.to_string()))?;
    }
    Ok(())
}
#[tauri::command]
async fn decide_relay_approval(
    state: State<'_, AppState>,
    request: &str,
    approve: bool,
) -> Result<Value> {
    state.host.decide_relay_approval(request, approve).await?;
    state.host.status().await
}
#[tauri::command]
async fn revoke_relay_phone(state: State<'_, AppState>, phone: &str) -> Result<Value> {
    state.host.revoke_relay_phone(phone).await?;
    state.host.status().await
}
#[tauri::command]
async fn retry_sync(state: State<'_, AppState>) -> Result<Value> {
    state.host.connect_desktop(state.binaries.clone()).await;
    state.host.status().await
}
#[tauri::command]
fn open_external(app: tauri::AppHandle, destination: &str) -> Result<()> {
    let url = match destination {
        "repository" => "https://github.com/J-Smile/codex-mobile",
        "releases" => "https://github.com/J-Smile/codex-mobile/releases",
        _ => return Err(BridgeError::invalid("链接不存在。")),
    };
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| BridgeError::unavailable(e.to_string()))
}
#[tauri::command]
async fn check_update(state: State<'_, AppState>) -> Result<Value> {
    let _operation = state.update_operation.lock().await;
    state
        .host
        .prepare_update(updates::UpdateTrigger::Manual)
        .await?;
    state.host.status().await
}

async fn apply(app: &tauri::AppHandle, background: bool) -> Result<()> {
    let state = app.state::<AppState>();
    if state.host.update_state.read().await["phase"] == "applying" {
        return Ok(());
    }
    let candidate = state
        .host
        .candidate
        .lock()
        .await
        .clone()
        .ok_or_else(|| BridgeError::invalid("请先检查并下载更新。"))?;
    let resume_service = state.host.app().await.is_some();
    *state.host.update_state.write().await =
        json!({"phase":"applying","message":"正在完成当前请求并切换版本…"});
    let result = state.host.stop().await.and_then(|()| {
        updates::spawn_handoff(
            &state.host.paths.data_home,
            &state.binaries,
            candidate,
            updates::LaunchOptions {
                background,
                resume_service,
            },
        )
    });
    if let Err(error) = result {
        if resume_service {
            let _ = state.host.start().await;
        }
        *state.host.update_state.write().await = json!({"phase":"error","message":error.message});
        return Err(error);
    }
    app.exit(0);
    Ok(())
}
#[tauri::command]
async fn apply_update(app: tauri::AppHandle) -> Result<()> {
    let state = app.state::<AppState>();
    let _operation = state.update_operation.lock().await;
    apply(&app, false).await
}

fn show(app: &tauri::AppHandle) {
    if let Some(window) = app.get_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}
fn open_mobile(app: &tauri::AppHandle) {
    show(app);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Some(state) = app.try_state::<AppState>() {
            if state.host.auto_start().await {
                state.host.connect_desktop(state.binaries.clone()).await;
            }
        }
    });
}
fn main() {
    let args: Vec<String> = std::env::args().collect();
    if !cfg!(debug_assertions) {
        let redirect = Paths::from_env(PathBuf::new()).and_then(|paths| {
            tauri::async_runtime::block_on(updates::redirect_installed(&paths.data_home, &args))
        });
        if matches!(redirect, Ok(true)) {
            return;
        }
    }
    let commands: fn(tauri::ipc::Invoke<tauri::Wry>) -> bool = tauri::generate_handler![
        status,
        read_usage,
        get_autostart,
        set_autostart,
        start_service,
        configure_relay,
        relay_approval,
        link_relay_desktop,
        begin_relay_login,
        poll_relay_login,
        cancel_relay_login,
        logout_relay_account,
        decide_relay_approval,
        revoke_relay_phone,
        retry_sync,
        open_external,
        workspace::open_workspace,
        workspace::hide_workspace,
        workspace::set_workspace_theme,
        workspace::set_workspace_panel,
        check_update,
        apply_update
    ];
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if !args.iter().any(|arg| arg == "--autostart") {
                if args.iter().any(|arg| arg == "--update-handoff") {
                    show(app);
                } else {
                    open_mobile(app);
                }
            }
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                if let Some(state) = app.try_state::<AppState>() {
                    let ready = if args.iter().any(|arg| arg == "--resume-service") {
                        state.host.start().await.is_ok()
                    } else {
                        !state.host.auto_start().await || state.host.app().await.is_some()
                    };
                    if ready {
                        let _ = updates::acknowledge(&args);
                    }
                }
            });
        }))
        .plugin(
            tauri_plugin_autostart::Builder::new()
                .app_name("Codex Mobile")
                .arg("--autostart")
                .build(),
        )
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(move |invoke| {
            if invoke.message.webview().label() != "main" {
                return false;
            }
            commands(invoke)
        })
        .setup(|app| {
            // Keep an enabled login entry pointing at the current installed version.
            if !cfg!(debug_assertions) && app.autolaunch().is_enabled().unwrap_or(false) {
                let _ = app.autolaunch().enable();
            }
            let resources = app.path().resource_dir()?;
            let mut paths = Paths::from_env(PathBuf::new())?;
            #[cfg(windows)]
            let resources = if cfg!(debug_assertions) {
                resources
            } else {
                updates::windows_resource_root(&paths.data_home, &resources)?
            };
            let web = if cfg!(debug_assertions) {
                PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../dist/mobile")
            } else {
                resources.join("mobile")
            };
            let binaries = if cfg!(debug_assertions) {
                PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("binaries")
            } else {
                resources.join("bin")
            };
            paths.web_root = web;
            let host = Host::open(paths, !cfg!(debug_assertions))?;
            app.manage(AppState {
                host: host.clone(),
                binaries,
                update_operation: Mutex::new(()),
                workspace_open: Mutex::new(()),
                workspace_layout: std::sync::Mutex::new(workspace::WorkspaceLayout::default()),
            });
            #[cfg(target_os = "macos")]
            if let Some(window) = app.get_window("main") {
                use objc2::MainThreadOnly;
                use objc2_app_kit::{NSToolbar, NSWindow, NSWindowToolbarStyle};

                // setup 在主线程执行，NSWindow 由 Tauri 持有，仅在这里借用。
                let native = unsafe { &*window.ns_window()?.cast::<NSWindow>() };
                if objc2::available!(macos = 11.0) {
                    // 透明标题栏的空白处会穿透。让系统工具栏接收双击，并保留原窗口大小。
                    let frame = native.frame();
                    native.setToolbarStyle(NSWindowToolbarStyle::UnifiedCompact);
                    native.setToolbar(Some(&NSToolbar::new(native.mtm())));
                    native.setFrame_display(frame, false);
                } else {
                    native.setTitlebarAppearsTransparent(false);
                }
            }
            let show_item = tauri::menu::MenuItem::with_id(
                app,
                "show",
                "打开 Codex Mobile",
                true,
                None::<&str>,
            )?;
            let quit_item =
                tauri::menu::MenuItem::with_id(app, "quit", "退出连接服务", true, None::<&str>)?;
            let menu = tauri::menu::Menu::with_items(app, &[&show_item, &quit_item])?;
            tauri::tray::TrayIconBuilder::new()
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip("Codex Mobile")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => open_mobile(app),
                    "quit" => {
                        let app = app.clone();
                        tauri::async_runtime::spawn(async move {
                            let _ = app.state::<AppState>().host.stop().await;
                            app.exit(0);
                        });
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if matches!(
                        event,
                        tauri::tray::TrayIconEvent::Click {
                            button: tauri::tray::MouseButton::Left,
                            button_state: tauri::tray::MouseButtonState::Up,
                            ..
                        }
                    ) {
                        open_mobile(tray.app_handle());
                    }
                })
                .build(app)?;
            if !std::env::args().any(|arg| arg == "--autostart") {
                if std::env::args().any(|arg| arg == "--update-handoff") {
                    show(app.handle());
                } else {
                    open_mobile(app.handle());
                }
            }
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let args: Vec<String> = std::env::args().collect();
                let ready = if host.auto_start().await
                    || args.iter().any(|arg| arg == "--resume-service")
                {
                    host.start().await.is_ok()
                } else {
                    true
                };
                if ready {
                    let _ = updates::acknowledge(&args);
                }
                let mut requests = host.mobile_update_requests();
                loop {
                    tokio::select! {
                        biased;
                        _ = requests.wait_for(|pending| *pending) => {}
                        _ = tokio::time::sleep(Duration::from_secs(15 * 60)) => {}
                    }
                    let state = handle.state::<AppState>();
                    let _operation = state.update_operation.lock().await;
                    let trigger = if *requests.borrow() {
                        updates::UpdateTrigger::Manual
                    } else if host.updates.status()["mode"] == "automatic" {
                        updates::UpdateTrigger::Automatic
                    } else {
                        continue;
                    };
                    if host.prepare_update(trigger).await.unwrap_or(false) {
                        let _ = apply(&handle, true).await;
                    }
                    host.finish_mobile_update();
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
            if matches!(
                event,
                tauri::WindowEvent::Resized(_) | tauri::WindowEvent::ScaleFactorChanged { .. }
            ) {
                let _ = workspace::resize(window);
            }
        })
        .build(tauri::generate_context!())
        .expect("无法启动 Codex Mobile 桌面程序")
        .run(|_app, _event| {
            // macOS 点击已运行应用的图标不会再启动进程，需要单独恢复窗口。
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = _event {
                open_mobile(_app);
            }
        });
}
