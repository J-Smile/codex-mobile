mod support;
use codex_mobile_bridge::{
    auth::{check_origin, pairing_request, Auth},
    config::ServiceConfig,
    desktop::Desktop,
    history::History,
    http::Bridge,
};
use serde_json::{json, Value};
use std::{
    sync::{atomic::Ordering, Arc},
    time::Duration,
};
use support::{Fixture, MockDesktop};

fn desktop(f: &Fixture) -> Arc<Desktop> {
    Desktop::new(
        f.paths.clone(),
        Arc::new(History::new(f.paths.codex_home.clone())),
    )
}

#[tokio::test]
async fn history_mode_rejects_all_native_mutations_and_old_clients_without_rpc() {
    let f = Fixture::new();
    let mock = MockDesktop::start(&f).await;
    // 未建立共享连接时，只读行为与操作系统无关。
    f.unpublish_runtime();
    let server = server(&f).await;
    let http = reqwest::Client::new();
    let cookie = login(&server, &http).await;
    let url = format!("http://{}", server.address);
    let state: Value = http
        .get(format!("{url}/api/session"))
        .header("cookie", &cookie)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(state["capabilities"]["workbench"], true);
    assert_eq!(state["capabilities"]["workbenchDispatch"], false);
    assert!(state["capabilities"]
        .as_object()
        .unwrap()
        .iter()
        .all(|(name, value)| name == "workbench" || *value == false));
    for (method, route, body) in [
        (
            "POST",
            "threads",
            json!({"prompt":"draft","requestId":"create"}),
        ),
        (
            "POST",
            "threads/chat/messages",
            json!({"prompt":"draft","requestId":"send"}),
        ),
        (
            "POST",
            "threads/chat/queue",
            json!({"action":"send","messageId":"row","revision":"old"}),
        ),
        ("POST", "threads/chat/settings", json!({"model":"model"})),
        ("POST", "threads/chat/interrupt", json!({"turnId":"turn"})),
        ("POST", "threads/chat/resume", json!({"turnId":"turn"})),
        (
            "POST",
            "threads/chat/interactions/request",
            json!({"answer":"yes"}),
        ),
        ("PATCH", "threads/chat/goal", json!({"objective":"goal"})),
        ("DELETE", "threads/chat/goal", json!({})),
        ("POST", "threads/chat/open", json!({})),
    ] {
        let old = http
            .request(method.parse().unwrap(), format!("{url}/api/{route}"))
            .header("cookie", &cookie)
            .json(&body)
            .send()
            .await
            .unwrap();
        assert_eq!(old.status(), 426, "{route}");
        let current = http
            .request(method.parse().unwrap(), format!("{url}/api/{route}"))
            .header("cookie", &cookie)
            .header("x-codex-mobile-contract", "2")
            .json(&body)
            .send()
            .await
            .unwrap();
        assert_eq!(current.status(), 503, "{route}");
        assert_eq!(
            current.json::<Value>().await.unwrap()["outcome"],
            "not-dispatched"
        );
    }
    let history: Value = http
        .get(format!("{url}/api/threads/chat/history"))
        .header("cookie", &cookie)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(history["thread"]["id"], "chat");
    assert_eq!(history["capabilities"]["send"], false);
    assert!(mock.calls.lock().await.is_empty());
    server.stop().await.unwrap();
}

#[test]
fn sessions_survive_restart_and_revoke_individually() {
    let f = Fixture::new();
    let mut auth = Auth::open(f.paths.data_home.clone()).unwrap();
    let key = auth.key().to_string();
    let one = auth.login(&key).unwrap();
    let two = auth.login(&key).unwrap();
    let headers = |token: &str| {
        let mut h = axum::http::HeaderMap::new();
        h.insert("cookie", format!("cm_session={token}").parse().unwrap());
        h
    };
    let mut reopened = Auth::open(f.paths.data_home.clone()).unwrap();
    let (owner, _) = reopened.session(&headers(&one)).unwrap();
    assert!(reopened.session(&headers(&two)).is_ok());
    reopened.logout(&owner).unwrap();
    assert_eq!(reopened.session(&headers(&one)).unwrap_err().status, 401);
    let (owner, _) = reopened.session(&headers(&two)).unwrap();
    let rotated = reopened.rotate(&owner).unwrap();
    assert_ne!(rotated, key);
    assert!(reopened.login(&key).is_err());
    assert!(reopened.session(&headers(&two)).is_ok());
    let disk = std::fs::read_to_string(f.paths.data_home.join("sessions.json")).unwrap();
    assert!(!disk.contains(&two));
    assert!(!disk.contains(&rotated));
}

#[test]
fn pairing_requires_private_direct_request_and_same_origin() {
    let mut h = axum::http::HeaderMap::new();
    h.insert("host", "127.0.0.1:4319".parse().unwrap());
    assert!(pairing_request(&h, "127.0.0.1".parse().unwrap()));
    h.insert("x-forwarded-for", "192.168.1.1".parse().unwrap());
    assert!(!pairing_request(&h, "127.0.0.1".parse().unwrap()));
    h.remove("x-forwarded-for");
    h.insert("origin", "http://evil.example".parse().unwrap());
    assert_eq!(check_origin(&h).unwrap_err().status, 403);
    h.insert("origin", "http://127.0.0.1:4319".parse().unwrap());
    assert!(check_origin(&h).is_ok());
}

#[tokio::test]
async fn rejected_initialization_and_wrong_home_never_load_or_send_a_chat() {
    let f = Fixture::new();
    let mock = MockDesktop::start(&f).await;
    mock.reject_init.store(true, Ordering::Release);
    let client = desktop(&f);
    assert!(client
        .session
        .connect()
        .await
        .err()
        .unwrap()
        .message
        .contains("fixture initialize rejected"));
    assert_eq!(mock.count("codexMobile/attach").await, 1);
    assert_eq!(mock.count("initialize").await, 0);
    assert_eq!(mock.calls.lock().await.len(), 1);
    mock.reject_init.store(false, Ordering::Release);
    mock.wrong_home.store(true, Ordering::Release);
    assert!(client
        .session
        .connect()
        .await
        .err()
        .unwrap()
        .message
        .contains("其他 Codex 目录"));
    mock.wrong_home.store(false, Ordering::Release);
    client.session.connect().await.unwrap();
    let one = client.session.connect().await.unwrap();
    let two = client.session.connect().await.unwrap();
    assert!(Arc::ptr_eq(&one, &two));
    assert_eq!(mock.count("codexMobile/attach").await, 3);
    assert_eq!(mock.count("initialize").await, 0);
    assert!(client.last_native_error.read().await.is_none());
    assert_eq!(mock.count("thread/resume").await, 0);
    assert_eq!(mock.count("turn/start").await, 0);
    assert_eq!(mock.count("mcpServer/tool/call").await, 0);
    client.close().await;
}

async fn server(f: &Fixture) -> codex_mobile_bridge::http::Server {
    Bridge::open(
        f.paths.clone(),
        ServiceConfig {
            port: 0,
            bind: "127.0.0.1".into(),
            ..Default::default()
        },
        false,
    )
    .unwrap()
    .start()
    .await
    .unwrap()
}
async fn login(server: &codex_mobile_bridge::http::Server, client: &reqwest::Client) -> String {
    let key = server.app.auth.lock().await.key().to_string();
    let response = client
        .post(format!("http://{}/api/login", server.address))
        .json(&json!({"accessKey":key}))
        .send()
        .await
        .unwrap();
    assert!(response.status().is_success());
    response.headers()["set-cookie"]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .into()
}

#[tokio::test]
async fn history_refresh_reports_schema_failure_without_native_recovery() {
    let f = Fixture::new();
    let mock = MockDesktop::start(&f).await;
    // 未建立共享连接时，只读行为与操作系统无关。
    f.unpublish_runtime();
    let server = server(&f).await;
    let client = reqwest::Client::new();
    let cookie = login(&server, &client).await;
    let mut response = client
        .get(format!("http://{}/api/threads/chat/events", server.address))
        .header("cookie", cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let initial = response.chunk().await.unwrap().unwrap();
    assert!(String::from_utf8_lossy(&initial).contains("event: snapshot"));
    rusqlite::Connection::open(f.paths.codex_home.join("thread_history_1.sqlite"))
        .unwrap()
        .execute_batch("DROP TABLE thread_turns")
        .unwrap();
    let mut bytes = Vec::new();
    tokio::time::timeout(Duration::from_secs(8), async {
        while let Some(chunk) = response.chunk().await.unwrap() {
            bytes.extend(chunk);
        }
    })
    .await
    .unwrap();
    assert!(String::from_utf8_lossy(&bytes).contains("event: desktop-error"));
    assert!(mock.calls.lock().await.is_empty());
    server.stop().await.unwrap();
}

#[tokio::test]
async fn stop_cancels_a_download_when_the_client_stops_reading() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let f = Fixture::new();
    let size = 64 * 1024 * 1024;
    std::fs::File::create(f.paths.web_root.join("large.bin"))
        .unwrap()
        .set_len(size)
        .unwrap();
    let server = server(&f).await;
    let mut socket = tokio::net::TcpStream::connect(server.address)
        .await
        .unwrap();
    socket
        .write_all(b"GET /large.bin HTTP/1.1\r\nHost: localhost\r\n\r\n")
        .await
        .unwrap();
    let mut initial = [0; 4096];
    let read = socket.read(&mut initial).await.unwrap();
    assert!(String::from_utf8_lossy(&initial[..read]).starts_with("HTTP/1.1 200"));
    tokio::time::timeout(Duration::from_secs(40), server.stop())
        .await
        .unwrap()
        .unwrap();
    let mut remaining = Vec::new();
    let _ = tokio::time::timeout(Duration::from_secs(3), socket.read_to_end(&mut remaining))
        .await
        .unwrap();
    assert!((remaining.len() as u64) < size);
}

#[tokio::test]
async fn update_settings_report_running_versions_without_waiting_for_app_server() {
    let f = Fixture::new();
    let mock = MockDesktop::start(&f).await;
    let mut agent = mock.user_agent.lock().await;
    *agent =
        "Codex Desktop/0.171.0-alpha.13 (Mac OS 27.0.1; arm64) dumb (codex-mobile; 0.3.12)".into();
    let server = server(&f).await;
    let client = reqwest::Client::new();
    let url = format!("http://{}/api/update-settings", server.address);
    assert_eq!(client.get(&url).send().await.unwrap().status(), 401);
    let cookie = login(&server, &client).await;
    assert_eq!(mock.count("initialize").await, 0);
    let read = || async {
        let response = client
            .get(&url)
            .header("cookie", &cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        assert_eq!(response.headers()["cache-control"], "no-store");
        response.json::<Value>().await.unwrap()
    };
    // 握手尚未返回时也能查看 Mobile 版本及升级设置。
    let settings = tokio::time::timeout(Duration::from_secs(1), read())
        .await
        .unwrap();
    assert_eq!(settings["version"], env!("CARGO_PKG_VERSION"));
    assert_eq!(
        settings["appServer"],
        json!({"connected":false,"native":false,"controls":false,"version":null})
    );
    drop(agent);
    let connection = server.app.session.connect().await.unwrap();
    let settings = read().await;
    assert_eq!(
        settings["appServer"],
        json!({"connected":true,"native":true,"controls":true,"version":"0.171.0-alpha.13"})
    );
    assert!(settings.get("token").is_none());
    assert!(settings.get("configured").is_none());
    assert!(settings.get("source").is_none());
    // 旧网页不能再保存或删除凭据；拒绝后正常状态读取仍可用。
    for method in [reqwest::Method::POST, reqwest::Method::DELETE] {
        let response = client
            .request(method, &url)
            .header("cookie", &cookie)
            .header("x-codex-mobile-contract", "2")
            .json(&json!({"token":"synthetic-unused"}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 405);
        assert_eq!(read().await["appServer"], settings["appServer"]);
    }
    assert!(!f.paths.data_home.join("github-token").exists());

    mock.reject_init.store(true, Ordering::Release);
    connection.close();
    assert_eq!(
        read().await["appServer"],
        json!({"connected":false,"native":false,"controls":false,"version":null})
    );
    *mock.user_agent.lock().await = "codex_cli_rs/0.172.0 (Mac OS 27.0.1; arm64)".into();
    mock.reject_init.store(false, Ordering::Release);
    // 版本文本只用于展示，成功握手仍按原实例和工具归属接入。
    server.app.session.connect().await.unwrap();
    assert_eq!(
        read().await["appServer"],
        json!({"connected":true,"native":true,"controls":true,"version":"0.172.0"})
    );
    server.stop().await.unwrap();
}

#[test]
fn browser_context_has_no_private_pipe_fallback() {
    let source = include_str!("../src/context.rs");
    for private_entrypoint in ["open_pipe", "codex-browser-use", "getTabs"] {
        assert!(
            !source.contains(private_entrypoint),
            "browser context must use the official MCP channel: {private_entrypoint}"
        );
    }
}

#[tokio::test]
async fn file_preview_enforces_chat_scope_streams_ranges_and_blocks_documents() {
    let f = Fixture::new();
    let workspace = f.temp.path().join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    let file = workspace.join("骑行 演示.html");
    let html = "<!doctype html><title>骑行</title><button>暂停</button>";
    std::fs::write(&file, html).unwrap();
    std::fs::write(workspace.join("not-linked.html"), html).unwrap();
    std::fs::write(workspace.join("script.js"), "test").unwrap();
    std::fs::write(workspace.join("clip.wav"), b"0123456789").unwrap();
    std::fs::write(workspace.join("paper.tex"), "source").unwrap();
    for name in ["paper.pdf", "report.docx", "table.xlsx", "slides.pptx"] {
        std::fs::write(workspace.join(name), b"document").unwrap();
    }
    let output = f
        .paths
        .codex_home
        .join("visualizations/2026/11/19/chat/demo.html");
    std::fs::create_dir_all(output.parent().unwrap()).unwrap();
    std::fs::write(&output, html).unwrap();
    let output = output.to_str().unwrap();
    let other_output = f.paths.codex_home.join("attachments/other/note.txt");
    std::fs::create_dir_all(other_output.parent().unwrap()).unwrap();
    std::fs::write(&other_output, "other").unwrap();
    let other_output = other_output.to_str().unwrap();
    std::fs::write(f.temp.path().join("outside.html"), html).unwrap();
    std::fs::File::create(workspace.join("large.html"))
        .unwrap()
        .set_len(5 * 1024 * 1024 + 1)
        .unwrap();
    let absolute = file.to_string_lossy().replace('\\', "/");
    let absolute = if cfg!(windows) {
        format!("/{absolute}")
    } else {
        absolute
    };
    let absolute_pdf = workspace.join("paper.pdf");
    let absolute_pdf = absolute_pdf.to_str().unwrap();
    let text = format!("[演示](<{absolute}>) [相对](骑行%20演示.html) [外部](../outside.html) [缺失](missing.html) [代码](script.js#L2) [过大](large.html) [音频](clip.wav) [源码](paper.tex) [PDF](paper.pdf) [文档](report.docx) [表格](table.xlsx) [演示](slides.pptx) [绝对](<{absolute_pdf}>) [其他](<{other_output}>) visualize{}", json!({"path":output}));
    let state = rusqlite::Connection::open(f.paths.codex_home.join("state_5.sqlite")).unwrap();
    state
        .execute(
            "UPDATE threads SET cwd=? WHERE id='chat'",
            [workspace.to_str().unwrap()],
        )
        .unwrap();
    let history =
        rusqlite::Connection::open(f.paths.codex_home.join("thread_history_1.sqlite")).unwrap();
    history
        .execute(
            "INSERT INTO thread_items VALUES ('chat','turn-3','preview',32,?,'agentMessage',33)",
            [json!({"id":"preview","type":"agentMessage","text":text}).to_string()],
        )
        .unwrap();
    let server = server(&f).await;
    let client = reqwest::Client::new();
    let preview = |chat: &str, path: &str| {
        client
            .get(format!(
                "http://{}/api/threads/{chat}/attachment",
                server.address
            ))
            .query(&[("itemId", "preview"), ("preview", "file"), ("path", path)])
    };
    assert_eq!(
        preview("chat", &absolute).send().await.unwrap().status(),
        401
    );
    let cookie = login(&server, &client).await;
    for path in [absolute.as_str(), "骑行%20演示.html", output] {
        let response = preview("chat", path)
            .header("cookie", &cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        assert_eq!(response.headers()["cache-control"], "private, no-store");
        assert_eq!(
            response.headers()["content-type"],
            "text/plain; charset=utf-8"
        );
        assert_eq!(response.headers()["x-content-type-options"], "nosniff");
        assert_eq!(response.text().await.unwrap(), html);
    }
    for (path, expected) in [("script.js#L2", "test"), ("paper.tex", "source")] {
        let response = preview("chat", path)
            .header("cookie", &cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(response.text().await.unwrap(), expected);
    }
    for path in ["paper.pdf", "report.docx", "table.xlsx", "slides.pptx"] {
        assert_eq!(
            preview("chat", path)
                .header("cookie", &cookie)
                .send()
                .await
                .unwrap()
                .status(),
            415
        );
        let response = preview("chat", path)
            .query(&[("download", "1")])
            .header("cookie", &cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 415);
        assert!(!response.headers().contains_key("content-disposition"));
    }
    let legacy = client
        .get(format!(
            "http://{}/api/threads/chat/attachment",
            server.address
        ))
        .query(&[("itemId", "preview"), ("path", absolute_pdf)])
        .header("cookie", &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(legacy.status(), 415);
    let part = preview("chat", "clip.wav")
        .header("cookie", &cookie)
        .header("range", "bytes=2-5")
        .send()
        .await
        .unwrap();
    assert_eq!(part.status(), 206);
    assert_eq!(part.headers()["content-range"], "bytes 2-5/10");
    assert_eq!(part.text().await.unwrap(), "2345");
    let head = client
        .head(preview("chat", "clip.wav").build().unwrap().url().clone())
        .header("cookie", &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(head.status(), 200);
    assert_eq!(head.headers()["content-length"], "10");
    assert!(head.bytes().await.unwrap().is_empty());
    for (chat, path, status) in [
        ("other", absolute.as_str(), 403),
        ("chat", "not-linked.html", 403),
        ("chat", "../outside.html", 403),
        ("chat", "missing.html", 404),
        ("chat", other_output, 403),
        ("chat", "large.html", 413),
    ] {
        assert_eq!(
            preview(chat, path)
                .header("cookie", &cookie)
                .send()
                .await
                .unwrap()
                .status(),
            status,
            "{path}"
        );
    }
    server.stop().await.unwrap();
}

#[test]
fn history_pages_are_read_only_and_keep_full_items_available() {
    let f = Fixture::new();
    let history = History::new(f.paths.codex_home.clone());
    let first = history.page("chat", None, 2).unwrap();
    assert_eq!(first["turns"][0]["id"], "turn-2");
    assert_eq!(first["turns"][1]["items"][0]["detailVersion"], "history:32");
    assert!(first.to_string().len() < 2500);
    let second = history
        .page("chat", first["nextCursor"].as_str(), 2)
        .unwrap();
    assert_eq!(second["turns"][0]["id"], "turn-1");
    assert!(second["nextCursor"].is_null());
    assert!(history
        .page("other", first["nextCursor"].as_str(), 2)
        .is_err());
    assert_eq!(
        history.item("chat", "command-3").unwrap().unwrap()["aggregatedOutput"],
        "完整输出🙂\n".repeat(1000)
    );
    assert!(history
        .state()
        .unwrap()
        .execute_batch("CREATE TABLE forbidden(id TEXT)")
        .is_err());
}

#[test]
fn item_history_pages_walk_one_long_turn_without_duplicates_or_missing_items() {
    let f = Fixture::new();
    let history = History::new(f.paths.codex_home.clone());
    let db =
        rusqlite::Connection::open(f.paths.codex_home.join("thread_history_1.sqlite")).unwrap();
    db.execute(
        "INSERT INTO thread_turns VALUES ('chat','long',100,'completed',NULL,4,5)",
        [],
    )
    .unwrap();
    for index in 0..103 {
        let item = json!({"id":format!("item-{index}"),"type":"agentMessage","text":"完整🙂"});
        db.execute(
            "INSERT INTO thread_items VALUES ('chat','long',?,?,?,'agentMessage',?)",
            rusqlite::params![
                format!("item-{index}"),
                101 + index,
                item.to_string(),
                101 + index
            ],
        )
        .unwrap();
    }
    let first = history.item_page("chat", None).unwrap();
    assert_eq!(first["turns"][0]["items"][0]["id"], "item-63");
    assert_eq!(first["turns"][0]["items"].as_array().unwrap().len(), 40);
    assert_eq!(first["turns"][0]["itemsPartial"], true);
    assert!(history
        .item_page("other", first["nextCursor"].as_str())
        .is_err());
    let second = history
        .item_page("chat", first["nextCursor"].as_str())
        .unwrap();
    assert_eq!(second["turns"][0]["items"][0]["id"], "item-23");
    let third = history
        .item_page("chat", second["nextCursor"].as_str())
        .unwrap();
    assert!(third["nextCursor"].is_null());
    assert_eq!(third["turns"][0]["id"], "turn-1");
    let all: Vec<_> = [&third, &second, &first]
        .into_iter()
        .flat_map(|page| page["turns"].as_array().unwrap())
        .filter(|turn| turn["id"] == "long")
        .flat_map(|turn| turn["items"].as_array().unwrap())
        .map(|item| item["id"].as_str().unwrap())
        .collect();
    assert_eq!(
        all,
        (0..103)
            .map(|index| format!("item-{index}"))
            .collect::<Vec<_>>()
    );
    // 新内容追加后，旧游标仍从原条目前取页，不按长度漂移。
    db.execute("INSERT INTO thread_items VALUES ('chat','long','new',999,'{\"id\":\"new\",\"type\":\"agentMessage\",\"text\":\"新\"}','agentMessage',999)",[]).unwrap();
    assert_eq!(
        history
            .item_page("chat", first["nextCursor"].as_str())
            .unwrap(),
        second
    );
    let legacy = history.page("chat", None, 2).unwrap();
    assert_eq!(legacy["turns"][1]["items"].as_array().unwrap().len(), 104);
    let legacy_next = history
        .item_page("chat", legacy["nextCursor"].as_str())
        .unwrap();
    assert_eq!(legacy_next["turns"][0]["id"], "turn-1");
}

#[test]
fn item_history_counts_empty_turns_and_skips_hidden_reasoning_at_the_cursor() {
    let f = Fixture::new();
    let history = History::new(f.paths.codex_home.clone());
    let db =
        rusqlite::Connection::open(f.paths.codex_home.join("thread_history_1.sqlite")).unwrap();
    db.execute_batch(
        r#"WITH RECURSIVE turns(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM turns WHERE n<42)
           INSERT INTO thread_turns SELECT 'other','t'||n,n,'completed',NULL,n,n FROM turns;
           INSERT INTO thread_items VALUES
             ('other','t3','hidden',1,'{"id":"hidden","type":"reasoning","summary":[]}', 'reasoning',1),
             ('other','t3','blank',2,'{"id":"blank","type":"reasoning","summary":""}', 'reasoning',2),
             ('other','t3','string',3,'{"id":"string","type":"reasoning","summary":"[1]"}', 'reasoning',3);"#,
    )
    .unwrap();
    let first = history.item_page("other", None).unwrap();
    assert_eq!(first["turns"].as_array().unwrap().len(), 40);
    assert_eq!(first["turns"][0]["id"], "t3");
    assert_eq!(first["turns"][0]["items"], json!([]));
    let second = history
        .item_page("other", first["nextCursor"].as_str())
        .unwrap();
    assert_eq!(second["turns"].as_array().unwrap().len(), 2);
    assert_eq!(second["turns"][1]["id"], "t2");
    assert!(second["nextCursor"].is_null());

    db.execute_batch(
        r#"INSERT INTO thread_items VALUES ('other','t3','visible',4,'{"id":"visible","type":"reasoning","summary":["有摘要"]}', 'reasoning',4);"#,
    )
    .unwrap();
    let first = history.item_page("other", None).unwrap();
    assert_eq!(first["turns"][0]["items"][0]["summary"], json!(["有摘要"]));
    assert_eq!(
        history
            .item_page("other", first["nextCursor"].as_str())
            .unwrap(),
        second
    );
}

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

#[test]
fn item_history_keeps_a_single_oversized_message_intact_and_resumes_on_both_sides() {
    let f = Fixture::new();
    let history = History::new(f.paths.codex_home.clone());
    let db =
        rusqlite::Connection::open(f.paths.codex_home.join("thread_history_1.sqlite")).unwrap();
    db.execute(
        "INSERT INTO thread_turns VALUES ('other','wide',0,'completed',NULL,1,2)",
        [],
    )
    .unwrap();
    let long = "文字🙂".repeat(30_000);
    for (ordinal, text) in [(0, "较早"), (1, long.as_str()), (2, "最新")] {
        let item = json!({"id":ordinal.to_string(),"type":"agentMessage","text":text});
        db.execute(
            "INSERT INTO thread_items VALUES ('other','wide',?,?,?,'agentMessage',?)",
            rusqlite::params![ordinal.to_string(), ordinal, item.to_string(), ordinal],
        )
        .unwrap();
    }
    let first = history.item_page("other", None).unwrap();
    let second = history
        .item_page("other", first["nextCursor"].as_str())
        .unwrap();
    let third = history
        .item_page("other", second["nextCursor"].as_str())
        .unwrap();
    assert_eq!(first["turns"][0]["itemsPartial"], true);
    assert_eq!(first["turns"][0]["items"].as_array().unwrap().len(), 1);
    assert_eq!(first["turns"][0]["items"][0]["text"], "最新");
    assert_eq!(second["turns"][0]["itemsPartial"], true);
    assert_eq!(second["turns"][0]["items"].as_array().unwrap().len(), 1);
    assert_eq!(
        second["turns"][0]["items"][0]["text"].as_str(),
        Some(long.as_str())
    );
    assert_eq!(third["turns"][0]["itemsPartial"], true);
    assert_eq!(third["turns"][0]["items"].as_array().unwrap().len(), 1);
    assert_eq!(third["turns"][0]["items"][0]["text"], "较早");
    assert!(third["nextCursor"].is_null());
    db.execute(
        "DELETE FROM thread_items WHERE thread_id='other' AND item_id='1'",
        [],
    )
    .unwrap();
    assert_eq!(
        history
            .item_page("other", second["nextCursor"].as_str())
            .unwrap_err()
            .status,
        404
    );

    // 删除中间条目后，让最新一条恰好占满预算，仍能从同一游标取回最早一条。
    let mut full = json!({"id":"2","type":"agentMessage","text":""});
    full["text"] = Value::String("x".repeat(128 * 1024 - full.to_string().len()));
    db.execute(
        "UPDATE thread_items SET item_json=? WHERE thread_id='other' AND item_id='2'",
        [full.to_string()],
    )
    .unwrap();
    let exact = history.item_page("other", None).unwrap();
    assert_eq!(exact["turns"][0]["items"], json!([full]));
    assert_eq!(exact["nextCursor"], first["nextCursor"]);
    let resumed = history
        .item_page("other", exact["nextCursor"].as_str())
        .unwrap();
    assert_eq!(resumed["turns"], third["turns"]);
    assert!(resumed["nextCursor"].is_null());

    // 多看的一行先读取版本号，再解析正文，两类错误都不能被满额短路吞掉。
    db.execute_batch(
        "UPDATE thread_items SET updated_at_ordinal=NULL,item_json='{' WHERE thread_id='other' AND item_id='0'",
    )
    .unwrap();
    let error = history.item_page("other", None).unwrap_err();
    assert!(error.message.starts_with("读取 Codex 数据失败"));
    db.execute_batch(
        "UPDATE thread_items SET updated_at_ordinal=0 WHERE thread_id='other' AND item_id='0'",
    )
    .unwrap();
    let error = history.item_page("other", None).unwrap_err();
    assert!(error.message.starts_with("数据格式无效"));
}

#[tokio::test]
async fn session_ping_requires_authentication_but_does_not_read_codex_state() {
    let f = Fixture::new();
    let server = server(&f).await;
    let client = reqwest::Client::new();
    let cookie = login(&server, &client).await;
    let url = format!("http://{}/api/session", server.address);
    assert_eq!(
        client
            .get(format!("{url}?ping=1"))
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    let legacy: Value = client
        .get(&url)
        .header("cookie", &cookie)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(legacy["defaultThreadId"], "chat");
    std::fs::remove_file(f.paths.codex_home.join("state_5.sqlite")).unwrap();
    let ping = client
        .get(format!("{url}?ping=1"))
        .header("cookie", &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(ping.status(), 204);
    assert!(ping.bytes().await.unwrap().is_empty());
}
