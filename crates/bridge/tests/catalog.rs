mod support;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use codex_mobile_bridge::{
    config::ServiceConfig,
    http::{Bridge, Server},
};
use rusqlite::Connection;
use serde_json::{json, Value};
use support::{Fixture, MockDesktop};

#[test]
fn composer_preview_uses_only_the_latest_selection_of_an_unambiguous_owner() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let history = codex_mobile_bridge::history::History::new(home.to_owned());
    assert!(history.composer_preview().unwrap_or_default()["composerModel"].is_null());
    let legacy = json!({"electron-owner-atoms:signed-out":{
        "composer-recent-model-configurations-v1":[{"model":"legacy","reasoningEffort":"low"}]
    }});
    std::fs::write(home.join(".codex-global-state.json"), legacy.to_string()).unwrap();
    assert_eq!(
        history.composer_preview().unwrap()["composerModel"]["model"],
        "legacy"
    );

    let db = Connection::open(home.join(".codex-global-state.sqlite")).unwrap();
    db.execute_batch("CREATE TABLE settings(scope TEXT,key TEXT,value TEXT)")
        .unwrap();
    assert!(history.composer_preview().unwrap_or_default()["composerModel"].is_null());
    let recent = json!([
        {"model":"gpt-fixture","reasoningEffort":"max","serviceTier":"private"},
        {"model":"earlier","reasoningEffort":"low"}
    ]);
    db.execute(
        "INSERT INTO settings VALUES('electron-owner-atoms:signed-out',
        'composer-recent-model-configurations-v1',?)",
        [recent.to_string()],
    )
    .unwrap();
    db.execute(
        "INSERT INTO settings VALUES('electron-owner-atoms:signed-out','agent-mode-by-host-id',?)",
        [json!({"local":"full-access","remote":"read-only"}).to_string()],
    )
    .unwrap();
    assert_eq!(
        history.composer_preview(),
        Some(
            json!({"composerModel":{"model":"gpt-fixture","reasoningEffort":"max"},"composerPermission":"full-access"})
        )
    );
    db.execute(
        "INSERT INTO settings VALUES('electron-owner-atoms:other','another-setting','{}')",
        [],
    )
    .unwrap();
    assert!(history.composer_preview().unwrap_or_default()["composerModel"].is_null());
    assert!(history.composer_preview().unwrap_or_default()["composerPermission"].is_null());
    db.execute(
        "DELETE FROM settings WHERE scope='electron-owner-atoms:other'",
        [],
    )
    .unwrap();
    for (mode, expected) in [
        ("auto", json!("workspace-write")),
        ("read-only", json!("read-only")),
        ("custom", Value::Null),
        ("full-access", json!("full-access")),
    ] {
        db.execute(
            "UPDATE settings SET value=? WHERE key='agent-mode-by-host-id'",
            [json!({"local":mode}).to_string()],
        )
        .unwrap();
        let preview = history.composer_preview().unwrap();
        assert_eq!(preview["composerPermission"], expected);
        assert_eq!(preview["composerModel"]["model"], "gpt-fixture");
    }
    for bad in ["invalid", "[]", r#"[{"model":"invalid model"}]"#] {
        db.execute(
            "UPDATE settings SET value=? WHERE key='composer-recent-model-configurations-v1'",
            [bad],
        )
        .unwrap();
        assert_eq!(
            history.composer_preview().unwrap()["composerPermission"],
            "full-access"
        );
        assert!(history.composer_preview().unwrap_or_default()["composerModel"].is_null());
    }
}

#[test]
fn recent_status_uses_the_last_ordinal_and_skips_threads_without_turns() {
    let f = Fixture::new();
    let history = codex_mobile_bridge::history::History::new(f.paths.codex_home.clone());
    let db = Connection::open(f.paths.codex_home.join("thread_history_1.sqlite")).unwrap();
    db.execute_batch(
        "INSERT INTO thread_turns VALUES ('chat','latest',40,'inProgress',NULL,4,NULL);
         INSERT INTO thread_turns VALUES ('chat','older',5,'completed',NULL,0,0);",
    )
    .unwrap();
    let page = history.thread_list(None).unwrap();
    let rows = page["threads"].as_array().unwrap();
    assert_eq!(rows[0]["id"], "other");
    assert!(rows[0].get("status").is_none());
    assert_eq!(rows[1]["id"], "chat");
    assert_eq!(rows[1]["status"], "active");
    db.execute(
        "UPDATE thread_turns SET status='completed' WHERE turn_id='latest'",
        [],
    )
    .unwrap();
    assert_eq!(
        history.thread_list(None).unwrap()["threads"][1]["status"],
        "idle"
    );
}

#[test]
fn official_read_receipts_flow_through_catalog_pins_and_metadata() {
    let f = Fixture::new();
    let history = codex_mobile_bridge::history::History::new(f.paths.codex_home.clone());
    assert_eq!(history.metadata("chat", false).unwrap()["isUnread"], false);
    let connection = Connection::open(f.paths.codex_home.join("state_5.sqlite")).unwrap();
    connection
        .execute_batch(
            "INSERT INTO thread_read_receipts VALUES ('chat','turn-3','revision-1','turn-3');",
        )
        .unwrap();
    std::fs::write(
        f.paths.codex_home.join(".codex-global-state.json"),
        json!({"pinned-thread-ids":["chat"]}).to_string(),
    )
    .unwrap();
    for page in [
        history.thread_list(None).unwrap(),
        history.catalog(None, "", None, 30).unwrap(),
    ] {
        let rows = page["threads"].as_array().unwrap();
        assert_eq!(
            rows.iter().find(|row| row["id"] == "chat").unwrap()["isUnread"],
            true
        );
        assert_eq!(
            rows.iter().find(|row| row["id"] == "other").unwrap()["isUnread"],
            false
        );
    }
    assert_eq!(history.metadata("chat", false).unwrap()["isUnread"], true);
    connection
        .execute(
            "UPDATE thread_read_receipts SET first_unread_turn=NULL WHERE thread_id='chat'",
            [],
        )
        .unwrap();
    assert_eq!(history.metadata("chat", false).unwrap()["isUnread"], false);
    connection.execute("UPDATE thread_read_receipts SET first_unread_turn='turn-4',revision='revision-2' WHERE thread_id='chat'", []).unwrap();
    assert_eq!(history.metadata("chat", false).unwrap()["isUnread"], true);
}

#[test]
fn archived_catalog_preserves_archive_state_and_rejects_active_cursor() {
    let f = Fixture::new();
    let connection = Connection::open(f.paths.codex_home.join("state_5.sqlite")).unwrap();
    connection
        .execute(
            "UPDATE threads SET archived=1 WHERE id IN ('chat','other')",
            [],
        )
        .unwrap();
    let history = codex_mobile_bridge::history::History::new(f.paths.codex_home.clone());
    let archived = history.archived_catalog("", None, 1).unwrap();
    assert_eq!(archived["threads"].as_array().unwrap().len(), 1);
    assert!(archived["threads"]
        .as_array()
        .unwrap()
        .iter()
        .all(|thread| thread["archived"] == true));
    let cursor = archived["nextCursor"].as_str().unwrap();
    assert!(history.catalog(None, "", Some(cursor), 1).is_err());
    assert_eq!(history.metadata("chat", false).unwrap()["archived"], true);
}

async fn server(fixture: &Fixture) -> Server {
    Bridge::open(
        fixture.paths.clone(),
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

async fn login(server: &Server, client: &reqwest::Client) -> String {
    let response = client
        .post(format!("http://{}/api/login", server.address))
        .json(&json!({"accessKey":server.app.auth.lock().await.key()}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    response.headers()["set-cookie"]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_owned()
}

#[tokio::test]
async fn history_catalog_never_claims_native_projects_or_opens_a_runtime() {
    let fixture = Fixture::new();
    let mock = MockDesktop::start(&fixture).await;
    fixture.unpublish_runtime();
    Connection::open(fixture.paths.codex_home.join("state_5.sqlite"))
        .unwrap()
        .execute_batch("DROP TABLE projects; DROP TABLE project_roots;")
        .unwrap();
    let before = std::fs::read(fixture.paths.codex_home.join(".codex-global-state.json")).unwrap();
    let server = server(&fixture).await;
    let client = reqwest::Client::new();
    let url = format!("http://{}", server.address);
    assert_eq!(
        client
            .get(format!("{url}/api/threads"))
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    let cookie = login(&server, &client).await;
    for path in ["projects", "threads", "thread-catalog"] {
        let response = client
            .get(format!("{url}/api/{path}"))
            .header("cookie", &cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        let page: Value = response.json().await.unwrap();
        assert_eq!(page["historyOnly"], true);
        if path == "projects" {
            assert_eq!(page["projects"], json!([]));
        } else {
            assert!(page["threads"]
                .as_array()
                .unwrap()
                .iter()
                .all(|row| row["projectId"].is_null()));
        }
    }
    let response = client
        .get(format!(
            "{url}/api/thread-catalog?projectId=guessed-from-cwd"
        ))
        .header("cookie", &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 404);
    assert!(mock.calls.lock().await.is_empty());
    assert_eq!(
        std::fs::read(fixture.paths.codex_home.join(".codex-global-state.json")).unwrap(),
        before
    );
    server.stop().await.unwrap();
}

#[tokio::test]
async fn history_catalog_groups_by_latest_saved_desktop_projects_without_runtime() {
    let fixture = Fixture::new();
    let mock = MockDesktop::start(&fixture).await;
    fixture.unpublish_runtime();
    let root = &fixture.paths.codex_home;
    let state = Connection::open(root.join("state_5.sqlite")).unwrap();
    let cwd: String = state
        .query_row("SELECT cwd FROM threads WHERE id='chat'", [], |row| {
            row.get(0)
        })
        .unwrap();
    let project = json!({"desktop-project":{"name":"桌面项目","rootPaths":[cwd]}});
    std::fs::write(
        root.join(".codex-global-state.json"),
        json!({
            "local-projects":{"stale":{"name":"旧项目","rootPaths":[cwd]}},
            "thread-project-assignments":{"other":{"projectKind":"local","projectId":"stale"}},
        })
        .to_string(),
    )
    .unwrap();
    let settings = Connection::open(root.join(".codex-global-state.sqlite")).unwrap();
    settings
        .execute_batch(
            "CREATE TABLE settings (scope TEXT, key TEXT, value TEXT, PRIMARY KEY(scope,key));",
        )
        .unwrap();
    for (key, value) in [
        ("local-projects", project),
        ("project-order", json!(["desktop-project"])),
        (
            "thread-project-assignments",
            json!({"chat":{"projectKind":"local","projectId":"desktop-project"}}),
        ),
        (
            "thread-project-membership-host-ids",
            json!({"chat":"local"}),
        ),
    ] {
        settings
            .execute(
                "INSERT INTO settings VALUES ('global',?,?)",
                rusqlite::params![key, value.to_string()],
            )
            .unwrap();
    }
    drop(settings);
    let server = server(&fixture).await;
    let client = reqwest::Client::new();
    let url = format!("http://{}", server.address);
    let cookie = login(&server, &client).await;
    let get = |path: &str| {
        client
            .get(format!("{url}/api/{path}"))
            .header("cookie", &cookie)
            .send()
    };
    for (path, ids) in [
        ("projects", vec!["desktop-project"]),
        ("threads", vec!["other", "chat"]),
        ("thread-catalog?projectId=desktop-project", vec!["chat"]),
    ] {
        let response = get(path).await.unwrap();
        assert_eq!(response.status(), 200);
        let page: Value = response.json().await.unwrap();
        assert_eq!(page["historyOnly"], true);
        if path == "projects" {
            assert_eq!(page["capabilities"]["catalog"], false);
            let projects = page["projects"].as_array().unwrap();
            assert_eq!(
                projects
                    .iter()
                    .map(|row| row["projectId"].as_str().unwrap())
                    .collect::<Vec<_>>(),
                ids
            );
            assert_eq!(projects[0]["label"], "桌面项目");
        } else {
            let threads = page["threads"].as_array().unwrap();
            assert_eq!(
                threads
                    .iter()
                    .map(|row| row["id"].as_str().unwrap())
                    .collect::<Vec<_>>(),
                ids
            );
            assert!(threads.iter().all(|row| row["hostId"].is_null()));
            for row in threads {
                assert_eq!(
                    row["projectId"],
                    if row["id"] == "chat" {
                        json!("desktop-project")
                    } else {
                        Value::Null
                    }
                );
            }
        }
    }
    // 最近目录只需末轮状态，聊天首帧还需要条目正文。
    let history = Connection::open(root.join("thread_history_1.sqlite")).unwrap();
    history
        .execute_batch(
            "DROP TABLE thread_items;
             INSERT INTO thread_turns VALUES ('chat','latest',40,'inProgress',NULL,4,NULL);",
        )
        .unwrap();
    let events_path =
        "threads/chat/events?textAppends=1&compactTextAppends=1&resume=1&items=1&parts=1";
    let (events, recent) = tokio::join!(get(events_path), get("threads"));
    assert_eq!(events.unwrap().status(), 503);
    let recent = recent.unwrap();
    assert_eq!(recent.status(), 200);
    let page: Value = recent.json().await.unwrap();
    assert_eq!(page["threads"][1]["id"], "chat");
    assert_eq!(page["threads"][1]["status"], "active");

    // 直达聊天时，索引和正文不可用仍应能独立读取已保存的项目。
    state.execute_batch("DROP TABLE threads").unwrap();
    history.execute_batch("DROP TABLE thread_turns").unwrap();
    let (events, projects) = tokio::join!(get(events_path), get("projects"));
    assert_eq!(events.unwrap().status(), 503);
    let projects = projects.unwrap();
    assert_eq!(projects.status(), 200);
    let page: Value = projects.json().await.unwrap();
    assert_eq!(page["projects"][0]["projectId"], "desktop-project");
    assert!(mock.calls.lock().await.is_empty());
    server.stop().await.unwrap();
}

#[test]
fn shared_history_lists_cli_and_desktop_once_without_guessing_execution_owner() {
    use codex_mobile_bridge::history::History;
    let fixture = Fixture::new();
    let database = Connection::open(fixture.paths.codex_home.join("state_5.sqlite")).unwrap();
    database.execute_batch("UPDATE threads SET title='同名聊天'; UPDATE threads SET source='cli',updated_at_ms=(SELECT MAX(updated_at_ms) FROM threads)+1 WHERE id='other';").unwrap();
    std::fs::write(
        fixture.paths.codex_home.join(".codex-global-state.json"),
        json!({
            "pinned-thread-ids":["chat","other","chat"],
            "local-projects":{"desktop":{"name":"样例项目","rootPaths":["/fixture/project"]}},
            "thread-project-assignments":{"chat":{"projectKind":"local","projectId":"desktop"}},
        })
        .to_string(),
    )
    .unwrap();
    let history = History::new(fixture.paths.codex_home.clone());
    assert_eq!(
        history.default_thread_id().unwrap().as_deref(),
        Some("other")
    );
    let page = history.thread_list(None).unwrap();
    let rows = page["threads"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    assert!(rows.iter().all(|row| row["hostId"].is_null()));
    for (id, source) in [("chat", "vscode"), ("other", "cli")] {
        let row = rows.iter().find(|row| row["id"] == id).unwrap();
        assert_eq!(row["source"], source);
        assert_eq!(row["historyMode"], "paginated");
        assert_eq!(history.metadata(id, false).unwrap()["source"], source);
        assert_eq!(
            database
                .query_row("SELECT source FROM threads WHERE id=?", [id], |row| row
                    .get::<_, String>(
                    0
                ))
                .unwrap(),
            source
        );
    }
    assert_eq!(history.projects().unwrap()[0]["projectId"], "desktop");
    let project = history.catalog(Some("desktop"), "", None, 1).unwrap();
    assert_eq!(project["threads"][0]["id"], "chat");
    assert!(project["nextCursor"].is_null());
    let first = history.catalog(None, "", None, 1).unwrap();
    let next = history
        .catalog(None, "", first["nextCursor"].as_str(), 1)
        .unwrap();
    assert_ne!(first["threads"][0]["id"], next["threads"][0]["id"]);
    assert!(next["nextCursor"].is_null());
}

#[test]
fn sqlite_cursor_keeps_equal_recency_id_order_and_rejects_native_cursor() {
    use codex_mobile_bridge::history::History;
    let fixture = Fixture::new();
    let database = Connection::open(fixture.paths.codex_home.join("state_5.sqlite")).unwrap();
    database
        .execute("UPDATE threads SET recency_at_ms=1000", [])
        .unwrap();
    let history = History::new(fixture.paths.codex_home.clone());
    let first = history.catalog(None, "", None, 1).unwrap();
    let second = history
        .catalog(None, "", first["nextCursor"].as_str(), 1)
        .unwrap();
    assert_eq!(first["threads"][0]["id"], "other");
    assert_eq!(second["threads"][0]["id"], "chat");
    assert!(second["nextCursor"].is_null());

    let native_cursor = URL_SAFE_NO_PAD.encode(
        json!({
            "version": 1,
            "scope": {"projectId": null, "query": ""},
            "nativeCursor": "native:50"
        })
        .to_string(),
    );
    let error = history
        .navigation_catalog(None, "", Some(&native_cursor), 1, false)
        .unwrap_err();
    assert_eq!(error.status, 400);
}

#[tokio::test]
async fn unscoped_desktop_tools_do_not_borrow_or_create_a_control_chat() {
    use codex_mobile_bridge::{desktop::Desktop, history::History};
    let fixture = Fixture::new();
    let mock = MockDesktop::start(&fixture).await;
    let desktop = Desktop::new(
        fixture.paths.clone(),
        std::sync::Arc::new(History::new(fixture.paths.codex_home.clone())),
    );
    let error = desktop
        .tools_call("list_threads", json!({}), None, None)
        .await
        .unwrap_err();
    assert!(error.before_send);
    assert!(error.message.contains("明确的目标聊天"));
    assert!(mock.calls.lock().await.is_empty());
    desktop.close().await;
}

#[test]
fn navigation_catalog_keeps_pins_and_filters_archived_and_unassigned_by_membership() {
    let fixture = Fixture::new();
    let database = Connection::open(fixture.paths.codex_home.join("state_5.sqlite")).unwrap();
    database.execute_batch("UPDATE threads SET archived=0, recency_at_ms=1000; UPDATE threads SET recency_at_ms=1 WHERE id='chat';").unwrap();
    for index in 0..60 {
        database.execute("INSERT INTO threads (id,title,cwd,source,thread_source,archived,recency_at_ms) VALUES (?,?,'/fixture/project','cli','user',0,?)", rusqlite::params![format!("navigation-{index}"),format!("列表 {index}"),2000 + index]).unwrap();
    }
    std::fs::write(
        fixture.paths.codex_home.join(".codex-global-state.json"),
        json!({
            "pinned-thread-ids":["chat"],
            "local-projects":{"A":{"name":"同名项目","rootPaths":["/fixture/project"]},"B":{"name":"同名项目","rootPaths":["/fixture/project"]}},
            "thread-project-assignments":{"chat":{"projectKind":"local","projectId":"A"},"other":{"projectKind":"local","projectId":"B"}},
        }).to_string(),
    ).unwrap();
    let history = codex_mobile_bridge::history::History::new(fixture.paths.codex_home.clone());
    let page = history
        .navigation_catalog(None, "", None, 30, false)
        .unwrap();
    let rows = page["threads"].as_array().unwrap();
    assert_eq!(rows.len(), 31);
    assert_eq!(rows[0]["id"], "chat");
    assert_eq!(rows[0]["pinnedIndex"], 1);
    assert!(page["nextCursor"].is_string());
    let project = history
        .navigation_catalog(Some("A"), "", None, 30, false)
        .unwrap();
    assert_eq!(project["threads"].as_array().unwrap().len(), 1);
    assert_eq!(project["threads"][0]["id"], "chat");
    let unassigned = history
        .navigation_catalog(Some(""), "", None, 30, false)
        .unwrap();
    assert!(unassigned["threads"]
        .as_array()
        .unwrap()
        .iter()
        .all(|row| row["projectId"].is_null()));
    assert!(history
        .navigation_catalog(None, "", unassigned["nextCursor"].as_str(), 30, false)
        .is_err());
    database
        .execute(
            "UPDATE threads SET archived=1 WHERE id IN ('chat','other','navigation-0')",
            [],
        )
        .unwrap();
    let archived = history
        .navigation_catalog(Some("A"), "", None, 30, true)
        .unwrap();
    assert_eq!(archived["threads"].as_array().unwrap().len(), 1);
    assert_eq!(archived["threads"][0]["id"], "chat");
    assert_eq!(archived["threads"][0]["archived"], true);
    let unassigned_archive = history
        .navigation_catalog(Some(""), "", None, 30, true)
        .unwrap();
    assert_eq!(unassigned_archive["threads"][0]["id"], "navigation-0");
}
