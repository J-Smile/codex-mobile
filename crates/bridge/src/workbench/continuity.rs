use super::{conflict, dispatch::Phase, Attempt, Group, SourceUse};
use crate::{history::read_only, http::Bridge, BridgeError, Result};
use indexmap::IndexSet;
use rusqlite::{params, Connection, Row};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Deserialize)]
pub(super) enum ConfirmTakeover {
    #[serde(rename = "existing-worker")]
    ExistingWorker,
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(super) struct Step {
    kind: String,
    id: String,
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) struct StopEvidence {
    turn_limit: bool,
    latest: bool,
    completed_at: Option<i64>,
    last_completed: Option<Step>,
    pending: Option<Step>,
}

impl StopEvidence {
    pub(super) fn read(db: &Connection, thread: &str, turn: &str, row: &Row<'_>) -> Result<Self> {
        // 仅识别已核实的平台提示。原始错误可能含请求细节，不能复制到工作台。
        let error = row
            .get::<_, Option<String>>("error_json")?
            .and_then(|text| serde_json::from_str::<Value>(&text).ok());
        let turn_limit = row.get::<_, String>("status")? == "failed"
            && error
                .as_ref()
                .and_then(|error| error["message"].as_str())
                .is_some_and(|message| message.contains("当前会话已达 100 轮上限，请新开会话继续"));
        let mut evidence = Self {
            turn_limit,
            latest: row.get("latest")?,
            completed_at: row
                .get::<_, Option<i64>>("completed_at")?
                .filter(|t| *t > 0),
            last_completed: None,
            pending: None,
        };
        let mut steps = db.prepare(
            "SELECT item_type,item_id,
                 CASE WHEN item_id=json_extract(item_json,'$.id') AND item_type=json_extract(item_json,'$.type')
                      THEN json_extract(item_json,'$.status') END
             FROM thread_items
             WHERE thread_id=? AND turn_id=? AND item_type IN
                ('commandExecution','fileChange','mcpToolCall','dynamicToolCall','collabAgentToolCall')
             ORDER BY updated_at_ordinal DESC,rollout_ordinal DESC",
        )?;
        let mut rows = steps.query(params![thread, turn])?;
        while let Some(item) = rows.next()? {
            let slot = match item.get::<_, Option<String>>(2)?.as_deref() {
                Some("completed") => &mut evidence.last_completed,
                Some("failed" | "declined" | "cancelled" | "interrupted") => continue,
                _ => &mut evidence.pending,
            };
            if slot.is_none() {
                *slot = Some(Step {
                    kind: item.get(0)?,
                    id: item.get(1)?,
                });
            }
        }
        Ok(evidence)
    }

    pub(super) fn can_take_over(&self) -> bool {
        self.turn_limit && self.latest && self.pending.is_none() && self.completed_at.is_some()
    }
}

impl Bridge {
    // 只在用户核对这一版时查同项目近期目录。仅返回显式引用的可见对话编号，不保存候选关系。
    pub(super) fn takeover_candidates(
        &self,
        leader: &str,
        worker: &str,
        project: &str,
        stop: &StopEvidence,
    ) -> Result<Vec<String>> {
        let page = self.history.catalog(Some(project), "", None, 50)?;
        let ids: Vec<_> = page["threads"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|thread| thread["id"].as_str())
            .filter(|id| *id != worker && *id != leader)
            .collect();
        let db = read_only(&self.paths.codex_home.join("thread_history_1.sqlite"))?;
        let mut references = db.prepare(
            "SELECT DISTINCT t.thread_id FROM thread_turns t
             JOIN thread_items i ON i.thread_id=t.thread_id AND i.turn_id=t.turn_id
             JOIN json_each(i.item_json,'$.content') part
             WHERE t.thread_id IN (SELECT value FROM json_each(?1)) AND t.started_at>=?2
             AND i.item_type='userMessage' AND json_extract(i.item_json,'$.type')='userMessage'
             AND i.item_id=json_extract(i.item_json,'$.id')
             AND json_extract(part.value,'$.type') IN ('text','inputText')
             AND instr(json_extract(part.value,'$.text'),?3)>0",
        )?;
        let matches = references.query_map(
            params![
                serde_json::to_string(&ids)?,
                stop.completed_at,
                format!("codex://threads/{worker}")
            ],
            |row| row.get::<_, String>(0),
        )?;
        let mut candidates = Vec::new();
        for id in matches {
            let id = id?;
            if self
                .check_workbench_threads(&IndexSet::from([id.as_str()]))
                .is_ok()
            {
                candidates.push(id);
            }
        }
        Ok(candidates)
    }

    pub(super) async fn takeover_task(
        &self,
        group: &mut Group,
        task_id: &str,
        attempt_id: &str,
        target: String,
    ) -> Result<()> {
        if group.dispatches().any(|d| d.unconfirmed()) {
            return Err(BridgeError::invalid("派发回执尚未确认，请先核对原操作。"));
        }
        let original = group
            .tasks
            .iter()
            .find(|t| t.id == task_id)
            .and_then(|task| task.attempts.last())
            .filter(|a| {
                a.id == attempt_id
                    && a.thread_id != target
                    && a.decision.is_none()
                    && a.result.is_none()
            })
            .ok_or_else(conflict)?;
        let dispatch = original
            .dispatch
            .as_ref()
            .filter(|d| d.phase == Phase::Failed)
            .ok_or_else(conflict)?;
        let stop = dispatch
            .stop
            .as_ref()
            .filter(|s| s.can_take_over())
            .ok_or_else(|| {
                BridgeError::invalid("尚未核实末轮到限或仍有未决操作，请先核对原轮次。")
            })?;
        let worker = original.thread_id.clone();
        let turn = dispatch.turn_id.as_deref().ok_or_else(conflict)?;
        let (receipt, _) =
            dispatch.receipt(&self.workbench_delivery()?.operations, &group.id, &worker)?;
        if receipt != Phase::Accepted {
            return Err(BridgeError::invalid("原派发回执无法确认，请按原编号核对。"));
        }
        let previous = self.idle_worker(group, &worker).await?;
        let candidate = self.idle_worker(group, &target).await?;
        let last = previous["turns"].as_array().and_then(|turns| turns.last());
        if !last.is_some_and(|row| row["id"] == turn && row["status"] == "failed") {
            return Err(BridgeError::invalid(
                "原对话末轮已变化，请回到任务重新核对。",
            ));
        }
        if !candidate["turns"]
            .as_array()
            .and_then(|turns| turns.last())
            .is_some_and(|row| {
                row["id"].as_str().is_some_and(|id| !id.is_empty()) && row["status"] == "completed"
            })
        {
            return Err(BridgeError::invalid(
                "接手对话没有可核实的已完成轮次，请先查看对话。",
            ));
        }
        if self.worker_project(group, &[&worker, &target]).await? != dispatch.project_id {
            return Err(BridgeError::new(403, "项目与原派发记录不一致。"));
        }
        let operations = read_only(&self.paths.data_home.join("operations.sqlite"))?;
        let mut unresolved = operations.prepare(
            "SELECT 1 FROM operations WHERE closed=0 AND phase IN ('dispatching','unknown')
             AND (target=?1 OR target='delete:'||?1 OR target LIKE 'reply:'||?1||':%'
                  OR target LIKE 'continue:'||?1||':%')",
        )?;
        if unresolved.exists([&worker])? || unresolved.exists([&target])? {
            return Err(BridgeError::invalid(
                "原对话或接手对话有未决操作，请先按原编号核对。",
            ));
        }
        Group::verify_sources(
            &group.sources,
            self,
            &original.source_ids,
            SourceUse::Dispatch,
        )?;
        // 保存前按原派发输入再读同一轮。核对时绝不调用发送或新建入口。
        let expected = stop.clone();
        self.collect_task(group, task_id, attempt_id)?;
        let task = Group::task(&mut group.tasks, task_id)?;
        let latest = task.attempts.last().ok_or_else(conflict)?;
        if latest.dispatch.as_ref().and_then(|d| d.stop.as_ref()) != Some(&expected) {
            return Err(BridgeError::invalid(
                "原轮次证据已变化，请重新核对后再接手。",
            ));
        }
        task.attempts.push(Attempt::linked(
            target,
            latest.source_ids.clone(),
            Some(attempt_id.to_owned()),
        ));
        Ok(())
    }
}
