//! Convert official App Server snapshots and notifications into the mobile view.
use crate::{interactions, state, BridgeError, Result};
use indexmap::IndexMap;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

#[derive(Clone, Default, Debug)]
pub struct LiveState {
    pub generation: String,
    pub sequence: u64,
    pub thread: Value,
    pub settings: Value,
    pub turns: Vec<Value>,
    pub requests: IndexMap<String, Value>,
    snapshot_sequence: u64,
    status_sequence: u64,
    name_sequence: u64,
    settings_sequence: u64,
    observed_items: HashSet<(String, String)>,
    completed_items: HashSet<(String, String)>,
    projection_dirty: bool,
    text_changes: IndexMap<(String, String), Value>,
    tool_changes: IndexMap<(String, String), Value>,
    text_offsets: HashMap<(String, String), usize>,
    item_positions: HashMap<(String, String), (usize, usize)>,
}

pub fn thread_metadata(thread: &Value) -> Value {
    let mut result = state::select(
        thread,
        &[
            "id",
            "cwd",
            "model",
            "reasoningEffort",
            "status",
            "canAcceptDirectInput",
        ],
    );
    result["title"] = thread
        .get("name")
        .filter(|v| !v.is_null())
        .or_else(|| thread.get("title"))
        .cloned()
        .unwrap_or_else(|| thread["preview"].clone());
    // Desktop project IDs are supplied by its official catalog. App Server's
    // canonical project IDs belong to a different namespace.
    result
}

pub fn turn_view(turn: &Value) -> Value {
    let mut result = turn.clone();
    for key in ["startedAt", "completedAt"] {
        if let Some(seconds) = turn[key].as_i64() {
            result[key] = json!(seconds.saturating_mul(1000));
        }
    }
    result
}

impl LiveState {
    pub fn hydrate(&mut self, response: &Value, generation: &str, sequence: u64) -> Result<()> {
        self.projection_dirty = true;
        self.text_changes.clear();
        self.tool_changes.clear();
        self.item_positions.clear();
        if !response["thread"]["id"].is_string() {
            return Err(BridgeError::unavailable("Codex 未返回聊天快照。"));
        }
        let same_thread = self.thread["id"] == response["thread"]["id"];
        let previous = if same_thread {
            std::mem::take(&mut self.turns)
        } else {
            self.turns.clear();
            self.observed_items.clear();
            self.completed_items.clear();
            self.requests.clear();
            Vec::new()
        };
        let reset = !same_thread || self.generation != generation;
        if reset {
            self.sequence = 0;
            self.snapshot_sequence = 0;
            self.status_sequence = 0;
            self.name_sequence = 0;
            self.settings_sequence = 0;
            self.requests.clear();
        }
        self.generation = generation.into();
        // A response's receive sequence orders transport messages. Persisted
        // history can still omit agent text received before that response.
        // Only applied events advance the content replay watermark.
        if reset || sequence >= self.snapshot_sequence {
            let mut thread = thread_metadata(&response["thread"]);
            if sequence < self.status_sequence {
                thread["status"] = self.thread["status"].clone();
            } else {
                self.status_sequence = sequence;
            }
            if sequence < self.name_sequence {
                thread["title"] = self.thread["title"].clone();
            } else {
                self.name_sequence = sequence;
            }
            self.thread = thread;
            self.snapshot_sequence = sequence;
        }
        // Notifications for settings, status and name are independent. A
        // newer event in one class must not block this snapshot's other data.
        if reset || sequence >= self.settings_sequence {
            self.settings = state::select(
                response,
                &[
                    "model",
                    "reasoningEffort",
                    "collaborationMode",
                    "approvalPolicy",
                    "approvalsReviewer",
                    "activePermissionProfile",
                    "cwd",
                ],
            );
            self.settings["sandboxPolicy"] = response["sandbox"].clone();
            self.settings["effort"] = response["reasoningEffort"].clone();
            self.settings_sequence = sequence;
        }
        self.sync_thread_settings();
        let incoming: Vec<Value> =
            if let Some(turns) = response["initialTurnsPage"]["data"].as_array() {
                turns.iter().rev().map(turn_view).collect()
            } else {
                response["thread"]["turns"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(turn_view)
                    .collect()
            };
        for turn in incoming {
            if turn["status"] != "inProgress" {
                let turn_id = turn["id"].as_str().unwrap_or("");
                self.completed_items.extend(
                    self.observed_items
                        .iter()
                        .filter(|(id, _)| id == turn_id)
                        .cloned(),
                );
            }
            if turn["itemsView"] != "notLoaded" && turn["itemsView"] != "summary" {
                for item in turn["items"].as_array().into_iter().flatten() {
                    if item["type"] == "agentMessage" || item_finished(item) {
                        self.completed_items
                            .insert(item_key(&turn["id"], &item["id"]));
                    }
                }
            }
            let turn = if let Some(old) = previous.iter().find(|old| old["id"] == turn["id"]) {
                merge_turn(turn, old, &self.observed_items, true)
            } else {
                turn
            };
            self.turns.push(turn);
        }
        let active = self.thread["status"] == "active" || self.thread["status"]["type"] == "active";
        if active && !self.turns.iter().any(|turn| turn["status"] == "inProgress") {
            for old in previous
                .into_iter()
                .filter(|turn| turn["status"] == "inProgress")
            {
                if !self.turns.iter().any(|turn| turn["id"] == old["id"]) {
                    self.turns.push(old);
                }
            }
        }
        self.requests.retain(|_, request| {
            !self.turns.iter().any(|turn| {
                turn["id"] == request["params"]["turnId"] && turn["status"] != "inProgress"
            })
        });
        self.trim();
        Ok(())
    }
    fn sync_thread_settings(&mut self) {
        for key in ["model", "cwd"] {
            if let Some(value) = self.settings.get(key) {
                self.thread[key] = value.clone();
            }
        }
        if let Some(value) = self
            .settings
            .get("effort")
            .or_else(|| self.settings.get("reasoningEffort"))
        {
            self.thread["reasoningEffort"] = value.clone();
        }
    }
    fn trim(&mut self) {
        let excess = self.turns.len().saturating_sub(5);
        self.turns.drain(..excess);
        let retained: HashSet<String> = self
            .turns
            .iter()
            .filter_map(|turn| turn["id"].as_str().map(str::to_owned))
            .collect();
        self.observed_items
            .retain(|(turn, _)| retained.contains(turn));
        self.completed_items
            .retain(|(turn, _)| retained.contains(turn));
    }
    fn turn(&mut self, id: &str) -> &mut Value {
        let index = self
            .turns
            .iter()
            .position(|t| t["id"] == id)
            .unwrap_or_else(|| {
                self.turns
                    .push(json!({"id":id,"status":"inProgress","items":[]}));
                self.turns.len() - 1
            });
        &mut self.turns[index]
    }
    fn item(&mut self, key: &(String, String), kind: &str) -> &mut Value {
        if let Some(&(turn_index, item_index)) = self.item_positions.get(key) {
            return &mut self.turns[turn_index]["items"][item_index];
        }
        let turn = self.turn(&key.0);
        let id = key.1.as_str();
        if !turn["items"].is_array() {
            turn["items"] = json!([]);
        }
        let items = turn["items"].as_array_mut().unwrap();
        let index = items.iter().position(|i| i["id"] == id).unwrap_or_else(|| {
            items.push(json!({"id":id,"type":kind}));
            items.len() - 1
        });
        &mut items[index]
    }
    pub fn server_request(&mut self, generation: &str, request: Value) {
        if generation != self.generation || request["params"]["threadId"] != self.thread["id"] {
            return;
        }
        let key = crate::digest(json!([generation, request["id"]]).to_string());
        self.requests.insert(key, request);
        self.projection_dirty = true;
    }
    pub fn apply(&mut self, message: &Value, sequence: u64) -> bool {
        let p = &message["params"];
        if p["threadId"] != self.thread["id"] {
            return false;
        }
        let method = message["method"].as_str().unwrap_or("");
        let applied = match method {
            "thread/status/changed" => self.status_sequence,
            "thread/name/updated" => self.name_sequence,
            "thread/settings/updated" => self.settings_sequence,
            _ => self.sequence,
        };
        if sequence <= applied {
            return false;
        }
        let mut text_update = false;
        let mut tool_update = false;
        // 官方重试期间仍属原轮次。下一次内容到达或轮次结束时撤下提示。
        if method == "error" && p["willRetry"] == true {
            let Some(turn) = self
                .turns
                .iter_mut()
                .find(|t| t["id"] == p["turnId"] && t["status"] == "inProgress")
            else {
                return false;
            };
            turn["retrying"] = json!(true);
            self.projection_dirty = true;
            self.sequence = sequence;
            return true;
        }
        if method.starts_with("item/") {
            if let Some(turn) = self
                .turns
                .iter_mut()
                .find(|t| t["id"] == p["turnId"] && t["retrying"] == true)
            {
                turn.as_object_mut().unwrap().remove("retrying");
                self.projection_dirty = true;
            }
        }
        match method {
            "serverRequest/resolved" => self
                .requests
                .retain(|_, request| request["id"] != p["requestId"]),
            "thread/status/changed" => self.thread["status"] = p["status"].clone(),
            "thread/name/updated" => self.thread["title"] = p["threadName"].clone(),
            "thread/settings/updated" => {
                self.settings = p["threadSettings"].clone();
                self.sync_thread_settings();
            }
            "turn/plan/updated" | "model/rerouted" => {
                let Some(turn) = p["turnId"].as_str().filter(|id| !id.is_empty()) else {
                    return false;
                };
                if method == "turn/plan/updated" {
                    self.turn(turn)["plan"] =
                        json!({"explanation":p["explanation"],"steps":p["plan"]});
                } else {
                    self.turn(turn)["modelReroute"] =
                        state::select(p, &["fromModel", "toModel", "reason"]);
                }
            }
            "turn/started" | "turn/completed" => {
                let id = p["turn"]["id"].as_str().unwrap_or("");
                if id.is_empty() {
                    return false;
                }
                let previous = self
                    .turns
                    .iter()
                    .find(|turn| turn["id"] == id)
                    .unwrap_or(&Value::Null);
                let incoming =
                    merge_turn(turn_view(&p["turn"]), previous, &self.observed_items, false);
                *self.turn(id) = incoming;
                if method == "turn/completed" {
                    self.requests
                        .retain(|_, request| request["params"]["turnId"] != id);
                    let completed: Vec<_> = self.turn(id)["items"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .map(|item| item_key(&json!(id), &item["id"]))
                        .collect();
                    self.completed_items.extend(completed);
                }
                self.trim();
            }
            "item/started" | "item/completed" => {
                let Some(turn) = p["turnId"].as_str() else {
                    return false;
                };
                let Some(id) = p["item"]["id"].as_str() else {
                    return false;
                };
                let key = (turn.to_owned(), id.to_owned());
                if method == "item/started" && self.completed_items.contains(&key) {
                    return false;
                }
                let keep_partial = method == "item/started" && self.observed_items.contains(&key);
                let item = self.item(&key, p["item"]["type"].as_str().unwrap_or(""));
                let partial = if keep_partial {
                    state::select(
                        item,
                        &["text", "aggregatedOutput", "output", "summary", "content"],
                    )
                } else {
                    json!({})
                };
                *item = p["item"].clone();
                for (field, value) in partial.as_object().unwrap() {
                    item[field] = value.clone();
                }
                if method == "item/completed" {
                    self.completed_items.insert(key.clone());
                }
                self.observed_items.insert(key);
            }
            "item/agentMessage/delta"
            | "item/plan/delta"
            | "item/commandExecution/outputDelta"
            | "item/fileChange/outputDelta" => {
                let Some(turn) = p["turnId"].as_str() else {
                    return false;
                };
                let Some(id) = p["itemId"].as_str() else {
                    return false;
                };
                let key = (turn.to_owned(), id.to_owned());
                if self.completed_items.contains(&key) {
                    return false;
                }
                let delta = p["delta"].as_str().unwrap_or("");
                let append_delta = |value: &mut Value| {
                    if let Value::String(text) = value {
                        text.push_str(delta);
                    } else {
                        *value = Value::String(delta.to_owned());
                    }
                };
                let (kind, field) = match method {
                    "item/agentMessage/delta" => ("agentMessage", "text"),
                    "item/plan/delta" => ("plan", "text"),
                    "item/commandExecution/outputDelta" => ("commandExecution", "aggregatedOutput"),
                    _ => ("fileChange", "output"),
                };
                if method == "item/agentMessage/delta" && !self.projection_dirty {
                    if let Some(offset) = self.text_offsets.get_mut(&key) {
                        if let Some(append) = self.text_changes.get_mut(&key) {
                            append_delta(&mut append["text"]);
                        } else {
                            self.text_changes.insert(
                                key.clone(),
                                json!({"turnId":turn,"itemId":id,"offset":*offset,"text":delta}),
                            );
                        }
                        *offset += delta.encode_utf16().count();
                        text_update = true;
                    }
                } else if matches!(
                    method,
                    "item/commandExecution/outputDelta" | "item/fileChange/outputDelta"
                ) && !self.projection_dirty
                    && self.item_positions.contains_key(&key)
                {
                    if let Some(change) = self.tool_changes.get_mut(&key) {
                        append_delta(&mut change["text"]);
                    } else {
                        self.tool_changes
                            .insert(key.clone(), json!({"field":field,"text":delta}));
                    }
                    tool_update = true;
                }
                let detail_version =
                    tool_update.then(|| format!("live:{}:{sequence}", self.generation));
                let item = self.item(&key, kind);
                append_delta(&mut item[field]);
                if let Some(version) = detail_version {
                    item["detailVersion"] = json!(version);
                }
                self.observed_items.insert(key);
            }
            "item/reasoning/summaryTextDelta" | "item/reasoning/textDelta" => {
                let Some(turn) = p["turnId"].as_str() else {
                    return false;
                };
                let Some(id) = p["itemId"].as_str() else {
                    return false;
                };
                let key = (turn.to_owned(), id.to_owned());
                if self.completed_items.contains(&key) {
                    return false;
                }
                let (field, index) = if method == "item/reasoning/summaryTextDelta" {
                    ("summary", p["summaryIndex"].as_u64().unwrap_or(0))
                } else {
                    ("content", p["contentIndex"].as_u64().unwrap_or(0))
                };
                if index > 1024 {
                    return false;
                }
                let item = self.item(&key, "reasoning");
                if !item[field].is_array() {
                    item[field] = json!([]);
                }
                let values = item[field].as_array_mut().unwrap();
                let index = index as usize;
                values.resize_with(values.len().max(index + 1), || json!(""));
                if !values[index].is_string() {
                    values[index] = json!("");
                }
                if let Value::String(text) = &mut values[index] {
                    text.push_str(p["delta"].as_str().unwrap_or(""));
                }
                self.observed_items.insert(key);
            }
            _ => return false,
        }
        if !text_update && !tool_update {
            self.projection_dirty = true;
            self.text_changes.clear();
            self.tool_changes.clear();
            // 轮次合并/裁剪可能改变位置，下次完整发布重新建立派生索引。
            self.item_positions.clear();
        }
        match method {
            "thread/status/changed" => self.status_sequence = sequence,
            "thread/name/updated" => self.name_sequence = sequence,
            "thread/settings/updated" => self.settings_sequence = sequence,
            _ => self.sequence = sequence,
        }
        true
    }

    pub(crate) fn has_text_update(&self) -> bool {
        !self.projection_dirty && (!self.text_changes.is_empty() || !self.tool_changes.is_empty())
    }

    pub(crate) fn text_update(&mut self, snapshot: &mut Value) -> Value {
        let mut appends = Vec::with_capacity(self.text_changes.len());
        for (key, append) in std::mem::take(&mut self.text_changes) {
            let &(turn, item) = self.item_positions.get(&key).unwrap();
            if let Value::String(text) = &mut snapshot["turns"][turn]["items"][item]["text"] {
                text.push_str(append["text"].as_str().unwrap());
            }
            appends.push(append);
        }
        let updates: Vec<_> = std::mem::take(&mut self.tool_changes)
            .into_iter()
            .map(|(key, change)| {
                let &(turn, item) = self.item_positions.get(&key).unwrap();
                let source = &self.turns[turn]["items"][item];
                let target = &mut snapshot["turns"][turn]["items"][item];
                let field = change["field"].as_str().unwrap();
                if !target[field].is_string() {
                    target[field] = json!("");
                }
                if let Value::String(text) = &mut target[field] {
                    text.push_str(change["text"].as_str().unwrap());
                }
                target["detailVersion"] = source["detailVersion"].clone();
                let mut update = json!({});
                update["turnId"] = Value::String(key.0);
                update["item"] = state::summarize_item(source);
                update
            })
            .collect();
        let mut update = json!({"connection":"live"});
        update["textAppends"] = Value::Array(appends);
        if !updates.is_empty() {
            update["updates"] = Value::Array(updates);
        }
        update
    }

    pub(crate) fn published_snapshot(&mut self) -> Value {
        self.projection_dirty = false;
        self.text_changes.clear();
        self.tool_changes.clear();
        self.text_offsets.clear();
        self.item_positions.clear();
        for (turn_index, turn) in self.turns.iter().enumerate() {
            for (item_index, item) in turn["items"].as_array().into_iter().flatten().enumerate() {
                let key = item_key(&turn["id"], &item["id"]);
                if item["type"] == "agentMessage" {
                    if let Some(text) = item["text"].as_str() {
                        self.text_offsets
                            .insert(key.clone(), text.encode_utf16().count());
                    }
                }
                self.item_positions.insert(key, (turn_index, item_index));
            }
        }
        self.snapshot()
    }
    pub fn active_turn(&self) -> Option<&str> {
        self.turns
            .last()
            .filter(|t| t["status"] == "inProgress")
            .and_then(|t| t["id"].as_str())
    }
    pub fn pending(&self) -> Vec<Value> {
        let mut entries: Vec<Value> = self
            .requests
            .iter()
            .filter_map(|(key, request)| {
                let mut entry = interactions::normalize(request)?;
                entry["id"] = json!(key);
                Some(entry)
            })
            .collect();
        entries.extend(interactions::async_pending(&self.turns));
        entries
    }
    pub fn permission_state(&self) -> Value {
        state::read_permissions(&self.settings)
    }
    pub fn settings_view(&self, recent_models: Vec<String>) -> Value {
        let mode = &self.settings["collaborationMode"];
        json!({"model":self.settings["model"],
            "effort":self.settings.get("effort").unwrap_or(&self.settings["reasoningEffort"]),
            "mode":mode["mode"].as_str().unwrap_or("default"),
            "recentModels":recent_models,"permissions":self.permission_state()})
    }
    pub fn snapshot(&self) -> Value {
        let mut thread = self.thread.clone();
        thread["mode"] = json!(self.settings["collaborationMode"]["mode"]
            .as_str()
            .unwrap_or("default"));
        let permission = self.permission_state();
        thread["permissionMode"] = permission["sandboxType"].clone();
        thread["permissionProfile"] = permission["profile"].clone();
        let mut snapshot = json!({"connection":"live"});
        snapshot["thread"] = thread;
        snapshot["turns"] = Value::Array(self.turns.clone());
        snapshot["interactions"] = Value::Array(self.pending());
        snapshot
    }
}

fn item_key(turn: &Value, item: &Value) -> (String, String) {
    (
        turn.as_str().unwrap_or("").to_owned(),
        item.as_str().unwrap_or("").to_owned(),
    )
}

fn item_finished(item: &Value) -> bool {
    matches!(
        item["status"].as_str(),
        Some("completed" | "failed" | "interrupted" | "declined")
    )
}

fn merge_turn(
    mut incoming: Value,
    previous: &Value,
    observed: &HashSet<(String, String)>,
    persisted: bool,
) -> Value {
    // 官方轮次快照不含这两类通知，保留当前聊天已收到的轮次信息。
    for key in ["plan", "modelReroute"] {
        if let Some(value) = previous.get(key) {
            incoming[key] = value.clone();
        }
    }
    if persisted
        && incoming["status"] != "inProgress"
        && incoming["itemsView"] != "notLoaded"
        && incoming["itemsView"] != "summary"
    {
        return incoming;
    }
    let previous_items = previous["items"].as_array();
    if incoming["itemsView"] == "notLoaded"
        || incoming["itemsView"] == "summary"
        || incoming["items"].as_array().is_none_or(Vec::is_empty)
    {
        incoming["items"] = Value::Array(previous_items.cloned().unwrap_or_default());
    } else {
        let turn_id = incoming["id"].as_str().unwrap_or("").to_owned();
        let items = incoming["items"].as_array_mut().unwrap();
        // 完成通知可携带整轮条目，按原 ID 定位，保留首个同 ID 条目的匹配规则。
        let mut positions = HashMap::with_capacity(items.len());
        for (index, item) in items.iter().enumerate() {
            positions.entry(item["id"].clone()).or_insert(index);
        }
        for old in previous_items.into_iter().flatten() {
            if let Some(&index) = positions.get(&old["id"]) {
                let item = &mut items[index];
                if item_finished(old) && item["status"] == "inProgress" {
                    *item = old.clone();
                }
            } else if observed
                .contains(&(turn_id.clone(), old["id"].as_str().unwrap_or("").to_owned()))
            {
                positions.insert(old["id"].clone(), items.len());
                items.push(old.clone());
            }
        }
    }
    if previous["status"] != "inProgress"
        && !previous["status"].is_null()
        && incoming["status"] == "inProgress"
    {
        for key in ["status", "completedAt", "error", "durationMs"] {
            if let Some(value) = previous.get(key) {
                incoming[key] = value.clone();
            }
        }
    }
    incoming
}

#[cfg(test)]
mod projection_tests {
    use super::*;

    #[test]
    fn retry_events_stay_on_the_active_turn_and_clear_on_output() {
        let mut state = LiveState::default();
        state
            .hydrate(
                &json!({"thread":{"id":"chat","turns":[
                    {"id":"turn","status":"inProgress","items":[]}
                ]}}),
                "shared",
                0,
            )
            .unwrap();
        let retry = json!({"method":"error","params":{"threadId":"chat","turnId":"turn",
            "willRetry":true,"error":{"message":"synthetic diagnostic"}}});
        assert!(state.apply(&retry, 1));
        assert!(state.apply(&retry, 2));
        assert_eq!(state.turns.len(), 1);
        assert_eq!(state.turns[0]["retrying"], true);
        assert!(!state
            .snapshot()
            .to_string()
            .contains("synthetic diagnostic"));
        assert!(state.apply(
            &json!({"method":"item/started","params":{"threadId":"chat","turnId":"turn",
            "item":{"id":"answer","type":"agentMessage","text":"resumed"}}}),
            3
        ));
        assert!(state.turns[0].get("retrying").is_none());
        assert!(state.apply(
            &json!({"method":"turn/completed","params":{"threadId":"chat",
            "turn":{"id":"turn","status":"failed","items":[]}}}),
            4
        ));
        assert!(!state.apply(&retry, 5));
    }

    #[test]
    fn summary_keeps_previous_items_but_completed_full_history_can_be_empty() {
        let observed = HashSet::new();
        let previous = json!({"status":"completed","items":[
            {"id":"tool","aggregatedOutput":"详情"},{"id":"answer","text":"正文"}
        ]});
        let summary = json!({"status":"completed","itemsView":"summary","items":[{"id":"answer"}]});
        let merged = merge_turn(summary.clone(), &previous, &observed, true);
        assert_eq!(merged["items"], previous["items"]);
        for missing in [json!({}), json!({"items":{}})] {
            let merged = merge_turn(summary.clone(), &missing, &observed, true);
            assert_eq!(merged["items"], json!([]));
        }

        let full = json!({"status":"completed","itemsView":"full","items":[]});
        assert_eq!(merge_turn(full.clone(), &previous, &observed, true), full);
    }

    #[test]
    fn large_turn_completion_preserves_official_order_and_observed_items() {
        let items: Vec<_> = (0..7000)
            .map(|index| {
                json!({
                    "id":format!("tool-{index}"),"type":"commandExecution",
                    "status":if index == 0 { "failed" } else { "inProgress" },
                    "aggregatedOutput":"原输出"
                })
            })
            .collect();
        let mut state = LiveState::default();
        state
            .hydrate(
                &json!({"thread":{"id":"chat","turns":[{
                    "id":"turn","status":"inProgress","items":items
                }]}}),
                "connection",
                0,
            )
            .unwrap();
        assert!(state.apply(
            &json!({"method":"item/commandExecution/outputDelta","params":{
                "threadId":"chat","turnId":"turn","itemId":"observed","delta":"已观察但尚未落库"
            }}),
            1
        ));
        let mut incoming: Vec<_> = (0..7000)
            .rev()
            .filter(|index| *index != 1)
            .map(|index| {
                json!({
                    "id":format!("tool-{index}"),"type":"commandExecution","status":"inProgress",
                    "aggregatedOutput":"官方更正"
                })
            })
            .collect();
        incoming.push(json!({"id":"new","type":"agentMessage","text":"最终正文"}));
        let started = std::time::Instant::now();
        assert!(state.apply(
            &json!({"method":"turn/completed","params":{"threadId":"chat","turn":{
                "id":"turn","status":"completed","items":incoming
            }}}),
            2
        ));
        println!(
            "7000条完成通知构造及合并：{}微秒（隔离进程，不含网络或绘制）",
            started.elapsed().as_micros()
        );
        let turn = &state.turns[0];
        let items = turn["items"].as_array().unwrap();
        assert_eq!(items.len(), 7001);
        assert_eq!(items[0]["id"], "tool-6999");
        assert_eq!(items[0]["aggregatedOutput"], "官方更正");
        assert!(!items.iter().any(|item| item["id"] == "tool-1"));
        assert_eq!(items[6998]["id"], "tool-0");
        assert_eq!(items[6998]["status"], "failed");
        assert_eq!(items[6998]["aggregatedOutput"], "原输出");
        assert_eq!(items[6999]["id"], "new");
        assert_eq!(items[7000]["id"], "observed");
        assert_eq!(items[7000]["aggregatedOutput"], "已观察但尚未落库");
        assert_eq!(turn["status"], "completed");
        assert!(!state.apply(
            &json!({"method":"item/commandExecution/outputDelta","params":{
                "threadId":"chat","turnId":"turn","itemId":"observed","delta":"迟到"
            }}),
            3
        ));
    }

    #[test]
    fn text_projection_keeps_unicode_offsets_and_rebuilds_after_correction() {
        let mut state = LiveState::default();
        state
            .hydrate(
                &json!({"thread":{"id":"chat","status":"active","turns":[
                    {"id":"turn","status":"inProgress","items":[]}
                ]}}),
                "generation",
                0,
            )
            .unwrap();
        let delta = |text| {
            json!({"method":"item/agentMessage/delta","params":{
                "threadId":"chat","turnId":"turn","itemId":"answer","delta":text
            }})
        };
        assert!(state.apply(&delta("中🙂"), 1));
        assert!(!state.has_text_update());
        let mut snapshot = state.published_snapshot();
        assert!(state.apply(&delta(" e"), 2));
        assert!(!state.apply(&delta("重复"), 2));
        assert!(state.apply(&delta("\u{301}👨‍👩‍👦"), 3));
        assert!(state.has_text_update());
        let update = state.text_update(&mut snapshot);
        assert!(update.get("updates").is_none());
        assert_eq!(update["textAppends"][0]["offset"], 3);
        assert_eq!(update["textAppends"][0]["text"], " e\u{301}👨‍👩‍👦");
        assert_eq!(snapshot, state.snapshot());
        assert!(!state.has_text_update());

        assert!(state.apply(&delta("续"), 4));
        let next = state.text_update(&mut snapshot);
        assert_eq!(next["textAppends"][0]["offset"], 14);
        assert_eq!(snapshot, state.snapshot());

        assert!(state.apply(&delta("尾部"), 5));
        assert!(state.apply(&json!({"method":"item/completed","params":{
            "threadId":"chat","turnId":"turn","item":{"id":"answer","type":"agentMessage","text":"官方最终更正"}
        }}), 6));
        assert!(!state.has_text_update());
        snapshot = state.published_snapshot();
        assert_eq!(snapshot["turns"][0]["items"][0]["text"], "官方最终更正");
        assert!(!state.apply(&delta("迟到"), 7));
        assert_eq!(snapshot, state.snapshot());
    }

    #[test]
    fn delayed_start_keeps_observed_reasoning_summary_and_content() {
        let mut state = LiveState::default();
        state
            .hydrate(&json!({"thread":{"id":"chat","turns":[]}}), "generation", 0)
            .unwrap();
        assert!(state.apply(
            &json!({"method":"item/reasoning/summaryTextDelta","params":{
                "threadId":"chat","turnId":"turn","itemId":"reason","summaryIndex":1,"delta":"摘要"
            }}),
            1
        ));
        state.published_snapshot();
        assert!(state.apply(
            &json!({"method":"item/reasoning/textDelta","params":{
                "threadId":"chat","turnId":"turn","itemId":"reason","contentIndex":0,"delta":"内容"
            }}),
            2
        ));
        assert!(state.apply(
            &json!({"method":"item/started","params":{
                "threadId":"chat","turnId":"turn",
                "item":{"id":"reason","type":"reasoning","summary":[],"content":[]}
            }}),
            3
        ));
        let item = &state.turns[0]["items"][0];
        assert_eq!(item["summary"], json!(["", "摘要"]));
        assert_eq!(item["content"], json!(["内容"]));
    }

    #[test]
    fn mixed_updates_keep_first_delta_order_for_shared_item_ids_across_turns() {
        let mut state = LiveState::default();
        state
            .hydrate(&json!({"thread":{"id":"chat","turns":[]}}), "generation", 0)
            .unwrap();
        let delta = |turn, text| {
            json!({"method":"item/agentMessage/delta","params":{
                "threadId":"chat","turnId":turn,"itemId":"answer","delta":text
            }})
        };
        let output = json!({"method":"item/commandExecution/outputDelta","params":{
            "threadId":"chat","turnId":"first","itemId":"command","delta":"输出"
        }});
        assert!(state.apply(&delta("first", "中🙂"), 1));
        assert!(state.apply(&output, 2));
        assert!(state.apply(&delta("second", "B"), 3));
        let mut snapshot = state.published_snapshot();

        assert!(state.apply(&delta("second", "一"), 4));
        assert!(state.apply(&output, 5));
        assert!(state.apply(&delta("first", "尾"), 6));
        assert!(state.apply(&delta("second", "二"), 7));
        let update = state.text_update(&mut snapshot);
        assert_eq!(
            update["textAppends"],
            json!([
                {"turnId":"second","itemId":"answer","offset":1,"text":"一二"},
                {"turnId":"first","itemId":"answer","offset":3,"text":"尾"}
            ])
        );
        assert_eq!(update["updates"][0]["turnId"], "first");
        assert_eq!(update["updates"][0]["item"]["id"], "command");
        assert_eq!(snapshot, state.snapshot());
        assert!(!state.has_text_update());
    }

    #[test]
    fn pending_text_is_kept_when_status_or_approval_invalidates_projection() {
        let mut state = LiveState::default();
        state
            .hydrate(
                &json!({"thread":{"id":"chat","status":"active","turns":[]}}),
                "generation",
                0,
            )
            .unwrap();
        let delta = |id, text| {
            json!({"method":"item/agentMessage/delta","params":{
                "threadId":"chat","turnId":"turn","itemId":id,"delta":text
            }})
        };
        state.apply(&delta("first", "首片"), 1);
        state.published_snapshot();
        state.apply(&delta("first", "追加"), 2);
        state.apply(&delta("second", "新条目"), 3);
        assert!(!state.has_text_update());
        let mut baseline = state.published_snapshot();
        assert_eq!(baseline["turns"][0]["items"][0]["text"], "首片追加");
        state.apply(&delta("second", "🙂"), 4);
        let update = state.text_update(&mut baseline);
        assert_eq!(update["textAppends"][0]["offset"], 3);
        assert_eq!(baseline, state.snapshot());
        state.apply(&delta("first", "结尾"), 5);
        state.server_request(
            "generation",
            json!({"id":1,"method":"item/commandExecution/requestApproval",
            "params":{"threadId":"chat","turnId":"turn","itemId":"command"}}),
        );
        assert!(!state.has_text_update());
        baseline = state.published_snapshot();
        assert_eq!(baseline["turns"][0]["items"][0]["text"], "首片追加结尾");
        assert_eq!(state.requests.len(), 1);
    }

    #[test]
    fn tool_output_updates_only_its_shared_summary_and_keeps_raw_detail() {
        let mut state = LiveState::default();
        state.hydrate(&json!({"thread":{"id":"chat","turns":[{"id":"turn","status":"inProgress","items":[
            {"id":"command","type":"commandExecution","command":"fixture","status":"inProgress","aggregatedOutput":"起始"},
            {"id":"answer","type":"agentMessage","text":"正文"}
        ]}]}}), "generation", 0).unwrap();
        let mut snapshot = state.published_snapshot();
        for sequence in 1..=50 {
            assert!(state.apply(&json!({"method":"item/commandExecution/outputDelta","params":{"threadId":"chat","turnId":"turn","itemId":"command","delta":"更多输出"}}), sequence));
        }
        assert!(state.has_text_update());
        let update = state.text_update(&mut snapshot);
        assert_eq!(update["textAppends"], json!([]));
        assert_eq!(update["updates"].as_array().unwrap().len(), 1);
        assert_eq!(
            update["updates"][0]["item"]["detailVersion"],
            "live:generation:50"
        );
        assert!(update["updates"][0]["item"]
            .get("aggregatedOutput")
            .is_none());
        assert_eq!(
            snapshot["turns"][0]["items"][0]["aggregatedOutput"],
            format!("起始{}", "更多输出".repeat(50))
        );
        assert_eq!(snapshot, state.snapshot());
        assert!(!state.has_text_update());
        let cached_version = update["updates"][0]["item"]["detailVersion"].clone();
        state.hydrate(&json!({"thread":{"id":"chat","turns":[{"id":"turn","status":"inProgress","items":[
            {"id":"command","type":"commandExecution","command":"fixture","status":"inProgress","aggregatedOutput":"重连后的输出"}
        ]}]}}), "reconnected", 0).unwrap();
        snapshot = state.published_snapshot();
        assert!(state.apply(&json!({"method":"item/commandExecution/outputDelta","params":{"threadId":"chat","turnId":"turn","itemId":"command","delta":"继续输出"}}), 50));
        let reconnected = state.text_update(&mut snapshot);
        assert_ne!(
            reconnected["updates"][0]["item"]["detailVersion"], cached_version,
            "新连接复用序号时必须使旧详情缓存失效"
        );
        assert_eq!(
            snapshot["turns"][0]["items"][0]["aggregatedOutput"],
            "重连后的输出继续输出"
        );
        state.apply(&json!({"method":"item/completed","params":{"threadId":"chat","turnId":"turn","item":{"id":"command","type":"commandExecution","status":"failed","aggregatedOutput":"官方最终输出"}}}), 51);
        assert!(!state.has_text_update());
        assert_eq!(
            state.published_snapshot()["turns"][0]["items"][0]["aggregatedOutput"],
            "官方最终输出"
        );
    }
}
