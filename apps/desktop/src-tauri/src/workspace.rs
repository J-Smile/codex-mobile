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

#[cfg(windows)]
fn set_caption_colors(window: &tauri::Window, colors: Option<[[u8; 3]; 2]>) {
    use std::ffi::c_void;

    #[link(name = "dwmapi")]
    unsafe extern "system" {
        fn DwmSetWindowAttribute(
            window: *mut c_void,
            attribute: u32,
            value: *const c_void,
            size: u32,
        ) -> i32;
    }

    const DWMWA_CAPTION_COLOR: u32 = 35;
    const DWMWA_TEXT_COLOR: u32 = 36;
    const DWMWA_COLOR_DEFAULT: u32 = 0xffff_ffff;
    let Ok(handle) = window.hwnd() else {
        return;
    };
    for (index, attribute) in [DWMWA_CAPTION_COLOR, DWMWA_TEXT_COLOR]
        .into_iter()
        .enumerate()
    {
        let value = colors.map_or(DWMWA_COLOR_DEFAULT, |palette| {
            let [r, g, b] = palette[index];
            u32::from_le_bytes([r, g, b, 0])
        });
        // 只传入当前窗口句柄与调用期内有效的 COLORREF。旧版 Windows 不支持时保留原生配色。
        unsafe {
            DwmSetWindowAttribute(
                handle.0,
                attribute,
                std::ptr::from_ref(&value).cast(),
                std::mem::size_of_val(&value) as u32,
            );
        }
    }
}

#[tauri::command]
pub(crate) fn set_workspace_theme(
    app: tauri::AppHandle,
    theme: WorkspaceTheme,
    caption: Option<[[u8; 3]; 2]>,
) -> Result<()> {
    #[cfg(windows)]
    if let Some(window) = app.get_window("main") {
        set_caption_colors(&window, caption);
    }
    #[cfg(not(windows))]
    let _ = caption;
    for label in WORKSPACES {
        if let Some(view) = app.get_webview(label) {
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

pub(crate) fn resize(window: &tauri::Window) -> Result<()> {
    let size = window
        .inner_size()
        .map_err(window_error)?
        .to_logical::<f64>(window.scale_factor().map_err(window_error)?);
    let state = window.state::<AppState>();
    let layout = state.workspace_layout.lock().unwrap();
    for label in WORKSPACES {
        if let Some(view) = window.app_handle().get_webview(label) {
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
        if let Some(view) = app.get_webview(label) {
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

    if let Some(view) = app.get_webview(label) {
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
                    if let Some(other) = app.get_webview(other) {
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

    // 工作区没有 main 的 Tauri 权限，本机和云端都只通过 Cookie 引导会话。
    let initial_url = Url::parse("about:blank").map_err(window_error)?;
    let opener = app.clone();
    let navigator = app.clone();
    let mut builder = WebviewBuilder::new(label, WebviewUrl::External(initial_url))
        .on_navigation(move |next| {
            if next.scheme() == "codex-mobile" && next.host_str() == Some("workspace") {
                let action = next.path().trim_start_matches('/');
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
            next.origin() == origin || next.as_str() == "about:blank"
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
    let view = window
        .add_child(
            builder,
            LogicalPosition::new(0.0, 0.0),
            LogicalSize::new(size.width, size.height.max(1.0)),
        )
        .map_err(window_error)?;
    let result = async {
        if let Some(bridge) = bridge {
            ensure_local_session(&view, &bridge, &url).await?;
        } else {
            ensure_remote_session(&view, &state, &url).await?;
        }
        view.navigate(url).map_err(window_error)?;
        for other in WORKSPACES.into_iter().filter(|other| *other != label) {
            if let Some(other) = app.get_webview(other) {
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
