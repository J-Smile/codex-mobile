//! Project and thread catalogs from Codex's official desktop tools.
use crate::{desktop::Desktop, BridgeError, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    future::Future,
};

const NATIVE_PAGE_LIMIT: usize = 50;
const FILTERED_PAGE_READS: usize = 2;

#[derive(Clone, Debug, Default, PartialEq, Eq, Hash)]
pub(crate) struct CatalogWindow {
    pub recent: bool,
    pub project_id: Option<String>,
    pub query: String,
    pub archived: bool,
    pub cursor: Option<String>,
    pub limit: usize,
}

#[derive(Clone, Debug)]
pub(crate) struct CatalogView {
    pub epoch: String,
    pub revision: u64,
    pub data: Option<std::sync::Arc<Value>>,
    pub error: Option<String>,
}

pub(crate) struct CatalogFollow {
    pub window: CatalogWindow,
    pub updates: tokio::sync::watch::Sender<CatalogView>,
    pub finished: std::sync::atomic::AtomicBool,
}

#[derive(Default)]
struct CatalogRow {
    index: Option<usize>,
    title: Option<Value>,
    status: Option<Value>,
    refresh_status: bool,
}

impl CatalogFollow {
    pub fn new(
        window: CatalogWindow,
    ) -> (
        std::sync::Arc<Self>,
        tokio::sync::watch::Receiver<CatalogView>,
    ) {
        let (updates, receiver) = tokio::sync::watch::channel(CatalogView {
            epoch: uuid::Uuid::new_v4().to_string(),
            revision: 0,
            data: None,
            error: None,
        });
        (
            std::sync::Arc::new(Self {
                window,
                updates,
                finished: std::sync::atomic::AtomicBool::new(false),
            }),
            receiver,
        )
    }

    fn publish(
        &self,
        mut data: Value,
        mut statuses: HashMap<String, Value>,
        metadata: &mut HashMap<String, CatalogRow>,
    ) {
        let rows = data["threads"].as_array_mut().unwrap();
        let mut retained = HashMap::with_capacity(rows.len());
        for (index, thread) in rows.iter_mut().enumerate() {
            let id = thread["id"].as_str().unwrap();
            let (id, mut row) = metadata
                .remove_entry(id)
                .unwrap_or_else(|| (id.to_owned(), CatalogRow::default()));
            row.index = Some(index);
            // 读取期间收到的状态优先，标题在索引追上后交还给索引。
            if row.status.is_none() {
                row.status = statuses.remove(&id);
            }
            if let Some(status) = &row.status {
                thread["status"] = status.clone();
            }
            if row.title.as_ref() == thread.get("title") {
                row.title = None;
            } else if let Some(title) = &row.title {
                thread["title"] = title.clone();
            }
            retained.insert(id, row);
        }
        *metadata = retained;
        self.updates.send_if_modified(|view| {
            if view.data.as_deref() == Some(&data) && view.error.is_none() {
                return false;
            }
            view.data = Some(std::sync::Arc::new(data));
            view.error = None;
            view.revision += 1;
            true
        });
    }

    fn patch(&self, change: &CatalogRow) -> bool {
        let Some(index) = change.index else {
            return false;
        };
        self.updates.send_if_modified(|view| {
            let Some(data) = view.data.as_mut() else {
                return false;
            };
            let mut changed = false;
            for (key, value) in [("title", &change.title), ("status", &change.status)] {
                let Some(value) = value else { continue };
                if data["threads"][index].get(key) != Some(value) {
                    std::sync::Arc::make_mut(data)["threads"][index][key] = value.clone();
                    changed = true;
                }
            }
            if changed {
                view.revision += 1;
            }
            changed
        })
    }

    fn visible_title_matches(&self, index: Option<usize>, title: &Value) -> bool {
        let Some(index) = index else {
            return false;
        };
        self.updates
            .borrow()
            .data
            .as_ref()
            .and_then(|data| data["threads"].get(index))
            .and_then(|thread| thread.get("title"))
            .is_some_and(|current| current == title)
    }

    // 返回值直接表示是否需要启动下一次 catalog_window 读取。
    fn apply_change(&self, row: &mut CatalogRow, change: &Value) -> bool {
        if let Some(title) = change.get("title") {
            // 只有当前行尚未显示该标题，或已有待落库事件标题不同，才保留事件值。
            // 这样索引已经追上 A 后再次收到 A 不会留下 A 覆盖未来索引 B。
            if !self.visible_title_matches(row.index, title)
                || row.title.as_ref().is_some_and(|pending| pending != title)
            {
                row.title = Some(title.clone());
            }
        }
        if let Some(status) = change.get("status").filter(|s| !s.is_null()) {
            row.status = Some(status.clone());
            row.refresh_status = false;
        } else if change.get("title").is_none() || change.get("status").is_some() {
            row.refresh_status = true;
        }
        let has_value = change.get("title").is_some()
            || change.get("status").is_some_and(|status| !status.is_null());
        let invalidates_status = change.get("status").is_some_and(Value::is_null);
        let visible_changed = self.patch(row);
        visible_changed || row.index.is_none() || !has_value || invalidates_status
    }

    pub async fn run(
        self: std::sync::Arc<Self>,
        desktop: std::sync::Arc<Desktop>,
        mut watcher: crate::native_events::CatalogWatch,
        cancel: tokio_util::sync::CancellationToken,
    ) {
        use crate::app_server::AppServerEvent;
        use std::{sync::atomic::Ordering, time::Duration};
        use tokio::{
            sync::broadcast::error::RecvError,
            time::{sleep_until, Instant},
        };
        // 监听与事件订阅均先于读取，读取中的失效只留下一个待处理标记。
        let mut events = desktop.session.events.subscribe();
        let mut connections = desktop.session.connections.subscribe();
        let mut generation = String::new();
        let mut reading = None;
        let mut dirty = true;
        let mut next_read = Instant::now();
        let mut metadata = HashMap::<String, CatalogRow>::new();
        loop {
            if dirty && reading.is_none() && Instant::now() >= next_read {
                dirty = false;
                next_read = Instant::now() + Duration::from_millis(50);
                let desktop = desktop.clone();
                let window = self.window.clone();
                // 只复用官方状态。上次来自历史的回退值不能盖住本次落库的变化。
                let mut known = HashSet::with_capacity(metadata.len());
                for (id, row) in &mut metadata {
                    if row.index.is_some() && !row.refresh_status {
                        known.insert(id.clone());
                    } else {
                        row.status = None;
                        row.refresh_status = false;
                    }
                }
                reading = Some(Box::pin(async move {
                    let history = desktop.history.clone();
                    let mut data =
                        tokio::task::spawn_blocking(move || history.catalog_window(&window))
                            .await
                            .map_err(|error| BridgeError::unavailable(error.to_string()))??;
                    let ids: Vec<_> = data["threads"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .filter_map(|row| row["id"].as_str())
                        .filter(|id| !known.contains(*id))
                        .collect();
                    let statuses = desktop.catalog_status(&ids).await?;
                    data["capabilities"] = desktop.session.capabilities();
                    Ok::<_, BridgeError>((data, statuses))
                }));
            }
            tokio::select! {
                _ = cancel.cancelled() => break,
                _ = self.updates.closed() => { if desktop.release_catalog(&self) { break; } },
                _ = sleep_until(next_read), if dirty && reading.is_none() => {},
                changed = watcher.changed() => {
                    if !changed {
                        self.updates.send_modify(|view| view.error = Some("目录变化监听已中断，请刷新目录。".into()));
                        break;
                    }
                    dirty = true;
                },
                connected = connections.recv() => {
                    if let Ok(connection) = connected {
                        if generation != connection.id {
                            generation = connection.id.clone();
                            metadata.clear();
                            reading = None;
                            dirty = true;
                            next_read = Instant::now();
                        }
                    }
                },
                event = events.recv() => match event {
                    Ok(AppServerEvent::Notification { connection_id, message, .. }) => {
                        if message["method"] == "codexMobile/resync" {
                            metadata.clear();
                            reading = None;
                            dirty = true;
                        } else if message["method"] == "codexMobile/catalog/changed" {
                            if !generation.is_empty() && generation != connection_id { continue; }
                            generation = connection_id;
                            let change = &message["params"];
                            if let Some(id) = change["threadId"].as_str() {
                                let row = metadata.entry(id.to_owned()).or_default();
                                // 当前行已显示且显式元数据没有变化时复用这一版本，避免重复索引读取。
                                // 无字段、未知行和 status:null 仍需沿官方索引补齐排序、未读和状态。
                                if self.apply_change(row, change) {
                                    dirty = true;
                                }
                            }
                        }
                    },
                    Ok(AppServerEvent::Disconnected { connection_id, .. }) => {
                        if generation.is_empty() || generation == connection_id {
                            self.updates.send_modify(|view| view.error = Some("官方连接已断开，正在等待恢复。".into()));
                            metadata.clear();
                            reading = None;
                            dirty = false;
                        }
                    },
                    Err(RecvError::Lagged(_)) => {
                        metadata.clear();
                        reading = None;
                        dirty = true;
                    },
                    Err(RecvError::Closed) => break,
                    _ => {},
                },
                result = async { reading.as_mut().unwrap().await }, if reading.is_some() => {
                    reading = None;
                    match result {
                        Ok((data, statuses)) => self.publish(data, statuses, &mut metadata),
                        Err(error) => {
                            self.updates.send_modify(|view| view.error = Some(error.message));
                            // 保留事件期间收到的标题和待补读标记，重试时不能回退到旧目录。
                            for row in metadata.values_mut() {
                                if row.index.is_some() {
                                    row.refresh_status = true;
                                }
                            }
                            // 失败重试只恢复原读取，不发送业务动作。
                            dirty = true;
                            next_read = Instant::now() + Duration::from_secs(2);
                        },
                    }
                },
            }
        }
        self.finished.store(true, Ordering::Release);
    }
}

pub async fn projects(desktop: &Desktop) -> Result<Vec<Value>> {
    normalize_projects(
        desktop
            .tools_call("list_projects", json!({}), None, None)
            .await?,
    )
}

pub fn normalize_projects(native_payload: Value) -> Result<Vec<Value>> {
    let payload = native_payload_value(native_payload)?;
    let mut projects = Vec::new();
    for project in array(&payload, "projects")? {
        if string(project, "projectKind")? != "local" {
            continue;
        }
        if string(project, "hostId")? != "local" {
            continue;
        }
        if string(project, "projectId")?.is_empty() {
            return Err(invalid_native());
        }
        string(project, "label")?;
        string(project, "path")?;
        projects.push(project.clone());
    }
    Ok(projects)
}

pub async fn thread_list(desktop: &Desktop, cursor: Option<&str>) -> Result<Value> {
    let recent = if cursor.is_none() {
        Some(normalize_recent(
            desktop
                .tools_call(
                    "list_threads",
                    json!({"mode":"recent","limit":50}),
                    None,
                    None,
                )
                .await?,
        )?)
    } else {
        None
    };
    let mut page = read_catalog(
        Scope::new(None, "")?,
        cursor,
        NATIVE_PAGE_LIMIT,
        1,
        |args| desktop.tools_call("list_threads", args, None, None),
    )
    .await?;
    if let Some(recent) = recent {
        let history = page["threads"].as_array().unwrap();
        page["threads"] = json!(merge_recent(recent, history));
    }
    Ok(page)
}

pub async fn catalog(
    desktop: &Desktop,
    project: Option<&Value>,
    query: &str,
    cursor: Option<&str>,
    limit: usize,
) -> Result<Value> {
    let scope = Scope::new(project, query)?;
    let mut page = read_catalog(scope.clone(), cursor, limit, FILTERED_PAGE_READS, |args| {
        desktop.tools_call("list_threads", args, None, None)
    })
    .await?;
    let pins: Vec<Value> = normalize_recent(
        desktop
            .tools_call(
                "list_threads",
                json!({"mode":"recent","limit":1}),
                None,
                None,
            )
            .await?,
    )?
    .into_iter()
    .filter(|thread| thread["pinnedIndex"].is_number())
    .collect();
    for thread in page["threads"].as_array_mut().unwrap() {
        if let Some(pin) = pins.iter().find(|pin| pin["id"] == thread["id"]) {
            thread["pinnedIndex"] = pin["pinnedIndex"].clone();
        }
    }
    if cursor.is_none() && query.is_empty() {
        page["threads"] = json!(merge_recent(
            pins.into_iter()
                .filter(|thread| scope.matches(thread))
                .collect(),
            page["threads"].as_array().unwrap()
        ));
    }
    Ok(page)
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct Scope {
    project_id: Option<String>,
    query: String,
}

impl Scope {
    fn new(project: Option<&Value>, query: &str) -> Result<Self> {
        let project_id = project
            .map(|project| {
                project["projectId"]
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .map(str::to_owned)
                    .ok_or_else(|| BridgeError::invalid("聊天项目无效，请返回项目列表。"))
            })
            .transpose()?;
        Ok(Self {
            project_id,
            query: query.trim().to_lowercase(),
        })
    }

    fn matches(&self, thread: &Value) -> bool {
        self.project_id
            .as_deref()
            .is_none_or(|project_id| thread["projectId"].as_str() == Some(project_id))
            && thread["title"]
                .as_str()
                .unwrap()
                .to_lowercase()
                .contains(&self.query)
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Cursor {
    version: u8,
    scope: Scope,
    native_cursor: String,
}

fn cursor_position(cursor: Option<&str>, scope: &Scope) -> Result<Option<String>> {
    let Some(cursor) = cursor else {
        return Ok(None);
    };
    let invalid = || BridgeError::invalid("聊天分页位置无效，请返回第一页。");
    let decoded = URL_SAFE_NO_PAD.decode(cursor).map_err(|_| invalid())?;
    let cursor: Cursor = serde_json::from_slice(&decoded).map_err(|_| invalid())?;
    if cursor.version != 1 || cursor.scope != *scope || cursor.native_cursor.is_empty() {
        return Err(invalid());
    }
    Ok(Some(cursor.native_cursor))
}

async fn read_catalog<F, Fut>(
    scope: Scope,
    cursor: Option<&str>,
    limit: usize,
    max_reads: usize,
    mut fetch: F,
) -> Result<Value>
where
    F: FnMut(Value) -> Fut,
    Fut: Future<Output = Result<Value>>,
{
    if limit == 0 {
        return Err(BridgeError::invalid("聊天分页数量必须大于零。"));
    }
    let mut position = cursor_position(cursor, &scope)?;
    let mut threads = Vec::new();
    let mut ids = HashSet::new();
    for _ in 0..max_reads {
        // Reading only the remaining count avoids consuming matches which
        // would otherwise have to be buffered after the native cursor.
        let native_limit = (limit - threads.len()).min(NATIVE_PAGE_LIMIT);
        let mut args = json!({
            "mode":"history", "source":"codex", "hostId":"local",
            "archived":false, "limit":native_limit
        });
        if let Some(cursor) = &position {
            args["cursor"] = json!(cursor);
        }
        let payload = native_payload_value(fetch(args).await?)?;
        if array(&payload, "threads")?.len() > native_limit {
            return Err(BridgeError::unavailable(
                "Codex 返回的聊天页超过请求数量，请重试。",
            ));
        }
        for thread in local_threads(&payload, "threads")? {
            if scope.matches(&thread) && ids.insert(thread["id"].as_str().unwrap().to_owned()) {
                threads.push(thread);
            }
        }
        let next = match payload.get("nextCursor") {
            Some(Value::Null) => None,
            Some(Value::String(cursor)) if !cursor.is_empty() => Some(cursor.clone()),
            _ => return Err(invalid_native()),
        };
        if next.is_some() && next == position {
            return Err(BridgeError::unavailable(
                "Codex 的聊天分页位置没有前进，请返回第一页。",
            ));
        }
        position = next;
        if position.is_none() || threads.len() == limit {
            break;
        }
    }
    let next_cursor = position.map(|native_cursor| {
        URL_SAFE_NO_PAD.encode(
            serde_json::to_vec(&Cursor {
                version: 1,
                scope,
                native_cursor,
            })
            .unwrap(),
        )
    });
    Ok(json!({"threads":threads,"nextCursor":next_cursor}))
}

fn normalize_recent(native_payload: Value) -> Result<Vec<Value>> {
    let payload = native_payload_value(native_payload)?;
    let mut pinned = local_threads(&payload, "pinnedThreads")?;
    pinned.sort_by_key(|thread| thread["pinnedIndex"].as_u64().unwrap_or(u64::MAX));
    for (index, thread) in pinned.iter_mut().enumerate() {
        if thread.get("pinnedIndex").is_none() {
            thread["pinnedIndex"] = json!(index + 1);
        }
    }
    pinned.extend(local_threads(&payload, "threads")?);
    Ok(pinned)
}

fn merge_recent(recent: Vec<Value>, history: &[Value]) -> Vec<Value> {
    let mut entries = indexmap::IndexMap::new();
    for thread in recent.into_iter().chain(history.iter().cloned()) {
        entries
            .entry(thread["id"].as_str().unwrap().to_owned())
            .or_insert(thread);
    }
    entries.into_values().collect()
}

fn local_threads(payload: &Value, field: &str) -> Result<Vec<Value>> {
    let mut threads = Vec::new();
    for thread in array(payload, field)? {
        if string(thread, "kind")? != "codex" {
            continue;
        }
        if string(thread, "hostId")? != "local" {
            continue;
        }
        if string(thread, "id")?.is_empty() {
            return Err(invalid_native());
        }
        string(thread, "title")?;
        if !matches!(
            thread.get("projectId"),
            Some(Value::Null | Value::String(_))
        ) {
            return Err(invalid_native());
        }
        threads.push(thread.clone());
    }
    Ok(threads)
}

fn native_payload_value(mut payload: Value) -> Result<Value> {
    if payload["isError"] == true {
        let message = content_text(&payload);
        return Err(BridgeError::unavailable(if message.is_empty() {
            "Codex 未能读取聊天目录。".to_owned()
        } else {
            message
        }));
    }
    if let Some(structured) = payload.get("structuredContent") {
        payload = structured.clone();
    } else if payload.get("content").is_some() {
        payload = serde_json::from_str(&content_text(&payload)).map_err(|_| invalid_native())?;
    }
    if let Some(error) = payload.get("error").filter(|error| !error.is_null()) {
        return Err(BridgeError::unavailable(
            error["message"]
                .as_str()
                .unwrap_or("Codex 未能读取聊天目录。"),
        ));
    }
    if !payload.is_object() {
        return Err(invalid_native());
    }
    Ok(payload)
}

fn content_text(payload: &Value) -> String {
    payload["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|content| content["type"] == "text")
        .filter_map(|content| content["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n")
}

fn array<'a>(payload: &'a Value, field: &str) -> Result<&'a Vec<Value>> {
    payload[field].as_array().ok_or_else(invalid_native)
}

fn string<'a>(payload: &'a Value, field: &str) -> Result<&'a str> {
    payload[field].as_str().ok_or_else(invalid_native)
}

fn invalid_native() -> BridgeError {
    BridgeError::unavailable("Codex 返回的聊天目录格式无效。")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn partial_catalog_updates_preserve_prior_snapshots_and_ignore_duplicates() {
        let (follow, receiver) = CatalogFollow::new(CatalogWindow::default());
        let mut metadata = HashMap::new();
        let page = json!({"threads":[
            {"id":"first","title":"保留"},
            {"id":"second","title":"旧标题","status":"active","isUnread":true}
        ]});
        follow.publish(page, HashMap::new(), &mut metadata);
        let previous = receiver.borrow().clone();
        metadata.get_mut("second").unwrap().refresh_status = true;
        follow.patch(metadata.get("second").unwrap());
        assert_eq!(receiver.borrow().revision, previous.revision);
        assert_eq!(
            receiver.borrow().data.as_ref().unwrap()["threads"][1]["status"],
            "active"
        );
        metadata.get_mut("second").unwrap().title = Some(json!("新标题"));
        follow.patch(metadata.get("second").unwrap());
        follow.patch(metadata.get("second").unwrap());
        let current = receiver.borrow().clone();
        assert_eq!(current.revision, previous.revision + 1);
        assert_eq!(previous.data.unwrap()["threads"][1]["title"], "旧标题");
        assert_eq!(
            current.data.as_ref().unwrap()["threads"],
            json!([
                {"id":"first","title":"保留"},
                {"id":"second","title":"新标题","status":"active","isUnread":true}
            ])
        );

        // 读取期间收到等待事件，随后旧状态回包且目录重排。已离开窗口的行不再保留。
        let waiting = json!({"type":"active","activeFlags":["waitingOnUserInput"]});
        metadata.get_mut("second").unwrap().status = Some(waiting.clone());
        follow.patch(metadata.get("second").unwrap());
        follow.publish(
            json!({"threads":[{"id":"second","title":"新标题"},{"id":"third","status":"idle"}]}),
            HashMap::from([("second".to_owned(), json!("idle"))]),
            &mut metadata,
        );
        assert!(!metadata.contains_key("first"));
        assert!(metadata.get("second").unwrap().title.is_none());
        metadata.get_mut("second").unwrap().title = Some(json!("重排后"));
        follow.patch(metadata.get("second").unwrap());
        assert_eq!(
            receiver.borrow().data.as_ref().unwrap()["threads"],
            json!([
                {"id":"second","title":"重排后","status":waiting},
                {"id":"third","status":"idle"}
            ])
        );
    }

    #[test]
    fn visible_status_change_requests_a_refresh_but_duplicates_do_not() {
        let (follow, receiver) = CatalogFollow::new(CatalogWindow::default());
        let mut metadata = HashMap::new();
        let active = json!({"type":"active","activeFlags":[]});
        follow.publish(
            json!({"threads":[{"id":"chat","status":"idle"}]}),
            HashMap::from([("chat".to_owned(), active.clone())]),
            &mut metadata,
        );
        let revision = receiver.borrow().revision;
        let row = metadata.get_mut("chat").unwrap();
        assert!(!follow.apply_change(row, &json!({"threadId":"chat","status":active})));
        assert_eq!(receiver.borrow().revision, revision);

        let waiting = json!({"type":"active","activeFlags":["waitingOnUserInput"]});
        let change = json!({"threadId":"chat","status":waiting});
        assert!(follow.apply_change(row, &change));
        assert_eq!(
            receiver.borrow().data.as_ref().unwrap()["threads"][0]["status"],
            waiting
        );
        assert_eq!(receiver.borrow().revision, revision + 1);
        assert!(!follow.apply_change(row, &change));
        assert_eq!(receiver.borrow().revision, revision + 1);
    }

    #[test]
    fn status_invalidations_request_a_read_without_clearing_visible_status() {
        let (follow, receiver) = CatalogFollow::new(CatalogWindow::default());
        let mut metadata = HashMap::new();
        let page = json!({"threads":[{"id":"chat","title":"A","status":"idle"}]});
        follow.publish(page.clone(), HashMap::new(), &mut metadata);
        let revision = receiver.borrow().revision;
        for change in [
            json!({"threadId":"chat","status":null}),
            json!({"threadId":"chat"}),
            json!({"threadId":"chat","title":"A","status":null}),
        ] {
            let row = metadata.get_mut("chat").unwrap();
            assert!(follow.apply_change(row, &change), "{change}");
            assert!(row.refresh_status);
            assert_eq!(receiver.borrow().data.as_deref(), Some(&page));
            assert_eq!(receiver.borrow().revision, revision);

            // 先前启动的读取完成后，失效标记仍要留给下一次读取。
            follow.publish(page.clone(), HashMap::new(), &mut metadata);
            let row = metadata.get_mut("chat").unwrap();
            assert!(row.refresh_status);

            // 显式同值事件可解除状态失效，无需再追加读取。
            assert!(!follow.apply_change(row, &json!({"threadId":"chat","status":"idle"})));
            assert!(!row.refresh_status);
            assert_eq!(receiver.borrow().revision, revision);
        }
    }

    #[test]
    fn unchanged_catalog_after_error_notifies_subscribers_once() {
        let (follow, mut receiver) = CatalogFollow::new(CatalogWindow::default());
        let mut metadata = HashMap::new();
        let page = json!({"threads":[{"id":"chat","status":"idle"}]});
        follow.publish(page.clone(), HashMap::new(), &mut metadata);
        let initial = receiver.borrow_and_update().clone();
        follow
            .updates
            .send_modify(|view| view.error = Some("目录读取失败".into()));
        assert!(receiver.borrow_and_update().error.is_some());

        // 重试读到相同内容也要清除错误，让旧基线收到新快照。
        follow.publish(page.clone(), HashMap::new(), &mut metadata);
        assert!(receiver.has_changed().unwrap());
        let recovered = receiver.borrow_and_update().clone();
        assert!(recovered.error.is_none());
        assert_eq!(recovered.epoch, initial.epoch);
        assert_eq!(recovered.revision, initial.revision + 1);
        assert_eq!(recovered.data, initial.data);

        follow.publish(page, HashMap::new(), &mut metadata);
        assert!(!receiver.has_changed().unwrap());
    }

    #[test]
    fn status_outside_window_requests_a_read_and_wins_over_in_flight_result() {
        let (follow, receiver) = CatalogFollow::new(CatalogWindow::default());
        let mut metadata = HashMap::new();
        let page = json!({"threads":[{"id":"chat","status":"idle"}]});
        follow.publish(page.clone(), HashMap::new(), &mut metadata);
        let revision = receiver.borrow().revision;

        // 索引读取尚未返回，事件对应的聊天还不在当前窗口。
        let row = metadata.entry("other".to_owned()).or_default();
        let status = json!({"type":"active","activeFlags":["waitingOnApproval"]});
        assert!(follow.apply_change(row, &json!({"threadId":"other","status":status})));
        assert_eq!(receiver.borrow().data.as_deref(), Some(&page));
        assert_eq!(receiver.borrow().revision, revision);

        follow.publish(
            json!({"threads":[{"id":"other"},{"id":"chat","status":"active"}]}),
            HashMap::from([("other".to_owned(), json!("idle"))]),
            &mut metadata,
        );
        let view = receiver.borrow();
        assert_eq!(view.revision, revision + 1);
        // 新行保留事件状态，原行的历史回退值随索引更新。
        assert_eq!(
            view.data.as_ref().unwrap()["threads"],
            json!([{"id":"other","status":status},{"id":"chat","status":"active"}])
        );
        assert!(metadata["chat"].status.is_none());
    }

    #[test]
    fn duplicate_title_does_not_keep_override_or_request_catalog_refresh() {
        let (follow, receiver) = CatalogFollow::new(CatalogWindow::default());
        let mut metadata = HashMap::new();
        follow.publish(
            json!({"threads":[{"id":"chat","title":"A"}]}),
            HashMap::new(),
            &mut metadata,
        );
        let row = metadata.get_mut("chat").unwrap();
        assert!(!follow.apply_change(row, &json!({"threadId":"chat","title":"A"})));
        assert!(row.title.is_none());

        let revision = receiver.borrow().revision;
        follow.publish(
            json!({"threads":[{"id":"chat","title":"B"}]}),
            HashMap::new(),
            &mut metadata,
        );
        assert_eq!(
            receiver.borrow().data.as_ref().unwrap()["threads"][0]["title"],
            "B"
        );
        assert_eq!(receiver.borrow().revision, revision + 1);
    }

    #[test]
    fn title_event_precedes_lagging_index_and_new_title_replaces_it() {
        let (follow, receiver) = CatalogFollow::new(CatalogWindow::default());
        let mut metadata = HashMap::new();
        let row = metadata.entry("chat".to_owned()).or_default();
        assert!(follow.apply_change(row, &json!({"threadId":"chat","title":"A"})));
        assert_eq!(row.title, Some(json!("A")));

        follow.publish(
            json!({"threads":[{"id":"chat","title":"old index"}]}),
            HashMap::new(),
            &mut metadata,
        );
        assert_eq!(
            receiver.borrow().data.as_ref().unwrap()["threads"][0]["title"],
            "A"
        );
        assert_eq!(metadata["chat"].title, Some(json!("A")));

        let row = metadata.get_mut("chat").unwrap();
        assert!(follow.apply_change(row, &json!({"threadId":"chat","title":"C"})));
        assert_eq!(
            receiver.borrow().data.as_ref().unwrap()["threads"][0]["title"],
            "C"
        );
        assert_eq!(metadata["chat"].title, Some(json!("C")));

        follow.publish(
            json!({"threads":[{"id":"chat","title":"C"}]}),
            HashMap::new(),
            &mut metadata,
        );
        assert!(metadata["chat"].title.is_none());
    }

    #[test]
    fn duplicate_pending_title_survives_a_stale_read_but_not_window_exit() {
        let (follow, receiver) = CatalogFollow::new(CatalogWindow::default());
        let mut metadata = HashMap::new();
        let page = json!({"threads":[{"id":"chat","title":"旧标题"}]});
        follow.publish(page.clone(), HashMap::new(), &mut metadata);

        let row = metadata.get_mut("chat").unwrap();
        let rename = json!({"threadId":"chat","title":"事件标题"});
        assert!(follow.apply_change(row, &rename));
        let revision = receiver.borrow().revision;
        assert!(!follow.apply_change(row, &rename));
        follow.publish(page, HashMap::new(), &mut metadata);
        assert_eq!(receiver.borrow().revision, revision);
        assert_eq!(
            receiver.borrow().data.as_ref().unwrap()["threads"][0]["title"],
            "事件标题"
        );

        follow.publish(json!({"threads":[]}), HashMap::new(), &mut metadata);
        assert!(!metadata.contains_key("chat"));
        let returned = json!({"threads":[{"id":"chat","title":"重新进入后的标题"}]});
        follow.publish(returned.clone(), HashMap::new(), &mut metadata);
        assert_eq!(receiver.borrow().data.as_deref(), Some(&returned));
    }

    fn find_row<'a>(page: &'a Value, id: &str) -> Option<&'a Value> {
        page["threads"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["id"] == id)
    }

    fn assert_filtered_source_rows_absent(page: &Value) {
        assert!(page["threads"].as_array().unwrap().iter().all(|row| {
            !matches!(
                row["id"].as_str(),
                Some("hidden-source" | "hidden-thread-source")
            )
        }));
    }

    #[test]
    fn history_search_matches_literal_characters_in_the_displayed_title() {
        use crate::{history::History, test_support::Fixture};

        let fixture = Fixture::new();
        let home = &fixture.paths.codex_home;
        let database = rusqlite::Connection::open(home.join("state_5.sqlite")).unwrap();
        let title = r"进度 100%_C:\work";
        database
            .execute(
                "UPDATE threads SET title=?, name=CASE id WHEN 'chat' THEN '' ELSE '新标题' END",
                [title],
            )
            .unwrap();
        let history = History::new(home.clone());
        for query in ["%", "_", "\\", title] {
            let page = history
                .navigation_catalog(None, query, None, 30, false)
                .unwrap();
            let rows = page["threads"].as_array().unwrap();
            assert_eq!(rows.len(), 1, "搜索词 {query:?}");
            assert_eq!(rows[0]["id"], "chat");
            assert_eq!(rows[0]["title"], title);
        }
    }

    #[test]
    fn same_root_projects_keep_catalog_pages_and_search_cursors_separate() {
        use crate::{history::History, test_support::Fixture};

        let fixture = Fixture::new();
        let home = &fixture.paths.codex_home;
        let database = rusqlite::Connection::open(home.join("state_5.sqlite")).unwrap();
        // 两个项目共用根目录。other 在索引中仍属 A，桌面已将它移到 B。
        database
            .execute_batch(
                "UPDATE threads SET project_id='server-a';
                 INSERT INTO threads (id,title,cwd,source,thread_source,archived,project_id,recency_at_ms)
                 SELECT 'first',title,cwd,source,thread_source,archived,project_id,200
                 FROM threads WHERE id='chat';",
            )
            .unwrap();
        for (id, title, source, thread_source, recency) in [
            ("hidden-source", "样例 不支持来源", "chatgpt", "user", 300),
            (
                "hidden-thread-source",
                "样例 不支持线程来源",
                "vscode",
                "system",
                250,
            ),
        ] {
            database
                .execute(
                    "INSERT INTO threads (id,title,cwd,source,thread_source,archived,project_id,recency_at_ms) VALUES (?,?,?,?,?,0,'server-a',?)",
                    rusqlite::params![id, title, fixture.temp.path().to_string_lossy(), source, thread_source, recency],
                )
                .unwrap();
        }
        let project = json!({"name":"同名项目","rootPaths":[fixture.temp.path()]});
        let host = format!("local:{}", home.display());
        let path = home.join(".codex-global-state.json");
        let mut settings = json!({
            "local-projects":{"A":project,"B":project},
            "pinned-thread-ids":["hidden-source","hidden-thread-source","first"],
            "app-server-project-id-by-legacy-project-id-by-host":{(host):{"A":"server-a"}},
            "thread-project-assignments":{"other":{"projectKind":"local","projectId":"B"}}
        });
        let mut only_b = settings.clone();
        only_b["local-projects"] = json!({"B":project});
        let history = History::new(home.clone());
        for query in ["", "样例"] {
            std::fs::write(&path, settings.to_string()).unwrap();
            let page = |project: &str, cursor: Option<&str>| {
                history.navigation_catalog(Some(project), query, cursor, 1, false)
            };
            let first = page("A", None).unwrap();
            let cursor = Some(first["nextCursor"].as_str().unwrap());
            assert_eq!(first["threads"][0]["id"], "first");
            assert_filtered_source_rows_absent(&first);
            assert_eq!(page("B", cursor).unwrap_err().status, 400);
            let second = page("A", cursor).unwrap();
            assert_eq!(second["threads"][0]["id"], "chat");
            assert_filtered_source_rows_absent(&second);
            assert_eq!(second["threads"][0]["projectId"], "A");
            assert!(second["nextCursor"].is_null());
            let other = page("B", None).unwrap();
            assert_eq!(other["threads"][0]["id"], "other");
            assert_eq!(other["threads"][0]["projectId"], "B");
            assert_filtered_source_rows_absent(&other);
            assert!(other["nextCursor"].is_null());

            // 改名不改变分页范围。保留项目 ID 但更换根目录时，须从新首页取游标。
            let mut updated = settings.clone();
            updated["local-projects"]["A"]["name"] = json!("新名称");
            std::fs::write(&path, updated.to_string()).unwrap();
            assert_eq!(page("A", cursor).unwrap(), second);
            updated["local-projects"]["A"]["rootPaths"] = json!([home]);
            std::fs::write(&path, updated.to_string()).unwrap();
            assert_eq!(page("A", cursor).unwrap_err().status, 400);
            let restarted = page("A", None).unwrap();
            let current = Some(restarted["nextCursor"].as_str().unwrap());
            assert_eq!(page("A", current).unwrap(), second);

            // 移除 A 后，旧筛选和续页都不能按同一路径落到 B。
            std::fs::write(&path, only_b.to_string()).unwrap();
            assert_eq!(page("A", None).unwrap_err().status, 404);
            assert_eq!(page("A", cursor).unwrap_err().status, 404);
            assert_eq!(page("B", None).unwrap(), other);
        }

        // 桌面明确移出项目后，置顶和旧的项目映射都不能恢复原归属。
        database
            .execute(
                "UPDATE threads SET project_id=NULL WHERE id IN ('hidden-source','hidden-thread-source')",
                [],
            )
            .unwrap();
        settings["projectless-thread-ids"] = json!(["other", "chat"]);
        settings["pinned-thread-ids"] = json!(["other", "hidden-source", "hidden-thread-source"]);
        std::fs::write(&path, settings.to_string()).unwrap();
        let window = |project: &str| {
            history
                .catalog_window(&CatalogWindow {
                    project_id: Some(project.into()),
                    limit: 1,
                    ..Default::default()
                })
                .unwrap()
        };
        let remaining = window("A");
        assert_eq!(remaining["threads"][0]["id"], "first");
        assert_filtered_source_rows_absent(&remaining);
        assert!(remaining["nextCursor"].is_null());
        assert_eq!(window("B")["threads"], json!([]));

        let unassigned = window("");
        assert_filtered_source_rows_absent(&unassigned);
        let pin = &unassigned["threads"][0];
        assert_eq!(pin["id"], "other");
        assert_eq!(pin["pinnedIndex"], 1);
        assert_eq!(pin.get("projectId"), Some(&Value::Null));
        let cursor = Some(unassigned["nextCursor"].as_str().unwrap());
        let unassigned_page = |cursor: Option<&str>, archived: bool| {
            history.navigation_catalog(Some(""), "", cursor, 1, archived)
        };
        let next = unassigned_page(cursor, false).unwrap();
        assert_eq!(next["threads"][0]["id"], "chat");
        assert_filtered_source_rows_absent(&next);
        assert_eq!(next["threads"][0].get("projectId"), Some(&Value::Null));
        assert!(next["nextCursor"].is_null());

        // 设置仍保留置顶 ID 时，归档行不能补回普通首页，原游标仍能读到下一行。
        database
            .execute("UPDATE threads SET archived=1 WHERE id='other'", [])
            .unwrap();
        let active = window("");
        assert_eq!(active["threads"], next["threads"]);
        assert!(active["nextCursor"].is_null());
        assert_eq!(unassigned_page(cursor, false).unwrap(), next);
        assert_eq!(unassigned_page(cursor, true).unwrap_err().status, 400);
        let archived = unassigned_page(None, true).unwrap();
        assert_eq!(archived["threads"][0]["id"], "other");
        assert_eq!(archived["threads"][0]["archived"], true);
        assert_eq!(archived["threads"][0].get("projectId"), Some(&Value::Null));
        assert!(archived["nextCursor"].is_null());
        database
            .execute("UPDATE threads SET archived=0 WHERE id='other'", [])
            .unwrap();
        assert_eq!(window(""), unassigned);
        assert_eq!(unassigned_page(None, true).unwrap()["threads"], json!([]));

        // 归属标在其他主机时，不能用索引中的 A 或本机保存的 B 认领置顶行。
        settings["projectless-thread-ids"] = json!([]);
        settings["thread-project-membership-host-ids"] = json!({"other":"remote"});
        std::fs::write(&path, settings.to_string()).unwrap();
        assert!(find_row(&window("A"), "other").is_none());
        assert_eq!(window("B")["threads"], json!([]));
        let remote = window("");
        assert_eq!(remote["threads"], json!([pin]));
        assert!(remote["nextCursor"].is_null());
        let metadata = history.metadata("other", false).unwrap();
        assert_eq!(metadata.get("projectId"), Some(&Value::Null));

        settings["thread-project-membership-host-ids"]["other"] = json!("local");
        std::fs::write(&path, settings.to_string()).unwrap();
        assert_eq!(window("")["threads"], json!([]));
        let local = window("B");
        assert_eq!(local["threads"][0]["id"], "other");
        assert_eq!(local["threads"][0]["pinnedIndex"], 1);
        assert_eq!(local["threads"][0]["projectId"], "B");
        assert_eq!(history.metadata("other", false).unwrap()["projectId"], "B");
    }

    fn insert_catalog_batches(fixture: &crate::test_support::Fixture) {
        let database =
            rusqlite::Connection::open(fixture.paths.codex_home.join("state_5.sqlite")).unwrap();
        database
            .execute_batch(
                "WITH RECURSIVE batch(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM batch WHERE n<100)
                 INSERT INTO threads (id,title,cwd,source,thread_source,archived,recency_at_ms)
                 SELECT 'batch-'||n,'状态批查','/fixture','cli','user',0,1000-n FROM batch
                 UNION ALL SELECT 'archived','状态批查','/fixture','cli','user',1,1000;",
            )
            .unwrap();
    }

    async fn recent_catalog_batches() -> (
        crate::test_support::Fixture,
        Arc<crate::test_support::MockDesktop>,
        Vec<String>,
    ) {
        use crate::test_support::{official_thread, Fixture, MockDesktop};
        use std::sync::atomic::Ordering;

        let fixture = Fixture::new();
        insert_catalog_batches(&fixture);
        // 最近 50 条之外再置顶 51 条，首屏的最后一条需要第二批状态。
        let ids: Vec<_> = (50..=100)
            .chain(0..50)
            .map(|n| format!("batch-{n}"))
            .collect();
        std::fs::write(
            fixture.paths.codex_home.join(".codex-global-state.json"),
            json!({"pinned-thread-ids":&ids[..51]}).to_string(),
        )
        .unwrap();
        let mock = MockDesktop::start_control_fixture(&fixture).await;
        mock.catalog_events.store(true, Ordering::Release);
        mock.set_thread("batch-50", official_thread("batch-50", true))
            .await;
        mock.set_thread("batch-49", official_thread("batch-49", false))
            .await;
        (fixture, mock, ids)
    }

    async fn wait_for_status_requests(mock: &crate::test_support::MockDesktop, count: usize) {
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            while mock.count("thread/list").await < count {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("未收到预期的目录状态请求");
    }

    #[tokio::test]
    async fn recent_catalog_keeps_both_status_batches_when_the_first_subscriber_leaves() {
        use crate::control_regression::desktop;
        use tokio::sync::Semaphore;

        let (fixture, mock, ids) = recent_catalog_batches().await;
        let desktop = desktop(&fixture).await;
        let window = CatalogWindow {
            recent: true,
            limit: 50,
            ..Default::default()
        };
        let gate = Arc::new(Semaphore::new(1));
        *mock.thread_list_gate.lock().await = Some(gate.clone());
        let first = desktop.subscribe_catalog(window.clone()).unwrap();
        let epoch = first.borrow().epoch.clone();
        wait_for_status_requests(&mock, 2).await;

        // 第二批仍在途。先加入一个订阅，首订阅退出后再加入一个。
        let mut peer = desktop.subscribe_catalog(window.clone()).unwrap();
        drop(first);
        let late = desktop.subscribe_catalog(window).unwrap();
        for receiver in [&peer, &late] {
            let pending = receiver.borrow();
            assert_eq!(pending.epoch, epoch);
            assert_eq!(pending.revision, 0);
            assert!(pending.data.is_none() && pending.error.is_none());
        }

        *mock.thread_list_gate.lock().await = None;
        gate.add_permits(1);
        let view = wait_for_page(&mut peer, |_| true).await;
        assert_eq!(view.epoch, epoch);
        assert_eq!(view.revision, 1);
        let shared = late.borrow().clone();
        assert_eq!(shared.epoch, epoch);
        assert_eq!(shared.revision, 1);
        assert!(shared.error.is_none());
        assert_eq!(shared.data, view.data);
        let rows = view.data.as_ref().unwrap()["threads"].as_array().unwrap();
        assert_eq!(rows.len(), ids.len());
        for (row, id) in rows.iter().zip(&ids) {
            assert_eq!(row["id"], id.as_str());
        }
        assert_eq!(rows[0]["status"]["type"], "active");
        assert_eq!(rows[100]["status"]["type"], "idle");
        assert_eq!(
            status_queries_since(&mock, 0).await,
            [json!(&ids[..100]), json!(&ids[100..])]
        );
        drop((peer, late));
        desktop.close().await;
        desktop.session.close().await;
    }

    #[tokio::test]
    async fn reopened_catalog_ignores_pending_batch_from_released_window() {
        use crate::{control_regression::desktop, test_support::official_thread};
        use std::time::Duration;
        use tokio::sync::Semaphore;

        let (fixture, mock, ids) = recent_catalog_batches().await;
        let desktop = desktop(&fixture).await;
        let window = CatalogWindow {
            recent: true,
            limit: 50,
            ..Default::default()
        };
        let gate = Arc::new(Semaphore::new(1));
        *mock.thread_list_gate.lock().await = Some(gate.clone());
        let first = desktop.subscribe_catalog(window.clone()).unwrap();
        let epoch = first.borrow().epoch.clone();
        wait_for_status_requests(&mock, 2).await;

        drop(first);
        tokio::time::timeout(Duration::from_secs(3), desktop.session.connections.closed())
            .await
            .expect("在途的旧目录窗口未释放");
        let batches = [json!(&ids[..100]), json!(&ids[100..])];
        assert_eq!(status_queries_since(&mock, 0).await, batches);
        let before_reopen = mock.calls.lock().await.len();
        let mut reopened = desktop.subscribe_catalog(window).unwrap();
        let fresh_epoch = reopened.borrow().epoch.clone();
        assert_ne!(fresh_epoch, epoch);

        // 同一连接串行应答。新窗口先订阅，再让旧窗口的末行以 idle 返回。
        gate.add_permits(1);
        wait_for_status_requests(&mock, 3).await;
        {
            let pending = reopened.borrow();
            assert_eq!(pending.revision, 0);
            assert!(pending.data.is_none() && pending.error.is_none());
        }
        // 新首批仍由 gate 挡住。反转两批的状态，核对新窗口没有复用旧结果。
        mock.set_thread("batch-50", official_thread("batch-50", false))
            .await;
        mock.set_thread("batch-49", official_thread("batch-49", true))
            .await;
        *mock.thread_list_gate.lock().await = None;
        gate.add_permits(1);
        let view = wait_for_page(&mut reopened, |_| true).await;
        assert_eq!(view.epoch, fresh_epoch);
        assert_eq!(view.revision, 1);
        let rows = view.data.as_ref().unwrap()["threads"].as_array().unwrap();
        assert_eq!(rows.len(), ids.len());
        assert_eq!(rows[0]["id"], "batch-50");
        assert_eq!(rows[0]["status"]["type"], "idle");
        assert_eq!(rows[100]["id"], "batch-49");
        assert_eq!(rows[100]["status"]["type"], "active");
        assert_eq!(status_queries_since(&mock, before_reopen).await, batches);
        drop(reopened);
        desktop.close().await;
        desktop.session.close().await;
    }

    #[tokio::test]
    async fn malformed_second_status_batch_keeps_page_and_retries_the_whole_window() {
        use crate::{
            control_regression::desktop,
            test_support::{official_thread, Fixture, MockDesktop},
        };
        use std::sync::atomic::Ordering;

        let fixture = Fixture::new();
        insert_catalog_batches(&fixture);
        let mock = MockDesktop::start_control_fixture(&fixture).await;
        mock.catalog_events.store(true, Ordering::Release);
        mock.set_thread("batch-0", official_thread("batch-0", true))
            .await;
        let mut malformed = official_thread("batch-100", false);
        malformed["thread"]["status"] = Value::Null;
        mock.set_thread("batch-100", malformed).await;
        let desktop = desktop(&fixture).await;
        let window = CatalogWindow {
            query: "状态批查".into(),
            limit: 150,
            ..Default::default()
        };
        let mut page = desktop.history.catalog_window(&window).unwrap();
        assert_eq!(page["threads"][0]["id"], "batch-0");
        assert_eq!(page["threads"][100]["id"], "batch-100");
        let original = page.clone();
        let error = desktop.apply_catalog_status(&mut page).await.unwrap_err();
        assert_eq!(error.status, 503);
        assert_eq!(mock.count("thread/list").await, 2);
        assert_eq!(page, original);

        let mut archived = desktop
            .subscribe_catalog(CatalogWindow {
                archived: true,
                ..window.clone()
            })
            .unwrap();
        let initial = wait_for_page(&mut archived, |_| true).await;
        let mut expected = initial.data.as_deref().unwrap().clone();
        assert_eq!(expected["threads"].as_array().unwrap().len(), 1);
        assert_eq!(expected["threads"][0]["id"], "archived");
        assert_eq!(expected["threads"][0]["archived"], true);

        let mut receiver = desktop.subscribe_catalog(window).unwrap();
        let failed = wait_for_initial_failure(&mut receiver).await;
        assert_eq!(failed.error.as_deref(), Some(error.message.as_str()));

        // 普通窗口批查失败期间，同词归档窗口仍可独立接收改名。
        mock.broadcasts
            .send(json!({
                "method":"codexMobile/catalog/changed",
                "params":{"threadId":"archived","title":"状态批查已改名"}
            }))
            .unwrap();
        let renamed = wait_for_page(&mut archived, |page| {
            page["threads"][0]["title"] == "状态批查已改名"
        })
        .await;
        expected["threads"][0]["title"] = json!("状态批查已改名");
        assert_eq!(renamed.revision, initial.revision + 1);
        assert_eq!(renamed.data.as_deref(), Some(&expected));

        // 保持订阅，重试时首批也要重新读取，不能复用失败前的 active。
        mock.set_thread("batch-0", official_thread("batch-0", false))
            .await;
        mock.set_thread("batch-100", official_thread("batch-100", true))
            .await;
        let recovered = wait_for_recovery(&mut receiver).await;
        assert_eq!(recovered.epoch, failed.epoch);
        assert_eq!(recovered.revision, 1);
        page["threads"][0]["status"] = json!({"type":"idle"});
        page["threads"][100]["status"] = json!({"type":"active","activeFlags":[]});
        assert_eq!(recovered.data.unwrap()["threads"], page["threads"]);
        let peer = archived.borrow_and_update().clone();
        assert!(peer.error.is_none(), "{:?}", peer.error);
        assert_eq!(peer.revision, renamed.revision);
        assert_eq!(peer.data, renamed.data);
        drop((receiver, archived));
        desktop.close().await;
        desktop.session.close().await;
    }

    #[tokio::test]
    async fn malformed_archived_status_keeps_regular_catalog_independent() {
        use crate::{
            control_regression::desktop,
            test_support::{official_thread, Fixture, MockDesktop},
        };
        use std::sync::atomic::Ordering;

        let fixture = Fixture::new();
        insert_catalog_batches(&fixture);
        let mock = MockDesktop::start_control_fixture(&fixture).await;
        mock.catalog_events.store(true, Ordering::Release);
        mock.set_thread("batch-0", official_thread("batch-0", true))
            .await;
        mock.set_thread("batch-100", official_thread("batch-100", false))
            .await;
        // 历史仍将该行放在归档页，模拟状态行暂不标归档，才能被归档窗口的
        // archived:false 状态批查命中并注入格式错误。
        let mut malformed = official_thread("archived", false);
        malformed["thread"]["status"] = Value::Null;
        mock.set_thread("archived", malformed).await;
        let desktop = desktop(&fixture).await;
        let window = CatalogWindow {
            query: "状态批查".into(),
            limit: 150,
            ..Default::default()
        };

        let mut regular = desktop.subscribe_catalog(window.clone()).unwrap();
        let initial_regular = wait_for_page(&mut regular, |_| true).await;
        let regular_data = initial_regular.data.clone().unwrap();
        assert_eq!(regular_data["threads"].as_array().unwrap().len(), 101);
        assert!(find_row(&regular_data, "archived").is_none());
        assert_eq!(
            find_row(&regular_data, "batch-0").unwrap()["status"]["type"],
            "active"
        );

        let mut archived = desktop
            .subscribe_catalog(CatalogWindow {
                archived: true,
                ..window.clone()
            })
            .unwrap();
        let failed = wait_for_initial_failure(&mut archived).await;
        let regular_after_failure = regular.borrow().clone();
        assert!(regular_after_failure.error.is_none());
        assert_eq!(regular_after_failure.revision, initial_regular.revision);
        assert_eq!(
            regular_after_failure.data,
            Some(std::sync::Arc::new(regular_data.clone()))
        );
        assert!(failed.data.is_none());

        mock.broadcasts
            .send(json!({
                "method":"codexMobile/catalog/changed",
                "params":{"threadId":"batch-0","title":"普通目录已更新"}
            }))
            .unwrap();
        let regular_updated = wait_for_page(&mut regular, |page| {
            find_row(page, "batch-0").is_some_and(|row| row["title"] == "普通目录已更新")
        })
        .await;
        assert_eq!(regular_updated.revision, initial_regular.revision + 1);
        assert!(regular_updated.error.is_none());
        assert!(regular_updated.data.as_deref().unwrap()["threads"]
            .as_array()
            .unwrap()
            .iter()
            .all(|row| row["id"] != "archived"));
        let archived_after_regular_update = archived.borrow().clone();
        assert_eq!(archived_after_regular_update.revision, failed.revision);
        assert_eq!(archived_after_regular_update.error, failed.error);
        assert!(archived_after_regular_update.data.is_none());

        mock.broadcasts
            .send(json!({
                "method":"codexMobile/catalog/changed",
                "params":{"threadId":"archived","title":"归档目录已更新"}
            }))
            .unwrap();
        mock.set_thread("archived", official_thread("archived", false))
            .await;
        let recovered = wait_for_recovery(&mut archived).await;
        assert_eq!(recovered.epoch, failed.epoch);
        assert_eq!(recovered.revision, 1);
        let recovered_page = recovered.data.as_deref().unwrap();
        let recovered_archived = recovered_page["threads"].as_array().unwrap();
        assert_eq!(recovered_archived.len(), 1);
        assert_eq!(recovered_archived[0]["id"], "archived");
        assert_eq!(recovered_archived[0]["archived"], true);
        assert_eq!(recovered_archived[0]["title"], "归档目录已更新");
        assert_eq!(recovered_archived[0]["status"]["type"], "idle");

        let regular_final = regular.borrow().clone();
        assert!(regular_final.error.is_none());
        assert_eq!(regular_final.revision, regular_updated.revision);
        assert_eq!(
            regular_final.data.as_deref().unwrap()["threads"],
            regular_updated.data.as_deref().unwrap()["threads"]
        );
        drop((regular, archived));
        desktop.close().await;
        desktop.session.close().await;
    }

    #[tokio::test]
    async fn recent_catalog_keeps_its_baseline_while_the_expanded_window_recovers() {
        use crate::{
            control_regression::desktop,
            test_support::{official_thread, Fixture, MockDesktop},
        };
        use std::sync::atomic::Ordering;

        let fixture = Fixture::new();
        insert_catalog_batches(&fixture);
        let mock = MockDesktop::start_control_fixture(&fixture).await;
        mock.catalog_events.store(true, Ordering::Release);
        // 只有扩窗会读到第 100 行的异常状态。
        let mut malformed = official_thread("batch-99", false);
        malformed["thread"]["status"] = Value::Null;
        mock.set_thread("batch-99", malformed).await;
        let desktop = desktop(&fixture).await;
        let window = CatalogWindow {
            recent: true,
            limit: 50,
            ..Default::default()
        };
        let mut recent = desktop.subscribe_catalog(window.clone()).unwrap();
        let initial = wait_for_page(&mut recent, |_| true).await;
        let first = initial.data.as_deref().unwrap();
        let original_rows = first["threads"].as_array().unwrap();
        assert_eq!(original_rows.len(), 50);

        let mut expanded = desktop
            .subscribe_catalog(CatalogWindow {
                limit: 100,
                ..window.clone()
            })
            .unwrap();
        let failed = wait_for_initial_failure(&mut expanded).await;
        assert_ne!(failed.epoch, initial.epoch);
        assert!(!recent.has_changed().unwrap());

        // 扩窗仍处于错误状态，小窗重订应立即拿到完整的原基线。
        let peer = desktop.subscribe_catalog(window).unwrap();
        let shared = peer.borrow().clone();
        assert!(shared.error.is_none());
        assert_eq!(shared.epoch, initial.epoch);
        assert_eq!(shared.revision, initial.revision);
        assert_eq!(shared.data, initial.data);

        mock.set_thread("batch-99", official_thread("batch-99", true))
            .await;
        let recovered = wait_for_recovery(&mut expanded).await;
        assert_eq!(recovered.epoch, failed.epoch);
        assert_eq!(recovered.revision, 1);
        let page = recovered.data.as_deref().unwrap();
        let rows = page["threads"].as_array().unwrap();
        assert_eq!(rows.len(), 100);
        assert_eq!(&rows[..50], original_rows.as_slice());
        for (index, row) in rows.iter().enumerate() {
            assert_eq!(row["id"], format!("batch-{index}"));
        }
        assert_eq!(rows[99]["status"]["type"], "active");
        for (data, next_id) in [(first, "batch-50"), (page, "batch-100")] {
            let cursor = data["nextCursor"].as_str().unwrap();
            let next = desktop.history.thread_list(Some(cursor)).unwrap();
            assert_eq!(next["threads"][0]["id"], next_id);
        }
        assert!(!recent.has_changed().unwrap());
        assert!(!peer.has_changed().unwrap());
        drop((recent, peer, expanded));
        desktop.close().await;
        desktop.session.close().await;
    }

    #[tokio::test]
    async fn recent_rejoin_keeps_live_status_received_during_an_expanded_catalog_failure() {
        use crate::{
            control_regression::desktop,
            test_support::{official_thread, Fixture, MockDesktop},
        };
        use std::sync::atomic::Ordering;

        let fixture = Fixture::new();
        insert_catalog_batches(&fixture);
        // 把历史和模拟桌面均为 idle 的 chat 放进两个窗口的交集。
        let database =
            rusqlite::Connection::open(fixture.paths.codex_home.join("state_5.sqlite")).unwrap();
        database
            .execute_batch(
                "PRAGMA journal_mode=WAL; UPDATE threads SET recency_at_ms=1001 WHERE id='chat';",
            )
            .unwrap();
        let mock = MockDesktop::start_control_fixture(&fixture).await;
        mock.catalog_events.store(true, Ordering::Release);
        let mut malformed = official_thread("batch-98", false);
        malformed["thread"]["status"] = Value::Null;
        mock.set_thread("batch-98", malformed).await;
        let desktop = desktop(&fixture).await;
        let window = CatalogWindow {
            recent: true,
            limit: 50,
            ..Default::default()
        };
        let mut recent = desktop.subscribe_catalog(window.clone()).unwrap();
        let initial = wait_for_page(&mut recent, |_| true).await;
        let row = &initial.data.as_ref().unwrap()["threads"][0];
        assert_eq!(row["id"], "chat");
        assert_eq!(row["status"]["type"], "idle");
        let mut expanded = desktop
            .subscribe_catalog(CatalogWindow {
                limit: 100,
                ..window.clone()
            })
            .unwrap();
        wait_for_initial_failure(&mut expanded).await;

        let status = json!({"type":"active","activeFlags":["waitingOnUserInput"]});
        mock.broadcasts
            .send(json!({
                "method":"codexMobile/catalog/changed",
                "params":{"threadId":"chat","status":status}
            }))
            .unwrap();
        let live = wait_for_page(&mut recent, |page| page["threads"][0]["status"] == status).await;
        assert_eq!(live.revision, initial.revision + 1);

        // 只改索引标题。看到新标题才说明小窗已重读仍为 idle 的历史。
        database
            .execute("UPDATE threads SET title='重新索引' WHERE id='chat'", [])
            .unwrap();
        let changed = wait_for_page(&mut recent, |page| {
            page["threads"][0]["title"] == "重新索引"
        })
        .await;
        assert_eq!(
            changed.data.as_ref().unwrap()["threads"][0]["status"],
            status
        );
        let peer = desktop.subscribe_catalog(window).unwrap();
        let shared = peer.borrow().clone();
        assert!(shared.error.is_none());
        assert_eq!(shared.epoch, initial.epoch);
        assert_eq!(shared.revision, changed.revision);
        assert_eq!(shared.data, changed.data);

        // 小窗已收到事件，不推断扩窗处理同一事件和重试读取的先后。
        mock.set_thread("batch-98", official_thread("batch-98", false))
            .await;
        let recovered = wait_for_recovery(&mut expanded).await;
        assert_eq!(recovered.data.unwrap()["threads"][0]["id"], "chat");
        assert!(!recent.has_changed().unwrap());
        assert!(!peer.has_changed().unwrap());
        drop((recent, peer, expanded));
        desktop.close().await;
        desktop.session.close().await;
    }

    #[tokio::test]
    async fn failed_expanded_catalog_is_reused_until_the_last_subscriber_leaves() {
        use crate::{
            control_regression::desktop,
            test_support::{official_thread, Fixture, MockDesktop},
        };
        use std::{sync::atomic::Ordering, time::Duration};

        let fixture = Fixture::new();
        let mock = MockDesktop::start_control_fixture(&fixture).await;
        mock.catalog_events.store(true, Ordering::Release);
        let desktop = desktop(&fixture).await;
        let window = CatalogWindow {
            recent: true,
            limit: 100,
            ..Default::default()
        };
        mock.reject_thread_list.store(true, Ordering::Release);
        let mut first = desktop.subscribe_catalog(window.clone()).unwrap();
        let failed = wait_for_initial_failure(&mut first).await;

        // 同一窗口仍被持有，重订立即读到原错误，不能伪造空首帧。
        let peer = desktop.subscribe_catalog(window.clone()).unwrap();
        drop(first);
        let shared = peer.borrow().clone();
        assert_eq!(shared.epoch, failed.epoch);
        assert_eq!(shared.error, failed.error);
        assert!(shared.data.is_none());
        drop(peer);
        tokio::time::timeout(Duration::from_secs(3), desktop.session.connections.closed())
            .await
            .expect("失败的目录订阅未退出");

        // 所有接收器释放后，手动重试应从新窗口读取最新状态。
        mock.set_thread("chat", official_thread("chat", true)).await;
        mock.reject_thread_list.store(false, Ordering::Release);
        let before = mock.count("thread/list").await;
        let mut retry = desktop.subscribe_catalog(window).unwrap();
        let fresh = wait_for_page(&mut retry, |_| true).await;
        assert_ne!(fresh.epoch, failed.epoch);
        assert_eq!(fresh.revision, 1);
        let page = fresh.data.as_deref().unwrap();
        assert_eq!(find_row(page, "chat").unwrap()["status"]["type"], "active");
        assert_eq!(find_row(page, "other").unwrap()["status"]["type"], "idle");
        assert_eq!(mock.count("thread/list").await, before + 1);
        drop(retry);
        desktop.close().await;
        desktop.session.close().await;
    }

    async fn wait_for_initial_failure(
        receiver: &mut tokio::sync::watch::Receiver<CatalogView>,
    ) -> CatalogView {
        let pending = receiver.wait_for(|view| view.error.is_some() || view.data.is_some());
        let failed = tokio::time::timeout(std::time::Duration::from_secs(3), pending)
            .await
            .expect("等待目录首帧失败超时")
            .expect("目录订阅提前关闭")
            .clone();
        assert!(failed.error.is_some());
        assert_eq!(failed.revision, 0);
        assert!(failed.data.is_none());
        failed
    }

    async fn status_queries_since(
        mock: &crate::test_support::MockDesktop,
        start: usize,
    ) -> Vec<Value> {
        mock.calls.lock().await[start..]
            .iter()
            .filter(|call| call["method"] == "thread/list")
            .map(|call| call["params"]["includedThreadIds"].clone())
            .collect()
    }

    async fn wait_for_recovery(
        receiver: &mut tokio::sync::watch::Receiver<CatalogView>,
    ) -> CatalogView {
        let pending = receiver.wait_for(|view| view.error.is_none() && view.data.is_some());
        tokio::time::timeout(std::time::Duration::from_secs(5), pending)
            .await
            .expect("等待目录重试恢复超时")
            .expect("目录订阅提前关闭")
            .clone()
    }

    async fn wait_for_page(
        receiver: &mut tokio::sync::watch::Receiver<CatalogView>,
        ready: impl Fn(&Value) -> bool,
    ) -> CatalogView {
        let pending = receiver
            .wait_for(|view| view.error.is_some() || view.data.as_deref().is_some_and(&ready));
        let view = tokio::time::timeout(std::time::Duration::from_secs(3), pending)
            .await
            .expect("等待目录窗口变化超时")
            .expect("目录订阅提前关闭")
            .clone();
        assert!(view.error.is_none(), "{:?}", view.error);
        view
    }

    #[tokio::test]
    async fn sqlite_project_move_updates_both_windows_and_reads_only_the_entering_chat() {
        use crate::{
            control_regression::desktop,
            test_support::{official_thread, Fixture, MockDesktop},
        };
        use std::sync::atomic::Ordering;

        let fixture = Fixture::new();
        let settings =
            rusqlite::Connection::open(fixture.paths.codex_home.join(".codex-global-state.sqlite"))
                .unwrap();
        settings
            .execute_batch(
                r#"PRAGMA journal_mode=WAL;
                   CREATE TABLE settings(scope TEXT, key TEXT, value TEXT);
                   INSERT INTO settings VALUES
                   ('global','local-projects','{
                       "A":{"name":"甲","rootPaths":["/a"]},
                       "B":{"name":"乙","rootPaths":["/b"]}
                   }'),
                   ('global','pinned-thread-ids','["chat"]'),
                   ('global','thread-project-assignments','{
                       "chat":{"projectKind":"local","projectId":"A"},
                       "other":{"projectKind":"local","projectId":"B"}
                   }');"#,
            )
            .unwrap();
        let mock = MockDesktop::start_control_fixture(&fixture).await;
        mock.catalog_events.store(true, Ordering::Release);
        let desktop = desktop(&fixture).await;
        // 单页只取一行。移入乙的置顶聊天会补入首页，同时保留按时间分页的游标。
        let subscribe = |project: &str| {
            desktop
                .subscribe_catalog(CatalogWindow {
                    project_id: Some(project.into()),
                    limit: 1,
                    ..Default::default()
                })
                .unwrap()
        };
        let mut project_a = subscribe("A");
        let mut project_b = subscribe("B");
        let initial_a = wait_for_page(&mut project_a, |_| true).await;
        let initial_b = wait_for_page(&mut project_b, |_| true).await;
        let chat = &initial_a.data.as_ref().unwrap()["threads"][0];
        let other = &initial_b.data.as_ref().unwrap()["threads"][0];
        assert_eq!(chat["id"], "chat");
        assert_eq!(chat["projectId"], "A");
        assert_eq!(chat["pinnedIndex"], 1);
        assert_eq!(chat["status"]["type"], "idle");
        assert_eq!(other["id"], "other");
        assert_eq!(other["projectId"], "B");

        // 只改设置库中的项目归属，聊天索引不变，也不发送聊天事件。
        let before = mock.calls.lock().await.len();
        mock.set_thread("chat", official_thread("chat", true)).await;
        settings
            .execute(
                "UPDATE settings SET value=json_set(value,'$.chat.projectId','B')
                 WHERE key='thread-project-assignments'",
                [],
            )
            .unwrap();
        let removed = wait_for_page(&mut project_a, |page| find_row(page, "chat").is_none()).await;
        let added = wait_for_page(&mut project_b, |page| find_row(page, "chat").is_some()).await;
        assert_eq!(removed.revision, initial_a.revision + 1);
        assert_eq!(added.revision, initial_b.revision + 1);
        assert_eq!(removed.data.as_ref().unwrap()["threads"], json!([]));
        let mut moved = chat.clone();
        moved["projectId"] = json!("B");
        moved["status"] = json!({"type":"active","activeFlags":[]});
        assert_eq!(
            added.data.as_ref().unwrap()["threads"],
            json!([moved, other])
        );

        // 仅更新项目列表，空窗口也需下发新顺序与名称，不重查已显示聊天。
        settings
            .execute_batch(
                r#"BEGIN;
                   INSERT INTO settings VALUES ('global','project-order','["B","A"]');
                   UPDATE settings SET value=json_set(value,'$.B.name','新乙')
                   WHERE key='local-projects';
                   COMMIT;"#,
            )
            .unwrap();
        for (receiver, previous) in [(&mut project_a, &removed), (&mut project_b, &added)] {
            let updated =
                wait_for_page(receiver, |page| page["projects"][0]["label"] == "新乙").await;
            assert_eq!(updated.revision, previous.revision + 1);
            let page = updated.data.unwrap();
            assert_eq!(page["projects"][0]["projectId"], "B");
            assert_eq!(page["projects"][1]["projectId"], "A");
            let prior = previous.data.as_ref().unwrap();
            assert_eq!(page["threads"], prior["threads"]);
            assert_eq!(page["nextCursor"], prior["nextCursor"]);
        }

        // 同一项目换根后，持有的订阅直接给出新游标，旧 GET 游标不能再续页。
        let renamed = project_b.borrow().clone();
        let prior = renamed.data.as_ref().unwrap();
        let old_cursor = prior["nextCursor"].as_str().unwrap();
        settings
            .execute(
                "UPDATE settings SET value=json_set(value,'$.B.rootPaths[0]','/new-b')
                 WHERE key='local-projects'",
                [],
            )
            .unwrap();
        let changed = wait_for_page(&mut project_b, |page| {
            page["projects"][0]["path"] == "/new-b"
        })
        .await;
        assert_eq!(changed.epoch, renamed.epoch);
        assert_eq!(changed.revision, renamed.revision + 1);
        let page = changed.data.unwrap();
        assert_eq!(page["threads"], prior["threads"]);
        let next = |cursor: &str| {
            desktop
                .history
                .navigation_catalog(Some("B"), "", Some(cursor), 1, false)
        };
        assert_eq!(next(old_cursor).unwrap_err().status, 400);
        let tail = next(page["nextCursor"].as_str().unwrap()).unwrap();
        assert_eq!(tail["threads"][0]["id"], "chat");
        assert!(tail["nextCursor"].is_null());
        assert_eq!(status_queries_since(&mock, before).await, [json!(["chat"])]);
        drop((project_a, project_b));
        desktop.close().await;
        desktop.session.close().await;
    }

    #[tokio::test]
    async fn sqlite_project_removal_errors_only_removed_window_and_keeps_peer_updates() {
        use crate::{
            control_regression::desktop,
            test_support::{official_thread, Fixture, MockDesktop},
        };
        use std::sync::atomic::Ordering;

        let fixture = Fixture::new();
        let settings =
            rusqlite::Connection::open(fixture.paths.codex_home.join(".codex-global-state.sqlite"))
                .unwrap();
        settings
            .execute_batch(
                r#"PRAGMA journal_mode=WAL;
                   CREATE TABLE settings(scope TEXT, key TEXT, value TEXT);
                   INSERT INTO settings VALUES
                   ('global','local-projects','{
                       "A":{"name":"甲","rootPaths":["/a"]},
                       "B":{"name":"乙","rootPaths":["/b"]}
                   }'),
                   ('global','thread-project-assignments','{
                       "chat":{"projectKind":"local","projectId":"A"},
                       "other":{"projectKind":"local","projectId":"B"}
                   }');"#,
            )
            .unwrap();
        let mock = MockDesktop::start_control_fixture(&fixture).await;
        mock.catalog_events.store(true, Ordering::Release);
        mock.set_thread("chat", official_thread("chat", false))
            .await;
        mock.set_thread("other", official_thread("other", false))
            .await;
        let desktop = desktop(&fixture).await;
        let subscribe = |project: &str| {
            desktop
                .subscribe_catalog(CatalogWindow {
                    project_id: Some(project.into()),
                    limit: 50,
                    ..Default::default()
                })
                .unwrap()
        };
        let mut project_a = subscribe("A");
        let mut project_b = subscribe("B");
        let initial_a = wait_for_page(&mut project_a, |_| true).await;
        let initial_b = wait_for_page(&mut project_b, |_| true).await;
        assert_eq!(initial_a.data.as_ref().unwrap()["threads"][0]["id"], "chat");
        assert_eq!(
            initial_b.data.as_ref().unwrap()["threads"][0]["id"],
            "other"
        );

        // 暂时移除 A，保留原设置以便恢复同一项目和原顺序。
        let projects: String = settings
            .query_row(
                "SELECT value FROM settings WHERE key='local-projects'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let before = mock.calls.lock().await.len();
        settings
            .execute(
                "UPDATE settings SET value=json_remove(value,'$.A') WHERE key='local-projects'",
                [],
            )
            .unwrap();
        let failed_a = tokio::time::timeout(
            std::time::Duration::from_secs(3),
            project_a.wait_for(|view| view.error.is_some()),
        )
        .await
        .unwrap()
        .unwrap()
        .clone();
        assert_eq!(
            failed_a.error.as_deref(),
            Some("该项目已不可用，请返回项目列表。")
        );
        assert_eq!(failed_a.revision, initial_a.revision);
        assert_eq!(
            failed_a.data.as_ref().unwrap()["threads"],
            initial_a.data.as_ref().unwrap()["threads"]
        );

        let updated_b = wait_for_page(&mut project_b, |page| {
            page["projects"]
                .as_array()
                .is_some_and(|projects| projects.len() == 1 && projects[0]["projectId"] == "B")
        })
        .await;
        assert_eq!(updated_b.revision, initial_b.revision + 1);
        assert_eq!(
            updated_b.data.as_ref().unwrap()["threads"],
            initial_b.data.as_ref().unwrap()["threads"]
        );
        assert_eq!(
            updated_b.data.as_ref().unwrap()["projects"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            updated_b.data.as_ref().unwrap()["projects"][0]["projectId"],
            "B"
        );

        // A 仍不可用时，B 的已显示聊天继续接收状态事件。
        mock.broadcasts
            .send(json!({
                "method":"codexMobile/catalog/changed",
                "params":{"threadId":"other","status":"active"}
            }))
            .unwrap();
        let active_b = wait_for_page(&mut project_b, |page| {
            page["threads"][0]["status"] == "active"
        })
        .await;
        assert_eq!(active_b.revision, updated_b.revision + 1);

        // 原订阅恢复时只补查 A 的状态，B 保留刚收到的事件值。
        mock.set_thread("chat", official_thread("chat", true)).await;
        settings
            .execute(
                "UPDATE settings SET value=? WHERE key='local-projects'",
                [projects],
            )
            .unwrap();
        let restored_a = wait_for_recovery(&mut project_a).await;
        let restored_b = wait_for_page(&mut project_b, |page| {
            page["projects"] == initial_b.data.as_ref().unwrap()["projects"]
        })
        .await;
        let mut expected_a = initial_a.data.as_deref().unwrap().clone();
        expected_a["threads"][0]["status"] = json!({"type":"active","activeFlags":[]});
        assert_eq!(restored_a.epoch, initial_a.epoch);
        assert_eq!(restored_a.revision, failed_a.revision + 1);
        assert_eq!(restored_a.data.as_deref(), Some(&expected_a));
        let mut expected_b = initial_b.data.as_deref().unwrap().clone();
        expected_b["threads"][0]["status"] = json!("active");
        assert_eq!(restored_b.epoch, initial_b.epoch);
        assert_eq!(restored_b.revision, active_b.revision + 1);
        assert_eq!(restored_b.data.as_deref(), Some(&expected_b));
        assert_eq!(status_queries_since(&mock, before).await, [json!(["chat"])]);

        drop((project_a, project_b));
        desktop.close().await;
        desktop.session.close().await;
    }

    #[tokio::test]
    async fn filtered_archived_and_loaded_catalog_windows_follow_source_changes() {
        use crate::{
            history::History,
            test_support::{official_thread, Fixture, MockDesktop},
        };
        use std::sync::atomic::Ordering;

        let fixture = Fixture::new();
        let database =
            rusqlite::Connection::open(fixture.paths.codex_home.join("state_5.sqlite")).unwrap();
        database.execute_batch("PRAGMA journal_mode=WAL;").unwrap();
        for index in 0..65 {
            // 让改名前后的两个分页边界都落在同一时间戳内，必须靠 ID 继续翻页。
            let recency = if (3..=5).contains(&index) {
                1004
            } else {
                1000 + index
            };
            database
                .execute(
                    "INSERT INTO threads (id,title,cwd,source,thread_source,archived,recency_at_ms)
                     VALUES (?,?,'/fixture','cli','user',0,?)",
                    rusqlite::params![format!("window-{index}"), format!("筛选 {index}"), recency],
                )
                .unwrap();
        }
        let mock = MockDesktop::start_control_fixture(&fixture).await;
        mock.catalog_events.store(true, Ordering::Release);
        mock.set_thread("window-11", official_thread("window-11", true))
            .await;
        mock.set_thread("window-4", official_thread("window-4", false))
            .await;
        let desktop = Desktop::new(
            fixture.paths.clone(),
            Arc::new(History::new(fixture.paths.codex_home.clone())),
        );
        desktop.session.enable_shared_fixture();
        desktop.session.connect().await.unwrap();
        let window = CatalogWindow {
            query: "筛选".into(),
            limit: 60,
            ..Default::default()
        };
        let mut current = desktop.subscribe_catalog(window.clone()).unwrap();
        let mut shared = desktop.subscribe_catalog(window.clone()).unwrap();
        let mut archived = desktop
            .subscribe_catalog(CatalogWindow {
                query: "筛选".into(),
                archived: true,
                limit: 30,
                ..Default::default()
            })
            .unwrap();
        let initial = wait_for_page(&mut current, |_| true).await;
        let initial_archived = wait_for_page(&mut archived, |_| true).await;
        assert_eq!(initial.epoch, shared.borrow_and_update().epoch);
        let initial_page = initial.data.as_ref().unwrap();
        let rows = initial_page["threads"].as_array().unwrap();
        assert_eq!(rows.len(), 60);
        assert_eq!(rows[53]["id"], "window-11");
        assert_eq!(rows[53]["status"]["type"], "active");
        assert_eq!(rows[59]["id"], "window-5");
        assert!(initial_archived.data.as_ref().unwrap()["threads"]
            .as_array()
            .unwrap()
            .is_empty());

        // 换词不能复用搜索游标。原词按每页 30 条续读，两页应与 60 条窗口对齐。
        let search = |query: &str, cursor: Option<&str>| {
            desktop
                .history
                .navigation_catalog(None, query, cursor, 30, false)
        };
        let first = search(&window.query, None).unwrap();
        let cursor = Some(first["nextCursor"].as_str().unwrap());
        assert_eq!(search("筛选 1", cursor).unwrap_err().status, 400);
        let second = search(&window.query, cursor).unwrap();
        assert_eq!(first["threads"][29]["id"], rows[29]["id"]);
        assert_eq!(second["threads"][0]["id"], rows[30]["id"]);
        assert_eq!(second["nextCursor"], initial_page["nextCursor"]);

        // 首窗从 64 排到 5。改名移出后第 61 条补位，移回时重新读取该聊天的状态。
        let mut revision = initial.revision;
        let before_rename = mock.calls.lock().await.len();
        for (name, matches) in [("其他聊天", false), ("重新筛选 11", true)] {
            database
                .execute("UPDATE threads SET name=? WHERE id='window-11'", [name])
                .unwrap();
            let view = wait_for_page(&mut current, |page| {
                find_row(page, "window-11").is_some() == matches
            })
            .await;
            assert!(view.revision > revision);
            revision = view.revision;
            assert!(shared.has_changed().unwrap());
            let mirror = shared.borrow_and_update().clone();
            assert_eq!(mirror.epoch, view.epoch);
            assert_eq!(mirror.revision, view.revision);
            assert_eq!(mirror.data, view.data);

            let page = view.data.as_ref().unwrap();
            let rows = page["threads"].as_array().unwrap();
            assert_eq!(rows.len(), window.limit);
            let next = desktop
                .history
                .catalog_window(&CatalogWindow {
                    cursor: Some(page["nextCursor"].as_str().unwrap().to_owned()),
                    ..window.clone()
                })
                .unwrap();
            let remaining = next["threads"].as_array().unwrap();
            assert_eq!(remaining.len(), if matches { 5 } else { 4 });
            assert!(next["nextCursor"].is_null());
            let order = (0..65).rev().filter(|&index| matches || index != 11);
            for (row, index) in rows.iter().chain(remaining).zip(order) {
                assert_eq!(row["id"], format!("window-{index}"));
            }
            if matches {
                assert_eq!(rows[53]["title"], name);
                assert_eq!(rows[53]["status"]["type"], "idle");
                assert!(rows[59].get("status").is_none());
            } else {
                assert!(rows[53].get("status").is_none());
                assert_eq!(rows[59]["id"], "window-4");
                assert_eq!(rows[59]["status"]["type"], "idle");
                mock.set_thread("window-11", official_thread("window-11", false))
                    .await;
            }
        }

        // 只改第二页的匹配项，首窗内容不变时也要发布游标的消失和恢复。
        let full = current.borrow().data.clone().unwrap();
        for (name, cursor) in [
            (Some("其他聊天"), Value::Null),
            (None, full["nextCursor"].clone()),
        ] {
            let changed = database
                .execute(
                    "UPDATE threads SET name=? WHERE id GLOB 'window-[0-4]'",
                    [name],
                )
                .unwrap();
            assert_eq!(changed, 5);
            let view =
                wait_for_page(&mut current, |page| page.get("nextCursor") == Some(&cursor)).await;
            assert_eq!(view.revision, revision + 1);
            revision = view.revision;
            assert_eq!(view.data.as_ref().unwrap()["threads"], full["threads"]);
            let mirror = shared.borrow_and_update().clone();
            assert_eq!(mirror.revision, revision);
            assert_eq!(mirror.data, view.data);
        }

        // 只补查新进入首窗的聊天。两个订阅共享状态，单独的游标变化不增加查询。
        assert_eq!(
            status_queries_since(&mock, before_rename).await,
            [json!(["window-4"]), json!(["window-11"])]
        );

        // 首个订阅退出后，留下的订阅仍要收到归档补位和 window-4 的新状态。
        drop(current);
        mock.set_thread("window-4", official_thread("window-4", true))
            .await;
        database
            .execute("UPDATE threads SET archived=1 WHERE id='window-10'", [])
            .unwrap();
        let archived_row =
            wait_for_page(&mut archived, |page| find_row(page, "window-10").is_some()).await;
        assert_eq!(archived_row.revision, initial_archived.revision + 1);
        let after_archive =
            wait_for_page(&mut shared, |page| find_row(page, "window-10").is_none()).await;
        assert_eq!(after_archive.epoch, initial.epoch);
        assert_eq!(after_archive.revision, revision + 1);
        let tail = &after_archive.data.as_ref().unwrap()["threads"][59];
        assert_eq!(tail["id"], "window-4");
        assert_eq!(tail["status"]["type"], "active");

        // 重新加入时立即复用归档后的快照，之后只有状态失效才需要补查。
        let before_rejoin = mock.calls.lock().await.len();
        let mut current = desktop.subscribe_catalog(window).unwrap();
        let rejoined = current.borrow_and_update().clone();
        assert!(rejoined.error.is_none(), "{:?}", rejoined.error);
        assert_eq!(rejoined.epoch, after_archive.epoch);
        assert_eq!(rejoined.revision, after_archive.revision);
        assert_eq!(rejoined.data, after_archive.data);

        // 同一批聊天内把 window-11 移到首位，状态随 ID 移动，尾行和游标不变。
        database
            .execute(
                "UPDATE threads SET recency_at_ms=2000 WHERE id='window-11'",
                [],
            )
            .unwrap();
        let reordered =
            wait_for_page(&mut shared, |page| page["threads"][0]["id"] == "window-11").await;
        let mut expected = rejoined.data.as_deref().unwrap().clone();
        let rows = expected["threads"].as_array_mut().unwrap();
        assert_eq!(rows[53]["id"], "window-11");
        rows[..=53].rotate_right(1);
        rows[0]["updatedAt"] = json!(2000);
        assert_eq!(reordered.revision, rejoined.revision + 1);
        assert_eq!(reordered.data.as_deref(), Some(&expected));

        // 只改未读回执，再收到状态事件时仍应更新重排后的同一行。
        database
            .execute(
                "INSERT INTO thread_read_receipts VALUES ('window-11','turn-1','r1','turn-1')",
                [],
            )
            .unwrap();
        let unread =
            wait_for_page(&mut current, |page| page["threads"][0]["isUnread"] == true).await;
        expected["threads"][0]["isUnread"] = json!(true);
        assert_eq!(unread.revision, reordered.revision + 1);
        assert_eq!(unread.data.as_deref(), Some(&expected));

        mock.broadcasts
            .send(json!({
                "method":"codexMobile/catalog/changed",
                "params":{"threadId":"window-11","status":"active"}
            }))
            .unwrap();
        let active = wait_for_page(&mut current, |page| {
            find_row(page, "window-11").is_some_and(|row| row["status"] == "active")
        })
        .await;
        expected["threads"][0]["status"] = json!("active");
        assert_eq!(active.revision, unread.revision + 1);
        assert_eq!(active.data.as_deref(), Some(&expected));
        assert_eq!(shared.borrow_and_update().data, active.data);

        // 搜索页没有历史状态回退，官方补读缺行时只应移除该聊天的状态。
        expected["threads"][0]
            .as_object_mut()
            .unwrap()
            .remove("status");
        mock.threads.lock().await.remove("window-11");
        mock.broadcasts
            .send(json!({
                "method":"codexMobile/catalog/changed",
                "params":{"threadId":"window-11","status":null}
            }))
            .unwrap();
        let refreshed = wait_for_page(&mut shared, |page| {
            find_row(page, "window-11").is_some_and(|row| row.get("status").is_none())
        })
        .await;
        assert_eq!(refreshed.revision, active.revision + 1);
        assert_eq!(refreshed.data.as_deref(), Some(&expected));
        assert_eq!(current.borrow().data, refreshed.data);

        // 以取消归档为界，普通页重排和状态变化不应推进归档页的版本。
        mock.set_thread("window-10", official_thread("window-10", true))
            .await;
        database
            .execute("UPDATE threads SET archived=0 WHERE id='window-10'", [])
            .unwrap();
        let emptied =
            wait_for_page(&mut archived, |page| find_row(page, "window-10").is_none()).await;
        assert_eq!(emptied.revision, archived_row.revision + 1);
        assert_eq!(emptied.data, initial_archived.data);
        let restored =
            wait_for_page(&mut current, |page| find_row(page, "window-10").is_some()).await;
        let page = restored.data.as_deref().unwrap();
        assert_eq!(restored.revision, refreshed.revision + 1);
        assert_eq!(
            find_row(page, "window-10").unwrap()["status"]["type"],
            "active"
        );
        assert!(find_row(page, "window-4").is_none());
        assert_eq!(page["nextCursor"], full["nextCursor"]);
        assert_eq!(
            status_queries_since(&mock, before_rejoin).await,
            [json!(["window-11"]), json!(["window-10"])]
        );

        // 同时置顶窗外和窗内的聊天。最近列表只新增前者，搜索结果保持原分页。
        let mut recent = desktop
            .subscribe_catalog(CatalogWindow {
                recent: true,
                limit: 50,
                ..Default::default()
            })
            .unwrap();
        let original = wait_for_page(&mut recent, |_| true).await;
        let original_page = original.data.as_deref().unwrap();
        let before_pins = mock.calls.lock().await.len();
        let set_pins = |pins: Value| {
            let home = &fixture.paths.codex_home;
            let replacement = home.join("settings.tmp");
            let settings = json!({"pinned-thread-ids":pins});
            std::fs::write(&replacement, settings.to_string()).unwrap();
            std::fs::rename(replacement, home.join(".codex-global-state.json")).unwrap();
        };
        set_pins(json!(["window-4", "window-11"]));
        let first_pinned = |data: &Value| data["threads"][0]["pinnedIndex"].is_number();
        let pinned = wait_for_page(&mut recent, first_pinned).await;
        let pinned_page = pinned.data.as_deref().unwrap();
        let rows = pinned_page["threads"].as_array().unwrap();
        assert_eq!(pinned.revision, original.revision + 1);
        assert_eq!(rows.len(), 51);
        assert_eq!(rows[0]["id"], "window-4");
        assert_eq!(rows[0]["pinnedIndex"], 1);
        assert_eq!(rows[0]["status"]["type"], "active");
        assert_eq!(rows[1]["id"], "window-11");
        assert_eq!(rows[1]["pinnedIndex"], 2);
        assert_eq!(rows[1]["isUnread"], true);
        assert_eq!(rows[2..], original_page["threads"].as_array().unwrap()[1..]);
        assert_eq!(pinned_page["nextCursor"], original_page["nextCursor"]);

        // 窗外置顶行也会落在续页内。按手机端 GET 的 ID 合并顺序对照扩窗结果。
        let first = desktop.history.thread_list(None).unwrap();
        assert_eq!(first["nextCursor"], pinned_page["nextCursor"]);
        let second = desktop
            .history
            .thread_list(Some(first["nextCursor"].as_str().unwrap()))
            .unwrap();
        let expanded = desktop
            .history
            .catalog_window(&CatalogWindow {
                recent: true,
                limit: 100,
                ..Default::default()
            })
            .unwrap();
        let merged = first["threads"]
            .as_array()
            .unwrap()
            .iter()
            .chain(second["threads"].as_array().unwrap())
            .map(|row| (row["id"].as_str().unwrap(), row))
            .collect::<indexmap::IndexMap<_, _>>();
        assert_eq!(merged.len(), 67);
        assert_eq!(merged["window-4"]["pinnedIndex"], 1);
        assert_eq!(merged["window-11"]["pinnedIndex"], 2);
        assert_eq!(
            json!(merged.into_values().collect::<Vec<_>>()),
            expanded["threads"]
        );
        assert!(second["nextCursor"].is_null());
        assert_eq!(second["nextCursor"], expanded["nextCursor"]);

        let mut marked = page.clone();
        marked["threads"][0]["pinnedIndex"] = json!(2);
        let search_pinned = wait_for_page(&mut current, first_pinned).await;
        assert_eq!(search_pinned.data.as_deref(), Some(&marked));
        assert_eq!(search_pinned.revision, restored.revision + 1);

        set_pins(json!([]));
        let unpinned = wait_for_page(&mut recent, |data| !first_pinned(data)).await;
        let search_reset = wait_for_page(&mut current, |data| !first_pinned(data)).await;
        assert_eq!(unpinned.data, original.data);
        assert_eq!(search_reset.data, restored.data);
        assert_eq!(unpinned.revision, pinned.revision + 1);
        assert_eq!(search_reset.revision, search_pinned.revision + 1);
        assert_eq!(
            status_queries_since(&mock, before_pins).await,
            [json!(["window-4"])]
        );
        drop(recent);
        assert_eq!(mock.count("thread/resume").await, 0);
        assert_eq!(mock.count("turn/start").await, 0);
        drop(current);
        drop(shared);
        drop(archived);
        desktop.close().await;
    }

    #[tokio::test]
    async fn shared_catalog_pushes_unopened_status_and_committed_index_without_polling() {
        use crate::{
            history::History,
            test_support::{Fixture, MockDesktop},
        };
        use std::{
            sync::{atomic::Ordering, Arc},
            time::Duration,
        };
        let fixture = Fixture::new();
        let database =
            rusqlite::Connection::open(fixture.paths.codex_home.join("state_5.sqlite")).unwrap();
        database.execute_batch("PRAGMA journal_mode=WAL;").unwrap();
        let mock = MockDesktop::start_control_fixture(&fixture).await;
        mock.catalog_events.store(true, Ordering::Release);
        let desktop = Desktop::new(
            fixture.paths.clone(),
            Arc::new(History::new(fixture.paths.codex_home.clone())),
        );
        desktop.session.enable_shared_fixture();
        desktop.session.connect().await.unwrap();
        let mut first = desktop.subscribe_catalog(CatalogWindow::default()).unwrap();
        let others: Vec<_> = (0..9)
            .map(|_| desktop.subscribe_catalog(CatalogWindow::default()).unwrap())
            .collect();
        tokio::time::timeout(
            Duration::from_secs(3),
            first.wait_for(|view| view.data.is_some()),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(mock.count("thread/list").await, 1);
        let epoch = first.borrow().epoch.clone();
        assert!(others.iter().all(|view| view.borrow().epoch == epoch));
        assert_eq!(mock.count("thread/resume").await, 0);
        mock.broadcasts.send(json!({"method":"codexMobile/catalog/changed","params":{"threadId":"other","status":"active"}})).unwrap();
        tokio::time::timeout(
            Duration::from_secs(2),
            first.wait_for(|view| {
                view.data.as_ref().is_some_and(|data| {
                    data["threads"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|row| row["id"] == "other" && row["status"] == "active")
                })
            }),
        )
        .await
        .unwrap()
        .unwrap();
        // 旧索引内容不能覆盖刚收到的 core 状态；事务未提交时不能提前显示新标题。
        database
            .execute_batch("BEGIN; UPDATE threads SET title='已提交标题' WHERE id='other';")
            .unwrap();
        tokio::time::sleep(Duration::from_millis(120)).await;
        assert!(first.borrow().data.as_ref().unwrap()["threads"]
            .as_array()
            .unwrap()
            .iter()
            .all(|row| row["title"] != "已提交标题"));
        database.execute_batch("COMMIT;").unwrap();
        tokio::time::timeout(
            Duration::from_secs(2),
            first.wait_for(|view| {
                view.data.as_ref().is_some_and(|data| {
                    data["threads"].as_array().unwrap().iter().any(|row| {
                        row["id"] == "other"
                            && row["title"] == "已提交标题"
                            && row["status"] == "active"
                    })
                })
            }),
        )
        .await
        .unwrap()
        .unwrap();
        let reads = mock.count("thread/list").await;
        tokio::time::sleep(Duration::from_secs(2)).await;
        assert_eq!(mock.count("thread/list").await, reads);
        assert_eq!(reads, 1);
        mock.broadcasts
            .send(json!({"method":"codexMobile/catalog/changed","params":{"threadId":"other"}}))
            .unwrap();
        tokio::time::timeout(
            Duration::from_secs(2),
            first.wait_for(|view| {
                view.data.as_ref().is_some_and(|data| {
                    data["threads"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|row| row["id"] == "other" && row["status"]["type"] == "idle")
                })
            }),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(
            mock.count("thread/list").await,
            2,
            "缺少状态的官方通知只补读受影响的目录行"
        );
        // 官方批量结果中没有该行时，历史状态只对本次读取有效。
        let official_chat = mock.threads.lock().await.remove("chat").unwrap();
        mock.broadcasts.send(json!({"method":"codexMobile/catalog/changed","params":{"threadId":"chat","status":null}})).unwrap();
        tokio::time::timeout(
            Duration::from_secs(2),
            first.wait_for(|view| view.data.as_ref().unwrap()["threads"][1]["status"] == "idle"),
        )
        .await
        .unwrap()
        .unwrap();
        let index =
            rusqlite::Connection::open(fixture.paths.codex_home.join("thread_history_1.sqlite"))
                .unwrap();
        index
            .execute(
                "UPDATE thread_turns SET status='inProgress' WHERE turn_id='turn-3'",
                [],
            )
            .unwrap();
        let title_change = json!({
            "method":"codexMobile/catalog/changed",
            "params":{"threadId":"chat","title":"新标题"}
        });
        mock.broadcasts.send(title_change.clone()).unwrap();
        let title_revision = tokio::time::timeout(
            Duration::from_secs(2),
            first.wait_for(|view| {
                let row = &view.data.as_ref().unwrap()["threads"][1];
                row["id"] == "chat" && row["status"] == "active" && row["title"] == "新标题"
            }),
        )
        .await
        .unwrap()
        .unwrap()
        .revision;
        assert_eq!(mock.count("thread/list").await, 3);
        let waiting = json!({"type":"active","activeFlags":["waitingOnUserInput"]});
        let other_has_status = |view: &CatalogView, status: &Value| {
            view.data
                .as_deref()
                .and_then(|page| find_row(page, "other"))
                .is_some_and(|row| &row["status"] == status)
        };
        // 同一通道按序处理，后续状态生效时，重复标题也已处理完毕。
        mock.broadcasts.send(title_change).unwrap();
        mock.broadcasts.send(json!({"method":"codexMobile/catalog/changed","params":{"threadId":"other","status":waiting}})).unwrap();
        let before_failure = tokio::time::timeout(
            Duration::from_secs(2),
            first.wait_for(|view| other_has_status(view, &waiting)),
        )
        .await
        .unwrap()
        .unwrap()
        .clone();
        assert_eq!(before_failure.revision, title_revision + 1);
        mock.reject_thread_list.store(true, Ordering::Release);
        mock.broadcasts
            .send(json!({"method":"codexMobile/catalog/changed","params":{"threadId":"chat"}}))
            .unwrap();
        let failed = tokio::time::timeout(
            Duration::from_secs(2),
            first.wait_for(|view| view.error.is_some()),
        )
        .await
        .unwrap()
        .unwrap()
        .clone();
        assert_eq!(failed.revision, before_failure.revision);
        assert_eq!(failed.data, before_failure.data);

        // 批查恢复时，官方状态应取代历史回退值，尚未落库的标题仍来自事件。
        mock.set_thread("chat", official_chat).await;
        mock.reject_thread_list.store(false, Ordering::Release);
        let recovered = wait_for_recovery(&mut first).await;
        assert_eq!(recovered.epoch, epoch);
        assert_eq!(recovered.revision, before_failure.revision + 1);
        let idle = json!({"type":"idle"});
        assert!(other_has_status(&recovered, &idle));
        let chat = find_row(recovered.data.as_deref().unwrap(), "chat").unwrap();
        assert_eq!(chat["title"], "新标题");
        assert_eq!(chat["status"], idle);
        assert_eq!(mock.count("thread/resume").await, 0);
        assert_eq!(mock.count("turn/start").await, 0);
        // 此夹具只有共享目录任务订阅连接变化，接收器释放时旧窗口已移除。
        assert_eq!(desktop.session.connections.receiver_count(), 1);
        drop(first);
        drop(others);
        tokio::time::timeout(Duration::from_secs(2), desktop.session.connections.closed())
            .await
            .expect("旧目录订阅未退出");

        // 新窗口再次缺少官方行时，重新取末轮状态，不能沿用上个窗口的 idle。
        mock.threads.lock().await.remove("chat");
        database
            .execute("UPDATE threads SET title='订阅间更新' WHERE id='chat'", [])
            .unwrap();
        let reads_before_resubscribe = mock.count("thread/list").await;
        let mut next = desktop.subscribe_catalog(CatalogWindow::default()).unwrap();
        let view = tokio::time::timeout(
            Duration::from_secs(3),
            next.wait_for(|view| view.data.is_some() || view.error.is_some()),
        )
        .await
        .unwrap()
        .unwrap()
        .clone();
        assert!(view.error.is_none(), "{:?}", view.error);
        assert_ne!(view.epoch, epoch);
        assert_eq!(view.revision, 1);
        assert!(other_has_status(&view, &idle));
        let chat = find_row(view.data.as_deref().unwrap(), "chat").unwrap();
        assert_eq!(chat["title"], "订阅间更新");
        assert_eq!(chat["status"], "active");
        assert_eq!(
            mock.count("thread/list").await,
            reads_before_resubscribe + 1
        );
        drop(next);
        desktop.close().await;
    }
    use std::sync::{Arc, Mutex};

    fn thread(id: &str, project_id: Value, title: &str) -> Value {
        json!({
            "id":id, "kind":"codex", "hostId":"local", "projectId":project_id,
            "cwd":"/same/workspace", "title":title, "summary":"different summary",
            "updatedAt":1794731992
        })
    }

    fn mcp(payload: Value) -> Value {
        json!({"content":[{"type":"text","text":payload.to_string()}],"isError":false})
    }

    #[test]
    fn projects_use_native_ids_and_order_for_local_projects() {
        let local = json!({
            "projectId":"native-project", "projectKind":"local", "hostId":"local",
            "label":"真实项目", "path":"/same/workspace", "isGitRepository":true
        });
        let another = json!({
            "projectId":"another-native", "projectKind":"local", "hostId":"local",
            "label":"另一个项目", "path":"/other"
        });
        let mut remote = local.clone();
        remote["hostId"] = json!("remote-host");
        let result = normalize_projects(mcp(json!({"projects":[
            another.clone(),remote,{"projectKind":"chatgpt","hostId":null},local.clone()
        ]})))
        .unwrap();
        assert_eq!(result, vec![another, local]);
    }

    #[tokio::test]
    async fn project_filter_keeps_null_out_despite_equal_cwd_and_preserves_title() {
        let wanted = thread("native-thread", json!("native-project"), "真实 100%_TITLE");
        let payload = mcp(json!({"threads":[
            thread("unassigned",Value::Null,"真实 100%_TITLE"),
            wanted.clone(),
            thread("raw-id",json!("raw-server-id"),"真实 100%_TITLE"),
            thread("summary-only",json!("native-project"),"another title")
        ],"nextCursor":null}));
        let page = read_catalog(
            Scope::new(
                Some(&json!({"projectId":"native-project","path":"/same/workspace"})),
                "100%_title",
            )
            .unwrap(),
            None,
            10,
            FILTERED_PAGE_READS,
            |_| std::future::ready(Ok(payload.clone())),
        )
        .await
        .unwrap();
        assert_eq!(page["threads"], json!([wanted]));
        assert!(page["nextCursor"].is_null());
    }

    #[tokio::test]
    async fn sparse_pages_are_bounded_and_remaining_limits_do_not_lose_matches() {
        let source = Arc::new(
            (0..13)
                .map(|index| {
                    thread(
                        &format!("row-{index}"),
                        if [6, 9, 10, 11].contains(&index) {
                            json!("project")
                        } else {
                            Value::Null
                        },
                        "title",
                    )
                })
                .collect::<Vec<_>>(),
        );
        let calls = Arc::new(Mutex::new(Vec::new()));
        let scope = Scope::new(Some(&json!({"projectId":"project"})), "").unwrap();
        let mut cursor = None;
        let mut found = Vec::new();
        let mut pages = 0;
        loop {
            let before = calls.lock().unwrap().len();
            let page = read_catalog(
                scope.clone(),
                cursor.as_deref(),
                3,
                FILTERED_PAGE_READS,
                |args| {
                    let offset = args["cursor"]
                        .as_str()
                        .map(|cursor| {
                            cursor
                                .strip_prefix("native:")
                                .unwrap()
                                .parse::<usize>()
                                .unwrap()
                        })
                        .unwrap_or(0);
                    let limit = args["limit"].as_u64().unwrap() as usize;
                    assert_eq!(args["mode"], "history");
                    assert_eq!(args["hostId"], "local");
                    assert_eq!(args["source"], "codex");
                    assert_eq!(args["archived"], false);
                    calls.lock().unwrap().push(limit);
                    let end = (offset + limit).min(source.len());
                    std::future::ready(Ok(mcp(json!({
                        "threads":source[offset..end],
                        "nextCursor":(end < source.len()).then(|| format!("native:{end}"))
                    }))))
                },
            )
            .await
            .unwrap();
            assert!(calls.lock().unwrap().len() - before <= FILTERED_PAGE_READS);
            if pages == 0 {
                assert!(page["threads"].as_array().unwrap().is_empty());
                assert!(page["nextCursor"].is_string());
            }
            found.extend(
                page["threads"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|thread| thread["id"].as_str().unwrap().to_owned()),
            );
            cursor = page["nextCursor"].as_str().map(str::to_owned);
            pages += 1;
            if cursor.is_none() {
                break;
            }
            assert!(pages < 10);
        }
        assert_eq!(found, ["row-6", "row-9", "row-10", "row-11"]);
        assert_eq!(*calls.lock().unwrap(), vec![3, 3, 3, 2, 3]);
    }

    #[tokio::test]
    async fn cursor_preserves_native_position_and_rejects_other_scopes() {
        let scope = Scope::new(Some(&json!({"projectId":"native-project"})), " Hello ").unwrap();
        let native = "opaque+/cursor?with=值";
        let cursor = URL_SAFE_NO_PAD.encode(
            serde_json::to_vec(&Cursor {
                version: 1,
                scope: scope.clone(),
                native_cursor: native.to_owned(),
            })
            .unwrap(),
        );
        assert_eq!(
            cursor_position(Some(&cursor), &scope).unwrap().as_deref(),
            Some(native)
        );
        let calls = Arc::new(Mutex::new(0));
        let page = read_catalog(
            scope.clone(),
            Some(&cursor),
            5,
            FILTERED_PAGE_READS,
            |args| {
                assert_eq!(args["cursor"], native);
                *calls.lock().unwrap() += 1;
                std::future::ready(Ok(json!({"threads":[],"nextCursor":null})))
            },
        )
        .await
        .unwrap();
        assert!(page["nextCursor"].is_null());
        assert_eq!(*calls.lock().unwrap(), 1);
        for other in [
            Scope::new(None, "hello").unwrap(),
            Scope::new(Some(&json!({"projectId":"another-project"})), "hello").unwrap(),
            Scope::new(Some(&json!({"projectId":"native-project"})), "different").unwrap(),
        ] {
            assert_eq!(
                cursor_position(Some(&cursor), &other).unwrap_err().status,
                400
            );
        }
        assert!(cursor_position(Some("invalid cursor"), &scope).is_err());
        assert_eq!(
            Scope::new(Some(&json!({"projectId":"native-project"})), "HELLO").unwrap(),
            scope
        );
    }

    #[test]
    fn recent_preserves_pins_and_filters_other_hosts_and_sources() {
        let mut first_pin = thread("pin-one", Value::Null, "真实置顶标题");
        first_pin["pinnedIndex"] = json!(1);
        let mut second_pin = thread("pin-two", json!("native-project"), "第二个置顶");
        second_pin["pinnedIndex"] = json!(2);
        let mut remote = thread("remote", Value::Null, "remote");
        remote["hostId"] = json!("remote-host");
        let recent = thread("recent", Value::Null, "近期标题");
        let pins = normalize_recent(mcp(json!({
            "pinnedThreads":[second_pin.clone(),first_pin.clone()],
            "threads":[remote,{"kind":"chatgpt","hostId":null},recent.clone(),first_pin.clone()]
        })))
        .unwrap();
        let older = thread("older", Value::Null, "较早标题");
        let merged = merge_recent(pins, &[recent.clone(), older.clone()]);
        assert_eq!(merged, vec![first_pin, second_pin, recent, older]);
        assert!(merged[0]["projectId"].is_null());
    }

    #[test]
    fn native_catalog_rejects_sqlite_history_cursor() {
        let scope = Scope::new(None, "").unwrap();
        let history_cursor = crate::history::encode_cursor(&json!({
            "scope": "[\"\",\"\",\"\"]",
            "time": 10,
            "id": "chat"
        }));
        let error = cursor_position(Some(&history_cursor), &scope).unwrap_err();
        assert_eq!(error.status, 400);
    }

    #[tokio::test]
    async fn native_errors_and_malformed_or_oversized_pages_are_not_empty_successes() {
        let error = native_payload_value(
            json!({"isError":true,"content":[{"type":"text","text":"native failure"}]}),
        )
        .unwrap_err();
        assert_eq!(error.message, "native failure");
        assert!(normalize_projects(json!({"message":"not a project list"})).is_err());
        assert!(
            native_payload_value(json!({"content":[{"type":"text","text":"not json"}]})).is_err()
        );
        for payload in [
            json!({"threads":[]}),
            json!({"threads":[thread("one",Value::Null,"title"),thread("two",Value::Null,"title")],"nextCursor":null}),
            json!({"error":{"message":"native failure"}}),
        ] {
            let result = read_catalog(
                Scope::new(None, "").unwrap(),
                None,
                1,
                FILTERED_PAGE_READS,
                |_| std::future::ready(Ok(payload.clone())),
            )
            .await;
            assert!(result.is_err());
        }
        let scope = Scope::new(None, "").unwrap();
        let cursor = URL_SAFE_NO_PAD.encode(
            serde_json::to_vec(&Cursor {
                version: 1,
                scope: scope.clone(),
                native_cursor: "unchanged".to_owned(),
            })
            .unwrap(),
        );
        assert!(
            read_catalog(scope, Some(&cursor), 1, FILTERED_PAGE_READS, |_| {
                std::future::ready(Ok(json!({"threads":[],"nextCursor":"unchanged"})))
            })
            .await
            .is_err()
        );
    }
}
