use super::Bridge;
use crate::{
    config::ServiceConfig,
    native_test_support::{NativePipe, CHAT, CREATED, OTHER},
    test_support::Fixture,
    Result,
};
use axum::{
    body::{to_bytes, Body},
    http::Request,
};
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::sync::Arc;

const NEXT: [&str; 3] = [
    "44444444-4444-4444-8444-444444444444",
    "55555555-5555-4555-8555-555555555555",
    "66666666-6666-4666-8666-666666666666",
];

struct Client {
    app: Arc<Bridge>,
    peer: Arc<NativePipe>,
    cookie: String,
    fixture: Fixture,
}

impl Client {
    async fn open(fixture: Fixture) -> Self {
        let app = Bridge::open(fixture.paths.clone(), ServiceConfig::default(), false).unwrap();
        let (peer, connection) = NativePipe::start(&fixture.paths).await;
        app.session.install_native(connection);
        let token = app.native_workspace_session(None).await.unwrap().unwrap();
        Self {
            app,
            peer,
            cookie: format!("cm_session={token}"),
            fixture,
        }
    }

    async fn new() -> Self {
        let client = Self::open(Fixture::new()).await;
        let state =
            Connection::open(client.fixture.paths.codex_home.join("state_5.sqlite")).unwrap();
        for id in [CHAT, OTHER, CREATED].into_iter().chain(NEXT) {
            state
                .execute(
                    "INSERT INTO threads(id,cwd,archived,source,thread_source)
                     VALUES (?,'/fixture/project',0,'vscode','agent_created_thread')",
                    [id],
                )
                .unwrap();
            let mut reads = client.peer.reads.lock().await;
            let mut row = reads[CHAT].clone();
            row["thread"]["id"] = json!(id);
            reads.insert(id.into(), row);
        }
        let history = client.history();
        for (turn, id, text) in [("one", "u1", " 原始要求 "), ("two", "u2", "更正要求")] {
            history
                .execute(
                    "INSERT INTO thread_turns(thread_id,turn_id) VALUES (?,?)",
                    [CHAT, turn],
                )
                .unwrap();
            let item = json!({"id":id,"type":"userMessage","content":[
                {"type":"text","text":text},{"type":"inputText","text":"第二行"}
            ]});
            history
                .execute(
                    "INSERT INTO thread_items(thread_id,turn_id,item_id,item_type,item_json)
                     VALUES (?,?,?,'userMessage',?)",
                    params![CHAT, turn, id, item.to_string()],
                )
                .unwrap();
        }
        client
    }

    fn history(&self) -> Connection {
        Connection::open(
            self.fixture
                .paths
                .codex_home
                .join("thread_history_1.sqlite"),
        )
        .unwrap()
    }

    async fn request(&self, request: Request<Body>) -> Result<Value> {
        let response = self.app.route(request, None).await?;
        assert_eq!(response.status(), 200);
        assert_eq!(response.headers()["cache-control"], "no-store");
        let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
        let mut data: Value = serde_json::from_slice(&bytes).unwrap();
        Ok(data.get_mut("group").unwrap().take())
    }

    async fn get(&self, thread: &str) -> Value {
        let request = Request::get(format!("/api/workbench?threadId={thread}"))
            .header("cookie", &self.cookie)
            .body(Body::empty())
            .unwrap();
        self.request(request).await.unwrap()
    }

    async fn post(&self, thread: &str, revision: u64, mut input: Value) -> Result<Value> {
        input["threadId"] = json!(thread);
        input["revision"] = json!(revision);
        let request = Request::post("/api/workbench")
            .header("cookie", &self.cookie)
            .header("x-codex-mobile-contract", "2")
            .body(Body::from(input.to_string()))
            .unwrap();
        self.request(request).await
    }

    async fn with_source(&self) -> Value {
        let created = self
            .post(CHAT, 0, json!({"action":"create"}))
            .await
            .unwrap();
        assert_eq!(created["revision"], 1);
        assert_eq!(created["enabled"], true);
        let add = json!({"action":"addSource","turnId":"one","itemId":"u1"});
        let group = self.post(CHAT, 1, add).await.unwrap();
        assert_eq!(group["sources"][0]["text"], " 原始要求 \n第二行");
        group
    }
}

#[tokio::test]
async fn summaries_only_expose_visible_enabled_groups_without_original_material() {
    let client = Client::new().await;
    let route = || Request::get("/api/workbench/summary");
    let anonymous = route().body(Body::empty()).unwrap();
    assert_eq!(client.request(anonymous).await.unwrap_err().status, 401);
    assert!(client.app.workbench_summaries().unwrap().is_empty());
    assert!(!client
        .fixture
        .paths
        .data_home
        .join("workbench.sqlite")
        .exists());
    let group = client.with_source().await;
    let task = json!({"action":"addTask","title":"验收","scope":"范围","acceptance":"依据"});
    let record = client.post(CHAT, 2, task).await.unwrap();
    let id = &record["tasks"][0]["id"];
    let link = json!({"action":"link","taskId":id,"targetThreadId":OTHER,
                      "sourceIds":[group["sources"][0]["id"]]});
    client.post(CHAT, 3, link).await.unwrap();
    let request = route()
        .header("cookie", &client.cookie)
        .body(Body::empty())
        .unwrap();
    let response = client.app.route(request, None).await.unwrap();
    let body = to_bytes(response.into_body(), 4096).await.unwrap();
    let summary: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(summary["groups"][0]["threadId"], CHAT);
    assert_eq!(summary["groups"][0]["cwd"], "/fixture/project");
    assert_eq!(summary["groups"][0]["revision"], 4);
    assert_eq!(
        summary["groups"][0]["tasks"],
        json!([{"id":id,"title":"验收","status":"linked"}])
    );
    assert!(summary["groups"][0].get("sources").is_none());
    client
        .post(CHAT, 4, json!({"action":"setEnabled","enabled":false}))
        .await
        .unwrap();
    assert!(client.app.workbench_summaries().unwrap().is_empty());
    client
        .post(CHAT, 5, json!({"action":"setEnabled","enabled":true}))
        .await
        .unwrap();
    let state = Connection::open(client.fixture.paths.codex_home.join("state_5.sqlite")).unwrap();
    state
        .execute("UPDATE threads SET archived=1 WHERE id=?", [OTHER])
        .unwrap();
    assert!(client.app.workbench_summaries().unwrap().is_empty());
}

#[tokio::test]
async fn authenticated_explicit_creation_only_and_no_writes_while_disabled() {
    let client = Client::new().await;
    let path = client.fixture.paths.data_home.join("workbench.sqlite");
    let request = Request::get(format!("/api/workbench?threadId={CHAT}"))
        .body(Body::empty())
        .unwrap();
    assert_eq!(client.request(request).await.unwrap_err().status, 401);
    let input = json!({"threadId":CHAT,"revision":0,"action":"create"});
    let request = Request::post("/api/workbench")
        .header("cookie", &client.cookie)
        .header("host", "localhost")
        .header("origin", "https://other.invalid")
        .body(Body::from(input.to_string()))
        .unwrap();
    assert_eq!(client.request(request).await.unwrap_err().status, 403);
    assert!(client.get(CHAT).await.is_null());
    let create = json!({"action":"create"});
    let disable = json!({"action":"setEnabled","enabled":false});
    assert!(client.post(CHAT, 0, disable.clone()).await.is_err());
    assert!(client.post("chat", 0, create.clone()).await.is_err());
    let state = Connection::open(client.fixture.paths.codex_home.join("state_5.sqlite")).unwrap();
    for sql in [
        "UPDATE threads SET thread_source='subagent' WHERE id=?",
        "UPDATE threads SET thread_source='user',attached_thread_parent_id='parent' WHERE id=?",
        "UPDATE threads SET attached_thread_parent_id=NULL,archived=1 WHERE id=?",
    ] {
        state.execute(sql, [OTHER]).unwrap();
        let error = client.post(OTHER, 0, create.clone()).await.unwrap_err();
        assert_eq!(error.status, 403);
    }
    client.peer.reads.lock().await.get_mut(CREATED).unwrap()["thread"]["hostId"] = json!("remote");
    assert_eq!(
        client
            .post(CREATED, 0, create.clone())
            .await
            .unwrap_err()
            .status,
        403
    );
    assert!(!path.exists());
    let group = client.with_source().await;
    assert_eq!(client.post(CHAT, 0, create).await.unwrap_err().status, 409);
    let disabled = client.post(CHAT, 2, disable).await.unwrap();
    assert_eq!(disabled["sources"], group["sources"]);
    assert_eq!(disabled["enabled"], false);
    let task = json!({"action":"addTask","title":"复核","scope":"首页","acceptance":"准确"});
    assert_eq!(client.post(CHAT, 3, task).await.unwrap_err().status, 409);
    assert_eq!(client.get(CHAT).await, disabled);
    let enable = json!({"action":"setEnabled","enabled":true});
    let enabled = client.post(CHAT, 3, enable).await.unwrap();
    assert_eq!(enabled["enabled"], true);
    assert_eq!(enabled["revision"], 4);
    client.app.session.close().await;
    let offline = json!({"action":"setEnabled","enabled":false});
    assert_eq!(client.post(CHAT, 4, offline).await.unwrap_err().status, 503);
    assert_eq!(client.get(CHAT).await, enabled);
}

#[tokio::test]
async fn source_must_match_saved_user_turn_and_remain_verifiable_at_handoff() {
    let client = Client::new().await;
    let group = client.with_source().await;
    let source = &group["sources"][0]["id"];
    for invalid in [
        json!({"action":"addSource","turnId":"one","itemId":"u1"}),
        json!({"action":"addSource","turnId":"one","itemId":"u2"}),
        json!({"action":"addSource","turnId":"two","itemId":"u2","text":"手改"}),
        json!({"action":"addSource","turnId":"two","itemId":"u2","supersedes":"missing"}),
        json!({"action":"handoff","targetThreadId":OTHER,"sourceIds":[]}),
        json!({"action":"handoff","targetThreadId":OTHER,"sourceIds":["missing"]}),
    ] {
        assert_eq!(client.post(CHAT, 2, invalid).await.unwrap_err().status, 400);
    }
    let revise = json!({"action":"addSource","turnId":"two","itemId":"u2","supersedes":source});
    let revised = client.post(CHAT, 2, revise).await.unwrap();
    assert_eq!(revised["sources"][0], group["sources"][0]);
    assert_eq!(revised["sources"][1]["supersedes"], *source);
    let next = &revised["sources"][1]["id"];
    for ids in [json!([source]), json!([next, next])] {
        let action = json!({"action":"handoff","targetThreadId":OTHER,"sourceIds":ids});
        assert!(client.post(CHAT, 3, action).await.is_err());
    }
    let handoff = json!({"action":"handoff","targetThreadId":OTHER,"sourceIds":[source,next]});
    let history = client.history();
    for sql in [
        "UPDATE thread_items SET item_type='agentMessage' WHERE item_id='u1'",
        "UPDATE thread_items SET item_type='userMessage',
                item_json=json_set(item_json,'$.content[0].text','已改') WHERE item_id='u1'",
        "DELETE FROM thread_items WHERE item_id='u1'",
    ] {
        history.execute(sql, []).unwrap();
        assert!(client.post(CHAT, 3, handoff.clone()).await.is_err());
    }
    assert_eq!(client.get(CHAT).await, revised);
    assert!(client.get(OTHER).await.is_null());
}

#[tokio::test]
async fn independent_workers_keep_returned_delivery_and_review_the_exact_version() {
    let client = Client::new().await;
    let group = client.with_source().await;
    let source = &group["sources"][0]["id"];
    let task = |title: &str| json!({"action":"addTask","title":title,"scope":"首页","acceptance":"逐项核实"});
    let first = client.post(CHAT, 2, task("接口")).await.unwrap();
    let second = client.post(CHAT, 3, task("界面")).await.unwrap();
    let a = &first["tasks"][0]["id"];
    let b = &second["tasks"][1]["id"];
    let link = |task: &Value, worker: &str| json!({"action":"link","taskId":task,"targetThreadId":worker,"sourceIds":[source]});
    assert!(client.post(CHAT, 4, link(a, CHAT)).await.is_err());
    let mut invalid = link(a, OTHER);
    invalid["sourceIds"] = json!(["other-group"]);
    assert!(client.post(CHAT, 4, invalid).await.is_err());
    client.post(CHAT, 4, link(a, OTHER)).await.unwrap();
    assert!(client.post(CHAT, 5, link(a, OTHER)).await.is_err());
    let linked = client.post(CHAT, 5, link(b, CREATED)).await.unwrap();
    let a1 = &linked["tasks"][0]["attempts"][0]["id"];
    let b1 = &linked["tasks"][1]["attempts"][0]["id"];
    assert!(linked["tasks"][0]["attempts"][0].get("result").is_none());
    let deliver = |task: &Value, attempt: &Value, result: &str| {
        json!({"action":"deliver","taskId":task,"attemptId":attempt,"result":result,
               "evidence":"静态核对","unverified":"实机"})
    };
    let review = |task: &Value, attempt: &Value, decision: &str, feedback: &str| {
        json!({"action":"review","taskId":task,"attemptId":attempt,
               "decision":decision,"feedback":feedback})
    };
    assert!(client.post(CHAT, 6, deliver(a, b1, "误投")).await.is_err());
    assert!(client
        .post(CHAT, 6, review(a, a1, "accept", ""))
        .await
        .is_err());
    client.post(CHAT, 6, deliver(a, a1, "初版")).await.unwrap();
    assert!(client.post(CHAT, 7, deliver(a, a1, "覆盖")).await.is_err());
    assert!(client
        .post(CHAT, 7, review(a, a1, "return", ""))
        .await
        .is_err());
    client
        .post(CHAT, 7, review(a, a1, "return", "补证据"))
        .await
        .unwrap();
    let retry = client.post(CHAT, 8, link(a, OTHER)).await.unwrap();
    let a2 = &retry["tasks"][0]["attempts"][1]["id"];
    assert_ne!(a1, a2);
    client.post(CHAT, 9, deliver(a, a2, "新版")).await.unwrap();
    assert!(client
        .post(CHAT, 10, review(a, a1, "accept", ""))
        .await
        .is_err());
    client
        .post(CHAT, 10, review(a, a2, "accept", ""))
        .await
        .unwrap();
    client.post(CHAT, 11, deliver(b, b1, "界面")).await.unwrap();
    let done = client
        .post(CHAT, 12, review(b, b1, "accept", "通过"))
        .await
        .unwrap();
    let versions = &done["tasks"][0]["attempts"];
    assert_eq!(versions[0]["result"], "初版");
    assert_eq!(versions[0]["feedback"], "补证据");
    assert_eq!(versions[0]["decision"], "return");
    assert_eq!(versions[1]["result"], "新版");
    assert_eq!(versions[1]["decision"], "accept");
    assert_eq!(done["tasks"][1]["attempts"][0]["unverified"], "实机");
    assert!(client.post(CHAT, 13, link(a, OTHER)).await.is_err());
    assert_eq!(client.get(CHAT).await, done);
    assert!(client.peer.count("read_thread").await > 0);
    assert!(client.peer.calls.lock().await.iter().all(|call| {
        call["method"] == "tools/list"
            || (call["method"] == "tools/call"
                && call["params"]["tool"] == "read_thread"
                && call["params"]["arguments"]["hostId"] == "local")
    }));
}

#[tokio::test]
async fn three_handoffs_keep_pending_work_and_reject_previous_leaders_and_taken_targets() {
    let client = Client::new().await;
    let original = client.with_source().await;
    let first = &original["sources"][0]["id"];
    let revise = json!({"action":"addSource","turnId":"two","itemId":"u2","supersedes":first});
    let revised = client.post(CHAT, 2, revise).await.unwrap();
    let latest = &revised["sources"][1]["id"];
    let task = json!({"action":"addTask","title":"接口","scope":"本机","acceptance":"可查"});
    let group = client.post(CHAT, 3, task).await.unwrap();
    let id = &group["tasks"][0]["id"];
    let mut link = json!({"action":"link","taskId":id,"targetThreadId":OTHER,"sourceIds":[first]});
    assert!(client.post(CHAT, 4, link.clone()).await.is_err());
    link["sourceIds"] = json!([latest]);
    let pending = client.post(CHAT, 4, link).await.unwrap();
    let handoff = |target: &str| json!({"action":"handoff","targetThreadId":target,"sourceIds":[first,latest]});
    let create = json!({"action":"create"});
    let taken = client.post(CREATED, 0, create.clone()).await.unwrap();
    assert_eq!(
        client
            .post(CHAT, 5, handoff(CREATED))
            .await
            .unwrap_err()
            .status,
        409
    );
    assert_eq!(client.get(CHAT).await, pending);
    assert_eq!(client.get(CREATED).await, taken);

    let attempt = &pending["tasks"][0]["attempts"][0]["id"];
    let dispatch =
        json!({"action":"dispatch","confirm":"send-task","taskId":id,"attemptId":attempt});
    let mut leader = CHAT;
    for (i, next) in NEXT.into_iter().enumerate() {
        let revision = 5 + i as u64;
        let moved = client.post(leader, revision, handoff(next)).await.unwrap();
        assert_eq!(moved["threadId"], next);
        assert_eq!(moved["id"], original["id"]);
        assert_eq!(moved["sources"], revised["sources"]);
        assert_eq!(moved["tasks"], pending["tasks"]);
        assert_eq!(moved["handoffs"][i]["from"], leader);
        assert_eq!(moved["handoffs"][i]["to"], next);
        assert_eq!(client.get(next).await, moved);
        assert_eq!(client.get(CHAT).await, moved);
        // 旧主读得到新版本和有效的任务编号，仍不能以旧主身份派发。
        assert_eq!(
            client
                .post(leader, revision + 1, dispatch.clone())
                .await
                .unwrap_err()
                .status,
            409
        );
        assert_eq!(client.peer.count("send_message_to_thread").await, 0);
        assert_eq!(client.get(next).await, moved);
        let disable = json!({"action":"setEnabled","enabled":false});
        assert_eq!(
            client
                .post(leader, revision + 1, disable)
                .await
                .unwrap_err()
                .status,
            409
        );
        assert_eq!(
            client
                .post(leader, 0, create.clone())
                .await
                .unwrap_err()
                .status,
            409
        );
        leader = next;
    }
    let late = json!({"action":"deliver","taskId":id,"attemptId":attempt,
                      "result":"原执行对话的交付","evidence":"核对记录","unverified":""});
    let delivered = client.post(leader, 8, late).await.unwrap();
    assert_eq!(delivered["tasks"][0]["attempts"][0]["threadId"], OTHER);
    assert_eq!(delivered["handoffs"].as_array().unwrap().len(), 3);
}

#[tokio::test]
async fn concurrent_changes_commit_once_and_stale_replay_cannot_overwrite() {
    let client = Client::new().await;
    client.with_source().await;
    let one = json!({"action":"addTask","title":"甲","scope":"首页","acceptance":"准确"});
    let two = json!({"action":"addTask","title":"乙","scope":"首页","acceptance":"准确"});
    let (a, b) = tokio::join!(client.post(CHAT, 2, one.clone()), client.post(CHAT, 2, two));
    let (saved, error) = match (a, b) {
        (Ok(group), Err(error)) | (Err(error), Ok(group)) => (group, error),
        _ => panic!("同一版本只能成功一次"),
    };
    assert_eq!(error.status, 409);
    assert_eq!(saved["revision"], 3);
    assert_eq!(saved["tasks"].as_array().unwrap().len(), 1);
    assert_eq!(client.post(CHAT, 2, one).await.unwrap_err().status, 409);
    assert_eq!(client.get(CHAT).await, saved);
}

#[tokio::test]
async fn missing_attachment_or_unconfirmed_target_blocks_handoff_without_losing_records() {
    let client = Client::new().await;
    let image = client.fixture.temp.path().join("evidence.png");
    std::fs::write(&image, b"fixture").unwrap();
    let history = client.history();
    let message = json!({"id":"u1","type":"userMessage","content":[
        {"type":"text","text":" 原始要求 \n第二行"},{"type":"localImage","path":image}
    ]});
    history
        .execute(
            "UPDATE thread_items SET item_json=? WHERE item_id='u1'",
            [message.to_string()],
        )
        .unwrap();
    let group = client.with_source().await;
    assert!(!group.to_string().contains("evidence.png"));
    let action = json!({"action":"handoff","targetThreadId":OTHER,
                        "sourceIds":[group["sources"][0]["id"]]});
    client.peer.reads.lock().await.get_mut(OTHER).unwrap()["thread"]["hostId"] = json!("remote");
    assert_eq!(
        client
            .post(CHAT, 2, action.clone())
            .await
            .unwrap_err()
            .status,
        403
    );
    client.peer.reads.lock().await.get_mut(OTHER).unwrap()["thread"]["hostId"] = json!("local");
    std::fs::remove_file(image).unwrap();
    assert_eq!(client.post(CHAT, 2, action).await.unwrap_err().status, 400);
    assert_eq!(client.get(CHAT).await, group);
}

impl Client {
    async fn linked_task(&self) -> Value {
        let source = self.with_source().await;
        let task = self.post(CHAT, 2, json!({
            "action":"addTask","title":"核对接口","scope":"仅检查首页","acceptance":"保留证据"
        })).await.unwrap();
        let linked = self
            .post(
                CHAT,
                3,
                json!({
                    "action":"link","taskId":task["tasks"][0]["id"],"targetThreadId":OTHER,
                    "sourceIds":[source["sources"][0]["id"]]
                }),
            )
            .await
            .unwrap();
        assert_eq!(self.peer.count("send_message_to_thread").await, 0);
        json!({"action":"dispatch","confirm":"send-task","taskId":linked["tasks"][0]["id"],
            "attemptId":linked["tasks"][0]["attempts"][0]["id"]})
    }

    async fn sent_prompt(&self) -> String {
        let calls = self.peer.calls.lock().await;
        let call = calls
            .iter()
            .find(|c| c["params"]["tool"] == "send_message_to_thread")
            .unwrap();
        let args = &call["params"]["arguments"];
        assert_eq!(args["threadId"], OTHER);
        args["prompt"].as_str().unwrap().to_owned()
    }

    fn record_turn(&self, id: &str, status: &str, prompt: &str, answer: &str) {
        let db = self.history();
        db.execute(
            "INSERT INTO thread_turns(thread_id,turn_id,status) VALUES (?,?,?)",
            params![OTHER, id, status],
        )
        .unwrap();
        let input = json!({"type":"userMessage","id":format!("input-{id}"),
            "content":[{"type":"text","text":prompt}]});
        let result = json!({"type":"agentMessage","id":format!("output-{id}"),
            "text":answer,"phase":"final_answer"});
        for item in [input, result] {
            db.execute(
                "INSERT INTO thread_items(thread_id,turn_id,item_id,item_type,item_json)
                VALUES (?,?,?,?,?)",
                params![
                    OTHER,
                    id,
                    item["id"].as_str(),
                    item["type"].as_str(),
                    item.to_string()
                ],
            )
            .unwrap();
        }
    }
}

fn collect(dispatch: &Value) -> Value {
    json!({"action":"collect","taskId":dispatch["taskId"],"attemptId":dispatch["attemptId"]})
}

impl Client {
    async fn stopped_task(&self) -> (Value, Value) {
        let dispatch = self.linked_task().await;
        self.post(CHAT, 4, dispatch.clone()).await.unwrap();
        self.record_turn(
            "limited",
            "failed",
            &self.sent_prompt().await,
            "不能当成交付",
        );
        self.history().execute(
            "UPDATE thread_turns SET rollout_ordinal=1, started_at=95, completed_at=100, error_json=? WHERE turn_id='limited'",
            [json!({"message":"当前会话已达 100 轮上限，请新开会话继续","details":"private-error"}).to_string()],
        ).unwrap();
        self.history().execute("UPDATE thread_items SET rollout_ordinal=rowid, updated_at_ordinal=rowid WHERE turn_id='limited'", []).unwrap();
        self.history().execute(
            "INSERT INTO thread_items VALUES (?,'limited','step-1',2,?,'fileChange',2)",
            params![OTHER, json!({"id":"step-1","type":"fileChange","status":"completed","changes":["private-code"]}).to_string()],
        ).unwrap();
        let mut reads = self.peer.reads.lock().await;
        reads.get_mut(OTHER).unwrap()["turns"] =
            json!([{"id":"limited","status":"failed","items":[]}]);
        reads.get_mut(CREATED).unwrap()["turns"] =
            json!([{"id":"ready","status":"completed","items":[]}]);
        drop(reads);
        let takeover = json!({"action":"takeover","taskId":dispatch["taskId"],"attemptId":dispatch["attemptId"],
            "targetThreadId":CREATED,"confirm":"existing-worker"});
        (dispatch, takeover)
    }
}

#[tokio::test]
async fn takeover_keeps_history_and_rejects_duplicate_stale_or_resent_work() {
    let client = Client::new().await;
    let (dispatch, takeover) = client.stopped_task().await;
    let collected = client.post(CHAT, 6, collect(&dispatch)).await.unwrap();
    assert_eq!(collected["supportsTakeover"], true);
    let stopped = &collected["tasks"][0]["attempts"][0]["dispatch"]["stop"];
    assert_eq!(stopped["turnLimit"], true);
    assert_eq!(
        stopped["lastCompleted"],
        json!({"kind":"fileChange","id":"step-1"})
    );
    assert!(!collected.to_string().contains("private-"));
    assert!(!json!(client.app.workbench_summaries().unwrap())
        .to_string()
        .contains("step-1"));
    let mut invalid = takeover.clone();
    invalid["confirm"] = json!("automatic");
    assert_eq!(client.post(CHAT, 7, invalid).await.unwrap_err().status, 400);
    let (a, b) = tokio::join!(
        client.post(CHAT, 7, takeover.clone()),
        client.post(CHAT, 7, takeover)
    );
    assert_ne!(a.is_ok(), b.is_ok(), "{a:?} {b:?}");
    let accepted = a.or(b).unwrap();
    assert_eq!(client.get(CHAT).await, accepted);
    let db = Connection::open(client.fixture.paths.data_home.join("workbench.sqlite")).unwrap();
    let format: u32 = db
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .unwrap();
    assert_eq!(format, 3);
    let attempts = &accepted["tasks"][0]["attempts"];
    assert_eq!(attempts.as_array().unwrap().len(), 2);
    assert_eq!(attempts[0]["dispatch"]["stop"], *stopped);
    assert_eq!(attempts[1]["threadId"], CREATED);
    assert_eq!(attempts[1]["continuedFrom"], dispatch["attemptId"]);
    assert_eq!(attempts[1]["sourceIds"], attempts[0]["sourceIds"]);
    assert!(attempts[1].get("dispatch").is_none());
    assert!(client.post(CHAT, 8, collect(&dispatch)).await.is_err());
    let mut replay = dispatch.clone();
    replay["attemptId"] = attempts[1]["id"].clone();
    assert!(client.post(CHAT, 8, replay).await.is_err());
    let mut delivery = json!({"action":"deliver","taskId":dispatch["taskId"],"attemptId":dispatch["attemptId"],
        "result":"已经处理","evidence":"隔离验证","unverified":""});
    assert!(client.post(CHAT, 8, delivery.clone()).await.is_err());
    delivery["attemptId"] = attempts[1]["id"].clone();
    client.post(CHAT, 8, delivery).await.unwrap();
    client
        .post(
            CHAT,
            9,
            json!({"action":"review","taskId":dispatch["taskId"],
        "attemptId":attempts[1]["id"],"decision":"accept","feedback":""}),
        )
        .await
        .unwrap();
    assert_eq!(client.peer.count("send_message_to_thread").await, 1);
    assert_eq!(client.peer.count("create_thread").await, 0);
}

#[tokio::test]
async fn takeover_keeps_one_successor_when_the_bridge_reopens() {
    let client = Client::new().await;
    let (dispatch, takeover) = client.stopped_task().await;
    client.post(CHAT, 6, collect(&dispatch)).await.unwrap();
    let saved = client.post(CHAT, 7, takeover.clone()).await.unwrap();
    assert_eq!(client.peer.count("send_message_to_thread").await, 1);
    drop(client.app);
    let reopened = Client::open(client.fixture).await;
    assert_eq!(reopened.get(CHAT).await, saved);
    assert_eq!(
        reopened.post(CHAT, 7, takeover).await.unwrap_err().status,
        409
    );
    let mut replay = dispatch;
    replay["attemptId"] = saved["tasks"][0]["attempts"][1]["id"].clone();
    assert_eq!(
        reopened.post(CHAT, 8, replay).await.unwrap_err().status,
        409
    );
    assert_eq!(reopened.get(CHAT).await, saved);
    assert_eq!(reopened.peer.count("send_message_to_thread").await, 0);
    assert_eq!(reopened.peer.count("create_thread").await, 0);
}

#[tokio::test]
async fn takeover_candidates_only_include_recent_same_project_user_references() {
    let client = Client::new().await;
    let (dispatch, _) = client.stopped_task().await;
    let home = &client.fixture.paths.codex_home;
    Connection::open(home.join("state_5.sqlite"))
        .unwrap()
        .execute("UPDATE threads SET recency_at_ms=110000", [])
        .unwrap();
    let mut settings = json!({
        "local-projects":{"project":{"name":"测试","rootPaths":["/fixture/project"]}},
        "thread-project-assignments":{}
    });
    let db = client.history();
    for (thread, start, kind) in [
        (CREATED, 101, "userMessage"),
        (NEXT[0], 99, "userMessage"),
        (NEXT[1], 102, "agentMessage"),
        (NEXT[2], 103, "userMessage"),
    ] {
        if thread != NEXT[2] {
            settings["thread-project-assignments"][thread] =
                json!({"projectKind":"local","projectId":"project"});
        }
        db.execute(
            "INSERT INTO thread_turns(thread_id, turn_id, started_at) VALUES (?,'ref',?)",
            params![thread, start],
        )
        .unwrap();
        let reference = json!({"id":"mention","type":kind,"content":[
            {"type":"inputText","text":format!("仅供参考 codex://threads/{OTHER} private-reference")}
        ]});
        db.execute(
            "INSERT INTO thread_items VALUES (?,'ref','mention',1,?,?,1)",
            params![thread, reference.to_string(), kind],
        )
        .unwrap();
    }
    std::fs::write(home.join(".codex-global-state.json"), settings.to_string()).unwrap();
    let checked = client.post(CHAT, 6, collect(&dispatch)).await.unwrap();
    assert_eq!(
        checked["tasks"][0]["attempts"][0]["dispatch"]["candidates"],
        json!([CREATED])
    );
    assert!(!checked.to_string().contains("private-reference"));
    let saved = client.get(CHAT).await;
    assert_eq!(saved["tasks"][0]["attempts"].as_array().unwrap().len(), 1);
    assert!(!saved.to_string().contains(CREATED));
    assert!(!json!(client.app.workbench_summaries().unwrap())
        .to_string()
        .contains(CREATED));
    assert_eq!(client.peer.count("send_message_to_thread").await, 1);
    assert_eq!(client.peer.count("create_thread").await, 0);
}

#[tokio::test]
async fn takeover_blocks_missing_or_changed_receipts_and_an_occupied_worker() {
    let client = Client::new().await;
    let (dispatch, takeover) = client.stopped_task().await;
    let checked = client.post(CHAT, 6, collect(&dispatch)).await.unwrap();
    let db = Connection::open(
        client
            .fixture
            .paths
            .data_home
            .join("workbench-operations/operations.sqlite"),
    )
    .unwrap();
    let original: String = db
        .query_row("SELECT receipt FROM operations", [], |row| row.get(0))
        .unwrap();
    db.execute(
        "UPDATE operations SET receipt=json_set(receipt,'$.turnId','other-turn')",
        [],
    )
    .unwrap();
    assert!(client.post(CHAT, 7, takeover.clone()).await.is_err());
    db.execute("UPDATE operations SET phase='unknown'", [])
        .unwrap();
    assert!(client.post(CHAT, 7, takeover.clone()).await.is_err());
    db.execute(
        "UPDATE operations SET phase='accepted',receipt=?",
        [original],
    )
    .unwrap();
    let id = checked["tasks"][0]["attempts"][0]["dispatch"]["requestId"]
        .as_str()
        .unwrap();
    db.execute("UPDATE operations SET id='unrelated'", [])
        .unwrap();
    let missing = client.post(CHAT, 7, takeover.clone()).await.unwrap_err();
    assert!(missing.message.contains("原派发回执无法确认"));
    db.execute("UPDATE operations SET id=?", [id]).unwrap();
    assert_eq!(client.get(CHAT).await["revision"], 7);
    let second = client
        .post(
            CHAT,
            7,
            json!({"action":"addTask","title":"另一任务","scope":"只读","acceptance":"检查"}),
        )
        .await
        .unwrap();
    client
        .post(
            CHAT,
            8,
            json!({"action":"link","taskId":second["tasks"][1]["id"],
        "targetThreadId":CREATED,"sourceIds":[checked["sources"][0]["id"]]}),
        )
        .await
        .unwrap();
    let error = client.post(CHAT, 9, takeover).await.unwrap_err();
    assert!(error.message.contains("未决任务"));
    assert_eq!(client.get(CHAT).await["revision"], 9);
    assert_eq!(client.peer.count("send_message_to_thread").await, 1);
}

#[tokio::test]
async fn takeover_does_not_claim_a_worker_with_unresolved_work_in_another_group() {
    let client = Client::new().await;
    let (dispatch, takeover) = client.stopped_task().await;
    client.post(CHAT, 6, collect(&dispatch)).await.unwrap();
    let leader = NEXT[0];
    let db = client.history();
    db.execute(
        "INSERT INTO thread_turns(thread_id,turn_id) VALUES (?,'one')",
        [leader],
    )
    .unwrap();
    db.execute(
        "INSERT INTO thread_items(thread_id,turn_id,item_id,item_type,item_json)
         SELECT ?,turn_id,item_id,item_type,item_json FROM thread_items WHERE thread_id=? AND item_id='u1'",
        params![leader, CHAT],
    )
    .unwrap();
    client
        .post(leader, 0, json!({"action":"create"}))
        .await
        .unwrap();
    let source = client
        .post(
            leader,
            1,
            json!({"action":"addSource","turnId":"one","itemId":"u1"}),
        )
        .await
        .unwrap();
    let task = client
        .post(
            leader,
            2,
            json!({"action":"addTask","title":"另一组","scope":"首页","acceptance":"验收"}),
        )
        .await
        .unwrap();
    let linked = client
        .post(
            leader,
            3,
            json!({"action":"link","taskId":task["tasks"][0]["id"],
            "targetThreadId":CREATED,"sourceIds":[source["sources"][0]["id"]]}),
        )
        .await
        .unwrap();
    let error = client.post(CHAT, 7, takeover).await.unwrap_err();
    assert!(error.message.contains("未决任务"));
    assert_eq!(client.get(CHAT).await["revision"], 7);
    let db = Connection::open(client.fixture.paths.data_home.join("workbench.sqlite")).unwrap();
    let format: u32 = db
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .unwrap();
    assert_eq!(format, 2, "接手撤销时，工作台格式也要回滚");
    assert_eq!(client.get(leader).await, linked);
    assert_eq!(client.peer.count("send_message_to_thread").await, 1);
    assert_eq!(client.peer.count("create_thread").await, 0);
}

#[tokio::test]
async fn takeover_rechecks_live_questions_and_terminal_turn_before_recording() {
    let client = Client::new().await;
    let (dispatch, takeover) = client.stopped_task().await;
    let checked = client.post(CHAT, 6, collect(&dispatch)).await.unwrap();
    for (id, turns, reason) in [
        (CREATED, json!([]), "已完成轮次"),
        (
            CREATED,
            json!([{"id":"ready","status":"completed","items":[
                {"id":"q","type":"agentMessage","questions":[{"title":"待回答"}]}
            ]}]),
            "尚未空闲",
        ),
        (
            OTHER,
            json!([{"id":"limited","status":"interrupted","items":[]}]),
            "末轮已变化",
        ),
    ] {
        let previous = client.peer.reads.lock().await.get_mut(id).unwrap()["turns"].take();
        client.peer.reads.lock().await.get_mut(id).unwrap()["turns"] = turns;
        let error = client.post(CHAT, 7, takeover.clone()).await.unwrap_err();
        assert!(error.message.contains(reason), "{}", error.message);
        client.peer.reads.lock().await.get_mut(id).unwrap()["turns"] = previous;
    }
    client
        .history()
        .execute(
            "UPDATE thread_turns SET error_json=NULL WHERE turn_id='limited'",
            [],
        )
        .unwrap();
    let error = client.post(CHAT, 7, takeover).await.unwrap_err();
    assert!(error.message.contains("原轮次证据已变化"));
    assert_eq!(client.get(CHAT).await["revision"], checked["revision"]);
    assert_eq!(client.peer.count("send_message_to_thread").await, 1);
    assert_eq!(client.peer.count("create_thread").await, 0);
}

#[tokio::test]
async fn takeover_rechecks_project_turn_sources_and_unresolved_operations() {
    let client = Client::new().await;
    let (dispatch, takeover) = client.stopped_task().await;
    let checked = client.post(CHAT, 6, collect(&dispatch)).await.unwrap();
    for (id, field, value, restore) in [
        (CREATED, "projectId", "unrelated", "project"),
        (CREATED, "status", "active", "idle"),
        (OTHER, "status", "active", "idle"),
    ] {
        client.peer.reads.lock().await.get_mut(id).unwrap()["thread"][field] = json!(value);
        assert!(client.post(CHAT, 7, takeover.clone()).await.is_err());
        client.peer.reads.lock().await.get_mut(id).unwrap()["thread"][field] = json!(restore);
    }
    let db = Connection::open(client.fixture.paths.data_home.join("operations.sqlite")).unwrap();
    db.execute(
        "INSERT INTO operations(owner,id,hash,instance,target,kind,phase,updated)
        VALUES ('phone','unsure','hash','fixture',?,'message','unknown',0)",
        [OTHER],
    )
    .unwrap();
    assert!(client.post(CHAT, 7, takeover.clone()).await.is_err());
    db.execute("UPDATE operations SET closed=1 WHERE id='unsure'", [])
        .unwrap();
    db.execute(
        "INSERT INTO operations(owner,id,hash,instance,target,kind,phase,receipt,updated)
        VALUES ('phone','initial','hash','fixture','new:project','create','accepted',?,0)",
        [json!({"threadId":CREATED,"firstTurnAccepted":false}).to_string()],
    )
    .unwrap();
    assert!(client.post(CHAT, 7, takeover.clone()).await.is_err());
    db.execute(
        "UPDATE operations SET receipt=json_remove(receipt,'$.firstTurnAccepted') WHERE id='initial'",
        [],
    )
    .unwrap();
    let missing = client.post(CHAT, 7, takeover.clone()).await.unwrap_err();
    assert!(missing.message.contains("首轮尚未确认"));
    db.execute("DELETE FROM operations WHERE id='initial'", [])
        .unwrap();
    client.record_turn("later", "completed", "新一轮", "完成");
    assert!(client.post(CHAT, 7, takeover.clone()).await.is_err());
    client
        .history()
        .execute("DELETE FROM thread_turns WHERE turn_id='later'", [])
        .unwrap();
    client
        .post(
            CHAT,
            7,
            json!({"action":"addSource","turnId":"two","itemId":"u2",
        "supersedes":checked["sources"][0]["id"]}),
        )
        .await
        .unwrap();
    assert!(client.post(CHAT, 8, takeover).await.is_err());
    assert_eq!(client.get(CHAT).await["revision"], 8);
    assert_eq!(client.peer.count("send_message_to_thread").await, 1);
}

#[tokio::test]
async fn takeover_requires_terminal_limit_on_exact_turn_without_pending_steps() {
    let client = Client::new().await;
    let (dispatch, takeover) = client.stopped_task().await;
    let db = client.history();
    db.execute(
        "INSERT INTO thread_items VALUES (?,'limited','tool',3,?,'commandExecution',3)",
        params![
            OTHER,
            json!({"id":"tool","type":"commandExecution","status":"inProgress"}).to_string()
        ],
    )
    .unwrap();
    let pending = client.post(CHAT, 6, collect(&dispatch)).await.unwrap();
    assert_eq!(
        pending["tasks"][0]["attempts"][0]["dispatch"]["stop"]["pending"]["id"],
        "tool"
    );
    assert!(client.post(CHAT, 7, takeover.clone()).await.is_err());
    db.execute("DELETE FROM thread_items WHERE item_id='tool'", [])
        .unwrap();
    db.execute(
        "UPDATE thread_turns SET status='interrupted' WHERE turn_id='limited'",
        [],
    )
    .unwrap();
    let stopped = client.post(CHAT, 7, collect(&dispatch)).await.unwrap();
    assert_eq!(
        stopped["tasks"][0]["attempts"][0]["dispatch"]["stop"]["turnLimit"],
        false
    );
    assert!(client.post(CHAT, 8, takeover.clone()).await.is_err());
    db.execute(
        "UPDATE thread_turns SET status='failed',error_json=? WHERE turn_id='limited'",
        [json!({"message":"429 Too Many Requests"}).to_string()],
    )
    .unwrap();
    client.record_turn("other", "failed", "另一个任务", "未完成");
    db.execute("UPDATE thread_turns SET rollout_ordinal=2,completed_at=101,error_json=? WHERE turn_id='other'",
        [json!({"message":"当前会话已达 100 轮上限，请新开会话继续"}).to_string()]).unwrap();
    let other = client.post(CHAT, 8, collect(&dispatch)).await.unwrap();
    let evidence = &other["tasks"][0]["attempts"][0]["dispatch"]["stop"];
    assert_eq!(evidence["turnLimit"], false);
    assert_eq!(evidence["latest"], false);
    assert!(client.post(CHAT, 9, takeover).await.is_err());
    assert_eq!(client.peer.count("send_message_to_thread").await, 1);
}

#[tokio::test]
async fn workbench_format_upgrade_preserves_dispatch_across_incompatible_reader() {
    let client = Client::new().await;
    let dispatch = client.linked_task().await;
    let path = client.fixture.paths.data_home.join("workbench.sqlite");
    let db = Connection::open(&path).unwrap();
    let version = || {
        db.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
            .unwrap()
    };
    assert_eq!(version(), 1);
    let original = client.get(CHAT).await;
    assert!(client.post(CHAT, 3, dispatch.clone()).await.is_err());
    assert_eq!(version(), 1);
    let sent = client.post(CHAT, 4, dispatch.clone()).await.unwrap();
    assert_eq!(version(), 2);
    assert_eq!(sent["sources"], original["sources"]);
    assert_eq!(
        sent["tasks"][0]["attempts"][0]["dispatch"]["phase"],
        "accepted"
    );

    // 模拟当前读写端遇到更高版本。恢复兼容版本后必须能按原编号回收，不能重新投递。
    db.pragma_update(None, "user_version", 4).unwrap();
    assert_eq!(client.app.workbench_group(CHAT).err().unwrap().status, 503);
    assert_eq!(client.app.workbench_summaries().unwrap_err().status, 503);
    assert_eq!(
        client
            .post(CHAT, 6, collect(&dispatch))
            .await
            .unwrap_err()
            .status,
        503
    );
    assert_eq!(
        client
            .post(NEXT[0], 0, json!({"action":"create"}))
            .await
            .unwrap_err()
            .status,
        503
    );
    assert_eq!(version(), 4);
    db.pragma_update(None, "user_version", 2).unwrap();
    drop(db);
    assert_eq!(client.get(CHAT).await, sent);
    assert!(client.post(CHAT, 6, dispatch.clone()).await.is_err());
    client.record_turn(
        "original",
        "completed",
        &client.sent_prompt().await,
        "保留的交付",
    );
    let recovered = client.post(CHAT, 6, collect(&dispatch)).await.unwrap();
    let attempt = &recovered["tasks"][0]["attempts"][0];
    assert_eq!(attempt["result"], "保留的交付");
    assert_eq!(
        attempt["dispatch"]["requestId"],
        sent["tasks"][0]["attempts"][0]["dispatch"]["requestId"]
    );
    assert_eq!(client.peer.count("send_message_to_thread").await, 1);
}

#[tokio::test]
async fn remote_task_binds_confirmed_project_and_collects_one_original_dispatch() {
    let client = Client::new().await;
    let mut send = client.linked_task().await;
    let path = "/api/workbench/task";
    let url = format!(
        "{path}?threadId={CHAT}&taskId={}",
        send["taskId"].as_str().unwrap()
    );
    let read = || {
        Request::get(&url)
            .header("cookie", &client.cookie)
            .body(Body::empty())
            .unwrap()
    };
    let write = |input: &Value| {
        Request::post(path)
            .header("cookie", &client.cookie)
            .header("x-codex-mobile-contract", "2")
            .body(Body::from(input.to_string()))
            .unwrap()
    };
    let task = |request| async {
        let response = client.app.route(request, None).await?;
        let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
        assert!(!String::from_utf8_lossy(&bytes).contains("原始要求"));
        Result::<Value>::Ok(serde_json::from_slice(&bytes).unwrap())
    };
    let preview = task(read()).await.unwrap();
    assert_eq!(preview["workerId"], OTHER);
    assert_eq!(preview["projectId"], "project");
    assert_eq!(preview["attemptId"], send["attemptId"]);
    assert_eq!(preview["sourceCount"], 1);
    assert!(preview.get("requestId").is_none());
    send["threadId"] = json!(CHAT);
    send["revision"] = preview["revision"].clone();
    assert_eq!(task(write(&send)).await.unwrap_err().status, 400);
    send["expectedProjectId"] = json!("other");
    assert_eq!(task(write(&send)).await.unwrap_err().status, 409);
    assert_eq!(client.peer.count("send_message_to_thread").await, 0);
    send["expectedProjectId"] = preview["projectId"].clone();
    let (left, right) = tokio::join!(task(write(&send)), task(write(&send)));
    assert_ne!(left.is_ok(), right.is_ok());
    let receipt = task(read()).await.unwrap();
    assert_eq!(receipt["phase"], "accepted");
    assert!(receipt.get("result").is_none());
    assert!(receipt["requestId"].is_string());
    let prompt = client.sent_prompt().await;
    client.record_turn("remote", "completed", &prompt, "隔离执行结果");
    let mut check = collect(&send);
    check["threadId"] = json!(CHAT);
    check["revision"] = receipt["revision"].clone();
    let delivery = task(write(&check)).await.unwrap();
    assert_eq!(delivery["phase"], "completed");
    assert_eq!(delivery["result"], "隔离执行结果");
    assert_eq!(delivery["requestId"], receipt["requestId"]);
    assert_eq!(task(write(&check)).await.unwrap_err().status, 409);
    assert_eq!(client.peer.count("send_message_to_thread").await, 1);
    assert_eq!(client.peer.count("create_thread").await, 0);
}

#[tokio::test]
async fn dispatch_requires_manual_confirmation_and_verified_idle_project() {
    let client = Client::new().await;
    assert_eq!(client.app.session.capabilities()["workbenchDispatch"], true);
    let dispatch = client.linked_task().await;
    for (field, value) in [
        ("confirm", json!("automatic")),
        ("_meta", json!({"threadId":CHAT,"sessionId":"claimed"})),
        ("targetThreadId", json!(CREATED)),
        ("prompt", json!("替换已登记原文")),
        ("requestId", json!("forged-client-id")),
    ] {
        let mut invalid = dispatch.clone();
        invalid[field] = value;
        assert_eq!(client.post(CHAT, 4, invalid).await.unwrap_err().status, 400);
    }
    for (field, value, restore) in [
        ("projectId", "other-project", "project"),
        ("status", "active", "idle"),
        ("hostId", "remote", "local"),
    ] {
        client.peer.reads.lock().await.get_mut(OTHER).unwrap()["thread"][field] = json!(value);
        assert!(client.post(CHAT, 4, dispatch.clone()).await.is_err());
        client.peer.reads.lock().await.get_mut(OTHER).unwrap()["thread"][field] = json!(restore);
    }
    let db = Connection::open(client.fixture.paths.data_home.join("operations.sqlite")).unwrap();
    db.execute(
        "INSERT INTO operations(owner,id,hash,instance,target,kind,phase,receipt,updated)
        VALUES ('phone','initial','hash','fixture','new:project','create','accepted',?,0)",
        [json!({"threadId":OTHER,"firstTurnAccepted":false}).to_string()],
    )
    .unwrap();
    assert!(client.post(CHAT, 4, dispatch.clone()).await.is_err());
    db.execute("DELETE FROM operations WHERE id='initial'", [])
        .unwrap();
    let source = client.get(CHAT).await["sources"][0]["id"].clone();
    client
        .post(
            CHAT,
            4,
            json!({"action":"addSource","turnId":"two","itemId":"u2",
        "supersedes":source}),
        )
        .await
        .unwrap();
    assert!(client.post(CHAT, 5, dispatch).await.is_err());
    assert_eq!(client.peer.count("send_message_to_thread").await, 0);
    assert_eq!(client.peer.count("create_thread").await, 0);
    assert_eq!(client.get(CHAT).await["revision"], 5);
}

#[tokio::test]
async fn dispatch_checks_the_desktop_catalog_when_thread_reads_omit_the_project() {
    let client = Client::new().await;
    let dispatch = client.linked_task().await;
    // 桌面单聊读取可省略项目，仅目录携带真实归属。相同的工作目录不能替代项目编号。
    for id in [CHAT, OTHER] {
        let mut reads = client.peer.reads.lock().await;
        let thread = &mut reads.get_mut(id).unwrap()["thread"];
        thread.as_object_mut().unwrap().remove("projectId");
        thread["status"] = json!({"type":"idle"});
        thread["cwd"] = json!("/fixture/project");
    }
    assert_eq!(
        client
            .post(CHAT, 4, dispatch.clone())
            .await
            .unwrap_err()
            .status,
        403
    );
    *client.peer.catalog.lock().await = vec![
        json!({"kind":"codex","hostId":"local","id":CHAT,"projectId":"official"}),
        json!({"kind":"codex","hostId":"local","id":OTHER,"projectId":"other"}),
    ];
    assert_eq!(
        client
            .post(CHAT, 4, dispatch.clone())
            .await
            .unwrap_err()
            .status,
        403
    );
    assert_eq!(client.peer.count("send_message_to_thread").await, 0);
    client.peer.catalog.lock().await[1]["projectId"] = json!("official");
    let sent = client.post(CHAT, 4, dispatch).await.unwrap();
    let receipt = &sent["tasks"][0]["attempts"][0]["dispatch"];
    assert_eq!(receipt["projectId"], "official");
    assert_eq!(receipt["phase"], "accepted");
    assert_eq!(client.peer.count("send_message_to_thread").await, 1);
}

#[tokio::test]
async fn dispatch_uses_the_updated_leader_project_when_loading_the_worker() {
    let client = Client::new().await;
    let dispatch = client.linked_task().await;
    // 只有执行对话需要补查，返回的同页目录也更新了主对话的项目。
    client.peer.reads.lock().await.get_mut(OTHER).unwrap()["thread"]
        .as_object_mut()
        .unwrap()
        .remove("projectId");
    *client.peer.catalog.lock().await = vec![
        json!({"kind":"codex","hostId":"local","id":CHAT,"projectId":"moved"}),
        json!({"kind":"codex","hostId":"local","id":OTHER,"projectId":"project"}),
    ];
    assert_eq!(
        client.post(CHAT, 4, dispatch).await.unwrap_err().status,
        403
    );
    assert_eq!(client.peer.count("send_message_to_thread").await, 0);
    assert_eq!(client.get(CHAT).await["revision"], 4);
}

#[tokio::test]
async fn dispatch_matches_exact_input_and_turn_after_handoff_and_needs_review() {
    let client = Client::new().await;
    let dispatch = client.linked_task().await;
    let sent = client.post(CHAT, 4, dispatch.clone()).await.unwrap();
    let receipt = &sent["tasks"][0]["attempts"][0]["dispatch"];
    assert_eq!(receipt["phase"], "accepted");
    assert_eq!(receipt["leaderThreadId"], CHAT);
    assert_eq!(receipt["projectId"], "project");
    let prompt = client.sent_prompt().await;
    for fragment in [
        " 原始要求 \n第二行",
        "仅检查首页",
        "保留证据",
        receipt["requestId"].as_str().unwrap(),
    ] {
        assert!(prompt.contains(fragment));
    }
    assert!(client.post(CHAT, 6, dispatch.clone()).await.is_err());
    let mut fake = collect(&dispatch);
    fake["action"] = json!("deliver");
    fake["result"] = json!("自报成功");
    fake["evidence"] = json!("自报");
    fake["unverified"] = json!("");
    assert!(client.post(CHAT, 6, fake).await.is_err());
    let mut handoff = json!({"action":"handoff","targetThreadId":OTHER,
        "sourceIds":[sent["sources"][0]["id"]]});
    assert!(client.post(CHAT, 6, handoff.clone()).await.is_err());
    handoff["targetThreadId"] = json!(NEXT[0]);
    client.post(CHAT, 6, handoff).await.unwrap();
    assert_eq!(
        client
            .post(CHAT, 7, collect(&dispatch))
            .await
            .unwrap_err()
            .status,
        409
    );
    client.record_turn("actual", "inProgress", &prompt, "执行者的最终回复");
    client.record_turn("later", "completed", "无关的新消息", "误收的下一轮");
    let running = client.post(NEXT[0], 7, collect(&dispatch)).await.unwrap();
    let attempt = &running["tasks"][0]["attempts"][0];
    assert_eq!(attempt["dispatch"]["phase"], "running");
    let summary = client.app.workbench_summaries().unwrap();
    let task = &summary[0]["tasks"][0];
    assert_eq!(task["status"], "linked");
    assert_eq!(task["dispatchPhase"], "running");
    assert!(task.get("dispatch").is_none());
    assert!(!task
        .to_string()
        .contains(receipt["requestId"].as_str().unwrap()));
    assert_eq!(attempt["dispatch"]["turnId"], "actual");
    assert!(attempt.get("result").is_none());
    client
        .history()
        .execute(
            "UPDATE thread_turns SET status='completed' WHERE turn_id='actual'",
            [],
        )
        .unwrap();
    let done = client.post(NEXT[0], 8, collect(&dispatch)).await.unwrap();
    let summary = client.app.workbench_summaries().unwrap();
    assert_eq!(summary[0]["tasks"][0]["status"], "review");
    assert!(summary[0]["tasks"][0].get("dispatchPhase").is_none());
    let attempt = &done["tasks"][0]["attempts"][0];
    assert_eq!(attempt["result"], "执行者的最终回复");
    assert_eq!(attempt["dispatch"]["phase"], "completed");
    assert_eq!(attempt["dispatch"]["itemId"], "output-actual");
    assert!(attempt.get("decision").is_none());
    assert!(client.post(NEXT[0], 9, collect(&dispatch)).await.is_err());
    let review = json!({"action":"review","taskId":dispatch["taskId"],
        "attemptId":dispatch["attemptId"],"decision":"accept","feedback":""});
    client.post(NEXT[0], 9, review).await.unwrap();
    assert_eq!(client.peer.count("send_message_to_thread").await, 1);
}

#[tokio::test]
async fn independent_dispatch_and_receipt_check_share_the_workbench_ledger() {
    use std::sync::atomic::Ordering;

    let client = Client::new().await;
    let first = client.linked_task().await;
    let group = client
        .post(
            CHAT,
            4,
            json!({
                "action":"addTask","title":"核对回执","scope":"结果","acceptance":"逐一匹配"
            }),
        )
        .await
        .unwrap();
    let linked = client
        .post(
            CHAT,
            5,
            json!({
                "action":"link","taskId":group["tasks"][1]["id"],"targetThreadId":CREATED,
                "sourceIds":[group["sources"][0]["id"]]
            }),
        )
        .await
        .unwrap();
    let second = json!({"action":"dispatch","confirm":"send-task",
        "taskId":linked["tasks"][1]["id"],"attemptId":linked["tasks"][1]["attempts"][0]["id"]});
    client.peer.hold_sends.store(true, Ordering::Release);
    let (sent, saved) = tokio::join!(client.post(CHAT, 6, first.clone()), async {
        client.peer.wait_calls("send_message_to_thread", 1).await;
        let pending = client.get(CHAT).await;
        assert_eq!(pending["revision"], 7);
        assert_eq!(
            client
                .post(CHAT, 6, second.clone())
                .await
                .unwrap_err()
                .status,
            409
        );
        // 第一条继续等回执，只让后续独立发送立即返回。
        client.peer.hold_sends.store(false, Ordering::Release);
        let other = client.post(CHAT, 7, second).await.unwrap();
        assert_eq!(
            other["tasks"][1]["attempts"][0]["dispatch"]["phase"],
            "accepted"
        );
        let checked = client.post(CHAT, 9, collect(&first)).await.unwrap();
        assert_eq!(checked["tasks"][0], pending["tasks"][0]);
        assert_eq!(
            checked["tasks"][0]["attempts"][0]["dispatch"]["phase"],
            "unknown"
        );
        assert_eq!(client.peer.count("send_message_to_thread").await, 2);
        client.peer.release_sends.add_permits(1);
        checked
    });
    // 第一条的旧版本不能覆盖第二条，沿原编号核对即可找回。
    assert_eq!(sent.unwrap_err().status, 409);
    let recovered = client
        .post(CHAT, saved["revision"].as_u64().unwrap(), collect(&first))
        .await
        .unwrap();
    let receipt = &recovered["tasks"][0]["attempts"][0]["dispatch"];
    assert_eq!(
        receipt["requestId"],
        saved["tasks"][0]["attempts"][0]["dispatch"]["requestId"]
    );
    assert_eq!(receipt["phase"], "accepted");
    assert_eq!(recovered["tasks"][1], saved["tasks"][1]);
    assert_eq!(client.peer.count("send_message_to_thread").await, 2);
    assert_eq!(client.peer.count("create_thread").await, 0);
}

#[tokio::test]
async fn concurrent_change_recovers_accepted_receipt_without_sending_again() {
    use std::sync::atomic::Ordering;
    let client = Client::new().await;
    let dispatch = client.linked_task().await;
    client.peer.hold_sends.store(true, Ordering::Release);
    let (sent, ()) = tokio::join!(client.post(CHAT, 4, dispatch.clone()), async {
        client.peer.wait_calls("send_message_to_thread", 1).await;
        let pending = client.get(CHAT).await;
        assert_eq!(pending["revision"], 5);
        assert_eq!(
            pending["tasks"][0]["attempts"][0]["dispatch"]["phase"],
            "unknown"
        );
        assert!(client.post(CHAT, 4, dispatch.clone()).await.is_err());
        assert!(client.post(CHAT, 5, dispatch.clone()).await.is_err());
        let handoff = json!({"action":"handoff","targetThreadId":NEXT[0],
            "sourceIds":[pending["sources"][0]["id"]]});
        assert!(client.post(CHAT, 5, handoff).await.is_err());
        client
            .post(CHAT, 5, json!({"action":"setEnabled","enabled":false}))
            .await
            .unwrap();
        client.peer.release_sends.add_permits(1);
    });
    assert_eq!(sent.unwrap_err().status, 409);
    assert!(client.post(CHAT, 6, dispatch.clone()).await.is_err());
    client
        .post(CHAT, 6, json!({"action":"setEnabled","enabled":true}))
        .await
        .unwrap();
    let recovered = client.post(CHAT, 7, collect(&dispatch)).await.unwrap();
    assert_eq!(
        recovered["tasks"][0]["attempts"][0]["dispatch"]["phase"],
        "accepted"
    );
    assert_eq!(client.peer.count("send_message_to_thread").await, 1);
}

#[tokio::test]
async fn wrong_native_target_stays_unknown_even_when_ledger_entry_is_missing() {
    let client = Client::new().await;
    let dispatch = client.linked_task().await;
    *client.peer.send_reply.lock().await =
        Some(json!({"success":true,"structuredContent":{"threadId":CREATED}}));
    let sent = client.post(CHAT, 4, dispatch.clone()).await.unwrap();
    assert_eq!(
        sent["tasks"][0]["attempts"][0]["dispatch"]["phase"],
        "unknown"
    );
    let db = Connection::open(
        client
            .fixture
            .paths
            .data_home
            .join("workbench-operations/operations.sqlite"),
    )
    .unwrap();
    db.execute("DELETE FROM operations", []).unwrap();
    let pending = client.post(CHAT, 6, collect(&dispatch)).await.unwrap();
    let attempt = &pending["tasks"][0]["attempts"][0];
    assert_eq!(attempt["dispatch"]["phase"], "unknown");
    assert!(attempt.get("result").is_none());
    let summary = client.app.workbench_summaries().unwrap();
    assert_eq!(summary[0]["tasks"][0]["status"], "linked");
    assert_eq!(summary[0]["tasks"][0]["dispatchPhase"], "unknown");
    assert!(client
        .post(CHAT, pending["revision"].as_u64().unwrap(), dispatch)
        .await
        .is_err());
    assert_eq!(client.peer.count("send_message_to_thread").await, 1);
}

#[tokio::test]
async fn failed_dispatch_allows_only_a_reviewed_return_and_a_fresh_attempt() {
    let client = Client::new().await;
    let dispatch = client.linked_task().await;
    let sent = client.post(CHAT, 4, dispatch.clone()).await.unwrap();
    let prompt = client.sent_prompt().await;
    client.record_turn("failed", "failed", &prompt, "失败轮的文字不能当作交付");
    let failed = client.post(CHAT, 6, collect(&dispatch)).await.unwrap();
    let first = &failed["tasks"][0]["attempts"][0];
    assert_eq!(first["dispatch"]["phase"], "failed");
    assert!(first.get("result").is_none());
    let summary = client.app.workbench_summaries().unwrap();
    assert_eq!(summary[0]["tasks"][0]["status"], "linked");
    assert_eq!(summary[0]["tasks"][0]["dispatchPhase"], "failed");
    let mut review = json!({"action":"review","taskId":dispatch["taskId"],
        "attemptId":dispatch["attemptId"],"decision":"accept","feedback":"补充验证"});
    assert!(client.post(CHAT, 7, review.clone()).await.is_err());
    review["decision"] = json!("return");
    client.post(CHAT, 7, review).await.unwrap();
    let summary = client.app.workbench_summaries().unwrap();
    assert_eq!(summary[0]["tasks"][0]["status"], "returned");
    assert!(summary[0]["tasks"][0].get("dispatchPhase").is_none());
    let new_link = json!({"action":"link","taskId":dispatch["taskId"],"targetThreadId":CREATED,
        "sourceIds":[sent["sources"][0]["id"]]});
    let linked = client.post(CHAT, 8, new_link).await.unwrap();
    assert!(client.post(CHAT, 9, dispatch.clone()).await.is_err());
    assert!(client.post(CHAT, 9, collect(&dispatch)).await.is_err());
    let mut retry = dispatch.clone();
    retry["attemptId"] = linked["tasks"][0]["attempts"][1]["id"].clone();
    let resent = client.post(CHAT, 9, retry).await.unwrap();
    let attempts = &resent["tasks"][0]["attempts"];
    assert_eq!(attempts[0]["dispatch"], first["dispatch"]);
    assert_eq!(attempts[0]["decision"], "return");
    assert_eq!(attempts[1]["dispatch"]["phase"], "accepted");
    let summary = client.app.workbench_summaries().unwrap();
    assert_eq!(summary[0]["tasks"][0]["dispatchPhase"], "accepted");
    assert_ne!(
        attempts[0]["dispatch"]["requestId"],
        attempts[1]["dispatch"]["requestId"]
    );
    assert_eq!(client.peer.count("send_message_to_thread").await, 2);
}

#[tokio::test]
async fn ambiguous_turns_and_commentary_cannot_become_deliveries() {
    let client = Client::new().await;
    let dispatch = client.linked_task().await;
    client.post(CHAT, 4, dispatch.clone()).await.unwrap();
    let prompt = client.sent_prompt().await;
    client.record_turn("original", "completed", &prompt, "仅有过程");
    client.record_turn("duplicate", "completed", &prompt, "另一条回复");
    let before = client.get(CHAT).await;
    assert_eq!(
        client
            .post(CHAT, 6, collect(&dispatch))
            .await
            .unwrap_err()
            .status,
        400
    );
    assert_eq!(client.get(CHAT).await, before);
    let db = client.history();
    db.execute(
        "UPDATE thread_items SET item_json=json_set(item_json,'$.content[0].text','不同的用户输入')
        WHERE turn_id='duplicate' AND item_type='userMessage'",
        [],
    )
    .unwrap();
    db.execute(
        "UPDATE thread_items SET item_json=json_set(item_json,'$.phase','commentary')
        WHERE turn_id='original' AND item_type='agentMessage'",
        [],
    )
    .unwrap();
    let completed = client.post(CHAT, 6, collect(&dispatch)).await.unwrap();
    let attempt = &completed["tasks"][0]["attempts"][0];
    assert_eq!(attempt["dispatch"]["phase"], "completed");
    assert!(attempt.get("result").is_none());
    let summary = client.app.workbench_summaries().unwrap();
    assert_eq!(summary[0]["tasks"][0]["status"], "linked");
    assert_eq!(summary[0]["tasks"][0]["dispatchPhase"], "completed");
    let result =
        json!({"id":"final","type":"agentMessage","phase":"final_answer","text":"迟到的交付"});
    db.execute(
        "INSERT INTO thread_items(thread_id,turn_id,item_id,item_type,item_json)
        VALUES (?,'original','final','agentMessage',?)",
        params![OTHER, result.to_string()],
    )
    .unwrap();
    let done = client.post(CHAT, 7, collect(&dispatch)).await.unwrap();
    assert_eq!(done["tasks"][0]["attempts"][0]["result"], "迟到的交付");
    let summary = client.app.workbench_summaries().unwrap();
    assert_eq!(summary[0]["tasks"][0]["status"], "review");
    assert!(summary[0]["tasks"][0].get("dispatchPhase").is_none());
    assert_eq!(client.peer.count("send_message_to_thread").await, 1);
}
