use crate::{
    operations::{Claim, OperationKind, Operations},
    session::Session,
    BridgeError, Result,
};
use serde_json::Value;
use std::{collections::HashMap, sync::Arc};
use tokio::sync::{watch, Mutex};
use tokio_util::{sync::CancellationToken, task::TaskTracker};

struct PendingSend {
    hash: String,
    target: String,
    kind: &'static str,
    result: watch::Sender<Option<Result<Value>>>,
}
pub(crate) struct OperationIdentity {
    pub owner: String,
    pub key: String,
    pub hash: String,
    pub target: String,
    pub kind: OperationKind,
}

pub(crate) struct Delivery {
    pub operations: Operations,
    session: Arc<Session>,
    sends: Mutex<HashMap<String, Arc<PendingSend>>>,
    work: TaskTracker,
    abort_work: CancellationToken,
}
impl Delivery {
    pub(crate) fn new(
        operations: Operations,
        session: Arc<Session>,
        work: TaskTracker,
        abort_work: CancellationToken,
    ) -> Arc<Self> {
        Arc::new(Self {
            operations,
            session,
            sends: Mutex::new(HashMap::new()),
            work,
            abort_work,
        })
    }
    pub(crate) async fn execute<F>(
        self: &Arc<Self>,
        identity: OperationIdentity,
        operation: F,
    ) -> Result<Value>
    where
        F: std::future::Future<Output = Result<Value>> + Send + 'static,
    {
        let OperationIdentity {
            owner,
            key,
            hash,
            target,
            kind,
        } = identity;
        let instance = self
            .session
            .connect()
            .await
            .map_err(BridgeError::before_send)?
            .runtime_id()
            .ok_or_else(|| BridgeError::unavailable("没有有效的本机实例。").before_send())?;
        let cache_key = format!("{owner}:{key}");
        let pending = {
            let mut sends = self.sends.lock().await;
            if let Some(pending) = sends.get(&cache_key) {
                if pending.hash != hash || pending.target != target || pending.kind != kind.name {
                    return Err(BridgeError::new(409, "发送编号已用于其他消息。"));
                }
                pending.clone()
            } else {
                match self
                    .operations
                    .claim(&owner, &key, &hash, &instance, &target, kind)?
                {
                    Claim::Saved(result) => return result,
                    Claim::Dispatch => {}
                }
                let (result, _) = watch::channel(None);
                let pending = Arc::new(PendingSend {
                    hash,
                    target,
                    kind: kind.name,
                    result,
                });
                sends.insert(cache_key.clone(), pending.clone());
                let this = self.clone();
                let entry = pending.clone();
                let cancel = self.abort_work.clone();
                self.work.spawn(async move {
                    let mut result = tokio::select! {
                        // 关停统一将尚无回执的认领标为 unknown。
                        _ = cancel.cancelled() => return,
                        result = operation => result,
                    };
                    if let Err(error) = &mut result {
                        error.outcome = Some(
                            if error.before_send {
                                "not-dispatched"
                            } else {
                                "unknown"
                            }
                            .into(),
                        );
                    }
                    if this.operations.finish(&owner, &key, kind, &result).is_err() {
                        let mut error = BridgeError::unavailable(
                            "操作回执未能保存，请在桌面确认结果。不会重复执行。",
                        );
                        error.outcome = Some("unknown".into());
                        result = Err(error);
                    }
                    entry.result.send_replace(Some(result));
                    this.sends.lock().await.remove(&cache_key);
                });
                pending
            }
        };
        let mut receiver = pending.result.subscribe();
        loop {
            if let Some(result) = receiver.borrow().clone() {
                return result;
            }
            receiver.changed().await.map_err(|_| {
                BridgeError::unavailable("等待操作结果的连接已关闭，请查看聊天确认。")
            })?;
        }
    }
}
