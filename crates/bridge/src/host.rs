use crate::{
    auth::{Auth, RelayPhone},
    config::ServiceConfig,
    http::{Bridge, Server},
    paths::Paths,
    relay::RemoteAccess,
    runtime,
    updates::{Candidate, UpdateTrigger, Updates},
    BridgeError, Result,
};
use serde_json::{json, Value};
use std::{path::PathBuf, sync::Arc, time::Duration};
use tokio::sync::{watch, Mutex, RwLock};

pub struct Host {
    pub paths: Paths,
    pub updates: Updates,
    config: RwLock<ServiceConfig>,
    relay: Arc<RemoteAccess>,
    server: Mutex<Option<Server>>,
    service_error: RwLock<Option<String>>,
    desktop_connection: Mutex<Option<Value>>,
    desktop_task: Mutex<Option<tokio::task::JoinHandle<()>>>,
    pub update_state: RwLock<Value>,
    pub candidate: Mutex<Option<Candidate>>,
    mobile_update: watch::Sender<bool>,
}

impl Host {
    pub fn open(paths: Paths, packaged: bool) -> Result<Arc<Self>> {
        let config = ServiceConfig::load(&paths.data_home)?;
        let relay = Arc::new(RemoteAccess::open(paths.data_home.clone())?);
        let updates = Updates::new(paths.data_home.clone(), packaged)?;
        let update_state = match updates.last_failure(env!("CARGO_PKG_VERSION"))? {
            Some(message) => json!({"phase":"error","message":message}),
            None => json!({"phase":"idle","message":""}),
        };
        Ok(Arc::new(Self {
            paths,
            updates,
            config: RwLock::new(config),
            relay,
            server: Mutex::new(None),
            service_error: RwLock::new(None),
            desktop_connection: Mutex::new(None),
            desktop_task: Mutex::new(None),
            update_state: RwLock::new(update_state),
            candidate: Mutex::new(None),
            mobile_update: watch::Sender::new(false),
        }))
    }
    pub async fn auto_start(&self) -> bool {
        self.config.read().await.auto_start
    }
    pub async fn start(self: &Arc<Self>) -> Result<()> {
        let mut server = self.server.lock().await;
        if server.is_some() {
            return Ok(());
        }
        let result = async {
            let config = self.config.read().await.clone();
            // 先占住监听端口，端口冲突时不打开投递账本或执行中断恢复。
            let listener = Bridge::bind_listener(&config).await?;
            let app = Bridge::open_with_host(
                self.paths.clone(),
                config,
                self.updates.packaged,
                Arc::downgrade(self),
                self.relay.clone(),
            )?;
            app.start_on(listener)
        }
        .await;
        match result {
            Ok(started) => {
                *server = Some(started);
                *self.service_error.write().await = None;
                Ok(())
            }
            Err(error) => {
                *self.service_error.write().await = Some(error.message.clone());
                Err(error)
            }
        }
    }
    pub async fn stop(&self) -> Result<()> {
        let mut connection_task = self.desktop_task.lock().await;
        if let Some(task) = connection_task.take() {
            task.abort();
            let _ = task.await;
        }
        let mut server = self.server.lock().await;
        if let Some(server) = server.take() {
            server.stop().await?;
        }
        *self.service_error.write().await = None;
        *self.desktop_connection.lock().await = None;
        Ok(())
    }
    pub async fn app(&self) -> Option<Arc<Bridge>> {
        self.server.lock().await.as_ref().map(|s| s.app.clone())
    }
    pub async fn workspace_service(&self) -> Option<(std::net::SocketAddr, Arc<Bridge>)> {
        self.server
            .lock()
            .await
            .as_ref()
            .map(|server| (server.address, server.app.clone()))
    }
    pub async fn status(&self) -> Result<Value> {
        let app = self.app().await;
        let observed = match &app {
            Some(app) => app.desktop.sync_status().await,
            None => json!({"state":"stopped","message":"启动连接服务后，将连接官方 Codex。"}),
        };
        let sync = {
            let mut connecting = self.desktop_connection.lock().await;
            // 后台探测恢复后，启动错误不再覆盖真实状态；后续断线也不复活旧错误。
            if observed["state"] == "connected"
                && connecting
                    .as_ref()
                    .is_some_and(|status| status["state"] == "error")
            {
                *connecting = None;
            }
            connecting.clone().unwrap_or(observed)
        };
        let runtime = json!({"ready":app.as_ref().is_some_and(|app| app.session.capabilities()["readLive"] == true),"message":sync["message"]});
        let error = self.service_error.read().await.clone();
        let relay = self.relay.status().await;
        Ok(
            json!({"version":env!("CARGO_PKG_VERSION"),"service":{"running":app.is_some(),"error":error},"sync":sync,"runtime":runtime,"desktopLaunch":runtime::desktop_launch_status(&self.paths),"relay":relay,"config":self.config.read().await.clone(),"update":self.update_state.read().await.clone(),"updateSettings":self.updates.status(),"release":self.updates.release.read().await.clone()}),
        )
    }
    pub async fn save_config(self: &Arc<Self>, config: ServiceConfig) -> Result<()> {
        config.save(&self.paths.data_home)?;
        let previous = self.config.read().await.clone();
        if previous.port == config.port
            && previous.bind == config.bind
            && previous.public_url == config.public_url
        {
            *self.config.write().await = config;
            return Ok(());
        }
        let running = self.app().await.is_some();
        if running {
            self.stop().await?;
        }
        *self.config.write().await = config;
        if running {
            self.start().await?;
        }
        Ok(())
    }
    pub async fn pairing(&self) -> Result<Value> {
        if let Some(app) = self.app().await {
            return Ok(app.pairing().await);
        }
        let auth = Auth::open(self.paths.data_home.clone())?;
        let config = self.config.read().await;
        Ok(
            json!({"accessKey":auth.key(),"urls":crate::auth::network_urls(config.port),"publicUrl":config.public_url}),
        )
    }
    pub async fn rotate_key(&self) -> Result<Value> {
        if let Some(app) = self.app().await {
            app.rotate_local().await?;
        } else {
            Auth::open(self.paths.data_home.clone())?.rotate_local()?;
            crate::notifications::Notifications::open(self.paths.data_home.clone())?
                .clear_lan()
                .await?;
        }
        self.pairing().await
    }
    pub async fn configure_relay(&self, url: &str, name: &str, token: &str) -> Result<()> {
        self.relay.configure(url, name, token).await
    }
    pub async fn relay_workspace_session(
        &self,
        previous: Option<String>,
    ) -> Result<(String, String)> {
        self.relay.workspace_session(previous).await
    }
    pub async fn relay_workspace_computers(
        &self,
        previous: Option<String>,
    ) -> Result<(String, String, Value)> {
        self.relay.workspace_computers(previous).await
    }
    pub async fn relay_pairing(&self) -> Result<Value> {
        self.relay.pairing().await
    }
    pub async fn relay_approval(&self, login_key: Option<&str>) -> Result<Value> {
        self.relay.start_approval(login_key).await
    }
    pub async fn link_relay_desktop(self: &Arc<Self>) -> Result<Value> {
        self.start().await?;
        self.relay.link_from_phone().await
    }
    pub async fn begin_relay_login(self: &Arc<Self>) -> Result<Value> {
        self.start().await?;
        self.relay.begin_account_login().await
    }
    pub async fn poll_relay_login(&self) -> Result<bool> {
        self.relay.poll_account_login().await
    }
    pub async fn cancel_relay_login(&self) -> Result<()> {
        self.relay.cancel_account_login().await
    }
    pub async fn logout_relay_account(&self) -> Result<()> {
        self.relay.logout_account().await
    }
    pub async fn decide_relay_approval(&self, request: &str, approve: bool) -> Result<()> {
        self.relay.decide_approval(request, approve).await
    }
    pub async fn revoke_relay_phone(&self, phone: &str) -> Result<()> {
        let server = self.server.lock().await;
        self.relay.revoke(phone).await?;
        let phone = RelayPhone::new(phone);
        match &*server {
            Some(server) => {
                server
                    .app
                    .notifications
                    .remove_for_owner(phone.owner(), None)
                    .await?;
            }
            None => {
                crate::notifications::Notifications::open(self.paths.data_home.clone())?
                    .remove_for_owner(phone.owner(), None)
                    .await?;
            }
        }
        Ok(())
    }
    pub async fn connect_desktop(self: &Arc<Self>, binaries: PathBuf) {
        let mut task = self.desktop_task.lock().await;
        if task.as_ref().is_some_and(|task| !task.is_finished()) {
            return;
        }
        if let Err(error) = self.start().await {
            *self.desktop_connection.lock().await =
                Some(json!({"state":"error","message":error.message}));
            return;
        }
        let Some(app) = self.app().await else {
            return;
        };
        *self.desktop_connection.lock().await =
            Some(json!({"state":"connecting","message":"正在连接 Codex…"}));
        let host = self.clone();
        *task = Some(tokio::spawn(async move {
            let mut restart_required = false;
            let result = tokio::time::timeout(Duration::from_secs(45), async {
                if host.updates.packaged {
                    let paths = host.paths.clone();
                    let binaries = binaries.clone();
                    tokio::task::spawn_blocking(move || {
                        runtime::ensure_desktop_launch(&paths, &binaries)
                    })
                    .await
                    .map_err(|error| BridgeError::unavailable(error.to_string()))??;
                }
                host.connect_shared_desktop(
                    &app,
                    || runtime::prepare_desktop(&host.paths, &binaries),
                    &mut restart_required,
                )
                .await
            })
            .await
            .unwrap_or_else(|_| {
                Err(BridgeError::unavailable(
                    "连接 Codex 超时，请检查 Codex 窗口后重试。",
                ))
            });
            *host.desktop_connection.lock().await = result
                .err()
                .map(|error| json!({"state":"error","message":error.message,"restartRequired":restart_required}));
        }));
    }
    async fn connect_shared_desktop<F: std::future::Future<Output = Result<Value>>>(
        &self,
        app: &Bridge,
        prepare: impl FnOnce() -> F,
        restart_required: &mut bool,
    ) -> Result<()> {
        // 探测只确认连接；消息通道先就绪时，仍须等待图片和队列的共享控制。
        if app.desktop.probe().await.is_ok()
            && app.desktop.sync_status().await["state"] == "connected"
        {
            return Ok(());
        }
        let prepared = prepare().await?;
        if prepared["status"] == "history-only" {
            return Ok(());
        }
        if prepared["status"] == "restart-required" {
            *restart_required = runtime::desktop_launch_status(&self.paths)["enabled"] == true;
            // 已能收发文字时沿用实际能力提示，避免把正常的部分连接显示成启动失败。
            if !*restart_required && app.desktop.sync_status().await["state"] == "partial" {
                return Ok(());
            }
            return Err(BridgeError::unavailable(if *restart_required {
                "自动接入已配置。请在当前任务结束后正常重开一次 Codex；以后两个应用可按任意顺序打开。"
            } else {
                "Codex 已在运行，连接尚未就绪。请等任务和队列结束，退出 Codex 后点“重新连接”。下次请由 Codex Mobile 启动 Codex。"
            }));
        }
        let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
        loop {
            match app.desktop.probe().await {
                Ok(_) => {
                    if app.desktop.sync_status().await["state"] == "connected" {
                        return Ok(());
                    }
                    if tokio::time::Instant::now() >= deadline {
                        return Err(BridgeError::unavailable(
                            "官方消息通道已连接，但图片和官方队列控制仍未就绪，请重新连接。",
                        ));
                    }
                }
                Err(error)
                    if prepared["status"] != "starting"
                        || tokio::time::Instant::now() >= deadline =>
                {
                    return Err(error)
                }
                Err(_) => {}
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    }
    pub(crate) fn request_mobile_update(&self) -> Result<()> {
        if !self.updates.packaged {
            return Err(BridgeError::invalid(
                "源码运行不支持在线安装，请使用桌面安装版。",
            ));
        }
        // 同一轮下载和切换只接受一次调度，重复请求共享运行结果。
        self.mobile_update.send_if_modified(|pending| {
            let changed = !*pending;
            *pending = true;
            changed
        });
        Ok(())
    }
    pub(crate) async fn mobile_update_status(&self) -> Value {
        let state = self.update_state.read().await;
        if *self.mobile_update.borrow()
            && !matches!(state["phase"].as_str(), Some("checking" | "applying"))
        {
            return json!({"phase":"queued","message":"电脑正在准备升级。"});
        }
        state.clone()
    }
    pub fn mobile_update_requests(&self) -> watch::Receiver<bool> {
        self.mobile_update.subscribe()
    }
    pub fn finish_mobile_update(&self) {
        self.mobile_update.send_replace(false);
    }
    pub async fn prepare_update(&self, trigger: UpdateTrigger) -> Result<bool> {
        {
            let mut state = self.update_state.write().await;
            if state["phase"] == "checking"
                || state["phase"] == "applying"
                || (trigger == UpdateTrigger::Automatic && state["phase"] == "ready")
            {
                return Ok(false);
            }
            *state = json!({"phase":"checking","message":"正在检查版本并准备更新…"});
        }
        match self
            .updates
            .prepare(env!("CARGO_PKG_VERSION"), trigger, |progress| async move {
                *self.update_state.write().await = progress;
            })
            .await
        {
            Ok(Some(candidate)) => {
                let version = candidate.version.clone();
                *self.candidate.lock().await = Some(candidate);
                let mut state = self.update_state.write().await;
                state["phase"] = json!("ready");
                state["version"] = json!(version);
                state["message"] = json!("更新已下载并通过校验。");
                Ok(true)
            }
            Ok(None) => {
                *self.candidate.lock().await = None;
                let mut state = self.update_state.write().await;
                state["phase"] = json!("current");
                state["message"] = json!("当前已是最新正式版本。");
                Ok(false)
            }
            Err(error) => {
                *self.candidate.lock().await = None;
                let mut state = self.update_state.write().await;
                state["phase"] = json!("error");
                state["message"] = json!(error.message);
                Err(error)
            }
        }
    }
    pub async fn diagnostics(&self) -> Result<String> {
        let state = self.status().await?;
        Ok(format!("Codex Mobile {}\n连接服务：{}\n监听地址：{}:{}\n实时同步：{}\n同步详情：{}\n共享运行时：{}\n服务详情：{}",
            env!("CARGO_PKG_VERSION"),if state["service"]["running"]==true{"运行中"}else{"已停止"},state["config"]["bind"].as_str().unwrap_or(""),state["config"]["port"],state["sync"]["state"].as_str().unwrap_or(""),state["sync"]["message"].as_str().unwrap_or(""),state["runtime"]["message"].as_str().unwrap_or(""),state["service"]["error"].as_str().unwrap_or("无")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        app_server::AppServerConnection,
        native_test_support::NativePipe,
        test_support::{Fixture, MockDesktop},
    };
    use std::sync::atomic::Ordering;

    #[tokio::test]
    async fn recovered_connection_clears_startup_error_without_hiding_later_disconnect() {
        let fixture = Fixture::new();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        ServiceConfig {
            port,
            bind: "127.0.0.1".into(),
            ..Default::default()
        }
        .save(&fixture.paths.data_home)
        .unwrap();
        let host = Host::open(fixture.paths.clone(), false).unwrap();
        host.start().await.unwrap();
        *host.desktop_connection.lock().await =
            Some(json!({"state":"error","message":"旧连接启动失败"}));
        assert_eq!(host.status().await.unwrap()["sync"]["state"], "error");
        let (peer, connection) = NativePipe::start(&fixture.paths).await;
        let app = host.app().await.unwrap();
        app.session.install_native(connection.clone());
        let calls = peer.calls.lock().await.len();
        assert_eq!(app.desktop.sync_status().await["state"], "partial");
        assert_eq!(host.status().await.unwrap()["runtime"]["ready"], true);
        assert_eq!(host.status().await.unwrap()["sync"]["state"], "error");
        assert_eq!(peer.calls.lock().await.len(), calls);
        connection.close();

        let mock = MockDesktop::start_control_fixture(&fixture).await;
        for images in [false, true] {
            mock.native_images.store(images, Ordering::Release);
            let (peer, native) = NativePipe::start(&fixture.paths).await;
            let runtime = runtime::read_runtime(&fixture.paths.runtime_home)
                .unwrap()
                .unwrap();
            let control = AppServerConnection::connect_broker(&runtime.url, &runtime.auth_token)
                .await
                .unwrap();
            control.bind_runtime(fixture.paths.runtime_home.clone(), runtime);
            control.bind_official(native).unwrap();
            app.session.install_native(control.clone());
            let calls = peer.calls.lock().await.len();
            let control_calls = mock.calls.lock().await.len();
            assert_eq!(app.session.capabilities()["queue"], true);
            assert_eq!(app.session.capabilities()["images"], images);
            let observed = host.status().await.unwrap();
            if images {
                assert_eq!(observed["sync"]["state"], "connected");
                assert!(host.desktop_connection.lock().await.is_none());
            } else {
                assert_eq!(app.desktop.sync_status().await["state"], "partial");
                assert_eq!(observed["sync"]["state"], "error");
                assert_eq!(observed["sync"]["message"], "旧连接启动失败");
            }
            assert_eq!(peer.calls.lock().await.len(), calls);
            assert_eq!(mock.calls.lock().await.len(), control_calls);
            control.close();
        }
        let disconnected = host.status().await.unwrap();
        assert_eq!(disconnected["runtime"]["ready"], false);
        assert_ne!(disconnected["sync"]["state"], "connected");
        assert_ne!(disconnected["sync"]["message"], "旧连接启动失败");
        host.stop().await.unwrap();
    }

    #[cfg(any(windows, target_os = "macos"))]
    #[tokio::test]
    async fn reconnect_prepares_once_and_waits_past_message_only_connection() {
        let fixture = Fixture::new();
        let mock = MockDesktop::start_control_fixture(&fixture).await;
        let host = Host::open(fixture.paths.clone(), false).unwrap();
        let app = Bridge::open(fixture.paths.clone(), ServiceConfig::default(), false).unwrap();
        app.session.enable_shared_fixture();
        let (_peer, native) = NativePipe::start(&fixture.paths).await;
        app.session.install_native(native.clone());
        let preparations = std::sync::atomic::AtomicUsize::new(0);
        let mut restart_required = false;
        host.connect_shared_desktop(
            &app,
            || async {
                preparations.fetch_add(1, Ordering::SeqCst);
                Ok(json!({"status":"restart-required"}))
            },
            &mut restart_required,
        )
        .await
        .unwrap();
        assert!(!restart_required);
        assert!(native.is_alive());
        let partial = app.desktop.sync_status().await;
        assert_eq!(partial["state"], "partial");
        let message = partial["message"].as_str().unwrap();
        assert!(message.contains("管理文字队列"));
        if cfg!(windows) {
            assert!(message.contains("任务和队列结束"));
            assert!(message.contains("下次直接打开 Codex Mobile"));
        }

        let started = tokio::sync::Notify::new();
        let connecting = host.connect_shared_desktop(
            &app,
            || async {
                preparations.fetch_add(1, Ordering::SeqCst);
                started.notify_one();
                Ok(json!({"status":"starting"}))
            },
            &mut restart_required,
        );
        tokio::pin!(connecting);
        tokio::select! {
            result = &mut connecting => panic!("消息通道不能提前完成接入：{result:?}"),
            _ = started.notified() => {}
        }
        tokio::select! {
            result = &mut connecting => panic!("共享控制尚未就绪：{result:?}"),
            _ = tokio::time::sleep(Duration::from_millis(80)) => {}
        }
        assert_eq!(preparations.load(Ordering::SeqCst), 2);
        let runtime = runtime::read_runtime(&fixture.paths.runtime_home)
            .unwrap()
            .unwrap();
        let control = AppServerConnection::connect_broker(&runtime.url, &runtime.auth_token)
            .await
            .unwrap();
        control.bind_runtime(fixture.paths.runtime_home.clone(), runtime);
        control.bind_official(native).unwrap();
        app.session.install_native(control.clone());
        tokio::time::timeout(Duration::from_secs(3), &mut connecting)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(preparations.load(Ordering::SeqCst), 2);
        assert_eq!(app.desktop.sync_status().await["state"], "connected");
        assert!(mock.calls.lock().await.iter().all(|call| matches!(
            call["method"].as_str(),
            Some("codexMobile/attach" | "thread/loaded/list")
        )));
        host.connect_shared_desktop(
            &app,
            || async { panic!("已接入时不能再次启动官方桌面") },
            &mut false,
        )
        .await
        .unwrap();
        control.close();
        app.desktop.close().await;
        app.session.close().await;
    }

    #[tokio::test]
    async fn repeated_reconnect_keeps_the_existing_start_attempt() {
        let fixture = Fixture::new();
        let host = Host::open(fixture.paths.clone(), false).unwrap();
        let task = tokio::spawn(std::future::pending::<()>());
        let original = task.id();
        *host.desktop_task.lock().await = Some(task);
        for _ in 0..2 {
            host.connect_desktop(fixture.temp.path().join("unused-binaries"))
                .await;
        }
        assert!(host.app().await.is_none());
        assert!(host.desktop_connection.lock().await.is_none());
        assert_eq!(
            host.desktop_task.lock().await.as_ref().unwrap().id(),
            original
        );
        host.stop().await.unwrap();
    }
}
