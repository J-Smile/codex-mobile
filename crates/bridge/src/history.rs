use crate::{
    paths::read_json_optional,
    state::{summarize_item, ItemWindow, SavedPrefix},
    BridgeError, Result,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use indexmap::IndexMap;
use rusqlite::{
    params, params_from_iter, types::Value as SqlValue, Connection, OpenFlags, OptionalExtension,
};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
};

const UNREAD: &str = "EXISTS (SELECT 1 FROM thread_read_receipts
    WHERE thread_id=threads.id AND first_unread_turn IS NOT NULL)";
const CATALOG_COLUMNS: &str =
    "id,name,title,cwd,model,reasoning_effort,project_id,recency_at_ms,source,history_mode";

const TURN_PAGE: &str = "SELECT turn_id,status,error_json,started_at,completed_at,rollout_ordinal
    FROM thread_turns WHERE thread_id=? AND rollout_ordinal<=? ORDER BY rollout_ordinal DESC LIMIT ?";
const VISIBLE_ITEM: &str =
    "(i.item_type<>'reasoning' OR json_array_length(i.item_json,'$.summary')>0)";

const SUMMARY_FIELDS: &[&str] = &[
    "id",
    "type",
    "status",
    "tool",
    "server",
    "name",
    "path",
    "exitCode",
    "durationMs",
    "startedAtMs",
    "completedAtMs",
    "command",
    "commandActions",
    "changes",
    "kind",
    "agentThreadId",
    "agentPath",
    "model",
    "reasoningEffort",
    "receiverThreadIds",
];

pub(crate) enum WindowSource<'a> {
    Stream(&'a ItemWindow),
    Page(&'a Value),
}

pub struct History {
    pub codex_home: PathBuf,
    #[cfg(test)]
    pub(crate) metadata_reads: std::sync::atomic::AtomicUsize,
    #[cfg(test)]
    pub(crate) body_reads: std::sync::atomic::AtomicUsize,
    mode_cache: Mutex<HashMap<String, CachedMode>>,
}
struct CachedMode {
    size: u64,
    modified: std::time::SystemTime,
    mode: Option<String>,
}
struct ProjectState {
    projects: IndexMap<String, Value>,
    assignments: HashMap<String, Option<String>>,
    server_ids: HashMap<String, String>,
    desktop_ids: HashMap<String, String>,
    pins: HashMap<String, usize>,
}

fn catalog_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let name: Option<String> = row.get(1)?;
    let title: Option<String> = row.get(2)?;
    Ok(json!({
        "id": row.get::<_, String>(0)?,
        "title": name.filter(|s| !s.is_empty()).or(title).unwrap_or_else(|| "未命名聊天".into()),
        "cwd": row.get::<_, String>(3)?,
        "model": row.get::<_, Option<String>>(4)?,
        "reasoningEffort": row.get::<_, Option<String>>(5)?,
        "projectId": row.get::<_, Option<String>>(6)?,
        "updatedAt": row.get::<_, i64>(7)?,
        "kind": "codex",
        "hostId": null,
        "source": row.get::<_, Option<String>>(8)?,
        "historyMode": row.get::<_, Option<String>>(9)?,
        "isUnread": row.get::<_, bool>(10)?,
    }))
}

fn assign_project_and_pin(state: &ProjectState, thread: &mut Value) {
    let assignment = thread["id"]
        .as_str()
        .and_then(|id| state.assignments.get(id));
    let project = match assignment {
        Some(project) => project.as_deref(),
        None => thread["projectId"]
            .as_str()
            .and_then(|id| state.desktop_ids.get(id).map(String::as_str)),
    };
    thread["projectId"] = json!(project);
    if let Some(index) = state.pins.get(thread["id"].as_str().unwrap()) {
        thread["pinnedIndex"] = json!(index);
    }
}

pub fn read_only(path: &Path) -> Result<Connection> {
    let connection = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    connection.busy_timeout(std::time::Duration::from_secs(2))?;
    Ok(connection)
}
pub fn encode_cursor(value: &Value) -> String {
    URL_SAFE_NO_PAD.encode(value.to_string())
}
pub fn decode_cursor(value: &str) -> Result<Value> {
    let bytes = URL_SAFE_NO_PAD
        .decode(value)
        .map_err(|_| BridgeError::invalid("分页位置无效，请重新加载。"))?;
    serde_json::from_slice(&bytes).map_err(|_| BridgeError::invalid("分页位置无效，请重新加载。"))
}

fn history_turn(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let error: Option<String> = row.get(2)?;
    Ok(json!({
        "id": row.get::<_, String>(0)?,
        "status": row.get::<_, String>(1)?,
        "error": error.and_then(|text| serde_json::from_str::<Value>(&text).ok()),
        "startedAt": row.get::<_, Option<i64>>(3)?,
        "completedAt": row.get::<_, Option<i64>>(4)?,
    }))
}

struct ItemQueries {
    by_turn: String,
    window: String,
}

static ITEM_QUERIES: LazyLock<ItemQueries> = LazyLock::new(|| {
    let fields = SUMMARY_FIELDS
        .iter()
        .map(|field| format!("'$.{field}'"))
        .chain(std::iter::once("'$.arguments.title'".into()))
        .collect::<Vec<_>>()
        .join(",");
    let summary = format!("CASE WHEN item_type IN ('userMessage','agentMessage','plan') OR (item_type='functionCallOutput' AND json_extract(item_json,'$.name') IN ('create_thread','send_message_to_thread') AND json_extract(item_json,'$.namespace')='codex_app') THEN item_json WHEN item_type='reasoning' THEN json_object('id',item_id,'type',item_type,'summary',json_extract(item_json,'$.summary')) ELSE json_extract(item_json,{fields}) END");
    ItemQueries {
        by_turn: format!(
            "SELECT updated_at_ordinal,{summary} FROM thread_items
             WHERE thread_id=? AND turn_id=? ORDER BY rollout_ordinal ASC"
        ),
        window: format!(
            "SELECT item_id,updated_at_ordinal,{summary} FROM thread_items i
             WHERE thread_id=? AND turn_id=? AND rollout_ordinal<=? AND {VISIBLE_ITEM}
             ORDER BY rollout_ordinal DESC LIMIT {}",
            crate::state::WINDOW_ITEMS + 1
        ),
    }
});

// 借用当前行的 JSON，保留 Row::get 读取 String 时的列类型和 UTF-8 错误。
fn item_json_text<'row>(row: &'row rusqlite::Row<'_>, index: usize) -> rusqlite::Result<&'row str> {
    let column = row.get_ref(index)?;
    let rusqlite::types::ValueRef::Text(raw) = column else {
        let name = row.as_ref().column_name(index)?;
        return Err(rusqlite::Error::InvalidColumnType(
            index,
            name.into(),
            column.data_type(),
        ));
    };
    std::str::from_utf8(raw).map_err(|err| {
        rusqlite::Error::FromSqlConversionFailure(index, column.data_type(), Box::new(err))
    })
}

fn item_summary(text: &str, ordinal: i64) -> Result<Value> {
    let mut value: Value = serde_json::from_str(text)?;
    if let Value::Array(mut fields) = value {
        let title = fields.pop().filter(|value| !value.is_null());
        value = Value::Object(
            SUMMARY_FIELDS
                .iter()
                .zip(fields)
                .filter(|(_, value)| !value.is_null())
                .map(|(key, value)| (key.to_string(), value))
                .collect(),
        );
        if let Some(title) = title {
            value["arguments"] = json!({"title":title});
        }
        value["detailVersion"] = json!(format!("history:{ordinal}"));
    }
    Ok(summarize_item(&value))
}

// 迟到的实时摘要可能还没有索引。只在当前轮确实包含该条目时，
// 才能借后续已保存条目定位它之前的历史，失效游标不能借用其他位置。
fn next_saved_anchor(
    connection: &Connection,
    id: &str,
    turn: &str,
    item: &str,
    source: Option<&Value>,
) -> Result<Option<(String, i64)>> {
    let Some(items) = source
        .filter(|source| source["id"] == turn)
        .and_then(|source| source["items"].as_array())
    else {
        return Ok(None);
    };
    let Some(index) = items.iter().position(|entry| entry["id"] == item) else {
        return Ok(None);
    };
    let ids: Vec<_> = items[index + 1..]
        .iter()
        .filter(|entry| crate::state::visible_item(entry))
        .filter_map(|entry| entry["id"].as_str())
        .collect();
    if ids.is_empty() {
        return Ok(None);
    }
    Ok(connection
        .query_row(
            "SELECT item_id,rollout_ordinal FROM thread_items WHERE thread_id=? AND turn_id=?
             AND item_id IN (SELECT value FROM json_each(?)) ORDER BY rollout_ordinal LIMIT 1",
            params![id, turn, serde_json::to_string(&ids)?],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?)
}

impl History {
    pub fn new(codex_home: PathBuf) -> Self {
        Self {
            codex_home,
            #[cfg(test)]
            metadata_reads: std::sync::atomic::AtomicUsize::new(0),
            #[cfg(test)]
            body_reads: std::sync::atomic::AtomicUsize::new(0),
            mode_cache: Mutex::new(HashMap::new()),
        }
    }
    pub fn state(&self) -> Result<Connection> {
        read_only(&self.codex_home.join("state_5.sqlite"))
    }
    fn history(&self) -> Result<Connection> {
        #[cfg(test)]
        self.body_reads
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        read_only(&self.codex_home.join("thread_history_1.sqlite"))
    }
    pub fn default_thread_id(&self) -> Result<Option<String>> {
        Ok(self.state()?.query_row("SELECT id FROM threads WHERE archived=0 AND source IN ('vscode','cli') AND (thread_source IN ('user','agent_created_thread') OR thread_source IS NULL) ORDER BY updated_at_ms DESC LIMIT 1",[],|r|r.get(0)).optional()?)
    }
    fn saved_project_settings(&self) -> Result<Value> {
        let path = self.codex_home.join(".codex-global-state.sqlite");
        if !path.try_exists()? {
            return Ok(
                read_json_optional(&self.codex_home.join(".codex-global-state.json"))?
                    .unwrap_or(json!({})),
            );
        }
        // 新版桌面将最新设置写入 SQLite，旧 JSON 可能还留在原处。
        let connection = read_only(&path)?;
        let mut statement = connection.prepare(
            "SELECT key,value FROM settings WHERE scope='global' AND key IN (
                'local-projects','project-order','thread-project-assignments',
                'thread-project-membership-host-ids','projectless-thread-ids',
                'app-server-project-id-by-legacy-project-id-by-host','pinned-thread-ids'
            )",
        )?;
        let mut settings = serde_json::Map::new();
        let mut rows = statement.query([])?;
        while let Some(row) = rows.next()? {
            let value: String = row.get(1)?;
            settings.insert(row.get(0)?, serde_json::from_str(&value)?);
        }
        Ok(Value::Object(settings))
    }
    fn project_state(&self) -> Result<ProjectState> {
        let saved = self.saved_project_settings()?;
        let mut projects = IndexMap::new();
        for id in saved["project-order"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .chain(
                saved["local-projects"]
                    .as_object()
                    .into_iter()
                    .flat_map(|projects| projects.keys().map(String::as_str)),
            )
        {
            let project = &saved["local-projects"][id];
            if let (Some(label), Some(path)) =
                (project["name"].as_str(), project["rootPaths"][0].as_str())
            {
                projects.insert(id.to_owned(), json!({"projectId":id,"label":label,"path":path,"projectKind":"local","hostId":"local"}));
            }
        }
        let host_key = format!("local:{}", self.codex_home.display());
        let server_ids: HashMap<String, String> = saved
            ["app-server-project-id-by-legacy-project-id-by-host"][host_key]
            .as_object()
            .into_iter()
            .flatten()
            .filter(|(id, _)| projects.contains_key(*id))
            .filter_map(|(id, server_id)| {
                server_id
                    .as_str()
                    .map(|server_id| (id.clone(), server_id.into()))
            })
            .collect();
        let desktop_ids: HashMap<String, String> = server_ids
            .iter()
            .map(|(id, server_id)| (server_id.clone(), id.clone()))
            .collect();
        let hosts = &saved["thread-project-membership-host-ids"];
        let mut assignments = HashMap::new();
        for (id, membership) in saved["thread-project-assignments"]
            .as_object()
            .into_iter()
            .flatten()
        {
            let project = membership["projectId"]
                .as_str()
                .filter(|_| membership["projectKind"] == "local")
                .map(|id| desktop_ids.get(id).map(String::as_str).unwrap_or(id))
                .filter(|id| projects.contains_key(*id));
            assignments.insert(id.clone(), project.map(str::to_owned));
        }
        for (id, host) in hosts.as_object().into_iter().flatten() {
            if host != "local" {
                assignments.insert(id.clone(), None);
            }
        }
        for id in saved["projectless-thread-ids"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            assignments.insert(id.into(), None);
        }
        let mut pins = HashMap::new();
        for (index, pin) in saved["pinned-thread-ids"]
            .as_array()
            .into_iter()
            .flatten()
            .enumerate()
        {
            if let Some(id) = pin.as_str() {
                pins.entry(id.to_owned()).or_insert(index + 1);
            }
        }
        Ok(ProjectState {
            projects,
            assignments,
            server_ids,
            desktop_ids,
            pins,
        })
    }
    pub fn projects(&self) -> Result<Vec<Value>> {
        Ok(self.project_state()?.projects.into_values().collect())
    }
    pub(crate) fn rollout_path(&self, id: &str) -> Result<Option<PathBuf>> {
        let path: Option<Option<String>> = self
            .state()?
            .query_row("SELECT rollout_path FROM threads WHERE id=?", [id], |row| {
                row.get(0)
            })
            .optional()?;
        Ok(path
            .flatten()
            .filter(|path| !path.is_empty())
            .map(PathBuf::from))
    }
    pub fn metadata(&self, id: &str, include_mode: bool) -> Result<Value> {
        #[cfg(test)]
        self.metadata_reads
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let mut value = self.state()?.query_row(
            &format!("SELECT id,name,title,cwd,model,reasoning_effort,rollout_path,project_id,source,history_mode,
                COALESCE(archived,0),thread_source,{UNREAD} FROM threads WHERE id=?"),
            [id],
            |row| {
                let name: Option<String> = row.get(1)?;
                let title: Option<String> = row.get(2)?;
                Ok(json!({
                    "id":row.get::<_,String>(0)?,
                    "title":name.filter(|s|!s.is_empty()).or(title),
                    "cwd":row.get::<_,String>(3)?,
                    "model":row.get::<_,Option<String>>(4)?,
                    "reasoningEffort":row.get::<_,Option<String>>(5)?,
                    "rolloutPath":row.get::<_,Option<String>>(6)?,
                    "projectId":row.get::<_,Option<String>>(7)?,
                    "source":row.get::<_,Option<String>>(8)?,
                    "historyMode":row.get::<_,Option<String>>(9)?,
                    "archived":row.get::<_,bool>(10)?,
                    "threadSource":row.get::<_,Option<String>>(11)?,
                    "isUnread":row.get::<_,bool>(12)?,
                    "pinnedIndex":null,
                }))
            },
        ).optional()?.ok_or_else(|| BridgeError::new(404, "找不到这条 Codex 聊天。"))?;
        assign_project_and_pin(&self.project_state()?, &mut value);
        if include_mode {
            value["mode"] = json!(value["rolloutPath"]
                .as_str()
                .and_then(|path| self.read_mode(path)));
        }
        value.as_object_mut().unwrap().shift_remove("rolloutPath");
        Ok(value)
    }
    fn read_mode(&self, path: &str) -> Option<String> {
        let stat = fs::metadata(path).ok()?;
        let time = stat.modified().ok()?;
        if let Some(cached) = self.mode_cache.lock().unwrap().get(path) {
            if cached.size == stat.len() && cached.modified == time {
                return cached.mode.clone();
            }
        }
        let mut file = fs::File::open(path).ok()?;
        let mut position = stat.len();
        let mut tail = vec![];
        let mut found = None;
        while position > 0 {
            let length = position.min(64 * 1024) as usize;
            position -= length as u64;
            file.seek(SeekFrom::Start(position)).ok()?;
            let mut bytes = vec![0; length];
            file.read_exact(&mut bytes).ok()?;
            bytes.extend_from_slice(&tail);
            let boundary = if position == 0 {
                0
            } else {
                bytes
                    .iter()
                    .position(|b| *b == b'\n')
                    .map(|n| n + 1)
                    .unwrap_or(bytes.len())
            };
            for line in bytes[boundary..].split(|b| *b == b'\n').rev() {
                if !std::str::from_utf8(line).is_ok_and(|line| line.contains("\"turn_context\"")) {
                    continue;
                }
                if let Ok(record) = serde_json::from_slice::<Value>(line) {
                    if record["type"] == "turn_context" {
                        if let Some(mode) = record["payload"]["collaboration_mode"]["mode"].as_str()
                        {
                            found = Some(mode.to_string());
                            break;
                        }
                    }
                }
            }
            if found.is_some() {
                break;
            }
            tail = bytes[..boundary.saturating_sub(1)].to_vec();
        }
        self.mode_cache.lock().unwrap().insert(
            path.into(),
            CachedMode {
                size: stat.len(),
                modified: time,
                mode: found.clone(),
            },
        );
        found
    }
    pub fn catalog(
        &self,
        project_id: Option<&str>,
        query: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<Value> {
        self.catalog_page(
            &self.project_state()?,
            project_id,
            query,
            cursor,
            limit,
            false,
        )
    }
    pub fn navigation_catalog(
        &self,
        project_id: Option<&str>,
        query: &str,
        cursor: Option<&str>,
        limit: usize,
        archived: bool,
    ) -> Result<Value> {
        self.navigation_page(
            &self.project_state()?,
            project_id,
            query,
            cursor,
            limit,
            archived,
        )
    }
    pub(crate) fn catalog_window(&self, window: &crate::catalog::CatalogWindow) -> Result<Value> {
        let state = self.project_state()?;
        let mut page = if window.limit == 0 || window.recent {
            let limit = if window.limit == 0 { 50 } else { window.limit };
            self.thread_list_window(&state, None, limit)?
        } else {
            self.navigation_page(
                &state,
                window.project_id.as_deref(),
                &window.query,
                window.cursor.as_deref(),
                window.limit,
                window.archived,
            )?
        };
        page["projects"] = Value::Array(state.projects.into_values().collect());
        Ok(page)
    }
    fn navigation_page(
        &self,
        state: &ProjectState,
        project_id: Option<&str>,
        query: &str,
        cursor: Option<&str>,
        limit: usize,
        archived: bool,
    ) -> Result<Value> {
        let mut page = self.catalog_page(state, project_id, query, cursor, limit, archived)?;
        if !archived && query.is_empty() && cursor.is_none() && !state.pins.is_empty() {
            let mut entries = IndexMap::<String, Value>::new();
            for thread in self.pinned_threads(state)? {
                let matches = match project_id {
                    None => true,
                    Some("") => thread["projectId"].is_null(),
                    Some(id) => thread["projectId"] == id,
                };
                if matches {
                    entries.insert(thread["id"].as_str().unwrap().into(), thread);
                }
            }
            for thread in page["threads"].as_array_mut().unwrap().drain(..) {
                entries
                    .entry(thread["id"].as_str().unwrap().into())
                    .or_insert(thread);
            }
            page["threads"] = Value::Array(entries.into_values().collect());
        }
        Ok(page)
    }
    fn pinned_threads(&self, state: &ProjectState) -> Result<Vec<Value>> {
        let connection = self.state()?;
        let mut statement = connection.prepare(&format!(
            "SELECT {CATALOG_COLUMNS},{UNREAD} FROM threads
             WHERE archived=0 AND source IN ('vscode','cli')
             AND (thread_source IN ('user','agent_created_thread') OR thread_source IS NULL)
             AND id IN (SELECT value FROM json_each(?))"
        ))?;
        let ids = state.pins.keys().collect::<Vec<_>>();
        let mut threads = statement
            .query_map([serde_json::to_string(&ids)?], catalog_row)?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        for thread in &mut threads {
            assign_project_and_pin(state, thread);
            thread["archived"] = json!(false);
        }
        threads.sort_by_key(|thread| thread["pinnedIndex"].as_u64());
        Ok(threads)
    }
    pub fn archived_catalog(
        &self,
        query: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<Value> {
        self.catalog_page(&self.project_state()?, None, query, cursor, limit, true)
    }
    fn catalog_page(
        &self,
        state: &ProjectState,
        project_id: Option<&str>,
        query: &str,
        cursor: Option<&str>,
        limit: usize,
        archived: bool,
    ) -> Result<Value> {
        let mut clauses = vec![
            if archived { "archived=1" } else { "archived=0" },
            "source IN ('vscode','cli')",
            "(thread_source IN ('user','agent_created_thread') OR thread_source IS NULL)",
        ];
        let mut params: Vec<SqlValue> = vec![];
        let mut project_path = "";
        // 空字符串只在 HTTP 边界由 unassigned=true 转入，表示真实的未分配归属。
        if project_id == Some("") {
            clauses.push("(id IN (SELECT value FROM json_each(?)) OR (id NOT IN (SELECT value FROM json_each(?)) AND (project_id IS NULL OR project_id NOT IN (SELECT value FROM json_each(?)))))");
            let unassigned = state
                .assignments
                .iter()
                .filter(|(_, project)| project.is_none())
                .map(|(id, _)| id)
                .collect::<Vec<_>>();
            params.extend([
                json!(unassigned).to_string().into(),
                json!(state.assignments.keys().collect::<Vec<_>>())
                    .to_string()
                    .into(),
                json!(state.desktop_ids.keys().collect::<Vec<_>>())
                    .to_string()
                    .into(),
            ]);
        } else if let Some(id) = project_id {
            let project = state
                .projects
                .get(id)
                .ok_or_else(|| BridgeError::new(404, "该项目已不可用，请返回项目列表。"))?;
            project_path = project["path"].as_str().unwrap_or_default();
            // 显式的桌面归属优先。数据库里的项目 ID 只使用桌面已保存的对应关系。
            clauses.push("(id IN (SELECT value FROM json_each(?)) OR (id NOT IN (SELECT value FROM json_each(?)) AND project_id=?))");
            let assigned = state
                .assignments
                .iter()
                .filter(|(_, project)| project.as_deref() == Some(id))
                .map(|(thread, _)| thread)
                .collect::<Vec<_>>();
            let known = state.assignments.keys().collect::<Vec<_>>();
            params.extend([
                json!(assigned).to_string().into(),
                json!(known).to_string().into(),
                state
                    .server_ids
                    .get(id)
                    .cloned()
                    .map_or(SqlValue::Null, SqlValue::Text),
            ]);
        }
        let mut scope = json!([
            if project_id == Some("") {
                "__unassigned__"
            } else {
                project_id.unwrap_or("")
            },
            project_path,
            query
        ])
        .to_string();
        if archived {
            scope.push_str(":archived");
        }
        if !query.is_empty() {
            clauses.push("COALESCE(NULLIF(name,''),title,'') LIKE ? ESCAPE '\\'");
            params.push(
                format!(
                    "%{}%",
                    query
                        .replace('\\', r"\\")
                        .replace('%', r"\%")
                        .replace('_', r"\_")
                )
                .into(),
            );
        }
        if let Some(cursor) = cursor {
            let page = decode_cursor(cursor)?;
            if page["scope"] != scope
                || !page["time"].is_i64()
                || page["id"].as_str().is_none_or(|s| s.is_empty())
            {
                return Err(BridgeError::invalid("聊天分页位置无效，请返回第一页。"));
            }
            // 与排序保持同一组行值比较，避免重复绑定时间列并便于复合索引定位。
            clauses.push("(recency_at_ms, id) < (?, ?)");
            params.extend([
                page["time"].as_i64().unwrap().into(),
                page["id"].as_str().unwrap().to_string().into(),
            ]);
        }
        params.push(((limit + 1) as i64).into());
        let connection = self.state()?;
        let mut statement = connection.prepare(&format!(
            "SELECT {CATALOG_COLUMNS},{UNREAD} FROM threads WHERE {}
             ORDER BY recency_at_ms DESC,id DESC LIMIT ?",
            clauses.join(" AND ")
        ))?;
        let mut rows = statement
            .query_map(params_from_iter(params), catalog_row)?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let more = rows.len() > limit;
        rows.truncate(limit);
        for row in &mut rows {
            assign_project_and_pin(state, row);
            row["archived"] = json!(archived);
        }
        let next = rows
            .last()
            .filter(|_| more)
            .map(|r| encode_cursor(&json!({"scope":scope,"time":r["updatedAt"],"id":r["id"]})));
        let mut page = json!({"nextCursor":next});
        page["threads"] = Value::Array(rows);
        Ok(page)
    }
    pub fn thread_list(&self, cursor: Option<&str>) -> Result<Value> {
        self.thread_list_window(&self.project_state()?, cursor, 50)
    }
    fn thread_list_window(
        &self,
        state: &ProjectState,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<Value> {
        let mut page = self.navigation_page(state, None, "", cursor, limit, false)?;
        let threads = page["threads"].as_array_mut().unwrap();
        if !threads.is_empty() {
            let connection = self.history()?;
            // 每条聊天只定位一次末轮，避免为全部历史轮次反复查询最大序号。
            let mut statement = connection.prepare(
                "WITH latest AS MATERIALIZED (
                     SELECT ids.key, ids.value,
                            (SELECT MAX(rollout_ordinal) FROM thread_turns WHERE thread_id=ids.value) AS ordinal
                     FROM json_each(?) AS ids
                 )
                 SELECT latest.key, t.status FROM latest JOIN thread_turns AS t
                 ON t.thread_id=latest.value AND t.rollout_ordinal=latest.ordinal",
            )?;
            let ids: Vec<_> = threads.iter().map(|thread| &thread["id"]).collect();
            let mut rows = statement.query([serde_json::to_string(&ids)?])?;
            while let Some(row) = rows.next()? {
                let index: usize = row.get(0)?;
                let status: String = row.get(1)?;
                threads[index]["status"] = json!(if status == "inProgress" {
                    "active"
                } else {
                    "idle"
                });
            }
        }
        Ok(page)
    }
    pub fn page(&self, id: &str, cursor: Option<&str>, limit: usize) -> Result<Value> {
        self.page_with_metadata(id, cursor, limit, None)
    }
    pub(crate) fn page_with_metadata(
        &self,
        id: &str,
        cursor: Option<&str>,
        limit: usize,
        metadata: Option<Value>,
    ) -> Result<Value> {
        let last_turn = if let Some(cursor) = cursor {
            let page = decode_cursor(cursor)?;
            page["ordinal"]
                .as_i64()
                .filter(|ordinal| page["threadId"] == id && *ordinal >= 0)
                .ok_or_else(|| BridgeError::invalid("消息分页位置无效，请刷新聊天。"))?
                - 1
        } else {
            i64::MAX
        };
        let connection = self.history()?;
        let mut statement = connection.prepare(TURN_PAGE)?;
        let mut rows = statement.query(params![id, last_turn, limit + 1])?;
        let mut items = connection.prepare(&ITEM_QUERIES.by_turn)?;
        let mut turns = vec![];
        let mut ordinal = None;
        let mut next = None;
        while let Some(row) = rows.next()? {
            if turns.len() == limit {
                next = ordinal.map(|n| encode_cursor(&json!({"threadId":id,"ordinal":n})));
                break;
            }
            let mut turn = history_turn(row)?;
            ordinal = Some(row.get::<_, i64>(5)?);
            let mut items = items.query(params![id, turn["id"].as_str().unwrap()])?;
            let mut values = vec![];
            while let Some(row) = items.next()? {
                let value = item_summary(item_json_text(row, 1)?, row.get(0)?)?;
                if crate::state::visible_item(&value) {
                    values.push(value);
                }
            }
            turn["items"] = Value::Array(values);
            turns.push(turn);
        }
        turns.reverse();
        let thread = match metadata {
            Some(value) => value,
            None => self.metadata(id, true)?,
        };
        let mut page = json!({"nextCursor":next});
        page["thread"] = thread;
        page["turns"] = Value::Array(turns);
        Ok(page)
    }

    pub fn item_page(&self, id: &str, cursor: Option<&str>) -> Result<Value> {
        let cursor = cursor.map(decode_cursor).transpose()?;
        self.item_page_before(id, cursor.as_ref(), None)
    }

    pub(crate) fn item_page_before(
        &self,
        id: &str,
        cursor: Option<&Value>,
        source: Option<&Value>,
    ) -> Result<Value> {
        let mut page = self.item_window(id, cursor, crate::state::WINDOW_ITEMS + 2, source)?;
        page["thread"] = self.metadata(id, true)?;
        Ok(page)
    }

    pub(crate) fn item_window(
        &self,
        id: &str,
        cursor: Option<&Value>,
        turn_limit: usize,
        source: Option<&Value>,
    ) -> Result<Value> {
        let connection = self.history()?;
        // 游标定位与取页使用同一只读事务，不能把两个不同提交的顺序拼成一页。
        let transaction = connection.unchecked_transaction()?;
        Self::read_item_window(&transaction, id, cursor, turn_limit, source)
    }

    fn read_item_window(
        transaction: &Connection,
        id: &str,
        cursor: Option<&Value>,
        turn_limit: usize,
        source: Option<&Value>,
    ) -> Result<Value> {
        use crate::state::{json_byte_len, WINDOW_BYTES, WINDOW_ITEMS};
        let mut last_turn = i64::MAX;
        let mut boundary_item = None;
        if let Some(cursor) = cursor {
            let invalid = || BridgeError::invalid("消息分页位置无效，请刷新聊天。");
            let missing = || BridgeError::new(404, "消息尚未保存，请稍后重试。");
            if cursor["threadId"] != id {
                return Err(invalid());
            }
            if cursor["window"] == 1 {
                let turn = cursor["turnId"]
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .ok_or_else(invalid)?;
                last_turn = transaction
                    .query_row(
                        "SELECT rollout_ordinal FROM thread_turns WHERE thread_id=? AND turn_id=?",
                        params![id, turn],
                        |row| row.get(0),
                    )
                    .optional()?
                    .ok_or_else(missing)?;
                if cursor["itemId"].is_null() {
                    last_turn -= 1;
                } else {
                    let item = cursor["itemId"].as_str().ok_or_else(invalid)?;
                    let ordinal: Option<i64> = transaction.query_row(
                        "SELECT rollout_ordinal FROM thread_items WHERE thread_id=? AND turn_id=? AND item_id=?",
                        params![id, turn, item], |row| row.get(0),
                    ).optional()?;
                    let ordinal = match ordinal {
                        Some(ordinal) => ordinal,
                        None => {
                            next_saved_anchor(transaction, id, turn, item, source)?
                                .ok_or_else(missing)?
                                .1
                        }
                    };
                    boundary_item = Some((turn.to_owned(), ordinal - 1));
                }
            } else {
                last_turn = cursor["ordinal"]
                    .as_i64()
                    .filter(|n| *n >= 0)
                    .ok_or_else(invalid)?
                    - 1;
            }
        }

        // 分别沿轮次和轮内序号倒读。多看一条判断是否还有历史，游标所在轮可能已没有更早的可见条目。
        let mut statement = transaction.prepare(TURN_PAGE)?;
        let mut rows = statement.query(params![id, last_turn, turn_limit])?;
        let mut items = transaction.prepare(&ITEM_QUERIES.window)?;
        let mut turns = vec![];
        let mut count = 0;
        let mut bytes = 0;
        let mut more = false;
        let mut first_item = None;
        while let Some(row) = rows.next()? {
            if count == WINDOW_ITEMS || bytes > WINDOW_BYTES {
                more = true;
                break;
            }
            let mut turn = history_turn(row)?;
            let turn_id = turn["id"].as_str().unwrap();
            let boundary = boundary_item.as_ref().filter(|(id, _)| id == turn_id);
            let last_item = boundary.map_or(i64::MAX, |(_, end)| *end);
            let mut items = items.query(params![id, turn_id, last_item])?;
            let mut values = vec![];
            while let Some(item) = items.next()? {
                if count == WINDOW_ITEMS {
                    more = true;
                    break;
                }
                let text = item_json_text(item, 2)?;
                let ordinal = item.get(1)?;
                if bytes >= WINDOW_BYTES {
                    // 满额后多读的一行仍要报告列和 JSON 错误，无需再构造摘要和计长。
                    serde_json::from_str::<Value>(text)?;
                    more = true;
                    break;
                }
                let value = item_summary(text, ordinal)?;
                let size = json_byte_len(&value);
                if bytes > 0 && bytes + size > WINDOW_BYTES {
                    more = true;
                    break;
                }
                bytes += size;
                count += 1;
                first_item = Some(item.get::<_, String>(0)?);
                values.push(value);
            }
            if values.is_empty() {
                if more {
                    break;
                }
                if boundary.is_some() {
                    continue;
                }
                // 空轮也占一个位置，但不能把游标所在轮重发为空轮。
                count += 1;
                first_item = None;
            }
            if boundary.is_some() || more {
                turn["itemsPartial"] = json!(true);
            }
            values.reverse();
            turn["items"] = Value::Array(values);
            turns.push(turn);
            if more {
                break;
            }
        }
        turns.reverse();
        let next = more.then(|| {
            encode_cursor(&json!({
                "window":1, "threadId":id, "turnId":turns[0]["id"], "itemId":first_item
            }))
        });
        let mut page = json!({"nextCursor":next, "itemWindow":true});
        page["turns"] = Value::Array(turns);
        Ok(page)
    }

    pub(crate) fn window_history_cursor(
        &self,
        snapshot: &mut Value,
        source: WindowSource<'_>,
    ) -> Result<Vec<SavedPrefix>> {
        let mut prefixes = Vec::new();
        let Some(turns) = snapshot["turns"]
            .as_array()
            .filter(|turns| !turns.is_empty())
        else {
            return Ok(prefixes);
        };
        let needs_cursor = snapshot["nextCursor"].is_null();
        if turns.len() == 1 && !needs_cursor && turns[0]["itemsPartial"] == true {
            return Ok(prefixes);
        }
        let id = snapshot["thread"]["id"].as_str().unwrap();
        let connection = self.history()?;
        let transaction = connection.unchecked_transaction()?;
        let mut probe = transaction.prepare(&format!(
            "SELECT anchor.item_id,
                       EXISTS(SELECT 1 FROM thread_items i WHERE i.thread_id=t.thread_id
                              AND i.turn_id=t.turn_id AND i.rollout_ordinal<anchor.rollout_ordinal
                              AND {VISIBLE_ITEM}),
                       EXISTS(SELECT 1 FROM thread_turns older WHERE older.thread_id=t.thread_id
                              AND older.rollout_ordinal<t.rollout_ordinal)
                     FROM thread_turns t
                     LEFT JOIN thread_items anchor ON anchor.thread_id=t.thread_id
                       AND anchor.turn_id=t.turn_id AND anchor.item_id=?3
                     WHERE t.thread_id=?1 AND t.turn_id=?2"
        ))?;
        for (index, first) in turns.iter().enumerate().rev() {
            let turn = first["id"].as_str().unwrap();
            let item = match source {
                // 同一轮可能又落库了新摘要。始终以实时首项定位，避免漏掉追加在旧摘要之后的内容。
                WindowSource::Stream(window) if index > 0 => window.live_start(first),
                _ => first["items"][0]["id"].as_str(),
            };
            if index > 0 && item.is_none() {
                continue;
            }
            let mut locate = |item: Option<&str>| {
                probe
                    .query_row(params![id, turn, item], |row| {
                        Ok((
                            row.get::<_, Option<String>>(0)?,
                            row.get::<_, bool>(1)?,
                            row.get::<_, bool>(2)?,
                        ))
                    })
                    .optional()
            };
            let Some((mut anchor, mut same_turn, earlier_turn)) = locate(item)? else {
                continue;
            };
            if let Some(item) = item.filter(|_| anchor.is_none()) {
                let source = match source {
                    WindowSource::Page(page_turn) if page_turn["id"] == turn => page_turn,
                    _ => first,
                };
                if let Some((next, _)) =
                    next_saved_anchor(&transaction, id, turn, item, Some(source))?
                {
                    same_turn = locate(Some(&next))?.is_some_and(|(_, same, _)| same);
                    if same_turn {
                        anchor = Some(next);
                    }
                }
            }
            if !same_turn && !(index == 0 && needs_cursor && earlier_turn) {
                continue;
            }
            // 手机只在首次打开或无重叠时接收新游标。实时帧里的中间缺口必须随帧补齐，
            // 否则已读首轮的旧游标只能继续向前翻，无法再到达这一轮。
            if index > 0 && matches!(source, WindowSource::Stream(_)) {
                let boundary = json!({"window":1,"threadId":id,"turnId":turn,"itemId":anchor});
                let mut page = Self::read_item_window(&transaction, id, Some(&boundary), 1, None)?;
                if let Value::Array(items) = page["turns"][0]["items"].take() {
                    prefixes.push(SavedPrefix {
                        index,
                        items,
                        partial: !page["nextCursor"].is_null(),
                    });
                }
                continue;
            }
            // 同轮补页仍从真正的实时起点往前读。仅有更早轮次时允许按轮次继续。
            if index > 0 || needs_cursor {
                let anchor = if same_turn { item } else { anchor.as_deref() };
                snapshot["nextCursor"] = json!(encode_cursor(
                    &json!({"window":1,"threadId":id,"turnId":turn,"itemId":anchor})
                ));
            }
            if index > 0 {
                // 显式补页只有一个游标，从最近的缺口开始返回连续片段。
                snapshot["turns"].as_array_mut().unwrap().drain(..index);
            }
            if same_turn {
                snapshot["turns"][0]["itemsPartial"] = json!(true);
            }
            break;
        }
        Ok(prefixes)
    }

    pub fn changed_files(&self, id: &str) -> Result<HashSet<String>> {
        let connection = self.history()?;
        let mut statement = connection.prepare(
            "SELECT DISTINCT change.value ->> '$.path'
             FROM thread_items AS item, json_each(item.item_json, '$.changes') AS change
             WHERE item.thread_id=? AND item.item_type='fileChange'
               AND json_extract(item.item_json, '$.status')='completed'
               AND change.type='object' AND json_type(change.value, '$.path')='text'
               AND (change.value ->> '$.path') <> ''",
        )?;
        let paths = statement
            .query_map([id], |row| row.get(0))?
            .collect::<std::result::Result<_, _>>()?;
        Ok(paths)
    }
    pub fn item(&self, thread_id: &str, item_id: &str) -> Result<Option<Value>> {
        // 在行内解析，保留内层 JSON 错误，让 optional 只处理查无记录。
        let parsed = self
            .history()?
            .query_row(
                "SELECT item_json FROM thread_items WHERE thread_id=? AND item_id=?",
                params![thread_id, item_id],
                |row| Ok(serde_json::from_str(item_json_text(row, 0)?)),
            )
            .optional()?;
        Ok(parsed.transpose()?)
    }
    pub(crate) fn user_message(
        &self,
        thread: &str,
        turn: &str,
        item: &str,
    ) -> Result<Option<Value>> {
        // 原始依据必须能回到同一轮的用户条目，不能用同名条目或实时摘要替代。
        let parsed = self
            .history()?
            .query_row(
                "SELECT i.item_json FROM thread_items i
                 JOIN thread_turns t ON t.thread_id=i.thread_id AND t.turn_id=i.turn_id
                 WHERE i.thread_id=? AND i.turn_id=? AND i.item_id=? AND i.item_type='userMessage'",
                params![thread, turn, item],
                |row| Ok(serde_json::from_str(item_json_text(row, 0)?)),
            )
            .optional()?;
        Ok(parsed.transpose()?)
    }
    // 仅在账号唯一时预览本机输入区，不使用其他主机的选择。
    pub fn composer_preview(&self) -> Option<Value> {
        const RECENT: &str = "composer-recent-model-configurations-v1";
        const MODE: &str = "agent-mode-by-host-id";
        let path = self.codex_home.join(".codex-global-state.sqlite");
        let owner = if path.try_exists().ok()? {
            let db = read_only(&path).ok()?;
            let mut query = db
                .prepare(
                    "SELECT key,value FROM settings WHERE key IN (?,?) AND scope=(
                    SELECT min(scope) FROM settings WHERE scope GLOB 'electron-owner-atoms:*'
                    HAVING count(DISTINCT scope)=1
                )",
                )
                .ok()?;
            let mut rows = query.query([RECENT, MODE]).ok()?;
            let mut settings = serde_json::Map::new();
            while let Some(row) = rows.next().ok()? {
                let raw: String = row.get(1).ok()?;
                if let Ok(value) = serde_json::from_str(&raw) {
                    settings.insert(row.get(0).ok()?, value);
                }
            }
            Value::Object(settings)
        } else {
            let settings =
                read_json_optional(&self.codex_home.join(".codex-global-state.json")).ok()??;
            let mut owners = settings
                .as_object()?
                .iter()
                .filter(|(key, _)| key.starts_with("electron-owner-atoms:"));
            let (_, owner) = owners.next()?;
            if owners.next().is_some() {
                return None;
            }
            json!({(RECENT): &owner[RECENT], (MODE): &owner[MODE]})
        };
        let first = &owner[RECENT][0];
        let model = first["model"]
            .as_str()
            .filter(|v| crate::config::valid_model(v))
            .map(|model| {
                let effort = first["reasoningEffort"]
                    .as_str()
                    .filter(|v| crate::config::EFFORTS.contains(v));
                json!({"model":model,"reasoningEffort":effort})
            });
        let permission = match owner[MODE]["local"].as_str() {
            Some("full-access") => Some("full-access"),
            Some("read-only") => Some("read-only"),
            Some("auto") => Some("workspace-write"),
            _ => None,
        };
        Some(json!({"composerModel":model,"composerPermission":permission}))
    }

    pub fn recent_models(&self) -> Result<Vec<String>> {
        self.recent_models_for(None)
    }
    pub(crate) fn recent_models_for(&self, thread: Option<&str>) -> Result<Vec<String>> {
        let connection = self.state()?;
        let mut statement = connection.prepare(match thread {
            Some(_) => "SELECT model FROM threads WHERE id=? AND model IS NOT NULL AND model!=''",
            None => "SELECT DISTINCT model FROM threads WHERE model IS NOT NULL AND model!='' ORDER BY model",
        })?;
        let values = statement
            .query_map(rusqlite::params_from_iter(thread), |r| r.get(0))?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(values)
    }
    pub fn notification_turns(&self, since: i64) -> Result<Vec<Value>> {
        let history = self.history()?;
        let state = self.state()?;
        let mut statement=history.prepare("SELECT thread_id,turn_id,status,error_json,completed_at FROM thread_turns WHERE status IN ('completed','failed') AND completed_at>=? ORDER BY completed_at,thread_id,rollout_ordinal")?;
        let rows = statement
            .query_map([since], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, i64>(4)?,
                ))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let mut values = vec![];
        for (thread, id, status, error, completed) in rows {
            let title: Option<String> = state
                .query_row(
                    "SELECT COALESCE(NULLIF(name,''),title,'') FROM threads WHERE id=? AND (thread_source IS NULL OR thread_source!='subagent')",
                    [&thread],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(title) = title {
                values.push(json!({"threadId":thread,"title":title,"id":id,"status":status,"error":error.and_then(|s|serde_json::from_str::<Value>(&s).ok()),"completedAt":completed}));
            }
        }
        Ok(values)
    }
}
