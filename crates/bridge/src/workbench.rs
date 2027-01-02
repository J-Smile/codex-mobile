use crate::{http::Bridge, BridgeError, Result};
use indexmap::IndexSet;
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::HashSet, path::Path};
use uuid::Uuid;

mod continuity;
mod dispatch;
use continuity::ConfirmTakeover;
use dispatch::{ConfirmDispatch, Dispatch};

const DATABASE: &str = "workbench.sqlite";

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Action {
    Create {},
    SetEnabled {
        enabled: bool,
    },
    AddSource {
        turn_id: String,
        item_id: String,
        supersedes: Option<String>,
    },
    AddTask {
        title: String,
        scope: String,
        acceptance: String,
    },
    Link {
        task_id: String,
        target_thread_id: String,
        source_ids: Vec<String>,
    },
    Dispatch {
        task_id: String,
        attempt_id: String,
        confirm: ConfirmDispatch,
        expected_project_id: Option<String>,
    },
    Collect {
        task_id: String,
        attempt_id: String,
    },
    Takeover {
        task_id: String,
        attempt_id: String,
        target_thread_id: String,
        confirm: ConfirmTakeover,
    },
    Deliver {
        task_id: String,
        attempt_id: String,
        result: String,
        evidence: String,
        unverified: String,
    },
    Review {
        task_id: String,
        attempt_id: String,
        decision: Decision,
        feedback: String,
    },
    Handoff {
        target_thread_id: String,
        source_ids: Vec<String>,
    },
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Group {
    id: String,
    thread_id: String,
    enabled: bool,
    revision: u64,
    #[serde(skip_deserializing, skip_serializing_if = "std::ops::Not::not")]
    supports_takeover: bool,
    sources: Vec<Source>,
    tasks: Vec<Task>,
    handoffs: Vec<Handoff>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Source {
    id: String,
    thread_id: String,
    turn_id: String,
    item_id: String,
    text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    supersedes: Option<String>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum SourceUse {
    Record,
    Dispatch,
    Handoff,
}

#[derive(Serialize, Deserialize)]
struct Task {
    id: String,
    title: String,
    scope: String,
    acceptance: String,
    attempts: Vec<Attempt>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Attempt {
    id: String,
    thread_id: String,
    source_ids: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    continued_from: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    dispatch: Option<Dispatch>,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    evidence: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    unverified: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    decision: Option<Decision>,
    #[serde(skip_serializing_if = "Option::is_none")]
    feedback: Option<String>,
}

impl Attempt {
    fn linked(thread_id: String, source_ids: Vec<String>, continued_from: Option<String>) -> Self {
        Self {
            id: Uuid::new_v4().to_string(),
            thread_id,
            source_ids,
            continued_from,
            dispatch: None,
            result: None,
            evidence: None,
            unverified: None,
            decision: None,
            feedback: None,
        }
    }
}

#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum Decision {
    Accept,
    Return,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Handoff {
    from: String,
    to: String,
    source_ids: Vec<String>,
}

fn conflict() -> BridgeError {
    BridgeError::new(409, "工作台记录或主对话已变更，请刷新后核对。")
}

fn format_version(db: &Connection) -> Result<i64> {
    Ok(db.pragma_query_value(None, "user_version", |row| row.get(0))?)
}

fn load(path: &Path, thread: &str) -> Result<Option<Group>> {
    if !path.try_exists()? {
        return Ok(None);
    }
    let db = crate::history::read_only(path)?;
    if !matches!(format_version(&db)?, 1..=3) {
        return Err(BridgeError::unavailable("工作台数据版本暂不支持。"));
    }
    let data: Option<String> = db
        .query_row(
            "SELECT data FROM workbenches w JOIN leaders l ON l.group_id=w.id WHERE l.thread_id=?",
            [thread],
            |row| row.get(0),
        )
        .optional()?;
    Ok(data.map(|value| serde_json::from_str(&value)).transpose()?)
}

fn save(
    path: &Path,
    thread: &str,
    revision: u64,
    group: &Group,
    takeover_target: Option<&str>,
) -> Result<()> {
    let data = serde_json::to_string(group)?;
    let mut db = if revision == 0 {
        Connection::open(path)?
    } else {
        Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?
    };
    // 核对桌面和历史期间不持有写锁。提交时再次比较主对话和版本，整组原子写入。
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    match format_version(&tx)? {
        0 if revision == 0 => tx.execute_batch(
            "CREATE TABLE workbenches(id TEXT PRIMARY KEY NOT NULL, data TEXT NOT NULL);
             CREATE TABLE leaders(thread_id TEXT PRIMARY KEY NOT NULL,
                                  group_id TEXT NOT NULL REFERENCES workbenches(id));
             PRAGMA user_version=1;",
        )?,
        // 旧版重写整组 JSON 会丢掉接手标记，使已接手的任务重新出现派发入口。
        1 | 2
            if group
                .tasks
                .iter()
                .flat_map(|task| &task.attempts)
                .any(|a| a.continued_from.is_some()) =>
        {
            tx.execute_batch("PRAGMA user_version=3;")?
        }
        // 有派发记录后阻止旧版重写整组 JSON 时丢失防重依据。
        1 if group.dispatches().next().is_some() => tx.execute_batch("PRAGMA user_version=2;")?,
        1..=3 => {}
        _ => return Err(BridgeError::unavailable("工作台数据版本暂不支持。")),
    }
    if revision == 0 {
        tx.execute(
            "INSERT INTO workbenches(id,data) VALUES (?,?)",
            params![group.id, data],
        )?;
    } else {
        let updated = tx.execute(
            "UPDATE workbenches SET data=? WHERE id=?
             AND json_extract(data,'$.threadId')=? AND json_extract(data,'$.revision')=?",
            params![data, group.id, thread, revision],
        )?;
        if updated != 1 {
            return Err(conflict());
        }
    }
    if let Some(target) = takeover_target {
        // 新版本已经计入本次事务。只允许这一项未决任务占用接手对话，含其他工作台。
        let occupied: bool = tx.query_row(
            "SELECT count(*) > 1 FROM workbenches w, json_each(w.data,'$.tasks') task
             WHERE json_extract(task.value,'$.attempts[#-1].threadId')=?1
               AND json_extract(task.value,'$.attempts[#-1].decision') IS NULL",
            [target],
            |row| row.get(0),
        )?;
        if occupied {
            return Err(BridgeError::invalid(
                "此对话已关联未决任务，请先核对现有执行者。",
            ));
        }
    }
    if revision == 0 || group.thread_id != thread {
        // 旧主仅保留查回当前组的入口，不能重新建组，换主目标冲突则整笔回滚。
        let inserted = tx.execute(
            "INSERT INTO leaders(thread_id,group_id) VALUES (?,?) ON CONFLICT(thread_id) DO NOTHING",
            params![group.thread_id, group.id],
        )?;
        if inserted != 1 {
            return Err(conflict());
        }
    }
    tx.commit()?;
    Ok(())
}

impl Group {
    fn threads(&self) -> IndexSet<&str> {
        let mut ids = IndexSet::from([self.thread_id.as_str()]);
        ids.extend(self.handoffs.iter().map(|h| h.from.as_str()));
        ids.extend(self.tasks.iter().flat_map(|task| {
            task.attempts
                .iter()
                .map(|attempt| attempt.thread_id.as_str())
        }));
        ids
    }

    fn task<'a>(tasks: &'a mut [Task], id: &str) -> Result<&'a mut Task> {
        tasks
            .iter_mut()
            .find(|task| task.id == id)
            .ok_or_else(|| BridgeError::invalid("找不到本组工作项。"))
    }

    fn attempt<'a>(tasks: &'a mut [Task], task: &str, id: &str) -> Result<&'a mut Attempt> {
        Self::task(tasks, task)?
            .attempts
            .last_mut()
            .filter(|attempt| attempt.id == id)
            .ok_or_else(conflict)
    }

    fn verify_sources(
        sources: &[Source],
        app: &Bridge,
        ids: &[String],
        usage: SourceUse,
    ) -> Result<()> {
        let selected: HashSet<_> = ids.iter().map(String::as_str).collect();
        if ids.is_empty()
            || selected.len() != ids.len()
            || (usage == SourceUse::Handoff && ids.len() != sources.len())
        {
            return Err(BridgeError::invalid("请核对必读来源，不能缺漏或重复。"));
        }
        let mut verified = 0;
        for (index, source) in sources.iter().enumerate() {
            if !selected.contains(source.id.as_str()) {
                if source
                    .supersedes
                    .as_deref()
                    .is_some_and(|id| selected.contains(id))
                {
                    return Err(BridgeError::invalid(
                        "所选来源已有修订，请一并核对最新版本。",
                    ));
                }
                continue;
            }
            let number = index + 1;
            let text = app
                .source_text(&source.thread_id, &source.turn_id, &source.item_id, usage)
                .map_err(|mut error| {
                    error.message = format!("第 {number} 条来源核对失败。{}", error.message);
                    error
                })?;
            if text != source.text {
                return Err(BridgeError::invalid(format!(
                    "第 {number} 条来源原文已改变，请回到原对话核对。"
                )));
            }
            verified += 1;
        }
        if verified != selected.len() {
            return Err(BridgeError::invalid("找不到本组来源。"));
        }
        Ok(())
    }

    async fn apply(&mut self, action: Action, app: &Bridge) -> Result<()> {
        match action {
            Action::Create {} => {}
            Action::SetEnabled { enabled } => {
                if self.enabled == enabled {
                    return Err(conflict());
                }
                self.enabled = enabled;
            }
            Action::AddSource {
                turn_id,
                item_id,
                supersedes,
            } => {
                if self.sources.iter().any(|s| {
                    s.thread_id == self.thread_id && s.turn_id == turn_id && s.item_id == item_id
                }) {
                    return Err(BridgeError::invalid("这条原文已登记。"));
                }
                if let Some(previous) = &supersedes {
                    if !self.sources.iter().any(|s| s.id == *previous)
                        || self
                            .sources
                            .iter()
                            .any(|s| s.supersedes.as_ref() == Some(previous))
                    {
                        return Err(BridgeError::invalid("请从本组现行来源追加修订。"));
                    }
                }
                let text =
                    app.source_text(&self.thread_id, &turn_id, &item_id, SourceUse::Record)?;
                self.sources.push(Source {
                    id: Uuid::new_v4().to_string(),
                    thread_id: self.thread_id.clone(),
                    turn_id,
                    item_id,
                    text,
                    supersedes,
                });
            }
            Action::AddTask {
                title,
                scope,
                acceptance,
            } => {
                if [&title, &scope, &acceptance]
                    .iter()
                    .any(|s| s.trim().is_empty())
                {
                    return Err(BridgeError::invalid("请填写工作项标题、范围和验收条件。"));
                }
                self.tasks.push(Task {
                    id: Uuid::new_v4().to_string(),
                    title,
                    scope,
                    acceptance,
                    attempts: vec![],
                });
            }
            Action::Link {
                task_id,
                target_thread_id,
                source_ids,
            } => {
                Self::verify_sources(&self.sources, app, &source_ids, SourceUse::Record)?;
                let task = Self::task(&mut self.tasks, &task_id)?;
                if task
                    .attempts
                    .last()
                    .is_some_and(|a| a.decision != Some(Decision::Return))
                {
                    return Err(BridgeError::invalid(
                        "此工作项已有执行记录，退回后才能重新关联。",
                    ));
                }
                task.attempts
                    .push(Attempt::linked(target_thread_id, source_ids, None));
            }
            Action::Dispatch {
                task_id,
                attempt_id,
                confirm: ConfirmDispatch::SendTask,
                expected_project_id,
            } => {
                app.dispatch_task(self, &task_id, &attempt_id, expected_project_id.as_deref())
                    .await?
            }
            Action::Collect {
                task_id,
                attempt_id,
            } => app.collect_task(self, &task_id, &attempt_id)?,
            Action::Takeover {
                task_id,
                attempt_id,
                target_thread_id,
                confirm: ConfirmTakeover::ExistingWorker,
            } => {
                app.takeover_task(self, &task_id, &attempt_id, target_thread_id)
                    .await?
            }
            Action::Deliver {
                task_id,
                attempt_id,
                result,
                evidence,
                unverified,
            } => {
                let attempt = Self::attempt(&mut self.tasks, &task_id, &attempt_id)?;
                if attempt.result.is_some() || attempt.dispatch.is_some() {
                    return Err(conflict());
                }
                if result.trim().is_empty() || evidence.trim().is_empty() {
                    return Err(BridgeError::invalid("请填写交付结果和验证依据。"));
                }
                attempt.result = Some(result);
                attempt.evidence = Some(evidence);
                attempt.unverified = Some(unverified);
            }
            Action::Review {
                task_id,
                attempt_id,
                decision,
                feedback,
            } => {
                let attempt = Self::attempt(&mut self.tasks, &task_id, &attempt_id)?;
                let return_failed = decision == Decision::Return
                    && attempt.dispatch.as_ref().is_some_and(Dispatch::failed);
                if (attempt.result.is_none() && !return_failed) || attempt.decision.is_some() {
                    return Err(conflict());
                }
                if decision == Decision::Return && feedback.trim().is_empty() {
                    return Err(BridgeError::invalid("请填写退回意见。"));
                }
                if decision == Decision::Accept {
                    Self::verify_sources(
                        &self.sources,
                        app,
                        &attempt.source_ids,
                        SourceUse::Record,
                    )?;
                }
                attempt.decision = Some(decision);
                attempt.feedback = Some(feedback);
            }
            Action::Handoff {
                target_thread_id,
                source_ids,
            } => {
                if self.dispatches().any(Dispatch::unconfirmed) {
                    return Err(BridgeError::invalid("派发回执尚未确认，请先核对后再换主。"));
                }
                if self.busy_worker(&target_thread_id) {
                    return Err(BridgeError::invalid(
                        "执行对话尚有在途派发，暂时不能接任主控。",
                    ));
                }
                Self::verify_sources(&self.sources, app, &source_ids, SourceUse::Handoff)?;
                self.handoffs.push(Handoff {
                    from: self.thread_id.clone(),
                    to: target_thread_id.clone(),
                    source_ids,
                });
                self.thread_id = target_thread_id;
            }
        }
        Ok(())
    }
}

impl Bridge {
    fn source_text(&self, thread: &str, turn: &str, id: &str, usage: SourceUse) -> Result<String> {
        let item = self
            .history
            .user_message(thread, turn, id)?
            .filter(|item| item["id"] == id && item["type"] == "userMessage")
            .ok_or_else(|| {
                BridgeError::invalid("无法在指定轮次核实用户原文，请检查已保存的历史。")
            })?;
        let content = item["content"]
            .as_array()
            .ok_or_else(|| BridgeError::invalid("未找到用户文字。"))?;
        let mut parts = Vec::new();
        for part in content {
            match part["type"].as_str() {
                Some("text" | "inputText") => parts.push(
                    part["text"]
                        .as_str()
                        .ok_or_else(|| BridgeError::invalid("用户原文不完整。"))?,
                ),
                Some("localImage" | "image") if usage == SourceUse::Dispatch => {
                    return Err(BridgeError::invalid(
                        "手动派发仅支持完整文字依据，不能省略来源附件。",
                    ));
                }
                Some("localImage")
                    if part["path"]
                        .as_str()
                        .is_some_and(|p| Path::new(p).is_absolute()) => {}
                Some("image")
                    if part["url"]
                        .as_str()
                        .is_some_and(|s| s.starts_with("data:image/")) => {}
                _ => return Err(BridgeError::invalid("来源包含暂时无法核对的附件或内容。")),
            }
        }
        if crate::images::attachment_paths(&item, &self.paths.data_home.join("images"))
            .iter()
            .any(|path| !Path::new(path).is_file())
        {
            return Err(BridgeError::invalid("来源附件不可用，请先在原对话核对。"));
        }
        let text = parts.join("\n");
        if text.trim().is_empty() {
            return Err(BridgeError::invalid("请选择包含文字的用户消息。"));
        }
        Ok(text)
    }

    fn check_workbench_threads(&self, ids: &IndexSet<&str>) -> Result<()> {
        let state = self.history.state()?;
        let mut visible = state.prepare(
            "SELECT 1 FROM threads WHERE id=? AND archived=0 AND source IN ('vscode','cli')
             AND (thread_source IN ('user','agent_created_thread') OR thread_source IS NULL)
             AND attached_thread_parent_id IS NULL",
        )?;
        for id in ids {
            if Uuid::parse_str(id).is_err() || !visible.exists([*id])? {
                return Err(BridgeError::new(403, "请选择本机可见的独立 Codex 对话。"));
            }
        }
        Ok(())
    }

    pub(crate) fn workbench_summaries(&self) -> Result<Vec<Value>> {
        let path = self.paths.data_home.join(DATABASE);
        if !path.try_exists()? {
            return Ok(Vec::new());
        }
        let db = crate::history::read_only(&path)?;
        if !matches!(format_version(&db)?, 1..=3) {
            return Err(BridgeError::unavailable("工作台数据版本暂不支持。"));
        }
        let mut statement = db.prepare(
            "SELECT data FROM workbenches WHERE json_extract(data,'$.enabled')=1 ORDER BY rowid DESC",
        )?;
        let mut rows = statement.query([])?;
        let mut summaries = Vec::new();
        while let Some(row) = rows.next()? {
            let group: Group = serde_json::from_str(&row.get::<_, String>(0)?)?;
            // 与打开整组使用同一可见性规则。任一关联已不可见就不返回该组的标题和路径。
            if let Err(error) = self.check_workbench_threads(&group.threads()) {
                if error.status == 403 {
                    continue;
                }
                return Err(error);
            }
            let thread = self.history.metadata(&group.thread_id, false)?;
            let tasks: Vec<_> = group
                .tasks
                .iter()
                .map(|task| {
                    let latest = task.attempts.last();
                    let status = match latest {
                        None => "unassigned",
                        Some(attempt) => match attempt.decision {
                            Some(Decision::Accept) => "accepted",
                            Some(Decision::Return) => "returned",
                            None if attempt.result.is_some() => "review",
                            None => "linked",
                        },
                    };
                    let mut summary =
                        serde_json::json!({"id":task.id,"title":task.title,"status":status});
                    if status == "linked" {
                        if let Some(dispatch) = latest.and_then(|a| a.dispatch.as_ref()) {
                            summary["dispatchPhase"] = serde_json::json!(dispatch.phase);
                        } else if latest.is_some_and(|a| a.continued_from.is_some()) {
                            summary["continued"] = Value::Bool(true);
                        }
                    } else if status == "review" && latest.is_some_and(|a| a.dispatch.is_some()) {
                        summary["collected"] = Value::Bool(true);
                    }
                    summary
                })
                .collect();
            summaries.push(serde_json::json!({
                "threadId":group.thread_id, "revision":group.revision,
                "title":thread["title"].as_str().unwrap_or_default(), "cwd":thread["cwd"], "tasks":tasks
            }));
        }
        Ok(summaries)
    }

    pub(crate) fn workbench_group(&self, thread: &str) -> Result<Option<Group>> {
        let mut group = load(&self.paths.data_home.join(DATABASE), thread)?;
        if let Some(group) = &mut group {
            self.check_workbench_threads(&group.threads())?;
            group.supports_takeover = true;
        }
        Ok(group)
    }

    pub(crate) async fn change_workbench(&self, input: Value) -> Result<Group> {
        let Value::Object(mut fields) = input else {
            return Err(BridgeError::invalid("工作台请求格式无效。"));
        };
        let Some(Value::String(thread)) = fields.shift_remove("threadId") else {
            return Err(BridgeError::invalid("请选择主对话。"));
        };
        let revision = fields
            .shift_remove("revision")
            .and_then(|value| value.as_u64())
            .ok_or_else(|| BridgeError::invalid("请提供工作台版本。"))?;
        let action: Action = serde_json::from_value(Value::Object(fields))
            .map_err(|_| BridgeError::invalid("工作台操作或字段无效。"))?;
        let path = self.paths.data_home.join(DATABASE);
        let mut group = if matches!(action, Action::Create {}) {
            if revision != 0 {
                return Err(conflict());
            }
            Group {
                id: Uuid::new_v4().to_string(),
                thread_id: thread.clone(),
                enabled: true,
                revision: 0,
                supports_takeover: false,
                sources: vec![],
                tasks: vec![],
                handoffs: vec![],
            }
        } else {
            load(&path, &thread)?
                .filter(|group| group.thread_id == thread && group.revision == revision)
                .ok_or_else(conflict)?
        };
        if !group.enabled && !matches!(action, Action::SetEnabled { enabled: true }) {
            return Err(BridgeError::new(409, "工作台已停用，请先重新启用。"));
        }
        let mut ids = group.threads();
        if let Action::Link {
            target_thread_id, ..
        }
        | Action::Takeover {
            target_thread_id, ..
        }
        | Action::Handoff {
            target_thread_id, ..
        } = &action
        {
            if *target_thread_id == thread {
                return Err(BridgeError::invalid("请选择主对话以外的独立对话。"));
            }
            ids.insert(target_thread_id);
        }
        self.check_workbench_threads(&ids)?;
        for id in ids {
            self.desktop.authorize(id).await?;
        }
        let (collect, takeover_target) = match &action {
            Action::Collect { task_id, .. } => (Some(task_id.clone()), None),
            Action::Takeover {
                target_thread_id, ..
            } => (None, Some(target_thread_id.clone())),
            _ => (None, None),
        };
        group.apply(action, self).await?;
        let revision = group.revision;
        group.revision += 1;
        save(&path, &thread, revision, &group, takeover_target.as_deref())?;
        group.supports_takeover = true;
        // 引用仅作本次核对的线索，不随工作台保存，也不在普通读取时搜索历史。
        if let Some(Attempt {
            thread_id,
            dispatch: Some(dispatch),
            ..
        }) = collect
            .and_then(|id| group.tasks.iter_mut().find(|task| task.id == id))
            .and_then(|task| task.attempts.last_mut())
        {
            if let Some(stop) = dispatch.stop.as_ref().filter(|s| s.can_take_over()) {
                dispatch.candidates = self
                    .takeover_candidates(&thread, thread_id, &dispatch.project_id, stop)
                    .ok();
            }
        }
        Ok(group)
    }
}
