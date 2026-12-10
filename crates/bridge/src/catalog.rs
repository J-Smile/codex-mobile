//! Project and thread catalogs from Codex's official desktop tools.
use crate::{desktop::Desktop, BridgeError, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::HashSet, future::Future};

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

struct CatalogRead {
    data: Value,
    refreshed: HashSet<String>,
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

    fn publish(&self, data: Value) {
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

    pub async fn run(
        self: std::sync::Arc<Self>,
        desktop: std::sync::Arc<Desktop>,
        mut watcher: crate::native_events::CatalogWatch,
        cancel: tokio_util::sync::CancellationToken,
    ) {
        use crate::app_server::AppServerEvent;
        use futures_util::future::BoxFuture;
        use std::{collections::HashMap, sync::atomic::Ordering, time::Duration};
        use tokio::{
            sync::broadcast::error::RecvError,
            time::{sleep_until, Instant},
        };
        // 监听与事件订阅均先于读取，读取中的失效只留下一个待处理标记。
        let mut events = desktop.session.events.subscribe();
        let mut connections = desktop.session.connections.subscribe();
        let mut generation = String::new();
        let mut reading: Option<BoxFuture<'static, Result<CatalogRead>>> = None;
        let mut dirty = true;
        let mut next_read = Instant::now();
        let mut metadata = HashMap::<String, Value>::new();
        let mut status_queries = HashSet::<String>::new();
        let mut current = json!({});
        loop {
            if dirty && reading.is_none() && Instant::now() >= next_read {
                dirty = false;
                next_read = Instant::now() + Duration::from_millis(50);
                let desktop = desktop.clone();
                let window = self.window.clone();
                let refresh_status = std::mem::take(&mut status_queries);
                let known: HashSet<String> = current["threads"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|row| row["id"].as_str().map(str::to_owned))
                    .collect();
                // 新行和失败后重建的整窗都会读取官方状态，只保留此次读取开始后到达的覆盖。
                for (id, fields) in &mut metadata {
                    if !known.contains(id) || refresh_status.contains(id) {
                        fields.as_object_mut().unwrap().shift_remove("status");
                    }
                }
                reading = Some(Box::pin(async move {
                    let history = desktop.history.clone();
                    let mut data = tokio::task::spawn_blocking(move || {
                        let mut data = if window.limit == 0 || window.recent {
                            history.thread_list_window(
                                None,
                                if window.limit == 0 { 50 } else { window.limit },
                            )?
                        } else {
                            history.navigation_catalog(
                                window.project_id.as_deref(),
                                &window.query,
                                window.cursor.as_deref(),
                                window.limit,
                                window.archived,
                            )?
                        };
                        data["projects"] = json!(history.projects()?);
                        Ok::<_, BridgeError>(data)
                    })
                    .await
                    .map_err(|error| BridgeError::unavailable(error.to_string()))??;
                    // 已有目录行以本实例的事件状态为准，仅新行需要一次官方状态基线。
                    let mut added = json!({"threads":data["threads"].as_array().unwrap().iter().filter(|row| !known.contains(row["id"].as_str().unwrap()) || refresh_status.contains(row["id"].as_str().unwrap())).cloned().collect::<Vec<_>>()});
                    desktop.apply_catalog_status(&mut added).await?;
                    for row in data["threads"].as_array_mut().unwrap() {
                        if let Some(official) = added["threads"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .find(|official| official["id"] == row["id"])
                        {
                            row["status"] = official["status"].clone();
                        }
                    }
                    data["capabilities"] = desktop.session.capabilities();
                    Ok(CatalogRead {
                        data,
                        refreshed: refresh_status,
                    })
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
                            status_queries.clear();
                            current = json!({});
                            reading = None;
                            dirty = true;
                            next_read = Instant::now();
                        }
                    }
                },
                event = events.recv() => match event {
                    Ok(AppServerEvent::Notification { connection_id, message, .. }) => {
                        if message["method"] == "codexMobile/resync" {
                            metadata.clear(); status_queries.clear(); current = json!({}); reading = None; dirty = true;
                        } else if message["method"] == "codexMobile/catalog/changed" {
                            if !generation.is_empty() && generation != connection_id { continue; }
                            generation = connection_id;
                            let change = &message["params"];
                            if let Some(id) = change["threadId"].as_str() {
                                if change.get("status").is_some() { status_queries.remove(id); }
                                else if change.get("title").is_none() { status_queries.insert(id.to_owned()); }
                                let fields = metadata.entry(id.to_owned()).or_insert_with(|| json!({}));
                                for name in ["status", "title"] { if let Some(value) = change.get(name) { fields[name] = value.clone(); } }
                                if let Some(row) = current["threads"].as_array_mut().and_then(|rows| rows.iter_mut().find(|row| row["id"] == id)) {
                                    for (name, value) in fields.as_object().unwrap() { row[name] = value.clone(); }
                                    self.publish(current.clone());
                                }
                                // 元数据事件还可能改变排序、未读或最近窗口；沿官方索引补齐。
                                dirty = true;
                            }
                        }
                    },
                    Ok(AppServerEvent::Disconnected { connection_id, .. }) => {
                        if generation.is_empty() || generation == connection_id {
                            self.updates.send_modify(|view| view.error = Some("官方连接已断开，正在等待恢复。".into()));
                            metadata.clear(); status_queries.clear(); current = json!({});
                            reading = None;
                            dirty = false;
                        }
                    },
                    Err(RecvError::Lagged(_)) => { metadata.clear(); status_queries.clear(); current = json!({}); reading = None; dirty = true; },
                    Err(RecvError::Closed) => break,
                    _ => {},
                },
                result = async { reading.as_mut().unwrap().await }, if reading.is_some() => {
                    reading = None;
                    match result {
                        Ok(CatalogRead { mut data, refreshed }) => {
                            for row in data["threads"].as_array_mut().unwrap() {
                                let id = row["id"].as_str().unwrap().to_owned();
                                if !refreshed.contains(&id) {
                                    if let Some(old) = current["threads"].as_array().and_then(|rows| rows.iter().find(|old| old["id"] == id)) { row["status"] = old["status"].clone(); }
                                }
                                if let Some(fields) = metadata.get_mut(&id) {
                                    if fields.get("title") == row.get("title") { fields.as_object_mut().unwrap().shift_remove("title"); }
                                    for (name, value) in fields.as_object().unwrap() { row[name] = value.clone(); }
                                }
                            }
                            metadata.retain(|id, _| data["threads"].as_array().unwrap().iter().any(|row| row["id"] == *id));
                            current = data;
                            self.publish(current.clone());
                        },
                        Err(error) => {
                            self.updates.send_modify(|view| view.error = Some(error.message));
                            current = json!({});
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

    #[tokio::test]
    async fn filtered_archived_and_loaded_catalog_windows_follow_source_changes() {
        use crate::{
            history::History,
            test_support::{Fixture, MockDesktop},
        };
        use std::{sync::atomic::Ordering, time::Duration};
        let fixture = Fixture::new();
        let database =
            rusqlite::Connection::open(fixture.paths.codex_home.join("state_5.sqlite")).unwrap();
        database.execute_batch("PRAGMA journal_mode=WAL;").unwrap();
        for index in 0..65 {
            database.execute("INSERT INTO threads (id,title,cwd,source,thread_source,archived,recency_at_ms) VALUES (?,?,'/fixture','cli','user',0,?)", rusqlite::params![format!("window-{index}"),format!("筛选 {index}"),1000 + index]).unwrap();
        }
        let mock = MockDesktop::start_control_fixture(&fixture).await;
        mock.catalog_events.store(true, Ordering::Release);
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
        let shared = desktop.subscribe_catalog(window).unwrap();
        let mut archived = desktop
            .subscribe_catalog(CatalogWindow {
                query: "筛选".into(),
                archived: true,
                limit: 30,
                ..Default::default()
            })
            .unwrap();
        tokio::time::timeout(
            Duration::from_secs(3),
            current.wait_for(|view| view.data.is_some()),
        )
        .await
        .unwrap()
        .unwrap();
        tokio::time::timeout(
            Duration::from_secs(3),
            archived.wait_for(|view| view.data.is_some()),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(current.borrow().epoch, shared.borrow().epoch);
        assert_eq!(
            current.borrow().data.as_ref().unwrap()["threads"]
                .as_array()
                .unwrap()
                .len(),
            60
        );
        assert!(archived.borrow().data.as_ref().unwrap()["threads"]
            .as_array()
            .unwrap()
            .is_empty());
        database
            .execute("UPDATE threads SET archived=1 WHERE id='window-10'", [])
            .unwrap();
        tokio::time::timeout(
            Duration::from_secs(3),
            archived.wait_for(|view| {
                view.data.as_ref().is_some_and(|data| {
                    data["threads"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|row| row["id"] == "window-10")
                })
            }),
        )
        .await
        .unwrap()
        .unwrap();
        tokio::time::timeout(
            Duration::from_secs(3),
            current.wait_for(|view| {
                view.data.as_ref().is_some_and(|data| {
                    !data["threads"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|row| row["id"] == "window-10")
                })
            }),
        )
        .await
        .unwrap()
        .unwrap();
        mock.broadcasts.send(json!({"method":"codexMobile/catalog/changed","params":{"threadId":"window-11","status":"active"}})).unwrap();
        tokio::time::timeout(
            Duration::from_secs(3),
            current.wait_for(|view| {
                view.data.as_ref().is_some_and(|data| {
                    data["threads"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|row| row["id"] == "window-11" && row["status"] == "active")
                })
            }),
        )
        .await
        .unwrap()
        .unwrap();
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
        mock.broadcasts.send(json!({"method":"codexMobile/catalog/changed","params":{"threadId":"other","status":waiting}})).unwrap();
        tokio::time::timeout(
            Duration::from_secs(2),
            first.wait_for(|view| other_has_status(view, &waiting)),
        )
        .await
        .unwrap()
        .unwrap();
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
        assert_eq!(mock.count("thread/resume").await, 0);
        assert_eq!(mock.count("turn/start").await, 0);
        drop(first);
        drop(others);
        tokio::time::sleep(Duration::from_millis(100)).await;
        let next = desktop.subscribe_catalog(CatalogWindow::default()).unwrap();
        assert_ne!(next.borrow().epoch, epoch);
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
