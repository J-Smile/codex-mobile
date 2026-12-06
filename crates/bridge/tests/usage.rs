mod support;
use codex_mobile_bridge::usage::{Usage, UsageQuery};
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::{io::Write, path::PathBuf};

fn vector(input: u64, output: u64) -> Value {
    json!({"input_tokens":input,"output_tokens":output,"total_tokens":input+output,"cached_input_tokens":0,"cache_write_input_tokens":0,"reasoning_output_tokens":0})
}
fn meta(id: &str) -> Value {
    json!({"type":"session_meta","timestamp":"2026-11-10T00:00:00Z","payload":{"id":id,"timestamp":"2026-11-10T00:00:00Z"}})
}
fn context(id: &str, model: &str) -> Value {
    json!({"type":"turn_context","payload":{"turn_id":id,"model":model}})
}
fn token(time: &str, total: Value, last: Value) -> Value {
    json!({"type":"event_msg","timestamp":time,"payload":{"type":"token_count","info":{"total_token_usage":total,"last_token_usage":last,"last_usage_includes_reasoning":true}}})
}
fn query() -> UsageQuery {
    UsageQuery::parse(
        "all",
        "Asia/Shanghai",
        "2026-11-11T04:00:00Z".parse().unwrap(),
    )
    .unwrap()
}
fn records(f: &support::Fixture, id: &str, values: &[Value]) -> PathBuf {
    let file = f
        .paths
        .codex_home
        .join("sessions")
        .join(format!("{id}.jsonl"));
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(
        &file,
        values.iter().map(|v| format!("{v}\n")).collect::<String>(),
    )
    .unwrap();
    Connection::open(f.paths.codex_home.join("state_5.sqlite"))
        .unwrap()
        .execute(
            "INSERT OR REPLACE INTO threads(id,title,rollout_path,tokens_used) VALUES (?,?,?,1)",
            params![id, format!("样例 {id}"), file.to_string_lossy()],
        )
        .unwrap();
    file
}
fn fixture() -> support::Fixture {
    let f = support::Fixture::new();
    Connection::open(f.paths.codex_home.join("state_5.sqlite"))
        .unwrap()
        .execute("DELETE FROM threads", [])
        .unwrap();
    f
}

#[tokio::test]
async fn usage_persists_verified_calls_and_handles_partial_lines_without_counting_twice() {
    let f = fixture();
    let first = token("2026-11-10T14:00:00Z", vector(100, 20), vector(100, 20));
    let path = records(
        &f,
        "T1",
        &[
            meta("T1"),
            context("one", "M1"),
            first.clone(),
            first,
            context("two", "M2"),
            token("2026-11-10T16:01:00Z", vector(300, 50), vector(200, 30)),
        ],
    );
    let before = std::fs::read(&path).unwrap();
    let db_before = std::fs::read(f.paths.codex_home.join("state_5.sqlite")).unwrap();
    let service = Usage::open(f.paths.codex_home.clone(), f.paths.data_home.clone()).unwrap();
    service.refresh().await.unwrap();
    let data = service.overview(&query(), None).unwrap();
    assert_eq!(data["status"], "ready");
    assert_eq!(data["lifetime"]["totalTokens"], 350);
    assert_eq!(data["today"]["totalTokens"], 230);
    assert_eq!(data["daily"][0]["metrics"]["totalTokens"], 120);
    assert_eq!(data["models"][0]["model"], "M2");
    assert_eq!(std::fs::read(&path).unwrap(), before);
    assert_eq!(
        std::fs::read(f.paths.codex_home.join("state_5.sqlite")).unwrap(),
        db_before
    );
    let suffix = format!(
        "{}\n{}\n",
        context("中文调用", "模型中文"),
        token("2026-11-11T02:00:00Z", vector(310, 55), vector(10, 5))
    );
    let bytes = suffix.as_bytes();
    let split = bytes.len() - 9;
    std::fs::OpenOptions::new()
        .append(true)
        .open(&path)
        .unwrap()
        .write_all(&bytes[..split])
        .unwrap();
    service.refresh().await.unwrap();
    assert_eq!(
        service.overview(&query(), None).unwrap()["lifetime"]["totalTokens"],
        350
    );
    service.close().await;
    drop(service);
    let service = Usage::open(f.paths.codex_home.clone(), f.paths.data_home.clone()).unwrap();
    assert_eq!(
        service.overview(&query(), None).unwrap()["lifetime"]["totalTokens"],
        350
    );
    std::fs::OpenOptions::new()
        .append(true)
        .open(&path)
        .unwrap()
        .write_all(&bytes[split..])
        .unwrap();
    service.refresh().await.unwrap();
    assert_eq!(
        service.overview(&query(), None).unwrap()["lifetime"]["totalTokens"],
        365
    );
    service.refresh().await.unwrap();
    assert_eq!(
        service.overview(&query(), None).unwrap()["lifetime"]["totalTokens"],
        365
    );
    service.close().await;
}

#[tokio::test]
async fn copied_history_and_rewritten_sources_reconcile_without_losing_recorded_usage() {
    let f = fixture();
    let one = vec![
        meta("T1"),
        context("one", "M1"),
        token("2026-11-10T14:00:00Z", vector(100, 20), vector(100, 20)),
    ];
    let original = records(&f, "T1", &one);
    let copy = original.with_file_name("copy.jsonl");
    std::fs::copy(&original, &copy).unwrap();
    let service = Usage::open(f.paths.codex_home.clone(), f.paths.data_home.clone()).unwrap();
    service.refresh().await.unwrap();
    assert_eq!(
        service.overview(&query(), None).unwrap()["lifetime"]["totalTokens"],
        120
    );
    let mut child_meta = meta("CHILD");
    child_meta["payload"]["timestamp"] = json!("2026-11-11T00:00:00Z");
    child_meta["payload"]["forked_from_id"] = json!("T1");
    let mut child = vec![child_meta];
    child.extend(one);
    child.extend([
        context("reset", "M2"),
        token("2026-11-11T01:00:00Z", vector(2, 3), vector(2, 3)),
        context("next", "M2"),
        token("2026-11-11T02:00:00Z", vector(7, 8), vector(5, 5)),
    ]);
    records(&f, "CHILD", &child);
    service.refresh().await.unwrap();
    assert_eq!(
        service.overview(&query(), None).unwrap()["lifetime"]["totalTokens"],
        130
    );
    assert_eq!(
        service.overview(&query(), Some("CHILD")).unwrap()["lifetime"]["totalTokens"],
        10
    );
    std::fs::remove_file(&original).unwrap();
    service.refresh().await.unwrap();
    assert_eq!(
        service.overview(&query(), None).unwrap()["lifetime"]["totalTokens"],
        130
    );
    records(
        &f,
        "T1",
        &[
            meta("T1"),
            context("replacement", "M1"),
            token("2026-11-11T01:00:00Z", vector(1, 2), vector(1, 2)),
        ],
    );
    service.refresh().await.unwrap();
    assert_eq!(
        service.overview(&query(), None).unwrap()["lifetime"]["totalTokens"],
        133
    );
    let page = service.threads(&query(), 1, "", None).unwrap();
    assert_eq!(page["items"][0]["threadId"], "T1");
    let next = service
        .threads(&query(), 1, "", page["nextCursor"].as_str())
        .unwrap();
    assert_eq!(next["items"][0]["threadId"], "CHILD");
    service.close().await;
}

#[tokio::test]
async fn missing_history_and_cumulative_baselines_are_not_reported_as_zero_or_new_usage() {
    let f = fixture();
    let absent = records(&f, "MISSING", &[meta("MISSING")]);
    std::fs::remove_file(absent).unwrap();
    records(
        &f,
        "BASE",
        &[
            meta("BASE"),
            context("new", "M1"),
            token("2026-11-11T01:00:00Z", vector(1000, 200), vector(10, 20)),
            context("next", "M1"),
            token("2026-11-11T02:00:00Z", vector(1005, 207), vector(5, 7)),
        ],
    );
    let service = Usage::open(f.paths.codex_home.clone(), f.paths.data_home.clone()).unwrap();
    service.refresh().await.unwrap();
    let data = service.overview(&query(), None).unwrap();
    assert_eq!(data["lifetime"]["totalTokens"], 12);
    assert_eq!(data["status"], "partial");
    assert_eq!(data["coverage"]["gapEvents"], 1);
    let missing = service.overview(&query(), Some("MISSING")).unwrap();
    assert_eq!(missing["dataState"], "unavailable");
    assert!(missing["lifetime"].is_null());
    service.close().await;
}

#[tokio::test]
async fn overview_ranking_pages_and_day_filter_share_the_same_usage_semantics() {
    let f = fixture();
    records(
        &f,
        "A",
        &[
            meta("A"),
            context("a-first", "M1"),
            token("2026-11-10T15:59:00Z", vector(100, 20), vector(100, 20)),
            context("a-second", "M2"),
            token("2026-11-10T16:01:00Z", vector(300, 50), vector(200, 30)),
        ],
    );
    records(
        &f,
        "B",
        &[
            meta("B"),
            context("b-first", "M1"),
            token("2026-11-10T15:00:00Z", vector(200, 20), vector(200, 20)),
        ],
    );
    let service = Usage::open(f.paths.codex_home.clone(), f.paths.data_home.clone()).unwrap();
    service.refresh().await.unwrap();
    let all = query();
    let overview = service.overview(&all, None).unwrap();
    assert_eq!(overview["selected"]["totalTokens"], 570);
    let first = service.threads(&all, 1, "", None).unwrap();
    assert_eq!(first["items"][0], overview["topThreads"][0]);
    let next = service
        .threads(&all, 1, "", first["nextCursor"].as_str())
        .unwrap();
    assert_eq!(next["items"][0], overview["topThreads"][1]);
    assert!(next["nextCursor"].is_null());
    let found = service.threads(&all, 30, "样例 B", None).unwrap();
    assert_eq!(found["items"].as_array().unwrap().len(), 1);
    assert_eq!(found["items"][0]["metrics"]["totalTokens"], 220);

    let day = all.clone().on_day(Some("2026-11-10")).unwrap();
    let selected = service.overview(&day, None).unwrap();
    assert_eq!(selected["selected"]["totalTokens"], 340);
    assert_eq!(selected["today"]["totalTokens"], 230);
    assert_eq!(selected["lifetime"]["totalTokens"], 570);
    assert_eq!(selected["daily"], overview["daily"], "点选日期保留整段趋势");
    assert_eq!(selected["topThreads"][0]["threadId"], "B");
    assert_eq!(selected["models"].as_array().unwrap().len(), 1);
    let day_page = service.threads(&day, 1, "", None).unwrap();
    assert_eq!(day_page["items"][0], selected["topThreads"][0]);
    assert!(service
        .threads(&day, 1, "", first["nextCursor"].as_str())
        .is_err());
    let thread = service.overview(&day, Some("A")).unwrap();
    assert_eq!(thread["selected"]["totalTokens"], 120);
    assert_eq!(thread["lifetime"]["totalTokens"], 350);

    let utc = UsageQuery::parse("all", "UTC", "2026-11-11T04:00:00Z".parse().unwrap())
        .unwrap()
        .on_day(Some("2026-11-10"))
        .unwrap();
    assert_eq!(
        service.overview(&utc, None).unwrap()["selected"]["totalTokens"],
        570
    );
    let tomorrow = UsageQuery::parse(
        "today",
        "Asia/Shanghai",
        "2026-11-11T16:00:00Z".parse().unwrap(),
    )
    .unwrap();
    let new_day = service.overview(&tomorrow, None).unwrap();
    assert_eq!(new_day["today"]["totalTokens"], 0);
    assert_eq!(new_day["periodEnd"], "2026-11-12");
    assert_eq!(
        new_day["generatedAt"], overview["generatedAt"],
        "日期变化独立于快照变化"
    );
    service.close().await;
}

#[test]
fn selected_day_must_be_a_calendar_date_inside_the_requested_period() {
    let today = UsageQuery::parse(
        "today",
        "Asia/Shanghai",
        "2026-11-11T04:00:00Z".parse().unwrap(),
    )
    .unwrap();
    for date in [
        "2026-11-10",
        "2026-11-12",
        "2026-02-30",
        "2026-1-1",
        "",
        "not-a-date",
    ] {
        assert!(today.clone().on_day(Some(date)).is_err(), "{date}");
    }
    assert!(today.on_day(Some("2026-11-11")).is_ok());
    assert!(query().on_day(Some("2026-11-10")).is_ok());
}

#[tokio::test]
async fn repeated_reads_keep_null_metrics_and_refresh_picks_up_events_titles_and_coverage() {
    let f = fixture();
    let incomplete = json!({"total_tokens":120,"input_tokens":100,"output_tokens":20});
    let path = records(
        &f,
        "A",
        &[
            meta("A"),
            context("a-one", "M1"),
            token("2026-11-10T14:00:00Z", incomplete.clone(), incomplete),
        ],
    );
    let service = Usage::open(f.paths.codex_home.clone(), f.paths.data_home.clone()).unwrap();
    service.refresh().await.unwrap();
    let before = service.overview(&query(), None).unwrap();
    assert!(before["selected"]["cachedInputTokens"].is_null());
    assert!(before["models"][0]["metrics"]["cachedInputTokens"].is_null());
    service.refresh().await.unwrap();
    let unchanged = service.overview(&query(), None).unwrap();
    assert_eq!(unchanged["generatedAt"], before["generatedAt"]);
    assert_eq!(unchanged["selected"], before["selected"]);

    Connection::open(f.paths.codex_home.join("state_5.sqlite"))
        .unwrap()
        .execute("UPDATE threads SET title='新标题' WHERE id='A'", [])
        .unwrap();
    let suffix = format!(
        "{}\n{}\n",
        context("a-two", "M2"),
        token("2026-11-11T01:00:00Z", vector(110, 25), vector(10, 5))
    );
    std::fs::OpenOptions::new()
        .append(true)
        .open(&path)
        .unwrap()
        .write_all(suffix.as_bytes())
        .unwrap();
    service.refresh().await.unwrap();
    let changed = service.overview(&query(), None).unwrap();
    assert_eq!(changed["selected"]["totalTokens"], 135);
    assert!(
        changed["selected"]["cachedInputTokens"].is_null(),
        "部分记录缺字段不能当作零"
    );
    assert_eq!(changed["topThreads"][0]["title"], "新标题");
    assert_eq!(
        service.threads(&query(), 30, "新标题", None).unwrap()["items"][0]["metrics"]
            ["totalTokens"],
        135
    );

    std::fs::remove_file(&path).unwrap();
    service.refresh().await.unwrap();
    let missing = service.overview(&query(), None).unwrap();
    assert_eq!(missing["status"], "partial");
    assert_eq!(missing["coverage"]["missingSources"], 1);
    assert_eq!(
        missing["selected"]["totalTokens"], 135,
        "原文件缺失仍保留已核验用量"
    );
    service.refresh().await.unwrap();
    assert_eq!(
        service.overview(&query(), None).unwrap()["generatedAt"],
        missing["generatedAt"]
    );
    service.close().await;
}
