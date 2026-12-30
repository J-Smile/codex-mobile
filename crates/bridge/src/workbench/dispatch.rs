use super::{conflict, save, Attempt, Group, Source, SourceUse, Task, DATABASE};
use crate::{
    delivery::Delivery,
    history::read_only,
    http::Bridge,
    images::Images,
    operations::Operations,
    submissions::{Submissions, MESSAGE},
    BridgeError, Result,
};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio_util::{sync::CancellationToken, task::TaskTracker};
use uuid::Uuid;

#[derive(Deserialize)]
pub(super) enum ConfirmDispatch {
    #[serde(rename = "send-task")]
    SendTask,
}

#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub(super) enum Phase {
    Unknown,
    NotDispatched,
    Accepted,
    Queued,
    Running,
    Completed,
    Failed,
    Interrupted,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Dispatch {
    request_id: String,
    leader_thread_id: String,
    project_id: String,
    pub(super) phase: Phase,
    #[serde(skip_serializing_if = "Option::is_none")]
    turn_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    item_id: Option<String>,
}

impl Dispatch {
    pub(super) fn unconfirmed(&self) -> bool {
        self.phase == Phase::Unknown
    }

    pub(super) fn failed(&self) -> bool {
        matches!(
            self.phase,
            Phase::NotDispatched | Phase::Failed | Phase::Interrupted
        )
    }

    fn pending(&self) -> bool {
        !self.failed() && self.phase != Phase::Completed
    }

    fn receipt(&mut self, operations: &Operations, owner: &str, target: &str) -> Result<()> {
        let records = operations.lookup(owner, std::slice::from_ref(&self.request_id))?;
        let row = &records[0];
        if row["phase"] == "missing" {
            return Ok(());
        }
        if row["kind"] != MESSAGE.name || row["target"] != target {
            return Err(conflict());
        }
        if row["phase"] == "not-dispatched" {
            self.phase = Phase::NotDispatched;
        }
        if row["phase"] != "accepted" {
            return Ok(());
        }
        let receipt = &row["receipt"];
        let turn = receipt["turnId"].as_str().filter(|id| !id.is_empty());
        if receipt["accepted"] != true
            || (!receipt["threadId"].is_null() && receipt["threadId"] != target)
            || (!receipt["messageId"].is_null() && receipt["messageId"] != self.request_id)
            || (turn.is_none() && receipt["messageId"] != self.request_id)
        {
            return Err(BridgeError::unavailable("派发回执不匹配，请核对原操作。"));
        }
        self.turn_id = turn.map(str::to_owned);
        self.phase = if receipt["status"] == "queued" {
            Phase::Queued
        } else {
            Phase::Accepted
        };
        Ok(())
    }
}

impl Group {
    pub(super) fn dispatches(&self) -> impl Iterator<Item = &Dispatch> {
        self.tasks
            .iter()
            .flat_map(|task| &task.attempts)
            .filter_map(|a| a.dispatch.as_ref())
    }

    pub(super) fn busy_worker(&self, thread: &str) -> bool {
        self.tasks
            .iter()
            .flat_map(|task| &task.attempts)
            .any(|attempt| {
                attempt.thread_id == thread
                    && attempt.dispatch.as_ref().is_some_and(Dispatch::pending)
            })
    }
}

impl Task {
    // 仅从已保存的这一版重建。换主、追加来源或创建下一版都不改变原派发正文。
    fn prompt(&self, attempt: &Attempt, sources: &[Source], request_id: &str) -> String {
        let mut prompt = format!(
            "协作工作台派发 {request_id}\n任务：{}\n范围：{}\n验收条件：{}",
            self.title, self.scope, self.acceptance,
        );
        for source in sources
            .iter()
            .filter(|s| attempt.source_ids.contains(&s.id))
        {
            let label = if source.supersedes.is_some() {
                "修订后的用户原文"
            } else {
                "用户原文"
            };
            prompt.push_str(&format!(
                "\n\n{label}（{} / {} / {}）\n{}",
                source.thread_id, source.turn_id, source.item_id, source.text,
            ));
        }
        prompt.push_str("\n\n请在本对话交付结果，明确列出验证依据和未验证项。");
        prompt
    }
}

impl Bridge {
    // 普通消息账本由 HTTP 服务独占。工作台沿用相同的账本和投递逻辑，以组为操作所有者。
    fn workbench_operations(&self) -> Result<Operations> {
        Operations::open(&self.paths.data_home.join("workbench-operations"))
    }

    pub(super) async fn dispatch_task(
        &self,
        group: &mut Group,
        task_id: &str,
        attempt_id: &str,
    ) -> Result<()> {
        self.session.require("send")?;
        let task = Group::task(&mut group.tasks, task_id)?;
        let attempt = task
            .attempts
            .last()
            .filter(|a| a.id == attempt_id)
            .ok_or_else(conflict)?;
        if attempt.result.is_some() || attempt.decision.is_some() || attempt.dispatch.is_some() {
            return Err(conflict());
        }
        Group::verify_sources(
            &group.sources,
            self,
            &attempt.source_ids,
            SourceUse::Dispatch,
        )?;
        let request_id = Uuid::new_v4().to_string();
        let prompt = task.prompt(attempt, &group.sources, &request_id);
        let target = attempt.thread_id.clone();
        let path = self.paths.data_home.join(DATABASE);
        if group.busy_worker(&target)
            || read_only(&path)?
                .prepare("SELECT 1 FROM leaders WHERE thread_id=?")?
                .exists([&target])?
        {
            return Err(BridgeError::invalid(
                "请使用未担任主控、没有在途派发的独立执行对话。",
            ));
        }
        // 新建首轮的回执归普通聊天账本，工作台不能跳过首次确认。
        if read_only(&self.paths.data_home.join("operations.sqlite"))?.prepare(
            "SELECT 1 FROM operations WHERE kind='create' AND phase='accepted'
             AND json_extract(receipt,'$.threadId')=? AND json_extract(receipt,'$.firstTurnAccepted')=0",
        )?.exists([&target])? {
            return Err(BridgeError::unavailable("执行对话首轮尚未确认，请等待桌面同步。"));
        }
        let snapshot = self.desktop.snapshot(&target).await?;
        let status = &snapshot["thread"]["status"];
        if (status != "idle" && status["type"] != "idle")
            || snapshot["thread"]["archived"] == true
            || snapshot["turns"]
                .as_array()
                .is_some_and(|turns| turns.iter().any(|turn| turn["status"] == "inProgress"))
            || snapshot["interactions"]
                .as_array()
                .is_some_and(|rows| !rows.is_empty())
            || !self.desktop.queue(&target).await?["messages"]
                .as_array()
                .is_some_and(Vec::is_empty)
        {
            return Err(BridgeError::invalid(
                "执行对话尚未空闲，请先核对当前任务和队列。",
            ));
        }
        // 快照和队列会重读单聊，读回的元数据可能不含项目。最后从官方目录补齐归属。
        self.desktop
            .hydrate_project_assignment(&group.thread_id)
            .await?;
        let project = self.desktop.project_assignment(&group.thread_id).await;
        let project_id = project
            .as_ref()
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .ok_or_else(|| BridgeError::new(403, "官方桌面未确认主对话的项目。"))?;
        self.desktop.hydrate_project_assignment(&target).await?;
        if self.desktop.project_assignment(&target).await.as_ref() != project.as_ref() {
            return Err(BridgeError::new(403, "只能向同一官方项目的执行对话派发。"));
        }
        let delivery = Delivery::new(
            self.workbench_operations()?,
            self.session.clone(),
            TaskTracker::new(),
            CancellationToken::new(),
        );
        let submissions = Submissions::new(
            delivery.clone(),
            self.session.clone(),
            self.desktop.clone(),
            Images {
                directory: self.paths.data_home.join("images"),
            },
        );

        // 派发前抢占组版本。断线、进程退出或回执写回冲突时只允许按原编号核对。
        Group::attempt(&mut group.tasks, task_id, attempt_id)?.dispatch = Some(Dispatch {
            request_id: request_id.clone(),
            leader_thread_id: group.thread_id.clone(),
            project_id: project_id.to_owned(),
            phase: Phase::Unknown,
            turn_id: None,
            item_id: None,
        });
        group.revision += 1;
        save(&path, &group.thread_id, group.revision - 1, group)?;
        let result = submissions
            .send(
                group.id.clone(),
                &target,
                json!({"requestId":request_id,"prompt":prompt,"mode":"now"}),
            )
            .await;
        let dispatch = Group::attempt(&mut group.tasks, task_id, attempt_id)?
            .dispatch
            .as_mut()
            .unwrap();
        dispatch.receipt(&delivery.operations, &group.id, &target)?;
        if dispatch.unconfirmed() && result.is_err_and(|err| err.before_send) {
            dispatch.phase = Phase::NotDispatched;
        }
        Ok(())
    }

    pub(super) fn collect_task(
        &self,
        group: &mut Group,
        task_id: &str,
        attempt_id: &str,
    ) -> Result<()> {
        let task = Group::task(&mut group.tasks, task_id)?;
        let attempt = task
            .attempts
            .iter()
            .find(|a| a.id == attempt_id)
            .ok_or_else(conflict)?;
        let dispatch = attempt.dispatch.as_ref().ok_or_else(conflict)?;
        if attempt.decision.is_some() || attempt.result.is_some() || dispatch.failed() {
            return Err(conflict());
        }
        let prompt = task.prompt(attempt, &group.sources, &dispatch.request_id);
        let attempt = Group::attempt(&mut group.tasks, task_id, attempt_id)?;
        let dispatch = attempt.dispatch.as_mut().unwrap();
        if dispatch.unconfirmed() {
            dispatch.receipt(&self.workbench_operations()?, &group.id, &attempt.thread_id)?;
            if dispatch.unconfirmed() || dispatch.failed() {
                return Ok(());
            }
        }
        // 原生回执只有消息号。用带派发号的完整用户输入定位唯一轮次，不能取最新一轮。
        let db = read_only(&self.paths.codex_home.join("thread_history_1.sqlite"))?;
        let mut turns = db.prepare(
            "SELECT t.turn_id,t.status FROM thread_items i JOIN thread_turns t
             ON i.thread_id=t.thread_id AND i.turn_id=t.turn_id
             WHERE i.thread_id=? AND i.item_type='userMessage' AND (?2 IS NULL OR i.turn_id=?2)
             AND i.item_id=json_extract(i.item_json,'$.id') AND json_extract(i.item_json,'$.type')='userMessage'
             AND json_array_length(i.item_json,'$.content')=1
             AND json_extract(i.item_json,'$.content[0].type') IN ('text','inputText')
             AND json_extract(i.item_json,'$.content[0].text')=?3 LIMIT 2",
        )?;
        let mut matches = turns.query(params![attempt.thread_id, dispatch.turn_id, prompt])?;
        let Some(row) = matches.next()? else {
            return Ok(());
        };
        let turn: String = row.get(0)?;
        let status: String = row.get(1)?;
        if turn.is_empty() || matches.next()?.is_some() {
            return Err(BridgeError::invalid(
                "无法唯一确认执行轮次，请核对派发原文。",
            ));
        }
        dispatch.turn_id = Some(turn.clone());
        dispatch.phase = match status.as_str() {
            "inProgress" => Phase::Running,
            "failed" => Phase::Failed,
            "interrupted" => Phase::Interrupted,
            "completed" => Phase::Completed,
            _ => return Ok(()),
        };
        if dispatch.phase != Phase::Completed {
            return Ok(());
        }
        let mut finals = db.prepare(
            "SELECT item_id,json_extract(item_json,'$.text') FROM thread_items
             WHERE thread_id=? AND turn_id=? AND item_type='agentMessage'
             AND item_id=json_extract(item_json,'$.id') AND json_extract(item_json,'$.type')='agentMessage'
             AND json_extract(item_json,'$.phase')='final_answer'
             ORDER BY rollout_ordinal DESC LIMIT 1",
        )?;
        let mut rows = finals.query(params![attempt.thread_id, turn])?;
        if let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            let text: String = row.get(1)?;
            if !id.is_empty() && !text.trim().is_empty() {
                attempt.result = Some(text);
                attempt.evidence = Some(format!("官方执行记录 {turn} / {id}"));
                attempt.unverified =
                    Some("仅核对了执行轮次和最终回复，实际验证结果待人工复核。".to_owned());
                dispatch.item_id = Some(id);
            }
        }
        Ok(())
    }
}
