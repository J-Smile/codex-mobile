use crate::AppState;
use codex_mobile_bridge::{BridgeError, Result};
use serde::Deserialize;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use tauri::{
    webview::{Cookie, NewWindowResponse},
    LogicalPosition, LogicalSize, Manager, State, Url, WebviewBuilder, WebviewUrl,
};
use tauri_plugin_opener::OpenerExt;

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum WorkspaceTarget {
    Local,
    Remote,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum WorkspaceTheme {
    Light,
    Dark,
    Dopamine,
    System,
}

fn theme_script(theme: WorkspaceTheme) -> String {
    let value = match theme {
        WorkspaceTheme::Light => "'light'",
        WorkspaceTheme::Dark => "'dark'",
        WorkspaceTheme::Dopamine => "'dopamine'",
        WorkspaceTheme::System => "null",
    };
    format!("if (location.protocol === 'http:' || location.protocol === 'https:') {{ const value = {value}; if (value) localStorage.setItem('codex-mobile-theme', value); else localStorage.removeItem('codex-mobile-theme'); window.dispatchEvent(new StorageEvent('storage', {{key: 'codex-mobile-theme', newValue: value}})); }}")
}

#[tauri::command]
pub(crate) fn set_workspace_theme(app: tauri::AppHandle, theme: WorkspaceTheme) -> Result<()> {
    for (label, view) in app.webviews() {
        if WORKSPACES.iter().any(|role| label.starts_with(role)) {
            view.eval(theme_script(theme)).map_err(window_error)?;
        }
    }
    Ok(())
}

// 设置与聊天共用整个内容区；打开设置时隐藏聊天，保留原视图供返回时恢复。
#[derive(Default)]
pub(crate) struct WorkspaceLayout {
    pub active: Option<&'static str>,
    pub panel: bool,
}
const WORKSPACES: [&str; 2] = ["workspace-local", "workspace-remote"];
pub(crate) const DETACHED: &str = "computer-";

pub(crate) fn main_workspace(app: &tauri::AppHandle, role: &str) -> Option<tauri::Webview> {
    app.get_window("main")?
        .webviews()
        .into_iter()
        .find(|view| view.label().starts_with(role))
}

fn computer_navigation(app: &tauri::AppHandle, source: &str, next: &Url) {
    if !matches!(next.path(), "/detach" | "/select") {
        return;
    }
    let field = |key: &str| {
        next.query_pairs()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.into_owned())
            .unwrap_or_default()
    };
    let id = field("id");
    let name = field("name");
    if id.len() != 64
        || !id
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        || name.is_empty()
        || name.chars().count() > 48
        || name.chars().any(char::is_control)
    {
        return;
    }
    let detach = next.path() == "/detach";
    let source = source.to_owned();
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = app.state::<AppState>();
        let _opening = state.workspace_open.lock().await;
        let Some(view) = app.get_webview(&source) else {
            return;
        };
        let label = format!("{DETACHED}{id}");
        let from_main = view.window().label() == "main";
        let in_main = main_workspace(&app, "workspace-remote")
            .and_then(|view| view.url().ok())
            .is_some_and(|url| {
                url.query_pairs()
                    .any(|(key, value)| key == "desktop" && value == id)
            });
        let mut moved = false;
        let result = if let Some(existing) = app.get_window(&label) {
            existing
                .unminimize()
                .and_then(|_| existing.set_focus())
                .map(|_| true)
                .map_err(window_error)
        } else if in_main && !from_main {
            focus_main(&app, "remote");
            Ok(true)
        } else if detach || !from_main {
            let result = open_computer_window(&state, &view, &id, &name, in_main).await;
            moved = in_main && result.is_ok();
            result.map(|_| true)
        } else {
            Ok(false)
        };
        let detail = match result {
            Ok(opened) => serde_json::json!({"id":id, "opened":opened, "moved":moved}),
            Err(error) => serde_json::json!({"id":id, "error":error.message}),
        };
        let _ = view.eval(format!(
            "window.dispatchEvent(new CustomEvent('codex-computer-window', {{detail: {detail}}}));"
        ));
        if moved {
            select_main(&app, "local");
        }
    });
}

fn focus_main(app: &tauri::AppHandle, target: &str) {
    crate::show(app);
    select_main(app, target);
}

fn select_main(app: &tauri::AppHandle, target: &str) {
    if let Some(main) = app.get_webview("main") {
        let target = serde_json::json!(target);
        let _ = main.eval(format!(
            "window.dispatchEvent(new CustomEvent('codex-focus-workspace', {{detail: {target}}}));"
        ));
    }
}

async fn open_computer_window(
    state: &AppState,
    source: &tauri::Webview,
    id: &str,
    name: &str,
    move_current: bool,
) -> Result<()> {
    let status = state.host.status().await?;
    let mut url = status["relay"]["url"]
        .as_str()
        .and_then(|value| Url::parse(value).ok())
        .ok_or_else(|| BridgeError::invalid("请先设置云连接地址。"))?;
    if source.url().map_err(window_error)?.origin() != url.origin() {
        return Err(BridgeError::invalid("云连接已变化，请重新选择电脑。"));
    }
    let window = tauri::window::WindowBuilder::new(source.app_handle(), format!("{DETACHED}{id}"))
        .title(format!("Codex Mobile · {name}"))
        .inner_size(1120.0, 780.0)
        .min_inner_size(880.0, 580.0)
        .visible(false)
        .build()
        .map_err(window_error)?;
    let parent = source.window();
    let result = async {
        if move_current {
            // 直接移动原视图，保留当前聊天、阅读锚点和仅存在于本窗口的草稿。
            source.reparent(&window).map_err(window_error)?;
            source
                .set_size(window.inner_size().map_err(window_error)?)
                .map_err(window_error)?;
            source.set_auto_resize(true).map_err(window_error)?;
        } else {
            url.query_pairs_mut()
                .append_pair("workspace", "desktop")
                .append_pair("client", "native")
                .append_pair("desktop", id)
                .append_pair("detached", "1");
            let view = add_workspace(&window, "workspace-remote", &url, None)?;
            view.set_auto_resize(true).map_err(window_error)?;
            ensure_remote_session(&view, state, &url).await?;
            view.navigate(url).map_err(window_error)?;
        }
        window.show().map_err(window_error)?;
        window.set_focus().map_err(window_error)
    }
    .await;
    if result.is_err() {
        if move_current {
            let _ = source.reparent(&parent);
            let _ = source.set_auto_resize(false);
            let _ = resize(&parent);
        }
        let _ = window.destroy();
    }
    result
}

fn add_workspace(
    window: &tauri::Window,
    label: &'static str,
    url: &Url,
    theme: Option<WorkspaceTheme>,
) -> Result<tauri::Webview> {
    use std::sync::atomic::{AtomicUsize, Ordering};
    // 视图独立于宿主窗口命名，移出后主窗口仍可打开新的远程目录。
    static NEXT_VIEW: AtomicUsize = AtomicUsize::new(0);
    let view_label = format!("{label}-{}", NEXT_VIEW.fetch_add(1, Ordering::Relaxed));
    let origin = url.origin();
    let app = window.app_handle();
    // 工作区没有 main 的 Tauri 权限，本机和云端都只通过 Cookie 引导会话。
    let initial_url = Url::parse("about:blank").map_err(window_error)?;
    let opener = app.clone();
    let navigator = app.clone();
    let mut builder = WebviewBuilder::new(view_label.clone(), WebviewUrl::External(initial_url))
        .initialization_script("window.__CODEX_COMPUTER_WINDOWS__ = true;")
        .on_navigation(move |next| {
            let host = navigator.get_webview(&view_label).map(|view| view.window());
            let target = host.as_ref().and_then(|window| window.label().strip_prefix(DETACHED));
            if next.scheme() == "codex-mobile" && next.host_str() == Some("workspace") {
                let action = next.path().trim_start_matches('/');
                if target.is_some() {
                    if action == "local" {
                        focus_main(&navigator, "local");
                    } else {
                        computer_navigation(&navigator, &view_label, next);
                    }
                    return false;
                }
                if label == "workspace-remote" && matches!(action, "detach" | "select")
                    && navigator.state::<AppState>().workspace_layout.lock().unwrap().active == Some(label) {
                    computer_navigation(&navigator, &view_label, next);
                    return false;
                }
                if next.query().is_none() && next.fragment().is_none()
                    && ["local", "remote", "settings", "home", "usage"].contains(&action)
                    && navigator.state::<AppState>().workspace_layout.lock().unwrap().active == Some(label) {
                    if let Some(main) = navigator.get_webview("main") {
                        let detail = serde_json::json!({"action": action, "source": label});
                        let _ = main.eval(format!("window.dispatchEvent(new CustomEvent('codex-desktop-navigation', {{detail: {detail}}}));"));
                    }
                }
                return false;
            }
            next.as_str() == "about:blank" || (next.origin() == origin && target.is_none_or(|id| {
                next.query_pairs().any(|(key, value)| key == "desktop" && value == id)
            }))
        })
        .on_new_window(move |next, _| {
            if matches!(next.scheme(), "http" | "https") {
                let _ = opener.opener().open_url(next.as_str(), None::<&str>);
            }
            NewWindowResponse::Deny
        });
    // 与管理视图使用相同的灰阶文字渲染，保留 Wry 默认浏览器参数。
    #[cfg(windows)]
    {
        builder = builder.additional_browser_args(
            "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --disable-lcd-text",
        );
    }
    if let Some(theme) = theme {
        // 后续导航读取实时同步的本地偏好，包括跟随系统时已清除的覆盖。
        builder = builder.initialization_script(format!(
            "if ((location.protocol === 'http:' || location.protocol === 'https:') && !sessionStorage.getItem('codex-mobile-workspace-theme-initialized')) {{ {} sessionStorage.setItem('codex-mobile-workspace-theme-initialized', '1'); }}",
            theme_script(theme)
        ));
    }
    let size = window
        .inner_size()
        .map_err(window_error)?
        .to_logical::<f64>(window.scale_factor().map_err(window_error)?);
    window
        .add_child(
            builder,
            LogicalPosition::new(0.0, 0.0),
            LogicalSize::new(size.width, size.height.max(1.0)),
        )
        .map_err(window_error)
}

pub(crate) fn resize(window: &tauri::Window) -> Result<()> {
    let size = window
        .inner_size()
        .map_err(window_error)?
        .to_logical::<f64>(window.scale_factor().map_err(window_error)?);
    let state = window.state::<AppState>();
    let layout = state.workspace_layout.lock().unwrap();
    for label in WORKSPACES {
        if let Some(view) = main_workspace(window.app_handle(), label) {
            view.set_bounds(tauri::Rect {
                position: LogicalPosition::new(0.0, 0.0).into(),
                size: LogicalSize::new(size.width, size.height.max(1.0)).into(),
            })
            .map_err(window_error)?;
            if layout.active == Some(label) && !layout.panel {
                view.show().map_err(window_error)?;
            } else {
                view.hide().map_err(window_error)?;
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn set_workspace_panel(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    open: bool,
) -> Result<()> {
    state.workspace_layout.lock().unwrap().panel = open;
    let window = app
        .get_window("main")
        .ok_or_else(|| BridgeError::unavailable("桌面窗口尚未就绪。"))?;
    resize(&window)?;
    if open {
        if let Some(main) = app.get_webview("main") {
            main.set_focus().map_err(window_error)?;
        }
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn hide_workspace(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<()> {
    let _opening = state.workspace_open.lock().await;
    state.workspace_layout.lock().unwrap().active = None;
    for label in WORKSPACES {
        if let Some(view) = main_workspace(&app, label) {
            view.hide().map_err(window_error)?;
        }
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn open_workspace(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    target: WorkspaceTarget,
    theme: Option<WorkspaceTheme>,
    thread_id: Option<String>,
) -> Result<()> {
    let _opening = state.workspace_open.lock().await;
    let (label, mut url, bridge) = match target {
        WorkspaceTarget::Local => {
            state.host.start().await?;
            let (mut address, bridge) = state
                .host
                .workspace_service()
                .await
                .ok_or_else(|| BridgeError::unavailable("本机连接服务未启动，请重试。"))?;
            if address.ip().is_unspecified() {
                address.set_ip(if address.is_ipv4() {
                    IpAddr::V4(Ipv4Addr::LOCALHOST)
                } else {
                    IpAddr::V6(Ipv6Addr::LOCALHOST)
                });
            }
            if !address.ip().is_loopback() {
                return Err(BridgeError::invalid("本机聊天需要连接服务监听回环地址。"));
            }
            let url = Url::parse(&format!("http://{address}/")).map_err(window_error)?;
            ("workspace-local", url, Some(bridge))
        }
        WorkspaceTarget::Remote => {
            let status = state.host.status().await?;
            let url = status["relay"]["url"]
                .as_str()
                .and_then(|value| Url::parse(value).ok())
                .ok_or_else(|| BridgeError::invalid("请先在设置中填写云连接地址。"))?;
            ("workspace-remote", url, None)
        }
    };
    url.query_pairs_mut()
        .append_pair("workspace", "desktop")
        .append_pair("client", "native");
    if let Some(id) = &thread_id {
        if bridge.is_none() || id.is_empty() {
            return Err(BridgeError::invalid("请在本机打开关联对话。"));
        }
        url.query_pairs_mut().append_pair("thread", id);
    }
    let origin = url.origin();
    let window = app
        .get_window("main")
        .ok_or_else(|| BridgeError::unavailable("桌面窗口尚未就绪。"))?;

    if let Some(view) = main_workspace(&app, label) {
        if let Ok(current) = view.url() {
            if current.origin() == origin {
                let renewed = if let Some(bridge) = &bridge {
                    ensure_local_session(&view, bridge, &url).await?
                } else {
                    ensure_remote_session(&view, &state, &url).await?
                };
                if renewed {
                    view.navigate(if bridge.is_some() && thread_id.is_none() {
                        current
                    } else {
                        url.clone()
                    })
                    .map_err(window_error)?;
                }
                for other in WORKSPACES.into_iter().filter(|other| *other != label) {
                    if let Some(other) = main_workspace(&app, other) {
                        other.hide().map_err(window_error)?;
                    }
                }
                {
                    let mut layout = state.workspace_layout.lock().unwrap();
                    layout.active = Some(label);
                    layout.panel = false;
                }
                resize(&window)?;
                if let Some(theme) = theme {
                    view.eval(theme_script(theme)).map_err(window_error)?;
                }
                if !renewed && bridge.is_some() {
                    let detail = serde_json::json!(thread_id);
                    view.eval(format!("window.dispatchEvent(new CustomEvent('codex-local-workspace', {{detail: {detail}}}));"))
                        .map_err(window_error)?;
                }
                view.show().map_err(window_error)?;
                return view.set_focus().map_err(window_error);
            }
        }
        view.close().map_err(window_error)?;
    }

    let view = add_workspace(&window, label, &url, theme)?;
    let result = async {
        if let Some(bridge) = bridge {
            ensure_local_session(&view, &bridge, &url).await?;
        } else {
            ensure_remote_session(&view, &state, &url).await?;
        }
        view.navigate(url).map_err(window_error)?;
        for other in WORKSPACES.into_iter().filter(|other| *other != label) {
            if let Some(other) = main_workspace(&app, other) {
                other.hide().map_err(window_error)?;
            }
        }
        {
            let mut layout = state.workspace_layout.lock().unwrap();
            layout.active = Some(label);
            layout.panel = false;
        }
        resize(&window)?;
        view.show().map_err(window_error)?;
        view.set_focus().map_err(window_error)
    }
    .await;
    if result.is_err() {
        let _ = view.close();
    }
    result
}

async fn ensure_remote_session(view: &tauri::Webview, state: &AppState, url: &Url) -> Result<bool> {
    let saved = view
        .cookies_for_url(url.clone())
        .map_err(window_error)?
        .into_iter()
        .find(|cookie| cookie.name() == "__Host-codex-relay")
        .map(|cookie| cookie.value().to_owned());
    let (origin, session) = state.host.relay_workspace_session(saved.clone()).await?;
    if Url::parse(&origin).map_err(window_error)?.origin() != url.origin() {
        return Err(BridgeError::unavailable(
            "云连接地址已变化，请重新打开电脑列表。",
        ));
    }
    if saved.as_deref() == Some(&session) {
        return Ok(false);
    }
    // 会话只写入 HttpOnly Cookie，宿主凭据和私钥不进入网页。
    let cookie = Cookie::build(("__Host-codex-relay", session))
        .domain(url.host_str().unwrap_or_default().to_owned())
        .path("/")
        .secure(true)
        .http_only(true)
        .same_site(tauri::webview::cookie::SameSite::Strict)
        .build();
    view.set_cookie(cookie).map_err(window_error)?;
    Ok(true)
}

async fn ensure_local_session(
    window: &tauri::Webview,
    bridge: &codex_mobile_bridge::http::Bridge,
    url: &Url,
) -> Result<bool> {
    let saved = window
        .cookies_for_url(url.clone())
        .map_err(window_error)?
        .into_iter()
        .find(|cookie| cookie.name() == "cm_session")
        .map(|cookie| cookie.value().to_owned());
    let Some(session) = bridge.native_workspace_session(saved).await? else {
        return Ok(false);
    };
    let cookie = Cookie::build(("cm_session", session))
        .domain(url.host_str().unwrap_or_default().to_owned())
        .path("/")
        .http_only(true)
        .same_site(tauri::webview::cookie::SameSite::Strict)
        .build();
    window.set_cookie(cookie).map_err(window_error)?;
    Ok(true)
}

fn window_error(error: impl std::fmt::Display) -> BridgeError {
    BridgeError::unavailable(format!("无法打开聊天工作区。{error}"))
}
