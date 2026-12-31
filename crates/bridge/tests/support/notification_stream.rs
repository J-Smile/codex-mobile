use super::*;
use crate::{
    config::ServiceConfig,
    http::Bridge,
    test_support::{self as support, login, server, Fixture, MockDesktop},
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
                    let data: Value = serde_json::from_str(data).unwrap();
                    if let Some(checkpoint) = data["checkpoint"].as_str() {
                        assert_eq!(
                            event.lines().find_map(|line| line.strip_prefix("id: ")),
                            Some(checkpoint)
                        );
                    }
                    return (kind.to_owned(), data);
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
#[ignore = "六组各60秒的隔离实时负载，单独记录性能指标"]
async fn realtime_history_consumer_load_matrix() {
    use std::sync::{atomic::Ordering, Mutex};
    use tokio::time::Instant;
    for history_count in [700, 7000] {
        for consumers in [1, 2, 10] {
            let f = Fixture::new();
            let mock = MockDesktop::start_control_fixture(&f).await;
            let id = crate::native_test_support::CHAT;
            rusqlite::Connection::open(f.paths.codex_home.join("state_5.sqlite")).unwrap()
                .execute("INSERT INTO threads (id,title,cwd,thread_source) VALUES (?,'隔离性能夹具','/fixture','user')", [id]).unwrap();
            mock.native_threads
                .lock()
                .await
                .push(support::native_thread(id, json!("project")));
            let mut source = support::official_thread(id, true);
            let items: Vec<_> = (0..history_count).map(|index| json!({"id":format!("history-{index}"),"type":"agentMessage","text":"h".repeat(512)})).collect();
            source["thread"]["turns"][0]["items"] = json!(items);
            mock.set_thread(id, source).await;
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
            let mut live = app.desktop.subscribe(id);
            tokio::time::timeout(
                Duration::from_secs(3),
                live.wait_for(|view| view.snapshot.is_some() && view.queue.is_some()),
            )
            .await
            .unwrap()
            .unwrap();
            mock.broadcasts.send(json!({"method":"item/started","params":{"threadId":id,"turnId":format!("turn-{id}"),"item":{"id":"answer","type":"agentMessage","text":""}}})).unwrap();
            tokio::time::timeout(
                Duration::from_secs(3),
                live.wait_for(|view| {
                    view.snapshot.as_ref().is_some_and(|snapshot| {
                        snapshot["turns"][0]["items"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .any(|item| item["id"] == "answer")
                    })
                }),
            )
            .await
            .unwrap()
            .unwrap();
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
            app.goals
                .request(id, "thread/goal/get", json!({}))
                .await
                .unwrap();
            let times = Arc::new(Mutex::new(Vec::<Instant>::new()));
            let mut readers = vec![];
            for _ in 0..consumers {
                let mut response = client.get(format!("{base}/api/threads/{id}/events?textAppends=1&compactTextAppends=1&resume=1&items=1"))
                    .header("cookie", cookie).send().await.unwrap();
                let mut pending = String::new();
                assert_eq!(next_event(&mut response, &mut pending).await.0, "snapshot");
                let times = times.clone();
                readers.push(tokio::spawn(async move {
                    let mut received = 0;
                    let mut latencies = vec![];
                    while received < 3000 * 512 {
                        let (kind, update) = next_event(&mut response, &mut pending).await;
                        if kind != "update" {
                            continue;
                        }
                        assert!(update.get("turns").is_none(), "稳定负载不能重传历史顺序");
                        for append in update["textAppends"].as_array().unwrap() {
                            assert_eq!(append["offset"], received);
                            let text = append["text"].as_str().unwrap();
                            assert!(text.bytes().all(|byte| byte == b'x'));
                            let arrived = Instant::now();
                            let sent = times.lock().unwrap();
                            for index in received / 512..(received + text.len()) / 512 {
                                latencies.push((arrived - sent[index]).as_micros() as u64);
                            }
                            received += text.len();
                        }
                    }
                    latencies
                }));
            }
            let reads = app.history.metadata_reads.load(Ordering::Relaxed);
            let started = Instant::now();
            for index in 0..3000 {
                tokio::time::sleep_until(started + Duration::from_millis(index * 20)).await;
                times.lock().unwrap().push(Instant::now());
                mock.broadcasts.send(json!({"method":"item/agentMessage/delta","params":{"threadId":id,"turnId":format!("turn-{id}"),"itemId":"answer","delta":"x".repeat(512)}})).unwrap();
            }
            let mut report = vec![];
            for reader in readers {
                let mut latencies = reader.await.unwrap();
                assert_eq!(latencies.len(), 3000);
                latencies.sort_unstable();
                report.push(json!({"samples":latencies.len(),"p50_us":latencies[1499],"p95_us":latencies[2849],"p99_us":latencies[2969],"max_us":latencies[2999]}));
            }
            let metadata_reads = app.history.metadata_reads.load(Ordering::Relaxed) - reads;
            assert_eq!(metadata_reads, 0);
            assert_eq!(mock.count("thread/resume").await, 1);
            assert_eq!(mock.count("turn/start").await, 0);
            println!(
                "REALTIME_LOAD {}",
                json!({"history":history_count,"consumers":consumers,"duration_ms":started.elapsed().as_millis(),"metadata_reads":metadata_reads,"resume":1,"writes":0,"clients":report,"boundary":"mock official notification to HTTP SSE parsed; excludes browser, encryption and paint"})
            );
            drop(live);
            server.stop().await.unwrap();
        }
    }
}

// 与实时窗口用例共用库测试的进程身份缓存，避免 macOS 反复启动 ps 占用首帧时限。
#[tokio::test]
async fn live_history_skips_a_hidden_prefix_and_reads_a_saved_summary_at_the_boundary() {
    let f = Fixture::new();
    let id = "11111111-1111-4111-8111-111111111111";
    let mock = MockDesktop::start_control_fixture(&f).await;
    let hidden = json!({"id":"hidden","type":"reasoning","summary":[],"content":["隐藏正文"],"detailsAvailable":true});
    let first = json!({"id":"first","type":"agentMessage","text":"最早可见"});
    let mut source = support::official_thread(id, false);
    source["thread"]["turns"][0]["id"] = json!("t");
    source["thread"]["turns"][0]["items"] =
        json!([hidden, first, {"id":"new","type":"agentMessage","text":"未落库"}]);
    mock.set_thread(id, source.clone()).await;
    rusqlite::Connection::open(f.paths.codex_home.join("state_5.sqlite"))
        .unwrap()
        .execute("UPDATE threads SET id=? WHERE id='other'", [id])
        .unwrap();
    let db =
        rusqlite::Connection::open(f.paths.codex_home.join("thread_history_1.sqlite")).unwrap();
    db.execute(
        "INSERT INTO thread_turns VALUES (?,'t',1,'completed',NULL,1,2)",
        [id],
    )
    .unwrap();
    db.execute(
        "INSERT INTO thread_items VALUES (?1,'t','hidden',1,?2,'reasoning',1),
                                         (?1,'t','first',2,?3,'agentMessage',2)",
        rusqlite::params![id, hidden.to_string(), first.to_string()],
    )
    .unwrap();

    let server = server(&f).await;
    let mut live = server.app.desktop.subscribe(id);
    tokio::time::timeout(
        Duration::from_secs(3),
        live.wait_for(|view| view.snapshot.is_some()),
    )
    .await
    .unwrap()
    .unwrap();
    let client = reqwest::Client::new();
    let cookie = login(&server, &client).await;
    let url = format!("http://{}/api/threads/{id}/history?items=1", server.address);
    let detail = client
        .get(format!(
            "http://{}/api/threads/{id}/item?itemId=hidden",
            server.address
        ))
        .header("cookie", &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(detail.status(), 404);
    let read = async |cursor: &str| {
        client
            .get(&url)
            .header("cookie", &cookie)
            .query(&[("cursor", cursor)])
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()
    };
    let cursor = codex_mobile_bridge::history::encode_cursor(
        &json!({"window":1,"threadId":id,"turnId":"t","itemId":"new"}),
    );
    let page = read(&cursor).await;
    assert_eq!(page["turns"][0]["items"], json!([first]));
    assert_eq!(page["turns"][0]["itemsPartial"], true);
    assert!(page["nextCursor"].is_null());

    // 实时窗口还只有隐藏正文，历史库已经补齐可见摘要。
    db.execute(
        "UPDATE thread_items SET item_json=json_set(item_json,'$.summary',json_array('已保存'))
         WHERE thread_id=? AND item_id='hidden'",
        [id],
    )
    .unwrap();
    let page = read(&cursor).await;
    let older = read(page["nextCursor"].as_str().unwrap()).await;
    assert_eq!(
        older["turns"][0]["items"],
        json!([{"id":"hidden","type":"reasoning","summary":["已保存"]}])
    );
    assert_eq!(older["turns"][0]["itemsPartial"], true);
    assert!(!older.to_string().contains("隐藏正文"));
    assert!(older["nextCursor"].is_null());

    // 历史库只索引到轮次时，仍能翻到上一轮的失败状态。
    db.execute("DELETE FROM thread_items WHERE thread_id=?", [id])
        .unwrap();
    db.execute(
        "INSERT INTO thread_turns VALUES (?,'previous',0,'failed',NULL,0,1)",
        [id],
    )
    .unwrap();
    let page = read(&cursor).await;
    let previous = read(page["nextCursor"].as_str().unwrap()).await;
    assert_eq!(previous["turns"][0]["id"], "previous");
    assert_eq!(previous["turns"][0]["status"], "failed");
    assert!(previous["nextCursor"].is_null());

    // 上一轮依次只在库中、两处都有、只在实时窗口中。每次都应先补回本轮摘要。
    db.execute(
        "INSERT INTO thread_items VALUES (?1,'t','hidden',1,?2,'reasoning',1),
                                         (?1,'t','first',2,?3,'agentMessage',2)",
        rusqlite::params![
            id,
            json!({"id":"hidden","type":"reasoning","summary":["已保存"],"content":["隐藏正文"]})
                .to_string(),
            first.to_string()
        ],
    )
    .unwrap();
    let before_first = codex_mobile_bridge::history::encode_cursor(
        &json!({"window":1,"threadId":id,"turnId":"t","itemId":"first"}),
    );
    let saved = read(&before_first).await;
    assert_eq!(saved["turns"][0]["status"], "failed");
    assert_eq!(saved["turns"][1], older["turns"][0]);
    let previous_live = json!({"id":"previous","status":"completed","items":[
        {"id":"only-live","type":"agentMessage","text":"实时上一轮"}
    ]});
    source["thread"]["turns"]
        .as_array_mut()
        .unwrap()
        .insert(0, previous_live);
    source["thread"]["turns"].as_array_mut().unwrap().push(json!({
        "id":"latest","status":"completed","items":[{"id":"end","type":"agentMessage","text":"最新轮"}]
    }));
    let mut resync = async |source: &Value, first_turn: &str| {
        mock.set_thread(id, source.clone()).await;
        mock.broadcasts
            .send(json!({"method":"codexMobile/resync","params":{}}))
            .unwrap();
        tokio::time::timeout(
            Duration::from_secs(3),
            live.wait_for(|view| {
                view.snapshot
                    .as_ref()
                    .is_some_and(|s| s["turns"][0]["id"] == first_turn)
            }),
        )
        .await
        .unwrap()
        .unwrap();
    };
    resync(&source, "previous").await;
    // 空轮的合法游标用 null。错误类型不能被当成空轮，直接跳过本轮。
    let malformed = codex_mobile_bridge::history::encode_cursor(
        &json!({"window":1,"threadId":id,"turnId":"t","itemId":7}),
    );
    let response = client
        .get(&url)
        .header("cookie", &cookie)
        .query(&[("cursor", malformed)])
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 400);
    for saved_previous in [true, false] {
        if !saved_previous {
            db.execute(
                "DELETE FROM thread_turns WHERE thread_id=? AND turn_id='previous'",
                [id],
            )
            .unwrap();
        }
        let page = read(&before_first).await;
        assert_eq!(page["turns"].as_array().unwrap().len(), 2);
        assert_eq!(page["turns"][0]["items"][0]["id"], "only-live");
        assert_eq!(page["turns"][1]["items"], older["turns"][0]["items"]);
        assert_eq!(page["turns"][1]["itemsPartial"], true);
        assert!(!page.to_string().contains("隐藏正文"));
        assert!(page["nextCursor"].is_null());

        let from_new = read(&cursor).await;
        assert_eq!(from_new["turns"][0], page["turns"][0]);
        assert_eq!(
            from_new["turns"][1]["items"],
            json!([older["turns"][0]["items"][0], first])
        );
        assert!(from_new["nextCursor"].is_null());

        let before_end = codex_mobile_bridge::history::encode_cursor(
            &json!({"window":1,"threadId":id,"turnId":"latest","itemId":"end"}),
        );
        let middle = read(&before_end).await;
        assert_eq!(middle["turns"].as_array().unwrap().len(), 1);
        assert_eq!(middle["turns"][0]["items"][0]["id"], "first");
        assert_eq!(middle["turns"][0]["itemsPartial"], true);
        assert_eq!(middle["nextCursor"], before_first);
        assert_eq!(
            read(middle["nextCursor"].as_str().unwrap()).await["turns"],
            page["turns"]
        );
    }
    // 新增的 late 还未入库。旧游标 first 和新游标 late 都要能取回更早的已保存摘要。
    source["thread"]["turns"].as_array_mut().unwrap().remove(0);
    source["thread"]["turns"][0]["items"]
        .as_array_mut()
        .unwrap()
        .insert(
            1,
            json!({"id":"late","type":"reasoning","summary":["新摘要"],"content":["隐藏正文"]}),
        );
    resync(&source, "t").await;
    let late = read(&before_first).await;
    assert_eq!(
        late["turns"][0]["items"],
        json!([{"id":"late","type":"reasoning","summary":["新摘要"]}])
    );
    let before_late = late["nextCursor"].as_str().unwrap();
    assert_eq!(
        codex_mobile_bridge::history::decode_cursor(before_late).unwrap()["itemId"],
        "late"
    );
    assert_eq!(read(before_late).await["turns"], older["turns"]);
    let expired = codex_mobile_bridge::history::encode_cursor(
        &json!({"window":1,"threadId":id,"turnId":"t","itemId":"removed"}),
    );
    let response = client
        .get(&url)
        .header("cookie", &cookie)
        .query(&[("cursor", expired)])
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 404);
    assert!(server.app.desktop.live_item(id, "new").await.is_some());
    f.unpublish_runtime();
    assert!(server.app.desktop.live_item(id, "new").await.is_none());
    let retired = client
        .get(&url)
        .header("cookie", &cookie)
        .query(&[("cursor", &cursor)])
        .send()
        .await
        .unwrap();
    assert_eq!(retired.status(), 404);
    assert_eq!(read(&before_first).await["turns"], older["turns"]);
    drop(live);
    server.stop().await.unwrap();
}

#[tokio::test]
async fn item_window_stream_and_live_history_preserve_unpersisted_items_and_completion() {
    let f = Fixture::new();
    let mock = MockDesktop::start_control_fixture(&f).await;
    let id = crate::native_test_support::CHAT;
    rusqlite::Connection::open(f.paths.codex_home.join("state_5.sqlite")).unwrap()
        .execute("INSERT INTO threads (id,title,cwd,thread_source) VALUES (?,'窗口夹具','/fixture','user')", [id]).unwrap();
    mock.native_threads
        .lock()
        .await
        .push(support::native_thread(id, json!("project")));
    let mut source = support::official_thread(id, true);
    source["thread"]["turns"][0]["items"] = json!((0..103)
        .map(|index| json!({"id":format!("item-{index}"),"type":"agentMessage","text":"正文🙂"}))
        .collect::<Vec<_>>());
    mock.set_thread(id, source).await;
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
    let mut live = app.desktop.subscribe(id);
    tokio::time::timeout(
        Duration::from_secs(3),
        live.wait_for(|view| view.snapshot.is_some() && view.queue.is_some()),
    )
    .await
    .unwrap()
    .unwrap();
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
        .get(format!(
            "{base}/api/threads/{id}/events?textAppends=1&compactTextAppends=1&resume=1&items=1"
        ))
        .header("cookie", cookie)
        .send()
        .await
        .unwrap();
    let mut pending = String::new();
    let (kind, initial) = next_event(&mut response, &mut pending).await;
    assert_eq!(kind, "snapshot");
    assert_eq!(initial["turns"][0]["items"].as_array().unwrap().len(), 40);
    assert_eq!(initial["turns"][0]["items"][0]["id"], "item-63");
    let mut cursor = initial["nextCursor"].as_str().unwrap().to_owned();
    let mut pages = vec![];
    loop {
        let page: Value = client
            .get(format!(
                "{base}/api/threads/{id}/history?items=1&cursor={cursor}"
            ))
            .header("cookie", cookie)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        let next = page["nextCursor"].as_str().map(str::to_owned);
        pages.push(page);
        let Some(next) = next else {
            break;
        };
        cursor = next;
        assert!(pages.len() < 4);
    }
    let ids: Vec<_> = pages
        .iter()
        .rev()
        .chain(std::iter::once(&initial))
        .flat_map(|page| page["turns"].as_array().unwrap())
        .flat_map(|turn| turn["items"].as_array().unwrap())
        .map(|item| item["id"].as_str().unwrap())
        .collect();
    assert_eq!(
        ids,
        (0..103)
            .map(|index| format!("item-{index}"))
            .collect::<Vec<_>>()
    );
    mock.broadcasts.send(json!({"method":"item/started","params":{"threadId":id,"turnId":format!("turn-{id}"),"item":{"id":"latest","type":"agentMessage","text":"继续"}}})).unwrap();
    let latest = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let (_, update) = next_event(&mut response, &mut pending).await;
            if update["updates"]
                .as_array()
                .is_some_and(|items| items.iter().any(|item| item["item"]["id"] == "latest"))
            {
                break update;
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(
        latest["turns"][0]["itemOrder"].as_array().unwrap().len(),
        41
    );
    assert_eq!(latest["turns"][0]["itemOrder"][0], "item-63");
    assert_eq!(latest["turns"][0]["itemsPartial"], true);
    mock.broadcasts.send(json!({"method":"turn/completed","params":{"threadId":id,"turn":{"id":format!("turn-{id}"),"status":"completed"}}})).unwrap();
    loop {
        let (_, update) = next_event(&mut response, &mut pending).await;
        if update["turns"][0]["status"] == "completed" {
            assert_eq!(update["turns"][0]["itemOrder"][0], "item-63");
            break;
        }
    }
    assert!(!mock
        .calls
        .lock()
        .await
        .iter()
        .any(|call| call["method"] == "turn/start"));
    drop(response);
    let large_text = "完整长正文🙂".repeat(60_000);
    mock.broadcasts.send(json!({"method":"turn/started","params":{"threadId":id,"turn":{"id":"large-turn","status":"inProgress","items":[]}}})).unwrap();
    mock.broadcasts.send(json!({"method":"item/started","params":{"threadId":id,"turnId":"large-turn","item":{"id":"large-answer","type":"agentMessage","text":large_text}}})).unwrap();
    tokio::time::timeout(
        Duration::from_secs(3),
        live.wait_for(|view| {
            view.snapshot.as_ref().is_some_and(|snapshot| {
                snapshot["turns"].as_array().unwrap().iter().any(|turn| {
                    turn["id"] == "large-turn"
                        && turn["items"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .any(|item| item["id"] == "large-answer")
                })
            })
        }),
    )
    .await
    .unwrap()
    .unwrap();
    let mut large = client
        .get(format!(
            "{base}/api/events?scope=thread&threadId={id}&items=1&parts=1"
        ))
        .header("cookie", cookie)
        .send()
        .await
        .unwrap();
    let (_, initial) = next_event(&mut large, &mut String::new()).await;
    let item = &initial["turns"].as_array().unwrap().last().unwrap()["items"][0];
    let version = item["detailVersion"].as_str().unwrap();
    assert!(item["text"].as_str().unwrap().len() < 16 * 1024);
    mock.broadcasts.send(json!({"method":"item/agentMessage/delta","params":{"threadId":id,"turnId":"large-turn","itemId":"large-answer","delta":"尾部"}})).unwrap();
    let mut pending = String::new();
    loop {
        let (_, update) = next_event(&mut large, &mut pending).await;
        if update["textAppends"][0]["text"] == "尾部" {
            assert_eq!(
                update["textAppends"][0]["offset"],
                large_text.encode_utf16().count()
            );
            break;
        }
    }
    let url = format!("{base}/api/threads/{id}/item?itemId=large-answer&version={version}");
    let detail: Value = client
        .get(&url)
        .header("cookie", cookie)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(detail["item"]["text"], large_text);
    mock.broadcasts.send(json!({"method":"item/completed","params":{"threadId":id,"turnId":"large-turn","item":{"id":"large-answer","type":"agentMessage","text":"最终更正"}}})).unwrap();
    loop {
        let (_, update) = next_event(&mut large, &mut pending).await;
        if update["updates"].as_array().is_some_and(|updates| {
            updates
                .iter()
                .any(|entry| entry["item"]["text"] == "最终更正")
        }) {
            break;
        }
    }
    assert_eq!(
        client
            .get(&url)
            .header("cookie", cookie)
            .send()
            .await
            .unwrap()
            .status(),
        409
    );
    assert_eq!(mock.count("turn/start").await, 0);
    drop(large);
    drop(live);
    server.stop().await.unwrap();
}

#[tokio::test]
async fn catalog_reconnect_requires_matching_epoch_and_revision_for_ready() {
    use std::sync::atomic::Ordering;

    let f = Fixture::new();
    let mock = MockDesktop::start_control_fixture(&f).await;
    mock.catalog_events.store(true, Ordering::Release);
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
    let catalog_url = format!("{base}/api/events?scope=catalog&parts=1");
    let url = format!("{catalog_url}&window=recent&limit=50");
    let subscribe = |url: &str| client.get(url).header("cookie", cookie).send();
    let status_reads = mock.count("thread/list").await;
    let mut original = subscribe(&url).await.unwrap();
    assert_eq!(original.status(), StatusCode::OK);
    let mut pending = String::new();
    let (kind, initial) = next_event(&mut original, &mut pending).await;
    assert_eq!(kind, "scope");
    assert_eq!(initial["scope"], "catalog");
    assert_eq!(initial["mode"], "snapshot");
    let epoch = initial["epoch"].as_str().unwrap();
    let revision = initial["revision"].as_u64().unwrap();
    // 同一窗口共用目录，但每条无基线的流都应收到完整首帧。
    let mut peer = subscribe(&url).await.unwrap();
    let mut peer_pending = String::new();
    let (kind, peer_initial) = next_event(&mut peer, &mut peer_pending).await;
    assert_eq!(kind, "scope");
    assert_eq!(peer_initial, initial);
    let baseline = format!("epoch={epoch}&revision={revision}");
    let resume_url = format!("{url}&{baseline}");
    let reconnect = || async {
        let mut response = subscribe(&resume_url).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let (kind, payload) = next_event(&mut response, &mut String::new()).await;
        assert_eq!(kind, "scope");
        assert_eq!(payload["scope"], "catalog");
        payload
    };
    assert_eq!(
        reconnect().await,
        json!({"scope":"catalog","epoch":epoch,"revision":revision,"mode":"ready"})
    );
    assert_eq!(app.session.connections.receiver_count(), 1);
    // 两条流和一次重连共用首帧的状态查询，索引读取决策由 catalog.rs 单独验证。
    assert_eq!(mock.count("thread/list").await, status_reads + 1);

    // 夹具只有两行，扩窗后内容和版本相同，仍须拒绝旧窗口的基线。
    let expanded_url = format!("{catalog_url}&window=recent&limit=100&{baseline}");
    let mut expanded = subscribe(&expanded_url).await.unwrap();
    let mut expanded_pending = String::new();
    let (kind, larger) = next_event(&mut expanded, &mut expanded_pending).await;
    assert_eq!(kind, "scope");
    assert_eq!(larger["mode"], "snapshot");
    assert_ne!(larger["epoch"].as_str().unwrap(), epoch);
    assert_eq!(larger["revision"], revision);
    assert_eq!(larger["data"], initial["data"]);

    // 两行都重复旧标题，先让 other 的显式改名标记前面事件已处理。
    for row in initial["data"]["threads"].as_array().unwrap() {
        mock.broadcasts
            .send(json!({
                "method":"codexMobile/catalog/changed",
                "params":{"threadId":row["id"],"title":row["title"]}
            }))
            .unwrap();
    }
    mock.broadcasts
        .send(json!({
            "method":"codexMobile/catalog/changed",
            "params":{"threadId":"other","title":"目录更新"}
        }))
        .unwrap();
    let (kind, changed) = next_event(&mut original, &mut pending).await;
    assert_eq!(kind, "scope");
    assert_eq!(changed["mode"], "snapshot");
    assert_eq!(changed["epoch"], epoch);
    assert_eq!(changed["revision"], revision + 1);
    assert!(changed["data"]["threads"]
        .as_array()
        .unwrap()
        .iter()
        .any(|row| row["id"] == "other" && row["title"] == "目录更新"));
    let (kind, peer_changed) = next_event(&mut peer, &mut peer_pending).await;
    assert_eq!(kind, "scope");
    assert_eq!(peer_changed, changed);
    let (kind, larger_changed) = next_event(&mut expanded, &mut expanded_pending).await;
    assert_eq!(kind, "scope");
    assert_eq!(larger_changed["epoch"], larger["epoch"]);
    assert_eq!(larger_changed["revision"], revision + 1);
    assert_eq!(larger_changed["data"], changed["data"]);
    assert_eq!(reconnect().await, changed);

    // chat 只更新夹具索引。重复标题不能遮住它，另一行的事件标题仍应保留。
    rusqlite::Connection::open(f.paths.codex_home.join("state_5.sqlite"))
        .unwrap()
        .execute("UPDATE threads SET title='索引改名' WHERE id='chat'", [])
        .unwrap();
    let (kind, indexed) = next_event(&mut original, &mut pending).await;
    assert_eq!(kind, "scope");
    let mut expected = changed;
    expected["revision"] = json!(revision + 2);
    expected["data"]["threads"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|row| row["id"] == "chat")
        .unwrap()["title"] = json!("索引改名");
    assert_eq!(indexed, expected);
    let (kind, peer_indexed) = next_event(&mut peer, &mut peer_pending).await;
    assert_eq!(kind, "scope");
    assert_eq!(peer_indexed, indexed);
    // 两个窗口各查一次首帧状态，改名不需要再次批查。
    assert_eq!(mock.count("thread/list").await, status_reads + 2);
    drop(original);
    assert_eq!(reconnect().await, indexed);

    // 归档窗口即使首版号一致，也不能沿用普通窗口的基线或内容。
    let archived_url = format!("{catalog_url}&window=1&limit=50&archived=true&{baseline}");
    let mut archived = subscribe(&archived_url).await.unwrap();
    let (kind, archive) = next_event(&mut archived, &mut String::new()).await;
    assert_eq!(kind, "scope");
    assert_eq!(archive["mode"], "snapshot");
    assert_ne!(archive["epoch"].as_str().unwrap(), epoch);
    assert_eq!(archive["revision"], revision);
    assert_eq!(archive["data"]["threads"], json!([]));

    // 此夹具只订阅目录，旧流全部退出后用相同的首版号单独验证 epoch。
    drop(archived);
    drop(expanded);
    drop(peer);
    tokio::time::timeout(Duration::from_secs(3), app.session.connections.closed())
        .await
        .expect("旧目录流未退出");
    let mut retained = subscribe(&resume_url).await.unwrap();
    assert_eq!(retained.status(), StatusCode::OK);
    let mut retained_pending = String::new();
    let (kind, fresh) = next_event(&mut retained, &mut retained_pending).await;
    assert_eq!(kind, "scope");
    assert_eq!(fresh["scope"], "catalog");
    assert_ne!(fresh["epoch"].as_str().unwrap(), epoch);
    assert_eq!(fresh["revision"], revision);
    assert_eq!(fresh["mode"], "snapshot");
    assert!(!fresh["data"]["threads"].as_array().unwrap().is_empty());

    // 小窗已有首帧。扩窗批查失败后，先排除同一数据块中的残留帧，再确认响应体正常结束。
    mock.reject_thread_list.store(true, Ordering::Release);
    let mut failed = subscribe(&format!("{catalog_url}&window=recent&limit=100"))
        .await
        .unwrap();
    assert_eq!(failed.status(), StatusCode::OK);
    let mut failed_pending = String::new();
    let (kind, error) = next_event(&mut failed, &mut failed_pending).await;
    assert_eq!(kind, "scope-error");
    assert_eq!(error["scope"], "catalog");
    assert_eq!(error["message"], "fixture thread list rejected");
    assert!(failed_pending.is_empty());
    let next = tokio::time::timeout(Duration::from_secs(2), failed.chunk())
        .await
        .expect("扩窗报错后未结束事件流")
        .expect("扩窗事件流异常中断");
    assert!(next.is_none(), "扩窗报错后仍有数据");
    mock.reject_thread_list.store(false, Ordering::Release);

    mock.broadcasts
        .send(json!({
            "method":"codexMobile/catalog/changed",
            "params":{"threadId":"chat","status":"active"}
        }))
        .unwrap();
    let (kind, updated) = next_event(&mut retained, &mut retained_pending).await;
    assert_eq!(kind, "scope");
    let mut expected = fresh;
    expected["revision"] = json!(revision + 1);
    expected["data"]["threads"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|row| row["id"] == "chat")
        .unwrap()["status"] = json!("active");
    assert_eq!(updated, expected);
    drop(retained);
    server.stop().await.unwrap();
}

#[tokio::test]
async fn reconnect_checkpoint_skips_unchanged_body_and_changed_text_requires_snapshot() {
    let f = Fixture::new();
    let mock = MockDesktop::start_control_fixture(&f).await;
    let id = crate::native_test_support::CHAT;
    rusqlite::Connection::open(f.paths.codex_home.join("state_5.sqlite")).unwrap()
        .execute("INSERT INTO threads (id,title,cwd,thread_source) VALUES (?,'版本核对夹具','/fixture','user')", [id]).unwrap();
    mock.native_threads
        .lock()
        .await
        .push(support::native_thread(id, json!("project")));
    mock.set_thread(id, support::official_thread(id, true))
        .await;
    mock.pending_requests.lock().await.insert(
        "731".into(),
        json!({"id":731,"method":"item/tool/requestUserInput","params":{
            "threadId":id,"turnId":format!("turn-{id}"),
            "questions":[{"id":"color","question":"选择颜色"}]
        }}),
    );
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
    let mut live = app.desktop.subscribe(id);
    tokio::time::timeout(
        Duration::from_secs(3),
        live.wait_for(|view| view.snapshot.is_some() && view.queue.is_some()),
    )
    .await
    .unwrap()
    .unwrap();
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
    let url = format!("{base}/api/threads/{id}/events?textAppends=1&compactTextAppends=1&resume=1");
    app.goals
        .request(id, "thread/goal/get", json!({}))
        .await
        .unwrap();
    let mut response = client
        .get(&url)
        .header("cookie", cookie)
        .send()
        .await
        .unwrap();
    let mut pending = String::new();
    let (kind, initial) = next_event(&mut response, &mut pending).await;
    assert_eq!(kind, "snapshot");
    assert_eq!(initial["connection"], "live");
    assert_eq!(initial["capabilities"]["interactions"], true);
    assert_eq!(initial["interactions"].as_array().unwrap().len(), 1);
    assert_eq!(initial["interactions"][0]["replySupported"], true);
    let checkpoint = initial["checkpoint"].as_str().unwrap();
    let body_reads = app
        .history
        .body_reads
        .load(std::sync::atomic::Ordering::Relaxed);
    let mut reopened = client
        .get(format!("{url}&checkpoint={checkpoint}"))
        .header("cookie", cookie)
        .send()
        .await
        .unwrap();
    let (kind, ready) = next_event(&mut reopened, &mut String::new()).await;
    assert_eq!(kind, "ready", "基线与恢复结果：{initial} / {ready}");
    assert!(ready.get("turns").is_none());
    assert_eq!(ready["checkpoint"], checkpoint);
    assert_eq!(
        app.history
            .body_reads
            .load(std::sync::atomic::Ordering::Relaxed),
        body_reads,
        "同版本恢复不能再读取正文与文件历史"
    );
    // 另一端解决问题后，完整订阅收增量，仅凭检查点恢复的订阅收新基线。
    mock.pending_requests.lock().await.remove("731");
    mock.broadcasts
        .send(json!({"method":"serverRequest/resolved","params":{"threadId":id,"requestId":731}}))
        .unwrap();
    let (kind, cleared) = next_event(&mut response, &mut pending).await;
    assert_eq!(kind, "update");
    assert_eq!(cleared["thread"]["id"], id);
    assert!(cleared["turns"].is_array());
    assert_eq!(cleared["interactions"], json!([]));
    assert_ne!(cleared["checkpoint"], checkpoint);
    let checkpoint = cleared["checkpoint"].as_str().unwrap();
    let (kind, restored) = next_event(&mut reopened, &mut String::new()).await;
    assert_eq!(kind, "snapshot");
    assert_eq!(restored["interactions"], json!([]));
    assert_eq!(restored["checkpoint"], checkpoint);
    mock.broadcasts.send(json!({"method":"item/started","params":{"threadId":id,"turnId":format!("turn-{id}"),"item":{"id":"new-answer","type":"agentMessage","text":""}}})).unwrap();
    mock.broadcasts.send(json!({"method":"item/agentMessage/delta","params":{"threadId":id,"turnId":format!("turn-{id}"),"itemId":"new-answer","delta":"中文🙂"}})).unwrap();
    tokio::time::timeout(
        Duration::from_secs(3),
        live.wait_for(|view| {
            view.snapshot.as_ref().is_some_and(|value| {
                value["turns"][0]["items"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|item| item["id"] == "new-answer" && item["text"] == "中文🙂")
            })
        }),
    )
    .await
    .unwrap()
    .unwrap();
    let mut changed = client
        .get(format!("{url}&checkpoint={checkpoint}"))
        .header("cookie", cookie)
        .send()
        .await
        .unwrap();
    let (kind, snapshot) = next_event(&mut changed, &mut String::new()).await;
    assert_eq!(kind, "snapshot");
    assert_ne!(snapshot["checkpoint"], checkpoint);
    assert!(snapshot["turns"]
        .as_array()
        .unwrap()
        .iter()
        .any(|turn| turn["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["text"] == "中文🙂")));
    let reads = app
        .history
        .metadata_reads
        .load(std::sync::atomic::Ordering::Relaxed);
    let mut bytes = 0;
    let mut changed_pending = String::new();
    let mut latest_checkpoint = snapshot["checkpoint"].as_str().unwrap().to_owned();
    for index in 0..32 {
        mock.broadcasts.send(json!({"method":"item/agentMessage/delta","params":{"threadId":id,"turnId":format!("turn-{id}"),"itemId":"new-answer","delta":"🙂"}})).unwrap();
        loop {
            let (kind, update) = next_event(&mut changed, &mut changed_pending).await;
            if kind != "update" {
                continue;
            }
            assert!(update.get("turns").is_none(), "连续正文不能重发历史顺序");
            assert_eq!(update["textAppends"][0]["offset"], 4 + index * 2);
            assert_eq!(update["textAppends"][0]["text"], "🙂");
            bytes += update.to_string().len();
            latest_checkpoint = update["checkpoint"].as_str().unwrap().to_owned();
            break;
        }
    }
    assert!(bytes < 16 * 1024);
    assert_eq!(
        app.history
            .metadata_reads
            .load(std::sync::atomic::Ordering::Relaxed),
        reads,
        "连续正文不能触发元数据读取"
    );
    assert_eq!(mock.count("thread/resume").await, 1);
    assert_eq!(mock.count("turn/start").await, 0);
    for index in 0..3 {
        mock.queues.lock().await.insert(
            id.into(),
            vec![json!({
                "id":format!("queued-{index}"),"clientUserMessageId":format!("queued-{index}"),
                "input":[{"type":"text","text":"队列变化保留正文"}]
            })],
        );
        mock.broadcasts
            .send(json!({"method":"thread/queue/changed","params":{"threadId":id}}))
            .unwrap();
        let mut saw_queue = false;
        loop {
            let (kind, value) = next_event(&mut changed, &mut changed_pending).await;
            assert_ne!(kind, "snapshot", "队列变化不能重发正文快照");
            assert_ne!(kind, "update", "队列变化不能伪造正文更新");
            if kind == "queue" {
                assert_eq!(value["messages"][0]["id"], format!("queued-{index}"));
                saw_queue = true;
            }
            if kind == "ready" && saw_queue {
                assert_ne!(value["checkpoint"], latest_checkpoint);
                latest_checkpoint = value["checkpoint"].as_str().unwrap().to_owned();
                break;
            }
        }
    }
    assert_eq!(
        app.history
            .metadata_reads
            .load(std::sync::atomic::Ordering::Relaxed),
        reads,
        "仅队列变化不能重复读取正文元数据"
    );
    mock.broadcasts.send(json!({"method":"item/agentMessage/delta","params":{"threadId":id,"turnId":format!("turn-{id}"),"itemId":"new-answer","delta":"队列后继续"}})).unwrap();
    loop {
        let (kind, update) = next_event(&mut changed, &mut changed_pending).await;
        if kind != "update" {
            continue;
        }
        assert!(update.get("turns").is_none());
        assert_eq!(update["textAppends"][0]["offset"], 68);
        assert_eq!(update["textAppends"][0]["text"], "队列后继续");
        latest_checkpoint = update["checkpoint"].as_str().unwrap().to_owned();
        break;
    }
    mock.native_threads
        .lock()
        .await
        .iter_mut()
        .find(|thread| thread["id"] == id)
        .unwrap()["projectId"] = json!("moved-project");
    app.desktop
        .tools_call("list_threads", json!({"limit":50}), Some(id), None)
        .await
        .unwrap();
    loop {
        let (kind, update) = next_event(&mut changed, &mut changed_pending).await;
        if kind != "update" {
            continue;
        }
        assert_eq!(update["thread"]["projectId"], "moved-project");
        assert_eq!(
            update["textAppends"],
            json!([]),
            "归属变化不能重放上次正文增量"
        );
        assert_ne!(update["checkpoint"], latest_checkpoint);
        latest_checkpoint = update["checkpoint"].as_str().unwrap().to_owned();
        break;
    }
    for url in [
        format!("{url}&checkpoint={checkpoint}"),
        format!("{base}/api/events?scope=thread&threadId={id}&checkpoint={checkpoint}"),
    ] {
        let mut automatic = client
            .get(url)
            .header("cookie", cookie)
            .header("last-event-id", &latest_checkpoint)
            .send()
            .await
            .unwrap();
        let (kind, ready) = next_event(&mut automatic, &mut String::new()).await;
        assert_eq!(kind, "ready", "自动重连必须优先核对最后成功消费的版本");
        assert_eq!(ready["checkpoint"], latest_checkpoint);
        assert!(ready.get("turns").is_none());
    }
    drop(response);
    drop(reopened);
    drop(changed);
    drop(live);
    server.stop().await.unwrap();
}

#[tokio::test]
async fn slow_push_does_not_block_next_turn_or_queue_and_survives_stream_close() {
    let f = Fixture::new();
    let mock = MockDesktop::start_control_fixture(&f).await;
    let id = crate::native_test_support::CHAT;
    let other = crate::native_test_support::OTHER;
    let db = rusqlite::Connection::open(f.paths.codex_home.join("state_5.sqlite")).unwrap();
    for thread in [id, other] {
        db.execute("INSERT INTO threads (id,title,cwd,thread_source) VALUES (?,'通知夹具','/fixture','user')", [thread])
            .unwrap();
        mock.native_threads
            .lock()
            .await
            .push(support::native_thread(thread, json!("project")));
    }
    let active = support::official_thread(id, true);
    mock.set_thread(id, active.clone()).await;
    mock.set_thread(other, support::official_thread(other, false))
        .await;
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
    let mut changes = app.goals.changes.subscribe();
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
    let initial_goal = tokio::time::timeout(Duration::from_secs(2), changes.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(initial_goal, id);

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
    // 不先停止服务，避免全局取消掩盖旧聊天在通知收尾期间的目标重读。
    assert_eq!(app.goals.reconnects.receiver_count(), 1);
    let mut reader = app.desktop.subscribe(id);
    drop(response);
    tokio::time::timeout(Duration::from_secs(2), app.goals.reconnects.closed())
        .await
        .expect("旧聊天应在慢推送放行前退出目标订阅");

    // 另一位读者仍能收到队列更新，最后一位离开后才由原有闲置检查退订。
    assert_eq!(
        reader.borrow().queue.as_ref().unwrap()["messages"][0]["id"],
        "queued-after-completion"
    );
    mock.queues.lock().await.remove(id);
    mock.broadcasts
        .send(json!({"method":"thread/queue/changed","params":{"threadId":id}}))
        .unwrap();
    tokio::time::timeout(
        Duration::from_secs(2),
        reader.wait_for(|view| {
            view.queue
                .as_ref()
                .is_some_and(|queue| queue["messages"] == json!([]))
        }),
    )
    .await
    .expect("旧事件流关闭不能中断其他读者")
    .unwrap();
    assert_eq!(mock.count("thread/unsubscribe").await, 0);
    drop(reader);
    tokio::time::timeout(Duration::from_secs(3), async {
        while mock.count("thread/unsubscribe").await == 0 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("慢推送不应阻止无人阅读的聊天退订");
    assert_eq!(mock.count("thread/unsubscribe").await, 1);

    let current = client
        .get(format!("{base}/api/threads/{other}/events"))
        .header("cookie", cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(current.status(), 200);
    tokio::time::timeout(Duration::from_secs(2), async {
        assert_eq!(changes.recv().await.unwrap(), other);
        let previous = app.session.connect().await.unwrap();
        previous.close();
        let recovered = app.session.connect().await.unwrap();
        assert_ne!(previous.id, recovered.id);
        assert_eq!(changes.recv().await.unwrap(), other);
    })
    .await
    .expect("当前聊天应在首订和重连后分别收到目标摘要");
    let calls = mock.calls.lock().await;
    let reads: Vec<_> = calls
        .iter()
        .filter(|call| call["method"] == "thread/goal/get")
        .map(|call| call["params"]["threadId"].as_str().unwrap())
        .collect();
    assert_eq!(reads, [id, other, other]);
    drop(calls);
    assert_eq!(release.available_permits(), 0);
    assert_eq!(
        app.notifications.state.lock().await.entries[&endpoint]["lastError"],
        "尚未发送"
    );
    drop(current);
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

#[test]
fn notification_snapshot_keeps_turns_outside_the_item_window_without_bodies() {
    let snapshot = json!({
        "connection":"live",
        "thread":{"id":"chat","title":"长聊天","threadSource":"user","preview":"正文预览"},
        "queue":[{"text":"排队正文"}],
        "turns":[
            {"id":"done","status":"completed","error":null,"items":[{"id":"a","text":"正文"}]},
            {"id":"failed","status":"failed","items":[{"id":"b","output":"工具输出"}]},
            {"id":"error","status":"completed","error":{"message":"错误详情"},"items":[{"id":"c"}]},
            {"id":"active","status":"inProgress","items":[
                {"id":"d","type":"commandExecution","output":"x".repeat(crate::state::WINDOW_BYTES)}
            ]}
        ]
    });
    let observation = Notifications::observation_snapshot(&snapshot);
    let window = crate::state::ItemWindow::default().snapshot(snapshot, None);
    assert_eq!(window["turns"].as_array().unwrap().len(), 1);
    assert_eq!(window["turns"][0]["id"], "active");
    assert_eq!(
        observation,
        json!({
            "connection":"live",
            "thread":{"id":"chat","title":"长聊天","threadSource":"user"},
            "turns":[
                {"id":"done","status":"completed"},
                {"id":"failed","status":"failed"},
                {"id":"error","status":"completed","error":true},
                {"id":"active","status":"inProgress"}
            ]
        })
    );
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
            let initial = Notifications::observation_snapshot(&snapshot);
            notices.observe(&initial).await;
            snapshot["turns"][0]["status"] = json!(status);
            let finished = Notifications::observation_snapshot(&snapshot);
            notices.observe(&finished).await;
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
