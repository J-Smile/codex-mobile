use super::*;
use crate::{
    config::ServiceConfig,
    http::Bridge,
    test_support::{self as support, Fixture, MockDesktop},
};
use axum::{http::StatusCode, routing::post, Router};
use std::{sync::Arc, time::Duration};
use tokio::sync::Semaphore;

async fn next_event(response: &mut reqwest::Response, pending: &mut String) -> (String, Value) {
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if let Some(end) = pending.find("\n\n") {
                let event = pending[..end].to_owned();
                pending.drain(..end + 2);
                let kind = event.lines().find_map(|line| line.strip_prefix("event: "));
                let data = event.lines().find_map(|line| line.strip_prefix("data: "));
                if let (Some(kind), Some(data)) = (kind, data) {
                    return (kind.to_owned(), serde_json::from_str(data).unwrap());
                }
            } else {
                let chunk = response.chunk().await.unwrap().expect("事件流不能提前结束");
                pending.push_str(std::str::from_utf8(&chunk).unwrap());
            }
        }
    })
    .await
    .expect("对话事件不能等待系统推送回执")
}

#[tokio::test]
async fn slow_push_does_not_block_next_turn_or_queue_and_survives_stream_close() {
    let f = Fixture::new();
    let mock = MockDesktop::start_control_fixture(&f).await;
    let id = crate::native_test_support::CHAT;
    rusqlite::Connection::open(f.paths.codex_home.join("state_5.sqlite"))
        .unwrap()
        .execute("INSERT INTO threads (id,title,cwd,thread_source) VALUES (?,'通知夹具','/fixture','user')", [id])
        .unwrap();
    let active = support::official_thread(id, true);
    mock.set_thread(id, active.clone()).await;
    mock.native_threads
        .lock()
        .await
        .push(support::native_thread(id, json!("project")));
    let app = Bridge::open(
        f.paths.clone(),
        ServiceConfig {
            port: 0,
            bind: "127.0.0.1".into(),
            ..Default::default()
        },
        false,
    )
    .unwrap();
    app.session.enable_shared_fixture();
    app.session.connect().await.unwrap();

    let entered = Arc::new(Semaphore::new(0));
    let release = Arc::new(Semaphore::new(0));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/push", listener.local_addr().unwrap());
    let push_server = {
        let entered = entered.clone();
        let release = release.clone();
        tokio::spawn(async move {
            axum::serve(
                listener,
                Router::new().route(
                    "/push",
                    post(move || {
                        let entered = entered.clone();
                        let release = release.clone();
                        async move {
                            entered.add_permits(1);
                            release.acquire().await.unwrap().forget();
                            StatusCode::CREATED
                        }
                    }),
                ),
            )
            .await
            .unwrap();
        })
    };
    // 只在隔离夹具中使用本地推送服务，不放宽生产订阅校验。
    app.notifications.state.lock().await.entries.insert(
        endpoint.clone(),
        json!({
            "subscription":{"endpoint":endpoint,"keys":{
                "p256dh":app.notifications.public_key(),"auth":URL_SAFE_NO_PAD.encode([7u8;16])
            }},
            "owner":"fixture","expiresAt":crate::now_ms()+60_000,
            "origin":"https://phone.example","enabledAt":0,"lastError":"尚未发送"
        }),
    );
    let server = app.start().await.unwrap();
    let client = reqwest::Client::new();
    let base = format!("http://{}", server.address);
    let login = client
        .post(format!("{base}/api/login"))
        .json(&json!({"accessKey":app.auth.lock().await.key()}))
        .send()
        .await
        .unwrap();
    let cookie = login.headers()["set-cookie"]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap();
    let mut response = client
        .get(format!("{base}/api/threads/{id}/events"))
        .header("cookie", cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let mut pending = String::new();
    let (kind, snapshot) = next_event(&mut response, &mut pending).await;
    assert_eq!(kind, "snapshot");
    assert_eq!(snapshot["thread"]["threadSource"], "user");

    let mut turn = active["thread"]["turns"][0].clone();
    mock.broadcasts
        .send(json!({"method":"item/agentMessage/delta","params":{
            "threadId":id,"turnId":turn["id"],"itemId":"answer","delta":"首轮继续"
        }}))
        .unwrap();
    tokio::time::timeout(Duration::from_secs(2), async {
        while !app.notifications.state.lock().await.turns.contains_key(id) {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    turn["status"] = json!("completed");
    mock.broadcasts
        .send(json!({"method":"turn/completed","params":{
            "threadId":id,"turn":turn
        }}))
        .unwrap();
    tokio::time::timeout(Duration::from_secs(2), entered.acquire())
        .await
        .expect("夹具必须实际进入慢推送请求")
        .unwrap()
        .forget();

    let started = std::time::Instant::now();
    let mut next = json!({"id":"next-turn","status":"inProgress","itemsView":"full",
        "items":[{"id":"next-answer","type":"agentMessage","text":"下一轮已开始"}]});
    mock.broadcasts
        .send(json!({"method":"turn/started","params":{
            "threadId":id,"turn":next
        }}))
        .unwrap();
    mock.queues.lock().await.insert(
        id.into(),
        vec![json!({
            "id":"queued-after-completion","clientUserMessageId":"queued-after-completion",
            "input":[{"type":"text","text":"下一条排队消息"}]
        })],
    );
    mock.broadcasts
        .send(json!({"method":"thread/queue/changed","params":{"threadId":id}}))
        .unwrap();
    let (mut saw_turn, mut saw_queue) = (false, false);
    while !saw_turn || !saw_queue {
        let (kind, value) = next_event(&mut response, &mut pending).await;
        saw_turn |= kind == "update"
            && value["updates"].as_array().is_some_and(|updates| {
                updates.iter().any(|update| {
                    update["turnId"] == "next-turn" && update["item"]["text"] == "下一轮已开始"
                })
            });
        saw_queue |= kind == "queue" && value["messages"][0]["id"] == "queued-after-completion";
    }
    eprintln!(
        "push-held next-turn and queue: elapsed_ms={}",
        started.elapsed().as_millis()
    );
    assert_eq!(release.available_permits(), 0);
    assert_eq!(
        app.notifications.state.lock().await.entries[&endpoint]["lastError"],
        "尚未发送"
    );

    next["status"] = json!("completed");
    mock.broadcasts
        .send(json!({"method":"turn/completed","params":{
            "threadId":id,"turn":next
        }}))
        .unwrap();
    loop {
        let (kind, value) = next_event(&mut response, &mut pending).await;
        if kind == "update"
            && value["turns"].as_array().is_some_and(|turns| {
                turns
                    .iter()
                    .any(|turn| turn["id"] == "next-turn" && turn["status"] == "completed")
            })
        {
            break;
        }
    }
    drop(response);
    let mut stopping = Box::pin(server.stop());
    assert!(
        tokio::time::timeout(Duration::from_millis(100), &mut stopping)
            .await
            .is_err(),
        "服务退出应等待已开始的通知，不能直接丢弃已去重的发送"
    );
    release.add_permits(1);
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let state = app.notifications.state.lock().await;
            let delivered = state.entries[&endpoint]["lastError"] == "";
            let observed = state
                .turns
                .get(id)
                .and_then(|turns| turns.get("next-turn"))
                .is_some_and(|status| status == "completed");
            if delivered && observed {
                break;
            }
            drop(state);
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("关闭事件订阅不能取消在途通知，且须处理最后一份快照");
    tokio::time::timeout(Duration::from_secs(2), stopping)
        .await
        .unwrap()
        .unwrap();

    // 实时通知在途时被合并的轮次沿原历史入口补发；已发轮次保持去重。
    release.add_permits(1);
    let history = json!([
        {"threadId":id,"id":turn["id"],"title":"隔离聊天","status":"completed","completedAt":1},
        {"threadId":id,"id":"next-turn","title":"隔离聊天","status":"completed","completedAt":1}
    ]);
    app.notifications
        .observe_history(history.as_array().unwrap())
        .await;
    assert_eq!(entered.available_permits(), 1);
    app.notifications
        .observe_history(history.as_array().unwrap())
        .await;
    assert_eq!(entered.available_permits(), 1);
    assert_eq!(
        app.notifications.state.lock().await.entries[&endpoint]["lastError"],
        ""
    );
    app.notifications
        .remove_for_owner("fixture", None)
        .await
        .unwrap();
    push_server.abort();
}

#[tokio::test]
async fn subagent_completion_is_silent_in_live_and_history_notifications() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let f = Fixture::new();
    let notices = Notifications::open(f.paths.data_home.clone()).unwrap();
    let received = Arc::new(AtomicUsize::new(0));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/push", listener.local_addr().unwrap());
    let count = received.clone();
    let server = tokio::spawn(async move {
        axum::serve(
            listener,
            Router::new().route(
                "/push",
                post(move || {
                    count.fetch_add(1, Ordering::SeqCst);
                    async { StatusCode::CREATED }
                }),
            ),
        )
        .await
        .unwrap();
    });
    notices.state.lock().await.entries.insert(
        endpoint.clone(),
        json!({
            "subscription":{"endpoint":endpoint,"keys":{
                "p256dh":notices.public_key(),"auth":URL_SAFE_NO_PAD.encode([7u8;16])
            }},"owner":"fixture","expiresAt":crate::now_ms()+60_000,
            "origin":"https://phone.example","enabledAt":0
        }),
    );
    let state = rusqlite::Connection::open(f.paths.codex_home.join("state_5.sqlite")).unwrap();
    let history =
        rusqlite::Connection::open(f.paths.codex_home.join("thread_history_1.sqlite")).unwrap();
    let reader = crate::history::History::new(f.paths.codex_home.clone());
    for (index, source) in [
        Some("user"),
        Some("agent_created_thread"),
        None,
        Some("subagent"),
    ]
    .into_iter()
    .enumerate()
    {
        let id = format!("notice-{index}");
        state.execute("INSERT INTO threads (id,title,cwd,source,thread_source) VALUES (?,'通知夹具','/fixture','vscode',?)", rusqlite::params![id, source]).unwrap();
        let metadata = reader.metadata(&id, false).unwrap();
        assert_eq!(metadata["threadSource"], json!(source));
        for status in ["completed", "failed"] {
            let mut snapshot = json!({"connection":"live","thread":metadata,"turns":[{"id":status,"status":"inProgress"}]});
            notices.observe(&snapshot).await;
            snapshot["turns"][0]["status"] = json!(status);
            notices.observe(&snapshot).await;
            notices.observe(&snapshot).await;
            history
                .execute(
                    "INSERT INTO thread_turns VALUES (?,?,1,?,NULL,100,101)",
                    rusqlite::params![id, status, status],
                )
                .unwrap();
        }
    }
    assert_eq!(
        received.load(Ordering::SeqCst),
        6,
        "只有三个主聊天的完成和失败各通知一次"
    );
    let turns = reader.notification_turns(100).unwrap();
    assert_eq!(turns.len(), 6, "未打开子对话时，历史补发也不能通知子任务");
    notices.observe_history(&turns).await;
    assert_eq!(received.load(Ordering::SeqCst), 6, "历史与实时继续共用去重");
    notices.state.lock().await.completed.clear();
    notices.observe_history(&turns).await;
    assert_eq!(
        received.load(Ordering::SeqCst),
        12,
        "历史入口仍为主聊天补发"
    );
    notices.baseline(&turns).await;
    notices.observe_history(&turns).await;
    assert_eq!(received.load(Ordering::SeqCst), 12);
    server.abort();
}
