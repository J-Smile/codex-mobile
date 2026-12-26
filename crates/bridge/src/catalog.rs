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
            || change
                .get("status")
                .is_some_and(|status| !status.is_null());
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

    #[tokio::test]
    async fn filtered_archived_and_loaded_catalog_windows_follow_source_changes() {
        use crate::{
            history::History,
            test_support::{official_thread, Fixture, MockDesktop},
        };
        use std::{sync::atomic::Ordering, time::Duration};

        async fn wait_for_rows(
            receiver: &mut tokio::sync::watch::Receiver<CatalogView>,
            ready: impl Fn(&[Value]) -> bool,
        ) -> CatalogView {
            let pending = receiver.wait_for(|view| {
                view.error.is_some()
                    || view.data.as_ref().is_some_and(|data| {
                        ready(data["threads"].as_array().unwrap())
                    })
            });
            let view = tokio::time::timeout(Duration::from_secs(3), pending)
                .await
                .expect("等待目录窗口变化超时")
                .expect("目录订阅提前关闭")
                .clone();
            assert!(view.error.is_none(), "{:?}", view.error);
            view
        }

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
        let initial = wait_for_rows(&mut current, |_| true).await;
        let initial_archived = wait_for_rows(&mut archived, |_| true).await;
        assert_eq!(initial.epoch, shared.borrow_and_update().epoch);
        let rows = initial.data.as_ref().unwrap()["threads"].as_array().unwrap();
        assert_eq!(rows.len(), 60);
        assert_eq!(rows[53]["id"], "window-11");
        assert_eq!(rows[53]["status"]["type"], "active");
        assert_eq!(rows[59]["id"], "window-5");
        assert!(initial_archived.data.as_ref().unwrap()["threads"]
            .as_array()
            .unwrap()
            .is_empty());

        // 首窗从 64 排到 5。改名移出后第 61 条补位，移回时重新读取该聊天的状态。
        let mut revision = initial.revision;
        let before_rename = mock.calls.lock().await.len();
        for (name, matches) in [("其他聊天", false), ("重新筛选 11", true)] {
            database
                .execute("UPDATE threads SET name=? WHERE id='window-11'", [name])
                .unwrap();
            let view = wait_for_rows(&mut current, |rows| {
                rows.iter().any(|row| row["id"] == "window-11") == matches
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

        // 两次改名各自只需补查新进入首窗的聊天，两个订阅共享这批状态。
        let status_queries: Vec<_> = mock.calls.lock().await[before_rename..]
            .iter()
            .filter(|call| call["method"] == "thread/list")
            .map(|call| call["params"]["includedThreadIds"].clone())
            .collect();
        assert_eq!(status_queries, [json!(["window-4"]), json!(["window-11"])]);

        // window-4 已回到第二页。归档后它再次补位，应读取离开首窗后的新状态。
        mock.set_thread("window-4", official_thread("window-4", true))
            .await;
        database
            .execute("UPDATE threads SET archived=1 WHERE id='window-10'", [])
            .unwrap();
        wait_for_rows(&mut archived, |rows| {
            rows.iter().any(|row| row["id"] == "window-10")
        })
        .await;
        let after_archive = wait_for_rows(&mut current, |rows| {
            !rows.iter().any(|row| row["id"] == "window-10")
        })
        .await;
        let tail = &after_archive.data.as_ref().unwrap()["threads"][59];
        assert_eq!(tail["id"], "window-4");
        assert_eq!(tail["status"]["type"], "active");
        mock.broadcasts
            .send(json!({
                "method":"codexMobile/catalog/changed",
                "params":{"threadId":"window-11","status":"active"}
            }))
            .unwrap();
        let active = wait_for_rows(&mut current, |rows| {
            rows.iter()
                .any(|row| row["id"] == "window-11" && row["status"] == "active")
        })
        .await;

        // 搜索页没有历史状态回退，官方补读缺行时只应移除该聊天的状态。
        assert_eq!(shared.borrow_and_update().data, active.data);
        let mut expected = active.data.as_deref().unwrap().clone();
        let row = &mut expected["threads"][53];
        assert_eq!(row["id"], "window-11");
        let previous_status = row.as_object_mut().unwrap().remove("status");
        assert_eq!(previous_status, Some(json!("active")));
        mock.threads.lock().await.remove("window-11");
        mock.broadcasts
            .send(json!({
                "method":"codexMobile/catalog/changed",
                "params":{"threadId":"window-11","status":null}
            }))
            .unwrap();
        let refreshed = wait_for_rows(&mut shared, |rows| {
            rows.iter()
                .any(|row| row["id"] == "window-11" && row.get("status").is_none())
        })
        .await;
        assert_eq!(refreshed.revision, active.revision + 1);
        assert_eq!(refreshed.data.as_deref(), Some(&expected));
        assert_eq!(current.borrow().data, refreshed.data);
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
        mock.threads.lock().await.remove("chat");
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
            view.data.as_ref().is_some_and(|data| {
                data["threads"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|row| row["id"] == "other" && &row["status"] == status)
            })
        };
        // 同一通道按序处理，后续状态生效时，重复标题也已处理完毕。
        mock.broadcasts.send(title_change).unwrap();
        mock.broadcasts.send(json!({"method":"codexMobile/catalog/changed","params":{"threadId":"other","status":waiting}})).unwrap();
        let waiting_revision = tokio::time::timeout(
            Duration::from_secs(2),
            first.wait_for(|view| other_has_status(view, &waiting)),
        )
        .await
        .unwrap()
        .unwrap()
        .revision;
        assert_eq!(waiting_revision, title_revision + 1);
        mock.reject_thread_list.store(true, Ordering::Release);
        mock.broadcasts
            .send(json!({"method":"codexMobile/catalog/changed","params":{"threadId":"chat"}}))
            .unwrap();
        tokio::time::timeout(
            Duration::from_secs(2),
            first.wait_for(|view| view.error.is_some()),
        )
        .await
        .unwrap()
        .unwrap();
        mock.reject_thread_list.store(false, Ordering::Release);
        let idle = json!({"type":"idle"});
        tokio::time::timeout(
            Duration::from_secs(5),
            first.wait_for(|view| view.error.is_none() && other_has_status(view, &idle)),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(
            first.borrow().data.as_ref().unwrap()["threads"]
                .as_array()
                .unwrap()
                .iter()
                .find(|row| row["id"] == "chat")
                .unwrap()["title"],
            "新标题"
        );
        assert_eq!(mock.count("thread/resume").await, 0);
        assert_eq!(mock.count("turn/start").await, 0);
        // 此夹具只有共享目录任务订阅连接变化，接收器释放时旧窗口已移除。
        assert_eq!(desktop.session.connections.receiver_count(), 1);
        drop(first);
        drop(others);
        tokio::time::timeout(Duration::from_secs(2), desktop.session.connections.closed())
            .await
            .expect("旧目录订阅未退出");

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
        assert!(view.data.as_ref().unwrap()["threads"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["id"] == "chat"
                && row["title"] == "订阅间更新"
                && row["status"] == "active"));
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
