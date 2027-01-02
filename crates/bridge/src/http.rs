use crate::{
    auth::{check_origin, header, Auth, RelayPhone},
    config::{valid_model, ServiceConfig, EFFORTS},
    delivery::Delivery,
    desktop::{Desktop, LiveView, QueueChange},
    goals::Goals,
    history::History,
    host::Host,
    images::{Images, MAX_IMAGE_BYTES},
    notifications::Notifications,
    operations::Operations,
    paths::Paths,
    relay::RemoteAccess,
    session::Session,
    state::{summarize_snapshot, text_append, ItemWindow},
    submissions::Submissions,
    updates::Updates,
    usage::{Usage, UsageQuery},
    BridgeError, Result,
};
use axum::{
    body::{to_bytes, Body},
    extract::State,
    http::{HeaderMap, Method, Request, Response, StatusCode},
    response::{
        sse::{Event, Sse},
        IntoResponse,
    },
    Json, Router,
};
use futures_util::StreamExt;
use indexmap::IndexMap;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    convert::Infallible,
    future::Future,
    net::SocketAddr,
    path::{Path, PathBuf},
    pin::Pin,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Weak,
    },
    task::{Context, Poll},
    time::Duration,
};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::sync::{broadcast, mpsc, Mutex};
use tokio_stream::wrappers::ReceiverStream;
use tokio_util::{sync::CancellationToken, task::TaskTracker};
use tower_http::compression::CompressionLayer;

#[derive(Clone, Copy, PartialEq, Eq)]
enum TextAppends {
    Disabled,
    WithTurnState,
    Compact,
}

pub struct Bridge {
    pub paths: Paths,
    pub config: ServiceConfig,
    pub desktop: Arc<Desktop>,
    pub history: Arc<History>,
    pub goals: Arc<Goals>,
    pub session: Arc<Session>,
    pub notifications: Notifications,
    pub updates: Updates,
    pub auth: Mutex<Auth>,
    relay: Arc<RemoteAccess>,
    host: Weak<Host>,
    images: Images,
    usage: Mutex<Option<Arc<Usage>>>,
    submissions: Arc<Submissions>,
    delivery: Arc<Delivery>,
    workbench_delivery: std::sync::Mutex<Option<Arc<Delivery>>>,
    closing: AtomicBool,
    streams: CancellationToken,
    rotations: broadcast::Sender<()>,
    work: TaskTracker,
    abort_work: CancellationToken,
}
pub struct Server {
    pub address: SocketAddr,
    pub app: Arc<Bridge>,
    shutdown: CancellationToken,
    task: tokio::task::JoinHandle<Result<()>>,
}

// Axum 的优雅退出会等待响应体；超时后也必须唤醒并关闭正在等待读写的连接。
struct ServiceListener {
    listener: tokio::net::TcpListener,
    cancel: CancellationToken,
}
struct ServiceSocket {
    socket: tokio::net::TcpStream,
    cancelled: Pin<Box<tokio_util::sync::WaitForCancellationFutureOwned>>,
}
impl axum::serve::Listener for ServiceListener {
    type Io = ServiceSocket;
    type Addr = SocketAddr;
    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        let (socket, address) = axum::serve::Listener::accept(&mut self.listener).await;
        (
            ServiceSocket {
                socket,
                cancelled: Box::pin(self.cancel.clone().cancelled_owned()),
            },
            address,
        )
    }
    fn local_addr(&self) -> std::io::Result<SocketAddr> {
        self.listener.local_addr()
    }
}
impl ServiceSocket {
    fn check_open(&mut self, context: &mut Context<'_>) -> std::io::Result<()> {
        if self.cancelled.as_mut().poll(context).is_ready() {
            Err(std::io::ErrorKind::ConnectionAborted.into())
        } else {
            Ok(())
        }
    }
}
impl AsyncRead for ServiceSocket {
    fn poll_read(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        buffer: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        self.check_open(context)?;
        Pin::new(&mut self.socket).poll_read(context, buffer)
    }
}
impl AsyncWrite for ServiceSocket {
    fn poll_write(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        bytes: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        self.check_open(context)?;
        Pin::new(&mut self.socket).poll_write(context, bytes)
    }
    fn poll_flush(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
    ) -> Poll<std::io::Result<()>> {
        self.check_open(context)?;
        Pin::new(&mut self.socket).poll_flush(context)
    }
    fn poll_shutdown(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
    ) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.socket).poll_shutdown(context)
    }
}

impl Bridge {
    pub fn open(paths: Paths, config: ServiceConfig, packaged: bool) -> Result<Arc<Self>> {
        let relay = Arc::new(RemoteAccess::open(paths.data_home.clone())?);
        Self::open_with_host(paths, config, packaged, Weak::new(), relay)
    }
    pub(crate) fn open_with_host(
        paths: Paths,
        config: ServiceConfig,
        packaged: bool,
        host: Weak<Host>,
        relay: Arc<RemoteAccess>,
    ) -> Result<Arc<Self>> {
        crate::legacy_provider::restore(&paths, config.port)?;
        let history = Arc::new(History::new(paths.codex_home.clone()));
        let session = Session::new(paths.clone());
        let desktop = Desktop::with_session(paths.clone(), history.clone(), session.clone());
        let goals = Goals::with_session(session.clone());
        let auth = Auth::open(paths.data_home.clone())?;
        let notifications = Notifications::open(paths.data_home.clone())?;
        let updates = Updates::new(paths.data_home.clone(), packaged)?;
        let images = Images {
            directory: paths.data_home.join("images"),
        };
        let (rotations, _) = broadcast::channel(8);
        let operations = Operations::open(&paths.data_home)?;
        let work = TaskTracker::new();
        let abort_work = CancellationToken::new();
        let delivery = Delivery::new(
            operations,
            session.clone(),
            work.clone(),
            abort_work.clone(),
        );
        let submissions = Submissions::new(
            delivery.clone(),
            session.clone(),
            desktop.clone(),
            images.clone(),
        );
        Ok(Arc::new(Self {
            paths,
            config,
            desktop,
            history,
            goals,
            session,
            notifications,
            updates,
            auth: Mutex::new(auth),
            relay,
            host,
            images,
            usage: Mutex::new(None),
            submissions,
            delivery,
            workbench_delivery: std::sync::Mutex::new(None),
            closing: AtomicBool::new(false),
            streams: CancellationToken::new(),
            rotations,
            work,
            abort_work,
        }))
    }
    // 工作台单独持有一份账本。只在首次使用时打开，等待桌面回执期间不持有初始化锁。
    pub(crate) fn workbench_delivery(&self) -> Result<Arc<Delivery>> {
        let mut slot = self.workbench_delivery.lock().unwrap();
        if let Some(delivery) = slot.as_ref() {
            return Ok(delivery.clone());
        }
        let delivery = Delivery::new(
            Operations::open(&self.paths.data_home.join("workbench-operations"))?,
            self.session.clone(),
            self.work.clone(),
            self.abort_work.clone(),
        );
        *slot = Some(delivery.clone());
        Ok(delivery)
    }

    pub async fn start(self: &Arc<Self>) -> Result<Server> {
        let listener = Self::bind_listener(&self.config).await?;
        self.start_on(listener)
    }
    pub(crate) async fn bind_listener(config: &ServiceConfig) -> Result<tokio::net::TcpListener> {
        let address = SocketAddr::new(
            config
                .bind
                .parse()
                .map_err(|_| BridgeError::invalid("服务监听地址无效。"))?,
            config.port,
        );
        tokio::net::TcpListener::bind(address)
            .await
            .map_err(|error| {
                if error.kind() == std::io::ErrorKind::AddrInUse {
                    BridgeError::unavailable(format!(
                        "{} 端口已被占用，请先关闭旧版连接服务，再点击启动。",
                        config.port
                    ))
                } else {
                    error.into()
                }
            })
    }
    pub(crate) fn start_on(self: &Arc<Self>, listener: tokio::net::TcpListener) -> Result<Server> {
        let address = listener.local_addr()?;
        let listener = ServiceListener {
            listener,
            cancel: self.abort_work.clone(),
        };
        let router = Router::new()
            .fallback(handle)
            .layer(CompressionLayer::new().gzip(true))
            .with_state(self.clone());
        let shutdown = CancellationToken::new();
        let token = shutdown.clone();
        let task = tokio::spawn(async move {
            axum::serve(listener, router.into_make_service())
                .with_graceful_shutdown(token.cancelled_owned())
                .await?;
            Ok(())
        });
        let this = self.clone();
        self.spawn_work(async move {
            this.poll_notifications().await;
        });
        self.spawn_work(self.relay.clone().run(self.clone(), self.streams.clone()));
        let this = self.clone();
        self.spawn_work(async move {
            loop {
                if this.streams.is_cancelled() { break; }
                let _ = this.desktop.probe().await;
                tokio::select! { _ = this.streams.cancelled() => break, _ = tokio::time::sleep(Duration::from_secs(5)) => {} }
            }
        });
        Ok(Server {
            address,
            app: self.clone(),
            shutdown,
            task,
        })
    }
    fn spawn_work<F>(self: &Arc<Self>, future: F) -> tokio::task::JoinHandle<Option<F::Output>>
    where
        F: std::future::Future + Send + 'static,
        F::Output: Send + 'static,
    {
        let cancel = self.abort_work.clone();
        self.work.spawn(async move {
            tokio::select! { _ = cancel.cancelled() => None, result = future => Some(result) }
        })
    }
    pub async fn pairing(&self) -> Value {
        json!({"accessKey":self.auth.lock().await.key(),"urls":crate::auth::network_urls(self.config.port),"publicUrl":self.config.public_url})
    }
    pub async fn native_workspace_session(&self, cookie: Option<String>) -> Result<Option<String>> {
        self.auth.lock().await.native_session(cookie)
    }
    pub async fn rotate_local(&self) -> Result<String> {
        let key = self.auth.lock().await.rotate_local()?;
        self.notifications.clear_lan().await?;
        let _ = self.rotations.send(());
        Ok(key)
    }
    pub async fn usage(&self) -> Result<Arc<Usage>> {
        let mut service = self.usage.lock().await;
        if service.is_none() {
            let home = self.paths.codex_home.clone();
            let directory = self.paths.data_home.clone();
            *service = Some(
                tokio::task::spawn_blocking(move || Usage::open(home, directory))
                    .await
                    .map_err(|error| BridgeError::unavailable(error.to_string()))??,
            );
        }
        Ok(service.as_ref().unwrap().clone())
    }
    async fn poll_notifications(self: Arc<Self>) {
        let mut since = None;
        let mut interval = tokio::time::interval(Duration::from_secs(2));
        loop {
            tokio::select! {_=self.streams.cancelled()=>break,_=interval.tick()=>{
                if !self.notifications.has_subscriptions().await{since=None;continue;}
                let baseline=since.is_none();
                let time=*since.get_or_insert_with(||chrono::Utc::now().timestamp());
                match self.history.notification_turns(time){Ok(turns)=>{if baseline {self.notifications.baseline(&turns).await;} else {self.notifications.observe_history(&turns).await;}},Err(error)=>tracing::warn!("无法读取通知状态：{}",error)}
            }}
        }
    }
    async fn route(
        self: &Arc<Self>,
        request: Request<Body>,
        phone: Option<RelayPhone>,
    ) -> Result<Response<Body>> {
        let method = request.method().clone();
        let headers = request.headers().clone();
        let uri = request.uri().clone();
        let raw_path = uri.path();
        let query: HashMap<String, String> =
            url::form_urlencoded::parse(uri.query().unwrap_or("").as_bytes())
                .into_owned()
                .collect();
        if !raw_path.starts_with("/api/") {
            return self.static_file(&method, &headers, raw_path).await;
        }
        check_origin(&headers).map_err(BridgeError::before_send)?;
        let parts = raw_path
            .trim_start_matches('/')
            .split('/')
            .map(|part| {
                percent_encoding::percent_decode_str(part)
                    .decode_utf8()
                    .map(|s| s.into_owned())
                    .map_err(|_| BridgeError::invalid("请求地址无效。"))
            })
            .collect::<Result<Vec<_>>>()?;
        let route = parts.get(1).map(String::as_str).unwrap_or("");
        if route == "health" && method == Method::GET {
            return Ok(json_response(
                200,
                json!({"service":"codex-mobile","backend":"rust","version":env!("CARGO_PKG_VERSION"),"pid":std::process::id()}),
            ));
        }
        if route == "pairing" {
            return Err(BridgeError::new(
                410,
                "连接信息与密钥管理已移到 Codex Mobile 桌面程序。",
            ));
        }
        if route == "login" && method == Method::POST {
            if phone.is_some() {
                return Err(not_allowed());
            }
            let input = body(request).await?;
            let token = self
                .auth
                .lock()
                .await
                .login(input["accessKey"].as_str().unwrap_or(""))?;
            let cookie = format!(
                "cm_session={token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800{}",
                if header(&headers, "origin").starts_with("https://") {
                    "; Secure"
                } else {
                    ""
                }
            );
            let mut response = json_response(200, json!({"ok":true}));
            response
                .headers_mut()
                .insert("set-cookie", cookie.parse().unwrap());
            return Ok(response);
        }
        let (owner, expires) = match &phone {
            Some(phone) => (phone.owner().to_owned(), i64::MAX),
            None => self
                .auth
                .lock()
                .await
                .session(&headers)
                .map_err(BridgeError::before_send)?,
        };
        let operation_owner = match &phone {
            Some(phone) => phone.owner().to_owned(),
            None => format!("local:{}", crate::digest(self.auth.lock().await.key())),
        };
        if route == "workbench" && parts.len() == 3 && parts[2] == "summary" {
            if method != Method::GET {
                return Err(not_allowed());
            }
            return Ok(json_response(
                200,
                json!({"groups":self.workbench_summaries()?, "supportsTaskActions":true}),
            ));
        }
        if route == "workbench" && parts.len() == 3 && parts[2] == "task" {
            let task = match method {
                Method::GET => {
                    let thread = query
                        .get("threadId")
                        .ok_or_else(|| BridgeError::invalid("请选择主对话。"))?;
                    let task_id = query
                        .get("taskId")
                        .ok_or_else(|| BridgeError::invalid("请选择任务。"))?;
                    self.read_workbench_task(thread, task_id).await?
                }
                Method::POST => self.change_workbench_task(body(request).await?).await?,
                _ => return Err(not_allowed()),
            };
            return Ok(json_response(200, task));
        }
        if route == "workbench" && parts.len() == 2 {
            let group = match method {
                Method::GET => {
                    let id = query
                        .get("threadId")
                        .filter(|id| !id.trim().is_empty())
                        .ok_or_else(|| BridgeError::invalid("请选择主对话。"))?;
                    self.workbench_group(id)?
                }
                Method::POST => Some(self.change_workbench(body(request).await?).await?),
                _ => return Err(not_allowed()),
            };
            return Ok(json_response(200, json!({"group":group})));
        }
        if route == "operations" {
            if method == Method::GET {
                let mut result =
                    json!({"operations":self.delivery.operations.pending(&operation_owner)?});
                if let Some(ids) = query.get("ids") {
                    let ids: Vec<String> = ids.split(',').map(str::to_owned).collect();
                    if ids.len() > 100
                        || ids
                            .iter()
                            .any(|id| !crate::submissions::valid_request_id(id))
                    {
                        return Err(BridgeError::invalid("操作编号无效，单次最多查询 100 个。"));
                    }
                    result["results"] =
                        json!(self.delivery.operations.lookup(&operation_owner, &ids)?);
                }
                return Ok(json_response(200, result));
            }
            if method == Method::POST && parts.len() == 3 {
                if body(request).await?["confirm"] != "close-unknown" {
                    return Err(BridgeError::invalid(
                        "请明确确认结束等待；此操作不会重新发送。",
                    ));
                }
                self.delivery
                    .operations
                    .close_unknown(&operation_owner, &parts[2])?;
                return Ok(json_response(200, json!({"closed":true})));
            }
            return Err(not_allowed());
        }
        if route == "session" && method == Method::GET {
            if query.get("ping").is_some_and(|value| value == "1") {
                return Ok(
                    (StatusCode::NO_CONTENT, [("cache-control", "no-store")]).into_response()
                );
            }
            return Ok(json_response(
                200,
                json!({"defaultThreadId":self.history.default_thread_id()?,"capabilities":self.session.capabilities()}),
            ));
        }
        if method != Method::GET
            && method != Method::HEAD
            && route == "threads"
            && header(&headers, "x-codex-mobile-contract") != "2"
        {
            return Err(
                BridgeError::new(426, "连接协议已更新，请保留草稿后刷新页面。").before_send(),
            );
        }
        if route == "logout" && method == Method::POST {
            if phone.is_some() {
                return Err(not_allowed());
            }
            self.notifications.remove_for_owner(&owner, None).await?;
            self.auth.lock().await.logout(&owner)?;
            let mut response = json_response(200, json!({"ok":true}));
            response.headers_mut().insert(
                "set-cookie",
                "cm_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0"
                    .parse()
                    .unwrap(),
            );
            return Ok(response);
        }
        if route == "goal-service" {
            if method != Method::GET {
                return Err(not_allowed());
            }
            self.goals.connect().await?;
            return Ok(json_response(200, json!({"ready":true})));
        }
        if route == "update-settings" {
            if method != Method::GET {
                return Err(not_allowed());
            }
            let mut settings = self.updates.status();
            settings["appServer"] = self.session.status();
            if let Some(host) = self.host.upgrade() {
                settings["update"] = host.mobile_update_status().await;
            }
            return Ok(json_response(200, settings));
        }
        if route == "update" && parts.len() == 2 {
            if method != Method::POST {
                return Err(not_allowed());
            }
            self.host
                .upgrade()
                .ok_or_else(|| {
                    BridgeError::invalid("当前运行方式不支持在线安装，请使用桌面安装版。")
                })?
                .request_mobile_update()?;
            return Ok(json_response(202, json!({"ok":true})));
        }
        if route == "usage" || (route == "threads" && parts.get(3).is_some_and(|s| s == "usage")) {
            if method != Method::GET {
                return Err(not_allowed());
            }
            let options = UsageQuery::parse(
                query.get("period").map(String::as_str).unwrap_or("all"),
                query.get("timeZone").map(String::as_str).unwrap_or("UTC"),
                chrono::Utc::now(),
            )?
            .on_day(query.get("date").map(String::as_str))?;
            let service = self.usage().await?;
            let list = route == "usage" && parts.get(2).is_some_and(|s| s == "threads");
            let limit = if list {
                query
                    .get("limit")
                    .map(|s| s.parse::<usize>())
                    .transpose()
                    .map_err(|_| BridgeError::invalid("每页条数无效。"))?
                    .unwrap_or(30)
            } else {
                30
            };
            let search = query.get("search").cloned().unwrap_or_default();
            let cursor = query.get("cursor").cloned();
            let thread = if route == "threads" {
                parts.get(2).cloned()
            } else {
                None
            };
            let result = tokio::task::spawn_blocking(move || {
                if list {
                    service.threads(&options, limit, &search, cursor.as_deref())
                } else {
                    service.overview(&options, thread.as_deref())
                }
            })
            .await
            .map_err(|error| BridgeError::unavailable(error.to_string()))??;
            return Ok(json_response(200, result));
        }
        if route == "images" && parts.len() == 2 && method == Method::POST {
            let bytes = to_bytes(request.into_body(), MAX_IMAGE_BYTES)
                .await
                .map_err(|_| BridgeError::new(413, "每张图片不能超过 20 MB。"))?;
            return Ok(json_response(
                201,
                self.images.save(&bytes, header(&headers, "x-file-name"))?,
            ));
        }
        if route == "images" && parts.len() == 3 && method == Method::GET {
            let image = self.images.read(&parts[2])?;
            return file_response(
                Path::new(image["path"].as_str().unwrap()),
                image["type"].as_str().unwrap_or("application/octet-stream"),
                false,
                "private, no-store",
                None,
            )
            .await;
        }
        if route == "notifications" {
            let operation = parts.get(2).map(String::as_str).unwrap_or("");
            if operation == "key" && method == Method::GET {
                return Ok(json_response(
                    200,
                    json!({"publicKey":self.notifications.public_key()}),
                ));
            }
            if method != Method::POST {
                return Err(not_allowed());
            }
            let input = body(request).await?;
            let result = match operation {
                "status" => {
                    self.notifications
                        .status(&input["subscription"], &owner, expires)
                        .await?
                }
                "subscribe" => {
                    self.notifications
                        .add(
                            &input["subscription"],
                            &owner,
                            expires,
                            if headers.contains_key("origin") {
                                header(&headers, "origin")
                            } else {
                                &self.config.public_url
                            },
                        )
                        .await?
                }
                "unsubscribe" | "test" => {
                    let endpoint = input["endpoint"]
                        .as_str()
                        .ok_or_else(|| BridgeError::invalid("没有找到浏览器订阅。"))?;
                    if operation == "unsubscribe" {
                        self.notifications
                            .remove_for_owner(&owner, Some(endpoint))
                            .await?
                    } else {
                        self.notifications.test(endpoint, &owner).await?;
                        json!({"ok":true})
                    }
                }
                _ => return Err(BridgeError::new(404, "找不到这个接口。")),
            };
            return Ok(json_response(200, result));
        }
        if route == "events" && method == Method::GET {
            if query.get("scope").map(String::as_str) == Some("thread") {
                let id = query
                    .get("threadId")
                    .filter(|id| !id.is_empty())
                    .ok_or_else(|| BridgeError::invalid("请选择要订阅的聊天。"))?;
                self.desktop.metadata(id).await?;
                return self
                    .events(
                        id,
                        TextAppends::Compact,
                        Some(
                            request
                                .headers()
                                .get("last-event-id")
                                .and_then(|value| value.to_str().ok())
                                .map(str::to_owned)
                                .or_else(|| query.get("checkpoint").cloned())
                                .unwrap_or_default(),
                        ),
                        query.get("items").is_some_and(|value| value == "1"),
                        query.get("parts").is_some_and(|value| value == "1"),
                    )
                    .await;
            }
            if query.get("scope").map(String::as_str) != Some("catalog") {
                return Err(BridgeError::invalid("订阅范围无效。"));
            }
            if !self.session.catalog_events_supported() {
                return Err(BridgeError::new(409, "当前官方连接尚未提供目录事件。"));
            }
            let window = if query
                .get("window")
                .is_some_and(|value| value == "1" || value == "recent")
            {
                let limit = query
                    .get("limit")
                    .and_then(|value| value.parse::<usize>().ok())
                    .unwrap_or(30);
                if !(1..=10_000).contains(&limit) {
                    return Err(BridgeError::invalid("目录窗口大小无效。"));
                }
                crate::catalog::CatalogWindow {
                    recent: query.get("window").is_some_and(|value| value == "recent"),
                    project_id: if query.get("unassigned").is_some_and(|value| value == "true") {
                        Some(String::new())
                    } else {
                        query.get("projectId").filter(|id| !id.is_empty()).cloned()
                    },
                    query: query
                        .get("query")
                        .map(|value| value.trim().chars().take(200).collect())
                        .unwrap_or_default(),
                    archived: query.get("archived").is_some_and(|value| value == "true"),
                    cursor: query.get("cursor").cloned(),
                    limit,
                }
            } else {
                crate::catalog::CatalogWindow::default()
            };
            return self
                .catalog_events(
                    query.get("epoch").cloned(),
                    query.get("revision").and_then(|value| value.parse().ok()),
                    query.get("parts").is_some_and(|value| value == "1"),
                    window,
                )
                .await;
        }
        if route == "projects" && method == Method::GET {
            return Ok(json_response(
                200,
                if let Some(source) = query.get("threadId").filter(|id| !id.is_empty()) {
                    json!({"projects":self.desktop.scoped_projects(source).await?})
                } else if self.session.catalog_supported() {
                    json!({"projects":self.desktop.projects().await?})
                } else {
                    json!({"projects":self.history.projects()?,"historyOnly":true,"capabilities":self.session.capabilities()})
                },
            ));
        }
        if route == "model-options" && method == Method::GET {
            self.session.require("modelSelection")?;
            let thread = query.get("threadId").map(String::as_str);
            let preview = query.get("preview").is_some_and(|value| value == "1");
            if let Some(id) = thread {
                if id.trim().is_empty() {
                    return Err(BridgeError::invalid("请选择聊天。"));
                }
                self.desktop.authorize(id).await?;
            }
            let mut options = if thread.is_none() {
                self.history.composer_preview().unwrap_or_else(|| json!({}))
            } else {
                json!({})
            };
            if !preview {
                let efforts = self.session.model_efforts().unwrap_or_default();
                let catalog = tokio::time::timeout(
                    Duration::from_secs(3),
                    self.session.model_catalog(thread, &efforts),
                )
                .await;
                match catalog {
                    Ok(Ok(models)) if !models.is_empty() => options["models"] = json!(models),
                    Ok(Err(error)) if thread.is_some() => return Err(error),
                    Err(_) if thread.is_some() => {
                        return Err(BridgeError::unavailable(
                            "读取当前聊天的模型目录超时，请重试。",
                        ));
                    }
                    _ => {}
                }
                options["recentModels"] =
                    json!(self.history.recent_models_for(thread).unwrap_or_default());
                options["efforts"] = json!(efforts);
            }
            return Ok(json_response(200, options));
        }
        if ["new-thread-settings", "context"].contains(&route) && method == Method::GET {
            let catalog = self.session.capabilities()["catalog"] == true;
            self.session
                .require(if route == "new-thread-settings" || catalog {
                    "catalog"
                } else {
                    "contextReferences"
                })?;
            let thread = query.get("threadId").filter(|s| !s.is_empty());
            let project = query.get("projectId").filter(|s| !s.is_empty());
            let cwd = if let Some(thread) = thread.filter(|_| route == "context") {
                self.desktop.authorize(thread).await?;
                self.desktop.metadata(thread).await?["cwd"]
                    .as_str()
                    .map(PathBuf::from)
            } else if let Some(project) = project {
                let projects = if catalog {
                    self.desktop.projects().await?
                } else {
                    let source = query
                        .get("sourceThreadId")
                        .filter(|id| !id.is_empty())
                        .ok_or_else(|| BridgeError::invalid("请先选择新建聊天的来源。"))?;
                    self.desktop.scoped_projects(source).await?
                };
                Some(PathBuf::from(
                    projects
                        .iter()
                        .find(|p| p["projectId"] == *project)
                        .and_then(|p| p["path"].as_str())
                        .filter(|s| !s.is_empty())
                        .ok_or_else(|| BridgeError::invalid("该项目不可用，请重新选择。"))?,
                ))
            } else {
                None
            };
            return Ok(json_response(
                200,
                if route == "new-thread-settings" {
                    crate::config::new_thread_defaults(&self.paths.codex_home, cwd.as_deref())?
                } else if self.session.capabilities()["contextPlugins"] != true && !catalog {
                    crate::context::references(
                        cwd.as_deref(),
                        query.get("query").map(String::as_str).unwrap_or(""),
                    )
                    .await
                } else {
                    crate::context::read(
                        &self.desktop,
                        cwd.as_deref(),
                        thread.map(String::as_str),
                        query.get("query").map(String::as_str).unwrap_or(""),
                    )
                    .await
                },
            ));
        }
        if route == "thread-catalog" && method == Method::GET {
            let search = query.get("query").map(|s| s.trim()).unwrap_or("");
            if search.encode_utf16().count() > 200 {
                return Err(BridgeError::invalid("搜索内容请控制在 200 字以内。"));
            }
            let archived = query.get("archived").is_some_and(|value| value == "true");
            let unassigned = query.get("unassigned").is_some_and(|value| value == "true");
            let project_id = if unassigned {
                Some("")
            } else {
                query
                    .get("projectId")
                    .map(String::as_str)
                    .filter(|id| !id.is_empty())
            };
            let catalog = self.session.catalog_supported();
            if archived || unassigned || !catalog {
                let mut page = self.history.navigation_catalog(
                    project_id,
                    search,
                    query.get("cursor").map(String::as_str),
                    30,
                    archived,
                )?;
                page["historyOnly"] = json!(!catalog);
                if !archived {
                    self.desktop.apply_catalog_status(&mut page).await?;
                }
                return Ok(json_response(200, page));
            }
            let project = if let Some(id) = query.get("projectId").filter(|s| !s.is_empty()) {
                Some(
                    self.desktop
                        .projects()
                        .await?
                        .into_iter()
                        .find(|p| p["projectId"] == *id)
                        .ok_or_else(|| BridgeError::new(404, "该项目已不可用，请返回项目列表。"))?,
                )
            } else {
                None
            };
            return Ok(json_response(
                200,
                crate::catalog::catalog(
                    &self.desktop,
                    project.as_ref(),
                    search,
                    query.get("cursor").map(String::as_str),
                    30,
                )
                .await?,
            ));
        }
        if route == "threads" && parts.len() == 2 {
            if method == Method::GET {
                return Ok(json_response(
                    200,
                    self.thread_list(query.get("cursor").map(String::as_str))
                        .await?,
                ));
            }
            if method != Method::POST {
                return Err(not_allowed());
            }
            self.session.require("create")?;
            let input = body(request).await.map_err(BridgeError::before_send)?;
            return Ok(json_response(
                200,
                self.submissions.create(operation_owner, input).await?,
            ));
        }
        if route != "threads" || parts.len() < 4 {
            return Err(BridgeError::new(404, "找不到这个接口。"));
        }
        let id = &parts[2];
        let operation = parts[3].as_str();
        if operation == "manage"
            && method == Method::POST
            && query.get("action").is_some_and(|action| action == "delete")
        {
            self.session.require("threadDelete")?;
            let receipt = self
                .submissions
                .delete_thread(operation_owner, id, body(request).await?)
                .await?;
            return Ok(json_response(200, receipt));
        }
        if operation == "messages" && method == Method::POST {
            self.session.require("send")?;
            let input = body(request).await.map_err(BridgeError::before_send)?;
            return Ok(json_response(
                200,
                self.submissions.send(operation_owner, id, input).await?,
            ));
        }
        let metadata = self.desktop.metadata(id).await?;
        if method != Method::GET && method != Method::HEAD {
            let capability = match operation {
                "messages" => "send",
                "queue" => "queue",
                "settings" => "settings",
                "resume" => "resume",
                "interrupt" => "interrupt",
                "interactions"
                    if self.session.capabilities()["native"] == true
                        && parts
                            .get(4)
                            .and_then(|id| serde_json::from_str::<Value>(id).ok())
                            .is_some_and(|id| id[0] == "request_user_input_async") =>
                {
                    "asyncReplies"
                }
                "interactions" => "interactions",
                "goal" => "goals",
                "open" => "desktopNavigation",
                "manage" => match query.get("action").map(String::as_str) {
                    Some("rename") => "threadRename",
                    Some("pin") => "threadPin",
                    Some("read") => "threadReadState",
                    Some("archive") => "threadArchive",
                    Some("delete") => "threadDelete",
                    _ => "unsupported",
                },
                _ => "unsupported",
            };
            self.session.require(capability)?;
            // 聊天管理在自身入口核对官方归属；恢复已归档聊天不能先尝试加载它。
            if operation != "manage" {
                self.desktop.authorize(id).await?;
            }
        }
        if operation == "interactions" && parts.len() == 5 {
            if method != Method::POST {
                return Err(not_allowed());
            }
            return Ok(json_response(
                200,
                self.submissions
                    .reply(operation_owner, id, &parts[4], body(request).await?)
                    .await?,
            ));
        }
        if operation == "goal" {
            let (method_name, changes) = match method {
                Method::GET => ("thread/goal/get", json!({})),
                Method::DELETE => ("thread/goal/clear", json!({})),
                Method::PATCH => {
                    self.submissions.require_first_turn(id)?;
                    let mut changes = body(request).await?;
                    let keys = changes.as_object().unwrap();
                    if keys.is_empty()
                        || keys
                            .keys()
                            .any(|s| !["objective", "status", "tokenBudget"].contains(&s.as_str()))
                        || changes
                            .get("objective")
                            .is_some_and(|v| v.as_str().is_none_or(|s| s.trim().is_empty()))
                        || changes
                            .get("status")
                            .is_some_and(|v| v != "active" && v != "paused")
                        || changes.get("tokenBudget").is_some_and(|v| {
                            !v.is_null()
                                && !v
                                    .as_i64()
                                    .is_some_and(|n| n > 0 && n <= 9_007_199_254_740_991)
                        })
                    {
                        return Err(BridgeError::invalid("请填写目标；预算须为正整数，或留空。"));
                    }
                    if let Some(objective) = changes["objective"].as_str() {
                        changes["objective"] = json!(objective.trim());
                    }
                    ("thread/goal/set", changes)
                }
                _ => return Err(not_allowed()),
            };
            return Ok(json_response(
                200,
                self.goals.request(id, method_name, changes).await?,
            ));
        }
        match (operation, method) {
            ("manage", Method::POST) => Ok(json_response(
                200,
                self.desktop
                    .manage_thread(
                        id,
                        query.get("action").map(String::as_str).unwrap_or(""),
                        body(request).await?,
                    )
                    .await?,
            )),
            ("history", Method::GET) => {
                let (page, from_history) = self
                    .thread_page(
                        id,
                        query.get("cursor").map(String::as_str),
                        query.get("items").is_some_and(|value| value == "1"),
                    )
                    .await?;
                let view = LiveView::default();
                let mut page = if from_history {
                    self.finish_snapshot(id, page, &view).await
                } else {
                    self.enrich(id, page, &view).await
                };
                if query.get("parts").is_some_and(|value| value == "1") {
                    crate::state::defer_snapshot(&mut page, None);
                }
                Ok(json_response(200, page))
            }
            ("events", Method::GET) => {
                let appends = match (
                    query.get("textAppends").map(String::as_str),
                    query.get("compactTextAppends").map(String::as_str),
                ) {
                    (Some("1"), Some("1")) => TextAppends::Compact,
                    (Some("1"), _) => TextAppends::WithTurnState,
                    _ => TextAppends::Disabled,
                };
                let checkpoint = query.get("resume").filter(|value| *value == "1").map(|_| {
                    request
                        .headers()
                        .get("last-event-id")
                        .and_then(|value| value.to_str().ok())
                        .map(str::to_owned)
                        .or_else(|| query.get("checkpoint").cloned())
                        .unwrap_or_default()
                });
                self.events(
                    id,
                    appends,
                    checkpoint,
                    query.get("items").is_some_and(|value| value == "1"),
                    query.get("parts").is_some_and(|value| value == "1"),
                )
                .await
            }
            ("queue", Method::GET) => Ok(json_response(200, self.desktop.queue(id).await?)),
            ("queue", Method::POST)
                if self.session.capabilities()["bridgeQueue"] == true
                    || self.desktop.has_queued_text(id).await =>
            {
                let change = QueueChange::parse(body(request).await?)?;
                let queue = self
                    .desktop
                    .update_text_queue(id, change, &self.delivery)
                    .await?;
                Ok(json_response(200, queue))
            }
            ("queue", Method::POST) => Ok(json_response(
                200,
                self.desktop
                    .update_queue(id, QueueChange::parse(body(request).await?)?)
                    .await?,
            )),
            ("settings", Method::GET) => Ok(json_response(200, self.desktop.settings(id).await?)),
            ("settings", Method::POST) => {
                let settings = body(request).await?;
                let changes = if let Some(permission) = settings.get("permissions") {
                    if !permission.as_str().is_some_and(|s| {
                        ["read-only", "workspace-write", "full-access"].contains(&s)
                    }) {
                        return Err(BridgeError::invalid("请选择有效的访问权限。"));
                    }
                    json!({"permissions":permission})
                } else {
                    let changes = crate::state::select(&settings, &["model", "effort", "mode"]);
                    if changes.as_object().unwrap().is_empty()
                        || changes
                            .get("model")
                            .is_some_and(|v| !v.as_str().is_some_and(valid_model))
                        || changes.get("effort").is_some_and(|v| {
                            !v.is_null() && !v.as_str().is_some_and(|s| EFFORTS.contains(&s))
                        })
                        || changes
                            .get("mode")
                            .is_some_and(|v| v != "default" && v != "plan")
                    {
                        return Err(BridgeError::invalid("模型、思考强度或模式无效。"));
                    }
                    changes
                };
                let mut applied = self.desktop.update_settings(id, changes).await?;
                applied["applied"] = json!(true);
                Ok(json_response(200, applied))
            }
            ("interrupt", Method::POST) => {
                let input = body(request).await?;
                let turn = input["turnId"]
                    .as_str()
                    .filter(|s| !s.is_empty() && s.len() <= 100)
                    .ok_or_else(|| BridgeError::invalid("没有正在执行的任务。"))?;
                Ok(json_response(200, self.desktop.interrupt(id, turn).await?))
            }
            ("resume", Method::POST) => {
                let input = body(request).await?;
                crate::submissions::check_legacy_destination(&input)?;
                let turn = input["turnId"]
                    .as_str()
                    .filter(|id| !id.is_empty() && id.len() <= 100)
                    .ok_or_else(|| BridgeError::invalid("需要明确要继续的轮次。"))?;
                Ok(json_response(
                    200,
                    self.submissions.resume(operation_owner, id, turn).await?,
                ))
            }
            ("open", Method::POST) => {
                let result = self
                    .desktop
                    .tools_call(
                        "navigate_to_codex_page",
                        json!({"threadId":id}),
                        Some(id),
                        None,
                    )
                    .await?;
                if result["navigated"] != true {
                    return Err(BridgeError::unavailable(
                        "官方桌面尚未确认打开此对话，请在电脑核对。",
                    ));
                }
                Ok(json_response(200, json!({"ok":true})))
            }
            ("hooks", Method::GET) => Ok(json_response(
                200,
                crate::context::hooks(
                    &self.paths.codex_home,
                    metadata["cwd"].as_str().map(Path::new),
                ),
            )),
            ("item", Method::GET) => {
                let item_id = query.get("itemId").map(String::as_str).unwrap_or("");
                let version = query.get("version").map(String::as_str);
                let item = if let Some(item) = self.desktop.live_item(id, item_id).await {
                    item
                } else if let Some(item) = self.history.item(id, item_id)? {
                    item
                } else {
                    self.desktop
                        .poll_body(id, item_id)
                        .await
                        .ok_or_else(|| BridgeError::new(404, "该输出还未保存，请稍后重试。"))?
                };
                let item = crate::state::item_at_version(item, version)?;
                let mut body = Value::Object(serde_json::Map::new());
                body["item"] = item;
                Ok(json_response(200, body))
            }
            ("attachment", Method::GET | Method::HEAD) => {
                let item_id = query.get("itemId").map(String::as_str).unwrap_or("");
                let item = if let Some(message_id) = query.get("queueMessageId") {
                    // 仅允许当前聊天的官方队列实际引用的图片，沿用原附件校验与响应。
                    let queue = self.desktop.queue(id).await?;
                    queue["messages"].as_array().into_iter().flatten()
                        .find(|message| message["id"].as_str() == Some(message_id.as_str()))
                        .map(|message| json!({"input":message["images"].as_array().into_iter().flatten()
                            .map(|path|json!({"type":"localImage","path":path})).collect::<Vec<_>>()}))
                } else {
                    match self.desktop.live_item(id, item_id).await {
                        Some(item) => Some(item),
                        None => self.history.item(id, item_id)?,
                    }
                }
                .ok_or_else(|| BridgeError::new(403, "聊天中没有引用这个附件。"))?;
                let path = query.get("path").map(String::as_str).unwrap_or("");
                if query.get("preview").is_some_and(|value| value == "file") {
                    return crate::preview::response(
                        &self.paths.codex_home,
                        &metadata,
                        id,
                        &item,
                        path,
                        request,
                    )
                    .await;
                }
                if !crate::images::attachment_paths(&item, &self.images.directory)
                    .iter()
                    .any(|p| p == path)
                {
                    return Err(BridgeError::new(403, "聊天中没有引用这个附件。"));
                }
                crate::preview::check_attachment_type(Path::new(path))?;
                let mime = mime_guess::from_path(path)
                    .first_or_octet_stream()
                    .to_string();
                let image = mime.starts_with("image/") && !mime.contains("svg");
                file_response(
                    Path::new(path),
                    if image {
                        &mime
                    } else {
                        "application/octet-stream"
                    },
                    request.method() == Method::HEAD,
                    "private, no-store",
                    (!image).then_some(
                        Path::new(path)
                            .file_name()
                            .unwrap_or_default()
                            .to_string_lossy()
                            .as_ref(),
                    ),
                )
                .await
            }

            _ => Err(not_allowed()),
        }
    }
    async fn thread_list(self: &Arc<Self>, cursor: Option<&str>) -> Result<Value> {
        if !self.session.catalog_supported() {
            let mut page = self.history.thread_list(cursor)?;
            page["historyOnly"] = json!(true);
            self.desktop.apply_catalog_status(&mut page).await?;
            return Ok(page);
        }
        let result = crate::catalog::thread_list(&self.desktop, cursor).await?;
        Ok(result)
    }
    async fn catalog_events(
        self: &Arc<Self>,
        epoch: Option<String>,
        revision: Option<u64>,
        parts: bool,
        window: crate::catalog::CatalogWindow,
    ) -> Result<Response<Body>> {
        let mut catalog = self.desktop.subscribe_catalog(window)?;
        let (sender, receiver) = mpsc::channel::<std::result::Result<ViewEvent, Infallible>>(1);
        let this = self.clone();
        let mut rotations = self.rotations.subscribe();
        self.spawn_work(async move {
            let mut baseline = epoch.zip(revision);
            let mut heartbeat = tokio::time::interval(Duration::from_secs(15));
            heartbeat.tick().await;
            loop {
                let view = catalog.borrow_and_update().clone();
                if let Some(error) = view.error {
                    if sender.send(Ok(event("scope-error", &json!({"scope":"catalog","message":error})))).await.is_err() { break; }
                    break;
                } else if let Some(data) = view.data {
                    let same = baseline.as_ref().is_some_and(|(epoch, revision)| *epoch == view.epoch && *revision == view.revision);
                    let update = ViewEvent::catalog(&view.epoch, view.revision, (!same).then_some(data.as_ref()));
                    drop(data);
                    if sender.send(Ok(update)).await.is_err() { break; }
                    baseline = Some((view.epoch, view.revision));
                }
                loop {
                    tokio::select! {
                        _ = this.streams.cancelled() => return,
                        _ = rotations.recv() => return,
                        _ = sender.closed() => return,
                        changed = catalog.changed() => { if changed.is_err() { return; } break; },
                        _ = heartbeat.tick() => {
                            if sender.send(Ok(event("heartbeat", &json!({})))).await.is_err() { return; }
                        },
                    }
                }
            }
        });
        let mut response = event_response(receiver, parts);
        response
            .headers_mut()
            .insert("cache-control", "no-cache, no-transform".parse().unwrap());
        response
            .headers_mut()
            .insert("x-accel-buffering", "no".parse().unwrap());
        Ok(response)
    }
    async fn enrich(&self, id: &str, mut snapshot: Value, view: &LiveView) -> Value {
        if let Ok(metadata) = self.history.metadata(id, false) {
            for field in ["archived", "pinnedIndex", "isUnread", "threadSource"] {
                snapshot["thread"][field] = metadata[field].clone();
            }
        }
        self.finish_snapshot(id, snapshot, view).await
    }
    async fn finish_snapshot(&self, id: &str, mut snapshot: Value, view: &LiveView) -> Value {
        snapshot["capabilities"] = self.session.capabilities();
        if snapshot["syncMode"] == "desktop-poll" {
            for capability in [
                "interrupt",
                "interactions",
                "settings",
                "goals",
                "contextBrowser",
                "images",
            ] {
                snapshot["capabilities"][capability] = json!(false);
            }
            snapshot["capabilities"]["queue"] =
                json!(snapshot["capabilities"]["bridgeQueue"] == true);
        }
        if view.has_queued_text() && snapshot["capabilities"]["bridgeQueue"] != true {
            // 换到共享连接后只允许清理旧电脑上的代排，不能把消息改投给新实例。
            snapshot["capabilities"]["bridgeQueue"] = json!(true);
            snapshot["capabilities"]["queue"] = json!(true);
            for name in ["queueStart", "queueEdit", "queueReorder"] {
                snapshot["capabilities"][name] = json!(false);
            }
        }
        crate::interactions::apply_reply_status(&self.delivery.operations, id, &mut snapshot);
        self.submissions.observe_creation(id, &mut snapshot).await;
        if snapshot["connection"] != "live" {
            snapshot["capabilities"]["send"] = json!(false);
        }
        if snapshot["capabilities"]["send"] != true {
            snapshot["capabilities"]["queue"] = json!(false);
            snapshot["capabilities"]["bridgeQueue"] = json!(false);
        }
        if snapshot["connection"] == "live" && snapshot["syncMode"] != "desktop-poll" {
            snapshot["thread"]
                .as_object_mut()
                .map(|thread| thread.shift_remove("projectId"));
        }
        if let Some(project) = self.desktop.project_assignment(id).await {
            snapshot["thread"]["projectId"] = project;
        }
        snapshot["queue"] = json!(view.queue);
        snapshot["queueError"] = json!(view.queue_error);
        snapshot["syncError"] = json!(view.error);
        self.goals
            .apply_to_thread(id, &mut snapshot["thread"])
            .await;
        summarize_snapshot(snapshot)
    }
    async fn thread_page(
        self: &Arc<Self>,
        id: &str,
        cursor: Option<&str>,
        item_window: bool,
    ) -> Result<(Value, bool)> {
        let page = if item_window {
            let position = cursor.map(crate::history::decode_cursor).transpose()?;
            if let Some(position) = &position {
                if let Some(page) = self.desktop.live_page_before(id, position).await? {
                    return Ok((page, false));
                }
            }
            self.history.item_page_before(id, position.as_ref(), None)
        } else {
            self.history.page(id, cursor, 5)
        };
        match page {
            Ok(page) => Ok((page, true)),
            Err(error) if error.status == 404 && cursor.is_none() => {
                let mut snapshot = self.desktop.snapshot(id).await?;
                snapshot["nextCursor"] = Value::Null;
                Ok((
                    if item_window {
                        ItemWindow::default().snapshot(snapshot, None)
                    } else {
                        snapshot
                    },
                    false,
                ))
            }
            Err(error) => Err(error),
        }
    }
    fn stream_window(
        &self,
        window: &mut ItemWindow,
        snapshot: Value,
        previous: Option<&Value>,
    ) -> Value {
        fn boundary(turn: &Value) -> (&Value, &Value, &Value, usize) {
            (
                &turn["id"],
                &turn["status"],
                &turn["items"][0]["id"],
                turn["items"].as_array().unwrap().len(),
            )
        }
        let mut snapshot = window.snapshot(snapshot, previous);
        // 纯正文增量不读库。新条目或轮次状态变化时，检查首屏之后才落库的摘要。
        let current = snapshot["turns"].as_array().into_iter().flatten();
        let old = previous
            .into_iter()
            .flat_map(|view| view["turns"].as_array().into_iter().flatten());
        if previous.is_some_and(|view| view["connection"] == snapshot["connection"])
            && current.map(boundary).eq(old.map(boundary))
        {
            return snapshot;
        }
        let Ok(prefixes) = self
            .history
            .window_history_cursor(&mut snapshot, crate::history::WindowSource::Stream(window))
        else {
            return snapshot;
        };
        if prefixes.is_empty() {
            return snapshot;
        }
        window.prepend_saved(snapshot, prefixes, previous)
    }
    async fn events(
        self: &Arc<Self>,
        id: &str,
        appends: TextAppends,
        checkpoint: Option<String>,
        item_window: bool,
        parts: bool,
    ) -> Result<Response<Body>> {
        let capabilities = self.session.capabilities();
        let native = capabilities["native"] == true;
        let mut subscription =
            (capabilities["readLive"] == true).then(|| self.desktop.subscribe(id));
        let existing = subscription
            .as_mut()
            .map(|live| live.borrow_and_update().clone());
        let mut resumed = None;
        if let Some(view) = existing.as_ref().filter(|view| view.error.is_none()) {
            if let Some(snapshot) = view
                .snapshot
                .as_ref()
                .filter(|snapshot| snapshot["connection"] == "live")
            {
                let version = format!("{}:{}:", view.epoch, view.revision);
                if checkpoint
                    .as_ref()
                    .is_some_and(|checkpoint| checkpoint.starts_with(&version))
                {
                    // 同版本只核对授权、队列及元数据，不克隆、摘要或读取正文历史。
                    let mut metadata = snapshot_metadata(snapshot);
                    if item_window {
                        metadata["itemWindow"] = json!(true);
                    }
                    metadata = self.enrich(id, metadata, view).await;
                    let context = checkpoint_context(&metadata);
                    let current = format!("{version}{context}");
                    if checkpoint.as_deref() == Some(current.as_str()) {
                        resumed = Some((metadata, context));
                    }
                }
            }
        }
        let (resumed, resumed_context) = resumed.unzip();
        let needs_baseline = resumed.is_some();
        let history = if native || needs_baseline {
            Value::Null
        } else {
            let (mut page, _) = self.thread_page(id, None, item_window).await?;
            if page.get("connection").is_none() {
                page["connection"] = json!("history");
            }
            page
        };
        if capabilities["readLive"] != true {
            let view = LiveView::default();
            // 刚取的历史页已含本次元数据。历史缺失时回退的桌面快照仍需刷新。
            let mut initial = if history["connection"] == "history" {
                self.finish_snapshot(id, history, &view).await
            } else {
                self.enrich(id, history, &view).await
            };
            if parts {
                crate::state::defer_snapshot(&mut initial, None);
            }
            let (sender, receiver) = mpsc::channel::<std::result::Result<ViewEvent, Infallible>>(4);
            sender.send(Ok(event("snapshot", &initial))).await.unwrap();
            let this = self.clone();
            let thread = id.to_string();
            let mut rotations = self.rotations.subscribe();
            self.spawn_work(async move {
                let mut previous = initial;
                let mut refresh = tokio::time::interval(Duration::from_secs(5));
                refresh.tick().await;
                loop {
                    tokio::select! {
                        _ = this.streams.cancelled() => break,
                        _ = sender.closed() => break,
                        _ = rotations.recv() => break,
                        _ = refresh.tick() => {
                            // 连接恢复后由现有 SSE 重连进入实时订阅，避免永久停在历史模式。
                            if this.session.capabilities()["readLive"] == true { break; }
                            match if item_window { this.history.item_page(&thread, None) } else { this.history.page(&thread, None, 5) } {
                                Ok(page) => {
                                    let mut snapshot = this.finish_snapshot(&thread, page, &view).await;
                                    snapshot["connection"] = json!("history");
                                    if parts { crate::state::defer_snapshot(&mut snapshot, Some(&previous)); }
                                    if let Ok(files) = this.history.changed_files(&thread) { snapshot["changedFileCount"] = json!(files.len()); }
                                    if snapshot != previous {
                                        if sender.send(Ok(event("snapshot", &snapshot))).await.is_err() { break; }
                                        previous = snapshot;
                                    }
                                }
                                Err(error) => {
                                    let _ = sender.send(Ok(event("desktop-error", &json!({"message":error.message})))).await;
                                    break;
                                }
                            }
                            if sender.send(Ok(event("heartbeat", &json!({})))).await.is_err() { break; }
                        }
                    }
                }
            });
            return Ok(event_response(receiver, parts));
        }
        let mut live = subscription.take().unwrap();
        let view = if needs_baseline {
            existing.unwrap()
        } else if native {
            // 同一聊天的订阅共用已校验归属的首帧。
            tokio::select! {
                _ = self.streams.cancelled() => return Err(BridgeError::unavailable("手机服务正在停止。")),
                ready = live.wait_for(|view| view.snapshot.is_some() || view.error.is_some()) => {
                    ready.map_err(|_| BridgeError::unavailable("聊天连接已关闭。"))?.clone()
                }
            }
        } else {
            live.borrow_and_update().clone()
        };
        // 原生首帧已由同一订阅校验归属，保留共享快照作为降级来源。
        let history = match &view.snapshot {
            Some(snapshot) if native && !needs_baseline => Arc::clone(snapshot),
            None if native && !needs_baseline => {
                let (mut page, _) = self.thread_page(id, None, item_window).await?;
                page["connection"] = json!("history");
                Arc::new(page)
            }
            _ => Arc::new(history),
        };
        let mut initial = match (resumed, &view.snapshot) {
            (Some(metadata), _) => metadata,
            (None, Some(snapshot)) if !native => {
                // 先按 ID 合并引用，实时轮覆盖同 ID 历史轮，最后只复制一次入选内容。
                let mut turns = IndexMap::new();
                for turn in history["turns"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .chain(snapshot["turns"].as_array().into_iter().flatten())
                {
                    if let Some(id) = turn["id"].as_str() {
                        turns.insert(id, turn);
                    }
                }
                let mut merged = snapshot_metadata(snapshot);
                merged["turns"] = Value::Array(turns.into_values().cloned().collect());
                merged["nextCursor"] = history["nextCursor"].clone();
                merged
            }
            _ => history.as_ref().clone(),
        };
        if !needs_baseline {
            initial = self.enrich(id, initial, &view).await;
        }
        // 统计已落库的全部改动，再纳入实时窗口中尚未落库的成功记录。
        let mut changed_files = if needs_baseline {
            None
        } else {
            self.history.changed_files(id).ok()
        };
        if let Some(files) = &mut changed_files {
            for turn in initial["turns"].as_array().into_iter().flatten() {
                for item in turn["items"].as_array().into_iter().flatten() {
                    record_file_change(files, item);
                }
            }
            initial["changedFileCount"] = json!(files.len());
        }
        let mut window = ItemWindow::default();
        if item_window && !needs_baseline {
            initial = self.stream_window(&mut window, initial, None);
        }
        if parts {
            crate::state::defer_snapshot(&mut initial, None);
        }
        let (sender, receiver) = mpsc::channel::<std::result::Result<ViewEvent, Infallible>>(4);
        let resumable = checkpoint.is_some();
        let context = resumed_context.unwrap_or_else(|| checkpoint_context(&initial));
        if resumable
            && view.snapshot.is_some()
            && view.error.is_none()
            && initial["connection"] == "live"
        {
            initial["checkpoint"] = json!(format!("{}:{}:{context}", view.epoch, view.revision));
        }
        if checkpoint.as_deref() == initial["checkpoint"].as_str() && resumable {
            sender
                .send(Ok(event(
                    "ready",
                    &crate::state::select(&initial, &["connection", "syncError", "checkpoint"]),
                )))
                .await
                .unwrap();
        } else {
            sender.send(Ok(event("snapshot", &initial))).await.unwrap();
        }
        if let Some(error) = &view.error {
            sender
                .send(Ok(event("desktop-error", &json!({"message":error}))))
                .await
                .unwrap();
        }
        let this = self.clone();
        let thread = id.to_string();
        let follow_goals = self.goals.follow_thread(thread.clone());
        let goal_lifetime = self.streams.child_token();
        let release_goals = goal_lifetime.clone().drop_guard();
        self.spawn_work(async move {
            tokio::select! {
                biased;
                _ = goal_lifetime.cancelled() => {},
                _ = follow_goals => {},
            }
        });
        let mut changes = self.goals.changes.subscribe();
        let mut rotations = self.rotations.subscribe();
        self.spawn_work(async move{
            let mut needs_baseline = needs_baseline;
            let mut checkpoint_context = context;
            let epoch = view.epoch.clone();
            let mut previous_owner = view.owner;
            let mut previous = Arc::new(initial);
            let mut previous_revision = view.revision;
            let mut text_positions: Option<TextPositions> = None;
            let mut previous_error = view.error.clone();
            let mut previous_queue = view.queue;
            let mut previous_queue_error = view.queue_error;
            let mut heartbeat = tokio::time::interval(Duration::from_secs(15));
            heartbeat.tick().await;
            let mut notification: Option<Pin<Box<dyn Future<Output = ()> + Send>>> = None;
            let mut pending_notification: Option<Arc<Value>> = None;
            loop{
                if notification.is_none() {
                    if let Some(snapshot) = pending_notification.take() {
                        let this = this.clone();
                        notification = Some(Box::pin(async move {
                            this.notifications.observe(&snapshot).await;
                        }));
                    }
                }
                let mut enrich_required = false;
                let changed=tokio::select!{
                    _=this.streams.cancelled()=>break,_=sender.closed()=>break,_=rotations.recv()=>break,
                    _ = async { notification.as_mut().unwrap().await }, if notification.is_some() => {
                        notification = None;
                        continue;
                    },
                    _=heartbeat.tick()=>{enrich_required=true;if sender.send(Ok(event("heartbeat",&json!({})))).await.is_err(){break;}previous["firstTurnPending"]==true},
                    changed=live.changed()=>{if changed.is_err(){break;}true},
                    changed=changes.recv()=>{enrich_required=true;changed.is_ok_and(|id|id==thread)},
                };
                if !changed{continue;}
                let text_update = {
                    let view = live.borrow_and_update();
                    (!enrich_required && previous["firstTurnPending"] != true && appends == TextAppends::Compact && view.error.is_none() && view.revision == previous_revision + 1
                        && view.queue == previous_queue && view.queue_error == previous_queue_error && view.error == previous_error)
                        .then(|| view.text_update.clone().map(|update| (view.revision, update)))
                        .flatten()
                };
                if let Some((revision, update)) = text_update {
                    let can_forward = needs_baseline || {
                        let positions = text_positions
                            .get_or_insert_with(|| text_positions_for_snapshot(&previous));
                        apply_text_update(Arc::make_mut(&mut previous), &update, positions)
                    };
                    if can_forward {
                        previous_revision = revision;
                        let mut update = update.as_ref().clone();
                        if resumable { update["checkpoint"] = json!(format!("{epoch}:{revision}:{checkpoint_context}")); }
                        if sender.send(Ok(event("update", &update))).await.is_err() { break; }
                        continue;
                    }
                }
                let view=live.borrow_and_update().clone();
                // 队列单独发布且不推进正文版本；沿用正文基线，避免再次复制、摘要和扫描整段历史。
                let queue_only = !enrich_required && !needs_baseline && previous["firstTurnPending"] != true
                    && previous["connection"] == "live" && view.revision == previous_revision
                    && view.error.is_none() && view.error == previous_error
                    && this.session.capabilities() == previous["capabilities"];
                if needs_baseline { changed_files = this.history.changed_files(&thread).ok(); }
                if view.queue!=previous_queue{if sender.send(Ok(event("queue",&json!(view.queue)))).await.is_err(){break;}previous_queue=view.queue.clone();}
                if view.queue_error!=previous_queue_error{if sender.send(Ok(event("queue-error",&json!({"message":view.queue_error})))).await.is_err(){break;}previous_queue_error=view.queue_error.clone();}
                if view.error!=previous_error{if let Some(error)=&view.error{if sender.send(Ok(event("desktop-error",&json!({"message":error})))).await.is_err(){break;}}previous_error=view.error.clone();}
                if queue_only {
                    if resumable {
                        checkpoint_context = queue_checkpoint_context(&previous, &view);
                        let ready = json!({"connection":"live","syncError":null,"checkpoint":format!("{epoch}:{}:{checkpoint_context}", view.revision)});
                        if sender.send(Ok(event("ready", &ready))).await.is_err() { break; }
                    }
                    continue;
                }
                // 以下路径都会替换正文快照，首次应用紧凑增量时再按新快照定位。
                text_positions = None;
                let source = view.snapshot.as_deref().unwrap_or(&history);
                let mut snapshot = this.enrich(&thread, source.clone(), &view).await;
                // 换连接后从当前来源重新定位，不把上一连接补入的条目带进新窗口。
                let window_baseline = (view.owner == previous_owner).then_some(previous.as_ref());
                if window_baseline.is_none() { previous_owner = view.owner.clone(); }
                if view.error.is_some(){
                    snapshot["connection"]=json!("history");snapshot["capabilities"]["send"]=json!(false);
                    if item_window { snapshot = this.stream_window(&mut window, snapshot, window_baseline); }
                    if parts { crate::state::defer_snapshot(&mut snapshot, Some(&previous)); }
                    checkpoint_context = self::checkpoint_context(&snapshot);
                    if resumable { snapshot["checkpoint"] = json!(format!("{epoch}:{}:{checkpoint_context}", view.revision)); }
                    if sender.send(Ok(event("snapshot",&snapshot))).await.is_err(){break;}
                    needs_baseline = false;
                    previous_revision = view.revision;
                    previous = Arc::new(snapshot);
                    continue;
                }
                let notification_snapshot = item_window
                    .then(|| Arc::new(Notifications::observation_snapshot(&snapshot)));
                if item_window {
                    if let Some(files) = &mut changed_files {
                        for turn in snapshot["turns"].as_array().into_iter().flatten() {
                            for item in turn["items"].as_array().into_iter().flatten() { record_file_change(files, item); }
                        }
                        snapshot["changedFileCount"] = json!(files.len());
                    }
                    snapshot = this.stream_window(&mut window, snapshot, window_baseline);
                }
                if parts { crate::state::defer_snapshot(&mut snapshot, Some(&previous)); }
                checkpoint_context = self::checkpoint_context(&snapshot);
                if resumable { snapshot["checkpoint"] = json!(format!("{epoch}:{}:{checkpoint_context}", view.revision)); }
                let snapshot=Arc::new(snapshot);
                pending_notification=Some(notification_snapshot.unwrap_or_else(||snapshot.clone()));
                previous_revision=view.revision;
                if needs_baseline || snapshot["capabilities"]!=previous["capabilities"] || snapshot["firstTurnPending"]!=previous["firstTurnPending"] || snapshot["syncError"]!=previous["syncError"] {
                    if sender.send(Ok(event("snapshot",&snapshot))).await.is_err(){break;}
                    needs_baseline=false;
                    previous=snapshot;continue;
                }
                if let Some(mut update)=stream_update(&previous,&snapshot,appends,changed_files.as_mut()){
                    if resumable { update["checkpoint"] = snapshot["checkpoint"].clone(); }
                    if sender.send(Ok(event("update",&update))).await.is_err(){break;}
                } else if resumable && sender.send(Ok(event("ready", &crate::state::select(&snapshot, &["connection", "syncError", "checkpoint"])))).await.is_err() {
                    break;
                }
                // 推送回执与聊天流并行；只保留一份最新快照，其他完成记录沿原历史通知补齐。
                previous=snapshot;
            }
            // 通知只需已保存的快照，先释放本流的正文和目标订阅。
            drop(live);
            drop(release_goals);
            // 订阅关闭后仍完成已开始的通知，沿原工作生命周期处理服务退出。
            if let Some(notification) = notification {
                notification.await;
            }
            if let Some(snapshot) = pending_notification {
                this.notifications.observe(&snapshot).await;
            }
        });
        let mut response = event_response(receiver, parts);
        response
            .headers_mut()
            .insert("cache-control", "no-cache, no-transform".parse().unwrap());
        response
            .headers_mut()
            .insert("x-accel-buffering", "no".parse().unwrap());
        Ok(response)
    }
    async fn static_file(
        &self,
        method: &Method,
        headers: &HeaderMap,
        raw_path: &str,
    ) -> Result<Response<Body>> {
        if method != Method::GET && method != Method::HEAD {
            return Err(not_allowed());
        }
        let path = percent_encoding::percent_decode_str(raw_path)
            .decode_utf8()
            .map_err(|_| BridgeError::invalid("请求地址无效。"))?;
        if path == "/pair" || path == "/pair/" {
            return Ok(Response::builder()
                .status(302)
                .header("location", "/")
                .header("cache-control", "no-store")
                .body(Body::empty())
                .unwrap());
        }
        let relative = Path::new(path.trim_start_matches('/'));
        if relative.components().any(|c| {
            !matches!(
                c,
                std::path::Component::Normal(_) | std::path::Component::CurDir
            )
        }) {
            return Err(BridgeError::new(403, "无效文件路径。"));
        }
        let target = self.paths.web_root.join(relative);
        let file = if target.is_file() {
            target.clone()
        } else {
            self.paths.web_root.join("index.html")
        };
        if !file.is_file() {
            return Err(BridgeError::unavailable(
                "运行包缺少手机网页资源，请重新构建或安装。",
            ));
        }
        let stat = tokio::fs::metadata(&file).await?;
        let stamp = stat
            .modified()?
            .duration_since(std::time::SystemTime::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis();
        let etag = format!("W/\"{}-{stamp}\"", stat.len());
        if header(headers, "if-none-match")
            .split(',')
            .any(|v| v.trim() == etag)
        {
            return Ok(Response::builder()
                .status(304)
                .header("etag", etag)
                .body(Body::empty())
                .unwrap());
        }
        let mime = mime_guess::from_path(&file)
            .first_or_octet_stream()
            .to_string();
        let content_type = if mime.starts_with("text/") || mime == "application/javascript" {
            format!("{mime}; charset=utf-8")
        } else {
            mime
        };
        let cache = if file == target && path.starts_with("/assets/") {
            "public, max-age=31536000, immutable"
        } else {
            "no-cache"
        };
        let mut response =
            file_response(&file, &content_type, method == Method::HEAD, cache, None).await?;
        response.headers_mut().insert("etag", etag.parse().unwrap());
        response
            .headers_mut()
            .insert("referrer-policy", "same-origin".parse().unwrap());
        Ok(response)
    }

    pub(crate) async fn relay_http(
        self: &Arc<Self>,
        request: Request<Body>,
        phone: RelayPhone,
    ) -> Response<Body> {
        self.serve_request(request, Some(phone)).await
    }

    async fn serve_request(
        self: &Arc<Self>,
        request: Request<Body>,
        phone: Option<RelayPhone>,
    ) -> Response<Body> {
        if self.closing.load(Ordering::Acquire) {
            return BridgeError::unavailable("连接服务正在重启，请稍后重试。")
                .before_send()
                .into_response();
        }
        let app = self.clone();
        match self
            .spawn_work(async move { app.route(request, phone).await })
            .await
        {
            Ok(Some(Ok(response))) => response,
            Ok(Some(Err(error))) => error.into_response(),
            Ok(None) => {
                BridgeError::unavailable("服务已停止，请查看已保存的操作结果。").into_response()
            }
            Err(error) => BridgeError::unavailable(error.to_string()).into_response(),
        }
    }
}

impl Server {
    pub async fn stop(mut self) -> Result<()> {
        self.app.closing.store(true, Ordering::Release);
        self.shutdown.cancel();
        self.app.streams.cancel();
        self.app.work.close();
        let served = match tokio::time::timeout(Duration::from_secs(35), async {
            self.app.work.wait().await;
            (&mut self.task).await
        })
        .await
        {
            Ok(result) => result,
            Err(_) => {
                self.app.abort_work.cancel();
                self.app.session.close().await;
                self.app.work.wait().await;
                self.task.await
            }
        };
        self.app.desktop.close().await;
        self.app.delivery.operations.interrupted()?;
        if let Some(delivery) = self.app.workbench_delivery.lock().unwrap().take() {
            delivery.operations.interrupted()?;
            delivery.operations.release()?;
        }
        self.app.goals.close().await;
        self.app.session.close().await;
        if let Some(usage) = self.app.usage.lock().await.as_ref() {
            usage.close().await;
        }
        self.app.delivery.operations.release()?;
        served.map_err(|e| BridgeError::unavailable(e.to_string()))??;
        Ok(())
    }
}
async fn handle(State(app): State<Arc<Bridge>>, request: Request<Body>) -> Response<Body> {
    app.serve_request(request, None).await
}
pub fn json_response(status: u16, value: Value) -> Response<Body> {
    let mut response = (StatusCode::from_u16(status).unwrap(), Json(value)).into_response();
    response
        .headers_mut()
        .insert("cache-control", "no-store".parse().unwrap());
    response
}
async fn body(request: Request<Body>) -> Result<Value> {
    let bytes = to_bytes(request.into_body(), 1024 * 1024)
        .await
        .map_err(|_| BridgeError::new(413, "输入内容超过 1 MB。"))?;
    let value: Value = serde_json::from_slice(&bytes)
        .map_err(|_| BridgeError::invalid("请求内容不是有效的 JSON。"))?;
    if !value.is_object() {
        return Err(BridgeError::invalid("请求内容不是有效的 JSON。"));
    }
    Ok(value)
}
fn not_allowed() -> BridgeError {
    BridgeError::new(405, "不支持这种操作。")
}
async fn file_response(
    path: &Path,
    mime: &str,
    head: bool,
    cache: &str,
    download: Option<&str>,
) -> Result<Response<Body>> {
    let file = tokio::fs::File::open(path)
        .await
        .map_err(|_| BridgeError::new(404, "文件不存在。"))?;
    let stat = file.metadata().await?;
    if !stat.is_file() {
        return Err(BridgeError::new(404, "文件不存在。"));
    }
    let mut builder = Response::builder()
        .header("content-type", mime)
        .header("content-length", stat.len())
        .header("cache-control", cache)
        .header("x-content-type-options", "nosniff");
    if let Some(filename) = download {
        builder = builder.header(
            "content-disposition",
            format!(
                "attachment; filename*=UTF-8''{}",
                percent_encoding::utf8_percent_encode(filename, percent_encoding::NON_ALPHANUMERIC)
            ),
        );
    }
    let body = if head {
        Body::empty()
    } else {
        Body::from_stream(tokio_util::io::ReaderStream::with_capacity(file, 64 * 1024))
    };
    Ok(builder.body(body).unwrap())
}
// 响应体读取时才产生分片，有界通道保留完整更新，不预先排入全部分片。
struct ViewEvent {
    name: String,
    data: String,
    checkpoint: Option<String>,
}
fn event(name: &str, value: &Value) -> ViewEvent {
    ViewEvent {
        name: name.into(),
        data: value.to_string(),
        checkpoint: value["checkpoint"].as_str().map(str::to_owned),
    }
}
impl ViewEvent {
    fn catalog(epoch: &str, revision: u64, data: Option<&Value>) -> Self {
        // 直接序列化借用的目录，慢客户端排队时不占用共享快照。
        #[derive(serde::Serialize)]
        struct Payload<'a> {
            scope: &'static str,
            epoch: &'a str,
            revision: u64,
            mode: &'static str,
            #[serde(skip_serializing_if = "Option::is_none")]
            data: Option<&'a Value>,
        }
        let payload = Payload {
            scope: "catalog",
            epoch,
            revision,
            mode: if data.is_some() { "snapshot" } else { "ready" },
            data,
        };
        Self {
            name: "scope".into(),
            data: serde_json::to_string(&payload).unwrap(),
            checkpoint: None,
        }
    }

    fn parts(mut self, enabled: bool) -> impl Iterator<Item = Event> {
        #[derive(serde::Serialize)]
        struct Part<'a> {
            event: &'a str,
            index: usize,
            last: bool,
            data: &'a str,
        }

        let split = enabled && self.data.len() > 15 * 1024;
        let mut offset = 0;
        let mut index = 0;
        let mut finished = false;
        std::iter::from_fn(move || {
            if finished {
                return None;
            }
            let (name, data, last) = if split {
                let mut escaped = 0;
                let mut end = offset;
                for character in self.data[offset..].chars() {
                    let bytes = match character {
                        '"' | '\\' => 2,
                        '\u{0}'..='\u{1f}' => 6,
                        _ => character.len_utf8(),
                    };
                    if escaped + bytes > 15 * 1024 {
                        break;
                    }
                    escaped += bytes;
                    end += character.len_utf8();
                }
                let last = end == self.data.len();
                let part = Part {
                    event: &self.name,
                    index,
                    last,
                    data: &self.data[offset..end],
                };
                let data = serde_json::to_string(&part).unwrap();
                offset = end;
                index += 1;
                ("event-part", data, last)
            } else {
                (self.name.as_str(), std::mem::take(&mut self.data), true)
            };
            finished = last;
            let event = Event::default().event(name).data(data);
            // 半份基线不推进恢复点，断线后沿上一个完整版本恢复。
            Some(match self.checkpoint.as_ref().filter(|_| last) {
                Some(id) => event.id(id),
                None => event,
            })
        })
    }
}
fn event_response(
    receiver: mpsc::Receiver<std::result::Result<ViewEvent, Infallible>>,
    parts: bool,
) -> Response<Body> {
    Sse::new(ReceiverStream::new(receiver).flat_map(move |event| {
        futures_util::stream::iter(event.unwrap().parts(parts).map(Ok::<_, Infallible>))
    }))
    .into_response()
}
fn record_file_change(files: &mut HashSet<String>, item: &Value) {
    if item["type"] != "fileChange" || item["status"] != "completed" {
        return;
    }
    for change in item["changes"].as_array().into_iter().flatten() {
        if let Some(path) = change["path"]
            .as_str()
            .filter(|path| !path.is_empty() && !files.contains(*path))
        {
            files.insert(path.to_owned());
        }
    }
}

type TextPositions = HashMap<(String, String), (usize, usize)>;

fn snapshot_metadata(snapshot: &Value) -> Value {
    Value::Object(
        snapshot
            .as_object()
            .unwrap()
            .iter()
            .filter(|(key, _)| key.as_str() != "turns")
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect(),
    )
}

const CHECKPOINT_FIELDS: &[&str] = &[
    "thread",
    "connection",
    "interactions",
    "queue",
    "queueError",
    "syncError",
    "capabilities",
    "firstTurnPending",
    "itemWindow",
];

fn checkpoint_context(snapshot: &Value) -> String {
    crate::digest(crate::state::select(snapshot, CHECKPOINT_FIELDS).to_string())
}

fn queue_checkpoint_context(previous: &Value, view: &LiveView) -> String {
    // 检查点按字段顺序计算，队列和错误必须在原位置写入，缺省时也要保留 null。
    let metadata = CHECKPOINT_FIELDS
        .iter()
        .filter_map(|&key| {
            let value = match key {
                "queue" => json!(view.queue),
                "queueError" => json!(view.queue_error),
                _ => previous.get(key)?.clone(),
            };
            Some((key.to_owned(), value))
        })
        .collect();
    crate::digest(Value::Object(metadata).to_string())
}

fn text_positions_for_snapshot(snapshot: &Value) -> TextPositions {
    let mut positions = HashMap::new();
    for (turn_index, turn) in snapshot["turns"]
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
    {
        for (item_index, item) in turn["items"].as_array().into_iter().flatten().enumerate() {
            if item["id"].is_string() {
                positions.insert(
                    (
                        turn["id"].as_str().unwrap().to_owned(),
                        item["id"].as_str().unwrap().to_owned(),
                    ),
                    (turn_index, item_index),
                );
            }
        }
    }
    positions
}

fn apply_text_update(snapshot: &mut Value, update: &Value, positions: &TextPositions) -> bool {
    let position = |turn_id: &Value, item_id: &Value| {
        positions.get(&(
            turn_id.as_str().unwrap().to_owned(),
            item_id.as_str().unwrap().to_owned(),
        ))
    };
    // 缺项或尾段超出窗口时要从原快照回退，整批定位和校验通过后再写入。
    let appends = update["textAppends"].as_array().unwrap();
    let mut additions = Vec::with_capacity(appends.len());
    for append in appends {
        let Some(&(turn, item)) = position(&append["turnId"], &append["itemId"]) else {
            return false;
        };
        let text = append["text"].as_str().unwrap();
        let deferred = snapshot["turns"][turn]["items"][item].get("deferredText");
        if deferred.is_some_and(|value| {
            value["tail"].as_str().unwrap().len() + text.len() > crate::state::WINDOW_BYTES
        }) {
            return false;
        }
        additions.push((turn, item, text, deferred.is_some()));
    }
    let mut replacements = Vec::new();
    for update in update["updates"].as_array().into_iter().flatten() {
        let value = &update["item"];
        let Some(&(turn, item)) = position(&update["turnId"], &value["id"]) else {
            return false;
        };
        replacements.push((turn, item, value));
    }
    for (turn, item, suffix, deferred) in additions {
        let item = &mut snapshot["turns"][turn]["items"][item];
        let target = if deferred {
            &mut item["deferredText"]["tail"]
        } else {
            &mut item["text"]
        };
        if let Value::String(text) = target {
            text.push_str(suffix);
        }
    }
    for (turn, item, value) in replacements {
        snapshot["turns"][turn]["items"][item] = value.clone();
    }
    true
}
fn stream_update(
    previous: &Value,
    snapshot: &Value,
    appends: TextAppends,
    mut changed_files: Option<&mut HashSet<String>>,
) -> Option<Value> {
    let min_append_offset = match appends {
        TextAppends::Disabled => None,
        TextAppends::WithTurnState => Some(512),
        TextAppends::Compact => Some(0),
    };
    let previous_file_count = if snapshot["itemWindow"] == true {
        previous["changedFileCount"]
            .as_u64()
            .map(|count| count as usize)
    } else {
        changed_files.as_ref().map(|files| files.len())
    };
    // 字符串 ID 直接借用。其他类型沿用原 JSON 表示，保留类型和对象字段顺序的区别。
    #[derive(Clone, Eq, Hash, PartialEq)]
    enum IdKey<'a> {
        Text(&'a str),
        Json(String),
    }
    fn id_key(entry: &Value) -> IdKey<'_> {
        match &entry["id"] {
            Value::String(id) => IdKey::Text(id),
            id => IdKey::Json(id.to_string()),
        }
    }
    let mut old = HashMap::new();
    for turn in previous["turns"].as_array().into_iter().flatten() {
        let turn_id = id_key(turn);
        for item in turn["items"].as_array().into_iter().flatten() {
            old.insert((turn_id.clone(), id_key(item)), item);
        }
    }
    let mut updates = vec![];
    let mut text_appends = vec![];
    for turn in snapshot["turns"].as_array().into_iter().flatten() {
        let turn_id = id_key(turn);
        for item in turn["items"].as_array().into_iter().flatten() {
            let previous = old.get(&(turn_id.clone(), id_key(item))).copied();
            if previous == Some(item) {
                continue;
            }
            if let Some(files) = changed_files.as_deref_mut() {
                record_file_change(files, item);
            }
            if let Some(mut append) = previous
                .zip(min_append_offset)
                .and_then(|(old, min_offset)| text_append(old, item, min_offset))
            {
                append["turnId"] = turn["id"].clone();
                text_appends.push(append);
            } else {
                updates.push(json!({"turnId":turn["id"],"item":item}));
            }
        }
    }
    let meta = |snapshot: &Value| {
        let mut value = crate::state::select(snapshot, &["thread", "connection"]);
        value["interactions"] = snapshot.get("interactions").cloned().unwrap_or(json!([]));
        let turns = snapshot["turns"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|turn| {
                let mut value = Value::Object(
                    turn.as_object()
                        .unwrap()
                        .iter()
                        .filter(|(field, _)| *field != "items")
                        .map(|(field, value)| (field.clone(), value.clone()))
                        .collect(),
                );
                let item_order = turn["items"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|item| item["id"].clone())
                    .collect();
                value["itemOrder"] = Value::Array(item_order);
                value
            })
            .collect();
        value["turns"] = Value::Array(turns);
        value
    };
    let mut result = meta(snapshot);
    if result == meta(previous) {
        if updates.is_empty()
            && text_appends.is_empty()
            && changed_files.as_ref().map(|files| files.len()) == previous_file_count
        {
            return None;
        }
        // 既有客户端可按条目 ID 替换；工具输出变化也无需重复发送整段历史顺序。
        // 文件计数变化仍携带轮次状态，保持旧客户端的统计更新入口。
        if appends == TextAppends::Compact
            && changed_files.as_ref().map(|files| files.len()) == previous_file_count
        {
            let mut compact = json!({"connection":result["connection"]});
            compact["textAppends"] = Value::Array(text_appends);
            if !updates.is_empty() {
                compact["updates"] = Value::Array(updates);
            }
            return Some(compact);
        }
    }
    // 手机增量保留未传字段。补齐任一轮后，显式清除旧的缺页标记。
    for old in previous["turns"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|turn| turn["itemsPartial"] == true)
    {
        if let Some(turn) = result["turns"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|turn| turn["id"] == old["id"] && turn["itemsPartial"].is_null())
        {
            turn["itemsPartial"] = json!(false);
        }
    }
    result["updates"] = Value::Array(updates);
    if let Some(count) = changed_files.map(|files| files.len()) {
        if Some(count) != previous_file_count {
            result["changedFileCount"] = json!(count);
        }
    }
    if min_append_offset.is_some() {
        result["textAppends"] = Value::Array(text_appends);
    }
    Some(result)
}

#[cfg(test)]
#[path = "../tests/support/model_catalog.rs"]
mod model_catalog_tests;

#[cfg(test)]
#[path = "../tests/support/workbench.rs"]
mod workbench_tests;

#[cfg(test)]
mod stream_tests {
    use super::*;

    #[test]
    fn queue_checkpoint_preserves_field_order_missing_keys_and_explicit_nulls() {
        let previous = json!({
            "itemWindow":true, "turns":[{"id":"ignored"}], "queue":["old"],
            "syncError":null, "queueError":"old", "checkpoint":"ignored", "thread":{"id":"t"}
        });
        assert_eq!(
            queue_checkpoint_context(&previous, &LiveView::default()),
            crate::digest(
                r#"{"thread":{"id":"t"},"queue":null,"queueError":null,"syncError":null,"itemWindow":true}"#
            )
        );
        let view = LiveView {
            queue: Some(json!([{"id":"新"}])),
            queue_error: Some("重试".into()),
            ..LiveView::default()
        };
        let snapshot = json!({
            "thread":{"id":"t"}, "queue":[{"id":"新"}], "queueError":"重试",
            "syncError":null, "itemWindow":true
        });
        assert_eq!(
            queue_checkpoint_context(&previous, &view),
            checkpoint_context(&snapshot)
        );
    }

    #[test]
    fn catalog_stream_sends_data_only_for_a_new_snapshot() {
        let data = json!({"threads":[{"id":"chat","title":"标题\\\"🙂"}],"projects":[]});
        let snapshot = ViewEvent::catalog("epoch", 7, Some(&data));
        assert_eq!(snapshot.name, "scope");
        assert_eq!(
            serde_json::from_str::<Value>(&snapshot.data).unwrap(),
            json!({"scope":"catalog","epoch":"epoch","revision":7,"mode":"snapshot","data":data})
        );
        let ready = ViewEvent::catalog("epoch", 7, None);
        assert_eq!(
            serde_json::from_str::<Value>(&ready.data).unwrap(),
            json!({"scope":"catalog","epoch":"epoch","revision":7,"mode":"ready"})
        );
    }

    #[tokio::test]
    async fn large_events_are_bounded_and_only_final_part_advances_checkpoint() {
        let original =
            json!({"text":"中文👩🏽‍💻é\n\\\"".repeat(100_000),"checkpoint":"instance:2:metadata"});
        let (sender, receiver) = mpsc::channel(1);
        sender.send(Ok(event("snapshot", &original))).await.unwrap();
        drop(sender);
        let response = event_response(receiver, true);
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        let body = std::str::from_utf8(&bytes).unwrap();
        let mut joined = String::new();
        let messages: Vec<_> = body
            .split("\n\n")
            .filter(|message| !message.is_empty())
            .collect();
        assert!(messages.len() > 4, "首包超过通道容量仍应正常返回");
        for (index, message) in messages.iter().enumerate() {
            assert!(message.len() + 2 <= 16 * 1024);
            let data = message
                .lines()
                .find_map(|line| line.strip_prefix("data: "))
                .unwrap();
            let part: Value = serde_json::from_str(data).unwrap();
            assert_eq!(part["index"], index);
            assert_eq!(part["event"], "snapshot");
            assert_eq!(part["last"], index + 1 == messages.len());
            assert_eq!(
                message.lines().any(|line| line.starts_with("id:")),
                index + 1 == messages.len()
            );
            joined.push_str(part["data"].as_str().unwrap());
        }
        assert_eq!(serde_json::from_str::<Value>(&joined).unwrap(), original);
        assert_eq!(event("snapshot", &original).parts(false).count(), 1);
        assert_eq!(event("heartbeat", &json!({})).parts(true).count(), 1);
    }

    #[tokio::test]
    async fn history_get_reuses_saved_page_metadata_but_enrich_refreshes() {
        let f = crate::test_support::Fixture::new();
        let app = Bridge::open(f.paths.clone(), ServiceConfig::default(), false).unwrap();
        let (page, from_history) = app.thread_page("other", None, false).await.unwrap();
        assert!(from_history);
        let reads = app
            .history
            .metadata_reads
            .load(std::sync::atomic::Ordering::Relaxed);
        assert!(["archived", "pinnedIndex", "isUnread", "threadSource"]
            .iter()
            .all(|field| page["thread"].get(*field).is_some()));

        let db = rusqlite::Connection::open(f.paths.codex_home.join("state_5.sqlite")).unwrap();
        db.execute("UPDATE threads SET archived=1 WHERE id='other'", [])
            .unwrap();
        let refreshed = app
            .enrich("other", page.clone(), &LiveView::default())
            .await;
        assert_eq!(
            app.history
                .metadata_reads
                .load(std::sync::atomic::Ordering::Relaxed),
            reads + 1,
            "通用 enrich 仍需刷新完整页面的元数据"
        );
        assert_eq!(refreshed["thread"]["archived"], true);

        let reused = app
            .finish_snapshot("other", page, &LiveView::default())
            .await;
        assert_eq!(
            app.history
                .metadata_reads
                .load(std::sync::atomic::Ordering::Relaxed),
            reads + 1,
            "普通 GET 的落库页应复用当次元数据"
        );
        assert_eq!(reused["thread"]["archived"], false);
    }

    #[tokio::test(start_paused = true)]
    async fn history_stream_reads_metadata_once_per_page_after_route_check() {
        for (uri, item_window) in [
            ("/api/threads/other/events", false),
            ("/api/events?scope=thread&threadId=other&items=1", true),
        ] {
            let f = crate::test_support::Fixture::new();
            let app = Bridge::open(f.paths.clone(), ServiceConfig::default(), false).unwrap();
            let home = &f.paths.codex_home;
            let db = rusqlite::Connection::open(home.join("state_5.sqlite")).unwrap();
            let rollout = home.join("other.jsonl");
            std::fs::write(
                &rollout,
                r#"{"type":"turn_context","payload":{"collaboration_mode":{"mode":"plan"}}}"#,
            )
            .unwrap();
            db.execute(
                "UPDATE threads SET rollout_path=? WHERE id='other'",
                [rollout.to_str().unwrap()],
            )
            .unwrap();
            let token = app.native_workspace_session(None).await.unwrap().unwrap();
            let request = Request::get(uri)
                .header("cookie", format!("cm_session={token}"))
                .body(Body::empty())
                .unwrap();
            let response = app.route(request, None).await.unwrap();
            let mut stream = response.into_body().into_data_stream();
            for refresh in [false, true] {
                if refresh {
                    db.execute_batch(
                        "UPDATE threads SET archived=1,thread_source='agent_created_thread' WHERE id='other';
                         INSERT INTO thread_read_receipts VALUES ('other','turn','r1','turn');",
                    )
                    .unwrap();
                    std::fs::write(
                        home.join(".codex-global-state.json"),
                        json!({
                            "local-projects":{"A":{"name":"项目","rootPaths":["/fixture/project"]}},
                            "thread-project-assignments":{"other":{"projectKind":"local","projectId":"A"}},
                            "pinned-thread-ids":["chat","other"]
                        }).to_string(),
                    )
                    .unwrap();
                }
                let frame = tokio::time::timeout(Duration::from_secs(6), stream.next())
                    .await
                    .unwrap()
                    .unwrap()
                    .unwrap();
                let data = std::str::from_utf8(&frame)
                    .unwrap()
                    .lines()
                    .find_map(|line| line.strip_prefix("data: "))
                    .unwrap();
                let snapshot: Value = serde_json::from_str(data).unwrap();
                assert_eq!(snapshot["connection"], "history");
                assert_eq!(snapshot["capabilities"]["send"], false);
                assert_eq!(snapshot["itemWindow"] == true, item_window);
                let thread = &snapshot["thread"];
                assert_eq!(thread["mode"], "plan");
                assert_eq!(thread["archived"], refresh);
                assert_eq!(thread["isUnread"], refresh);
                if refresh {
                    assert_eq!(thread["threadSource"], "agent_created_thread");
                    assert_eq!(thread["projectId"], "A");
                    assert_eq!(thread["pinnedIndex"], 2);
                } else {
                    assert_eq!(thread["threadSource"], "user");
                    assert_eq!(thread.get("pinnedIndex"), Some(&Value::Null));
                }
                // 首订含路由校验一次、取页一次，此后每轮取页只增加一次读取。
                assert_eq!(
                    app.history.metadata_reads.load(Ordering::Relaxed),
                    if refresh { 3 } else { 2 }
                );
            }
            app.streams.cancel();
        }
    }

    #[test]
    fn stream_window_distinguishes_saved_prefixes_from_clipped_items_and_older_turns() {
        let f = crate::test_support::Fixture::new();
        let app = Bridge::open(f.paths.clone(), ServiceConfig::default(), false).unwrap();
        let db =
            rusqlite::Connection::open(f.paths.codex_home.join("thread_history_1.sqlite")).unwrap();
        db.execute_batch(r#"INSERT INTO thread_turns VALUES
              ('other','old',1,'completed',NULL,1,2),
              ('other','t',2,'inProgress',NULL,2,NULL);
            INSERT INTO thread_items VALUES
              ('other','t','s',1,'{"id":"s","type":"reasoning","summary":[]}', 'reasoning',1),
              ('other','t','v',2,'{"id":"v","type":"agentMessage","text":"正文"}', 'agentMessage',2);"#).unwrap();
        let source = json!({"thread":{"id":"other"},"turns":[{"id":"t","items":[
            {"id":"v","type":"agentMessage","text":"正文"}
        ]}]});
        let older_only = app.stream_window(&mut ItemWindow::default(), source.clone(), None);
        assert!(older_only["nextCursor"].is_string());
        assert_ne!(older_only["turns"][0]["itemsPartial"], true);

        db.execute(
            "UPDATE thread_items SET item_json=json_set(item_json,'$.summary',json_array('摘要'))
                    WHERE thread_id='other' AND item_id='s'",
            [],
        )
        .unwrap();
        let mut window = ItemWindow::default();
        let initial = app.stream_window(&mut window, source.clone(), None);
        assert_eq!(initial["turns"][0]["itemsPartial"], true);
        let cursor = initial["nextCursor"].as_str().unwrap();
        let prefix = app.history.item_page("other", Some(cursor)).unwrap();
        assert_eq!(prefix["turns"][1]["items"][0]["summary"], json!(["摘要"]));
        let reads = app.history.body_reads.load(Ordering::Relaxed);
        let same = app.stream_window(&mut window, source.clone(), Some(&initial));
        assert_eq!(same, initial);
        assert_eq!(app.history.body_reads.load(Ordering::Relaxed), reads);

        let multiple = json!({"thread":{"id":"other"},"turns":[
            {"id":"live","items":[{"id":"old-message"}]},source["turns"][0],
            {"id":"recent","items":[{"id":"latest"}]}
        ]});
        let mut multi_window = ItemWindow::default();
        let recent = app.stream_window(&mut multi_window, multiple.clone(), None);
        assert_eq!(recent["turns"][0], multiple["turns"][0]);
        assert_eq!(recent["turns"][1]["items"][0]["summary"], json!(["摘要"]));
        assert_eq!(recent["turns"][1]["items"][1]["id"], "v");
        assert_eq!(recent["turns"][2]["id"], "recent");
        let reads = app.history.body_reads.load(Ordering::Relaxed);
        assert_eq!(
            app.stream_window(&mut multi_window, multiple, Some(&recent)),
            recent
        );
        assert_eq!(app.history.body_reads.load(Ordering::Relaxed), reads);

        let mut reordered = json!({"thread":{"id":"other"},"turns":[
            {"id":"first","items":[{"id":"a"}]},
            {"id":"t","items":[{"id":"v"},{"id":"pending"}]}
        ]});
        let mut reordered_window = ItemWindow::default();
        let before = app.stream_window(&mut reordered_window, reordered.clone(), None);
        reordered["turns"][1]["items"][1] = json!({"id":"s","type":"reasoning","summary":["实时"]});
        let after = app.stream_window(&mut reordered_window, reordered, Some(&before));
        assert_eq!(after["turns"][1]["items"].as_array().unwrap().len(), 2);
        assert_eq!(after["turns"][1]["items"][0]["id"], "v");
        assert_eq!(after["turns"][1]["items"][1]["summary"], json!(["实时"]));

        // 实时源先补了另一条尚未入库的摘要，不能把已加载的 s 当作已被替代。
        let mut lagging = source.clone();
        lagging["turns"][0]["items"].as_array_mut().unwrap().insert(
            0,
            json!({"id":"late","type":"reasoning","summary":["新摘要"]}),
        );
        let mut lagging_window = ItemWindow::default();
        let next = app.stream_window(&mut lagging_window, lagging.clone(), Some(&initial));
        let delta = stream_update(&initial, &next, TextAppends::Compact, None).unwrap();
        assert_eq!(delta["turns"][0]["itemOrder"], json!(["late", "v"]));
        assert_eq!(delta["turns"][0]["itemsPartial"], true);
        let position = crate::history::decode_cursor(next["nextCursor"].as_str().unwrap()).unwrap();
        assert_eq!(position["itemId"], "late");
        let saved = app
            .history
            .item_window("other", Some(&position), 1, Some(&lagging["turns"][0]))
            .unwrap();
        assert_eq!(saved["turns"], json!([prefix["turns"][1]]));
        assert_eq!(
            app.history
                .item_page("other", next["nextCursor"].as_str())
                .unwrap_err()
                .status,
            404
        );
        let reads = app.history.body_reads.load(Ordering::Relaxed);
        assert_eq!(
            app.stream_window(&mut lagging_window, lagging, Some(&next)),
            next
        );
        assert_eq!(app.history.body_reads.load(Ordering::Relaxed), reads);

        let mut latest = source;
        latest["turns"][0]["items"]
            .as_array_mut()
            .unwrap()
            .insert(0, json!({"id":"s","type":"reasoning","summary":["摘要"]}));
        let next = app.stream_window(&mut window, latest.clone(), Some(&same));
        let delta = stream_update(&same, &next, TextAppends::Compact, None).unwrap();
        assert_eq!(delta["turns"][0]["itemOrder"], json!(["s", "v"]));
        assert_eq!(delta["turns"][0]["itemsPartial"], false);
        assert_eq!(delta["updates"][0]["item"]["summary"], json!(["摘要"]));
        assert!(next["nextCursor"].is_string());
        assert_eq!(
            app.history.item_page("other", Some(cursor)).unwrap(),
            prefix
        );

        let mut window = ItemWindow::default();
        latest["turns"][0]["items"]
            .as_array_mut()
            .unwrap()
            .extend((1..40).map(|n| json!({"id":format!("tail-{n}")})));
        let clipped = app.stream_window(&mut window, latest.clone(), None);
        assert_eq!(clipped["turns"][0]["items"][0]["id"], "v");
        // 真实裁切点之前新增的摘要留给原游标读取，不移动正在追加的窗口。
        latest["turns"][0]["items"].as_array_mut().unwrap().insert(
            1,
            json!({"id":"late","type":"reasoning","summary":["新摘要"]}),
        );
        latest["turns"][0]["items"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id":"new"}));
        let next = app.stream_window(&mut window, latest, Some(&clipped));
        assert_eq!(next["turns"][0]["items"][0]["id"], "v");
        assert_eq!(next["turns"][0]["items"].as_array().unwrap().len(), 41);
        assert_eq!(next["nextCursor"], clipped["nextCursor"]);

        // 刚好裁在两轮之间时，原游标来自内存。本轮的摘要补齐后仍可回到未落库的上一轮。
        db.execute(
            "DELETE FROM thread_turns WHERE thread_id='other' AND turn_id='old'",
            [],
        )
        .unwrap();
        let mut source = clipped;
        source.as_object_mut().unwrap().shift_remove("nextCursor");
        source["turns"][0]
            .as_object_mut()
            .unwrap()
            .shift_remove("itemsPartial");
        source["turns"]
            .as_array_mut()
            .unwrap()
            .insert(0, json!({"id":"live","items":[]}));
        let mut window = ItemWindow::default();
        let initial = app.stream_window(&mut window, source.clone(), None);
        assert_eq!(initial["turns"][0]["itemsPartial"], true);
        source["turns"][1]["items"]
            .as_array_mut()
            .unwrap()
            .insert(0, json!({"id":"s","type":"reasoning","summary":["摘要"]}));
        let next = app.stream_window(&mut window, source, Some(&initial));
        assert_eq!(next["turns"][0]["items"][0]["id"], "s");
        assert_ne!(next["turns"][0]["itemsPartial"], true);
        let cursor = crate::history::decode_cursor(next["nextCursor"].as_str().unwrap()).unwrap();
        assert_eq!(cursor["itemId"], "s");
    }

    #[test]
    fn saved_middle_summary_survives_a_clipped_start_updates_and_reopening() {
        let f = crate::test_support::Fixture::new();
        let app = Bridge::open(f.paths.clone(), ServiceConfig::default(), false).unwrap();
        let db =
            rusqlite::Connection::open(f.paths.codex_home.join("thread_history_1.sqlite")).unwrap();
        db.execute_batch(r#"INSERT INTO thread_turns VALUES
              ('other','t1',1,'completed',NULL,1,2),
              ('other','t2',2,'completed',NULL,2,3);
            WITH RECURSIVE ids(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM ids WHERE n<49)
            INSERT INTO thread_items SELECT 'other','t1','o'||n,n,
              json_object('id','o'||n,'type','agentMessage','text','正文'||n),'agentMessage',n FROM ids;
            INSERT INTO thread_items VALUES
              ('other','t2','b',2,'{"id":"b","type":"agentMessage","text":"回复"}','agentMessage',2);"#).unwrap();
        let older: Vec<_> = (0..50)
            .map(|n| json!({"id":format!("o{n}"),"type":"agentMessage","text":format!("正文{n}")}))
            .collect();
        let mut source = json!({"thread":{"id":"other"},"connection":"live","turns":[
            {"id":"t1","items":older},
            {"id":"t2","items":[{"id":"b","type":"agentMessage","text":"回复"}]},
            {"id":"t3","status":"inProgress","items":[{"id":"c"}]}
        ]});
        let mut window = ItemWindow::default();
        let initial = app.stream_window(&mut window, source.clone(), None);
        assert_eq!(initial["turns"][0]["items"][0]["id"], "o12");
        assert_eq!(initial["turns"][0]["itemsPartial"], true);
        let mut reconnect = ItemWindow::default();
        let mut restored = app.stream_window(&mut reconnect, source.clone(), None);
        restored["connection"] = json!("history");
        let mut shifted = ItemWindow::default();
        let displayed = app.stream_window(&mut shifted, source.clone(), None);
        let cursor = initial["nextCursor"].as_str().unwrap();
        let in_flight = app.history.item_page("other", Some(cursor)).unwrap();
        assert_eq!(in_flight["turns"][0]["items"], json!(&older[..12]));

        // 首屏之后才落库。旧游标只会返回 o0..o11，不能用它补 t2 的缺口。
        db.execute_batch(r#"INSERT INTO thread_items VALUES
            ('other','t2','s',1,'{"id":"s","type":"reasoning","summary":["已保存"],"content":["隐藏正文"]}','reasoning',1);"#).unwrap();
        let reads = app.history.body_reads.load(Ordering::Relaxed);
        assert_eq!(
            app.stream_window(&mut window, source.clone(), Some(&initial)),
            initial
        );
        assert_eq!(app.history.body_reads.load(Ordering::Relaxed), reads);
        let recovered = app.stream_window(&mut reconnect, source.clone(), Some(&restored));
        assert_eq!(recovered["turns"][1]["items"][0]["id"], "s");

        source["turns"][2]["status"] = json!("completed");
        let updated = app.stream_window(&mut window, source.clone(), Some(&initial));
        let delta = stream_update(&initial, &updated, TextAppends::Compact, None).unwrap();
        assert_eq!(updated["turns"][0], initial["turns"][0]);
        assert_eq!(updated["nextCursor"], cursor);
        assert_eq!(delta["turns"][1]["itemOrder"], json!(["s", "b"]));
        assert_eq!(delta["updates"][0]["item"]["summary"], json!(["已保存"]));
        assert!(!delta.to_string().contains("隐藏正文"));
        assert_eq!(
            app.history.item_page("other", Some(cursor)).unwrap(),
            in_flight
        );
        let reads = app.history.body_reads.load(Ordering::Relaxed);
        assert_eq!(
            app.stream_window(&mut window, source.clone(), Some(&updated)),
            updated
        );
        assert_eq!(app.history.body_reads.load(Ordering::Relaxed), reads);

        // 实时源短暂补齐后又省略了摘要，不能因此删掉仍然可见的已保存条目。
        let mut with_summary = source.clone();
        with_summary["turns"][1] = updated["turns"][1].clone();
        let live = app.stream_window(&mut window, with_summary, Some(&updated));
        assert_eq!(live, updated);
        assert_eq!(
            app.stream_window(&mut window, source.clone(), Some(&live)),
            updated
        );

        // 重新打开按 40 条重新裁切，已缓存 o12 的手机仍能按重叠项合并。
        let reopened = app.stream_window(&mut ItemWindow::default(), source.clone(), None);
        assert_eq!(reopened["turns"][0]["items"], json!(&older[13..]));
        assert_eq!(reopened["turns"][0]["itemsPartial"], true);
        assert_eq!(reopened["turns"][1], updated["turns"][1]);
        let page = app
            .history
            .item_page("other", reopened["nextCursor"].as_str())
            .unwrap();
        assert_eq!(page["turns"][0]["items"], json!(&older[..13]));

        // 新帧的原起点不可用，同时追加 t1。补 t2 不能从这一帧移除 t1。
        let items = source["turns"][0]["items"].as_array_mut().unwrap();
        items.remove(12);
        items.push(json!({"id":"o50","type":"agentMessage","text":"继续"}));
        let next = app.stream_window(&mut shifted, source, Some(&displayed));
        let delta = stream_update(&displayed, &next, TextAppends::Compact, None).unwrap();
        assert_eq!(delta["turns"][0]["id"], "t1");
        assert_eq!(delta["turns"][0]["itemsPartial"], true);
        assert_eq!(delta["updates"][0]["item"]["id"], "o50");
        assert_eq!(delta["updates"][1]["item"]["id"], "s");
        assert_eq!(next["turns"][1], updated["turns"][1]);
    }

    #[test]
    fn middle_prefix_uses_the_live_anchor_and_keeps_already_paged_items() {
        let f = crate::test_support::Fixture::new();
        let app = Bridge::open(f.paths.clone(), ServiceConfig::default(), false).unwrap();
        let db =
            rusqlite::Connection::open(f.paths.codex_home.join("thread_history_1.sqlite")).unwrap();
        db.execute_batch(r#"INSERT INTO thread_turns VALUES ('other','second',1,'completed',NULL,1,2);
            INSERT INTO thread_items VALUES
              ('other','second','s1',1,'{"id":"s1","type":"reasoning","summary":["首条"]}','reasoning',1),
              ('other','second','b',42,'{"id":"b","type":"agentMessage","text":"正文"}','agentMessage',42);"#).unwrap();
        let mut source = json!({"thread":{"id":"other"},"turns":[
            {"id":"first","items":[{"id":"a"}]},
            {"id":"second","items":[{"id":"b","type":"agentMessage","text":"正文"}]}
        ]});
        let mut window = ItemWindow::default();
        let initial = app.stream_window(&mut window, source.clone(), None);
        assert_eq!(initial["turns"][1]["items"][0]["id"], "s1");
        db.execute_batch(r#"WITH RECURSIVE ids(n) AS (VALUES(2) UNION ALL SELECT n+1 FROM ids WHERE n<41)
            INSERT INTO thread_items SELECT 'other','second','s'||n,n,
              json_object('id','s'||n,'type','reasoning','summary',json_array(n||'条')),'reasoning',n FROM ids;"#).unwrap();
        source["turns"][1]["status"] = json!("completed");
        let latest = app.stream_window(&mut window, source.clone(), Some(&initial));
        let delta = stream_update(&initial, &latest, TextAppends::Compact, None).unwrap();
        assert_eq!(latest["turns"][0], initial["turns"][0]);
        assert_eq!(delta["turns"][1]["itemsPartial"], true);
        assert_eq!(delta["turns"][1]["itemOrder"][0], "s2");
        assert_eq!(delta["turns"][1]["itemOrder"][39], "s41");
        assert_eq!(delta["turns"][1]["itemOrder"][40], "b");
        assert_eq!(
            app.stream_window(&mut window, source.clone(), Some(&latest)),
            latest
        );

        // 首屏从页内裁切，游标指向库里的真实条目。下一帧不能再漂移或重复补入。
        let mut reopened = ItemWindow::default();
        let cold = app.stream_window(&mut reopened, source.clone(), None);
        assert_eq!(cold["turns"][0]["items"][0]["id"], "s3");
        let page = app
            .history
            .item_page("other", cold["nextCursor"].as_str())
            .unwrap();
        assert_eq!(page["turns"][0]["items"][0]["id"], "s1");
        assert_eq!(page["turns"][0]["items"][1]["id"], "s2");
        assert_eq!(app.stream_window(&mut reopened, source, Some(&cold)), cold);
    }

    #[test]
    fn item_window_reports_file_completion_outside_visible_items() {
        let previous = json!({"thread":{"id":"chat"},"connection":"live","itemWindow":true,"changedFileCount":0,
            "turns":[{"id":"turn","status":"inProgress","itemsPartial":true,"items":[{"id":"visible","type":"agentMessage","text":"正文"}]}]});
        let mut next = previous.clone();
        next["changedFileCount"] = json!(1);
        let mut files = HashSet::from(["fixture.rs".to_owned()]);
        let update =
            stream_update(&previous, &next, TextAppends::Compact, Some(&mut files)).unwrap();
        assert_eq!(update["changedFileCount"], 1);
        assert!(update["turns"].is_array());
        assert_eq!(update["updates"], json!([]));
        assert!(stream_update(&next, &next, TextAppends::Compact, Some(&mut files)).is_none());
    }

    #[test]
    fn apply_text_update_checks_the_whole_batch_before_changing_the_snapshot() {
        let tail = "x".repeat(crate::state::WINDOW_BYTES - "🙂".len());
        let original = json!({"turns":[
            {"id":"a","items":[
                {"id":"answer","text":"前"},
                {"id":"tool","type":"commandExecution","status":"inProgress","output":"旧"}
            ]},
            {"id":"b","items":[{"id":"answer","text":"预览","deferredText":{"tail":tail}}]}
        ]});
        let positions = text_positions_for_snapshot(&original);
        let mut snapshot = original.clone();
        let update = json!({
            "textAppends":[
                {"turnId":"a","itemId":"answer","text":"后"},
                {"turnId":"b","itemId":"answer","text":"🙂"}
            ],
            "updates":[{"turnId":"a","item":{"id":"tool","type":"commandExecution","status":"completed"}}]
        });
        let mut oversized = update.clone();
        oversized["textAppends"][1]["text"] = json!("🙂!");
        let mut missing_text = update.clone();
        missing_text["textAppends"][1]["itemId"] = json!("missing");
        let mut missing_tool = update.clone();
        missing_tool["updates"]
            .as_array_mut()
            .unwrap()
            .push(json!({"turnId":"b","item":{"id":"tool"}}));
        for invalid in [oversized, missing_text, missing_tool] {
            assert!(!apply_text_update(&mut snapshot, &invalid, &positions));
            assert_eq!(snapshot, original);
        }

        assert!(apply_text_update(&mut snapshot, &update, &positions));
        assert_eq!(snapshot["turns"][0]["items"][0]["text"], "前后");
        assert_eq!(
            snapshot["turns"][0]["items"][1],
            update["updates"][0]["item"]
        );
        let deferred = &snapshot["turns"][1]["items"][0];
        assert_eq!(deferred["text"], "预览");
        assert_eq!(deferred["deferredText"]["tail"], format!("{tail}🙂"));
    }

    #[test]
    fn stream_update_matches_shared_item_ids_by_turn_and_keeps_delta_order() {
        let id = "same\"\\";
        let previous = json!({"turns":[
            {"id":"a\n","items":[{"id":id,"type":"agentMessage","text":"前"}]},
            {"id":"a\\n","items":[{"id":id,"type":"agentMessage","text":"后"}]}
        ]});
        let mut next = previous.clone();
        next["turns"][0]["items"][0]["text"] = json!("前一");
        next["turns"][1]["items"][0]["text"] = json!("后二");

        let compact =
            stream_update(&previous, &next, TextAppends::Compact, None).expect("两轮追加");
        assert!(compact.get("updates").is_none());
        assert_eq!(
            compact["textAppends"],
            json!([
                {"turnId":"a\n","itemId":id,"offset":1,"text":"一"},
                {"turnId":"a\\n","itemId":id,"offset":1,"text":"二"}
            ])
        );
        let legacy =
            stream_update(&previous, &next, TextAppends::Disabled, None).expect("完整条目");
        assert!(legacy.get("textAppends").is_none());
        assert_eq!(
            legacy["updates"],
            json!([
                {"turnId":"a\n","item":next["turns"][0]["items"][0]},
                {"turnId":"a\\n","item":next["turns"][1]["items"][0]}
            ])
        );
    }

    #[test]
    fn stream_update_keeps_json_ids_distinct_from_strings_and_missing_ids() {
        let snapshot = json!({"turns":[
            {"id":7,"items":[{"id":"same","text":"数字"}]},
            {"id":"7","items":[{"id":"same","text":"字符串"}]},
            {"items":[{"id":"same","text":"缺失"}]},
            {"id":"","items":[
                {"id":"same","text":"空串"},{"id":7},{"id":"7"},{"id":""},{},{"id":"null"},
                {"id":0.0,"text":"正零"},{"id":-0.0,"text":"负零"},
                {"id":{"a":1,"b":2},"text":"正序"},{"id":{"b":2,"a":1},"text":"逆序"}
            ]}
        ]});
        assert!(stream_update(&snapshot, &snapshot, TextAppends::Compact, None).is_none());
    }

    #[test]
    fn compact_tool_updates_do_not_repeat_history_but_keep_content_and_state_changes() {
        let mut items: Vec<Value> = (0..700)
            .map(|id| json!({"id":format!("history-item-{id:032}"),"type":"commandExecution","status":"completed"}))
            .collect();
        items.push(
            json!({"id":"current","type":"commandExecution","status":"inProgress","output":""}),
        );
        let previous = json!({"thread":{"id":"chat"},"connection":"live","interactions":[],
            "turns":[{"id":"turn","status":"inProgress","items":items}]});
        let mut next = previous.clone();
        next["turns"][0]["items"][700]["output"] = json!("new output");
        let compact = stream_update(&previous, &next, TextAppends::Compact, None).unwrap();
        let normal = stream_update(&previous, &next, TextAppends::WithTurnState, None).unwrap();
        assert!(compact.get("turns").is_none());
        assert_eq!(compact["textAppends"], json!([]));
        assert_eq!(compact["updates"], normal["updates"]);
        assert_eq!(compact["updates"][0]["item"]["output"], "new output");
        assert!(compact.to_string().len() * 20 < normal.to_string().len());

        next["turns"][0]["status"] = json!("completed");
        let completed = stream_update(&previous, &next, TextAppends::Compact, None).unwrap();
        assert_eq!(completed["turns"][0]["status"], "completed");
        next["turns"][0]["status"] = json!("inProgress");
        next["interactions"] = json!([{"id":"approval","type":"approval"}]);
        let approval = stream_update(&previous, &next, TextAppends::Compact, None).unwrap();
        assert_eq!(approval["interactions"][0]["id"], "approval");
        next["interactions"] = json!([]);
        next["turns"][0]["items"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id":"answer","type":"agentMessage","text":"answer"}));
        let added = stream_update(&previous, &next, TextAppends::Compact, None).unwrap();
        assert_eq!(
            added["turns"][0]["itemOrder"]
                .as_array()
                .unwrap()
                .last()
                .unwrap(),
            "answer"
        );
    }

    #[test]
    fn compact_file_completion_keeps_file_count_for_existing_clients() {
        let previous = json!({"thread":{"id":"chat"},"connection":"live","turns":[{"id":"turn","status":"inProgress",
            "items":[{"id":"file","type":"fileChange","status":"inProgress","changes":[{"path":"src/main.rs"}]}]}]});
        let mut next = previous.clone();
        next["turns"][0]["items"][0]["status"] = json!("completed");
        let mut files = HashSet::new();
        let update =
            stream_update(&previous, &next, TextAppends::Compact, Some(&mut files)).unwrap();
        assert_eq!(update["changedFileCount"], 1);
        assert!(update.get("turns").is_some());
    }
}
