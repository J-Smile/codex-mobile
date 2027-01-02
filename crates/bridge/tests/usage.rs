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
fn detailed(input: u64, output: u64, cached: u64, cache_write: u64, reasoning: u64) -> Value {
    json!({
        "input_tokens": input,
        "output_tokens": output,
        "total_tokens": input + output,
        "cached_input_tokens": cached,
        "cache_write_input_tokens": cache_write,
        "reasoning_output_tokens": reasoning
    })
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
    let reopened = service.overview(&query(), None).unwrap();
    for key in ["lifetime", "today", "daily", "models", "topThreads"] {
        assert_eq!(
            reopened[key], data[key],
            "重新加载用量索引后 {key} 应保持一致"
        );
    }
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
    let child = service.overview(&query(), Some("CHILD")).unwrap();
    assert_eq!(child["lifetime"]["totalTokens"], 10);
    assert_eq!(child["coverage"]["discoveredSources"], 1);
    std::fs::remove_file(&original).unwrap();
    service.refresh().await.unwrap();
    let parent = service.overview(&query(), Some("T1")).unwrap();
    assert_eq!(parent["coverage"]["discoveredSources"], 2);
    assert_eq!(parent["coverage"]["missingSources"], 0, "仍有可读副本");
    assert_eq!(parent["coverage"]["unavailableThreads"], 0);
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
    for id in ["MISSING", "MISSING-2"] {
        std::fs::remove_file(records(&f, id, &[meta(id)])).unwrap();
    }
    records(&f, "EMPTY", &[meta("EMPTY")]);
    Connection::open(f.paths.codex_home.join("state_5.sqlite"))
        .unwrap()
        .execute("UPDATE threads SET tokens_used=0 WHERE id='EMPTY'", [])
        .unwrap();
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
    assert_eq!(missing["coverage"]["unavailableThreads"], 1);
    assert_eq!(missing["coverage"]["missingSources"], 1);
    assert_eq!(missing["coverage"]["gapEvents"], 0);
    let empty = service.overview(&query(), Some("EMPTY")).unwrap();
    assert_eq!(empty["dataState"], "empty");
    assert_eq!(empty["coverage"]["unavailableThreads"], 0);
    assert!(empty["coverage"]["firstRecordedAt"].is_null());
    assert!(empty["coverage"]["lastRecordedAt"].is_null());
    let row = service.threads(&query(), 1, "empty", None).unwrap();
    assert_eq!(row["items"][0]["status"], "empty");
    assert_eq!(row["items"][0]["metrics"]["totalTokens"], 0);

    // 缺失来源的两行按 ID 续页，缺失数始终覆盖整个筛选结果。
    for (search, limit) in [("", 3), ("missing", 1)] {
        let first = service.threads(&query(), limit, search, None).unwrap();
        assert_eq!(first["items"][limit - 1]["threadId"], "MISSING");
        assert_eq!(first["coverage"]["unavailableThreads"], 2);
        let cursor = first["nextCursor"].as_str().unwrap();
        let next = service
            .threads(&query(), limit, search, Some(cursor))
            .unwrap();
        assert_eq!(next["items"].as_array().unwrap().len(), 1);
        assert_eq!(next["items"][0]["threadId"], "MISSING-2");
        assert_eq!(next["coverage"]["unavailableThreads"], 2);
        assert!(next["nextCursor"].is_null());
    }
    let filtered = service.threads(&query(), 1, "missing-2", None).unwrap();
    assert_eq!(filtered["coverage"]["unavailableThreads"], 1);
    assert!(filtered["nextCursor"].is_null());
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
    let mut second_thread = vector(200, 20);
    second_thread["cached_input_tokens"] = json!(50);
    second_thread["cache_write_input_tokens"] = json!(15);
    second_thread["reasoning_output_tokens"] = json!(8);
    records(
        &f,
        "B",
        &[
            meta("B"),
            context("b-first", "M1"),
            token("2026-11-10T15:00:00Z", second_thread.clone(), second_thread),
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
    assert_eq!(
        selected["selected"],
        json!({
            "totalTokens": 340, "inputTokens": 300, "outputTokens": 40,
            "cachedInputTokens": 50, "cacheWriteInputTokens": 15, "reasoningOutputTokens": 8
        })
    );
    assert_eq!(selected["daily"][0]["metrics"], selected["selected"]);
    assert_eq!(selected["today"]["totalTokens"], 230);
    assert_eq!(selected["lifetime"]["totalTokens"], 570);
    assert_eq!(selected["daily"], overview["daily"], "点选日期保留整段趋势");
    assert_eq!(selected["topThreads"][0]["threadId"], "B");
    assert_eq!(selected["models"].as_array().unwrap().len(), 1);
    assert_eq!(selected["models"][0]["metrics"], selected["selected"]);
    let day_page = service.threads(&day, 1, "", None).unwrap();
    assert_eq!(day_page["items"][0], selected["topThreads"][0]);
    assert!(service
        .threads(&day, 1, "", first["nextCursor"].as_str())
        .is_err());
    let thread = service.overview(&day, Some("A")).unwrap();
    assert_eq!(thread["selected"]["totalTokens"], 120);
    assert_eq!(thread["lifetime"]["totalTokens"], 350);
    // 日期筛选只影响用量，覆盖和排行仍显示完整记录范围。
    assert_eq!(
        selected["coverage"]["firstRecordedAt"],
        "2026-11-10T15:00:00.000Z"
    );
    assert_eq!(
        thread["coverage"]["firstRecordedAt"],
        "2026-11-10T15:59:00.000Z"
    );
    assert_eq!(
        thread["coverage"]["lastRecordedAt"],
        "2026-11-10T16:01:00.000Z"
    );
    assert_eq!(
        selected["topThreads"][1]["lastRecordedAt"],
        thread["coverage"]["lastRecordedAt"]
    );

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
            token("2026-11-11T01:00:00Z", incomplete.clone(), incomplete),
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
        // 补录较早的事件，最新记录不能被文件末行覆盖。
        token("2026-11-10T14:00:00Z", vector(110, 25), vector(10, 5))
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
    assert_eq!(changed["topThreads"][0]["metrics"], changed["selected"]);
    assert_eq!(changed["daily"][0]["metrics"]["cachedInputTokens"], 0);
    assert_eq!(
        changed["coverage"]["firstRecordedAt"],
        "2026-11-10T14:00:00.000Z"
    );
    assert_eq!(
        changed["topThreads"][0]["lastRecordedAt"],
        "2026-11-11T01:00:00.000Z"
    );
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

#[tokio::test]
async fn usage_cost_estimates_follow_selected_scope_and_leave_unpriced_tokens_unrecorded() {
    let f = fixture();
    let big = detailed(1_000_000, 100_000, 400_000, 100_000, 20_000);
    records(
        &f,
        "A",
        &[
            meta("A"),
            context("a-one", "openai/GPT-5-2-Codex[high]"),
            token("2026-11-10T14:00:00Z", big.clone(), big),
        ],
    );
    records(
        &f,
        "B",
        &[
            meta("B"),
            context("b-one", "Mystery-Model"),
            token("2026-11-10T15:00:00Z", vector(10, 5), vector(10, 5)),
        ],
    );
    let incomplete = json!({"total_tokens":120,"input_tokens":100,"output_tokens":20});
    records(
        &f,
        "C",
        &[
            meta("C"),
            context("c-one", "gpt-5"),
            token("2026-11-10T16:00:00Z", incomplete.clone(), incomplete),
        ],
    );
    let service = Usage::open(f.paths.codex_home.clone(), f.paths.data_home.clone()).unwrap();
    service.refresh().await.unwrap();
    let all = query();
    let overview = service.overview(&all, None).unwrap();
    assert_eq!(overview["selected"]["totalTokens"], 1_100_135);
    assert_eq!(
        overview["figures"],
        json!({
            "cost": 2.52,
            "cacheSaved": 0.63,
            "pricedEvents": 1,
            "pricedTokens": 1_100_000,
            "unpricedTokens": 135
        }),
        "只按已标价的记录估算，未标价或缺字段的 tokens 单独列出，不当作零"
    );
    assert_eq!(
        overview["pricing"],
        json!({"estimated":true,"asOf":"2026-03-01","currency":"USD"})
    );
    let models = overview["models"].as_array().unwrap();
    let by_name = |name: &str| {
        models
            .iter()
            .find(|item| item["model"] == name)
            .unwrap_or_else(|| panic!("缺少模型 {name}"))
    };
    let priced = by_name("openai/GPT-5-2-Codex[high]");
    assert_eq!(
        priced["model"], "openai/GPT-5-2-Codex[high]",
        "原始模型名不改写"
    );
    assert_eq!(priced["figures"]["cost"], 2.52);
    assert_eq!(priced["figures"]["cacheSaved"], 0.63);
    assert_eq!(priced["figures"]["pricedEvents"], 1);
    assert_eq!(priced["figures"]["unpricedTokens"], 0);
    let mystery = by_name("Mystery-Model");
    assert!(
        mystery["figures"]["cost"].is_null(),
        "未列出的模型不显示零费用"
    );
    assert!(mystery["figures"]["cacheSaved"].is_null());
    assert_eq!(mystery["figures"]["pricedEvents"], 0);
    assert_eq!(mystery["figures"]["unpricedTokens"], 15);
    let partial = by_name("gpt-5");
    assert!(
        partial["figures"]["cost"].is_null(),
        "缺少缓存字段的记录不估算"
    );
    assert_eq!(partial["figures"]["unpricedTokens"], 120);

    let hours = overview["hours"].as_array().unwrap();
    assert_eq!(hours.len(), 24);
    for (index, item) in hours.iter().enumerate() {
        assert_eq!(item["hour"], index);
    }
    let hour_total = |target: u64| {
        hours.iter().find(|item| item["hour"] == target).unwrap()["tokens"]
            .as_u64()
            .unwrap()
    };
    // 14:00Z、15:00Z、16:00Z 在 Asia/Shanghai 分别是 22、23、次日 0 点。
    assert_eq!(hour_total(22), 1_100_000);
    assert_eq!(hour_total(23), 15);
    assert_eq!(hour_total(0), 120);
    assert_eq!(
        hours
            .iter()
            .map(|item| item["tokens"].as_u64().unwrap())
            .sum::<u64>(),
        1_100_135
    );

    let first_day = service
        .overview(&all.clone().on_day(Some("2026-11-10")).unwrap(), None)
        .unwrap();
    assert_eq!(first_day["figures"]["cost"], 2.52);
    assert_eq!(first_day["figures"]["unpricedTokens"], 15);
    let second_day = service
        .overview(&all.clone().on_day(Some("2026-11-11")).unwrap(), None)
        .unwrap();
    assert_eq!(second_day["selected"]["totalTokens"], 120);
    assert!(second_day["figures"]["cost"].is_null());
    assert_eq!(second_day["figures"]["unpricedTokens"], 120);
    assert_eq!(second_day["hours"].as_array().unwrap().len(), 24);
    assert_eq!(
        second_day["hours"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["tokens"].as_u64().unwrap())
            .sum::<u64>(),
        120,
        "按小时分布跟随所选范围"
    );
    service.close().await;
}

#[tokio::test]
async fn usage_model_normalization_matches_priced_variants_without_rewriting_source_names() {
    let f = fixture();
    let variants = [
        "gpt-5-2",
        "gpt-5.2 (xhigh)",
        "anthropic/gpt-5.2-20260301",
        "gpt-9-unknown",
    ];
    let mut values = vec![meta("V")];
    for (index, model) in variants.iter().enumerate() {
        values.push(context(&format!("v-{index}"), model));
        let cumulative = vector(1_000_000 * (index as u64 + 1), 0);
        let delta = vector(1_000_000, 0);
        let time = format!("2026-11-10T1{index}:00:00Z");
        values.push(token(&time, cumulative, delta));
    }
    records(&f, "V", &values);
    let service = Usage::open(f.paths.codex_home.clone(), f.paths.data_home.clone()).unwrap();
    service.refresh().await.unwrap();
    let overview = service.overview(&query(), None).unwrap();
    let models = overview["models"].as_array().unwrap();
    assert_eq!(models.len(), variants.len());
    for (index, model) in variants.iter().enumerate() {
        let item = models
            .iter()
            .find(|item| item["model"] == *model)
            .unwrap_or_else(|| panic!("缺少模型 {model}"));
        if *model == "gpt-9-unknown" {
            assert!(item["figures"]["cost"].is_null());
            assert_eq!(item["figures"]["unpricedTokens"], 1_000_000);
        } else {
            assert_eq!(
                item["figures"]["cost"], 1.75,
                "{model} 应命中 gpt-5.2 的参考价（第 {index} 项）"
            );
            assert_eq!(item["figures"]["cacheSaved"], 0.0);
            assert_eq!(item["figures"]["unpricedTokens"], 0);
        }
    }
    assert_eq!(overview["figures"]["pricedEvents"], 3);
    assert_eq!(overview["figures"]["cost"], 5.25);
    assert_eq!(overview["figures"]["unpricedTokens"], 1_000_000);
    service.close().await;
}
