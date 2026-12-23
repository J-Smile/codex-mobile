use crate::{
    app_server::{AppServerConnection, AppServerEvent},
    channels::Destination,
    config::MessageModel,
    history::History,
    live::LiveState,
    native_events::RolloutWatch,
    paths::Paths,
    session::Session,
    BridgeError, Result,
};
use futures_util::{future::BoxFuture, future::Shared, FutureExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Weak,
    },
    time::Duration,
};
use tokio::sync::{watch, Mutex, Notify, RwLock};
use tokio_util::{sync::CancellationToken, task::TaskTracker};

mod text_queue;

#[derive(Clone, Default, Debug)]
pub struct LiveView {
    pub epoch: String,
    pub snapshot: Option<Arc<Value>>,
    pub text_update: Option<Arc<Value>>,
    pub revision: u64,
    pub queue: Option<Value>,
    pub queue_error: Option<String>,
    pub error: Option<String>,
    pub owner: Option<String>,
}
pub struct Follow {
    finished: AtomicBool,
    pub updates: watch::Sender<LiveView>,
    pub state: RwLock<LiveState>,
    connection: RwLock<Option<Arc<AppServerConnection>>>,
    refresh: Notify,
}

type NativeReadFuture = Shared<BoxFuture<'static, Result<Value>>>;
type NativeReads = std::sync::Mutex<HashMap<(String, String), Weak<NativeReadFuture>>>;

#[derive(Default)]
struct QueueState {
    dispatches: HashMap<String, QueueDispatch>,
    text: text_queue::TextQueue,
}

#[derive(Default, Deserialize)]
pub(crate) struct ChannelActivity {
    #[serde(skip)]
    pub running: HashSet<String>,
    #[serde(rename = "pending")]
    pub waiting: HashSet<String>,
}

enum ChannelThreadStatus {
    Idle,
    Running,
    Waiting,
    Inactive,
}

struct ChannelThread {
    status: ChannelThreadStatus,
    uses_channel: bool,
}

const CHANNEL_READ_TIMEOUT: Duration = Duration::from_secs(5);

enum QueueDispatch {
    Unconfirmed,
    Steered,
}

struct NativeRead<'a> {
    reads: &'a NativeReads,
    key: (String, String),
    future: Option<Arc<NativeReadFuture>>,
}

impl Drop for NativeRead<'_> {
    fn drop(&mut self) {
        let mut reads = self.reads.lock().unwrap();
        let future = self.future.take().unwrap();
        let completed = future.peek().is_some();
        let current = reads
            .get(&self.key)
            .is_some_and(|read| read.ptr_eq(&Arc::downgrade(&future)));
        // 在同一把锁内释放等待者，避免并发取消各自看到对方仍在等待。
        drop(future);
        // 结果只属于本次等待；取消最后一个等待者时也释放原 RPC。
        if current && (completed || reads.get(&self.key).and_then(Weak::upgrade).is_none()) {
            reads.remove(&self.key);
        }
    }
}

pub struct Desktop {
    tasks: TaskTracker,
    pub paths: Paths,
    pub history: Arc<History>,
    pub session: Arc<Session>,
    owns_session: bool,
    catalog_hydration: Mutex<()>,
    native_threads: RwLock<HashMap<String, Value>>,
    native_reads: NativeReads,
    catalog_instance: Mutex<Option<String>>,
    catalog: std::sync::Mutex<
        HashMap<crate::catalog::CatalogWindow, Arc<crate::catalog::CatalogFollow>>,
    >,
    follows: std::sync::Mutex<HashMap<String, Arc<Follow>>>,
    queue_locks: Mutex<HashMap<String, Arc<Mutex<QueueState>>>>,
    cancel: CancellationToken,
    pub last_native_error: RwLock<Option<String>>,
}

impl Desktop {
    pub fn new(paths: Paths, history: Arc<History>) -> Arc<Self> {
        Self::build(paths.clone(), history, Session::new(paths), true)
    }
    pub fn with_session(paths: Paths, history: Arc<History>, session: Arc<Session>) -> Arc<Self> {
        Self::build(paths, history, session, false)
    }
    fn build(
        paths: Paths,
        history: Arc<History>,
        session: Arc<Session>,
        owns_session: bool,
    ) -> Arc<Self> {
        Arc::new(Self {
            tasks: TaskTracker::new(),
            paths,
            history,
            session,
            owns_session,
            catalog_hydration: Mutex::new(()),
            native_threads: RwLock::new(HashMap::new()),
            native_reads: std::sync::Mutex::new(HashMap::new()),
            catalog_instance: Mutex::new(None),
            catalog: std::sync::Mutex::new(HashMap::new()),
            follows: std::sync::Mutex::new(HashMap::new()),
            queue_locks: Mutex::new(HashMap::new()),
            cancel: CancellationToken::new(),
            last_native_error: RwLock::new(None),
        })
    }
    pub async fn sync_status(&self) -> Value {
        let status = self.session.status();
        if (!crate::runtime::SHARED_RUNTIME_SUPPORTED || !crate::native::eligible(&self.paths))
            && status["native"] != true
        {
            return json!({"state":"history-only","message":"本版本仅提供本机历史阅读；任务操作请在官方 Codex 完成。"});
        }
        if status["connected"] != true {
            return json!({"state":"waiting","message":self.last_native_error.read().await.as_deref().unwrap_or("桌面未接入，已保存的历史仍可阅读。")});
        }
        match self.last_native_error.read().await.as_ref() {
            None if status["controls"] == true && self.session.capabilities()["images"] == true => {
                json!({"state":"connected","message":"已连接官方桌面，支持原生图片、手机回复、审批、停止和官方队列。"})
            }
            None if status["controls"] == true => {
                json!({"state":"partial","message":"文字和官方队列已连接。需要发送图片时，请等任务和队列结束，退出 Codex 后点“重新连接”。"})
            }
            None if cfg!(windows) => {
                json!({"state":"partial","message":"可以发送文字和管理文字队列。需要图片或官方队列时，请等任务和队列结束，退出 Codex 后点“重新连接”。下次直接打开 Codex Mobile，让它启动 Codex 即可。"})
            }
            None => {
                json!({"state":"partial","message":"可以发送文字和管理文字队列。图片和官方队列待接入。"})
            }
            Some(error) => json!({"state":"error","message":error}),
        }
    }
    pub(crate) fn subscribe_catalog(
        self: &Arc<Self>,
        window: crate::catalog::CatalogWindow,
    ) -> Result<watch::Receiver<crate::catalog::CatalogView>> {
        let mut current = self.catalog.lock().unwrap();
        if let Some(follow) = current
            .get(&window)
            .filter(|follow| !follow.finished.load(Ordering::Acquire))
        {
            return Ok(follow.updates.subscribe());
        }
        let watcher = crate::native_events::CatalogWatch::open(&self.paths.codex_home)
            .ok_or_else(|| BridgeError::unavailable("目录变化监听不可用，请刷新目录。"))?;
        let (follow, receiver) = crate::catalog::CatalogFollow::new(window.clone());
        current.insert(window, follow.clone());
        self.tasks
            .spawn(follow.run(self.clone(), watcher, self.cancel.clone()));
        Ok(receiver)
    }
    pub(crate) fn release_catalog(&self, follow: &crate::catalog::CatalogFollow) -> bool {
        let mut current = self.catalog.lock().unwrap();
        if follow.updates.receiver_count() != 0 {
            return false;
        }
        follow.finished.store(true, Ordering::Release);
        if current
            .get(&follow.window)
            .is_some_and(|current| std::ptr::eq(current.as_ref(), follow))
        {
            current.remove(&follow.window);
        }
        true
    }
    pub async fn probe(&self) -> Result<()> {
        if !crate::native::eligible(&self.paths) {
            return Err(
                BridgeError::unavailable("此环境未开放桌面控制，保留历史阅读。").before_send(),
            );
        }
        let result = async {
            let connection = self.session.connect().await?;
            if !connection.is_native() {
                self.session.require("readLive")?;
                connection.rpc("thread/loaded/list", json!({})).await?;
            }
            Ok(())
        }
        .await;
        *self.last_native_error.write().await = result
            .as_ref()
            .err()
            .map(|error: &BridgeError| error.message.clone());
        result
    }
    pub(crate) async fn apply_catalog_status(&self, page: &mut Value) -> Result<()> {
        if self.session.capabilities()["readLive"] != true {
            return Ok(());
        }
        let rows = page["threads"].as_array().unwrap();
        if rows.is_empty() {
            return Ok(());
        }
        let connection = self.session.connect().await?;
        if connection.is_native() {
            return Ok(());
        }
        let ids: Vec<_> = rows.iter().map(|row| row["id"].clone()).collect();
        let mut statuses = HashMap::new();
        // 目录身份与分页沿用历史来源；当前运行状态一次批量读取，不依赖是否打开聊天。
        for batch in ids.chunks(100) {
            let response = connection
                .rpc(
                    "thread/list",
                    json!({"includedThreadIds":batch,"limit":100,"useStateDbOnly":true,
                        "sourceKinds":["cli","vscode"],"archived":false}),
                )
                .await?;
            let entries = response["data"]
                .as_array()
                .ok_or_else(|| BridgeError::unavailable("官方聊天状态格式无法识别。"))?;
            for entry in entries {
                let Some(id) = entry["id"].as_str() else {
                    return Err(BridgeError::unavailable("官方聊天状态缺少编号。"));
                };
                if !batch.iter().any(|value| value == id) {
                    continue;
                }
                let status = &entry["status"];
                if !status.is_string() && !status["type"].is_string() {
                    return Err(BridgeError::unavailable("官方聊天状态格式无法识别。"));
                }
                statuses.insert(id.to_owned(), status.clone());
            }
        }
        for row in page["threads"].as_array_mut().unwrap() {
            if let Some(status) = row["id"].as_str().and_then(|id| statuses.remove(id)) {
                row["status"] = status;
            }
        }
        Ok(())
    }
    pub async fn tools_call(
        &self,
        tool: &str,
        args: Value,
        thread: Option<&str>,
        request_id: Option<&str>,
    ) -> Result<Value> {
        if ![
            "list_threads",
            "list_projects",
            "navigate_to_codex_page",
            "read_thread",
        ]
        .contains(&tool)
        {
            return Err(BridgeError::invalid("该桌面操作未开放。").before_send());
        }
        let thread = thread.filter(|id| !id.is_empty()).ok_or_else(|| {
            BridgeError::unavailable("桌面工具需要明确的目标聊天；不会创建或借用控制聊天。")
                .before_send()
        })?;
        self.session.require("readLive")?;
        let connection = self.session.connect().await?;
        self.check_instance(&connection).await;
        let payload = if let Some(native) = connection.native_tools() {
            self.native_read(&native, thread).await?;
            native.call_tool(thread, tool, args, request_id).await?
        } else {
            self.require_route(&connection, thread).await?;
            let result = connection
                .request(
                    "mcpServer/tool/call",
                    json!({"threadId":thread,"server":"codex_app","tool":tool,"arguments":args}),
                    Duration::from_secs(60),
                )
                .await?;
            let text = result["content"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|item| item["type"] == "text")
                .filter_map(|item| item["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n");
            if result["isError"] == true {
                return Err(BridgeError::unavailable(if text.is_empty() {
                    "Codex 桌面端未接受请求。".into()
                } else {
                    text
                }));
            }
            let payload = if let Some(value) = result
                .get("structuredContent")
                .filter(|value| value.is_object())
            {
                value.clone()
            } else {
                serde_json::from_str(&text).map_err(|_| {
                    BridgeError::unavailable(
                        "Codex 桌面端返回了无法识别的结果，请刷新确认操作结果。",
                    )
                })?
            };
            payload
        };
        if tool == "list_threads" {
            let mut threads = self.native_threads.write().await;
            let mut changed = Vec::new();
            for field in ["pinnedThreads", "threads"] {
                for thread in payload[field].as_array().into_iter().flatten() {
                    if thread["kind"] == "codex" && thread["hostId"] == "local" {
                        if let Some(id) = thread["id"].as_str() {
                            if threads.get(id).and_then(|old| old.get("projectId"))
                                != thread.get("projectId")
                            {
                                changed.push(id.to_string());
                            }
                            threads.insert(id.into(), thread.clone());
                        }
                    }
                }
            }
            drop(threads);
            // 项目归属属于聊天元数据，也必须推进版本，避免被当作仅队列变化跳过。
            let follows = self.follows.lock().unwrap();
            for id in changed {
                if let Some(follow) = follows.get(&id) {
                    follow.updates.send_modify(|view| {
                        view.revision += 1;
                        view.text_update = None;
                    });
                }
            }
        }
        Ok(payload)
    }
    async fn native_read(&self, connection: &Arc<AppServerConnection>, id: &str) -> Result<Value> {
        if uuid::Uuid::parse_str(id).is_err() {
            return Err(BridgeError::invalid("聊天编号无效。").before_send());
        }
        let key = (connection.id.clone(), id.to_owned());
        let future = {
            let mut reads = self.native_reads.lock().unwrap();
            if let Some(read) = reads
                .get(&key)
                .and_then(Weak::upgrade)
                .filter(|read| read.peek().is_none())
            {
                read
            } else {
                let connection = connection.clone();
                let id = id.to_owned();
                let read = Arc::new(async move {
                    let payload = connection.call_tool(&id, "read_thread", json!({
                        "threadId":id,"hostId":"local","turnLimit":5,"includeOutputs":false,"maxOutputCharsPerItem":20000,
                    }), None).await.map_err(BridgeError::before_send)?;
                    if payload["schemaVersion"] != 1
                        || payload["thread"]["id"] != id
                        || payload["thread"]["kind"] != "codex"
                        || payload["thread"]["hostId"] != "local"
                        || !payload["turns"].is_array()
                    {
                        return Err(BridgeError::new(403, "官方桌面未确认此聊天的本机归属，保留历史阅读。").before_send());
                    }
                    Ok(payload)
                }.boxed().shared());
                reads.insert(key.clone(), Arc::downgrade(&read));
                read
            }
        };
        let read = NativeRead {
            reads: &self.native_reads,
            key,
            future: Some(future),
        };
        let payload = read.future.as_ref().unwrap().as_ref().clone().await?;
        drop(read);
        if !connection.is_alive() || !connection.owner_valid() {
            return Err(BridgeError::unavailable("官方桌面连接已失效，请重新连接。").before_send());
        }
        self.native_threads
            .write()
            .await
            .insert(id.into(), payload["thread"].clone());
        Ok(payload)
    }
    pub async fn scoped_projects(self: &Arc<Self>, source: &str) -> Result<Vec<Value>> {
        self.authorize(source).await?;
        crate::catalog::normalize_projects(
            self.tools_call("list_projects", json!({}), Some(source), None)
                .await?,
        )
    }
    pub async fn create_chat(
        self: &Arc<Self>,
        source: &str,
        project: &str,
        content: (&str, &[Value]),
        request_id: &str,
        creation: (Option<&str>, Option<&Destination>),
        selection: &MessageModel,
    ) -> Result<Value> {
        let (title, channel) = creation;
        let (prompt, images) = content;
        self.session.require("create")?;
        let projects = self
            .scoped_projects(source)
            .await
            .map_err(BridgeError::before_send)?;
        if !projects.iter().any(|row| row["projectId"] == project) {
            return Err(BridgeError::invalid("该官方本机项目已不可用，请重新选择。").before_send());
        }
        let control = self.session.connect().await?;
        if channel.is_some() && control.initialized["codexMobileChannelBinding"] != true {
            return Err(
                BridgeError::unavailable("请先连接支持首轮渠道选择的官方桌面。").before_send(),
            );
        }
        if channel.is_some_and(|c| c.channel_key_id.is_some())
            && control.initialized["codexMobileChannelKeys"] != true
        {
            return Err(
                BridgeError::unavailable("请重启 Codex 后再为新聊天指定 Key。").before_send(),
            );
        }
        if !images.is_empty() {
            self.session.require("images")?;
        }
        let connection = control
            .native_tools()
            .ok_or_else(|| BridgeError::unavailable("新建需要官方原生桌面入口。").before_send())?;
        let creation_prompt = if prompt.is_empty() {
            "请查看这些图片。"
        } else {
            prompt
        };
        // 旧代理仅支持图片或渠道登记，单独连接 App Tools 时没有共享首轮可改写。
        let native_input = !images.is_empty()
            || (!control.is_native()
                && control.initialized["codexMobileNativeTextCreation"] == true);
        let parent_turn_id =
            (native_input || channel.is_some()).then(|| format!("mobile-operation-{request_id}"));
        if let Some(parent) = &parent_turn_id {
            let mut prepare = json!({
                "parentTurnId":parent, "sourceThreadId":source, "prompt":creation_prompt,
                "channelId":channel.map(|c| &c.channel_id), "messageId":request_id,
                "input":native_input.then(|| Self::input(prompt, images)),
            });
            if let Some(key) = channel.and_then(|c| c.channel_key_id.as_ref()) {
                prepare["channelKeyId"] = json!(key);
            }
            let registration = control
                .rpc("codexMobile/createImage/prepare", prepare)
                .await
                .map_err(BridgeError::before_send)?;
            if registration["prepared"] != true {
                return Err(
                    BridgeError::unavailable("官方桌面未确认首轮登记，未创建聊天。").before_send(),
                );
            }
        }
        let mut args = json!({
            "prompt":creation_prompt, "target":{"type":"project","projectId":project,"environment":{"type":"local"}},
        });
        if let Some(title) = title {
            args["title"] = json!(title);
        }
        selection.apply(&mut args);
        let result = connection
            .call_tool(source, "create_thread", args, Some(request_id))
            .await?;
        let id = result["threadId"]
            .as_str()
            .filter(|id| uuid::Uuid::parse_str(id).is_ok());
        if result["hostId"] != "local" || id.is_none() || result.get("clientThreadId").is_some() {
            return Err(BridgeError::unavailable(
                "创建尚未返回正式本机聊天 ID，请在桌面核对；不会再次创建。",
            ));
        }
        if let Some(parent) = parent_turn_id {
            // 官方已返回正式聊天，核对请求自身断线也不能把整次创建记成未投递。
            let receipt = control
                .rpc(
                    "codexMobile/createImage/finish",
                    json!({"parentTurnId":parent}),
                )
                .await;
            if !receipt.is_ok_and(|value| value["threadId"].as_str() == id) {
                return Err(BridgeError::unavailable(
                    "官方桌面尚未确认首轮请求，请核对原聊天；不会重复创建。",
                ));
            }
        }
        Ok(json!({"status":"created","threadId":id,"firstTurnAccepted":false}))
    }
    pub async fn browser_inventory(self: &Arc<Self>, thread: &str) -> Result<Value> {
        self.session.require("contextBrowser")?;
        let (_, connection) = self.connected_follow(thread).await?;
        connection.request(
            "mcpServer/tool/call",
            json!({"threadId":thread,"server":"cua_repl","tool":"js","arguments":{"code":"await cua.getState();","title":"Reading browser tabs"}}),
            Duration::from_secs(60),
        ).await
    }
    pub async fn manage_thread(
        self: &Arc<Self>,
        id: &str,
        action: &str,
        input: Value,
    ) -> Result<Value> {
        let (capability, tool, field) = match action {
            "rename" => ("threadRename", "set_thread_title", "title"),
            "pin" => ("threadPin", "set_thread_pinned", "pinned"),
            "read" => ("threadReadState", "set_thread_read_state", "read"),
            "archive" => ("threadArchive", "set_thread_archived", "archived"),
            "delete" => ("threadDelete", "delete_thread", "confirm"),
            _ => return Err(BridgeError::invalid("聊天操作无效。").before_send()),
        };
        self.session.require(capability)?;
        let mut args = json!({"threadId":id,"source":"codex"});
        let value = &input[field];
        match action {
            "rename" => {
                let title = value
                    .as_str()
                    .map(str::trim)
                    .filter(|title| !title.is_empty() && title.chars().count() <= 200)
                    .ok_or_else(|| {
                        BridgeError::invalid("聊天标题须为 1 到 200 字。").before_send()
                    })?;
                args[field] = json!(title);
            }
            "pin" | "archive" | "read" if value.is_boolean() => args[field] = value.clone(),
            "delete" if value == "delete-thread" => {}
            _ => return Err(BridgeError::invalid("请明确确认本次聊天操作。").before_send()),
        }
        if action == "archive" || action == "delete" {
            args["hostId"] = json!("local");
            if (action == "delete" || args["archived"] == true) && self.has_queued_text(id).await {
                return Err(BridgeError::new(
                    409,
                    "请等电脑代排的消息发完或先取消，再归档或删除聊天。",
                )
                .before_send());
            }
        }
        let connection = self.session.connect().await?;
        if matches!(action, "archive" | "delete") && !connection.is_native() {
            // 归档和删除会关闭目标聊天的 MCP；两端统一走同实例 App Server，
            // 回执不依赖即将关闭的聊天，已归档聊天也可以恢复或明确确认后删除。
            let metadata = self.history.metadata(id, false)?;
            if metadata["archived"] != true {
                self.require_route(&connection, id).await?;
            }
            let thread = connection
                .rpc("thread/read", json!({"threadId":id}))
                .await?;
            if thread["thread"]["id"] != id {
                return Err(BridgeError::unavailable("官方桌面未确认当前聊天。").before_send());
            }
            let method = match action {
                "delete" => "thread/delete",
                _ if args["archived"] == true => "thread/archive",
                _ => "thread/unarchive",
            };
            let mut targets = vec![id.to_owned()];
            if action == "delete" {
                // 与官方删除入口一致，先收集活动及归档的附属聊天，再从子级删除。
                let mut index = 0;
                while index < targets.len() {
                    for archived in [false, true] {
                        let mut cursor = Value::Null;
                        loop {
                            let page = connection
                                .rpc(
                                    "thread/list",
                                    json!({
                                        "attachedToThreadId":targets[index],"archived":archived,
                                        "cursor":cursor,"limit":100,"useStateDbOnly":true,
                                    }),
                                )
                                .await
                                .map_err(BridgeError::before_send)?;
                            let rows = page["data"].as_array().ok_or_else(|| {
                                BridgeError::unavailable("官方附属聊天清单无法识别，尚未删除。")
                                    .before_send()
                            })?;
                            for row in rows {
                                let child = row["id"]
                                    .as_str()
                                    .filter(|id| uuid::Uuid::parse_str(id).is_ok())
                                    .ok_or_else(|| {
                                        BridgeError::unavailable("官方附属聊天编号无效，尚未删除。")
                                            .before_send()
                                    })?;
                                if !targets.iter().any(|id| id == child) {
                                    targets.push(child.to_owned());
                                }
                            }
                            cursor = page["nextCursor"].clone();
                            if cursor.is_null() {
                                break;
                            }
                        }
                    }
                    index += 1;
                }
            }
            for target in targets.into_iter().rev() {
                connection.rpc(method, json!({"threadId":target})).await?;
            }
            self.native_threads.write().await.remove(id);
            if let Some(follow) = self.follows.lock().unwrap().get(id) {
                follow.refresh.notify_one();
            }
            return Ok(if action == "delete" {
                json!({"threadId":id,"deleted":true})
            } else {
                json!({"threadId":id,"archived":args["archived"]})
            });
        }
        let native = connection
            .native_tools()
            .ok_or_else(|| BridgeError::unavailable("官方桌面消息连接已断开。").before_send())?;
        self.require_route(&native, id).await?;
        let result = native.call_tool(id, tool, args.clone(), None).await?;
        if result["threadId"] != id
            || match action {
                "delete" => result["deleted"] != true,
                _ => result[field] != args[field],
            }
        {
            return Err(BridgeError::unavailable(
                "官方桌面尚未确认操作完成，请重新读取聊天状态。",
            ));
        }
        self.native_threads.write().await.remove(id);
        if let Some(follow) = self.follows.lock().unwrap().get(id) {
            follow.refresh.notify_one();
        }
        Ok(result)
    }
    pub async fn project_assignment(&self, id: &str) -> Option<Value> {
        self.native_threads
            .read()
            .await
            .get(id)
            .and_then(|thread| thread.get("projectId").cloned())
    }
    pub async fn metadata(self: &Arc<Self>, id: &str) -> Result<Value> {
        match self.history.metadata(id, false) {
            Ok(metadata) => Ok(metadata),
            Err(error)
                if error.status == 404 && self.session.capabilities()["readLive"] == true =>
            {
                self.authorize(id).await?;
                self.native_threads
                    .read()
                    .await
                    .get(id)
                    .cloned()
                    .ok_or(error)
            }
            Err(error) => Err(error),
        }
    }
    async fn hydrate_project_assignment(&self, id: &str) -> Result<()> {
        if self.project_assignment(id).await.is_some() {
            return Ok(());
        }
        // Several cold chats share this catalog read. Native IDs cannot be
        // derived from cwd or App Server's separate canonical project IDs.
        let _guard = self.catalog_hydration.lock().await;
        if self.project_assignment(id).await.is_some() {
            return Ok(());
        }
        let mut cursor: Option<String> = None;
        loop {
            let mut args = json!({"mode":"history","source":"codex","hostId":"local","archived":false,"limit":50});
            if let Some(cursor) = &cursor {
                args["cursor"] = json!(cursor);
            }
            let page = self
                .tools_call("list_threads", args, Some(id), None)
                .await?;
            if self.project_assignment(id).await.is_some() {
                return Ok(());
            }
            cursor = page["nextCursor"].as_str().map(str::to_owned);
            if cursor.is_none() {
                return Ok(());
            }
        }
    }
    pub async fn projects(&self) -> Result<Vec<Value>> {
        crate::catalog::projects(self).await
    }
    async fn check_instance(&self, connection: &AppServerConnection) {
        let mut instance = self.catalog_instance.lock().await;
        if *instance != connection.runtime_id() {
            self.native_threads.write().await.clear();
            *instance = connection.runtime_id();
        }
    }
    pub async fn authorize(self: &Arc<Self>, id: &str) -> Result<()> {
        self.session.require("readLive")?;
        let connection = self.session.connect().await?;
        if let Some(native) = connection.native_tools() {
            self.check_instance(&connection).await;
            self.native_read(&native, id).await?;
            return Ok(());
        }
        self.authorize_on(&connection, id).await
    }
    async fn authorize_on(&self, connection: &Arc<AppServerConnection>, id: &str) -> Result<()> {
        self.check_instance(connection).await;
        self.require_route(connection, id).await?;
        if let Some(native) = connection.native_tools() {
            self.native_read(&native, id).await?;
            return Ok(());
        }
        self.hydrate_project_assignment(id).await?;
        if !self.native_threads.read().await.contains_key(id) {
            return Err(BridgeError::new(
                403,
                "当前桌面目录没有确认此聊天属于 local，只能查看已保存历史。",
            )
            .before_send());
        }
        Ok(())
    }
    async fn require_route(&self, connection: &Arc<AppServerConnection>, id: &str) -> Result<()> {
        if connection.is_native() {
            self.native_read(connection, id).await?;
            return Ok(());
        }
        let mut route = connection
            .rpc("codexMobile/thread/route", json!({"threadId":id}))
            .await
            .map_err(BridgeError::before_send)?;
        if route["available"] == false && connection.native_tools().is_some() {
            // 经同一控制连接读取官方归属，让代理能确认尚未加载的历史聊天。
            if !connection.has_mcp_tools() {
                connection
                    .bind_mcp_tools()
                    .await
                    .map_err(BridgeError::before_send)?;
            }
            self.native_read(connection, id).await?;
            route = connection
                .rpc("codexMobile/thread/route", json!({"threadId":id}))
                .await
                .map_err(BridgeError::before_send)?;
        }
        if route["threadId"] != id
            || route["instanceId"].as_str() != connection.runtime_id().as_deref()
            || route["available"] != true
        {
            return Err(BridgeError::unavailable(
                "此聊天不由当前桌面 App Server 执行；已保存历史可阅读，操作请使用官方桌面入口。",
            )
            .before_send());
        }
        Ok(())
    }
    fn follow(
        self: &Arc<Self>,
        follows: &mut HashMap<String, Arc<Follow>>,
        id: &str,
    ) -> Arc<Follow> {
        if let Some(follow) = follows.get(id) {
            return follow.clone();
        }
        let (updates, _) = watch::channel(LiveView {
            epoch: uuid::Uuid::new_v4().to_string(),
            ..LiveView::default()
        });
        let follow = Arc::new(Follow {
            finished: AtomicBool::new(false),
            updates,
            state: RwLock::new(LiveState::default()),
            connection: RwLock::new(None),
            refresh: Notify::new(),
        });
        follows.insert(id.to_string(), follow.clone());
        self.start_follow(id, follow.clone());
        follow
    }
    fn start_follow(self: &Arc<Self>, id: &str, follow: Arc<Follow>) {
        let this = self.clone();
        let thread = id.to_string();
        self.tasks.spawn(async move {
            this.follow_loop(thread, follow).await;
        });
    }
    pub fn subscribe(self: &Arc<Self>, id: &str) -> watch::Receiver<LiveView> {
        let mut follows = self.follows.lock().unwrap();
        let follow = self.follow(&mut follows, id);
        let receiver = follow.updates.subscribe();
        // 只有新订阅恢复已结束任务；复用广播，让仍在线的其他手机一起恢复。
        if follow.finished.swap(false, Ordering::AcqRel) {
            self.start_follow(id, follow);
        }
        receiver
    }
    async fn connected_follow(
        self: &Arc<Self>,
        id: &str,
    ) -> Result<(Arc<Follow>, Arc<AppServerConnection>)> {
        self.authorize(id).await?;
        let expected = self
            .session
            .connect()
            .await
            .map_err(BridgeError::before_send)?;
        if !expected.is_native() {
            self.require_route(&expected, id).await?;
        }
        let follow = self.follow(&mut self.follows.lock().unwrap(), id);
        let mut changes = follow.updates.subscribe();
        if follow
            .connection
            .read()
            .await
            .as_ref()
            .is_some_and(|connection| connection.id != expected.id)
        {
            // 原生轮询可能仍持有旧管道，唤醒后等待同一控制连接完成快照。
            follow.refresh.notify_one();
        }
        tokio::time::timeout(Duration::from_secs(30), async {
            loop {
                if !expected.is_alive() {
                    return Err(
                        BridgeError::unavailable("聊天连接已变化，请重新同步。").before_send()
                    );
                }
                if let Some(connection) = follow
                    .connection
                    .read()
                    .await
                    .as_ref()
                    .filter(|connection| connection.id == expected.id && connection.is_alive())
                    .cloned()
                {
                    return Ok((follow.clone(), connection));
                }
                let view = changes.borrow().clone();
                if let Some(error) = view.error {
                    return Err(BridgeError::unavailable(error).before_send());
                }
                changes
                    .changed()
                    .await
                    .map_err(|_| BridgeError::unavailable("聊天连接已关闭。").before_send())?;
            }
        })
        .await
        .map_err(|_| BridgeError::unavailable("等待聊天同步超时，请检查桌面连接。").before_send())?
    }
    async fn publish(follow: &Follow) {
        let mut state = follow.state.write().await;
        follow.updates.send_modify(|view| {
            view.text_update = view
                .snapshot
                .as_mut()
                .filter(|_| state.has_text_update())
                .map(|snapshot| Arc::new(state.text_update(Arc::make_mut(snapshot))));
            if view.text_update.is_none() {
                view.snapshot = Some(Arc::new(state.published_snapshot()));
            }
            view.revision += 1;
            view.error = None;
        });
    }
    pub async fn snapshot(self: &Arc<Self>, id: &str) -> Result<Value> {
        let connection = self.session.connect().await?;
        if let Some(native) = connection.native_tools() {
            if connection.is_native() || self.require_route(&connection, id).await.is_err() {
                return self.native_snapshot(&native, id, None).await;
            }
        }
        let (follow, _) = self.connected_follow(id).await?;
        let snapshot = follow.state.read().await.snapshot();
        Ok(snapshot)
    }
    async fn follow_loop(self: Arc<Self>, id: String, follow: Arc<Follow>) {
        let mut delay = Duration::from_millis(250);
        let mut failures = 0;
        while !self.cancel.is_cancelled() {
            let attempt = async {
                let connection = self.session.connect().await?;
                self.session.require("readLive")?;
                if let Some(native) = connection.native_tools() {
                    self.check_instance(&connection).await;
                    if connection.is_native() || self.require_route(&connection, &id).await.is_err()
                    {
                        return self.follow_native(&native, &id, &follow).await;
                    }
                }
                self.authorize_on(&connection, &id).await?;
                let mut events = connection.subscribe();
                let (resume, sequence) = connection
                    .rpc_with_sequence(
                        "thread/resume",
                        json!({"threadId":id,"excludeTurns":true,
                    "initialTurnsPage":{"limit":5,"sortDirection":"desc","itemsView":"full"}}),
                    )
                    .await?;
                self.hydrate_project_assignment(&id).await?;
                {
                    let mut state = follow.state.write().await;
                    state.hydrate(&resume, &connection.id, sequence)?;
                    // 重入也以当前连接的待处理请求为准，不保留退出期间已结束的卡片。
                    state.requests.clear();
                    for request in connection.pending_requests(&id) {
                        state.server_request(&connection.id, request);
                    }
                }
                *follow.connection.write().await = Some(connection.clone());
                follow.updates.send_if_modified(|view| {
                    if view.owner.as_deref() == Some(&connection.id) && view.error.is_none() {
                        return false;
                    }
                    if view.owner.as_deref() != Some(&connection.id) && !view.has_queued_text() {
                        view.queue = None;
                        view.queue_error = None;
                    }
                    view.owner = Some(connection.id.clone());
                    view.error = None;
                    true
                });
                Self::publish(&follow).await;
                // 队列读取与正文通知并行，慢回执不能挡住任务完成或流式正文。
                let mut queue_read = Some(Self::refresh_queue(&connection, &id, &follow).boxed());
                let mut flush = tokio::time::interval(Duration::from_millis(16));
                let mut idle = tokio::time::interval(Duration::from_secs(1));
                idle.tick().await;
                let mut dirty = false;
                let mut queue_dirty = false;
                let mut streaming_item = None;
                loop {
                    if queue_dirty && queue_read.is_none() {
                        queue_dirty = false;
                        queue_read = Some(Self::refresh_queue(&connection, &id, &follow).boxed());
                    }
                    tokio::select! {
                        _=idle.tick()=>{
                            // 先撤销可用连接，再等待退订；重入者等待下一次同步，不能复用退出中的连接。
                            let mut current = follow.connection.write().await;
                            let unused = follow.updates.receiver_count()==0 && Arc::strong_count(&follow)<=2;
                            if unused { *current = None; }
                            drop(current);
                            if unused {
                                connection.request("thread/unsubscribe",json!({"threadId":id}),Duration::from_secs(5)).await?;
                                return Ok(());
                            }
                        },
                        _=self.cancel.cancelled()=>return Ok::<(),BridgeError>(()),
                        _=flush.tick(),if dirty=>{
                            if dirty { dirty=false;Self::publish(&follow).await; }
                        },
                        _=async { queue_read.as_mut().unwrap().await },if queue_read.is_some()=>{
                            queue_read=None;
                        },
                        event=events.recv()=>{
                            match event {
                                Ok(AppServerEvent::Notification{message,sequence,..})=>{
                                    if message["method"]=="codexMobile/resync" { return Ok(()); }
                                    if message["params"]["threadId"]!=id { continue; }
                                    if message["method"]=="thread/queue/changed" { queue_dirty=true; }
                                    let applied = follow.state.write().await.apply(&message,sequence);
                                    if applied {
                                        dirty = true;
                                        let method = message["method"].as_str().unwrap_or("");
                                        let item = (message["params"]["turnId"].clone(), message["params"]["itemId"].clone());
                                        let delta = method.ends_with("Delta") || method.ends_with("/delta");
                                        let immediate = !delta || streaming_item.as_ref() != Some(&item);
                                        streaming_item = delta.then_some(item);
                                        if immediate {
                                            dirty = false;
                                            Self::publish(&follow).await;
                                            flush.reset_after(Duration::from_millis(16));
                                        }
                                    }
                                },
                                Ok(AppServerEvent::ServerRequest{connection_id,message,..})=>{
                                    if message["params"]["threadId"]==id {
                                        follow.state.write().await.server_request(&connection_id,message);
                                        dirty = false;
                                        Self::publish(&follow).await;
                                    }
                                },
                                Ok(AppServerEvent::Disconnected{error,..})=>return Err(error),
                                // 事件缺口只需沿同一 Follow 补快照，不把仍在线的连接公布为失败。
                                Err(tokio::sync::broadcast::error::RecvError::Lagged(_))=>return Ok(()),
                                Err(_)=>return Err(BridgeError::unavailable("聊天连接已断开。")),
                            }
                        }
                    }
                }
            };
            let attempt =
                tokio::select! { _=self.cancel.cancelled()=>Ok(()), result=attempt=>result };
            if follow.connection.write().await.take().is_some() {
                failures = 0;
                delay = Duration::from_millis(250);
            }
            if self.cancel.is_cancelled() {
                break;
            }
            if attempt.is_ok() {
                let mut follows = self.follows.lock().unwrap();
                if follows
                    .get(&id)
                    .is_some_and(|current| Arc::ptr_eq(current, &follow))
                {
                    // 仍有消费者时沿同一 Follow 补快照或重新订阅；彻底空闲才移除。
                    if follow.updates.receiver_count() > 0 || Arc::strong_count(&follow) > 2 {
                        continue;
                    }
                    follows.remove(&id);
                }
                break;
            }
            let terminal = attempt
                .as_ref()
                .is_err_and(|error| error.rpc_error.is_some() || error.status == 403);
            failures += 1;
            let error = attempt
                .err()
                .map(|error| error.message)
                .unwrap_or_else(|| "正在重新连接聊天。".into());
            {
                // 终止和新订阅共用目录锁；公布最终错误后旧任务不再改写状态。
                let _follows = self.follows.lock().unwrap();
                let finished = terminal || failures >= 3;
                if finished {
                    follow.finished.store(true, Ordering::Release);
                }
                follow.updates.send_modify(|view| {
                    view.owner = None;
                    view.error = Some(error.clone());
                    if let Some(snapshot) = view.snapshot.as_mut() {
                        Arc::make_mut(snapshot)["connection"] = json!("history");
                    }
                });
                if finished {
                    return;
                }
            }
            tokio::select! {_=self.cancel.cancelled()=>break,_=tokio::time::sleep(delay)=>{}}
            delay = (delay * 2).min(Duration::from_secs(3));
        }
        let _follows = self.follows.lock().unwrap();
        follow.finished.store(true, Ordering::Release);
    }
    async fn follow_native(
        &self,
        connection: &Arc<AppServerConnection>,
        id: &str,
        follow: &Arc<Follow>,
    ) -> Result<()> {
        let mut events = connection.subscribe();
        let initial = self.native_snapshot(connection, id, None).await?;
        *follow.connection.write().await = Some(connection.clone());
        Self::publish_native(follow, &connection.id, initial);

        let mut rollout: Option<RolloutWatch> = None;
        // 首次校验通过后安装监听，再读取一次以衔接监听开始前的写入。
        let mut refresh = tokio::time::interval(Duration::from_secs(2));
        let mut idle = tokio::time::interval(Duration::from_secs(1));
        idle.tick().await;
        loop {
            let history_ready = tokio::select! {
                _ = idle.tick() => {
                    let mut follows = self.follows.lock().unwrap();
                    if follow.updates.receiver_count() == 0 && Arc::strong_count(follow) <= 2 {
                        follows.remove(id);
                        return Ok(());
                    }
                    continue;
                }
                event = events.recv() => {
                    if let Ok(AppServerEvent::Disconnected { error, .. }) = event {
                        return Err(error);
                    }
                    if !connection.is_alive() {
                        return Err(BridgeError::unavailable("官方桌面连接已断开。"));
                    }
                    continue;
                }
                _ = refresh.tick() => None,
                _ = follow.refresh.notified() => None,
                valid = async {
                    match rollout.as_mut() {
                        Some(watch) => watch.changed().await,
                        None => std::future::pending().await,
                    }
                } => {
                    if !valid {
                        rollout = None;
                    }
                    // 给官方历史索引留出提交时间，同时启动官方读取。
                    Some(tokio::time::Instant::now() + Duration::from_millis(40))
                }
            };
            if !rollout.as_ref().is_some_and(RolloutWatch::file_exists) {
                rollout = self
                    .history
                    .rollout_path(id)
                    .ok()
                    .flatten()
                    .and_then(RolloutWatch::open);
            }
            let snapshot = self.native_snapshot(connection, id, history_ready).await?;
            Self::publish_native(follow, &connection.id, snapshot);
            let current = self.session.connect().await?;
            if !current.is_native() && self.require_route(&current, id).await.is_ok() {
                return Ok(());
            }
            // 有订阅时仅低频核对未写入会话文件的状态。首轮还没落库时沿用短间隔读取。
            refresh.reset_after(if rollout.is_some() {
                Duration::from_secs(15)
            } else {
                Duration::from_secs(2)
            });
        }
    }
    fn publish_native(follow: &Follow, owner: &str, snapshot: Value) {
        follow.updates.send_if_modified(|view| {
            if view.snapshot.as_deref() == Some(&snapshot)
                && view.error.is_none()
                && view.owner.as_deref() == Some(owner)
            {
                return false;
            }
            view.snapshot = Some(Arc::new(snapshot));
            view.text_update = None;
            view.revision += 1;
            view.error = None;
            if view.owner.as_deref() != Some(owner) && !view.has_queued_text() {
                view.queue = None;
                view.queue_error = None;
            }
            view.owner = Some(owner.to_owned());
            true
        });
    }
    pub async fn live_item(&self, id: &str, item_id: &str) -> Option<Value> {
        let follow = self.follows.lock().unwrap().get(id).cloned()?;
        let state = follow.state.read().await;
        state
            .turns
            .iter()
            .flat_map(|turn| turn["items"].as_array().into_iter().flatten())
            .find(|item| item["id"] == item_id)
            .cloned()
    }
    pub(crate) async fn live_page_before(&self, id: &str, cursor: &Value) -> Option<Value> {
        if cursor["threadId"] != id || cursor["window"] != 1 {
            return None;
        }
        let follow = self.follows.lock().unwrap().get(id).cloned()?;
        let state = follow.state.read().await;
        let turn_index = state
            .turns
            .iter()
            .position(|turn| turn["id"] == cursor["turnId"])?;
        let item_index = if cursor["itemId"].is_null() {
            0
        } else {
            state.turns[turn_index]["items"]
                .as_array()?
                .iter()
                .position(|item| item["id"] == cursor["itemId"])?
        };
        let mut turns = vec![];
        let mut remaining = crate::state::WINDOW_ITEMS + 1;
        for (index, source) in state.turns[..turn_index + usize::from(item_index > 0)]
            .iter()
            .enumerate()
            .rev()
        {
            let source_items = source["items"].as_array()?;
            let end = if index == turn_index {
                item_index
            } else {
                source_items.len()
            };
            let visible: Vec<_> = source_items[..end]
                .iter()
                .rev()
                .filter(|item| {
                    item["type"] != "reasoning"
                        || item["summary"]
                            .as_array()
                            .is_some_and(|summary| !summary.is_empty())
                })
                .take(remaining)
                .collect();
            remaining -= visible.len().max(1);
            let mut turn = Value::Object(
                source
                    .as_object()?
                    .iter()
                    .filter(|(key, _)| key.as_str() != "items")
                    .map(|(key, value)| (key.clone(), value.clone()))
                    .collect(),
            );
            turn["items"] = json!(visible
                .into_iter()
                .rev()
                .map(crate::state::summarize_item)
                .collect::<Vec<_>>());
            if index == turn_index {
                turn["itemsPartial"] = json!(true);
            }
            turns.push(turn);
            if remaining == 0 {
                break;
            }
        }
        turns.reverse();
        let page = json!({"thread":state.thread,"turns":turns});
        Some(crate::state::window_snapshot(page, None))
    }
    pub async fn settings(self: &Arc<Self>, id: &str) -> Result<Value> {
        let (follow, _) = self.connected_follow(id).await?;
        let settings = follow
            .state
            .read()
            .await
            .settings_view(self.history.recent_models()?);
        Ok(settings)
    }
    pub async fn update_settings(self: &Arc<Self>, id: &str, changes: Value) -> Result<Value> {
        self.session.require("settings")?;
        let (follow, connection) = self.connected_follow(id).await?;
        if connection.is_native() {
            return Err(BridgeError::unavailable("此聊天的控制通道尚未就绪。").before_send());
        }
        let mut params = changes.clone();
        params["threadId"] = json!(id);
        if let Some(permission) = changes["permissions"].as_str() {
            for (key, value) in crate::state::permissions(permission)?.as_object().unwrap() {
                params[key] = value.clone();
            }
        }
        if let Some(mode) = params.as_object_mut().unwrap().remove("mode") {
            let state = follow.state.read().await;
            // 由官方按目标模式生成指令，不能把执行指令带进规划模式。
            params["collaborationMode"] = json!({"mode":mode,"settings":{
                "model":changes.get("model").unwrap_or(&state.settings["model"]),
                "reasoning_effort":changes.get("effort").unwrap_or(&state.settings["effort"]),
                "developer_instructions":null
            }});
        }
        connection.rpc("thread/settings/update", params).await?;
        let (snapshot, sequence) = connection.rpc_with_sequence("thread/resume", json!({"threadId":id,
            "excludeTurns":true,"initialTurnsPage":{"limit":5,"sortDirection":"desc","itemsView":"full"}})).await?;
        follow
            .state
            .write()
            .await
            .hydrate(&snapshot, &connection.id, sequence)?;
        Self::publish(&follow).await;
        let settings = follow
            .state
            .read()
            .await
            .settings_view(self.history.recent_models()?);
        for field in ["mode", "model", "effort", "permissions"] {
            if let Some(expected) = changes.get(field) {
                let actual = if field == "permissions" {
                    &settings[field]["mode"]
                } else {
                    &settings[field]
                };
                if actual != expected {
                    return Err(BridgeError::unavailable(
                        "官方回读的设置尚未与本次修改一致，请重新读取后确认。",
                    ));
                }
            }
        }
        Ok(settings)
    }
    pub async fn interrupt(self: &Arc<Self>, id: &str, turn_id: &str) -> Result<Value> {
        self.session.require("interrupt")?;
        let lock = self.queue_lock(id).await;
        let _guard = lock.lock().await;
        let (follow, connection) = self.connected_follow(id).await?;
        if connection.is_native() {
            return Err(BridgeError::unavailable("此聊天的控制通道尚未就绪。").before_send());
        }
        if follow.state.read().await.active_turn() != Some(turn_id) {
            return Err(BridgeError::new(409, "任务已变化，请刷新后再停止。").before_send());
        }
        let goal = connection
            .rpc("thread/goal/get", json!({"threadId":id}))
            .await?;
        let paused = goal["goal"]["status"] == "active";
        if paused {
            connection
                .rpc(
                    "thread/goal/set",
                    json!({"threadId":id,"status":"paused","origin":"user"}),
                )
                .await?;
        }
        connection
            .rpc("turn/interrupt", json!({"threadId":id,"turnId":turn_id}))
            .await
            .map_err(|mut error| {
                if paused {
                    error.before_send = false;
                    error.message = format!("目标已暂停，但停止轮次尚未确认：{}", error.message);
                }
                error
            })?;
        Ok(json!({"ok":true,"goalPaused":paused,"turnId":turn_id}))
    }
    pub async fn resume_turn(self: &Arc<Self>, id: &str, turn_id: &str) -> Result<Value> {
        self.session.require("resume")?;
        let lock = self.queue_lock(id).await;
        let mut state = lock.lock().await;
        let connection = self
            .session
            .connect()
            .await
            .map_err(BridgeError::before_send)?;
        state.text.check_continue(&connection, turn_id)?;
        if connection.is_native() {
            let instance = connection
                .runtime_id()
                .ok_or_else(|| BridgeError::unavailable("没有有效的本机实例。").before_send())?;
            let snapshot = self
                .native_snapshot(&connection, id, None)
                .await
                .map_err(BridgeError::before_send)?;
            if !matches!(text_queue::idle_turn(&snapshot), Some((id, "failed" | "interrupted")) if id == turn_id)
            {
                return Err(BridgeError::new(
                    409,
                    "仅能继续最后一个失败或停止的任务，请刷新确认。",
                )
                .before_send());
            }
            let prompt = format!(
                "请继续本聊天中轮次 {turn_id} 未完成的任务。先核对已有结果，避免重复已经完成的操作；保留原任务约束。"
            );
            self.session.require("send")?;
            let result = self
                .native_send(
                    &connection,
                    id,
                    &prompt,
                    &format!("continue-{}", crate::digest(turn_id)),
                    &MessageModel::default(),
                )
                .await;
            if result.is_ok() {
                state.text.previous = Some((instance, turn_id.to_owned()));
            }
            return result;
        }
        let (follow, connection) = self.connected_follow(id).await?;
        // 结束通知可能先于聊天状态到达，继续前用官方当前状态确认是否仍忙碌。
        let current = connection
            .rpc("thread/read", json!({"threadId":id}))
            .await
            .map_err(BridgeError::before_send)?;
        if current["thread"]["id"] != id {
            return Err(BridgeError::unavailable("官方桌面未确认当前聊天。").before_send());
        }
        {
            let state = follow.state.read().await;
            if current["thread"]["status"] == "active"
                || current["thread"]["status"]["type"] == "active"
                || state.turns.last().is_none_or(|turn| {
                    turn["id"] != turn_id
                        || !matches!(turn["status"].as_str(), Some("failed" | "interrupted"))
                })
            {
                return Err(BridgeError::new(
                    409,
                    "仅能继续最后一个失败或停止的任务，请刷新确认。",
                )
                .before_send());
            }
        }
        if !Self::queue_rows(&connection, id)
            .await
            .map_err(BridgeError::before_send)?
            .is_empty()
        {
            return Err(
                BridgeError::new(409, "请先处理待执行队列，再继续上一任务。").before_send(),
            );
        }
        // 协议没有 turn/resume。保留原轮次，以明确指令开启后续轮次。
        let prompt = format!("请继续本聊天中轮次 {turn_id} 未完成的任务。先核对已有结果，避免重复已经完成的操作；保留原任务约束。");
        connection.rpc("turn/start", json!({"threadId":id,"clientUserMessageId":format!("continue-{}",crate::digest(turn_id)),
            "input":Self::input(&prompt, &[])})).await
    }
    pub async fn reply(
        self: &Arc<Self>,
        id: &str,
        request_id: &str,
        input: &Value,
    ) -> Result<Value> {
        if self.session.capabilities()["native"] == true
            && serde_json::from_str::<Value>(request_id)
                .is_ok_and(|id| id[0] == "request_user_input_async")
        {
            self.session.require("asyncReplies")?;
            let connection = self
                .session
                .connect()
                .await
                .map_err(BridgeError::before_send)?
                .native_tools()
                .ok_or_else(|| BridgeError::unavailable("官方消息通道已断开。").before_send())?;
            let snapshot = self
                .native_snapshot(&connection, id, None)
                .await
                .map_err(BridgeError::before_send)?;
            let turns = snapshot["turns"].as_array().unwrap();
            if input
                .get("skipped")
                .is_some_and(|skipped| skipped != &json!([]))
            {
                return Err(BridgeError::invalid("请完成每个问题后再发送回复。").before_send());
            }
            let prompt = crate::interactions::async_reply(turns, request_id, input)
                .map_err(BridgeError::before_send)?;
            let mut receipt = self
                .send_message(
                    id,
                    &prompt,
                    &format!("reply-{}", crate::digest(request_id)),
                    &[],
                    &MessageModel::default(),
                )
                .await?;
            // 官方接受答案消息不等于原问题已结束；保留两个事实。
            receipt["resolved"] = json!(false);
            receipt["deliveryStatus"] = json!("accepted");
            return Ok(receipt);
        }
        self.session.require("interactions")?;
        let (follow, connection) = self.connected_follow(id).await?;
        if connection.is_native() {
            return Err(BridgeError::unavailable("此审批的原始控制连接已失效。").before_send());
        }
        let mut changes = follow.updates.subscribe();
        let request = follow.state.read().await.requests.get(request_id).cloned();
        if let Some(request) = request {
            let result = crate::interactions::app_server_reply(&request, input)
                .map_err(BridgeError::before_send)?;
            connection.respond(request["id"].clone(), result).await?;
        } else {
            let state = follow.state.read().await;
            let prompt = crate::interactions::async_reply(&state.turns, request_id, input)
                .map_err(BridgeError::before_send)?;
            let active = state.active_turn().map(str::to_owned);
            drop(state);
            let params = json!({"threadId":id,"input":Self::input(&prompt,&[]),"clientUserMessageId":format!("reply-{}",crate::digest(request_id))});
            if let Some(turn) = active {
                let mut params = params;
                params["expectedTurnId"] = json!(turn);
                connection.rpc("turn/steer", params).await?;
            } else {
                connection.rpc("turn/start", params).await?;
            }
        }
        let resolved = tokio::time::timeout(Duration::from_secs(15), async {
            loop {
                if !connection.is_alive() || follow.state.read().await.generation != connection.id {
                    return Err(BridgeError::unavailable(
                        "回复后的连接已断开，请等待同步；不会重复提交。",
                    ));
                }
                if !follow
                    .state
                    .read()
                    .await
                    .pending()
                    .iter()
                    .any(|entry| entry["id"] == request_id)
                {
                    return Ok(json!({"ok":true,"resolved":true}));
                }
                changes
                    .changed()
                    .await
                    .map_err(|_| BridgeError::unavailable("回复结果尚未确认，请重新连接查看。"))?;
            }
        })
        .await;
        match resolved {
            Ok(Ok(result)) => Ok(result),
            _ => Ok(json!({"ok":true,"resolved":false,"deliveryStatus":"confirming"})),
        }
    }
    async fn queue_rows(connection: &AppServerConnection, id: &str) -> Result<Vec<Value>> {
        let mut rows = vec![];
        let mut cursor = Value::Null;
        loop {
            let page = connection
                .rpc(
                    "thread/queue/list",
                    json!({"threadId":id,"cursor":cursor,"limit":100}),
                )
                .await?;
            rows.extend(
                page["data"]
                    .as_array()
                    .ok_or_else(|| BridgeError::unavailable("Codex 队列格式无效。"))?
                    .iter()
                    .cloned(),
            );
            cursor = page["nextCursor"].clone();
            if cursor.is_null() {
                break;
            }
        }
        Ok(rows)
    }
    pub fn queue_snapshot(rows: &[Value]) -> Value {
        let messages:Vec<Value>=rows.iter().map(|row|json!({"id":row["id"],"clientUserMessageId":row["clientUserMessageId"],
            "prompt":row["input"].as_array().into_iter().flatten().filter(|item|item["type"]=="text").filter_map(|item|item["text"].as_str()).collect::<Vec<_>>().join("\n"),
            "status":"queued","attachmentCount":row["input"].as_array().into_iter().flatten().filter(|item|item["type"]!="text").count(),
            "images":row["input"].as_array().into_iter().flatten().filter(|item|item["type"]=="localImage").filter_map(|item|item["path"].as_str()).collect::<Vec<_>>()})).collect();
        json!({"revision":crate::digest(serde_json::to_vec(rows).unwrap()),"messages":messages})
    }
    async fn read_queue(connection: &AppServerConnection, id: &str) -> Result<Value> {
        Ok(Self::queue_snapshot(
            &Self::queue_rows(connection, id).await?,
        ))
    }
    async fn refresh_queue(
        connection: &AppServerConnection,
        id: &str,
        follow: &Follow,
    ) -> Result<Value> {
        let result = Self::read_queue(connection, id).await;
        follow.updates.send_modify(|view| {
            // 队列失败不撤销正文连接；旧连接的读取也不能写入新一代快照。
            if view.owner.as_deref() != Some(&connection.id) || view.has_queued_text() {
                return;
            }
            match &result {
                Ok(queue) => {
                    view.queue = Some(queue.clone());
                    view.queue_error = None;
                }
                Err(error) => view.queue_error = Some(error.message.clone()),
            }
        });
        result
    }
    pub async fn queue(self: &Arc<Self>, id: &str) -> Result<Value> {
        self.session.require("queue")?;
        if self.session.capabilities()["bridgeQueue"] == true || self.has_queued_text(id).await {
            self.authorize(id).await?;
            return Ok(self.queue_lock(id).await.lock().await.text.snapshot());
        }
        let (follow, connection) = self.connected_follow(id).await?;
        Self::refresh_queue(&connection, id, &follow).await
    }
    fn input(prompt: &str, images: &[Value]) -> Vec<Value> {
        let mut input = vec![];
        if !prompt.trim().is_empty() {
            input.push(json!({"type":"text","text":prompt,"text_elements":[]}));
        }
        input.extend(
            images
                .iter()
                .map(|image| json!({"type":"localImage","path":image["localPath"]})),
        );
        input
    }
    async fn enqueue_on(
        connection: &AppServerConnection,
        id: &str,
        prompt: &str,
        message_id: &str,
        images: &[Value],
    ) -> Result<Value> {
        let input = Self::input(prompt, images);
        connection
            .rpc(
                "thread/queue/add",
                json!({"threadId":id,"clientUserMessageId":message_id,"input":input}),
            )
            .await?;
        Ok(json!({"status":"queued","messageId":message_id}))
    }
    pub async fn enqueue(
        self: &Arc<Self>,
        id: &str,
        prompt: &str,
        message_id: &str,
        images: &[Value],
    ) -> Result<Value> {
        let lock = self.queue_lock(id).await;
        let guard = lock.lock().await;
        if !guard.text.is_empty() {
            return Err(BridgeError::new(409, "请先处理原电脑队列中的消息。").before_send());
        }
        let (_, connection) = self.connected_follow(id).await?;
        if connection.is_native() {
            return Err(BridgeError::unavailable("官方队列暂不可用，请刷新后重试。").before_send());
        }
        Self::enqueue_on(&connection, id, prompt, message_id, images).await
    }
    async fn queue_lock(&self, id: &str) -> Arc<Mutex<QueueState>> {
        self.queue_locks
            .lock()
            .await
            .entry(id.into())
            .or_insert_with(|| Arc::new(Mutex::new(QueueState::default())))
            .clone()
    }
    pub(crate) async fn can_bind_channel(&self, id: &str, received: bool) -> Result<bool> {
        self.session.require("readLive")?;
        let connection = self.session.connect().await?;
        if connection.is_native() {
            // App Tools 不提供 App Server 的供应商状态，只认本聊天实际经过转发的请求。
            self.check_instance(&connection).await;
            self.native_read(&connection, id).await?;
            return Ok(received);
        }
        Ok(self
            .authorized_channel_thread(&connection, id)
            .await?
            .uses_channel)
    }

    async fn authorized_channel_thread(
        &self,
        connection: &Arc<AppServerConnection>,
        id: &str,
    ) -> Result<ChannelThread> {
        // 后台预览和用户改选都先查状态。为未加载的聊天建立工具上下文可能启动积压的队列。
        let current = Self::channel_thread(connection, id).await?;
        if matches!(current.status, ChannelThreadStatus::Inactive) {
            return Err(BridgeError::unavailable("请重新打开当前聊天后再切换渠道。"));
        }
        self.authorize_on(connection, id).await?;
        Ok(current)
    }

    async fn channel_thread(connection: &AppServerConnection, id: &str) -> Result<ChannelThread> {
        let response = connection
            .request(
                "thread/read",
                json!({"threadId":id,"includeTurns":false}),
                CHANNEL_READ_TIMEOUT,
            )
            .await?;
        let unavailable = || BridgeError::unavailable("无法核对当前聊天状态，请重新同步。");
        if response["thread"]["id"] != id {
            return Err(unavailable());
        }
        let status = &response["thread"]["status"];
        let status = match status["type"].as_str() {
            Some("active") => {
                let waiting = status["activeFlags"].as_array().is_some_and(|flags| {
                    flags
                        .iter()
                        .any(|flag| flag == "waitingOnApproval" || flag == "waitingOnUserInput")
                });
                if waiting {
                    ChannelThreadStatus::Waiting
                } else {
                    ChannelThreadStatus::Running
                }
            }
            Some("idle") => ChannelThreadStatus::Idle,
            Some("notLoaded" | "systemError") => ChannelThreadStatus::Inactive,
            _ => return Err(unavailable()),
        };
        Ok(ChannelThread {
            status,
            uses_channel: response["thread"]["modelProvider"] == crate::channels::PROVIDER,
        })
    }

    async fn loaded_channel_threads(
        connection: &AppServerConnection,
        ids: Option<&[String]>,
    ) -> Result<HashSet<String>> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct LoadedThreads {
            data: Vec<String>,
            next_cursor: Option<String>,
        }
        let mut loaded = HashSet::new();
        let mut cursor = None::<String>;
        for _ in 0..64 {
            let result = connection
                .request(
                    "thread/loaded/list",
                    json!({"cursor":cursor,"limit":100}),
                    CHANNEL_READ_TIMEOUT,
                )
                .await?;
            let page: LoadedThreads = serde_json::from_value(result)?;
            loaded.extend(
                page.data
                    .into_iter()
                    .filter(|id| ids.is_none_or(|ids| ids.contains(id))),
            );
            cursor = page.next_cursor;
            if cursor.is_none() {
                return Ok(loaded);
            }
        }
        Err(BridgeError::unavailable("无法完整核对已加载的聊天。"))
    }

    async fn channel_requests(connection: &AppServerConnection) -> Result<ChannelActivity> {
        let pending = connection
            .request(
                "codexMobile/channel/activity",
                json!({}),
                CHANNEL_READ_TIMEOUT,
            )
            .await?;
        Ok(serde_json::from_value(pending)?)
    }

    pub(crate) async fn channel_activity(&self, ids: Option<&[String]>) -> Result<ChannelActivity> {
        if let Some([]) = ids {
            return Ok(ChannelActivity::default());
        }
        let unavailable = || {
            BridgeError::unavailable("无法核对本机任务，请检查共享连接或完全退出 Codex 后重试。")
        };
        let Some(runtime) = crate::runtime::read_runtime(&self.paths.runtime_home)? else {
            // 只有 App Tools 时不能枚举全机任务。确认桌面已退出才可继续离线配置。
            if self.session.status()["connected"] == true
                || (crate::native::eligible(&self.paths)
                    && crate::runtime::discover_desktop(&self.paths)?
                        .is_some_and(|app| app.running))
            {
                return Err(unavailable());
            }
            return Ok(ChannelActivity::default());
        };
        let connection = self.session.connect().await.map_err(|_| unavailable())?;
        if connection.runtime_id().as_deref() != Some(&runtime.instance_id)
            || connection.initialized["codexMobileChannelActivity"] != true
        {
            return Err(unavailable());
        }
        // 只读当前实例。限制并发，避免多个聊天排队等待同一个超时。
        let loaded = Self::loaded_channel_threads(&connection, ids)
            .await
            .map_err(|_| unavailable())?;
        let server = connection.as_ref();
        let reads = futures_util::stream::iter(loaded.into_iter().map(|id| async move {
            let status = Self::channel_thread(server, &id).await;
            (id, status)
        }))
        .buffer_unordered(4)
        .collect::<HashMap<_, _>>();
        let mut reads = tokio::time::timeout(CHANNEL_READ_TIMEOUT, reads)
            .await
            .map_err(|_| unavailable())?;
        // 读取期间新加载的聊天尚未核对。已经卸载的聊天不再持有本实例的任务。
        let after = Self::loaded_channel_threads(&connection, ids)
            .await
            .map_err(|_| unavailable())?;
        let mut activity = Self::channel_requests(&connection)
            .await
            .map_err(|_| unavailable())?;
        activity
            .waiting
            .retain(|id| ids.is_none_or(|ids| ids.contains(id)));
        for id in after {
            let Some(thread) = reads.remove(&id) else {
                return Err(BridgeError::unavailable(
                    "核对期间有新聊天启动，请重新确认。",
                ));
            };
            match thread.map_err(|_| unavailable())?.status {
                ChannelThreadStatus::Waiting => {
                    activity.waiting.insert(id);
                }
                ChannelThreadStatus::Running => {
                    activity.running.insert(id);
                }
                ChannelThreadStatus::Idle | ChannelThreadStatus::Inactive => {}
            }
        }
        runtime.validate(&self.paths.runtime_home)?;
        Ok(activity)
    }

    fn check_saved_channel_queue(&self, ids: Option<&[String]>) -> Result<()> {
        match self.history.has_queued_messages(ids) {
            Ok(Some(false)) => Ok(()),
            Ok(Some(true)) => Err(BridgeError::new(
                409,
                "Codex 还有排队消息，请等队列清空后再操作。",
            )),
            // 未首次启动时可以没有队列库。运行中的官方实例会在初始化时创建它。
            Ok(None) if self.session.status()["connected"] != true => Ok(()),
            _ => Err(BridgeError::unavailable(
                "无法核对 Codex 排队消息，请稍后重试。",
            )),
        }
    }

    pub(crate) async fn check_channel_activity(&self, ids: Option<&[String]>) -> Result<()> {
        if let Some([]) = ids {
            return Ok(());
        }
        for (id, lock) in self.queue_locks.lock().await.iter() {
            if ids.is_some_and(|ids| !ids.contains(id)) {
                continue;
            }
            let state = lock
                .try_lock()
                .map_err(|_| BridgeError::new(409, "正在处理消息，请稍后重试。"))?;
            if !state.text.is_empty() {
                return Err(BridgeError::new(
                    409,
                    "电脑还有代排消息，请等队列清空后再操作。",
                ));
            }
            if !state.dispatches.is_empty() {
                return Err(BridgeError::new(409, "正在核对投递结果，请稍后再试。"));
            }
        }
        let activity = self.channel_activity(ids).await?;
        if !activity.waiting.is_empty() {
            return Err(BridgeError::new(
                409,
                "有对话正在等待审批或回答，请先处理。",
            ));
        }
        if !activity.running.is_empty() {
            return Err(BridgeError::new(
                409,
                "有任务正在运行，请等任务结束后再操作。",
            ));
        }
        self.check_saved_channel_queue(ids)
    }

    pub(crate) async fn change_channel(
        self: &Arc<Self>,
        id: &str,
        channel: &Destination,
        expected: &Destination,
        channels: &crate::channels::Channels,
        operations: &crate::operations::Operations,
    ) -> Result<String> {
        self.session.require("readLive")?;
        let lock = self.queue_lock(id).await;
        let state = lock.lock().await;
        let connection = self.session.connect().await?;
        let routing = channels.choices(Some(id), self.session.runtime_id())?;
        if routing["restart"] == true {
            return Err(BridgeError::new(409, "请重启 Codex 后再操作。"));
        }
        let waiting = || BridgeError::new(409, "请先处理当前聊天的审批或回答。");
        let running = || BridgeError::new(409, "请等当前任务结束后切换渠道。");
        let target = [id.to_owned()];
        let (uses_channel, mut recent) = if connection.is_native() {
            self.check_instance(&connection).await;
            let mut current = self.native_read(&connection, id).await?;
            if current["thread"]["status"] != "idle" {
                return Err(running());
            }
            self.check_saved_channel_queue(Some(&target))?;
            (routing["received"] == true, current["turns"].take())
        } else {
            let current = self.authorized_channel_thread(&connection, id).await?;
            match current.status {
                ChannelThreadStatus::Waiting => return Err(waiting()),
                ChannelThreadStatus::Running => return Err(running()),
                _ => {}
            }
            if Self::channel_requests(&connection)
                .await?
                .waiting
                .contains(id)
            {
                return Err(waiting());
            }
            if !Self::queue_rows(&connection, id).await?.is_empty() {
                return Err(BridgeError::new(409, "请等队列清空后切换渠道。"));
            }
            let mut page = connection
                .request(
                    "thread/turns/list",
                    json!({"threadId":id,"limit":5,"sortDirection":"desc","itemsView":"full"}),
                    CHANNEL_READ_TIMEOUT,
                )
                .await?;
            (current.uses_channel, page["data"].take())
        };
        if !uses_channel {
            return Err(BridgeError::new(
                409,
                "当前聊天尚未接入本机渠道，请检查官方 Codex 的接入设置。",
            ));
        }
        // 最近轮次只用于核对异步问题和代排回执，不从历史轮次推断任务状态。
        let turns = recent
            .as_array_mut()
            .ok_or_else(|| BridgeError::unavailable("无法核对当前聊天的待答问题。"))?;
        turns.reverse();
        if !crate::interactions::async_pending(turns).is_empty() {
            return Err(waiting());
        }
        if !state.dispatches.is_empty() {
            return Err(BridgeError::new(409, "正在核对投递结果，请稍后再试。"));
        }
        let last_turn = turns
            .last()
            .and_then(|turn| turn["id"].as_str())
            .unwrap_or_default();
        state.text.check_continue(&connection, last_turn)?;
        operations.check_channel_change(Some(&target), false)?;
        channels.bind(id, channel, expected)
    }
    async fn send_queued(
        connection: &AppServerConnection,
        follow: &Follow,
        id: &str,
        message_id: &str,
        row: &Value,
        queue_state: &mut QueueState,
    ) -> Result<()> {
        match queue_state.dispatches.get(message_id) {
            Some(QueueDispatch::Steered) => {}
            Some(QueueDispatch::Unconfirmed) => {
                return Err(BridgeError::new(
                    409,
                    "这条消息的发送结果仍待确认，请刷新后核对；不会重复发送。",
                ));
            }
            None => {
                let state = follow.state.read().await;
                let active_turn = state.active_turn().map(str::to_owned);
                drop(state);
                let Some(turn_id) = active_turn else {
                    // 聊天状态可能晚于轮次完成通知；由官方原子接口校验是否仍有活动或待启动轮次。
                    connection
                        .rpc(
                            "thread/queue/start",
                            json!({"threadId":id,"queuedSubmissionId":message_id}),
                        )
                        .await?;
                    return Ok(());
                };
                let client_id = row["clientUserMessageId"]
                    .as_str()
                    .filter(|value| !value.is_empty())
                    .ok_or_else(|| {
                        BridgeError::unavailable("Codex 队列消息标识无效，尚未发送。").before_send()
                    })?;
                queue_state
                    .dispatches
                    .insert(message_id.into(), QueueDispatch::Unconfirmed);
                let result = connection
                    .rpc(
                        "turn/steer",
                        json!({"threadId":id,"expectedTurnId":turn_id,
                            "clientUserMessageId":client_id,"input":row["input"]}),
                    )
                    .await;
                if let Err(error) = result {
                    if error.before_send || error.rpc_error.is_some() {
                        queue_state.dispatches.remove(message_id);
                    }
                    return Err(error);
                }
                queue_state
                    .dispatches
                    .insert(message_id.into(), QueueDispatch::Steered);
            }
        }
        // 与官方桌面一致：先追加，确认后再移除；移除失败时保留回执，重试不再发送。
        let deleted = connection
            .rpc(
                "thread/queue/delete",
                json!({"threadId":id,"queuedSubmissionId":message_id}),
            )
            .await
            .map_err(|error| {
                BridgeError::new(
                    error.status,
                    format!(
                        "消息已发送，移除队列失败；再次操作只会重试移除：{}",
                        error.message
                    ),
                )
            })?;
        if deleted["deleted"] != true
            && Self::queue_rows(connection, id)
                .await?
                .iter()
                .any(|row| row["id"] == message_id)
        {
            return Err(BridgeError::unavailable(
                "消息已发送，队列仍待移除；再次操作只会重试移除。",
            ));
        }
        queue_state.dispatches.remove(message_id);
        Ok(())
    }
    pub async fn update_queue(self: &Arc<Self>, id: &str, change: QueueChange) -> Result<Value> {
        let capability = match &change.operation {
            QueueOperation::Delete { .. } => "queue",
            QueueOperation::Edit { .. } => "queueEdit",
            QueueOperation::Reorder { .. } => "queueReorder",
            QueueOperation::Send { .. } => "queueStart",
        };
        self.session.require(capability)?;
        let lock = self.queue_lock(id).await;
        let mut queue_state = lock.lock().await;
        if !queue_state.text.is_empty() {
            return Err(BridgeError::new(409, "请先处理原电脑队列中的消息。").before_send());
        }
        let (follow, connection) = self.connected_follow(id).await?;
        let rows = Self::queue_rows(&connection, id).await?;
        queue_state
            .dispatches
            .retain(|message_id, _| rows.iter().any(|row| row["id"] == *message_id));
        if Self::queue_snapshot(&rows)["revision"] != change.revision {
            return Err(BridgeError::new(409, "队列已变化，请刷新确认。").before_send());
        }
        let (method, mut params) = match change.operation {
            QueueOperation::Reorder { message_ids } => {
                let unique: std::collections::HashSet<_> = message_ids.iter().collect();
                if unique.len() != rows.len()
                    || unique.len() != message_ids.len()
                    || rows
                        .iter()
                        .any(|row| !message_ids.iter().any(|id| row["id"] == *id))
                {
                    return Err(
                        BridgeError::new(409, "排序必须包含当前队列的每一项。").before_send()
                    );
                }
                (
                    "thread/queue/reorder",
                    json!({"queuedSubmissionIds":message_ids}),
                )
            }
            operation => {
                let message_id = match &operation {
                    QueueOperation::Delete { message_id }
                    | QueueOperation::Send { message_id }
                    | QueueOperation::Edit { message_id, .. } => message_id,
                    _ => unreachable!(),
                }
                .clone();
                let row = rows
                    .iter()
                    .find(|row| row["id"] == message_id)
                    .ok_or_else(|| {
                        BridgeError::new(409, "待执行项已变化，请刷新确认。").before_send()
                    })?;
                // 重连后以官方消息回执恢复已发送状态，仅补做队列移除。
                if let Some(client_id) = row["clientUserMessageId"].as_str() {
                    let state = follow.state.read().await;
                    if state.turns.iter().any(|turn| {
                        turn["items"].as_array().into_iter().flatten().any(|item| {
                            item["type"] == "userMessage" && item["clientId"] == client_id
                        })
                    }) {
                        queue_state
                            .dispatches
                            .insert(message_id.clone(), QueueDispatch::Steered);
                    }
                }
                let mut params = json!({"queuedSubmissionId":message_id});
                let method = match operation {
                    QueueOperation::Delete { .. } => "thread/queue/delete",
                    QueueOperation::Send { message_id } => {
                        Self::send_queued(
                            &connection,
                            &follow,
                            id,
                            &message_id,
                            row,
                            &mut queue_state,
                        )
                        .await?;
                        return Self::refresh_queue(&connection, id, &follow).await;
                    }
                    QueueOperation::Edit { prompt, .. } => {
                        if queue_state.dispatches.contains_key(&message_id) {
                            return Err(BridgeError::new(
                                409,
                                "这条消息已经提交，请先刷新并移除队列项。",
                            )
                            .before_send());
                        }
                        let mut input: Vec<Value> = row["input"]
                            .as_array()
                            .ok_or_else(|| {
                                BridgeError::unavailable("Codex 队列内容格式无效，尚未修改。")
                                    .before_send()
                            })?
                            .iter()
                            .filter(|item| item["type"] != "text")
                            .cloned()
                            .collect();
                        if prompt.trim().is_empty() && input.is_empty() {
                            return Err(BridgeError::invalid("请输入待执行内容。").before_send());
                        }
                        input.splice(0..0, Self::input(&prompt, &[]));
                        params["input"] = json!(input);
                        "thread/queue/update"
                    }
                    _ => unreachable!(),
                };
                (method, params)
            }
        };
        params["threadId"] = json!(id);
        connection.rpc(method, params).await?;
        Self::refresh_queue(&connection, id, &follow).await
    }
    async fn native_send(
        &self,
        connection: &Arc<AppServerConnection>,
        id: &str,
        prompt: &str,
        message_id: &str,
        selection: &MessageModel,
    ) -> Result<Value> {
        let mut args = json!({"threadId":id,"hostId":"local","prompt":prompt});
        selection.apply(&mut args);
        let result = connection
            .call_tool(id, "send_message_to_thread", args, Some(message_id))
            .await?;
        if result["threadId"] != id {
            return Err(BridgeError::unavailable(
                "发送回执的聊天编号不一致，请在桌面核对。",
            ));
        }
        if let Some(follow) = self.follows.lock().unwrap().get(id) {
            // 已接受的输入沿现有订阅立即核对，不另建轮询或改变订阅寿命。
            follow.refresh.notify_one();
        }
        Ok(json!({"status":"accepted","threadId":id,"messageId":message_id}))
    }
    pub async fn send_message(
        self: &Arc<Self>,
        id: &str,
        prompt: &str,
        message_id: &str,
        images: &[Value],
        selection: &MessageModel,
    ) -> Result<Value> {
        self.submit_message(id, prompt, message_id, images, selection, true)
            .await
    }
    pub(crate) async fn submit_message(
        self: &Arc<Self>,
        id: &str,
        prompt: &str,
        message_id: &str,
        images: &[Value],
        selection: &MessageModel,
        steer: bool,
    ) -> Result<Value> {
        self.session.require("send")?;
        let connection = self
            .session
            .connect()
            .await
            .map_err(BridgeError::before_send)?;
        if connection.is_native() && images.is_empty() {
            if !steer {
                return self.send_idle_text(id, prompt, message_id, selection).await;
            }
            self.native_read(&connection, id).await?;
            return self
                .native_send(&connection, id, prompt, message_id, selection)
                .await;
        }
        if !images.is_empty() {
            self.session.require("images")?;
        }
        self.require_route(&connection, id).await?;
        let lock = self.queue_lock(id).await;
        let guard = lock.lock().await;
        if !steer && !guard.text.is_empty() {
            return Err(BridgeError::new(409, "请先核对电脑队列中的消息。").before_send());
        }
        let (follow, connection) = self.connected_follow(id).await?;
        let (active, active_turn) = {
            let state = follow.state.read().await;
            let active_turn = state.active_turn().map(str::to_owned);
            (
                state.thread["status"] == "active"
                    || state.thread["status"]["type"] == "active"
                    || active_turn.is_some(),
                active_turn,
            )
        };
        // 输入时可能还空闲，提交前已有另一端启动任务。普通追问沿用官方队列。
        if !steer
            && (active
                || follow.updates.borrow().queue.as_ref().is_some_and(|q| {
                    q["messages"]
                        .as_array()
                        .is_some_and(|rows| !rows.is_empty())
                }))
        {
            if !selection.is_empty() {
                return Err(
                    BridgeError::new(409, "任务已开始，队列暂不支持覆盖模型设置。").before_send(),
                );
            }
            return Self::enqueue_on(&connection, id, prompt, message_id, images).await;
        }
        let mut params = json!({"threadId":id,"input":Self::input(prompt,images),"clientUserMessageId":message_id});
        if active {
            if !selection.is_empty() {
                return Err(BridgeError::new(
                    409,
                    "当前任务正在执行，立即追加不能覆盖模型；请清除本次模型选择后发送。",
                )
                .before_send());
            }
            let turn = active_turn.ok_or_else(|| {
                BridgeError::unavailable("正在同步当前轮次，请稍后重试。").before_send()
            })?;
            params["expectedTurnId"] = json!(turn);
            return connection.rpc("turn/steer", params).await;
        }
        if let Some(model) = &selection.model {
            params["model"] = json!(model);
        }
        if let Some(effort) = &selection.thinking {
            params["effort"] = json!(effort);
        }
        connection.rpc("turn/start", params).await
    }
    pub(crate) async fn creation_turn(&self, id: &str) -> Result<Value> {
        let connection = self.session.connect().await?;
        let native = connection
            .native_tools()
            .ok_or_else(|| BridgeError::unavailable("等待官方桌面确认首轮。"))?;
        let payload = self.native_read(&native, id).await?;
        Ok(first_observed_turn(&payload))
    }
    async fn native_snapshot(
        &self,
        connection: &Arc<AppServerConnection>,
        id: &str,
        history_ready: Option<tokio::time::Instant>,
    ) -> Result<Value> {
        let history = self.history.clone();
        let thread_id = id.to_owned();
        // 元数据可以提前读取。正文在官方回执及索引等待之后读取，以纳入这段时间新落库的条目。
        let metadata = tokio::task::spawn_blocking(move || history.metadata(&thread_id, true));
        let (payload, metadata) = tokio::join!(self.native_read(connection, id), metadata);
        let payload = payload?;
        if let Some(ready) = history_ready {
            tokio::time::sleep_until(ready).await;
        }
        // 新聊天的元数据可能刚落库，预读失败时由历史分页按当前状态读取。
        let metadata = metadata.ok().and_then(Result::ok);
        let history = match self.history.page_with_metadata(id, None, 5, metadata) {
            Ok(history) => history,
            Err(error) if error.status == 404 => {
                json!({"thread":{"id":id},"turns":[],"nextCursor":null})
            }
            Err(error) => return Err(error),
        };
        Ok(merge_native_snapshot(history, payload))
    }
    pub async fn close(&self) {
        self.cancel.cancel();
        self.tasks.close();
        self.tasks.wait().await;
        self.queue_locks.lock().await.clear();
        if self.owns_session {
            self.session.close().await;
        }
    }
}

fn merge_native_snapshot(mut history: Value, payload: Value) -> Value {
    if let Some(metadata) = payload["thread"].as_object() {
        for (key, value) in metadata {
            history["thread"][key] = value.clone();
        }
    }
    let mut turns = match history["turns"].take() {
        Value::Array(turns) => turns,
        _ => Vec::new(),
    };
    for native in payload["turns"].as_array().into_iter().flatten().rev() {
        let mut native = native.clone();
        if let Some(saved) = turns.iter_mut().find(|saved| saved["id"] == native["id"]) {
            for field in ["status", "error", "completedAt", "durationMs"] {
                saved[field] = native[field].clone();
            }
            // 工具读取是摘要；同 ID 的完整落库条目始终优先，不用摘要覆盖正文或用户输入。
            let items = saved["items"].as_array_mut().unwrap();
            for item in native["items"].as_array().into_iter().flatten() {
                if !items.iter().any(|saved| saved["id"] == item["id"]) {
                    let mut item = item.clone();
                    item["contentSource"] = json!("desktop-summary");
                    items.push(item);
                }
            }
        } else {
            for item in native["items"].as_array_mut().into_iter().flatten() {
                item["contentSource"] = json!("desktop-summary");
            }
            turns.push(native);
        }
    }
    turns.sort_by_key(|turn| turn["startedAt"].as_i64().unwrap_or(0));
    let mut interactions = crate::interactions::async_pending(&turns);
    for entry in &mut interactions {
        entry["skipSupported"] = json!(false);
    }
    history["interactions"] = json!(interactions);
    history["turns"] = Value::Array(turns);
    history["connection"] = json!("live");
    // 沿用旧客户端识别原生桌面快照及首轮回执的协议值。
    history["syncMode"] = json!("desktop-poll");
    history["firstTurnObserved"] = first_observed_turn(&payload);
    history
}

fn first_observed_turn(payload: &Value) -> Value {
    payload["turns"]
        .as_array()
        .and_then(|turns| turns.last())
        .filter(|turn| {
            turn["id"].is_string()
                && turn["startedAt"].is_number()
                && matches!(
                    turn["status"].as_str(),
                    Some("inProgress" | "completed" | "failed" | "interrupted")
                )
        })
        .map(|turn| turn["id"].clone())
        .unwrap_or(Value::Null)
}

#[cfg(test)]
mod native_tests {
    use super::*;
    use crate::{
        native_test_support::{NativePipe, CHAT, OTHER},
        test_support::Fixture,
    };

    pub(super) async fn read_fixture() -> (
        Fixture,
        Arc<Desktop>,
        Arc<NativePipe>,
        Arc<AppServerConnection>,
    ) {
        let fixture = Fixture::new();
        let (peer, connection) = NativePipe::start(&fixture.paths).await;
        let session = Session::new(fixture.paths.clone());
        session.install_native(connection.clone());
        let desktop = Desktop::with_session(
            fixture.paths.clone(),
            Arc::new(History::new(fixture.paths.codex_home.clone())),
            session,
        );
        (fixture, desktop, peer, connection)
    }

    #[tokio::test]
    async fn control_follow_waits_for_shared_snapshot_after_native_polling() {
        let (fixture, desktop, peer, native) = read_fixture().await;
        desktop.session.enable_shared_fixture();
        let mut live = desktop.subscribe(CHAT);
        tokio::time::timeout(
            Duration::from_secs(3),
            live.wait_for(|view| {
                view.snapshot
                    .as_ref()
                    .is_some_and(|snapshot| snapshot["syncMode"] == "desktop-poll")
            }),
        )
        .await
        .unwrap()
        .unwrap();
        peer.wait_calls("read_thread", 2).await;
        let mock = crate::test_support::MockDesktop::start_control_fixture(&fixture).await;
        mock.set_thread(CHAT, crate::test_support::official_thread(CHAT, false))
            .await;
        let runtime = crate::runtime::read_runtime(&fixture.paths.runtime_home)
            .unwrap()
            .unwrap();
        let control = AppServerConnection::connect_broker(&runtime.url, &runtime.auth_token)
            .await
            .unwrap();
        control.bind_runtime(fixture.paths.runtime_home.clone(), runtime);
        control.bind_official(native).unwrap();
        desktop.session.install_native(control.clone());
        let (follow, connection) =
            tokio::time::timeout(Duration::from_secs(3), desktop.connected_follow(CHAT))
                .await
                .unwrap()
                .unwrap();
        assert_eq!(connection.id, control.id);
        assert_eq!(follow.state.read().await.generation, control.id);
        assert_eq!(mock.count("thread/resume").await, 1);
        drop(live);
        desktop.close().await;
        desktop.session.close().await;
    }

    #[tokio::test]
    async fn native_continue_keeps_validated_connection_when_control_recovers_during_read() {
        let (fixture, desktop, peer, native) = read_fixture().await;
        desktop.session.enable_shared_fixture();
        let turn_id = "failed-before-control";
        peer.reads.lock().await.get_mut(CHAT).unwrap()["turns"] = json!([
            {"id":turn_id,"status":"failed","startedAt":1,"items":[]}
        ]);
        peer.hold_reads.store(true, Ordering::Release);
        let mut continuing = Box::pin(desktop.resume_turn(CHAT, turn_id));
        assert!(futures_util::poll!(&mut continuing).is_pending());
        peer.wait_calls("read_thread", 1).await;

        let mock = crate::test_support::MockDesktop::start_control_fixture(&fixture).await;
        mock.set_thread(CHAT, crate::test_support::official_thread(CHAT, false))
            .await;
        let runtime = crate::runtime::read_runtime(&fixture.paths.runtime_home)
            .unwrap()
            .unwrap();
        let control = AppServerConnection::connect_broker(&runtime.url, &runtime.auth_token)
            .await
            .unwrap();
        control.bind_runtime(fixture.paths.runtime_home.clone(), runtime);
        control.bind_official(native).unwrap();
        desktop.session.install_native(control);
        peer.hold_reads.store(false, Ordering::Release);
        peer.release_reads.add_permits(1);

        let receipt = tokio::time::timeout(Duration::from_secs(3), continuing)
            .await
            .expect("控制恢复时继续任务不能重入队列锁")
            .unwrap();
        assert_eq!(receipt["status"], "accepted");
        assert_eq!(peer.count("read_thread").await, 1);
        assert_eq!(peer.count("send_message_to_thread").await, 1);
        assert_eq!(mock.count("turn/start").await, 0);
        assert_eq!(mock.count("turn/steer").await, 0);
        assert_eq!(mock.count("thread/queue/add").await, 0);
        let calls = peer.calls.lock().await;
        let sent = calls
            .iter()
            .find(|call| call["params"]["tool"] == "send_message_to_thread")
            .unwrap();
        assert_eq!(sent["params"]["arguments"]["threadId"], CHAT);
        assert!(sent["params"]["arguments"]["prompt"]
            .as_str()
            .unwrap()
            .contains(turn_id));
        assert_eq!(
            sent["params"]["callId"],
            format!("continue-{}", crate::digest(turn_id))
        );
        drop(calls);
        desktop.close().await;
        desktop.session.close().await;
    }

    #[tokio::test]
    async fn concurrent_native_reads_share_only_the_current_request() {
        let (_fixture, desktop, peer, connection) = read_fixture().await;
        peer.hold_reads.store(true, Ordering::Release);
        let mut first = Box::pin(desktop.native_read(&connection, CHAT));
        let mut second = Box::pin(desktop.native_read(&connection, CHAT));
        assert!(futures_util::poll!(&mut first).is_pending());
        assert!(futures_util::poll!(&mut second).is_pending());
        peer.wait_calls("read_thread", 1).await;
        peer.release_reads.add_permits(1);
        let first = first.await.unwrap();
        assert_eq!(peer.count("read_thread").await, 1);
        assert!(desktop.native_reads.lock().unwrap().is_empty());

        peer.reads.lock().await.get_mut(CHAT).unwrap()["thread"]["title"] = json!("新读取");
        let mut next = Box::pin(desktop.native_read(&connection, CHAT));
        assert!(futures_util::poll!(&mut next).is_pending());
        peer.wait_calls("read_thread", 2).await;
        assert_eq!(second.await.unwrap(), first);
        assert_eq!(desktop.native_reads.lock().unwrap().len(), 1);
        peer.release_reads.add_permits(1);
        assert_eq!(next.await.unwrap()["thread"]["title"], "新读取");
        assert_eq!(peer.count("read_thread").await, 2);
        assert!(desktop.native_reads.lock().unwrap().is_empty());
        connection.close();
    }

    #[tokio::test]
    async fn native_reads_never_share_across_threads_or_generations() {
        let (fixture, desktop, peer, connection) = read_fixture().await;
        let (next_peer, next_connection) = NativePipe::start(&fixture.paths).await;
        assert_ne!(connection.id, next_connection.id);
        assert_eq!(connection.runtime_id(), next_connection.runtime_id());
        peer.hold_reads.store(true, Ordering::Release);
        next_peer.hold_reads.store(true, Ordering::Release);
        next_peer.reads.lock().await.get_mut(CHAT).unwrap()["thread"]["title"] = json!("新连接");
        let mut first = Box::pin(desktop.native_read(&connection, CHAT));
        let mut other = Box::pin(desktop.native_read(&connection, OTHER));
        let mut next = Box::pin(desktop.native_read(&next_connection, CHAT));
        assert!(futures_util::poll!(&mut first).is_pending());
        assert!(futures_util::poll!(&mut other).is_pending());
        assert!(futures_util::poll!(&mut next).is_pending());
        peer.wait_calls("read_thread", 2).await;
        next_peer.wait_calls("read_thread", 1).await;
        peer.release_reads.add_permits(2);
        next_peer.release_reads.add_permits(1);
        let (first, other, next) = tokio::join!(first, other, next);
        assert_eq!(first.unwrap()["thread"]["id"], CHAT);
        assert_eq!(other.unwrap()["thread"]["id"], OTHER);
        assert_eq!(next.unwrap()["thread"]["title"], "新连接");
        assert!(desktop.native_reads.lock().unwrap().is_empty());
        connection.close();
        next_connection.close();
    }

    #[tokio::test]
    async fn failed_native_read_reaches_all_waiters_and_is_not_cached() {
        let (_fixture, desktop, peer, connection) = read_fixture().await;
        peer.hold_reads.store(true, Ordering::Release);
        peer.reads.lock().await.get_mut(CHAT).unwrap()["thread"]["hostId"] = json!("remote");
        let mut first = Box::pin(desktop.native_read(&connection, CHAT));
        let mut second = Box::pin(desktop.native_read(&connection, CHAT));
        assert!(futures_util::poll!(&mut first).is_pending());
        assert!(futures_util::poll!(&mut second).is_pending());
        peer.wait_calls("read_thread", 1).await;
        peer.release_reads.add_permits(1);
        let (first, second) = tokio::join!(first, second);
        for result in [first, second] {
            let error = result.unwrap_err();
            assert_eq!(error.status, 403);
            assert!(error.before_send);
        }
        assert_eq!(peer.count("read_thread").await, 1);
        assert!(desktop.native_reads.lock().unwrap().is_empty());
        assert!(!desktop.native_threads.read().await.contains_key(CHAT));

        peer.hold_reads.store(false, Ordering::Release);
        peer.reads.lock().await.get_mut(CHAT).unwrap()["thread"]["hostId"] = json!("local");
        desktop.native_read(&connection, CHAT).await.unwrap();
        assert_eq!(peer.count("read_thread").await, 2);
        connection.close();
    }

    #[tokio::test]
    async fn cancelling_one_native_reader_preserves_other_waiters() {
        let (_fixture, desktop, peer, connection) = read_fixture().await;
        peer.hold_reads.store(true, Ordering::Release);
        let mut first = Box::pin(desktop.native_read(&connection, CHAT));
        let mut second = Box::pin(desktop.native_read(&connection, CHAT));
        assert!(futures_util::poll!(&mut first).is_pending());
        assert!(futures_util::poll!(&mut second).is_pending());
        peer.wait_calls("read_thread", 1).await;
        drop(first);
        peer.release_reads.add_permits(1);
        assert_eq!(second.await.unwrap()["thread"]["id"], CHAT);
        assert_eq!(peer.count("read_thread").await, 1);
        assert!(desktop.native_reads.lock().unwrap().is_empty());
        connection.close();
    }

    #[tokio::test]
    async fn cancelling_all_native_readers_releases_the_request() {
        let (_fixture, desktop, peer, connection) = read_fixture().await;
        peer.hold_reads.store(true, Ordering::Release);
        let mut first = Box::pin(desktop.native_read(&connection, CHAT));
        let mut second = Box::pin(desktop.native_read(&connection, CHAT));
        assert!(futures_util::poll!(&mut first).is_pending());
        assert!(futures_util::poll!(&mut second).is_pending());
        peer.wait_calls("read_thread", 1).await;
        std::thread::scope(|scope| {
            let barrier = Arc::new(std::sync::Barrier::new(2));
            let concurrent = barrier.clone();
            scope.spawn(move || {
                concurrent.wait();
                drop(first);
            });
            barrier.wait();
            drop(second);
        });
        assert!(desktop.native_reads.lock().unwrap().is_empty());

        let mut retry = Box::pin(desktop.native_read(&connection, CHAT));
        assert!(futures_util::poll!(&mut retry).is_pending());
        peer.wait_calls("read_thread", 2).await;
        peer.release_reads.add_permits(2);
        assert_eq!(retry.await.unwrap()["thread"]["id"], CHAT);
        assert_eq!(peer.count("read_thread").await, 2);
        assert!(desktop.native_reads.lock().unwrap().is_empty());
        connection.close();
    }

    #[tokio::test]
    async fn disconnected_native_read_fails_all_waiters_without_authorizing() {
        let (_fixture, desktop, peer, connection) = read_fixture().await;
        peer.hold_reads.store(true, Ordering::Release);
        let mut first = Box::pin(desktop.native_read(&connection, CHAT));
        let mut second = Box::pin(desktop.native_read(&connection, CHAT));
        assert!(futures_util::poll!(&mut first).is_pending());
        assert!(futures_util::poll!(&mut second).is_pending());
        peer.wait_calls("read_thread", 1).await;
        connection.close();
        let (first, second) = tokio::join!(first, second);
        assert!(first.is_err());
        assert!(second.is_err());
        assert!(desktop.native_reads.lock().unwrap().is_empty());
        assert!(!desktop.native_threads.read().await.contains_key(CHAT));
    }

    #[tokio::test]
    async fn accepted_send_refreshes_again_after_an_overlapping_native_read() {
        let (_fixture, desktop, peer, connection) = read_fixture().await;
        let mut live = desktop.subscribe(CHAT);
        peer.wait_calls("read_thread", 2).await;
        // 首帧和安装监听后的核对均结束后，再制造发送与读取的实际重叠。
        tokio::time::timeout(Duration::from_secs(5), async {
            while !desktop.native_reads.lock().unwrap().is_empty() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        peer.hold_sends.store(true, Ordering::Release);
        let send = {
            let desktop = desktop.clone();
            tokio::spawn(async move {
                desktop
                    .send_message(CHAT, "合成输入", "send-test", &[], &MessageModel::default())
                    .await
            })
        };
        peer.wait_calls("send_message_to_thread", 1).await;
        peer.hold_reads.store(true, Ordering::Release);
        desktop
            .follows
            .lock()
            .unwrap()
            .get(CHAT)
            .unwrap()
            .refresh
            .notify_one();
        peer.wait_calls("read_thread", 4).await;
        peer.release_sends.add_permits(1);
        assert_eq!(send.await.unwrap().unwrap()["status"], "accepted");
        peer.release_reads.add_permits(1);
        peer.wait_calls("read_thread", 5).await;
        peer.reads.lock().await.get_mut(CHAT).unwrap()["turns"] = json!([
            {"id":"confirmed-turn","startedAt":100,"status":"completed","items":[]}
        ]);
        peer.release_reads.add_permits(1);
        tokio::time::timeout(
            Duration::from_secs(5),
            live.wait_for(|view| {
                view.snapshot
                    .as_ref()
                    .is_some_and(|snapshot| snapshot["firstTurnObserved"] == "confirmed-turn")
            }),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(peer.count("read_thread").await, 5);
        drop(live);
        tokio::time::timeout(Duration::from_secs(3), async {
            while desktop.follows.lock().unwrap().contains_key(CHAT) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert!(desktop.native_reads.lock().unwrap().is_empty());
        desktop.close().await;
        connection.close();
    }

    #[test]
    fn native_summary_updates_status_but_never_replaces_full_saved_content() {
        let history = json!({"thread":{"id":"chat","model":"saved-model"},"nextCursor":"older","turns":[{"id":"turn","startedAt":10,"status":"inProgress","items":[{"id":"user","type":"userMessage","text":"真实输入"},{"id":"reply","type":"agentMessage","text":"完整正文"}]}]});
        let native = json!({"thread":{"id":"chat","status":{"type":"idle"}},"turns":[{"id":"turn","startedAt":10,"status":"completed","items":[{"id":"reply","type":"agentMessage","text":"截断的摘要"}]}]});
        let merged = merge_native_snapshot(history, native);
        assert_eq!(merged["turns"][0]["items"][1]["text"], "完整正文");
        assert_eq!(merged["turns"][0]["items"][0]["text"], "真实输入");
        assert_eq!(merged["turns"][0]["status"], "completed");
        assert_eq!(merged["nextCursor"], "older");
        assert_eq!(merged["thread"]["model"], "saved-model");
        assert_eq!(merged["firstTurnObserved"], "turn");
    }

    #[test]
    fn native_questions_remain_readable_until_an_authoritative_answer() {
        let history = json!({"thread":{"id":"chat"},"turns":[{"id":"turn","startedAt":10,"items":[{"id":"question","type":"agentMessage","questions":[{"title":"选择颜色","options":["蓝色","绿色"]}]}]}]});
        let mut merged = merge_native_snapshot(history, json!({"turns":[]}));
        assert_eq!(
            merged["interactions"][0]["questions"][0]["question"],
            "选择颜色"
        );
        assert_eq!(merged["interactions"][0]["replySupported"], true);
        assert_eq!(merged["interactions"][0]["skipSupported"], false);
        let reply = format!(
            "<send_user_message_question_reply>{}</send_user_message_question_reply>",
            json!([{"questionItemId":merged["interactions"][0]["questions"][0]["id"],"question":"选择颜色","answer":"蓝色"}])
        );
        // 委派工具文字或模型确认不能冒充官方问题生命周期结束。
        merged["turns"][0]["items"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id":"delegation","type":"functionCallOutput","output":reply}));
        merged = merge_native_snapshot(merged, json!({"turns":[]}));
        assert_eq!(merged["interactions"].as_array().unwrap().len(), 1);
        merged["turns"][0]["items"].as_array_mut().unwrap().push(json!({
            "id":"official-delivery","type":"functionCallOutput","namespace":"codex_app","name":"send_message_to_thread",
            "output":format!("<codex_delegation><source_thread_id>origin</source_thread_id><input>{reply}</input></codex_delegation>")
        }));
        merged = merge_native_snapshot(merged, json!({"turns":[]}));
        assert_eq!(merged["interactions"].as_array().unwrap().len(), 1);
        assert_eq!(merged["interactions"][0]["deliveryStatus"], "accepted");
        assert_eq!(merged["interactions"][0]["replySupported"], false);
        merged["turns"][0]["items"].as_array_mut().unwrap().push(
            json!({"id":"answer","type":"userMessage","content":[{"type":"text","text":reply}]}),
        );
        merged = merge_native_snapshot(merged, json!({"turns":[]}));
        assert!(merged["interactions"].as_array().unwrap().is_empty());
    }
}

#[derive(Deserialize, Serialize, Debug)]
pub struct QueueChange {
    pub revision: String,
    #[serde(flatten)]
    pub operation: QueueOperation,
}
#[derive(Deserialize, Serialize, Debug)]
#[serde(
    tag = "action",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum QueueOperation {
    Delete { message_id: String },
    Reorder { message_ids: Vec<String> },
    Edit { message_id: String, prompt: String },
    Send { message_id: String },
}
impl QueueChange {
    pub fn parse(value: Value) -> Result<Self> {
        let change: Self = serde_json::from_value(value)
            .map_err(|_| BridgeError::invalid("队列操作无效，请刷新后重试。"))?;
        let valid = |id: &str| !id.is_empty() && id.len() <= 200;
        let ids = match &change.operation {
            QueueOperation::Reorder { message_ids } => message_ids.iter().all(|s| valid(s)),
            QueueOperation::Delete { message_id }
            | QueueOperation::Edit { message_id, .. }
            | QueueOperation::Send { message_id } => valid(message_id),
        };
        if change.revision.len() != 64
            || !change
                .revision
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            || !ids
        {
            return Err(BridgeError::invalid("队列操作无效，请刷新后重试。"));
        }
        Ok(change)
    }
}
