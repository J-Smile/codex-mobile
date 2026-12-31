use crate::{auth::RelayPhone, control_regression::desktop, http::Bridge, test_support as support};

use axum::{
    body::{to_bytes, Body},
    http::Request,
};
use codex_mobile_bridge::desktop::{Desktop, QueueChange};
use serde_json::{json, Value};
use std::sync::Arc;
use std::{sync::atomic::Ordering, time::Duration};
use support::{official_thread, Fixture, MockDesktop, QueueDeleteGate};
use tokio::sync::oneshot;

const THREAD: &str = "00000000-0000-4000-8000-000000000038";
const TURN: &str = "turn-00000000-0000-4000-8000-000000000038";

async fn live(client: &Arc<Desktop>) -> tokio::sync::watch::Receiver<crate::desktop::LiveView> {
    let stream = client.subscribe(THREAD);
    client.snapshot(THREAD).await.unwrap();
    stream
}

fn rows() -> Vec<Value> {
    vec![
        json!({"id":"queued-before","clientUserMessageId":"client-before","input":[{"type":"text","text":"前一条","text_elements":[]}]}),
        json!({"id":"queued-selected","clientUserMessageId":"client-selected","input":[
            {"type":"text","text":"已编辑的正文🙂","text_elements":[{"byteRange":{"start":0,"end":3},"placeholder":"原始标记"}]},
            {"type":"localImage","path":"/fixture/image.png"},
            {"type":"skill","name":"fixture-skill","path":"/fixture/SKILL.md"}
        ]}),
        json!({"id":"queued-after","clientUserMessageId":"client-after","input":[{"type":"text","text":"后一条","text_elements":[]}]}),
    ]
}

fn send_body(queue: &Value) -> Value {
    json!({
        "action":"send",
        "revision":queue["revision"],
        "messageId":"queued-selected"
    })
}

fn send_change(queue: &Value) -> QueueChange {
    QueueChange::parse(send_body(queue)).unwrap()
}

async fn seed(mock: &MockDesktop, active: bool) -> Vec<Value> {
    mock.native_threads
        .lock()
        .await
        .push(support::native_thread(THREAD, json!("project")));
    mock.set_thread(THREAD, official_thread(THREAD, active))
        .await;
    let rows = rows();
    mock.queues.lock().await.insert(THREAD.into(), rows.clone());
    rows
}

async fn assert_no_interrupt_or_replay(mock: &MockDesktop) {
    assert_eq!(mock.count("turn/start").await, 0);
    assert_eq!(mock.count("turn/interrupt").await, 0);
    assert_eq!(mock.count("thread/queue/add").await, 0);
}

#[tokio::test]
async fn official_queue_start_rejects_active_and_pending_threads_without_consumption() {
    for active in [true, false] {
        let fixture = Fixture::new();
        let mock = MockDesktop::start_control_fixture(&fixture).await;
        let original = seed(&mock, active).await;
        if !active {
            mock.pending_turn_threads.lock().await.insert(THREAD.into());
        }
        let client = desktop(&fixture).await;
        let _stream = live(&client).await;
        let before = client.queue(THREAD).await.unwrap();
        let connection = client.session.connect().await.unwrap();
        let error = connection
            .rpc(
                "thread/queue/start",
                json!({"threadId":THREAD,"queuedSubmissionId":"queued-selected"}),
            )
            .await
            .unwrap_err();
        assert!(error.rpc_error.is_some());
        assert_eq!(
            error.message,
            "thread already has an active or pending turn"
        );
        assert_eq!(mock.queues.lock().await[THREAD], original);
        assert_eq!(client.queue(THREAD).await.unwrap(), before);
        assert_eq!(
            mock.threads.lock().await[THREAD]["thread"]["turns"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_no_interrupt_or_replay(&mock).await;
        client.close().await;
    }
}

#[tokio::test]
async fn active_queue_send_steers_original_input_and_consumes_only_selected_row() {
    let fixture = Fixture::new();
    let mock = MockDesktop::start_control_fixture(&fixture).await;
    let original = seed(&mock, true).await;
    let global_state = fixture.queue();
    let client = desktop(&fixture).await;
    let _stream = live(&client).await;
    let before = client.queue(THREAD).await.unwrap();
    let queue = client
        .update_queue(THREAD, send_change(&before))
        .await
        .unwrap();

    assert_ne!(queue["revision"], before["revision"]);
    assert_eq!(
        mock.queues.lock().await[THREAD],
        vec![original[0].clone(), original[2].clone()]
    );
    assert_eq!(queue["messages"][0]["id"], "queued-before");
    assert_eq!(queue["messages"][1]["id"], "queued-after");
    let calls = mock.calls.lock().await;
    let steer = calls
        .iter()
        .find(|call| call["method"] == "turn/steer")
        .unwrap();
    assert_eq!(
        steer["params"],
        json!({
            "threadId":THREAD,
            "expectedTurnId":TURN,
            "clientUserMessageId":original[1]["clientUserMessageId"],
            "input":original[1]["input"]
        })
    );
    let mutations = calls
        .iter()
        .filter_map(|call| {
            let method = call["method"].as_str()?;
            matches!(method, "turn/steer" | "thread/queue/delete").then_some(method)
        })
        .collect::<Vec<_>>();
    assert_eq!(mutations, ["turn/steer", "thread/queue/delete"]);
    drop(calls);
    let threads = mock.threads.lock().await;
    let turns = threads[THREAD]["thread"]["turns"].as_array().unwrap();
    assert_eq!(turns.len(), 1);
    assert_eq!(turns[0]["id"], TURN);
    assert_eq!(turns[0]["status"], "inProgress");
    assert_eq!(
        turns[0]["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|item| item["clientId"] == "client-selected")
            .count(),
        1
    );
    drop(threads);
    assert_eq!(mock.count("thread/queue/start").await, 0);
    assert_no_interrupt_or_replay(&mock).await;
    assert_eq!(fixture.queue(), global_state);
    client.close().await;
}

#[tokio::test]
async fn idle_queue_send_uses_atomic_official_start() {
    let fixture = Fixture::new();
    let mock = MockDesktop::start_control_fixture(&fixture).await;
    let original = seed(&mock, false).await;
    let client = desktop(&fixture).await;
    let _stream = live(&client).await;
    let before = client.queue(THREAD).await.unwrap();
    client
        .update_queue(THREAD, send_change(&before))
        .await
        .unwrap();
    assert_eq!(
        mock.queues.lock().await[THREAD],
        vec![original[0].clone(), original[2].clone()]
    );
    assert_eq!(mock.count("thread/queue/start").await, 1);
    assert_eq!(mock.count("turn/steer").await, 0);
    assert_eq!(mock.count("thread/queue/delete").await, 0);
    let threads = mock.threads.lock().await;
    let turns = threads[THREAD]["thread"]["turns"].as_array().unwrap();
    assert_eq!(turns.len(), 2);
    assert_eq!(turns[1]["items"][0]["content"], original[1]["input"]);
    assert_eq!(
        turns[1]["items"][0]["id"],
        original[1]["clientUserMessageId"]
    );
    drop(threads);
    assert_no_interrupt_or_replay(&mock).await;
    client.close().await;
}

#[tokio::test]
async fn provider_rejection_preserves_the_original_thread_and_queued_message() {
    for (active, method, kind, hint) in [
        (
            false,
            "thread/queue/start",
            "modelProviderPolicyConflict",
            "管理策略",
        ),
        (true, "turn/steer", "modelProviderMismatch", "不匹配"),
    ] {
        let fixture = Fixture::new();
        let mock = MockDesktop::start_control_fixture(&fixture).await;
        let original = seed(&mock, active).await;
        mock.threads.lock().await.get_mut(THREAD).unwrap()["thread"]["modelProvider"] =
            json!("private-b");
        let client = desktop(&fixture).await;
        *mock.provider_rejection.lock().await =
            Some(("thread/resume", "modelProviderNotConfigured"));
        let error = client.snapshot(THREAD).await.unwrap_err();
        assert!(error.message.contains("未配置"), "{}", error.message);
        assert!(!error.message.contains("private"));
        assert_eq!(mock.count("thread/resume").await, 1);

        // 新订阅会重新恢复聊天，首个快照到达前仍可读到上次拒绝。
        let mut stream = client.subscribe(THREAD);
        tokio::time::timeout(
            Duration::from_secs(5),
            stream.wait_for(|view| view.error.is_none() && view.snapshot.is_some()),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(mock.count("thread/resume").await, 2);
        let before = client.queue(THREAD).await.unwrap();
        *mock.provider_rejection.lock().await = Some((method, kind));
        let error = client
            .update_queue(THREAD, send_change(&before))
            .await
            .unwrap_err();
        assert!(error.message.contains(hint), "{}", error.message);
        assert!(!serde_json::to_string(&error).unwrap().contains("private"));
        assert_eq!(
            error.rpc_error.as_deref(),
            Some(&json!({"code":-32600,"data":{"type":kind}}))
        );
        assert!(!error.before_send);
        assert_eq!(client.queue(THREAD).await.unwrap(), before);
        assert_eq!(mock.queues.lock().await[THREAD], original);
        assert_eq!(mock.count(method).await, 1);
        assert_eq!(mock.count("thread/queue/delete").await, 0);
        assert_eq!(mock.count("model/list").await, 0);
        assert_eq!(mock.count("modelProvider/default/set").await, 0);
        assert_no_interrupt_or_replay(&mock).await;
        client.close().await;
    }
}

#[tokio::test]
async fn rejected_active_queue_send_preserves_revision_and_rows() {
    let fixture = Fixture::new();
    let mock = MockDesktop::start_control_fixture(&fixture).await;
    let original = seed(&mock, true).await;
    let client = desktop(&fixture).await;
    let _stream = live(&client).await;
    let before = client.queue(THREAD).await.unwrap();
    mock.fail_next.store(true, Ordering::Release);
    let error = client
        .update_queue(THREAD, send_change(&before))
        .await
        .unwrap_err();
    assert!(error.rpc_error.is_some());
    assert_eq!(error.message, "fixture rejected");
    assert_eq!(client.queue(THREAD).await.unwrap(), before);
    assert_eq!(mock.queues.lock().await[THREAD], original);
    assert_eq!(mock.count("turn/steer").await, 1);
    assert_eq!(mock.count("thread/queue/delete").await, 0);
    assert_eq!(mock.count("thread/queue/start").await, 0);
    assert_no_interrupt_or_replay(&mock).await;
    client
        .update_queue(THREAD, send_change(&before))
        .await
        .unwrap();
    assert_eq!(mock.count("turn/steer").await, 2);
    assert_eq!(mock.count("thread/queue/delete").await, 1);
    assert_eq!(mock.queues.lock().await[THREAD].len(), 2);
    client.close().await;
}

#[tokio::test]
async fn rejected_queue_cleanup_retry_does_not_steer_the_message_twice() {
    let fixture = Fixture::new();
    let mock = MockDesktop::start_control_fixture(&fixture).await;
    let original = seed(&mock, true).await;
    let client = desktop(&fixture).await;
    let _stream = live(&client).await;
    let before = client.queue(THREAD).await.unwrap();
    mock.reject_queue_delete.store(true, Ordering::Release);
    let error = client
        .update_queue(THREAD, send_change(&before))
        .await
        .unwrap_err();
    assert_eq!(error.status, 503);
    assert!(error.message.contains("消息已发送"));
    assert!(error.message.contains("fixture queue delete rejected"));
    assert!(error.rpc_error.is_none());
    assert_eq!(mock.count("turn/steer").await, 1);
    assert_eq!(mock.count("thread/queue/delete").await, 1);
    assert_eq!(client.queue(THREAD).await.unwrap(), before);
    assert_eq!(mock.queues.lock().await[THREAD], original);

    let edit = QueueChange::parse(json!({
        "action":"edit","revision":before["revision"],
        "messageId":"queued-selected","prompt":"不应再次提交"
    }))
    .unwrap();
    assert_eq!(
        client.update_queue(THREAD, edit).await.unwrap_err().status,
        409
    );
    assert_eq!(mock.count("thread/queue/update").await, 0);
    let queue = client
        .update_queue(THREAD, send_change(&before))
        .await
        .unwrap();
    assert_eq!(queue["messages"].as_array().unwrap().len(), 2);
    assert_eq!(
        mock.queues.lock().await[THREAD],
        vec![original[0].clone(), original[2].clone()]
    );
    assert_eq!(mock.count("turn/steer").await, 1);
    assert_eq!(mock.count("thread/queue/delete").await, 2);
    assert_eq!(mock.count("thread/queue/start").await, 0);
    let threads = mock.threads.lock().await;
    let turns = threads[THREAD]["thread"]["turns"].as_array().unwrap();
    assert_eq!(turns.len(), 1);
    assert_eq!(
        turns[0]["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|item| item["clientId"] == "client-selected")
            .count(),
        1
    );
    drop(threads);
    assert_no_interrupt_or_replay(&mock).await;
    client.close().await;
}

async fn queue_http(app: &Arc<Bridge>, change: Option<&Value>) -> Value {
    let path = format!("/api/threads/{THREAD}/queue");
    let request = match change {
        Some(change) => Request::post(path)
            .header("x-codex-mobile-contract", "2")
            .body(Body::from(change.to_string())),
        None => Request::get(path).body(Body::empty()),
    }
    .unwrap();
    let response = app.relay_http(request, RelayPhone::new("fixture")).await;
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    let queue: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(status, 200, "{queue}");
    queue
}

async fn assert_queue_delivery(mock: &MockDesktop, selected: &Value, deletes: usize) {
    assert_eq!(mock.count("turn/steer").await, 1);
    assert_eq!(mock.count("thread/queue/delete").await, deletes);
    assert_eq!(mock.count("thread/queue/start").await, 0);
    let threads = mock.threads.lock().await;
    let turns = threads[THREAD]["thread"]["turns"].as_array().unwrap();
    assert_eq!(turns.len(), 1);
    assert_eq!(turns[0]["id"], TURN);
    assert_eq!(
        turns[0]["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|item| item["clientId"] == selected["clientUserMessageId"])
            .count(),
        1
    );
}

fn has_queue_list(calls: &[Value]) -> bool {
    calls
        .iter()
        .any(|call| call["method"] == "thread/queue/list" && call["params"]["threadId"] == THREAD)
}

fn assert_reread_calls(calls: &[Value], first_write_refresh: bool) {
    // GET 解锁后才走 connected_follow 校验归属，首写刷新直接读取队列。
    let route = calls
        .iter()
        .position(|call| {
            call["method"] == "codexMobile/thread/route" && call["params"]["threadId"] == THREAD
        })
        .expect("重读未校验聊天归属");
    assert_eq!(has_queue_list(&calls[..route]), first_write_refresh);
    assert!(has_queue_list(&calls[route..]));
}

async fn late_queue_delete_reply(rejected: bool, cancel_read: bool) {
    let started = std::time::Instant::now();
    let fixture = Fixture::new();
    eprintln!("队列样例就绪 {:?}", started.elapsed());
    // 让 GET 的元数据命中历史库，排除元数据缺失时额外的桌面归属查询。
    rusqlite::Connection::open(fixture.paths.codex_home.join("state_5.sqlite"))
        .unwrap()
        .execute("UPDATE threads SET id=? WHERE id='chat'", [THREAD])
        .unwrap();
    let mock = MockDesktop::start_control_fixture(&fixture).await;
    let original = seed(&mock, true).await;
    let remaining = vec![original[0].clone(), original[2].clone()];
    let before = Desktop::queue_snapshot(&original);
    let after = Desktop::queue_snapshot(&remaining);
    let app = Bridge::open(fixture.paths.clone(), Default::default(), false).unwrap();
    app.session.enable_shared_fixture();
    app.session.connect().await.unwrap();
    let mut stream = live(&app.desktop).await;
    stream
        .wait_for(|view| view.queue.as_ref() == Some(&before))
        .await
        .unwrap();
    let change = send_body(&before);
    eprintln!("收到初始队列 {:?}", started.elapsed());
    let (processed, held) = oneshot::channel();
    let (release, resume) = oneshot::channel();
    mock.reject_queue_delete.store(rejected, Ordering::Release);
    *mock.queue_delete_gate.lock().await = Some(QueueDeleteGate {
        thread_id: THREAD,
        message_id: "queued-selected",
        processed,
        release: resume,
    });

    // 首次移除已处理，丢弃 HTTP 等待方，保留 serve_request 独立派发的路由任务。
    let reply = tokio::select! {
        biased;
        result = queue_http(&app, Some(&change)) => panic!("首次回执提前返回 {result}"),
        result = held => result.unwrap(),
    };
    eprintln!("移除已处理，回执待放行 {:?}", started.elapsed());
    assert_queue_delivery(&mock, &original[1], 1).await;
    if rejected {
        assert_eq!(reply["error"]["message"], "fixture queue delete rejected");
        assert_eq!(mock.queues.lock().await[THREAD], original);
    } else {
        assert_eq!(reply["result"]["deleted"], true);
        // 回执未放行，队列事件已能在同一连接触发独立读取。
        stream
            .wait_for(|view| view.queue.as_ref() == Some(&after))
            .await
            .unwrap();
    }
    let first = {
        let calls = mock.calls.lock().await;
        let delete = calls
            .iter()
            .position(|call| call["method"] == "thread/queue/delete")
            .unwrap();
        assert_eq!(has_queue_list(&calls[delete + 1..]), !rejected);
        calls.len()
    };
    let (waiting, pending) = oneshot::channel();
    *app.desktop.queue_read_waiting.lock().unwrap() = Some(waiting);
    let mut read = Box::pin(queue_http(&app, None));
    tokio::select! {
        result = &mut read => panic!("移除回执放行前重读已返回 {result}"),
        id = pending => assert_eq!(id.unwrap(), THREAD),
    }
    assert_eq!(mock.calls.lock().await.len(), first);
    eprintln!("重读已等待移除回执 {:?}", started.elapsed());

    let mut queue = if cancel_read {
        // 拒绝分支没有事件和首写刷新。丢弃第一次 GET 的等待方，等独立路由刷新后再手动重读。
        drop(read);
        stream.mark_unchanged();
        release.send(()).unwrap();
        let second = loop {
            stream.changed().await.unwrap();
            let calls = mock.calls.lock().await;
            if has_queue_list(&calls[first..]) {
                assert_reread_calls(&calls[first..], false);
                break calls.len();
            }
        };
        let queue = queue_http(&app, None).await;
        assert_reread_calls(&mock.calls.lock().await[second..], false);
        queue
    } else {
        release.send(()).unwrap();
        let queue = read.await;
        assert_reread_calls(&mock.calls.lock().await[first..], !rejected);
        queue
    };
    eprintln!("移除后重读完成 {:?}", started.elapsed());
    if rejected {
        assert_eq!(queue, before);
        assert_queue_delivery(&mock, &original[1], 1).await;
        queue = queue_http(&app, Some(&change)).await;
    }
    assert_eq!(queue, after);
    assert_eq!(mock.queues.lock().await[THREAD], remaining);
    assert_queue_delivery(&mock, &original[1], if rejected { 2 } else { 1 }).await;
    assert_no_interrupt_or_replay(&mock).await;
    eprintln!("投递与清理已核对 {:?}", started.elapsed());
    app.desktop.close().await;
    app.session.close().await;
}

#[tokio::test]
async fn http_queue_send_cancelled_before_delete_reply_only_retries_unfinished_cleanup() {
    for (rejected, cancel_read) in [(false, false), (true, false), (true, true)] {
        tokio::time::timeout(
            Duration::from_secs(10),
            late_queue_delete_reply(rejected, cancel_read),
        )
        .await
        .unwrap_or_else(|_| {
            panic!("等待移除回执超时，首次拒绝 {rejected}，中止重读 {cancel_read}")
        });
    }
}

#[tokio::test]
async fn reopened_bridge_uses_official_client_id_receipt_to_retry_cleanup_only() {
    let fixture = Fixture::new();
    let mock = MockDesktop::start_control_fixture(&fixture).await;
    let original = seed(&mock, true).await;
    let client = desktop(&fixture).await;
    let stream = live(&client).await;
    let before = client.queue(THREAD).await.unwrap();
    mock.reject_queue_delete.store(true, Ordering::Release);
    assert!(client
        .update_queue(THREAD, send_change(&before))
        .await
        .is_err());
    client.close().await;
    drop(stream);
    drop(client);

    let client = desktop(&fixture).await;
    let _stream = live(&client).await;
    let edit = QueueChange::parse(json!({
        "action":"edit","revision":before["revision"],
        "messageId":"queued-selected","prompt":"重建后也不应再提交"
    }))
    .unwrap();
    assert_eq!(
        client.update_queue(THREAD, edit).await.unwrap_err().status,
        409
    );
    assert_eq!(mock.count("thread/queue/update").await, 0);
    assert_eq!(mock.queues.lock().await[THREAD], original);
    let queue = client
        .update_queue(THREAD, send_change(&before))
        .await
        .unwrap();
    assert_eq!(queue["messages"].as_array().unwrap().len(), 2);
    assert_eq!(
        mock.queues.lock().await[THREAD],
        vec![original[0].clone(), original[2].clone()]
    );
    assert_eq!(mock.count("turn/steer").await, 1);
    assert_eq!(mock.count("thread/queue/delete").await, 2);
    assert_eq!(mock.count("thread/queue/start").await, 0);
    assert_no_interrupt_or_replay(&mock).await;
    client.close().await;
}

#[tokio::test]
async fn uncertain_steer_waits_for_official_receipt_and_never_blindly_resends() {
    let fixture = Fixture::new();
    let mock = MockDesktop::start_control_fixture(&fixture).await;
    let original = seed(&mock, true).await;
    let client = desktop(&fixture).await;
    let mut stream = live(&client).await;
    let original_owner = stream.borrow().owner.clone();
    let before = client.queue(THREAD).await.unwrap();
    mock.drop_next.store(true, Ordering::Release);
    let error = client
        .update_queue(THREAD, send_change(&before))
        .await
        .unwrap_err();
    assert!(!error.before_send);
    assert!(error.rpc_error.is_none());

    // 模拟官方通知到达前，重连读取暂时尚未包含已接受消息。
    let accepted = {
        let mut threads = mock.threads.lock().await;
        let items = threads.get_mut(THREAD).unwrap()["thread"]["turns"][0]["items"]
            .as_array_mut()
            .unwrap();
        let index = items
            .iter()
            .position(|item| item["clientId"] == "client-selected")
            .unwrap();
        items.remove(index)
    };
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let view = stream.borrow().clone();
            if view.owner.is_some() && view.owner != original_owner && view.error.is_none() {
                break;
            }
            stream.changed().await.unwrap();
        }
    })
    .await
    .unwrap();
    let error = client
        .update_queue(THREAD, send_change(&before))
        .await
        .unwrap_err();
    assert_eq!(error.status, 409);
    assert!(error.message.contains("仍待确认"));
    assert_eq!(mock.count("turn/steer").await, 1);
    assert_eq!(mock.count("thread/queue/delete").await, 0);
    assert_eq!(mock.queues.lock().await[THREAD], original);
    mock.threads.lock().await.get_mut(THREAD).unwrap()["thread"]["turns"][0]["items"]
        .as_array_mut()
        .unwrap()
        .push(accepted.clone());
    mock.broadcasts
        .send(json!({"method":"item/started","params":{
            "threadId":THREAD,"turnId":TURN,"item":accepted
        }}))
        .unwrap();
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let observed = stream.borrow().snapshot.as_ref().is_some_and(|snapshot| {
                snapshot["turns"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|turn| {
                        turn["items"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .any(|item| item["clientId"] == "client-selected")
                    })
            });
            if observed {
                break;
            }
            stream.changed().await.unwrap();
        }
    })
    .await
    .unwrap();
    client
        .update_queue(THREAD, send_change(&before))
        .await
        .unwrap();
    assert_eq!(mock.count("turn/steer").await, 1);
    assert_eq!(mock.count("thread/queue/delete").await, 1);
    assert_eq!(mock.count("thread/queue/start").await, 0);
    assert_no_interrupt_or_replay(&mock).await;
    client.close().await;
}

#[tokio::test]
async fn stale_queue_send_never_dispatches_or_removes_changed_input() {
    let fixture = Fixture::new();
    let mock = MockDesktop::start_control_fixture(&fixture).await;
    let mut original = seed(&mock, true).await;
    let client = desktop(&fixture).await;
    let _stream = live(&client).await;
    let before = client.queue(THREAD).await.unwrap();
    original[1]["input"][0]["text"] = json!("另一设备的新正文");
    mock.queues
        .lock()
        .await
        .insert(THREAD.into(), original.clone());
    let error = client
        .update_queue(THREAD, send_change(&before))
        .await
        .unwrap_err();
    assert_eq!(error.status, 409);
    assert_eq!(mock.queues.lock().await[THREAD], original);
    assert_eq!(mock.count("turn/steer").await, 0);
    assert_eq!(mock.count("thread/queue/delete").await, 0);
    assert_eq!(mock.count("thread/queue/start").await, 0);
    assert_no_interrupt_or_replay(&mock).await;
    client.close().await;
}

#[tokio::test]
async fn concurrent_queue_send_delivers_selected_message_once() {
    let fixture = Fixture::new();
    let mock = MockDesktop::start_control_fixture(&fixture).await;
    seed(&mock, true).await;
    let client = desktop(&fixture).await;
    let _stream = live(&client).await;
    let before = client.queue(THREAD).await.unwrap();
    let (first, second) = tokio::join!(
        client.update_queue(THREAD, send_change(&before)),
        client.update_queue(THREAD, send_change(&before)),
    );
    assert!(first.is_ok() ^ second.is_ok());
    assert_eq!(first.err().or(second.err()).unwrap().status, 409);
    assert_eq!(mock.count("turn/steer").await, 1);
    assert_eq!(mock.count("thread/queue/delete").await, 1);
    assert_eq!(mock.queues.lock().await[THREAD].len(), 2);
    assert_no_interrupt_or_replay(&mock).await;
    client.close().await;
}

#[tokio::test]
async fn changed_active_turn_rejects_steering_without_consuming_queue() {
    let fixture = Fixture::new();
    let mock = MockDesktop::start_control_fixture(&fixture).await;
    let original = seed(&mock, true).await;
    let client = desktop(&fixture).await;
    let _stream = live(&client).await;
    let before = client.queue(THREAD).await.unwrap();
    // 官方已进入新轮次，手机尚未收到通知时，必须由 expectedTurnId 拒绝旧请求。
    mock.threads.lock().await.get_mut(THREAD).unwrap()["thread"]["turns"][0]["id"] =
        json!("new-turn");
    let error = client
        .update_queue(THREAD, send_change(&before))
        .await
        .unwrap_err();
    assert!(error.rpc_error.is_some());
    assert_eq!(mock.queues.lock().await[THREAD], original);
    assert_eq!(mock.count("turn/steer").await, 1);
    assert_eq!(mock.count("thread/queue/delete").await, 0);
    assert_eq!(mock.count("thread/queue/start").await, 0);
    assert_no_interrupt_or_replay(&mock).await;
    client.close().await;
}

#[tokio::test]
async fn completed_turn_sends_queue_while_thread_status_is_still_syncing() {
    let fixture = Fixture::new();
    let mock = MockDesktop::start_control_fixture(&fixture).await;
    seed(&mock, true).await;
    let client = desktop(&fixture).await;
    let mut stream = live(&client).await;
    let before = client.queue(THREAD).await.unwrap();
    // 官方已经空闲，但仅有 turn/completed 先抵达，聊天 active 标记尚未更新。
    let completed = {
        let mut threads = mock.threads.lock().await;
        let state = threads.get_mut(THREAD).unwrap();
        state["thread"]["status"] = json!({"type":"idle"});
        state["thread"]["turns"][0]["status"] = json!("interrupted");
        state["thread"]["turns"][0].clone()
    };
    mock.broadcasts
        .send(json!({"method":"turn/completed","params":{"threadId":THREAD,"turn":completed}}))
        .unwrap();
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if stream
                .borrow()
                .snapshot
                .as_ref()
                .is_some_and(|s| s["turns"][0]["status"] == "interrupted")
            {
                break;
            }
            stream.changed().await.unwrap();
        }
    })
    .await
    .unwrap();
    let queue = client
        .update_queue(THREAD, send_change(&before))
        .await
        .unwrap();
    assert_eq!(queue["messages"].as_array().unwrap().len(), 2);
    assert_eq!(mock.count("thread/queue/start").await, 1);
    assert_eq!(mock.count("turn/steer").await, 0);
    assert_eq!(mock.count("thread/queue/delete").await, 0);
    assert_no_interrupt_or_replay(&mock).await;
    client.close().await;
}
