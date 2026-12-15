use crate::{
    config::MessageModel,
    delivery::{Delivery, OperationIdentity},
    desktop::Desktop,
    images::{image_ids, Images},
    operations::{OperationKind, Operations},
    session::Session,
    BridgeError, Result,
};
use rusqlite::params;
use serde_json::{json, Value};
use std::sync::Arc;

fn message_receipt(value: &Value) -> Value {
    let mut receipt = json!({"status":value["status"],"messageId":value["messageId"],"threadId":value["threadId"],"turnId":value["turn"]["id"],"accepted":true});
    if value["bridgeQueue"] == true {
        receipt["bridgeQueue"] = json!(true);
    }
    receipt
}

pub const MESSAGE: OperationKind = OperationKind {
    name: "message",
    exclusive_target: false,
    editable_before_dispatch: false,
    receipt: message_receipt,
};
pub const CREATE: OperationKind = OperationKind {
    name: "create",
    receipt: |value| {
        json!({"status":value["status"],"threadId":value["threadId"],
        "firstTurnAccepted":value["firstTurnAccepted"],"accepted":false})
    },
    exclusive_target: false,
    editable_before_dispatch: false,
};
pub const CONTINUE: OperationKind = OperationKind {
    name: "continue",
    exclusive_target: true,
    editable_before_dispatch: false,
    receipt: message_receipt,
};
pub const REPLY: OperationKind = OperationKind {
    name: "reply",
    editable_before_dispatch: true,
    receipt: |value| {
        let mut receipt = message_receipt(value);
        receipt["resolved"] = value["resolved"].clone();
        receipt["deliveryStatus"] = value["deliveryStatus"].clone();
        receipt
    },
    exclusive_target: true,
};
pub const DELETE: OperationKind = OperationKind {
    name: "thread-delete",
    receipt: |value| json!({"status":value["status"],"threadId":value["threadId"],"deleted":value["deleted"],"accepted":true}),
    exclusive_target: true,
    editable_before_dispatch: false,
};

/// 聊天操作校验业务输入，交给同一投递服务执行。
pub(crate) struct Submissions {
    delivery: Arc<Delivery>,
    session: Arc<Session>,
    desktop: Arc<Desktop>,
    channels: Arc<crate::channels::Channels>,
    images: Images,
}
impl Submissions {
    pub fn new(
        delivery: Arc<Delivery>,
        session: Arc<Session>,
        desktop: Arc<Desktop>,
        channels: Arc<crate::channels::Channels>,
        images: Images,
    ) -> Arc<Self> {
        Arc::new(Self {
            delivery,
            session,
            desktop,
            channels,
            images,
        })
    }
    pub async fn create(self: &Arc<Self>, operation_owner: String, input: Value) -> Result<Value> {
        if input.get("execution").is_some() {
            return Err(
                BridgeError::invalid("新建聊天统一由官方桌面执行，请刷新手机页面后重试。")
                    .before_send(),
            );
        }
        let channel = input
            .get("channelId")
            .map(|value| {
                value
                    .as_str()
                    .filter(|id| uuid::Uuid::parse_str(id).is_ok())
                    .map(str::to_string)
                    .ok_or_else(|| BridgeError::invalid("渠道编号无效。").before_send())
            })
            .transpose()?;
        let (images, prompt, request_id, selection, title, source, project) = async {
            let images = image_ids(input.get("images"))?;
            if !images.is_empty() {
                self.session.require("images")?;
            }
            if input.as_object().unwrap().keys().any(|key| {
                ![
                    "prompt",
                    "requestId",
                    "sourceThreadId",
                    "channelId",
                    "expectedChannelId",
                    "projectId",
                    "images",
                    "title",
                    "model",
                    "thinking",
                ]
                .contains(&key.as_str())
            }) {
                return Err(BridgeError::invalid("新建请求包含不支持的参数。").before_send());
            }
            let (prompt, request_id) = message_fields(&input, &images)?;
            let selection =
                MessageModel::parse(&input, &self.session.model_efforts().unwrap_or_default())?;
            if !selection.is_empty() {
                self.session.require("modelSelection")?;
            }
            let title = input
                .get("title")
                .map(|value| {
                    value
                        .as_str()
                        .map(str::trim)
                        .filter(|title| !title.is_empty() && title.chars().count() <= 200)
                        .map(str::to_owned)
                        .ok_or_else(|| {
                            BridgeError::invalid("聊天标题须为 1 到 200 字。").before_send()
                        })
                })
                .transpose()?;
            let source = input["sourceThreadId"]
                .as_str()
                .filter(|source| !source.is_empty())
                .ok_or_else(|| BridgeError::invalid("请先明确选择来源聊天。").before_send())?
                .to_owned();
            let project = input["projectId"]
                .as_str()
                .filter(|project| !project.is_empty())
                .ok_or_else(|| BridgeError::invalid("请先选择官方项目。").before_send())?
                .to_owned();
            self.desktop.authorize(&source).await?;

            Ok((
                images, prompt, request_id, selection, title, source, project,
            ))
        }
        .await
        .map_err(|error: BridgeError| error.before_send())?;
        let target = format!("new:{project}");
        let mut identity = json!([source, project, prompt, title]);
        if let Some(id) = &channel {
            identity
                .as_array_mut()
                .unwrap()
                .push(json!({"channelId": id}));
        }
        if !images.is_empty() || !selection.is_empty() {
            identity
                .as_array_mut()
                .unwrap()
                .extend([json!(images), json!(selection)]);
        }
        let hash = crate::digest(identity.to_string());
        let this = self.clone();
        let result = self
            .delivery
            .execute(
                OperationIdentity {
                    owner: operation_owner,
                    key: request_id.clone(),
                    hash,
                    target,
                    kind: CREATE,
                },
                async move {
                    if let Some(id) = input["expectedChannelId"].as_str() {
                        this.channels
                            .check_destination(None, id)
                            .map_err(BridgeError::before_send)?;
                    }
                    if let Some(id) = &channel {
                        this.channels
                            .require_enabled(id)
                            .map_err(BridgeError::before_send)?;
                    }
                    let attachments = this
                        .images
                        .attachments(&images)
                        .map_err(BridgeError::before_send)?;
                    this.desktop
                        .create_chat(
                            &source,
                            &project,
                            (&prompt, &attachments),
                            &request_id,
                            (title.as_deref(), channel.as_deref()),
                            &selection,
                        )
                        .await
                },
            )
            .await?;

        Ok(
            json!({"created":true,"threadId":result["threadId"],"firstTurnAccepted":result["firstTurnAccepted"]==true}),
        )
    }
    pub(crate) async fn observe_creation(&self, id: &str, snapshot: &mut Value) {
        let observed = (snapshot["syncMode"] == "desktop-poll")
            .then(|| snapshot["firstTurnObserved"].as_str())
            .flatten();
        let mut pending = creation_pending(&self.delivery.operations, id, observed);
        if matches!(pending, Ok(true))
            && snapshot["connection"] == "live"
            && snapshot["syncMode"] != "desktop-poll"
        {
            pending = match self.desktop.creation_turn(id).await {
                Ok(turn) => creation_pending(&self.delivery.operations, id, turn.as_str()),
                Err(error) => Err(error),
            };
        }
        match pending {
            Ok(pending) => {
                snapshot["firstTurnPending"] = json!(pending);
                if pending {
                    snapshot["capabilities"]["send"] = json!(false);
                    snapshot["capabilities"]["goals"] = json!(false);
                }
            }
            Err(error) => {
                snapshot["firstTurnPending"] = json!(true);
                snapshot["capabilities"]["send"] = json!(false);
                snapshot["capabilities"]["goals"] = json!(false);
                snapshot["syncError"] = json!(error.message);
            }
        }
    }
    pub fn require_first_turn(&self, id: &str) -> Result<()> {
        if creation_pending(&self.delivery.operations, id, None)? {
            return Err(
                BridgeError::unavailable("新聊天首轮尚未确认，请等待桌面同步。").before_send(),
            );
        }
        Ok(())
    }
    pub async fn send(
        self: &Arc<Self>,
        operation_owner: String,
        id: &str,
        input: Value,
    ) -> Result<Value> {
        let bridge_queue = input["bridgeQueue"] == true;
        let steer = input["steer"] == true;
        let (images, prompt, request_id, selection, mode) = async {
            self.desktop.authorize(id).await?;
            self.require_first_turn(id)?;
            let images = image_ids(input.get("images"))?;
            let (prompt, request_id) = message_fields(&input, &images)?;
            let selection =
                MessageModel::parse(&input, &self.session.model_efforts().unwrap_or_default())?;
            if !selection.is_empty() {
                self.session.require("modelSelection")?;
            }
            let mode = input.get("mode").cloned().unwrap_or(json!("now"));
            if mode != "now" && mode != "queue" {
                return Err(BridgeError::invalid("请输入消息内容。"));
            }
            if bridge_queue && (mode != "queue" || !images.is_empty()) {
                return Err(BridgeError::invalid("电脑代排只接受纯文字队列消息。"));
            }
            if mode == "queue" {
                if steer {
                    return Err(BridgeError::invalid("排队消息不能同时请求立即追加。"));
                }
                self.session.require("queue")?;
                if bridge_queue != (self.session.capabilities()["bridgeQueue"] == true) {
                    return Err(BridgeError::new(409, "队列通道已变化，请刷新后再发送。"));
                }
                if !selection.is_empty() {
                    return Err(BridgeError::invalid("队列暂不支持覆盖模型设置。").before_send());
                }
            }
            if !images.is_empty() {
                self.session.require("images")?;
            }

            Ok((images, prompt, request_id, selection, mode))
        }
        .await
        .map_err(|error: BridgeError| error.before_send())?;
        let mut identity = json!([id, prompt, mode, images]);
        let expected = input["expectedChannelId"].as_str().map(str::to_owned);
        if let Some(id) = &expected {
            identity
                .as_array_mut()
                .unwrap()
                .push(json!({"expectedChannelId":id}));
        }
        if bridge_queue {
            let operation = OperationIdentity {
                owner: operation_owner,
                key: request_id,
                hash: crate::digest(json!(["bridge", identity]).to_string()),
                target: id.to_string(),
                kind: MESSAGE,
            };
            let result = self
                .desktop
                .enqueue_text(
                    operation,
                    prompt,
                    self.delivery.clone(),
                    &self.channels,
                    expected.as_deref(),
                )
                .await?;
            return Ok(
                json!({"accepted":true,"queued":result["status"] == "queued","result":result}),
            );
        }
        if !selection.is_empty() {
            identity.as_array_mut().unwrap().push(json!(selection));
        }
        if steer {
            identity.as_array_mut().unwrap().push(json!({"steer":true}));
        }
        let hash = crate::digest(identity.to_string());
        let key = request_id.clone();
        let this = self.clone();
        let thread = id.to_string();
        let queued = mode == "queue";
        let result = self
            .delivery
            .execute(
                OperationIdentity {
                    owner: operation_owner,
                    key,
                    hash,
                    target: id.to_string(),
                    kind: MESSAGE,
                },
                async move {
                    if let Some(id) = &expected {
                        this.channels
                            .check_destination(Some(&thread), id)
                            .map_err(BridgeError::before_send)?;
                    }
                    let attachments = this
                        .images
                        .attachments(&images)
                        .map_err(BridgeError::before_send)?;
                    if queued {
                        this.desktop
                            .enqueue(&thread, &prompt, &request_id, &attachments)
                            .await
                    } else {
                        this.desktop
                            .submit_message(
                                &thread,
                                &prompt,
                                &request_id,
                                &attachments,
                                &selection,
                                steer,
                            )
                            .await
                    }
                },
            )
            .await?;

        let queued = queued || result["status"] == "queued";
        Ok(json!({"accepted":true,"queued":queued,"result":result}))
    }
    pub async fn reply(
        self: &Arc<Self>,
        owner: String,
        id: &str,
        request: &str,
        input: Value,
    ) -> Result<Value> {
        let desktop = self.desktop.clone();
        let target = format!("reply:{id}:{request}");
        let key = crate::digest(&target);
        let hash = crate::digest(input.to_string());
        let id = id.to_owned();
        let request = request.to_owned();
        self.delivery
            .execute(
                OperationIdentity {
                    owner,
                    key,
                    hash,
                    target,
                    kind: REPLY,
                },
                async move { desktop.reply(&id, &request, &input).await },
            )
            .await
    }
    pub async fn resume(
        self: &Arc<Self>,
        owner: String,
        id: &str,
        turn: &str,
        expected: Option<String>,
    ) -> Result<Value> {
        let desktop = self.desktop.clone();
        let channels = self.channels.clone();
        let target = format!("continue:{id}:{turn}");
        let key = crate::digest(&target);
        let id = id.to_owned();
        let turn = turn.to_owned();
        self.delivery
            .execute(
                OperationIdentity {
                    owner,
                    key: key.clone(),
                    hash: key,
                    target,
                    kind: CONTINUE,
                },
                async move {
                    if let Some(channel) = expected {
                        channels
                            .check_destination(Some(&id), &channel)
                            .map_err(BridgeError::before_send)?;
                    }
                    desktop.resume_turn(&id, &turn).await
                },
            )
            .await
    }
    pub async fn delete_thread(
        self: &Arc<Self>,
        owner: String,
        id: &str,
        input: Value,
    ) -> Result<Value> {
        if input["confirm"] != "delete-thread" {
            return Err(BridgeError::invalid("请明确确认删除聊天。").before_send());
        }
        let target = format!("delete:{id}");
        let key = crate::digest(&target);
        let desktop = self.desktop.clone();
        let id = id.to_owned();
        self.delivery
            .execute(
                OperationIdentity {
                    owner,
                    key: key.clone(),
                    hash: key,
                    target,
                    kind: DELETE,
                },
                async move { desktop.manage_thread(&id, "delete", input).await },
            )
            .await
    }
}
fn message_fields(input: &Value, images: &[String]) -> Result<(String, String)> {
    let prompt = input["prompt"]
        .as_str()
        .filter(|s| !s.trim().is_empty() || !images.is_empty())
        .ok_or_else(|| BridgeError::invalid("请输入消息内容。"))?;
    let id = input["requestId"]
        .as_str()
        .filter(|s| valid_request_id(s))
        .ok_or_else(|| BridgeError::invalid("发送编号无效，请刷新后重试。"))?;
    Ok((prompt.into(), id.into()))
}
pub(crate) fn valid_request_id(id: &str) -> bool {
    (16..=100).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
}

/// 创建回执与官方观察到的首轮分开保存，读到空聊天不触发再次创建。
pub fn creation_pending(
    operations: &Operations,
    thread: &str,
    observed_turn: Option<&str>,
) -> Result<bool> {
    let mut connection = operations.connection.lock().unwrap();
    let transaction = connection.transaction()?;
    let rows = {
        let mut statement = transaction.prepare("SELECT owner,id,receipt FROM operations WHERE kind='create' AND phase='accepted' AND json_extract(receipt,'$.threadId')=? AND json_extract(receipt,'$.firstTurnAccepted')=0")?;
        let rows = statement.query_map([thread], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?;
        rows.collect::<std::result::Result<Vec<_>, _>>()?
    };
    let mut pending = false;
    for (owner, id, receipt) in rows {
        let mut value: Value = serde_json::from_str(&receipt)?;
        if value["threadId"] != thread || value["firstTurnAccepted"] == true {
            continue;
        }
        if let Some(turn) = observed_turn {
            value["firstTurnAccepted"] = json!(true);
            value["firstTurnId"] = json!(turn);
            transaction.execute(
                "UPDATE operations SET receipt=?,updated=? WHERE owner=? AND id=?",
                params![value.to_string(), crate::now_ms(), owner, id],
            )?;
        } else {
            pending = true;
        }
    }
    transaction.commit()?;
    Ok(pending)
}
