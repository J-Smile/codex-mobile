use crate::test_support as support;
use codex_mobile_bridge::{
    app_server::AppServerConnection,
    config::{MessageModel, ServiceConfig},
    desktop::{Desktop, QueueChange},
    history::History,
    http::Bridge,
    session::Session,
};
use serde_json::{json, Value};
use std::sync::atomic::Ordering;
use std::{sync::Arc, time::Duration};
use support::{Fixture, MockDesktop};

#[tokio::test]
async fn channel_switch_checks_live_tasks_and_pending_requests_without_resuming_history() {
    let f = Fixture::new();
    let history =
        rusqlite::Connection::open(f.paths.codex_home.join("thread_history_1.sqlite")).unwrap();
    history
        .execute_batch(
            "INSERT INTO thread_turns(thread_id,turn_id,rollout_ordinal,status)
         VALUES ('chat','abandoned',99,'inProgress'),('gone','lost',1,'inProgress')",
        )
        .unwrap();
    let mock = MockDesktop::start_control_fixture(&f).await;
    let app = Bridge::open(f.paths.clone(), ServiceConfig::default(), false).unwrap();
    app.session.enable_shared_fixture();
    let catalog = app
        .manage_channels(
            json!({"action":"save","name":"示例","base":"https://channel.example/v1",
        "keys":[{"name":"默认","key":"fixture","default":true}]}),
        )
        .await
        .unwrap();
    let id = catalog["defaultId"].as_str().unwrap();
    crate::channels::Channels::bind_first(
        &f.paths.runtime_home,
        "chat",
        &crate::channels::Destination::automatic(id),
    )
    .unwrap();
    let linked = json!({"action":"threads","id":id});
    mock.loaded_threads.lock().await.insert("chat".into());
    assert_eq!(
        app.manage_channels(linked.clone()).await.unwrap()[0]["active"],
        false
    );
    let missing = app
        .manage_channels(json!({"action":"enable"}))
        .await
        .unwrap_err();
    assert_eq!(missing.status, 503);
    assert!(missing.message.contains("无法核对 Codex 排队消息"));
    rusqlite::Connection::open(f.paths.codex_home.join("queue_1.sqlite"))
        .unwrap()
        .execute_batch("CREATE TABLE queued_items(thread_id TEXT)")
        .unwrap();
    assert_eq!(
        app.manage_channels(json!({"action":"enable"}))
            .await
            .unwrap()["enabled"],
        true
    );
    let disable = json!({"action":"disable"});
    let config = f.paths.codex_home.join("config.toml");
    let enabled = std::fs::read(&config).unwrap();
    mock.set_thread("chat", support::official_thread("chat", true))
        .await;
    assert_eq!(
        app.manage_channels(linked.clone()).await.unwrap()[0]["active"],
        true
    );
    assert!(app
        .manage_channels(disable.clone())
        .await
        .unwrap_err()
        .message
        .contains("正在运行"));
    for flag in ["waitingOnApproval", "waitingOnUserInput"] {
        let mut waiting = support::official_thread("chat", true);
        waiting["thread"]["status"]["activeFlags"] = json!([flag]);
        mock.set_thread("chat", waiting).await;
        assert!(app
            .manage_channels(disable.clone())
            .await
            .unwrap_err()
            .message
            .contains("审批或回答"));
    }
    mock.set_thread("chat", support::official_thread("chat", false))
        .await;
    mock.pending_requests
        .lock()
        .await
        .insert("request".into(), json!({"params":{"threadId":"other"}}));
    assert!(app
        .manage_channels(disable.clone())
        .await
        .unwrap_err()
        .message
        .contains("审批或回答"));
    app.desktop
        .check_channel_activity(Some(&["chat".into()]))
        .await
        .unwrap();
    mock.pending_requests.lock().await.clear();
    *mock.loaded_after_read.lock().await = Some(["chat".into(), "other".into()].into());
    assert!(app
        .manage_channels(disable.clone())
        .await
        .unwrap_err()
        .message
        .contains("新聊天"));
    mock.loaded_threads.lock().await.remove("other");
    mock.set_thread(
        "chat",
        json!({"thread":{"id":"chat","status":{"type":"unknown"}}}),
    )
    .await;
    assert_eq!(
        app.manage_channels(disable.clone())
            .await
            .unwrap_err()
            .status,
        503
    );
    assert!(app.manage_channels(linked).await.unwrap()[0]["active"].is_null());
    assert_eq!(std::fs::read(&config).unwrap(), enabled);
    *mock.loaded_after_read.lock().await = Some(Default::default());
    app.desktop.check_channel_activity(None).await.unwrap();
    let operations =
        rusqlite::Connection::open(f.paths.data_home.join("operations.sqlite")).unwrap();
    operations
        .execute_batch(
            "INSERT INTO operations(owner,id,hash,instance,target,kind,phase,updated)
        VALUES ('phone','test','hash','desktop','chat','message','dispatching',1)",
        )
        .unwrap();
    for phase in ["dispatching", "unknown"] {
        operations
            .execute("UPDATE operations SET phase=?1", [phase])
            .unwrap();
        assert!(app
            .manage_channels(disable.clone())
            .await
            .unwrap_err()
            .message
            .contains("投递结果"));
    }
    operations
        .execute("UPDATE operations SET closed=1", [])
        .unwrap();
    assert_eq!(
        app.manage_channels(disable).await.unwrap()["enabled"],
        false
    );
    assert_eq!(mock.count("thread/resume").await, 0);
    assert_eq!(
        history
            .query_row(
                "SELECT COUNT(*) FROM thread_turns WHERE status='inProgress'",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
        2
    );
    app.session.close().await;
}

#[tokio::test]
async fn channel_guard_includes_unloaded_queues_and_limits_key_changes_to_bound_chats() {
    let f = Fixture::new();
    let queue = rusqlite::Connection::open(f.paths.codex_home.join("queue_1.sqlite")).unwrap();
    queue
        .execute_batch(
            "CREATE TABLE queued_items(thread_id TEXT); INSERT INTO queued_items VALUES('chat')",
        )
        .unwrap();
    let app = Bridge::open(f.paths.clone(), ServiceConfig::default(), false).unwrap();
    let catalog = app
        .manage_channels(
            json!({"action":"save","name":"示例","base":"https://channel.example/v1",
        "keys":[{"name":"甲","key":"fixture-a","default":true},{"name":"乙","key":"fixture-b"}]}),
        )
        .await
        .unwrap();
    let channel = &catalog["channels"][0];
    let first = &channel["keys"][0]["id"];
    let second = &channel["keys"][1]["id"];
    let bindings =
        rusqlite::Connection::open(f.paths.runtime_home.join("channel-bindings.sqlite")).unwrap();
    bindings
        .execute(
            "INSERT INTO bindings(thread,channel,assigned) VALUES('chat',?1,?2),('other',?1,?3)",
            rusqlite::params![channel["id"].as_str(), first.as_str(), second.as_str()],
        )
        .unwrap();
    let mut edit = json!({"action":"save","id":channel["id"],"name":"示例","base":channel["base"],
        "keys":[{"id":first,"name":"甲","key":"","default":true},{"id":second,"name":"乙","key":"replacement"}]});
    app.manage_channels(edit.clone()).await.unwrap();
    edit["keys"][0]["key"] = json!("replacement");
    assert!(app
        .manage_channels(edit.clone())
        .await
        .unwrap_err()
        .message
        .contains("排队消息"));
    assert!(app
        .manage_channels(json!({"action":"enable"}))
        .await
        .unwrap_err()
        .message
        .contains("排队消息"));
    queue.execute("DELETE FROM queued_items", []).unwrap();
    app.manage_channels(edit.clone()).await.unwrap();
    queue.execute("DROP TABLE queued_items", []).unwrap();
    assert_eq!(app.manage_channels(edit).await.unwrap_err().status, 503);
    app.session.close().await;
}

#[tokio::test]
async fn channel_change_rechecks_only_the_live_chat_and_preserves_its_queue() {
    use crate::channels::{Channels, Destination, PROVIDER};
    let f = Fixture::new();
    let mock = MockDesktop::start_control_fixture(&f).await;
    let id = crate::native_test_support::CHAT;
    let mut current = support::official_thread(id, false);
    current["thread"]["modelProvider"] = json!(PROVIDER);
    current["thread"]["turns"]
        .as_array_mut()
        .unwrap()
        .insert(0, json!({"id":"stale","status":"inProgress","items":[]}));
    let client = desktop(&f).await;
    let channels = Channels::new(f.paths.clone(), 4319);
    let operations = crate::operations::Operations::open(&f.paths.data_home).unwrap();
    for name in ["first", "second"] {
        channels
            .manage_local(
                json!({"action":"save","name":name,"base":format!("https://{name}.example/v1"),
            "keys":[{"name":"默认","key":"example","default":true}]}),
                None,
            )
            .unwrap();
    }
    let catalog = channels
        .manage_local(json!({"action":"enable"}), None)
        .unwrap();
    let old = Destination::automatic(catalog["defaultId"].as_str().unwrap());
    let new = Destination::automatic(catalog["channels"][1]["id"].as_str().unwrap());
    let switch = || client.change_channel(id, &new, &old, &channels, &operations);
    mock.set_thread(
        id,
        json!({"thread":{"id":id,"status":{"type":"notLoaded"}}}),
    )
    .await;
    assert_eq!(
        client.can_bind_channel(id, true).await.unwrap_err().status,
        503
    );
    assert_eq!(switch().await.unwrap_err().status, 503);
    assert_eq!(mock.count("thread/resume").await, 0);
    mock.set_thread(id, current.clone()).await;
    assert_eq!(
        client.can_bind_channel(id, false).await.unwrap_err().status,
        403
    );
    assert_eq!(switch().await.unwrap_err().status, 403);
    mock.native_threads
        .lock()
        .await
        .push(support::native_thread(id, json!("project")));
    assert!(client.can_bind_channel(id, false).await.unwrap());
    mock.pending_requests
        .lock()
        .await
        .insert("request".into(), json!({"params":{"threadId":id}}));
    assert!(switch().await.unwrap_err().message.contains("审批"));
    mock.pending_requests.lock().await.clear();
    let mut question = current.clone();
    question["thread"]["turns"][1]["items"][0]["questions"] = json!([{"title":"确认吗？"}]);
    mock.set_thread(id, question).await;
    assert!(switch().await.unwrap_err().message.contains("回答"));
    mock.set_thread(id, support::official_thread(id, false))
        .await;
    assert!(!client.can_bind_channel(id, true).await.unwrap());
    assert!(switch().await.unwrap_err().message.contains("尚未接入"));
    mock.set_thread(id, support::official_thread(id, true))
        .await;
    assert!(switch().await.unwrap_err().message.contains("任务"));
    mock.set_thread(id, current).await;
    mock.queues
        .lock()
        .await
        .insert(id.into(), vec![json!({"id":"queued"})]);
    assert!(switch().await.unwrap_err().message.contains("队列"));
    assert_eq!(mock.queues.lock().await.remove(id).unwrap().len(), 1);
    assert!(channels.associated(&new.channel_id).unwrap().is_empty());
    mock.set_thread("other", support::official_thread("other", true))
        .await;
    switch().await.unwrap();
    assert_eq!(channels.associated(&new.channel_id).unwrap(), [id]);
    client
        .session
        .connect()
        .await
        .unwrap()
        .bind_mcp_tools()
        .await
        .unwrap();
    mock.set_thread(
        id,
        json!({"thread":{"id":id,"status":{"type":"notLoaded"}}}),
    )
    .await;
    assert_eq!(
        client.can_bind_channel(id, true).await.unwrap_err().status,
        503
    );
    assert_eq!(switch().await.unwrap_err().status, 503);
    assert_eq!(mock.count("thread/resume").await, 0);
    assert_eq!(mock.count("codexMobile/appTools/prepare").await, 0);
    assert_eq!(mock.count("turn/start").await, 0);
    client.close().await;
    client.session.close().await;
}

#[tokio::test]
async fn unopened_catalog_threads_use_batch_runtime_status_and_preserve_history_metadata() {
    let f = Fixture::new();
    let mock = MockDesktop::start_control_fixture(&f).await;
    let id = crate::native_test_support::CHAT;
    let other = crate::native_test_support::OTHER;
    let database = rusqlite::Connection::open(f.paths.codex_home.join("state_5.sqlite")).unwrap();
    for (before, after) in [("chat", id), ("other", other)] {
        database
            .execute(
                "UPDATE threads SET id=? WHERE id=?",
                rusqlite::params![after, before],
            )
            .unwrap();
    }
    database
        .execute(
            "INSERT INTO thread_read_receipts VALUES (?,'unread-turn','1','unread-turn')",
            [id],
        )
        .unwrap();
    let history =
        rusqlite::Connection::open(f.paths.codex_home.join("thread_history_1.sqlite")).unwrap();
    history
        .execute(
            "UPDATE thread_turns SET thread_id=? WHERE thread_id='chat'",
            [id],
        )
        .unwrap();
    history
        .execute(
            "UPDATE thread_items SET thread_id=? WHERE thread_id='chat'",
            [id],
        )
        .unwrap();
    std::fs::write(f.paths.codex_home.join(".codex-global-state.json"), json!({
        "pinned-thread-ids":[id],"local-projects":{"desktop-project":{"name":"保留项目","rootPaths":["/fixture/project"]}},
        "thread-project-assignments":{id:{"projectKind":"local","projectId":"desktop-project"}}
    }).to_string()).unwrap();
    mock.set_thread(id, support::official_thread(id, true))
        .await;
    mock.set_thread(other, support::official_thread(other, false))
        .await;
    mock.native_threads
        .lock()
        .await
        .push(support::native_thread(id, json!("desktop-project")));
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
    let before = app.history.thread_list(None).unwrap();
    assert_eq!(before["threads"][0]["status"], "idle");
    let paths = [
        "threads",
        "thread-catalog?projectId=desktop-project",
        "thread-catalog?query=样例",
    ];
    for (index, route) in paths.iter().enumerate() {
        let response = client
            .get(format!("{base}/api/{route}"))
            .header("cookie", cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        let page: Value = response.json().await.unwrap();
        let row = page["threads"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["id"] == id)
            .unwrap();
        assert_eq!(row["status"]["type"], "active");
        assert_eq!(row["projectId"], "desktop-project");
        assert_eq!(row["isUnread"], true);
        assert_eq!(row["title"], "样例 chat");
        if index == 0 {
            assert_eq!(row["pinnedIndex"], 1);
            let mut original = before.clone();
            for row in original["threads"].as_array_mut().unwrap() {
                row["status"] =
                    json!({"type":if row["id"] == id {"active"} else {"idle"},"activeFlags":[]});
                if row["id"] == other {
                    row["status"] = json!({"type":"idle"});
                }
            }
            assert_eq!(page["threads"], original["threads"]);
            assert_eq!(page["nextCursor"], before["nextCursor"]);
        }
        assert_eq!(mock.count("thread/list").await, index + 1);
    }
    assert_eq!(mock.count("thread/read").await, 0);
    assert_eq!(mock.count("thread/resume").await, 0);
    // 已打开的Follow仍为active，目录必须采用官方批量接口的新idle状态。
    let follow = app.desktop.subscribe(id);
    assert_eq!(
        app.desktop.snapshot(id).await.unwrap()["thread"]["status"]["type"],
        "active"
    );
    mock.set_thread(id, support::official_thread(id, false))
        .await;
    let page: Value = client
        .get(format!("{base}/api/threads"))
        .header("cookie", cookie)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(page["threads"][0]["status"]["type"], "idle");
    assert_eq!(
        follow.borrow().snapshot.as_ref().unwrap()["thread"]["status"]["type"],
        "active"
    );
    let reads = mock.count("thread/list").await;
    let archived = client
        .get(format!("{base}/api/thread-catalog?archived=true"))
        .header("cookie", cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(archived.status(), 200);
    assert_eq!(mock.count("thread/list").await, reads);
    mock.reject_thread_list.store(true, Ordering::Release);
    let failed = client
        .get(format!("{base}/api/threads"))
        .header("cookie", cookie)
        .send()
        .await
        .unwrap();
    assert!(!failed.status().is_success());
    mock.reject_thread_list.store(false, Ordering::Release);
    let recovered = client
        .get(format!("{base}/api/threads"))
        .header("cookie", cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(recovered.status(), 200);
    assert_eq!(mock.count("turn/start").await, 0);
    assert_eq!(mock.count("turn/steer").await, 0);
    drop(follow);
    server.stop().await.unwrap();
}

#[tokio::test]
async fn catalog_runtime_status_batches_pins_and_does_not_change_page_membership() {
    let f = Fixture::new();
    let mock = MockDesktop::start_control_fixture(&f).await;
    let desktop = desktop(&f).await;
    let mut rows = Vec::new();
    for index in 0..205 {
        let id = uuid::Uuid::new_v4().to_string();
        mock.set_thread(&id, support::official_thread(&id, index % 2 == 0))
            .await;
        rows.push(json!({"id":id,"status":"idle","title":"历史标题","pinnedIndex":index + 1,"isUnread":true}));
    }
    let mut page = json!({"threads":rows,"nextCursor":"preserved-cursor"});
    let original = page.clone();
    desktop.apply_catalog_status(&mut page).await.unwrap();
    assert_eq!(mock.count("thread/list").await, 3);
    assert_eq!(page["threads"].as_array().unwrap().len(), 205);
    assert_eq!(page["nextCursor"], original["nextCursor"]);
    for (index, row) in page["threads"].as_array().unwrap().iter().enumerate() {
        let mut expected = original["threads"][index].clone();
        expected["status"] = json!(if index % 2 == 0 {
            json!({"type":"active","activeFlags":[]})
        } else {
            json!({"type":"idle"})
        });
        assert_eq!(row, &expected);
    }
    for call in mock
        .calls
        .lock()
        .await
        .iter()
        .filter(|call| call["method"] == "thread/list")
    {
        assert!(
            call["params"]["includedThreadIds"]
                .as_array()
                .unwrap()
                .len()
                <= 100
        );
        assert_eq!(call["params"]["useStateDbOnly"], true);
    }
    assert_eq!(mock.count("thread/read").await, 0);
    assert_eq!(mock.count("thread/resume").await, 0);
    desktop.close().await;
    desktop.session.close().await;
}

#[tokio::test]
async fn queued_images_use_existing_attachment_scope_and_expire_with_queue() {
    let f = Fixture::new();
    let mock = MockDesktop::start_control_fixture(&f).await;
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
    let server = app.start().await.unwrap();
    let id = create(&app.desktop, &f, &mock).await;
    let other = create(&app.desktop, &f, &mock).await;
    let image = f.temp.path().join("queue.png");
    std::fs::write(&image, b"synthetic-image").unwrap();
    app.desktop
        .enqueue(
            &id,
            "图片说明",
            "queue-image",
            &[json!({"localPath":image})],
        )
        .await
        .unwrap();
    let queue = app.desktop.queue(&id).await.unwrap();
    assert_eq!(queue["messages"][0]["images"], json!([image]));
    let message = queue["messages"][0]["id"].as_str().unwrap();
    let http = reqwest::Client::new();
    let base = format!("http://{}", server.address);
    let image_request = |thread: &str, message: &str, path: &str| {
        http.get(format!("{base}/api/threads/{thread}/attachment"))
            .query(&[("queueMessageId", message), ("path", path)])
    };
    assert_eq!(
        image_request(&id, message, image.to_str().unwrap())
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    let key = app.auth.lock().await.key().to_string();
    let login = http
        .post(format!("{base}/api/login"))
        .json(&json!({"accessKey":key}))
        .send()
        .await
        .unwrap();
    let cookie = login.headers()["set-cookie"]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap();
    let response = image_request(&id, message, image.to_str().unwrap())
        .header("cookie", cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(response.headers()["cache-control"], "private, no-store");
    assert_eq!(response.headers()["content-type"], "image/png");
    assert_eq!(response.bytes().await.unwrap().as_ref(), b"synthetic-image");
    for (thread, message, path) in [
        (&id, message, "/unreferenced.png"),
        (&other, message, image.to_str().unwrap()),
        (&id, "missing", image.to_str().unwrap()),
    ] {
        assert_eq!(
            image_request(thread, message, path)
                .header("cookie", cookie)
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
    }
    app.desktop
        .update_queue(
            &id,
            QueueChange::parse(
                json!({"action":"delete","messageId":message,"revision":queue["revision"]}),
            )
            .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        image_request(&id, message, image.to_str().unwrap())
            .header("cookie", cookie)
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    server.stop().await.unwrap();
}

pub(super) async fn desktop(f: &Fixture) -> Arc<Desktop> {
    let session = Session::new(f.paths.clone());
    session.enable_shared_fixture();
    session.connect().await.unwrap();
    Desktop::with_session(
        f.paths.clone(),
        Arc::new(History::new(f.paths.codex_home.clone())),
        session,
    )
}
// 模拟官方实例先创建并登记聊天；手机只通过原连接读取和控制。
async fn create(desktop: &Arc<Desktop>, f: &Fixture, mock: &MockDesktop) -> String {
    let created = desktop
        .session
        .connect()
        .await
        .unwrap()
        .rpc(
            "thread/start",
            json!({"cwd":f.temp.path(),"historyMode":"legacy"}),
        )
        .await
        .unwrap();
    let id = created["thread"]["id"].as_str().unwrap().to_owned();
    let mut row = support::native_thread(&id, json!("project"));
    row["cwd"] = json!(f.temp.path());
    mock.native_threads.lock().await.push(row);
    id
}
async fn snapshot_matching(
    desktop: &Arc<Desktop>,
    id: &str,
    predicate: impl Fn(&Value) -> bool,
) -> Value {
    tokio::time::timeout(Duration::from_secs(4), async {
        let mut updates = desktop.subscribe(id);
        loop {
            let snapshot = desktop.snapshot(id).await.unwrap();
            if predicate(&snapshot) {
                return snapshot;
            }
            updates.changed().await.unwrap();
        }
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn burst_events_resync_without_readonly_state_or_replaying_tasks() {
    let f = Fixture::new();
    let mock = MockDesktop::start_control_fixture(&f).await;
    let desktop = desktop(&f).await;
    let id = create(&desktop, &f, &mock).await;
    let mut updates = desktop.subscribe(&id);
    tokio::time::timeout(
        Duration::from_secs(4),
        updates.wait_for(|view| view.owner.is_some()),
    )
    .await
    .unwrap()
    .unwrap();
    let connection = desktop.session.connect().await.unwrap();
    let owner = updates.borrow().owner.clone();
    for round in 0..5 {
        let mut latest = support::official_thread(&id, round < 4);
        let text = format!("已补齐第{round}批正文🙂");
        let status = if round < 4 { "inProgress" } else { "completed" };
        latest["thread"]["turns"] = json!([{"id":"burst-turn","status":status,"items":[
            {"id":"burst-reply","type":"agentMessage","text":text}
        ]}]);
        mock.set_thread(&id, latest).await;
        // 模拟已实际观察到的突发事件超过接收缓冲，不依赖机器快慢制造落后。
        for sequence in 0..if round < 4 { 512 } else { 1 } {
            connection.events.send(codex_mobile_bridge::app_server::AppServerEvent::Notification {
                connection_id: connection.id.clone(), sequence,
                message: if round == 4 { json!({"method":"codexMobile/resync","params":{}}) }
                else { json!({"method":"item/agentMessage/delta","params":{
                    "threadId":id,"turnId":"burst-turn","itemId":"burst-reply","delta":"片段"
                }}) },
            }).unwrap();
        }
        tokio::time::timeout(Duration::from_secs(4), async {
            loop {
                updates.changed().await.unwrap();
                let view = updates.borrow_and_update().clone();
                assert!(
                    view.error.is_none(),
                    "事件补齐不应制造断线：{:?}",
                    view.error
                );
                assert_eq!(view.owner, owner);
                let snapshot = view.snapshot.unwrap();
                assert_eq!(snapshot["connection"], "live");
                if snapshot["turns"].as_array().unwrap().iter().any(|turn| {
                    turn["items"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|item| item["text"] == text)
                }) {
                    assert_eq!(
                        snapshot["turns"].as_array().unwrap().last().unwrap()["status"],
                        status
                    );
                    break;
                }
            }
        })
        .await
        .unwrap();
    }
    assert_eq!(mock.count("thread/resume").await, 6);
    assert_eq!(mock.count("turn/start").await, 0);
    assert_eq!(mock.count("turn/steer").await, 0);
    assert_eq!(mock.count("thread/unsubscribe").await, 0);
    desktop.close().await;
    desktop.session.close().await;
}

#[tokio::test]
async fn independent_disconnects_reset_follow_recovery_budget() {
    let f = Fixture::new();
    let mock = MockDesktop::start_control_fixture(&f).await;
    let desktop = desktop(&f).await;
    let id = create(&desktop, &f, &mock).await;
    let mut updates = desktop.subscribe(&id);
    tokio::time::timeout(
        Duration::from_secs(4),
        updates.wait_for(|view| view.owner.is_some() && view.error.is_none()),
    )
    .await
    .unwrap()
    .unwrap();
    for _ in 0..4 {
        let previous_owner = updates.borrow().owner.clone();
        mock.disconnect();
        tokio::time::timeout(
            Duration::from_secs(4),
            updates.wait_for(|view| {
                view.owner.is_some() && view.owner != previous_owner && view.error.is_none()
            }),
        )
        .await
        .unwrap()
        .unwrap();
    }
    assert_eq!(mock.count("thread/resume").await, 5);
    assert_eq!(mock.count("turn/start").await, 0);
    desktop.close().await;
    desktop.session.close().await;
}

#[tokio::test]
async fn terminal_follow_restarts_only_on_subscription_and_updates_existing_phones() {
    let f = Fixture::new();
    let mock = MockDesktop::start_control_fixture(&f).await;
    let desktop = desktop(&f).await;
    let id = create(&desktop, &f, &mock).await;
    let mut first = desktop.subscribe(&id);
    tokio::time::timeout(
        Duration::from_secs(4),
        first.wait_for(|view| view.owner.is_some() && view.error.is_none()),
    )
    .await
    .unwrap()
    .unwrap();
    let previous_owner = first.borrow().owner.clone();
    mock.reject_confirmed_route.store(true, Ordering::Release);
    mock.disconnect();
    tokio::time::timeout(
        Duration::from_secs(4),
        first.wait_for(|view| {
            view.error
                .as_ref()
                .is_some_and(|error| error.contains("fixture confirmed route rejected"))
        }),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(
        first.borrow().snapshot.as_ref().unwrap()["connection"],
        "history"
    );
    mock.reject_confirmed_route.store(false, Ordering::Release);
    let before = mock.count("thread/resume").await;
    for _ in 0..3 {
        assert!(desktop.settings(&id).await.unwrap_err().before_send);
    }
    assert_eq!(mock.count("thread/resume").await, before);
    let mut second = desktop.subscribe(&id);
    let mut third = desktop.subscribe(&id);
    for phone in [&mut first, &mut second, &mut third] {
        tokio::time::timeout(
            Duration::from_secs(4),
            phone.wait_for(|view| {
                view.owner.is_some() && view.owner != previous_owner && view.error.is_none()
            }),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(
            phone.borrow().snapshot.as_ref().unwrap()["connection"],
            "live"
        );
    }
    assert_eq!(mock.count("thread/resume").await, before + 1);
    assert_eq!(mock.count("thread/start").await, 1);
    assert_eq!(mock.count("turn/start").await, 0);
    desktop.close().await;
    desktop.session.close().await;
}

#[tokio::test]
async fn consecutive_follow_failures_stop_and_a_new_subscription_recovers_all_phones() {
    let f = Fixture::new();
    let mock = MockDesktop::start_control_fixture(&f).await;
    let desktop = desktop(&f).await;
    let id = create(&desktop, &f, &mock).await;
    let mut first = desktop.subscribe(&id);
    tokio::time::timeout(
        Duration::from_secs(4),
        first.wait_for(|view| view.owner.is_some() && view.error.is_none()),
    )
    .await
    .unwrap()
    .unwrap();
    let runtime = codex_mobile_bridge::runtime::read_runtime(&f.paths.runtime_home)
        .unwrap()
        .unwrap();
    f.unpublish_runtime();
    mock.disconnect();
    tokio::time::timeout(Duration::from_secs(4), async {
        let mut failures = 0;
        while failures < 3 {
            first.changed().await.unwrap();
            if first.borrow_and_update().error.is_some() {
                failures += 1;
            }
        }
    })
    .await
    .unwrap();
    assert!(
        tokio::time::timeout(Duration::from_millis(1200), first.changed())
            .await
            .is_err(),
        "连续失败耗尽后不得继续重试"
    );
    runtime.publish(&f.paths.runtime_home).unwrap();
    assert!(desktop.settings(&id).await.unwrap_err().before_send);
    assert_eq!(mock.count("thread/resume").await, 1);
    let mut second = desktop.subscribe(&id);
    for phone in [&mut first, &mut second] {
        tokio::time::timeout(
            Duration::from_secs(4),
            phone.wait_for(|view| view.owner.is_some() && view.error.is_none()),
        )
        .await
        .unwrap()
        .unwrap();
    }
    assert_eq!(mock.count("thread/resume").await, 2);
    assert_eq!(mock.count("turn/start").await, 0);
    desktop.close().await;
    desktop.session.close().await;
}

#[tokio::test]
async fn settings_preserve_model_and_verify_official_permission_and_mode_readback() {
    let f = Fixture::new();
    let mock = MockDesktop::start_control_fixture(&f).await;
    let desktop = desktop(&f).await;
    let id = create(&desktop, &f, &mock).await;
    let before = desktop.settings(&id).await.unwrap();
    for permission in ["read-only", "workspace-write", "full-access"] {
        let result = desktop
            .update_settings(&id, json!({"permissions":permission}))
            .await
            .unwrap();
        assert_eq!(result["permissions"]["mode"], permission);
        assert_eq!(result["model"], before["model"]);
    }
    for mode in ["plan", "default"] {
        let result = desktop
            .update_settings(&id, json!({"mode":mode}))
            .await
            .unwrap();
        assert_eq!(result["mode"], mode);
        assert_eq!(result["model"], before["model"]);
    }
    desktop.close().await;
}

#[tokio::test]
async fn goal_partial_updates_preserve_objective_and_explicit_budget_clearing() {
    let f = Fixture::new();
    let mock = MockDesktop::start_control_fixture(&f).await;
    let desktop = desktop(&f).await;
    let id = create(&desktop, &f, &mock).await;
    let goals = crate::goals::Goals::with_session(desktop.session.clone());
    goals
        .request(
            &id,
            "thread/goal/set",
            json!({"objective":"合成目标","tokenBudget":4000,"status":"paused"}),
        )
        .await
        .unwrap();
    let state = goals
        .request(&id, "thread/goal/set", json!({"status":"active"}))
        .await
        .unwrap();
    assert_eq!(state["goal"]["objective"], "合成目标");
    assert_eq!(state["goal"]["tokenBudget"], 4000);
    let state = goals
        .request(&id, "thread/goal/set", json!({"tokenBudget":null}))
        .await
        .unwrap();
    assert!(state["goal"]["tokenBudget"].is_null());
    let state = goals
        .request(&id, "thread/goal/clear", json!({}))
        .await
        .unwrap();
    assert!(state["goal"].is_null());
    goals.close().await;
    desktop.close().await;
}
#[tokio::test]
async fn official_instance_authorizes_registered_routes_and_reconnects_without_recreating() {
    let f = Fixture::new();
    let mock = MockDesktop::start_control_fixture(&f).await;
    let desktop = desktop(&f).await;
    assert!(desktop.authorize("chat").await.unwrap_err().before_send);
    assert!(
        desktop
            .authorize("../escape")
            .await
            .unwrap_err()
            .before_send
    );
    let id = create(&desktop, &f, &mock).await;
    desktop.authorize(&id).await.unwrap();
    assert_eq!(
        desktop.metadata(&id).await.unwrap()["cwd"],
        json!(f.temp.path())
    );
    let connection = desktop.session.connect().await.unwrap();
    assert!(AppServerConnection::connect(&connection.url).await.is_err());
    let instance = connection.runtime_id();
    desktop.close().await;
    desktop.session.close().await;
    let next = Session::new(f.paths.clone());
    next.enable_shared_fixture();
    assert_eq!(next.connect().await.unwrap().runtime_id(), instance);
    assert_eq!(mock.count("thread/start").await, 1);
    assert_eq!(mock.count("turn/interrupt").await, 0);
    next.close().await;
    mock.wrong_home.store(true, Ordering::Release);
    let wrong = Session::new(f.paths.clone());
    wrong.enable_shared_fixture();
    assert!(wrong.connect().await.is_err());
    wrong.close().await;
}

#[tokio::test]
async fn native_tools_with_shared_control_confirm_cold_thread_before_sending_images() {
    let f = Fixture::new();
    let mock = MockDesktop::start_control_fixture(&f).await;
    let id = crate::native_test_support::CHAT;
    let mut state = support::official_thread(id, false);
    state["thread"]["turns"] = json!([]);
    mock.set_thread(id, state).await;
    mock.unconfirmed_routes.lock().await.insert(id.into());
    let session = Session::new(f.paths.clone());
    session.enable_shared_fixture();
    let connection = session.connect().await.unwrap();
    let (peer, native) = crate::native_test_support::NativePipe::start(&f.paths).await;
    connection.bind_official(native.clone()).unwrap();
    assert!(!connection.has_mcp_tools());
    let desktop = Desktop::with_session(
        f.paths.clone(),
        Arc::new(History::new(f.paths.codex_home.clone())),
        session.clone(),
    );
    let input = [json!({"localPath":f.paths.data_home.join("synthetic.png")})];
    desktop
        .send_message(
            id,
            "识别附件",
            "cold-image-message",
            &input,
            &MessageModel::default(),
        )
        .await
        .unwrap();
    assert!(connection.has_mcp_tools());
    assert!(Arc::ptr_eq(&connection.native_tools().unwrap(), &native));
    desktop.scoped_projects(id).await.unwrap();
    assert_eq!(peer.count("list_projects").await, 1);
    assert!(!mock.unconfirmed_routes.lock().await.contains(id));
    assert_eq!(peer.count("send_message_to_thread").await, 0);
    let calls = mock.calls.lock().await;
    let starts: Vec<_> = calls
        .iter()
        .filter(|call| call["method"] == "turn/start")
        .collect();
    assert_eq!(starts.len(), 1);
    assert_eq!(starts[0]["params"]["threadId"], id);
    assert_eq!(
        starts[0]["params"]["input"][1],
        json!({"type":"localImage","path":input[0]["localPath"]})
    );
    assert!(!calls.iter().any(|call| call["method"] == "thread/start"));
    drop(calls);
    desktop.close().await;
    session.close().await;
}

#[tokio::test]
async fn shared_mcp_uses_the_same_tools_and_manages_archived_threads_without_loading_them() {
    let f = Fixture::new();
    let mock = MockDesktop::start_control_fixture(&f).await;
    let id = crate::native_test_support::CHAT;
    let database = rusqlite::Connection::open(f.paths.codex_home.join("state_5.sqlite")).unwrap();
    database
        .execute("UPDATE threads SET id=? WHERE id='chat'", [id])
        .unwrap();
    mock.set_thread(id, support::official_thread(id, false))
        .await;
    let session = Session::new(f.paths.clone());
    let connection = session.connect().await.unwrap();
    assert!(connection.has_mcp_tools());
    let desktop = Desktop::with_session(
        f.paths.clone(),
        Arc::new(History::new(f.paths.codex_home.clone())),
        session.clone(),
    );
    let (peer, native) = crate::native_test_support::NativePipe::start(&f.paths).await;
    *peer.projects.lock().await = json!({"schemaVersion":2,"projects":*mock.projects.lock().await});
    assert_eq!(
        connection
            .call_tool(id, "list_projects", json!({}), Some("shared-call"))
            .await
            .unwrap(),
        native
            .call_tool(id, "list_projects", json!({}), Some("native-call"))
            .await
            .unwrap(),
    );
    let call = mock
        .calls
        .lock()
        .await
        .iter()
        .find(|call| call["params"]["tool"] == "list_projects")
        .unwrap()
        .clone();
    assert_eq!(call["params"]["threadId"], id);
    assert_eq!(call["params"]["_meta"]["callId"], "shared-call");
    for archived in [true, false, true] {
        let receipt = desktop
            .manage_thread(id, "archive", json!({"archived":archived}))
            .await
            .unwrap();
        assert_eq!(receipt["archived"], archived);
        assert_eq!(
            desktop.history.metadata(id, false).unwrap()["archived"],
            archived
        );
    }
    assert!(
        desktop
            .manage_thread(id, "delete", json!({}))
            .await
            .unwrap_err()
            .before_send
    );
    assert_eq!(mock.count("thread/delete").await, 0);
    let child = crate::native_test_support::OTHER;
    let grandchild = crate::native_test_support::CREATED;
    for (child_id, parent, archived) in [(child, id, false), (grandchild, child, true)] {
        let mut state = support::official_thread(child_id, false);
        state["thread"]["attachedToThreadId"] = json!(parent);
        state["thread"]["archived"] = json!(archived);
        mock.set_thread(child_id, state).await;
    }
    assert_eq!(
        desktop
            .manage_thread(id, "delete", json!({"confirm":"delete-thread"}))
            .await
            .unwrap()["deleted"],
        true
    );
    assert_eq!(mock.count("thread/archive").await, 2);
    assert_eq!(mock.count("thread/unarchive").await, 1);
    let deleted: Vec<String> = mock
        .calls
        .lock()
        .await
        .iter()
        .filter(|call| call["method"] == "thread/delete")
        .map(|call| call["params"]["threadId"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(deleted, [grandchild, child, id]);
    assert!(mock.threads.lock().await.contains_key("other"));
    assert_eq!(mock.count("thread/start").await, 0);
    assert_eq!(mock.count("thread/resume").await, 0);
    assert_eq!(mock.count("codexMobile/appTools/prepare").await, 0);
    native.close();
    desktop.close().await;
    session.close().await;
}

#[tokio::test]
async fn combined_official_connection_keeps_messages_on_local_turns_and_approvals_on_rpc() {
    let f = Fixture::new();
    let mock = MockDesktop::start_control_fixture(&f).await;
    let desktop = desktop(&f).await;
    let id = create(&desktop, &f, &mock).await;
    let control = desktop.session.connect().await.unwrap();
    let (peer, official) = crate::native_test_support::NativePipe::start(&f.paths).await;
    peer.reads.lock().await.insert(id.clone(),json!({"schemaVersion":1,"thread":{"id":id,"kind":"codex","hostId":"local","status":"idle"},"turns":[]}));
    control.bind_official(official.clone()).unwrap();
    let before = mock.count("turn/start").await;
    desktop
        .send_message(
            &id,
            "官方消息",
            "combined-message",
            &[],
            &MessageModel::default(),
        )
        .await
        .unwrap();
    assert_eq!(peer.count("send_message_to_thread").await, 0);
    assert_eq!(mock.count("turn/start").await, before + 1);
    let watch = desktop.subscribe(&id);
    desktop.snapshot(&id).await.unwrap();
    mock.server_request(json!({"id":91,"method":"item/commandExecution/requestApproval","params":{"threadId":id,"turnId":"approval-turn","command":"echo fixed","reason":"合成审批表单"}})).await;
    let pending = snapshot_matching(&desktop, &id, |snapshot| {
        !snapshot["interactions"].as_array().unwrap().is_empty()
    })
    .await;
    let key = pending["interactions"][0]["id"].as_str().unwrap();
    let reply = desktop
        .reply(&id, key, &json!({"decision":"decline"}))
        .await
        .unwrap();
    assert_eq!(reply["resolved"], true);
    assert_eq!(peer.count("send_message_to_thread").await, 0);
    official.close();
    assert!(!control.is_alive());
    drop(watch);
    desktop.close().await;
    desktop.session.close().await;
}

#[tokio::test]
async fn cold_route_read_failures_remain_retryable_without_dispatching_images() {
    for fail_catalog in [true, false] {
        let f = Fixture::new();
        let mock = MockDesktop::start_control_fixture(&f).await;
        let id = crate::native_test_support::CHAT;
        mock.set_thread(id, support::official_thread(id, false))
            .await;
        mock.unconfirmed_routes.lock().await.insert(id.into());
        mock.missing_desktop_tools
            .store(fail_catalog, Ordering::Release);
        mock.reject_confirmed_route
            .store(!fail_catalog, Ordering::Release);
        let desktop = desktop(&f).await;
        let (peer, native) = crate::native_test_support::NativePipe::start(&f.paths).await;
        desktop
            .session
            .connect()
            .await
            .unwrap()
            .bind_official(native)
            .unwrap();
        let work = tokio_util::task::TaskTracker::new();
        let delivery = crate::delivery::Delivery::new(
            crate::operations::Operations::open(&f.paths.data_home).unwrap(),
            desktop.session.clone(),
            work.clone(),
            tokio_util::sync::CancellationToken::new(),
        );
        for attempt in 0..2 {
            let client = desktop.clone();
            let image = json!({"localPath":f.paths.data_home.join("synthetic.png")});
            let result = delivery
                .execute(
                    crate::delivery::OperationIdentity {
                        owner: "phone".into(),
                        key: "retry-cold-image".into(),
                        hash: "same-content".into(),
                        target: id.into(),
                        kind: crate::submissions::MESSAGE,
                    },
                    async move {
                        client
                            .send_message(
                                id,
                                "读取附件",
                                "retry-cold-image",
                                &[image],
                                &MessageModel::default(),
                            )
                            .await
                    },
                )
                .await;
            if attempt == 0 {
                let error = result.unwrap_err();
                assert_eq!(error.outcome.as_deref(), Some("not-dispatched"));
                assert_eq!(
                    delivery
                        .operations
                        .lookup("phone", &["retry-cold-image".into()])
                        .unwrap()[0]["phase"],
                    "not-dispatched"
                );
                assert_eq!(mock.count("turn/start").await, 0);
                assert_eq!(mock.count("turn/steer").await, 0);
                assert_eq!(mock.count("thread/queue/add").await, 0);
                mock.missing_desktop_tools.store(false, Ordering::Release);
                mock.reject_confirmed_route.store(false, Ordering::Release);
            } else {
                result.unwrap();
                assert_eq!(mock.count("turn/start").await, 1);
            }
        }
        assert_eq!(peer.count("send_message_to_thread").await, 0);
        work.close();
        work.wait().await;
        desktop.close().await;
        desktop.session.close().await;
    }
}

#[tokio::test]
async fn shared_submissions_preserve_receipts_across_duplicates_and_reopened_delivery() {
    for active in [false, true] {
        for lost_receipt in [false, true] {
            let f = Fixture::new();
            let mock = MockDesktop::start_control_fixture(&f).await;
            let id = crate::native_test_support::CHAT;
            mock.set_thread(id, support::official_thread(id, active))
                .await;
            mock.native_threads
                .lock()
                .await
                .push(support::native_thread(id, json!("project")));
            mock.drop_next.store(lost_receipt, Ordering::Release);
            let images = crate::images::Images {
                directory: f.paths.data_home.join("images"),
            };
            let image = images
                .save(&[137, 80, 78, 71, 13, 10, 26, 10], "synthetic.png")
                .unwrap();
            let input = json!({"prompt":"原生单次投递","images":[image["id"]],"requestId":"shared-send-once","mode":"now","steer":active});
            for reopening in 0..2 {
                let desktop = desktop(&f).await;
                let (peer, native) = crate::native_test_support::NativePipe::start(&f.paths).await;
                desktop
                    .session
                    .connect()
                    .await
                    .unwrap()
                    .bind_official(native)
                    .unwrap();
                let work = tokio_util::task::TaskTracker::new();
                let delivery = crate::delivery::Delivery::new(
                    crate::operations::Operations::open(&f.paths.data_home).unwrap(),
                    desktop.session.clone(),
                    work.clone(),
                    tokio_util::sync::CancellationToken::new(),
                );
                let submissions = crate::submissions::Submissions::new(
                    delivery.clone(),
                    desktop.session.clone(),
                    desktop.clone(),
                    std::sync::Arc::new(crate::channels::Channels::new(f.paths.clone(), 4319)),
                    images.clone(),
                );
                for _ in 0..2 {
                    desktop.session.connect().await.unwrap();
                    let result = submissions.send("phone".into(), id, input.clone()).await;
                    if lost_receipt {
                        assert_eq!(
                            result.unwrap_err().outcome.as_deref(),
                            Some("unknown"),
                            "reopening={reopening}"
                        );
                    } else {
                        assert_eq!(result.unwrap()["accepted"], true);
                    }
                }
                assert_eq!(
                    delivery
                        .operations
                        .lookup("phone", &["shared-send-once".into()])
                        .unwrap()[0]["phase"],
                    if lost_receipt { "unknown" } else { "accepted" }
                );
                assert_eq!(peer.count("send_message_to_thread").await, 0);
                work.close();
                work.wait().await;
                drop(submissions);
                drop(delivery);
                desktop.close().await;
                desktop.session.close().await;
            }
            assert_eq!(mock.count("turn/start").await, usize::from(!active));
            assert_eq!(mock.count("turn/steer").await, usize::from(active));
            assert_eq!(mock.count("thread/queue/add").await, 0);
            let calls = mock.calls.lock().await;
            assert!(!calls
                .iter()
                .any(|call| call["params"]["tool"] == "send_message_to_thread"));
        }
    }
}

#[tokio::test]
async fn ordinary_send_queues_when_the_desktop_has_already_started_a_turn() {
    let f = Fixture::new();
    let mock = MockDesktop::start_control_fixture(&f).await;
    let id = crate::native_test_support::CHAT;
    mock.set_thread(id, support::official_thread(id, true))
        .await;
    let desktop = desktop(&f).await;
    let (_peer, native) = crate::native_test_support::NativePipe::start(&f.paths).await;
    desktop
        .session
        .connect()
        .await
        .unwrap()
        .bind_official(native)
        .unwrap();
    let result = desktop
        .submit_message(
            id,
            "等上一轮完成",
            "ordinary-send",
            &[],
            &MessageModel::default(),
            false,
        )
        .await
        .unwrap();
    assert_eq!(result["status"], "queued");
    assert_eq!(mock.count("thread/queue/add").await, 1);
    assert_eq!(mock.count("turn/steer").await, 0);
    assert_eq!(mock.count("turn/start").await, 0);
    desktop.close().await;
    desktop.session.close().await;
}

#[tokio::test]
async fn shared_now_steers_text_and_images_without_consuming_the_official_queue() {
    let f = Fixture::new();
    let mock = MockDesktop::start_control_fixture(&f).await;
    let id = crate::native_test_support::CHAT;
    mock.set_thread(id, support::official_thread(id, true))
        .await;
    let queued = json!({"id":"queued-existing","clientUserMessageId":"existing","input":[{"type":"text","text":"稍后处理"}]});
    mock.queues
        .lock()
        .await
        .insert(id.into(), vec![queued.clone()]);
    let desktop = desktop(&f).await;
    let (peer, native) = crate::native_test_support::NativePipe::start(&f.paths).await;
    desktop
        .session
        .connect()
        .await
        .unwrap()
        .bind_official(native)
        .unwrap();
    let image = json!({"localPath":f.paths.data_home.join("synthetic.png")});
    for (message_id, images) in [("now-text", vec![]), ("now-image", vec![image.clone()])] {
        desktop
            .send_message(
                id,
                "现在追加",
                message_id,
                &images,
                &MessageModel::default(),
            )
            .await
            .unwrap();
    }
    let selected = MessageModel {
        model: Some("different-model".into()),
        thinking: Some("low".into()),
    };
    assert!(
        desktop
            .send_message(id, "不能丢弃模型", "now-model", &[], &selected)
            .await
            .unwrap_err()
            .before_send
    );
    assert_eq!(mock.count("turn/steer").await, 2);
    assert_eq!(mock.count("turn/start").await, 0);
    assert_eq!(mock.count("thread/queue/add").await, 0);
    assert_eq!(mock.count("thread/queue/delete").await, 0);
    assert_eq!(peer.count("send_message_to_thread").await, 0);
    assert_eq!(mock.queues.lock().await[id], vec![queued]);
    let calls = mock.calls.lock().await;
    let steers: Vec<_> = calls
        .iter()
        .filter(|call| call["method"] == "turn/steer")
        .collect();
    assert!(steers
        .iter()
        .all(|call| call["params"]["expectedTurnId"] == format!("turn-{id}")));
    assert_eq!(steers[0]["params"]["clientUserMessageId"], "now-text");
    assert_eq!(
        steers[1]["params"]["input"][1],
        json!({"type":"localImage","path":image["localPath"]})
    );
    drop(calls);
    desktop.close().await;
    desktop.session.close().await;
}

#[tokio::test]
async fn shared_continue_uses_the_failed_turn_without_reentering_the_queue_lock() {
    let f = Fixture::new();
    let mock = MockDesktop::start_control_fixture(&f).await;
    let id = crate::native_test_support::CHAT;
    let mut state = support::official_thread(id, false);
    state["thread"]["turns"][0]["status"] = json!("failed");
    mock.set_thread(id, state.clone()).await;
    let desktop = desktop(&f).await;
    let (peer, native) = crate::native_test_support::NativePipe::start(&f.paths).await;
    peer.reads.lock().await.get_mut(id).unwrap()["turns"] = state["thread"]["turns"].clone();
    desktop
        .session
        .connect()
        .await
        .unwrap()
        .bind_official(native)
        .unwrap();
    let turn_id = format!("turn-{id}");
    // 界面收到失败轮次后才能继续。分别计时，避免把首次订阅的等待误判为队列锁重入。
    let mut updates = desktop.subscribe(id);
    tokio::time::timeout(
        Duration::from_secs(4),
        updates.wait_for(|view| {
            view.snapshot.as_ref().is_some_and(|snapshot| {
                snapshot["turns"][0]["id"] == turn_id && snapshot["turns"][0]["status"] == "failed"
            })
        }),
    )
    .await
    .expect("首次订阅未收到失败轮次")
    .unwrap();
    tokio::time::timeout(Duration::from_secs(3), desktop.resume_turn(id, &turn_id))
        .await
        .expect("继续失败轮次不能重入队列锁")
        .unwrap();
    assert_eq!(peer.count("send_message_to_thread").await, 0);
    assert_eq!(mock.count("turn/start").await, 1);
    let calls = mock.calls.lock().await;
    let start = calls
        .iter()
        .find(|call| call["method"] == "turn/start")
        .unwrap();
    assert!(start["params"]["input"][0]["text"]
        .as_str()
        .unwrap()
        .contains(&turn_id));
    drop(calls);
    desktop.close().await;
    desktop.session.close().await;
}

#[tokio::test]
async fn shared_continue_preserves_busy_latest_turn_and_queue_guards() {
    for blocked in ["active", "stale", "completed", "queued"] {
        let f = Fixture::new();
        let mock = MockDesktop::start_control_fixture(&f).await;
        let id = crate::native_test_support::CHAT;
        let mut state = support::official_thread(id, false);
        state["thread"]["turns"][0]["status"] = json!(if blocked == "completed" {
            "completed"
        } else {
            "failed"
        });
        if blocked == "active" {
            state["thread"]["status"] = json!({"type":"active"});
        }
        if blocked == "queued" {
            mock.queues.lock().await.insert(
                id.into(),
                vec![json!({"id":"pending","input":[{"type":"text","text":"待执行"}]})],
            );
        }
        mock.set_thread(id, state.clone()).await;
        let desktop = desktop(&f).await;
        let (peer, native) = crate::native_test_support::NativePipe::start(&f.paths).await;
        peer.reads.lock().await.get_mut(id).unwrap()["turns"] = state["thread"]["turns"].clone();
        desktop
            .session
            .connect()
            .await
            .unwrap()
            .bind_official(native)
            .unwrap();
        let turn_id = if blocked == "stale" {
            "old-turn".into()
        } else {
            format!("turn-{id}")
        };
        let error = desktop.resume_turn(id, &turn_id).await.unwrap_err();
        assert_eq!(error.status, 409, "{blocked}");
        assert!(error.before_send, "{blocked}");
        assert_eq!(mock.count("turn/start").await, 0);
        assert_eq!(mock.count("turn/steer").await, 0);
        assert_eq!(peer.count("send_message_to_thread").await, 0);
        desktop.close().await;
        desktop.session.close().await;
    }
}

#[tokio::test]
async fn shared_async_answer_reaches_the_active_turn_without_waiting_in_queue() {
    let f = Fixture::new();
    let mock = MockDesktop::start_control_fixture(&f).await;
    let id = crate::native_test_support::CHAT;
    let mut state = support::official_thread(id, true);
    state["thread"]["turns"][0]["items"] = json!([{
        "id":"question-item","type":"agentMessage","questions":[{"title":"选择合成答案","options":["甲","乙"]}]
    }]);
    mock.set_thread(id, state.clone()).await;
    let desktop = desktop(&f).await;
    let (peer, native) = crate::native_test_support::NativePipe::start(&f.paths).await;
    peer.reads.lock().await.get_mut(id).unwrap()["turns"] = state["thread"]["turns"].clone();
    desktop
        .session
        .connect()
        .await
        .unwrap()
        .bind_official(native)
        .unwrap();
    let question =
        crate::interactions::async_pending(state["thread"]["turns"].as_array().unwrap()).remove(0);
    let item = question["questions"][0]["id"].as_str().unwrap();
    let receipt = desktop
        .reply(
            id,
            question["id"].as_str().unwrap(),
            &json!({"answers":{item:["乙"]}}),
        )
        .await
        .unwrap();
    assert_eq!(receipt["deliveryStatus"], "accepted");
    assert_eq!(receipt["resolved"], false);
    assert_eq!(peer.count("send_message_to_thread").await, 0);
    assert_eq!(mock.count("turn/steer").await, 1);
    assert_eq!(mock.count("turn/start").await, 0);
    assert_eq!(mock.count("thread/queue/add").await, 0);
    desktop.close().await;
    desktop.session.close().await;
}

#[tokio::test]
async fn shared_reply_returns_confirmation_state_when_official_resolution_does_not_arrive() {
    let f = Fixture::new();
    let mock = MockDesktop::start_control_fixture(&f).await;
    let desktop = desktop(&f).await;
    let id = create(&desktop, &f, &mock).await;
    // 手机仍停留在聊天中；没有订阅的回读允许正常退订并重新读取官方已结束请求。
    let _phone = desktop.subscribe(&id);
    let _ = desktop.snapshot(&id).await.unwrap();
    mock.server_request(json!({"id":819,"method":"item/commandExecution/requestApproval",
        "params":{"threadId":id,"turnId":"synthetic-turn","command":"synthetic","reason":"合成请求"}})).await;
    let snapshot = snapshot_matching(&desktop, &id, |value| {
        !value["interactions"].as_array().unwrap().is_empty()
    })
    .await;
    let request = snapshot["interactions"][0]["id"].as_str().unwrap();
    // 接收回复但不发布 resolved，复现真实确认等待超时。
    mock.pending_requests.lock().await.remove("819");
    let receipt = desktop
        .reply(&id, request, &json!({"decision":"decline"}))
        .await
        .unwrap();
    assert_eq!(receipt["resolved"], false);
    assert_eq!(receipt["deliveryStatus"], "confirming");
    assert_eq!(
        desktop.snapshot(&id).await.unwrap()["interactions"][0]["id"],
        request
    );
    assert_eq!(
        mock.calls
            .lock()
            .await
            .iter()
            .filter(|call| call["id"] == 819 && call.get("method").is_none())
            .count(),
        1
    );
    desktop.close().await;
    desktop.session.close().await;
}

#[tokio::test]
async fn controls_preserve_request_identity_and_queue_atomically_with_attachments() {
    let f = Fixture::new();
    let mock = MockDesktop::start_control_fixture(&f).await;
    let desktop = desktop(&f).await;
    let id = create(&desktop, &f, &mock).await;
    let sent = desktop
        .send_message(
            &id,
            "合成内容",
            "synthetic-message-1",
            &[],
            &MessageModel {
                model: Some("test-model".into()),
                thinking: Some("high".into()),
            },
        )
        .await
        .unwrap();
    let turn = sent["turn"]["id"].as_str().unwrap();
    snapshot_matching(&desktop, &id, |s| {
        s["turns"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["id"] == turn)
    })
    .await;
    let start = mock
        .calls
        .lock()
        .await
        .iter()
        .find(|c| c["method"] == "turn/start")
        .unwrap()
        .clone();
    assert_eq!(start["params"]["model"], "test-model");
    assert_eq!(start["params"]["effort"], "high");
    for (request_id, method, params, answer) in [
        (
            json!(71),
            "item/tool/requestUserInput",
            json!({"questions":[{"id":"color","header":"颜色","question":"选择颜色","options":[{"label":"蓝","description":"合成"}]}]}),
            json!({"answers":{"color":["蓝"]}}),
        ),
        (
            json!("approval"),
            "item/commandExecution/requestApproval",
            json!({"command":"echo synthetic","reason":"验收"}),
            json!({"decision":"decline"}),
        ),
    ] {
        let mut params = params;
        params["threadId"] = json!(id);
        params["turnId"] = json!(turn);
        mock.server_request(json!({"id":request_id,"method":method,"params":params}))
            .await;
        let snapshot = snapshot_matching(&desktop, &id, |s| {
            !s["interactions"].as_array().unwrap().is_empty()
        })
        .await;
        let key = snapshot["interactions"][0]["id"].as_str().unwrap();
        assert_eq!(
            desktop.reply(&id, key, &answer).await.unwrap()["resolved"],
            true
        );
        assert!(
            desktop
                .reply(&id, key, &answer)
                .await
                .unwrap_err()
                .before_send
        );
        let calls = mock.calls.lock().await;
        let replies: Vec<_> = calls
            .iter()
            .filter(|c| c["id"] == request_id && c.get("method").is_none())
            .collect();
        assert_eq!(replies.len(), 1);
    }
    let image = json!({"localPath":f.temp.path().join("synthetic.png")});
    desktop
        .enqueue(&id, "队列一", "synthetic-queue-one", &[image])
        .await
        .unwrap();
    desktop
        .enqueue(&id, "队列二", "synthetic-queue-two", &[])
        .await
        .unwrap();
    let mut queue = desktop.queue(&id).await.unwrap();
    let one = queue["messages"][0]["id"].clone();
    let two = queue["messages"][1]["id"].clone();
    let original = queue["revision"].clone();
    queue=desktop.update_queue(&id,QueueChange::parse(json!({"revision":queue["revision"],"action":"edit","messageId":one,"prompt":"修改内容"})).unwrap()).await.unwrap();
    assert_eq!(queue["messages"][0]["attachmentCount"], 1);
    assert_eq!(
        desktop
            .update_queue(
                &id,
                QueueChange::parse(json!({"revision":original,"action":"delete","messageId":one}))
                    .unwrap()
            )
            .await
            .unwrap_err()
            .status,
        409
    );
    queue = desktop
        .update_queue(
            &id,
            QueueChange::parse(
                json!({"revision":queue["revision"],"action":"reorder","messageIds":[two,one]}),
            )
            .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(queue["messages"][0]["id"], two);
    assert_eq!(
        desktop
            .interrupt(&id, "stale-turn")
            .await
            .unwrap_err()
            .status,
        409
    );
    desktop.interrupt(&id, turn).await.unwrap();
    snapshot_matching(&desktop, &id, |s| {
        s["turns"].as_array().unwrap().last().unwrap()["status"] == "interrupted"
    })
    .await;
    assert_eq!(
        desktop.resume_turn(&id, turn).await.unwrap_err().status,
        409
    );
    queue = desktop
        .update_queue(
            &id,
            QueueChange::parse(
                json!({"revision":queue["revision"],"action":"send","messageId":two}),
            )
            .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(mock.count("thread/queue/start").await, 1);
    assert_eq!(mock.count("turn/start").await, 1);
    assert_eq!(queue["messages"].as_array().unwrap().len(), 1);
    desktop
        .update_queue(
            &id,
            QueueChange::parse(
                json!({"revision":queue["revision"],"action":"delete","messageId":one}),
            )
            .unwrap(),
        )
        .await
        .unwrap();
    assert!(desktop.queue(&id).await.unwrap()["messages"]
        .as_array()
        .unwrap()
        .is_empty());
    let active = snapshot_matching(&desktop, &id, |s| {
        s["turns"].as_array().unwrap().last().unwrap()["status"] == "inProgress"
    })
    .await;
    let last = active["turns"].as_array().unwrap().last().unwrap()["id"]
        .as_str()
        .unwrap();
    desktop.interrupt(&id, last).await.unwrap();
    snapshot_matching(&desktop, &id, |s| {
        s["turns"].as_array().unwrap().last().unwrap()["status"] == "interrupted"
    })
    .await;
    desktop.resume_turn(&id, last).await.unwrap();
    assert_eq!(mock.count("turn/start").await, 2);
    assert_eq!(mock.count("turn/resume").await, 0);
    desktop.close().await;
    desktop.session.close().await;
}

#[tokio::test]
async fn reply_rejoins_follow_while_idle_unsubscribe_is_in_flight() {
    let f = Fixture::new();
    let mock = MockDesktop::start_control_fixture(&f).await;
    let desktop = desktop(&f).await;
    let id = create(&desktop, &f, &mock).await;
    let initial = desktop.subscribe(&id);
    desktop.snapshot(&id).await.unwrap();
    mock.server_request(json!({"id":"idle-question","method":"item/tool/requestUserInput",
        "params":{"threadId":id,"turnId":"synthetic-turn","questions":[{"id":"color","question":"选择颜色"}]}})).await;
    let snapshot = snapshot_matching(&desktop, &id, |snapshot| {
        !snapshot["interactions"].as_array().unwrap().is_empty()
    })
    .await;
    let key = snapshot["interactions"][0]["id"].as_str().unwrap();
    let gate = Arc::new(tokio::sync::Semaphore::new(0));
    *mock.unsubscribe_gate.lock().await = Some(gate.clone());
    drop(initial);
    tokio::time::timeout(Duration::from_secs(4), async {
        while mock.count("thread/unsubscribe").await == 0 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    // 退出回执尚未返回时重新打开聊天，不能绑定已决定退出的旧跟随。
    let reopened = desktop.subscribe(&id);
    gate.add_permits(1);
    let reply = tokio::time::timeout(
        Duration::from_secs(4),
        desktop.reply(&id, key, &json!({"answers":{"color":["蓝"]}})),
    )
    .await
    .expect("重新订阅必须恢复状态跟随并确认原请求结束")
    .unwrap();
    assert_eq!(reply["resolved"], true);
    assert_eq!(mock.count("thread/resume").await, 2);
    assert_eq!(mock.count("thread/start").await, 1);
    assert_eq!(mock.count("thread/unsubscribe").await, 1);
    assert!(
        desktop
            .reply(&id, key, &json!({"answers":{"color":["蓝"]}}))
            .await
            .unwrap_err()
            .before_send
    );
    assert_eq!(
        mock.calls
            .lock()
            .await
            .iter()
            .filter(|call| { call["id"] == "idle-question" && call.get("method").is_none() })
            .count(),
        1
    );
    *mock.unsubscribe_gate.lock().await = None;
    drop(reopened);
    tokio::time::timeout(Duration::from_secs(4), async {
        while mock.count("thread/unsubscribe").await < 2 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(mock.count("thread/resume").await, 2);
    assert_eq!(mock.count("turn/interrupt").await, 0);
    desktop.close().await;
    desktop.session.close().await;
}

#[tokio::test]
async fn reconnect_revokes_old_request_keys_without_submitting_to_a_new_generation() {
    let f = Fixture::new();
    let mock = MockDesktop::start_control_fixture(&f).await;
    let desktop = desktop(&f).await;
    let id = create(&desktop, &f, &mock).await;
    desktop.snapshot(&id).await.unwrap();
    mock.server_request(json!({"id":99,"method":"item/fileChange/requestApproval","params":{"threadId":id,"turnId":"synthetic-turn","reason":"合成审批"}})).await;
    let snapshot = snapshot_matching(&desktop, &id, |s| {
        !s["interactions"].as_array().unwrap().is_empty()
    })
    .await;
    let old = snapshot["interactions"][0]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let generation = desktop.session.connect().await.unwrap().id.clone();
    let mut updates = desktop.subscribe(&id);
    mock.disconnect();
    // 订阅自身恢复连接；不能靠测试主动 connect 掩盖断线后的能力门禁死锁。
    tokio::time::timeout(Duration::from_secs(4), async {
        loop {
            let view = updates.borrow().clone();
            if view
                .owner
                .as_ref()
                .is_some_and(|owner| owner != &generation)
                && view.error.is_none()
            {
                let snapshot = view.snapshot.unwrap();
                assert_eq!(snapshot["interactions"].as_array().unwrap().len(), 1);
                assert_ne!(snapshot["interactions"][0]["id"], old);
                break;
            }
            updates.changed().await.unwrap();
        }
    })
    .await
    .unwrap();
    assert!(
        desktop
            .reply(&id, &old, &json!({"decision":"accept"}))
            .await
            .unwrap_err()
            .before_send
    );
    assert_eq!(
        mock.calls
            .lock()
            .await
            .iter()
            .filter(|call| call["id"] == 99 && call.get("method").is_none())
            .count(),
        0
    );
    desktop.close().await;
    desktop.session.close().await;
}

#[tokio::test]
async fn queue_rejects_unowned_threads_and_malformed_edit_before_writing() {
    let f = Fixture::new();
    let mock = MockDesktop::start_control_fixture(&f).await;
    let desktop = desktop(&f).await;
    assert!(desktop.queue("chat").await.unwrap_err().before_send);
    assert_eq!(mock.count("thread/queue/list").await, 0);
    let id = create(&desktop, &f, &mock).await;
    mock.queues
        .lock()
        .await
        .insert(id.clone(), vec![json!({"id":"broken","input":null})]);
    let queue = desktop.queue(&id).await.unwrap();
    let failure = desktop.update_queue(&id, QueueChange::parse(json!({
        "revision":queue["revision"],"action":"edit","messageId":"broken","prompt":"保留原附件"
    })).unwrap()).await.unwrap_err();
    assert!(failure.before_send);
    assert_eq!(mock.count("thread/queue/update").await, 0);
    desktop.close().await;
    desktop.session.close().await;
}

#[tokio::test]
async fn slow_queue_reads_do_not_delay_turn_completion_or_lose_queue_changes() {
    let f = Fixture::new();
    let mock = MockDesktop::start_control_fixture(&f).await;
    let desktop = desktop(&f).await;
    let id = create(&desktop, &f, &mock).await;
    let active = support::official_thread(&id, true);
    mock.set_thread(&id, active.clone()).await;
    let gate = Arc::new(tokio::sync::Semaphore::new(0));
    *mock.queue_read_gate.lock().await = Some(gate.clone());
    let queued = json!({
        "id":"queued","clientUserMessageId":"queued","input":[{"type":"text","text":"等待执行"}]
    });
    mock.queues
        .lock()
        .await
        .insert(id.clone(), vec![queued.clone()]);
    let mut updates = desktop.subscribe(&id);
    let mut expected_reads = 1;
    for initial in [true, false] {
        let mut turn = active["thread"]["turns"][0].clone();
        if !initial {
            turn["id"] = json!("next-turn");
            mock.queues
                .lock()
                .await
                .insert(id.clone(), vec![queued.clone()]);
            mock.broadcasts
                .send(json!({"method":"turn/started","params":{
                    "threadId":id,"turn":turn
                }}))
                .unwrap();
            mock.broadcasts
                .send(json!({"method":"thread/queue/changed","params":{"threadId":id}}))
                .unwrap();
        }
        tokio::time::timeout(Duration::from_secs(4), async {
            while mock.count("thread/queue/list").await < expected_reads {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        let started = std::time::Instant::now();
        let mut completed = turn;
        completed["status"] = json!("completed");
        completed["items"][0]["text"] = json!(if initial {
            "首次读取期间已完成"
        } else {
            "刷新期间已完成"
        });
        mock.broadcasts
            .send(json!({"method":"turn/completed","params":{"threadId":id,"turn":completed}}))
            .unwrap();
        mock.broadcasts.send(json!({"method":"thread/status/changed","params":{"threadId":id,"status":{"type":"idle"}}})).unwrap();
        // 等待中的队列回执仍包含旧条目；新通知必须在其返回后再读取一次。
        mock.queues.lock().await.insert(id.clone(), vec![]);
        mock.broadcasts
            .send(json!({"method":"thread/queue/changed","params":{"threadId":id}}))
            .unwrap();
        tokio::time::timeout(
            Duration::from_secs(1),
            updates.wait_for(|view| {
                view.snapshot.as_ref().is_some_and(|snapshot| {
                    let latest = snapshot["turns"]
                        .as_array()
                        .and_then(|turns| turns.last())
                        .unwrap();
                    snapshot["thread"]["status"]["type"] == "idle"
                        && latest["status"] == "completed"
                        && latest["items"][0]["text"] == completed["items"][0]["text"]
                })
            }),
        )
        .await
        .expect("任务完成不能等待队列回执")
        .unwrap();
        eprintln!(
            "queue-held completion: initial={initial}, elapsed_ms={}",
            started.elapsed().as_millis()
        );
        assert!(updates.borrow().error.is_none());
        assert_eq!(mock.count("thread/queue/list").await, expected_reads);
        gate.add_permits(1);
        tokio::time::timeout(
            Duration::from_secs(4),
            updates.wait_for(|view| {
                view.queue
                    .as_ref()
                    .is_some_and(|queue| queue["messages"][0]["id"] == "queued")
            }),
        )
        .await
        .unwrap()
        .unwrap();
        expected_reads += 1;
        tokio::time::timeout(Duration::from_secs(4), async {
            while mock.count("thread/queue/list").await < expected_reads {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        gate.add_permits(1);
        tokio::time::timeout(
            Duration::from_secs(4),
            updates.wait_for(|view| {
                view.queue
                    .as_ref()
                    .is_some_and(|queue| queue["messages"] == json!([]))
            }),
        )
        .await
        .unwrap()
        .unwrap();
        expected_reads += 1;
    }
    assert_eq!(mock.count("turn/start").await, 0);
    assert_eq!(mock.count("turn/steer").await, 0);
    desktop.close().await;
    desktop.session.close().await;
}

#[tokio::test]
async fn queue_read_failures_stay_local_and_reconnection_discards_old_queue() {
    let f = Fixture::new();
    let mock = MockDesktop::start_control_fixture(&f).await;
    let desktop = desktop(&f).await;
    let id = create(&desktop, &f, &mock).await;
    mock.reject_queue_list.store(true, Ordering::Release);
    let mut updates = desktop.subscribe(&id);
    tokio::time::timeout(Duration::from_secs(4), async {
        loop {
            if updates.borrow().queue_error.is_some() {
                break;
            }
            updates.changed().await.unwrap();
        }
    })
    .await
    .unwrap();
    let first = updates.borrow().clone();
    assert!(first.error.is_none());
    assert!(first.queue.is_none());
    assert!(first.snapshot.is_some());
    let generation = first.owner.unwrap();
    desktop
        .send_message(
            &id,
            "初次队列失败仍可发送",
            "queue-read-start",
            &[],
            &MessageModel::default(),
        )
        .await
        .unwrap();
    assert_eq!(mock.count("turn/start").await, 1);

    mock.reject_queue_list.store(false, Ordering::Release);
    desktop
        .enqueue(&id, "保留队列", "saved-queue", &[])
        .await
        .unwrap();
    let queue = desktop.queue(&id).await.unwrap();
    assert_eq!(queue["messages"].as_array().unwrap().len(), 1);
    assert!(updates.borrow().queue_error.is_none());
    mock.reject_queue_list.store(true, Ordering::Release);
    mock.broadcasts
        .send(json!({"method":"thread/queue/changed","params":{"threadId":id}}))
        .unwrap();
    tokio::time::timeout(Duration::from_secs(4), async {
        loop {
            if updates.borrow().queue_error.is_some() {
                break;
            }
            updates.changed().await.unwrap();
        }
    })
    .await
    .unwrap();
    assert_eq!(updates.borrow().queue, Some(queue));
    assert!(updates.borrow().error.is_none());
    desktop
        .send_message(
            &id,
            "队列刷新失败仍可立即追加",
            "queue-read-steer",
            &[],
            &MessageModel::default(),
        )
        .await
        .unwrap();
    assert_eq!(mock.count("turn/steer").await, 1);
    let live = desktop.snapshot(&id).await.unwrap();
    assert_eq!(live["connection"], "live");
    let turn = live["turns"].as_array().unwrap().last().unwrap().clone();
    let mut completed = turn;
    completed["status"] = json!("completed");
    mock.broadcasts
        .send(json!({"method":"turn/completed","params":{"threadId":id,"turn":completed}}))
        .unwrap();
    snapshot_matching(&desktop, &id, |snapshot| {
        snapshot["turns"].as_array().unwrap().last().unwrap()["status"] == "completed"
    })
    .await;

    mock.disconnect();
    tokio::time::timeout(Duration::from_secs(4), async {
        loop {
            let view = updates.borrow().clone();
            if view
                .owner
                .as_ref()
                .is_some_and(|owner| owner != &generation)
                && view.queue_error.is_some()
            {
                assert!(view.queue.is_none());
                assert!(view.error.is_none());
                break;
            }
            updates.changed().await.unwrap();
        }
    })
    .await
    .unwrap();
    mock.reject_queue_list.store(false, Ordering::Release);
    desktop.queue(&id).await.unwrap();
    assert!(updates.borrow().queue_error.is_none());
    assert_eq!(mock.count("turn/start").await, 1);
    assert_eq!(mock.count("turn/steer").await, 1);
    desktop.close().await;
    desktop.session.close().await;
}
