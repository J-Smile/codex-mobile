use super::{AppServerConnection, Desktop, Follow, LiveView, QueueChange, QueueOperation};
use crate::{
    config::MessageModel,
    delivery::{Delivery, OperationIdentity},
    operations::{Claim, Operations},
    submissions::MESSAGE,
    BridgeError, Result,
};
use serde_json::{json, Value};
use std::{collections::VecDeque, sync::Arc};

#[derive(Clone)]
struct TextItem {
    id: String,
    owner: String,
    request_id: String,
    instance: String,
    prompt: String,
    selection: MessageModel,
}

impl LiveView {
    pub(crate) fn has_queued_text(&self) -> bool {
        self.queue.as_ref().is_some_and(|queue| {
            queue["bridgeQueue"] == true
                && queue["messages"]
                    .as_array()
                    .is_some_and(|rows| !rows.is_empty())
        })
    }
}

#[derive(Default)]
pub(super) struct TextQueue {
    items: VecDeque<Arc<TextItem>>,
    running: bool,
    sending: Option<String>,
    error: Option<&'static str>,
    // 官方工具回执可能先于新轮次到达。保留投递前的轮次，直到看到新轮次。
    pub(super) previous: Option<(String, String)>,
}

const ROUTE_CHANGED: &str = "电脑连接已变更";
const UNCERTAIN: &str = "投递结果待核对";

fn stale() -> BridgeError {
    BridgeError::new(409, "队列或任务已变化，请刷新确认。").before_send()
}

fn queued_receipt(request_id: &str, thread: &str) -> Value {
    json!({"status":"queued","messageId":request_id,"threadId":thread,"bridgeQueue":true})
}

fn idle(snapshot: &Value) -> bool {
    let status = &snapshot["thread"]["status"];
    (status == "idle" || status["type"] == "idle")
        && snapshot["thread"]["archived"] != true
        && snapshot["interactions"]
            .as_array()
            .is_none_or(Vec::is_empty)
        && snapshot["turns"]
            .as_array()
            .is_some_and(|turns| !turns.iter().any(|turn| turn["status"] == "inProgress"))
}

pub(super) fn idle_turn(snapshot: &Value) -> Option<(&str, &str)> {
    if !idle(snapshot) {
        return None;
    }
    // 两处检查都使用按时间升序合并后的快照，避免同秒开始的相邻轮次互换。
    let turn = snapshot["turns"].as_array()?.last()?;
    let id = turn["id"].as_str().filter(|id| !id.is_empty())?;
    let status = turn["status"].as_str()?;
    matches!(status, "completed" | "failed" | "interrupted").then_some((id, status))
}

impl TextQueue {
    pub(super) fn is_empty(&self) -> bool {
        self.items.is_empty()
    }

    pub(super) fn snapshot(&self) -> Value {
        let messages: Vec<_> = self.items.iter().map(|item| {
            json!({"id":item.id,"clientUserMessageId":item.request_id,"prompt":item.prompt,
                "status":"queued","attachmentCount":0,"images":[],"sending":self.sending.as_ref() == Some(&item.id)})
        }).collect();
        let revision = crate::digest(serde_json::to_vec(&(&messages, self.error)).unwrap());
        json!({"messages":messages,"revision":revision,"error":self.error,"bridgeQueue":true})
    }

    pub(super) fn publish(&self, follow: &Follow) {
        let queue = self.snapshot();
        follow.updates.send_if_modified(|view| {
            if self.items.is_empty()
                && view
                    .snapshot
                    .as_ref()
                    .is_some_and(|snapshot| snapshot["syncMode"] != "desktop-poll")
                && !view.has_queued_text()
            {
                return false;
            }
            view.queue = Some(queue);
            view.queue_error = None;
            true
        });
    }

    fn awaiting_turn(&self, instance: &str, turn: &str) -> bool {
        self.previous
            .as_ref()
            .is_some_and(|(owner, previous)| owner == instance && turn == previous)
    }

    fn ready<'a>(&self, snapshot: Option<&'a Value>, instance: &str) -> Option<&'a str> {
        if self.error.is_some() || self.sending.is_some() {
            return None;
        }
        // 已结束的轮次都释放下一条，绝不重放上一条。正在重试仍属运行中。
        let (turn, _) = idle_turn(snapshot?)?;
        (!self.awaiting_turn(instance, turn)).then_some(turn)
    }

    fn begin_send(
        &mut self,
        item: &TextItem,
        operations: &Operations,
        follow: &Follow,
    ) -> Result<()> {
        operations.take_queued_text(&item.owner, &item.request_id, &item.instance, false)?;
        self.sending = Some(item.id.clone());
        self.publish(follow);
        Ok(())
    }

    pub(super) fn check_continue(
        &self,
        connection: &AppServerConnection,
        turn: &str,
    ) -> Result<()> {
        if !self.items.is_empty()
            || connection
                .runtime_id()
                .is_some_and(|instance| self.awaiting_turn(&instance, turn))
        {
            return Err(
                BridgeError::new(409, "队列正在投递或等待核对，请先查看最新任务。").before_send(),
            );
        }
        Ok(())
    }
}

impl Desktop {
    // 旧客户端把普通追问也标成 now。原生工具在运行时会直接追加，先确认仍可开启新任务。
    pub(crate) async fn send_idle_text(
        &self,
        id: &str,
        prompt: &str,
        request_id: &str,
        selection: &MessageModel,
    ) -> Result<Value> {
        let lock = self.queue_lock(id).await;
        let mut state = lock.lock().await;
        let queue = &mut state.text;
        let (connection, snapshot) = self.check_text_queue(id, None).await?;
        let instance = connection.runtime_id().ok_or_else(stale)?;
        let latest = match idle_turn(&snapshot) {
            Some((id, _)) => Some(id),
            None if idle(&snapshot) && snapshot["turns"].as_array().is_some_and(Vec::is_empty) => {
                Some("")
            }
            _ => None,
        };
        let Some(turn) =
            latest.filter(|turn| queue.items.is_empty() && !queue.awaiting_turn(&instance, turn))
        else {
            return Err(BridgeError::new(
                409,
                "当前任务尚未结束或仍有排队消息，请刷新后加入队列。",
            )
            .before_send());
        };
        let result = self
            .native_send(&connection, id, prompt, request_id, selection)
            .await;
        if result.is_ok() {
            queue.previous = Some((instance, turn.to_owned()));
        }
        result
    }

    pub(crate) async fn has_queued_text(&self, id: &str) -> bool {
        let Some(lock) = self.queue_locks.lock().await.get(id).cloned() else {
            return false;
        };
        let state = lock.lock();
        #[cfg(test)]
        let mut state = std::pin::pin!(state);
        #[cfg(test)]
        let state = std::future::poll_fn(|cx| {
            // 只在实际取锁返回 Pending 时通知用例，继续轮询同一个取锁请求。
            let result = std::future::Future::poll(state.as_mut(), cx);
            if result.is_pending() && lock.try_lock().is_err() {
                if let Some(waiting) = self.queue_read_waiting.lock().unwrap().take() {
                    let _ = waiting.send(id.to_owned());
                }
            }
            result
        });
        let state = state.await;
        !state.text.is_empty()
    }

    pub(crate) async fn enqueue_text(
        self: &Arc<Self>,
        operation: OperationIdentity,
        prompt: String,
        selection: MessageModel,
        delivery: Arc<Delivery>,
    ) -> Result<Value> {
        let OperationIdentity {
            owner,
            key,
            hash,
            target,
            kind,
        } = operation;
        let (follow, connection) = self.connected_follow(&target).await?;
        let instance = connection
            .runtime_id()
            .filter(|_| connection.is_native())
            .ok_or_else(|| {
                BridgeError::unavailable("队列通道已变化，请刷新后重试。").before_send()
            })?;
        let lock = self.queue_lock(&target).await;
        let mut state = lock.lock().await;
        let queue = &mut state.text;
        if self.cancel.is_cancelled() || !connection.is_alive() || !connection.owner_valid() {
            return Err(BridgeError::unavailable("官方桌面已断开。").before_send());
        }
        if queue.error.is_some()
            || queue
                .items
                .front()
                .is_some_and(|head| head.instance != instance)
            || self.session.capabilities()["bridgeQueue"] != true
        {
            return Err(BridgeError::new(409, "请先核对原电脑队列中的消息。").before_send());
        }
        match delivery
            .operations
            .claim(&owner, &key, &hash, &instance, &target, kind)?
        {
            Claim::Saved(result) => return result,
            Claim::Dispatch => {}
        }
        let result = Ok(queued_receipt(&key, &target));
        delivery.operations.finish(&owner, &key, kind, &result)?;
        queue.items.push_back(Arc::new(TextItem {
            id: uuid::Uuid::new_v4().to_string(),
            owner,
            request_id: key,
            instance,
            prompt,
            selection,
        }));
        queue.publish(&follow);
        if !queue.running {
            queue.running = true;
            let this = self.clone();
            self.tasks.spawn(async move {
                tokio::select! {
                    _ = this.cancel.cancelled() => {}
                    _ = this.drain_text(&target, &follow, &delivery.operations) => {}
                }
            });
        }
        result
    }

    async fn check_text_queue(
        &self,
        id: &str,
        instance: Option<&str>,
    ) -> Result<(Arc<AppServerConnection>, Value)> {
        let connection = self
            .session
            .connect()
            .await
            .map_err(BridgeError::before_send)?;
        if !connection.is_native()
            || instance.is_some_and(|id| connection.runtime_id().as_deref() != Some(id))
        {
            return Err(BridgeError::new(409, ROUTE_CHANGED).before_send());
        }
        let snapshot = self
            .native_snapshot(&connection, id, None)
            .await
            .map_err(BridgeError::before_send)?;
        self.session
            .require("send")
            .map_err(BridgeError::before_send)?;
        if self.cancel.is_cancelled()
            || !connection.is_alive()
            || !connection.owner_valid()
            || self.session.capabilities()["bridgeQueue"] != true
        {
            return Err(BridgeError::new(409, ROUTE_CHANGED).before_send());
        }
        Ok((connection, snapshot))
    }

    pub(crate) async fn update_text_queue(
        self: &Arc<Self>,
        id: &str,
        change: QueueChange,
        delivery: &Arc<Delivery>,
    ) -> Result<Value> {
        let lock = self.queue_lock(id).await;
        let mut state = lock.lock().await;
        let queue = &mut state.text;
        if queue.snapshot()["revision"] != change.revision {
            return Err(stale());
        }
        let follow = self
            .follows
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or_else(stale)?;
        if !matches!(&change.operation, QueueOperation::Delete { .. }) {
            if queue.sending.is_some() {
                return Err(stale());
            }
            if let Some(error) = queue.error {
                return Err(BridgeError::new(409, error).before_send());
            }
            if self.session.capabilities()["bridgeQueue"] != true
                || self.session.runtime_id().as_deref()
                    != queue.items.front().map(|item| item.instance.as_str())
            {
                return Err(BridgeError::new(409, ROUTE_CHANGED).before_send());
            }
        }
        match change.operation {
            QueueOperation::Delete { message_id } => {
                let index = queue
                    .items
                    .iter()
                    .position(|item| item.id == message_id)
                    .filter(|_| queue.sending.as_ref() != Some(&message_id))
                    .ok_or_else(stale)?;
                let item = &queue.items[index];
                delivery.operations.take_queued_text(
                    &item.owner,
                    &item.request_id,
                    &item.instance,
                    true,
                )?;
                queue.items.remove(index);
                // 移除未知回执对应的队首不能解锁后续内容。
                if queue.items.is_empty() {
                    queue.error = None;
                }
            }
            QueueOperation::Edit { message_id, prompt } => {
                if prompt.trim().is_empty() {
                    return Err(BridgeError::invalid("请输入待执行内容。").before_send());
                }
                let item = queue
                    .items
                    .iter_mut()
                    .find(|item| item.id == message_id)
                    .ok_or_else(stale)?;
                Arc::make_mut(item).prompt = prompt;
            }
            QueueOperation::Reorder { message_ids } => {
                if message_ids.len() != queue.items.len() {
                    return Err(stale());
                }
                let mut pending: std::collections::HashMap<_, _> = queue
                    .items
                    .iter()
                    .map(|item| (item.id.as_str(), item))
                    .collect();
                let ordered = message_ids
                    .iter()
                    .map(|id| pending.remove(id.as_str()).cloned().ok_or_else(stale))
                    .collect::<Result<VecDeque<_>>>()?;
                queue.items = ordered;
            }
            QueueOperation::Send { message_id } => {
                let item = queue
                    .items
                    .iter()
                    .find(|item| item.id == message_id)
                    .cloned()
                    .ok_or_else(stale)?;
                let (connection, checked) = self.check_text_queue(id, Some(&item.instance)).await?;
                let status = &checked["thread"]["status"];
                let active = (status == "active" || status["type"] == "active")
                    && checked["thread"]["archived"] != true
                    && checked["interactions"]
                        .as_array()
                        .is_some_and(Vec::is_empty)
                    && !status["activeFlags"].as_array().is_some_and(|flags| {
                        flags
                            .iter()
                            .any(|flag| flag == "waitingOnApproval" || flag == "waitingOnUserInput")
                    })
                    && checked["turns"]
                        .as_array()
                        .and_then(|turns| turns.last())
                        .is_some_and(|turn| turn["status"] == "inProgress");
                // 追加不产生新轮次。只有从空闲开始时，后续代排才需等待新的轮次编号。
                let previous_turn = if active {
                    None
                } else {
                    Some(
                        queue
                            .ready(Some(&checked), &item.instance)
                            .ok_or_else(stale)?
                            .to_owned(),
                    )
                };
                queue.begin_send(&item, &delivery.operations, &follow)?;
                drop(state);
                // 即使手机切页取消 HTTP 等待，仍由原电脑完成回执核对。
                let this = self.clone();
                let thread = id.to_owned();
                let delivery = delivery.clone();
                return self.tasks.spawn(async move {
                    tokio::select! {
                        _ = this.cancel.cancelled() => Err(BridgeError::unavailable("连接服务已关闭，请核对投递结果。")),
                        result = this.deliver_text(&thread, &item, &connection, previous_turn.as_deref(), &delivery.operations) => result,
                    }
                }).await.map_err(|_| BridgeError::unavailable(UNCERTAIN))?;
            }
        }
        queue.publish(&follow);
        if queue.items.is_empty() && self.session.capabilities()["bridgeQueue"] != true {
            drop(state);
            return self.queue(id).await;
        }
        Ok(queue.snapshot())
    }

    async fn drain_text(self: &Arc<Self>, id: &str, follow: &Follow, operations: &Operations) {
        // 由原 Follow 持有订阅。手机退出或断开不会结束电脑上的排队。
        let mut updates = follow.updates.subscribe();
        let mut connections = self.session.connections.subscribe();
        let lock = self.queue_lock(id).await;
        loop {
            let mut state = lock.lock().await;
            let queue = &mut state.text;
            let Some(item) = queue.items.front().cloned() else {
                queue.running = false;
                return;
            };
            let (observed, snapshot) = {
                let observed = follow.connection.read().await;
                let view = updates.borrow_and_update();
                let snapshot = view.snapshot.clone().filter(|snapshot| {
                    view.error.is_none()
                        && snapshot["connection"] == "live"
                        && observed.as_ref().is_some_and(|connection| {
                            connection.is_alive() && view.owner.as_ref() == Some(&connection.id)
                        })
                });
                (observed.clone(), snapshot)
            };
            if queue.error.is_none()
                && (snapshot
                    .as_ref()
                    .is_some_and(|snapshot| snapshot["syncMode"] != "desktop-poll")
                    || observed.as_ref().is_some_and(|connection| {
                        !connection.is_native()
                            || connection.runtime_id().as_ref() != Some(&item.instance)
                    }))
            {
                // 原生排队不转入官方队列。保留未发原文，用户移除后恢复显示官方队列。
                queue.error = Some(ROUTE_CHANGED);
                queue.publish(follow);
            }
            if queue.ready(snapshot.as_deref(), &item.instance).is_none() {
                drop(state);
                tokio::select! {
                    changed = updates.changed() => if changed.is_err() { return; },
                    _ = connections.recv() => {
                        // 沿用 Bridge 的连接探测；断开期间不另建轮询或重复请求。
                        if follow.finished.load(std::sync::atomic::Ordering::Acquire) {
                            updates = self.subscribe(id);
                        } else {
                            follow.refresh.notify_one();
                        }
                    }
                }
                continue;
            }
            let (connection, checked) = match self.check_text_queue(id, Some(&item.instance)).await
            {
                Ok(result) => result,
                // 复读时管道断开，尚未投递。等同一实例重新发布快照后再核对。
                Err(_)
                    if observed
                        .as_ref()
                        .is_some_and(|connection| !connection.is_alive()) =>
                {
                    continue;
                }
                Err(error) => {
                    queue.error = Some(if error.status == 409 {
                        ROUTE_CHANGED
                    } else {
                        "聊天状态待核对"
                    });
                    queue.publish(follow);
                    continue;
                }
            };
            let Some(turn) = queue.ready(Some(&checked), &item.instance) else {
                drop(state);
                follow.refresh.notify_one();
                if updates.changed().await.is_err() {
                    return;
                }
                continue;
            };
            if queue.begin_send(&item, operations, follow).is_err() {
                queue.error = Some("队列记录待核对");
                queue.publish(follow);
                continue;
            }
            drop(state);
            let _ = self
                .deliver_text(id, &item, &connection, Some(turn), operations)
                .await;
        }
    }

    async fn deliver_text(
        &self,
        id: &str,
        item: &TextItem,
        connection: &Arc<AppServerConnection>,
        previous_turn: Option<&str>,
        operations: &Operations,
    ) -> Result<Value> {
        let result = self
            .native_send(
                connection,
                id,
                &item.prompt,
                &item.request_id,
                &item.selection,
            )
            .await;
        // 已确认未写入时仍占用原排队编号，用户移除后按取消处理，避免旧请求重新入队。
        let before_send = result.as_ref().is_err_and(|error| error.before_send);
        let saved = if before_send {
            operations.finish(
                &item.owner,
                &item.request_id,
                MESSAGE,
                &Ok(queued_receipt(&item.request_id, id)),
            )
        } else {
            operations.finish(&item.owner, &item.request_id, MESSAGE, &result)
        };
        let lock = self.queue_lock(id).await;
        let mut state = lock.lock().await;
        let queue = &mut state.text;
        queue.sending = None;
        if result.is_ok() && saved.is_ok() {
            if let Some(turn) = previous_turn {
                queue.previous = Some((item.instance.clone(), turn.to_owned()));
            }
            queue.items.retain(|entry| entry.id != item.id);
        } else if before_send && saved.is_ok() {
            if connection.is_alive() {
                queue.error = Some("投递失败");
            }
        } else {
            queue.error = Some(UNCERTAIN);
        }
        if let Some(follow) = self.follows.lock().unwrap().get(id) {
            queue.publish(follow);
        }
        saved.map_err(|_| BridgeError::unavailable(UNCERTAIN))?;
        result?;
        Ok(queue.snapshot())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        images::Images,
        native_test_support::{NativePipe, CHAT, OTHER},
        submissions::Submissions,
    };
    use std::time::Duration;
    use tokio_util::{sync::CancellationToken, task::TaskTracker};

    fn submissions(desktop: &Arc<Desktop>) -> (Arc<Submissions>, Arc<Delivery>) {
        let delivery = Delivery::new(
            Operations::open(&desktop.paths.data_home).unwrap(),
            desktop.session.clone(),
            TaskTracker::new(),
            CancellationToken::new(),
        );
        let submissions = Submissions::new(
            delivery.clone(),
            desktop.session.clone(),
            desktop.clone(),
            Images {
                directory: desktop.paths.data_home.join("images"),
            },
        );
        (submissions, delivery)
    }

    fn input(index: u32) -> Value {
        json!({"mode":"queue","bridgeQueue":true,"prompt":format!("合成消息{index}"),
            "requestId":format!("synthetic-queue-{index}")})
    }

    async fn set_turn(peer: &NativePipe, desktop: &Desktop, index: u32, status: &str) {
        let mut reads = peer.reads.lock().await;
        let state = reads.get_mut(CHAT).unwrap();
        state["thread"]["status"] = json!(if status == "inProgress" {
            "active"
        } else {
            "idle"
        });
        state["turns"] =
            json!([{"id":index.to_string(),"startedAt":index,"items":[],"status":status}]);
        if status == "failed" {
            state["turns"][0]["error"] = json!({"message":"HTTP 429"});
        }
        drop(reads);
        if let Some(follow) = desktop.follows.lock().unwrap().get(CHAT) {
            follow.refresh.notify_one();
        }
    }

    async fn wait_queue(desktop: &Arc<Desktop>, ready: impl Fn(&Value) -> bool) -> Value {
        let mut updates = desktop.subscribe(CHAT);
        let view = tokio::time::timeout(
            Duration::from_secs(3),
            updates.wait_for(|view| view.queue.as_ref().is_some_and(&ready)),
        )
        .await
        .unwrap()
        .unwrap();
        view.queue.clone().unwrap()
    }

    fn remove_head(queue: &Value) -> QueueChange {
        QueueChange::parse(json!({"action":"delete","revision":queue["revision"],
            "messageId":queue["messages"][0]["id"]}))
        .unwrap()
    }

    #[test]
    fn only_an_idle_confirmed_last_turn_without_questions_can_release_a_message() {
        let mut snapshot = super::super::merge_native_snapshot(
            json!({"thread":{}}),
            json!({
                "thread":{"status":{"type":"idle"}},
                "turns":[{"id":"last","startedAt":1,"status":"failed","items":[]},
                    {"id":"earlier","startedAt":1,"status":"completed","items":[]}]
            }),
        );
        assert_eq!(idle_turn(&snapshot), Some(("last", "failed")));
        snapshot["turns"][1]["status"] = json!("completed");
        snapshot["interactions"] = json!([{"kind":"questions"}]);
        assert_eq!(idle_turn(&snapshot), None);
        snapshot["interactions"] = json!([]);
        snapshot["thread"]["archived"] = json!(true);
        assert_eq!(idle_turn(&snapshot), None);
        snapshot["thread"]["archived"] = json!(false);
        for status in ["inProgress", "retrying", "stopping", "unknown"] {
            snapshot["turns"][1]["status"] = json!(status);
            assert_eq!(idle_turn(&snapshot), None);
        }
        snapshot["turns"] = json!([]);
        assert_eq!(idle_turn(&snapshot), None);
    }

    #[tokio::test]
    async fn stale_now_cannot_append_but_explicit_steer_remains_available() {
        let (_fixture, desktop, peer, _) = super::super::native_tests::read_fixture().await;
        let (submissions, _) = submissions(&desktop);
        let capabilities = desktop.session.capabilities();
        assert_eq!(capabilities["queue"], true);
        assert_eq!(capabilities["bridgeQueue"], true);
        for name in ["queueStart", "queueEdit", "queueReorder"] {
            assert_eq!(capabilities[name], true);
        }
        let mut now = json!({"requestId":"synthetic-now-test","prompt":"普通追问","mode":"now"});
        set_turn(&peer, &desktop, 1, "inProgress").await;
        let error = submissions
            .send("phone".into(), CHAT, now.clone())
            .await
            .unwrap_err();
        assert_eq!(error.status, 409);
        assert!(error.before_send);
        assert_eq!(peer.count("send_message_to_thread").await, 0);
        now["steer"] = json!(true);
        now["requestId"] = json!("synthetic-steer-test");
        let accepted = submissions.send("phone".into(), CHAT, now).await.unwrap();
        assert_eq!(accepted["queued"], false);
        assert_eq!(peer.count("send_message_to_thread").await, 1);
        set_turn(&peer, &desktop, 1, "completed").await;
        let accepted = submissions
            .send(
                "phone".into(),
                CHAT,
                json!({"requestId":"synthetic-idle-now","prompt":"合成新任务"}),
            )
            .await
            .unwrap();
        assert_eq!(accepted["queued"], false);
        let overlap = submissions
            .send(
                "phone".into(),
                CHAT,
                json!({"requestId":"synthetic-late-now","prompt":"尚未产生新轮次"}),
            )
            .await
            .unwrap_err();
        assert_eq!(overlap.status, 409);
        assert_eq!(peer.count("send_message_to_thread").await, 2);
        desktop.close().await;
        desktop.session.close().await;
    }

    #[tokio::test]
    async fn edit_and_reorder_then_send_only_the_selected_text_once() {
        let (_fixture, desktop, peer, _) = super::super::native_tests::read_fixture().await;
        let (submissions, delivery) = submissions(&desktop);
        set_turn(&peer, &desktop, 1, "inProgress").await;
        for index in 1..=3 {
            submissions
                .send("phone".into(), CHAT, input(index))
                .await
                .unwrap();
        }
        let original = desktop.queue(CHAT).await.unwrap();
        let rows = &original["messages"];
        let change =
            |input| desktop.update_text_queue(CHAT, QueueChange::parse(input).unwrap(), &delivery);
        let edit = json!({"action":"edit","messageId":rows[1]["id"],
            "revision":original["revision"],"prompt":"第二条修改后"});
        let edited = change(edit.clone()).await.unwrap();
        assert_eq!(change(edit).await.unwrap_err().status, 409);
        let reordered = change(json!({"action":"reorder","revision":edited["revision"],
            "messageIds":[rows[2]["id"],rows[0]["id"],rows[1]["id"]]}))
        .await
        .unwrap();
        assert_eq!(reordered["messages"][0]["prompt"], "合成消息3");
        assert_eq!(reordered["messages"][2]["prompt"], "第二条修改后");
        let send =
            json!({"action":"send","messageId":rows[1]["id"],"revision":reordered["revision"]});
        peer.hold_sends
            .store(true, std::sync::atomic::Ordering::Release);
        let sending = change(send.clone());
        let check = async {
            peer.wait_calls("send_message_to_thread", 1).await;
            let pending = wait_queue(&desktop, |q| q["messages"][2]["sending"] == true).await;
            assert_eq!(pending["messages"][0]["sending"], false);
            assert_eq!(change(send).await.unwrap_err().status, 409);
            let cancelled = desktop
                .update_text_queue(CHAT, remove_head(&pending), &delivery)
                .await
                .unwrap();
            assert_eq!(cancelled["messages"][1]["sending"], true);
            peer.hold_sends
                .store(false, std::sync::atomic::Ordering::Release);
            peer.release_sends.add_permits(1);
        };
        let (result, ()) = tokio::join!(sending, check);
        let remaining = result.unwrap();
        assert_eq!(remaining["messages"].as_array().unwrap().len(), 1);
        assert_eq!(remaining["messages"][0]["prompt"], "合成消息1");
        assert_eq!(peer.count("send_message_to_thread").await, 1);
        let calls = peer.calls.lock().await;
        let sent = calls
            .iter()
            .find(|call| call["params"]["tool"] == "send_message_to_thread")
            .unwrap();
        assert_eq!(sent["params"]["arguments"]["prompt"], "第二条修改后");
        drop(calls);
        set_turn(&peer, &desktop, 1, "completed").await;
        peer.wait_calls("send_message_to_thread", 2).await;
        wait_queue(&desktop, |q| q["messages"] == json!([])).await;
        assert_eq!(peer.count("send_message_to_thread").await, 2);
        desktop.close().await;
        desktop.session.close().await;
    }

    #[tokio::test]
    async fn text_queue_without_browser_waits_for_a_different_completed_turn() {
        let (_fixture, desktop, peer, _) = super::super::native_tests::read_fixture().await;
        let (submissions, delivery) = submissions(&desktop);
        set_turn(&peer, &desktop, 1, "inProgress").await;
        assert_eq!(desktop.session.capabilities()["bridgeQueue"], true);
        for index in [1, 1, 2] {
            let mut message = input(index);
            if index == 1 {
                message["model"] = json!("fixture-model");
                message["thinking"] = json!("high");
            }
            let receipt = submissions
                .send("phone".into(), CHAT, message)
                .await
                .unwrap();
            assert_eq!(receipt["queued"], true);
        }
        assert!(desktop.has_queued_text(CHAT).await);
        assert!(!desktop.has_queued_text(OTHER).await);
        assert_eq!(
            desktop.queue(CHAT).await.unwrap()["messages"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        assert_eq!(peer.count("send_message_to_thread").await, 0);
        set_turn(&peer, &desktop, 1, "completed").await;
        peer.wait_calls("send_message_to_thread", 1).await;
        let lock = desktop.queue_lock(CHAT).await;
        tokio::time::timeout(Duration::from_secs(3), async {
            while lock.lock().await.text.items.len() != 1 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert!(lock.lock().await.text.awaiting_turn(
            &desktop
                .session
                .connect()
                .await
                .unwrap()
                .runtime_id()
                .unwrap(),
            "1",
        ));
        set_turn(&peer, &desktop, 2, "inProgress").await;
        let mut changes = desktop.subscribe(CHAT);
        tokio::time::timeout(
            Duration::from_secs(3),
            changes.wait_for(|view| {
                view.snapshot
                    .as_ref()
                    .is_some_and(|s| s["turns"][0]["id"] == "2")
            }),
        )
        .await
        .unwrap()
        .unwrap();
        drop(changes);
        assert_eq!(peer.count("send_message_to_thread").await, 1);
        set_turn(&peer, &desktop, 2, "completed").await;
        peer.wait_calls("send_message_to_thread", 2).await;
        tokio::time::timeout(Duration::from_secs(3), async {
            while desktop.has_queued_text(CHAT).await {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let replay = submissions
            .send("phone".into(), CHAT, input(2))
            .await
            .unwrap();
        assert_eq!(replay["queued"], false);
        let calls = peer.calls.lock().await;
        let sent: Vec<_> = calls
            .iter()
            .filter(|call| call["params"]["tool"] == "send_message_to_thread")
            .map(|call| &call["params"]["arguments"])
            .collect();
        assert_eq!(sent.len(), 2);
        assert_eq!(sent[0]["prompt"], "合成消息1");
        assert_eq!(sent[1]["prompt"], "合成消息2");
        assert!(sent.iter().all(|args| args["threadId"] == CHAT));
        assert_eq!(sent[0]["model"], "fixture-model");
        assert_eq!(sent[0]["thinking"], "high");
        assert!(sent[1].get("model").is_none() && sent[1].get("thinking").is_none());
        drop(calls);
        let rows = delivery
            .operations
            .lookup("phone", &["synthetic-queue-2".into()])
            .unwrap();
        assert_eq!(rows[0]["receipt"]["status"], "accepted");
        assert!(!rows[0].to_string().contains("合成消息"));
        tokio::time::timeout(Duration::from_secs(3), async {
            while desktop.follows.lock().unwrap().contains_key(CHAT) {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
        desktop.close().await;
        desktop.session.close().await;
    }

    #[tokio::test]
    async fn failed_and_stopped_turns_release_the_next_item_once_without_a_prompt() {
        let (_fixture, desktop, peer, _) = super::super::native_tests::read_fixture().await;
        let (submissions, _delivery) = submissions(&desktop);
        set_turn(&peer, &desktop, 1, "inProgress").await;
        for index in [1, 2] {
            submissions
                .send("phone".into(), CHAT, input(index))
                .await
                .unwrap();
        }
        set_turn(&peer, &desktop, 1, "failed").await;
        peer.wait_calls("send_message_to_thread", 1).await;
        let waiting = wait_queue(&desktop, |queue| {
            queue["messages"]
                .as_array()
                .is_some_and(|items| items.len() == 1)
        })
        .await;
        assert!(waiting["error"].is_null());
        assert_eq!(waiting["messages"][0]["prompt"], "合成消息2");
        assert_eq!(
            desktop.resume_turn(CHAT, "1").await.unwrap_err().status,
            409
        );
        assert_eq!(peer.count("send_message_to_thread").await, 1);
        set_turn(&peer, &desktop, 2, "interrupted").await;
        peer.wait_calls("send_message_to_thread", 2).await;
        let empty = wait_queue(&desktop, |queue| queue["messages"] == json!([])).await;
        assert!(empty["error"].is_null());
        assert_eq!(peer.count("send_message_to_thread").await, 2);
        desktop.close().await;
        desktop.session.close().await;
    }

    #[tokio::test]
    async fn reconnect_during_idle_check_releases_only_the_unsent_head() {
        let (fixture, desktop, peer, connection) = super::super::native_tests::read_fixture().await;
        let (submissions, _delivery) = submissions(&desktop);
        set_turn(&peer, &desktop, 1, "inProgress").await;
        submissions
            .send("phone".into(), CHAT, input(1))
            .await
            .unwrap();
        let (next_peer, next) = NativePipe::start(&fixture.paths).await;
        assert_eq!(connection.runtime_id(), next.runtime_id());
        let follow = desktop.follows.lock().unwrap()[CHAT].clone();
        let mut finished = peer.reads.lock().await[CHAT].clone();
        finished["thread"]["status"] = json!("idle");
        finished["turns"][0]["status"] = json!("failed");
        next_peer
            .reads
            .lock()
            .await
            .insert(CHAT.into(), finished.clone());
        peer.hold_reads
            .store(true, std::sync::atomic::Ordering::Release);
        let before = peer.count("read_thread").await;
        Desktop::publish_native(
            &follow,
            &connection.id,
            super::super::merge_native_snapshot(json!({"thread":{}}), finished),
        );
        peer.wait_calls("read_thread", before + 1).await;
        desktop.session.install_native(next);
        connection.close();
        next_peer.wait_calls("send_message_to_thread", 1).await;
        let empty = wait_queue(&desktop, |queue| queue["messages"] == json!([])).await;
        assert!(empty["error"].is_null());
        assert_eq!(peer.count("send_message_to_thread").await, 0);
        assert_eq!(next_peer.count("send_message_to_thread").await, 1);
        desktop.close().await;
        desktop.session.close().await;
    }

    #[tokio::test]
    async fn bridge_shutdown_separates_unknown_from_never_dispatched() {
        let (_fixture, desktop, peer, _) = super::super::native_tests::read_fixture().await;
        let (submissions, delivery) = submissions(&desktop);
        set_turn(&peer, &desktop, 1, "inProgress").await;
        for index in [1, 2] {
            submissions
                .send("phone".into(), CHAT, input(index))
                .await
                .unwrap();
        }
        peer.hold_sends
            .store(true, std::sync::atomic::Ordering::Release);
        set_turn(&peer, &desktop, 1, "completed").await;
        peer.wait_calls("send_message_to_thread", 1).await;
        let sending = desktop.queue(CHAT).await.unwrap();
        assert_eq!(sending["messages"][0]["sending"], true);
        assert_eq!(
            desktop
                .update_text_queue(CHAT, remove_head(&sending), &delivery)
                .await
                .unwrap_err()
                .status,
            409
        );
        desktop.close().await;
        delivery.operations.interrupted().unwrap();
        let receipts = delivery
            .operations
            .lookup(
                "phone",
                &["synthetic-queue-1".into(), "synthetic-queue-2".into()],
            )
            .unwrap();
        assert_eq!(receipts[0]["phase"], "unknown");
        assert_eq!(receipts[1]["phase"], "cancelled");
        assert_eq!(receipts[1]["closed"], true);
        assert!(!json!(receipts).to_string().contains("合成消息"));
        peer.release_sends.add_permits(1);
        desktop.session.close().await;
    }

    #[tokio::test]
    async fn reconnect_only_keeps_the_queue_on_the_same_desktop_instance() {
        for same in [false, true] {
            let (fixture, desktop, peer, connection) =
                super::super::native_tests::read_fixture().await;
            let (submissions, _) = submissions(&desktop);
            set_turn(&peer, &desktop, 1, "inProgress").await;
            submissions
                .send("phone".into(), CHAT, input(1))
                .await
                .unwrap();
            let other = crate::test_support::Fixture::new();
            let (next_peer, next) =
                NativePipe::start(if same { &fixture.paths } else { &other.paths }).await;
            assert_eq!(connection.runtime_id() == next.runtime_id(), same);
            set_turn(&next_peer, &desktop, 1, "completed").await;
            desktop.session.install_native(next);
            connection.close();
            desktop.follows.lock().unwrap()[CHAT].refresh.notify_one();
            if same {
                next_peer.wait_calls("send_message_to_thread", 1).await;
                wait_queue(&desktop, |queue| queue["messages"] == json!([])).await;
            } else {
                let paused = wait_queue(&desktop, |queue| queue["error"].is_string()).await;
                assert_eq!(paused["messages"][0]["prompt"], "合成消息1");
                assert_eq!(next_peer.count("send_message_to_thread").await, 0);
            }
            assert_eq!(peer.count("send_message_to_thread").await, 0);
            desktop.close().await;
            desktop.session.close().await;
        }
    }

    #[tokio::test]
    async fn official_queue_never_inherits_text_queue() {
        let (_fixture, desktop, peer, _) = super::super::native_tests::read_fixture().await;
        let (submissions, delivery) = submissions(&desktop);
        set_turn(&peer, &desktop, 1, "inProgress").await;
        submissions
            .send("phone".into(), CHAT, input(1))
            .await
            .unwrap();
        let follow = desktop.follows.lock().unwrap()[CHAT].clone();
        let reads = peer.reads.lock().await;
        follow.updates.send_modify(|view| {
            view.snapshot = Some(Arc::new(
                json!({"connection":"live","thread":{"status":"idle"},"turns":[]}),
            ));
        });
        let mut updates = follow.updates.subscribe();
        tokio::time::timeout(
            Duration::from_secs(3),
            updates.wait_for(|view| {
                view.queue
                    .as_ref()
                    .is_some_and(|queue| queue["error"].is_string())
            }),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(follow.updates.borrow().has_queued_text());
        assert_eq!(peer.count("send_message_to_thread").await, 0);
        assert_eq!(
            delivery
                .operations
                .lookup("phone", &["synthetic-queue-1".into()])
                .unwrap()[0]["receipt"]["status"],
            "queued"
        );
        drop(reads);
        desktop.close().await;
        desktop.session.close().await;
    }

    #[tokio::test]
    async fn text_queue_cancel_and_uncertain_receipt_never_replay() {
        let (_fixture, desktop, peer, _) = super::super::native_tests::read_fixture().await;
        let (submissions, delivery) = submissions(&desktop);
        set_turn(&peer, &desktop, 1, "inProgress").await;
        for index in [1, 2, 3] {
            submissions
                .send("phone".into(), CHAT, input(index))
                .await
                .unwrap();
        }
        let snapshot = desktop.queue(CHAT).await.unwrap();
        desktop
            .update_text_queue(CHAT, remove_head(&snapshot), &delivery)
            .await
            .unwrap();
        assert_eq!(
            desktop
                .update_text_queue(CHAT, remove_head(&snapshot), &delivery)
                .await
                .unwrap_err()
                .status,
            409
        );
        assert!(submissions
            .send("phone".into(), CHAT, input(1))
            .await
            .is_err());
        *peer.send_reply.lock().await =
            Some(json!({"success":true,"contentItems":[{"type":"inputText",
            "text":json!({"threadId":OTHER}).to_string()}]}));
        set_turn(&peer, &desktop, 1, "completed").await;
        peer.wait_calls("send_message_to_thread", 1).await;
        let unknown = wait_queue(&desktop, |queue| queue["error"].is_string()).await;
        let remaining = desktop
            .update_text_queue(CHAT, remove_head(&unknown), &delivery)
            .await
            .unwrap();
        assert!(remaining["error"].is_string());
        assert_eq!(remaining["messages"][0]["prompt"], "合成消息3");
        let empty = desktop
            .update_text_queue(CHAT, remove_head(&remaining), &delivery)
            .await
            .unwrap();
        assert!(empty["error"].is_null());
        assert_eq!(
            delivery.operations.pending("phone").unwrap()[0]["phase"],
            "unknown"
        );
        assert!(submissions
            .send("phone".into(), CHAT, input(2))
            .await
            .is_err());
        assert_eq!(peer.count("send_message_to_thread").await, 1);
        desktop.close().await;
        desktop.session.close().await;
    }
}
