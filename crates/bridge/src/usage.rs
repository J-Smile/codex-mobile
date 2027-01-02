use crate::{
    history::{decode_cursor, encode_cursor, read_only},
    paths::normalized,
    BridgeError, Result,
};
use chrono::{DateTime, Duration, SecondsFormat, Timelike, Utc};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    io::{BufRead, BufReader, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Instant, SystemTime},
};

const FIELDS: [&str; 6] = [
    "totalTokens",
    "inputTokens",
    "outputTokens",
    "cachedInputTokens",
    "cacheWriteInputTokens",
    "reasoningOutputTokens",
];
const WIRE_FIELDS: [&str; 6] = [
    "total_tokens",
    "input_tokens",
    "output_tokens",
    "cached_input_tokens",
    "cache_write_input_tokens",
    "reasoning_output_tokens",
];

// 按 FIELDS 的顺序累加。任一条记录缺少某项时，该项合计保持未知。
type MetricCounts = [Option<i64>; FIELDS.len()];
const ZERO_METRICS: MetricCounts = [Some(0); FIELDS.len()];

fn metrics(value: &Value) -> Option<Value> {
    let count = |v: &Value| {
        v.as_i64()
            .filter(|n| *n >= 0 && *n <= 9_007_199_254_740_991)
    };
    count(&value["total_tokens"])?;
    Some(metrics_json(WIRE_FIELDS.map(|wire| count(&value[wire]))))
}
fn metrics_json(counts: MetricCounts) -> Value {
    Value::Object(
        FIELDS
            .iter()
            .zip(counts)
            .map(|(key, count)| (key.to_string(), json!(count)))
            .collect(),
    )
}
fn add_metrics(totals: &mut MetricCounts, counts: &MetricCounts) {
    for (total, count) in totals.iter_mut().zip(counts) {
        *total = match (*total, *count) {
            (Some(a), Some(b)) => Some(a + b),
            _ => None,
        };
    }
}
fn agrees(a: &Value, b: &Value) -> bool {
    a["totalTokens"] == b["totalTokens"]
        && FIELDS
            .iter()
            .all(|key| a[*key].is_null() || b[*key].is_null() || a[*key] == b[*key])
}
fn identity(value: &Value) -> Option<String> {
    value
        .as_str()
        .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 256)
        .map(str::to_string)
}
fn stamp(value: &Value) -> Option<String> {
    DateTime::parse_from_rfc3339(value.as_str()?)
        .ok()
        .map(|date| {
            date.with_timezone(&Utc)
                .to_rfc3339_opts(SecondsFormat::Millis, true)
        })
}

// 估算参考价目：人工摘录的公开标价（美元 / 百万 tokens），按 [输入, 输出, 缓存命中, 缓存写入] 排列。
// 仅用于给出量级参考，不代表供应商账单；未列出的模型按“未记录”处理，不当作 0。
const PRICES_AS_OF: &str = "2026-03-01";
const EFFORTS: [&str; 11] = [
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "x-high",
    "extra-high",
    "max",
    "persistent",
    "none",
    "off",
];
const PRICES: [(&str, [f64; 4]); 12] = [
    ("gpt-5", [1.25, 10.0, 0.125, 1.25]),
    ("gpt-5-codex", [1.25, 10.0, 0.125, 1.25]),
    ("gpt-5-mini", [0.25, 2.0, 0.025, 0.25]),
    ("gpt-5-nano", [0.05, 0.4, 0.005, 0.05]),
    ("gpt-5.1", [1.25, 10.0, 0.125, 1.25]),
    ("gpt-5.1-codex", [1.25, 10.0, 0.125, 1.25]),
    ("gpt-5.2", [1.75, 14.0, 0.175, 1.75]),
    ("gpt-5.2-codex", [1.75, 14.0, 0.175, 1.75]),
    ("gpt-4.1", [2.0, 8.0, 0.5, 2.0]),
    ("gpt-4.1-mini", [0.4, 1.6, 0.1, 0.4]),
    ("o3", [2.0, 8.0, 0.5, 2.0]),
    ("o4-mini", [1.1, 4.4, 0.275, 1.1]),
];
fn strip_model_tag(model: &str) -> Option<String> {
    let trimmed = model.trim_end();
    if let Some(rest) = trimmed.strip_suffix(']') {
        let open = rest.rfind('[')?;
        let inner = &rest[open + 1..];
        if inner.contains('[') || inner.contains(']') {
            return None;
        }
        return Some(rest[..open].trim_end().to_string());
    }
    if let Some(rest) = trimmed.strip_suffix(')') {
        let open = rest.rfind('(')?;
        let inner = rest[open + 1..].trim();
        if EFFORTS.contains(&inner) || inner == "thinking" || inner == "tiered" {
            return Some(rest[..open].trim_end().to_string());
        }
    }
    None
}
fn strip_date_suffix(model: &str) -> String {
    let bytes = model.as_bytes();
    if bytes.len() >= 9 {
        let tail = &bytes[bytes.len() - 8..];
        if bytes[bytes.len() - 9] == b'-' && tail.iter().all(u8::is_ascii_digit) {
            return model[..model.len() - 9].to_string();
        }
    }
    if bytes.len() >= 11 {
        let start = bytes.len() - 10;
        if bytes[start - 1] == b'-'
            && bytes[start..start + 4].iter().all(u8::is_ascii_digit)
            && bytes[start + 4] == b'-'
            && bytes[start + 5..start + 7]
                .iter()
                .all(u8::is_ascii_digit)
            && bytes[start + 7] == b'-'
            && bytes[start + 8..start + 10]
                .iter()
                .all(u8::is_ascii_digit)
        {
            return model[..start - 1].to_string();
        }
    }
    model.to_string()
}
fn normalize_model(name: &str) -> String {
    let mut model = name.trim().to_lowercase();
    for _ in 0..3 {
        let Some(next) = strip_model_tag(&model) else {
            break;
        };
        let next = next.trim().to_string();
        if next == model {
            break;
        }
        model = next;
    }
    let mut parts = model.split('/').filter(|part| !part.is_empty()).collect::<Vec<_>>();
    if parts.len() > 1 && parts.last().is_some_and(|last| EFFORTS.contains(last)) {
        parts.pop();
    }
    let mut normalized = strip_date_suffix(parts.last().copied().unwrap_or(""));
    if normalized == "gemini-4-helium" {
        normalized = "gemini-helium".to_string();
    }
    normalized
}
fn swap_digits(model: &str, from: u8, to: u8) -> String {
    let mut bytes = model.as_bytes().to_vec();
    for index in 0..bytes.len() {
        if bytes[index] == from
            && index > 0
            && index + 1 < bytes.len()
            && bytes[index - 1].is_ascii_digit()
            && bytes[index + 1].is_ascii_digit()
        {
            bytes[index] = to;
        }
    }
    String::from_utf8(bytes).unwrap_or_else(|_| model.to_string())
}
fn model_price(normalized: &str) -> Option<[f64; 4]> {
    if normalized.is_empty() {
        return None;
    }
    let lookup = |name: &str| {
        PRICES
            .iter()
            .find(|(key, _)| *key == name)
            .map(|(_, price)| *price)
    };
    if let Some(price) = lookup(normalized) {
        return Some(price);
    }
    let dotted = swap_digits(normalized, b'-', b'.');
    if dotted != normalized {
        if let Some(price) = lookup(&dotted) {
            return Some(price);
        }
    }
    let dashed = swap_digits(normalized, b'.', b'-');
    if dashed != normalized {
        if let Some(price) = lookup(&dashed) {
            return Some(price);
        }
    }
    None
}
fn round_six(value: f64) -> f64 {
    (value * 1_000_000.0).round() / 1_000_000.0
}
#[derive(Clone, Copy, Default)]
struct CostFigures {
    cost: f64,
    cache_saved: f64,
    priced: u64,
    priced_tokens: i64,
    unpriced_tokens: i64,
}
impl CostFigures {
    fn add(&mut self, priced: Option<(f64, f64)>, tokens: i64) {
        match priced {
            Some((cost, saved)) => {
                self.cost += cost;
                self.cache_saved += saved;
                self.priced += 1;
                self.priced_tokens += tokens;
            }
            None => self.unpriced_tokens += tokens,
        }
    }
    fn json(&self) -> Value {
        let known = self.priced > 0;
        json!({
            "cost": if known { Some(round_six(self.cost)) } else { None },
            "cacheSaved": if known { Some(round_six(self.cache_saved)) } else { None },
            "pricedEvents": self.priced,
            "pricedTokens": self.priced_tokens,
            "unpricedTokens": self.unpriced_tokens
        })
    }
}
fn event_cost(model: Option<&str>, counts: &MetricCounts) -> Option<(f64, f64)> {
    let price = model_price(&normalize_model(model?))?;
    let input = counts[1]?;
    let output = counts[2]?;
    let cached = counts[3]?;
    let written = counts[4]?;
    let read = cached.max(0) as f64;
    let write = written.max(0) as f64;
    let fresh = (input - cached - written).max(0) as f64;
    let cost = (fresh * price[0]
        + output as f64 * price[1]
        + read * price[2]
        + write * price[3])
        / 1_000_000.0;
    let saved = read * (price[0] - price[2]).max(0.0) / 1_000_000.0;
    Some((cost, saved))
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UsageState {
    pub thread_id: Option<String>,
    pub created_at: Option<String>,
    pub parent_thread_id: Option<String>,
    pub inherited_thread_id: Option<String>,
    pub turn_id: Option<String>,
    pub model: Option<String>,
    pub previous: Option<Value>,
    pub gap_events: u64,
    pub unassigned_events: u64,
    pub malformed_lines: u64,
    pub token_records: u64,
    pub unsupported_records: u64,
    pub history_base: bool,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageEvent {
    pub fingerprint: String,
    pub thread_id: Option<String>,
    #[serde(default)]
    pub owner_quality: u8,
    #[serde(default)]
    pub turn_id: Option<String>,
    pub timestamp: String,
    pub model: Option<String>,
    pub metrics: Value,
}

pub fn parse_usage_line(line: &str, state: &mut UsageState) -> Option<UsageEvent> {
    let record: Value = match serde_json::from_str(line) {
        Ok(value) => value,
        Err(_) => {
            state.malformed_lines += 1;
            return None;
        }
    };
    let p = &record["payload"];
    if !p.is_object() {
        return None;
    }
    if record["type"] == "session_meta" {
        let id = identity(&p["id"])?;
        if state.thread_id.is_none() {
            state.thread_id = Some(id);
            state.created_at = stamp(&p["timestamp"]).or_else(|| stamp(&record["timestamp"]));
            state.parent_thread_id =
                identity(&p["source"]["subagent"]["thread_spawn"]["parent_thread_id"])
                    .or_else(|| identity(&p["forked_from_id"]))
                    .or_else(|| identity(&p["history_base"]["thread_id"]));
            state.history_base = !p["history_base"].is_null() && p["history_base"] != false;
        } else if state.thread_id.as_ref() != Some(&id) {
            state.inherited_thread_id = Some(id);
        }
        return None;
    }
    if record["type"] == "turn_context" {
        state.turn_id = identity(&p["turn_id"]);
        state.model = p["model"]
            .as_str()
            .filter(|s| s.encode_utf16().count() <= 1000)
            .map(str::to_string);
        return None;
    }
    if record["type"] != "event_msg" || p["type"] != "token_count" || p["info"].is_null() {
        return None;
    }
    let info = &p["info"];
    state.token_records += 1;
    let (Some(total), Some(last)) = (
        metrics(&info["total_token_usage"]),
        metrics(&info["last_token_usage"]),
    ) else {
        state.unsupported_records += 1;
        return None;
    };
    let previous = state.previous.replace(total.clone());
    if previous.as_ref() == Some(&total) {
        return None;
    }
    if let Some(previous) = previous {
        let delta = Value::Object(
            FIELDS
                .iter()
                .map(|key| {
                    (
                        key.to_string(),
                        match (total[*key].as_i64(), previous[*key].as_i64()) {
                            (Some(a), Some(b)) => json!(a - b),
                            _ => Value::Null,
                        },
                    )
                })
                .collect(),
        );
        if FIELDS
            .iter()
            .any(|key| delta[*key].as_i64().is_some_and(|n| n < 0))
            || !agrees(&delta, &last)
        {
            state.gap_events += 1;
            return None;
        }
    } else if !agrees(&total, &last) {
        state.gap_events += 1;
        return None;
    }
    if last["totalTokens"] == 0 {
        return None;
    }
    let timestamp = stamp(&record["timestamp"]);
    if timestamp.is_none() || state.thread_id.is_none() || state.turn_id.is_none() {
        state.unassigned_events += 1;
        return None;
    }
    let timestamp = timestamp.unwrap();
    let mut owner = state.thread_id.clone();
    let mut quality = 2;
    if state
        .created_at
        .as_ref()
        .is_some_and(|created| timestamp < *created)
    {
        owner = state
            .inherited_thread_id
            .clone()
            .or(state.parent_thread_id.clone());
        quality = 1;
    }
    let mut metrics = last.clone();
    if info["last_usage_includes_reasoning"] == false {
        metrics["reasoningOutputTokens"] = Value::Null;
        state.gap_events += 1;
    }
    Some(UsageEvent {
        fingerprint: crate::digest(json!([state.turn_id, timestamp, total, last]).to_string()),
        thread_id: owner,
        owner_quality: quality,
        turn_id: state.turn_id.clone(),
        timestamp,
        model: state.model.clone(),
        metrics,
    })
}

#[derive(Clone)]
struct Source {
    thread_id: Option<String>,
    status: String,
    state: UsageState,
}
#[derive(Clone)]
struct UsageThread {
    title: String,
    parent: Option<String>,
    tokens: i64,
}
#[derive(Default)]
struct ThreadIndex {
    event_indices: Vec<usize>,
    // 首末记录按时间比较，不依赖数据库返回顺序，也不随查询日期改变。
    recorded_bounds: Option<(usize, usize)>,
    source_indices: Vec<usize>,
    present: bool,
    gaps: bool,
}
// 快照只保留查询所需字段。原时间文本用于首末记录，解析后的时刻用于按查看端时区分日。
struct SnapshotEvent {
    thread_id: Option<String>,
    timestamp: String,
    instant: DateTime<Utc>,
    model: Option<String>,
    metrics: MetricCounts,
}
struct Snapshot {
    generated: String,
    events: Vec<SnapshotEvent>,
    sources: Vec<Source>,
    threads: HashMap<String, UsageThread>,
    index_unavailable: bool,
    discovery_errors: u64,
    by_thread: HashMap<String, ThreadIndex>,
    coverage: Value,
    queries: Mutex<Vec<Arc<Aggregation>>>,
}
struct Aggregation {
    key: String,
    overview: Value,
    threads: Vec<Value>,
}
#[derive(Default)]
struct Status {
    snapshot: Option<Arc<Snapshot>>,
    refreshing: bool,
    last_scan: Option<Instant>,
    fatal: Option<String>,
    discovered: usize,
    processed: usize,
}
pub struct Usage {
    home: PathBuf,
    database: PathBuf,
    status: Mutex<Status>,
    closed: AtomicBool,
    done: tokio::sync::Notify,
}

#[derive(Clone)]
pub struct UsageQuery {
    pub period: String,
    pub time_zone: String,
    pub date: Option<String>,
    today: String,
    start: Option<String>,
    zone: chrono_tz::Tz,
}
impl UsageQuery {
    pub fn parse(period: &str, time_zone: &str, now: DateTime<Utc>) -> Result<Self> {
        if !["today", "7d", "30d", "all"].contains(&period) {
            return Err(BridgeError::invalid("时间范围无效。"));
        }
        let zone = time_zone
            .parse::<chrono_tz::Tz>()
            .map_err(|_| BridgeError::invalid("时区无效。"))?;
        let date = now.with_timezone(&zone).date_naive();
        let today = date.to_string();
        let start = (period != "all").then(|| {
            (date
                - Duration::days(match period {
                    "7d" => 6,
                    "30d" => 29,
                    _ => 0,
                }))
            .to_string()
        });
        Ok(Self {
            period: period.into(),
            time_zone: time_zone.into(),
            date: None,
            today,
            start,
            zone,
        })
    }
    pub fn on_day(mut self, date: Option<&str>) -> Result<Self> {
        if let Some(date) = date {
            let parsed = chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d")
                .map_err(|_| BridgeError::invalid("日期无效。"))?;
            if parsed.to_string() != date || !self.includes(date) {
                return Err(BridgeError::invalid("日期不在所选范围内。"));
            }
            self.date = Some(date.to_string());
        }
        Ok(self)
    }
    fn includes(&self, day: &str) -> bool {
        self.start.as_deref().is_none_or(|start| day >= start) && day <= self.today.as_str()
    }
}

fn meta(db: &Connection, key: &str) -> Result<Value> {
    let value: Option<String> = db
        .query_row("SELECT value FROM usage_meta WHERE key=?", [key], |r| {
            r.get(0)
        })
        .optional()?;
    Ok(value
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or(Value::Null))
}
fn save_meta(db: &Connection, key: &str, value: Value) -> Result<()> {
    db.execute(
        "INSERT OR REPLACE INTO usage_meta VALUES (?,?)",
        params![key, value.to_string()],
    )?;
    Ok(())
}
fn load_snapshot(db: &Connection) -> Result<Snapshot> {
    let mut statement = db.prepare("SELECT thread_id,timestamp,model,metrics FROM usage_events")?;
    let mut rows = statement.query([])?;
    let mut events = Vec::<SnapshotEvent>::new();
    let mut by_thread = HashMap::<String, ThreadIndex>::new();
    while let Some(row) = rows.next()? {
        let thread_id: Option<String> = row.get(0)?;
        let timestamp: String = row.get(1)?;
        let model = row.get(2)?;
        let instant = DateTime::parse_from_rfc3339(&timestamp)
            .map_err(|_| BridgeError::unavailable("用量索引中的日期无效。"))?
            .with_timezone(&Utc);
        let metrics: Value = serde_json::from_str(&row.get::<_, String>(3)?)?;
        if let Some(id) = &thread_id {
            let entry = by_thread.entry(id.clone()).or_default();
            let index = events.len();
            entry.event_indices.push(index);
            if let Some((first, last)) = &mut entry.recorded_bounds {
                if timestamp < events[*first].timestamp {
                    *first = index;
                } else if timestamp > events[*last].timestamp {
                    *last = index;
                }
            } else {
                entry.recorded_bounds = Some((index, index));
            }
        }
        events.push(SnapshotEvent {
            thread_id,
            timestamp,
            instant,
            model,
            metrics: FIELDS.map(|key| metrics[key].as_i64()),
        });
    }
    let mut statement = db.prepare("SELECT thread_id,status,state FROM usage_sources")?;
    let sources = statement
        .query_map([], |r| {
            Ok((
                r.get::<_, Option<String>>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })?
        .map(|r| {
            let (id, status, state) = r?;
            Ok(Source {
                thread_id: id,
                status,
                state: serde_json::from_str(&state)?,
            })
        })
        .collect::<Result<Vec<_>>>()?;
    for (index, source) in sources.iter().enumerate() {
        let Some(id) = &source.thread_id else {
            continue;
        };
        let entry = by_thread.entry(id.clone()).or_default();
        entry.source_indices.push(index);
        entry.present |= source.status == "ready";
        let state = &source.state;
        entry.gaps |= state.gap_events
            + state.unassigned_events
            + state.unsupported_records
            + state.malformed_lines
            > 0;
    }
    let mut statement =
        db.prepare("SELECT thread_id,title,parent_thread_id,tokens_used FROM usage_threads")?;
    let threads = statement
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                UsageThread {
                    title: r.get(1)?,
                    parent: r.get(2)?,
                    tokens: r.get::<_, Option<i64>>(3)?.unwrap_or(0),
                },
            ))
        })?
        .collect::<std::result::Result<HashMap<_, _>, _>>()?;
    let mut snapshot = Snapshot {
        generated: meta(db, "generatedAt")?
            .as_str()
            .map(str::to_string)
            .unwrap_or_else(|| Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)),
        events,
        sources,
        threads,
        index_unavailable: meta(db, "indexUnavailable")? == true,
        discovery_errors: meta(db, "discoveryErrors")?.as_u64().unwrap_or(0),
        by_thread,
        coverage: Value::Null,
        queries: Mutex::new(vec![]),
    };
    snapshot.coverage = coverage(Some(&snapshot), None, 0, 0);
    Ok(snapshot)
}
impl Usage {
    pub fn open(home: PathBuf, directory: PathBuf) -> Result<Arc<Self>> {
        fs::create_dir_all(&directory)?;
        let database = directory.join("usage.sqlite");
        let db = Connection::open(&database)?;
        db.execute_batch("PRAGMA journal_mode=WAL;
            CREATE TABLE IF NOT EXISTS usage_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS usage_threads(thread_id TEXT PRIMARY KEY,title TEXT NOT NULL,parent_thread_id TEXT,tokens_used INTEGER);
            CREATE TABLE IF NOT EXISTS usage_sources(path TEXT PRIMARY KEY,thread_id TEXT,expected_thread_id TEXT,identity TEXT,size INTEGER NOT NULL DEFAULT 0,mtime REAL NOT NULL DEFAULT 0,offset INTEGER NOT NULL DEFAULT 0,prefix_length INTEGER NOT NULL DEFAULT 0,prefix_hash TEXT,boundary_hash TEXT,state TEXT NOT NULL,status TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS usage_contributions(source TEXT NOT NULL,fingerprint TEXT NOT NULL,owner TEXT,quality INTEGER NOT NULL,event TEXT NOT NULL,PRIMARY KEY(source,fingerprint));
            CREATE INDEX IF NOT EXISTS usage_contribution_event ON usage_contributions(fingerprint);
            CREATE TABLE IF NOT EXISTS usage_events(fingerprint TEXT PRIMARY KEY,thread_id TEXT,timestamp TEXT NOT NULL,model TEXT,metrics TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS usage_event_thread ON usage_events(thread_id,timestamp);")?;
        if meta(&db, "parserVersion")? != 1 {
            db.execute_batch("DELETE FROM usage_sources;DELETE FROM usage_contributions;DELETE FROM usage_events;DELETE FROM usage_threads;DELETE FROM usage_meta;")?;
            save_meta(&db, "parserVersion", json!(1))?;
        }
        let snapshot = if meta(&db, "complete")? == true {
            Some(Arc::new(load_snapshot(&db)?))
        } else {
            None
        };
        let fatal = meta(&db, "fatalError")?.as_str().map(str::to_string);
        Ok(Arc::new(Self {
            home,
            database,
            status: Mutex::new(Status {
                snapshot,
                fatal,
                ..Default::default()
            }),
            closed: AtomicBool::new(false),
            done: tokio::sync::Notify::new(),
        }))
    }
    fn start_refresh(self: &Arc<Self>, force: bool) {
        let mut state = self.status.lock().unwrap();
        if state.refreshing
            || self.closed.load(Ordering::Acquire)
            || (!force
                && state
                    .last_scan
                    .is_some_and(|time| time.elapsed().as_secs_f64() < 5.0))
        {
            return;
        }
        state.refreshing = true;
        state.last_scan = Some(Instant::now());
        drop(state);
        let this = self.clone();
        tokio::task::spawn_blocking(move || {
            let result = this.scan();
            let mut state = this.status.lock().unwrap();
            match result {
                Ok((snapshot, fatal)) => {
                    state.snapshot = Some(snapshot);
                    state.fatal = fatal;
                }
                Err(error) => state.fatal = Some(error.message),
            }
            state.refreshing = false;
            drop(state);
            this.done.notify_waiters();
        });
    }
    pub async fn refresh(self: &Arc<Self>) -> Result<()> {
        self.start_refresh(true);
        loop {
            let notified = self.done.notified();
            if !self.status.lock().unwrap().refreshing {
                break;
            }
            notified.await;
        }
        self.status
            .lock()
            .unwrap()
            .fatal
            .clone()
            .map_or(Ok(()), |message| Err(BridgeError::unavailable(message)))
    }
    pub async fn close(&self) {
        self.closed.store(true, Ordering::Release);
        loop {
            let notified = self.done.notified();
            if !self.status.lock().unwrap().refreshing {
                break;
            }
            notified.await;
        }
    }
    fn scan(&self) -> Result<(Arc<Snapshot>, Option<String>)> {
        let mut db = Connection::open(&self.database)?;
        let complete = meta(&db, "complete")? == true;
        save_meta(&db, "complete", json!(false))?;
        let before = db.total_changes();
        let previous = self
            .status
            .lock()
            .unwrap()
            .snapshot
            .clone()
            .filter(|_| complete);
        let mut sources = HashMap::<String, Option<String>>::new();
        let mut index_unavailable = false;
        let mut discovery_errors = 0u64;
        let indexed = (|| -> Result<()> {
            let state = read_only(&self.home.join("state_5.sqlite"))?;
            let mut columns = state.prepare("PRAGMA table_info(threads)")?;
            let names = columns
                .query_map([], |r| r.get::<_, String>(1))?
                .collect::<std::result::Result<HashSet<_>, _>>()?;
            if !names.contains("id") || !names.contains("rollout_path") {
                return Err(BridgeError::unavailable("用量目录格式暂不支持。"));
            }
            let optional = [
                "name",
                "title",
                "source",
                "tokens_used",
                "attached_thread_parent_id",
            ]
            .iter()
            .map(|s| {
                if names.contains(*s) {
                    s.to_string()
                } else {
                    format!("NULL AS {s}")
                }
            })
            .collect::<Vec<_>>()
            .join(",");
            let mut rows =
                state.prepare(&format!("SELECT id,rollout_path,{optional} FROM threads"))?;
            let records = rows
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, Option<String>>(1)?,
                        r.get::<_, Option<String>>(2)?,
                        r.get::<_, Option<String>>(3)?,
                        r.get::<_, Option<String>>(4)?,
                        r.get::<_, Option<i64>>(5)?,
                        r.get::<_, Option<String>>(6)?,
                    ))
                })?
                .collect::<std::result::Result<Vec<_>, _>>()?;
            let transaction = db.transaction()?;
            for (id, path, name, title, source, tokens, parent) in records {
                let source = source.and_then(|s| serde_json::from_str::<Value>(&s).ok());
                let parent = parent.or_else(|| {
                    source
                        .as_ref()
                        .and_then(|s| s["subagent"]["thread_spawn"]["parent_thread_id"].as_str())
                        .map(str::to_string)
                });
                transaction.execute("INSERT INTO usage_threads VALUES (?,?,?,?) ON CONFLICT(thread_id) DO UPDATE SET title=excluded.title,parent_thread_id=excluded.parent_thread_id,tokens_used=excluded.tokens_used WHERE usage_threads.title IS NOT excluded.title OR usage_threads.parent_thread_id IS NOT excluded.parent_thread_id OR usage_threads.tokens_used IS NOT excluded.tokens_used",params![id,name.filter(|s|!s.is_empty()).or(title).unwrap_or_else(||"未命名对话".into()),parent,tokens])?;
                if let Some(path) = path.filter(|s| !s.is_empty()) {
                    sources.insert(normalized(Path::new(&path)), Some(id));
                }
            }
            transaction.commit()?;
            Ok(())
        })();
        if indexed.is_err() {
            index_unavailable = true;
        }
        for root in [
            self.home.join("sessions"),
            self.home.join("archived_sessions"),
        ] {
            if !root.exists() {
                continue;
            }
            for entry in walkdir::WalkDir::new(root) {
                match entry {
                    Ok(entry)
                        if entry.file_type().is_file()
                            && entry.path().extension().is_some_and(|e| e == "jsonl") =>
                    {
                        sources.entry(normalized(entry.path())).or_insert(None);
                    }
                    Err(_) => discovery_errors += 1,
                    _ => {}
                }
            }
        }
        {
            let mut statement = db.prepare("SELECT path,expected_thread_id FROM usage_sources")?;
            for row in statement.query_map([], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))
            })? {
                let (path, id) = row?;
                sources.entry(path).or_insert(id);
            }
        }
        {
            let mut state = self.status.lock().unwrap();
            state.discovered = sources.len();
            state.processed = 0;
        }
        for (path, expected) in &sources {
            if self.closed.load(Ordering::Acquire) {
                return Err(BridgeError::unavailable("用量索引已停止。"));
            }
            self.read_source(&mut db, Path::new(path), expected.as_deref())?;
            self.status.lock().unwrap().processed += 1;
        }
        if let Some(snapshot) = previous.filter(|snapshot| {
            db.total_changes() == before
                && snapshot.index_unavailable == index_unavailable
                && snapshot.discovery_errors == discovery_errors
        }) {
            save_meta(&db, "complete", json!(true))?;
            let fatal = meta(&db, "fatalError")?.as_str().map(str::to_string);
            return Ok((snapshot, fatal));
        }
        save_meta(&db, "indexUnavailable", json!(index_unavailable))?;
        save_meta(&db, "discoveryErrors", json!(discovery_errors))?;
        save_meta(
            &db,
            "generatedAt",
            json!(Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)),
        )?;
        let snapshot = load_snapshot(&db)?;
        let fatal = if !snapshot.events.iter().any(|e| e.thread_id.is_some())
            && !snapshot.sources.iter().any(|s| s.status == "ready")
            && (index_unavailable || !sources.is_empty())
        {
            Some(
                if snapshot.sources.iter().any(|s| s.status == "unsupported") {
                    "本机用量记录格式暂不支持，请检查 Codex 版本后重试。"
                } else {
                    "本机用量记录暂时无法读取，请检查电脑上的 Codex 后重试。"
                }
                .into(),
            )
        } else {
            None
        };
        save_meta(&db, "fatalError", json!(fatal))?;
        save_meta(&db, "complete", json!(true))?;
        Ok((Arc::new(snapshot), fatal))
    }
    fn read_source(&self, db: &mut Connection, path: &Path, expected: Option<&str>) -> Result<()> {
        struct Old {
            thread_id: Option<String>,
            identity: Option<String>,
            size: u64,
            mtime: f64,
            offset: u64,
            prefix_length: usize,
            prefix_hash: Option<String>,
            boundary_hash: Option<String>,
            state: String,
            status: String,
        }
        let key = path.to_string_lossy().to_string();
        let old=db.query_row("SELECT thread_id,identity,size,mtime,offset,prefix_length,prefix_hash,boundary_hash,state,status FROM usage_sources WHERE path=?",[&key],|r|Ok(Old{thread_id:r.get(0)?,identity:r.get(1)?,size:r.get(2)?,mtime:r.get(3)?,offset:r.get(4)?,prefix_length:r.get(5)?,prefix_hash:r.get(6)?,boundary_hash:r.get(7)?,state:r.get(8)?,status:r.get(9)?})).optional()?;
        let mut file = match fs::File::open(path) {
            Ok(file) => file,
            Err(error) => {
                let state = old
                    .as_ref()
                    .map(|o| o.state.clone())
                    .unwrap_or_else(|| serde_json::to_string(&UsageState::default()).unwrap());
                let status = if error.kind() == std::io::ErrorKind::NotFound {
                    "missing"
                } else {
                    "unreadable"
                };
                db.execute("INSERT INTO usage_sources(path,thread_id,expected_thread_id,state,status) VALUES (?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET status=excluded.status,expected_thread_id=COALESCE(excluded.expected_thread_id,usage_sources.expected_thread_id) WHERE usage_sources.status IS NOT excluded.status OR (excluded.expected_thread_id IS NOT NULL AND usage_sources.expected_thread_id IS NOT excluded.expected_thread_id)",params![key,old.as_ref().and_then(|o|o.thread_id.as_deref()).or(expected),expected,state,status])?;
                return Ok(());
            }
        };
        let stat = file.metadata()?;
        let modified = stat
            .modified()?
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs_f64()
            * 1000.0;
        let created = stat
            .created()
            .ok()
            .and_then(|time| time.duration_since(SystemTime::UNIX_EPOCH).ok())
            .map(|time| time.as_nanos())
            .unwrap_or(0);
        #[cfg(unix)]
        let file_id = {
            use std::os::unix::fs::MetadataExt;
            format!("{}:{}", stat.dev(), stat.ino())
        };
        #[cfg(windows)]
        let file_id = key.clone();
        let identity = format!("rust:{file_id}:{created}");
        if let Some(old) = &old {
            if stat.len() == old.size
                && modified == old.mtime
                && old.identity.as_deref() == Some(&identity)
                && expected.is_none_or(|e| Some(e) == old.thread_id.as_deref())
            {
                if old.status == "missing" || old.status == "unreadable" {
                    let state: UsageState = serde_json::from_str(&old.state)?;
                    db.execute(
                        "UPDATE usage_sources SET status=? WHERE path=?",
                        params![
                            if state.thread_id.is_none()
                                || (state.token_records > 0
                                    && state.token_records == state.unsupported_records)
                            {
                                "unsupported"
                            } else {
                                "ready"
                            },
                            key
                        ],
                    )?;
                }
                return Ok(());
            }
        }
        let mut append = old.as_ref().is_some_and(|old| {
            old.identity.as_deref() == Some(&identity)
                && stat.len() > old.size
                && old.offset <= stat.len()
        });
        if append {
            let old = old.as_ref().unwrap();
            let (prefix, boundary) = checkpoint(&mut file, old.offset, old.prefix_length)?;
            append = Some(prefix) == old.prefix_hash && Some(boundary) == old.boundary_hash;
        }
        let mut state = if append {
            serde_json::from_str(&old.as_ref().unwrap().state)?
        } else {
            UsageState::default()
        };
        let mut offset = if append {
            old.as_ref().unwrap().offset
        } else {
            0
        };
        file.seek(SeekFrom::Start(offset))?;
        let mut reader = BufReader::new(file);
        let mut bytes = vec![];
        let mut events = vec![];
        loop {
            bytes.clear();
            if reader.read_until(b'\n', &mut bytes)? == 0 {
                break;
            }
            if !bytes.ends_with(b"\n") {
                break;
            }
            offset += bytes.len() as u64;
            let line = String::from_utf8_lossy(&bytes);
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            if line.contains("\"session_meta\"")
                || line.contains("\"turn_context\"")
                || line.contains("\"token_count\"")
            {
                if let Some(event) = parse_usage_line(line, &mut state) {
                    events.push(event);
                }
            } else if !line.starts_with('{') || !line.ends_with('}') {
                state.malformed_lines += 1;
            }
        }
        let mut file = reader.into_inner();
        let prefix_length = offset.min(256) as usize;
        let (prefix_hash, boundary_hash) = checkpoint(&mut file, offset, prefix_length)?;
        let mismatch = expected.is_some()
            && state.thread_id.is_some()
            && expected != state.thread_id.as_deref();
        let status = if state.thread_id.is_none()
            || mismatch
            || (state.token_records > 0 && state.token_records == state.unsupported_records)
        {
            "unsupported"
        } else {
            "ready"
        };
        let mut fingerprints: HashSet<String> =
            events.iter().map(|e| e.fingerprint.clone()).collect();
        let transaction = db.transaction()?;
        if !append || mismatch {
            let mut statement = transaction
                .prepare("SELECT fingerprint FROM usage_contributions WHERE source=?")?;
            fingerprints.extend(
                statement
                    .query_map([&key], |r| r.get::<_, String>(0))?
                    .collect::<std::result::Result<Vec<_>, _>>()?,
            );
            drop(statement);
            transaction.execute("DELETE FROM usage_contributions WHERE source=?", [&key])?;
        }
        if !mismatch {
            for event in &events {
                transaction.execute(
                    "INSERT OR REPLACE INTO usage_contributions VALUES (?,?,?,?,?)",
                    params![
                        key,
                        event.fingerprint,
                        event.thread_id,
                        event.owner_quality,
                        serde_json::to_string(event)?
                    ],
                )?;
                if let Some(id) = &event.thread_id {
                    transaction.execute(
                        "INSERT OR IGNORE INTO usage_threads VALUES (?,'未命名对话',NULL,NULL)",
                        [id],
                    )?;
                }
            }
            if let Some(id) = &state.thread_id {
                transaction.execute(
                    "INSERT OR IGNORE INTO usage_threads VALUES (?,'未命名对话',?,NULL)",
                    params![id, state.parent_thread_id],
                )?;
            }
        }
        transaction.execute(
            "INSERT OR REPLACE INTO usage_sources VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
            params![
                key,
                if mismatch {
                    expected
                } else {
                    state.thread_id.as_deref().or(expected)
                },
                expected,
                identity,
                stat.len(),
                modified,
                offset,
                prefix_length,
                prefix_hash,
                boundary_hash,
                serde_json::to_string(&state)?,
                status
            ],
        )?;
        for fingerprint in fingerprints {
            reconcile(&transaction, &fingerprint)?;
        }
        transaction.commit()?;
        Ok(())
    }
    fn query_state(
        self: &Arc<Self>,
        query: &UsageQuery,
        thread: Option<&str>,
    ) -> Result<(Value, Option<Arc<Snapshot>>)> {
        if self.closed.load(Ordering::Acquire) {
            return Err(BridgeError::unavailable("用量服务已关闭。"));
        }
        self.start_refresh(false);
        let state = self.status.lock().unwrap();
        let snapshot = state.snapshot.clone();
        if let Some(error) = &state.fatal {
            return Err(BridgeError::unavailable(error));
        }
        if snapshot
            .as_ref()
            .is_some_and(|s| thread.is_some_and(|id| !s.threads.contains_key(id)))
        {
            return Err(BridgeError::new(404, "找不到这条对话的用量记录。"));
        }
        let (discovered, processed, refreshing) =
            (state.discovered, state.processed, state.refreshing);
        drop(state);
        let coverage = match (&snapshot, thread) {
            (Some(snapshot), None) => snapshot.coverage.clone(),
            _ => coverage(snapshot.as_deref(), thread, discovered, processed),
        };
        let partial = [
            "missingSources",
            "unreadableSources",
            "unsupportedSources",
            "unassignedEvents",
            "gapEvents",
            "unavailableThreads",
        ]
        .iter()
        .any(|key| coverage[*key].as_u64().unwrap_or(0) > 0)
            || coverage["indexUnavailable"] == true;
        Ok((
            json!({"status":if snapshot.is_none(){"indexing"}else if partial{"partial"}else{"ready"},"generatedAt":snapshot.as_ref().map(|s|s.generated.clone()).unwrap_or_else(||Utc::now().to_rfc3339_opts(SecondsFormat::Millis,true)),"period":query.period,"periodEnd":query.today,"timeZone":query.time_zone,"coverage":coverage,"refreshing":refreshing,"date":query.date}),
            snapshot,
        ))
    }
    pub fn overview(self: &Arc<Self>, query: &UsageQuery, thread: Option<&str>) -> Result<Value> {
        let (mut result, snapshot) = self.query_state(query, thread)?;
        result["scope"] = if let Some(id) = thread {
            json!({"kind":"thread","threadId":id,"title":snapshot.as_ref().and_then(|s|s.threads.get(id)).map(|t|t.title.as_str()).unwrap_or("对话用量")})
        } else {
            json!({"kind":"local"})
        };
        let Some(snapshot) = snapshot else {
            result["dataState"] = json!("indexing");
            for key in ["lifetime", "today", "selected"] {
                result[key] = Value::Null;
            }
            result["daily"] = json!([]);
            result["models"] = json!([]);
            result["topThreads"] = json!([]);
            return Ok(result);
        };
        let aggregate = snapshot.aggregate(query, thread);
        for (key, value) in aggregate.overview.as_object().unwrap() {
            result[key] = value.clone();
        }
        if result["dataState"] == "empty"
            && result["coverage"]["unavailableThreads"]
                .as_u64()
                .unwrap_or(0)
                > 0
        {
            result["dataState"] = json!("unavailable");
            for key in ["lifetime", "today", "selected"] {
                result[key] = Value::Null;
            }
        }
        Ok(result)
    }

    pub fn threads(
        self: &Arc<Self>,
        query: &UsageQuery,
        limit: usize,
        search: &str,
        cursor: Option<&str>,
    ) -> Result<Value> {
        if !(1..=100).contains(&limit) || search.encode_utf16().count() > 200 {
            return Err(BridgeError::invalid("每页条数或搜索内容无效。"));
        }
        let key = json!([
            query.period,
            query.time_zone,
            query.today,
            query.date,
            search
        ])
        .to_string();
        let after = cursor.map(decode_cursor).transpose()?;
        if after.as_ref().is_some_and(|c| {
            c["key"] != key
                || !c["threadId"].is_string()
                || c["tokens"].as_i64().is_none_or(|n| n < -1)
        }) {
            return Err(BridgeError::invalid("分页位置与筛选不一致，请重新加载。"));
        }
        let (mut result, snapshot) = self.query_state(query, None)?;
        let Some(snapshot) = snapshot else {
            result["items"] = json!([]);
            result["nextCursor"] = Value::Null;
            result["coverage"]["unavailableThreads"] = json!(0);
            return Ok(result);
        };
        let aggregate = snapshot.aggregate(query, None);
        let tokens = |item: &Value| item["metrics"]["totalTokens"].as_i64().unwrap_or(-1);
        // 聚合按用量降序、对话 ID 升序排列，游标所在行不必仍在当前快照中。
        let start = if let Some(after) = after {
            let count = after["tokens"].as_i64().unwrap();
            let id = after["threadId"].as_str().unwrap();
            aggregate.threads.partition_point(|item| {
                let total = tokens(item);
                total > count || (total == count && item["threadId"].as_str().unwrap() <= id)
            })
        } else {
            0
        };
        let mut items = Vec::with_capacity(limit + 1);
        if search.is_empty() {
            // 无筛选时复用快照中的缺失总数，只多取一行判断是否还有下一页。
            items.extend(aggregate.threads[start..].iter().take(limit + 1));
        } else {
            let search = search.to_lowercase();
            let mut unavailable = 0usize;
            for (index, item) in aggregate.threads.iter().enumerate() {
                let title = item["title"].as_str().unwrap_or("");
                if !title.to_lowercase().contains(&search) {
                    continue;
                }
                if item["status"] == "unavailable" {
                    unavailable += 1;
                }
                if index >= start && items.len() <= limit {
                    items.push(item);
                }
            }
            result["coverage"]["unavailableThreads"] = json!(unavailable);
        }
        let more = items.len() > limit;
        items.truncate(limit);
        result["nextCursor"] = json!(items.last().filter(|_| more).map(|last| encode_cursor(
            &json!({"key":key,"threadId":last["threadId"],"tokens":tokens(last)})
        )));
        result["items"] = json!(items);
        Ok(result)
    }
}
impl UsageThread {
    fn status(&self, index: Option<&ThreadIndex>) -> &'static str {
        // 有来源的对话也可能还没有用量事件。
        if index.is_some_and(|entry| !entry.event_indices.is_empty()) {
            "available"
        } else if self.tokens > 0 || index.is_none_or(|entry| !entry.present || entry.gaps) {
            "unavailable"
        } else {
            "empty"
        }
    }
}

impl Snapshot {
    fn recorded_range(&self, index: &ThreadIndex) -> Option<(&str, &str)> {
        let (first, last) = index.recorded_bounds?;
        Some((&self.events[first].timestamp, &self.events[last].timestamp))
    }

    fn aggregate(&self, query: &UsageQuery, thread: Option<&str>) -> Arc<Aggregation> {
        let key = json!([
            query.period,
            query.time_zone,
            query.today,
            query.date,
            thread
        ])
        .to_string();
        let mut cached = self.queries.lock().unwrap();
        if let Some(result) = cached.iter().find(|entry| entry.key == key) {
            return result.clone();
        }
        let mut lifetime = ZERO_METRICS;
        let mut today = ZERO_METRICS;
        let mut selected = ZERO_METRICS;
        let mut days = BTreeMap::new();
        let mut models = BTreeMap::new();
        let mut thread_metrics = HashMap::new();
        let mut figures = CostFigures::default();
        let mut model_figures: HashMap<Option<String>, CostFigures> = HashMap::new();
        let mut hours = [0i64; 24];
        let indices: Box<dyn Iterator<Item = usize> + '_> = match thread {
            Some(id) => Box::new(
                self.by_thread
                    .get(id)
                    .into_iter()
                    .flat_map(|entry| &entry.event_indices)
                    .copied(),
            ),
            None => Box::new(0..self.events.len()),
        };
        let mut count = 0;
        for index in indices {
            let event = &self.events[index];
            let Some(id) = &event.thread_id else { continue };
            count += 1;
            let day = event
                .instant
                .with_timezone(&query.zone)
                .date_naive()
                .to_string();
            let counts = &event.metrics;
            add_metrics(&mut lifetime, counts);
            if day == query.today {
                add_metrics(&mut today, counts);
            }
            if !query.includes(&day) {
                continue;
            }
            let selected_day = query.date.as_ref().is_none_or(|date| *date == day);
            add_metrics(days.entry(day).or_insert(ZERO_METRICS), counts);
            if !selected_day {
                continue;
            }
            add_metrics(&mut selected, counts);
            let priced = event_cost(event.model.as_deref(), counts);
            let tokens = counts[0].unwrap_or(0);
            figures.add(priced, tokens);
            model_figures
                .entry(event.model.clone())
                .or_default()
                .add(priced, tokens);
            hours[event
                .instant
                .with_timezone(&query.zone)
                .hour()
                .min(23) as usize] += tokens;
            add_metrics(
                models.entry(event.model.as_deref()).or_insert(ZERO_METRICS),
                counts,
            );
            if thread.is_none() {
                add_metrics(
                    thread_metrics.entry(id.as_str()).or_insert(ZERO_METRICS),
                    counts,
                );
            }
        }
        let mut models = models
            .into_iter()
            .map(|(model, counts)| {
                let extra = model_figures
                    .remove(&model.map(str::to_string))
                    .unwrap_or_default();
                json!({
                    "model": model,
                    "metrics": metrics_json(counts),
                    "figures": extra.json()
                })
            })
            .collect::<Vec<_>>();
        models.sort_by(|a, b| {
            b["metrics"]["totalTokens"]
                .as_i64()
                .cmp(&a["metrics"]["totalTokens"].as_i64())
                .then_with(|| a["model"].to_string().cmp(&b["model"].to_string()))
        });
        let mut threads = vec![];
        if thread.is_none() {
            for (id, entry) in &self.threads {
                let index = self.by_thread.get(id);
                let status = entry.status(index);
                let last_recorded = index
                    .and_then(|entry| self.recorded_range(entry))
                    .map(|(_, last)| last);
                let metrics = if status == "unavailable" {
                    Value::Null
                } else {
                    metrics_json(thread_metrics.remove(id.as_str()).unwrap_or(ZERO_METRICS))
                };
                threads.push(json!({
                    "threadId": id,
                    "title": entry.title,
                    "parentThreadId": entry.parent,
                    "metrics": metrics,
                    "status": status,
                    "lastRecordedAt": last_recorded
                }));
            }
            threads.sort_by(|a, b| {
                b["metrics"]["totalTokens"]
                    .as_i64()
                    .unwrap_or(-1)
                    .cmp(&a["metrics"]["totalTokens"].as_i64().unwrap_or(-1))
                    .then_with(|| a["threadId"].as_str().cmp(&b["threadId"].as_str()))
            });
        }
        let overview = json!({"dataState":if count == 0 {"empty"} else {"available"},
            "lifetime":metrics_json(lifetime),"today":metrics_json(today),"selected":metrics_json(selected),
            "daily":days.into_iter().map(|(date,counts)|json!({"date":date,"metrics":metrics_json(counts)})).collect::<Vec<_>>(),
            "models":models,"topThreads":threads.iter().filter(|entry|entry["metrics"]["totalTokens"].as_i64().is_some_and(|tokens|tokens>0)).take(3).collect::<Vec<_>>(),
            "figures":figures.json(),
            "pricing":{"estimated":true,"asOf":PRICES_AS_OF,"currency":"USD"},
            "hours":(0..24).map(|hour|json!({"hour":hour,"tokens":hours[hour]})).collect::<Vec<_>>()});
        let result = Arc::new(Aggregation {
            key,
            overview,
            threads,
        });
        // 仅保留最近四个范围，快照替换时整体失效；搜索和翻页共享同一份聚合。
        if cached.len() == 4 {
            cached.remove(0);
        }
        cached.push(result.clone());
        result
    }
}

fn checkpoint(file: &mut fs::File, offset: u64, prefix_length: usize) -> Result<(String, String)> {
    let mut prefix = vec![0; prefix_length];
    file.seek(SeekFrom::Start(0))?;
    file.read_exact(&mut prefix)?;
    let mut boundary = vec![0; offset.min(128) as usize];
    file.seek(SeekFrom::Start(offset - boundary.len() as u64))?;
    file.read_exact(&mut boundary)?;
    Ok((crate::digest(prefix), crate::digest(boundary)))
}
fn reconcile(db: &Connection, fingerprint: &str) -> Result<()> {
    let mut statement=db.prepare("SELECT owner,quality,event FROM usage_contributions WHERE fingerprint=? ORDER BY quality DESC")?;
    let rows = statement
        .query_map([fingerprint], |r| {
            Ok((
                r.get::<_, Option<String>>(0)?,
                r.get::<_, u8>(1)?,
                r.get::<_, String>(2)?,
            ))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    if rows.is_empty() {
        db.execute(
            "DELETE FROM usage_events WHERE fingerprint=?",
            [fingerprint],
        )?;
        return Ok(());
    }
    let quality = rows
        .iter()
        .find(|(owner, _, _)| owner.is_some())
        .map(|(_, quality, _)| *quality);
    let best = rows
        .iter()
        .filter(|(owner, q, _)| owner.is_some() && Some(*q) == quality)
        .collect::<Vec<_>>();
    let owners = best
        .iter()
        .filter_map(|(owner, _, _)| owner.as_deref())
        .collect::<HashSet<_>>();
    let event: UsageEvent = serde_json::from_str(&best.first().unwrap_or(&&rows[0]).2)?;
    let mut models = HashSet::new();
    for (_, _, text) in &best {
        let event: UsageEvent = serde_json::from_str(text)?;
        if let Some(model) = event.model {
            models.insert(model);
        }
    }
    let model = if models.len() > 1 {
        None
    } else {
        models.into_iter().next().or(event.model)
    };
    let owner = if owners.len() == 1 {
        owners.into_iter().next()
    } else {
        None
    };
    db.execute(
        "INSERT OR REPLACE INTO usage_events VALUES (?,?,?,?,?)",
        params![
            fingerprint,
            owner,
            event.timestamp,
            model,
            event.metrics.to_string()
        ],
    )?;
    Ok(())
}
fn coverage(
    snapshot: Option<&Snapshot>,
    thread: Option<&str>,
    discovered: usize,
    processed: usize,
) -> Value {
    let Some(snapshot) = snapshot else {
        return json!({"discoveredSources":discovered,"processedSources":processed,"missingSources":0,"unreadableSources":0,"unsupportedSources":0,"unassignedEvents":0,"gapEvents":0,"unavailableThreads":0,"indexUnavailable":false,"firstRecordedAt":null,"lastRecordedAt":null});
    };
    let (sources, first, last, unavailable) = if let Some(id) = thread {
        let index = snapshot.by_thread.get(id);
        let sources = index
            .into_iter()
            .flat_map(|entry| &entry.source_indices)
            .map(|i| &snapshot.sources[*i])
            .collect::<Vec<_>>();
        let (first, last) = index
            .and_then(|entry| snapshot.recorded_range(entry))
            .unzip();
        let missing = snapshot
            .threads
            .get(id)
            .is_some_and(|entry| entry.status(index) == "unavailable");
        (sources, first, last, usize::from(missing))
    } else {
        let sources = snapshot.sources.iter().collect::<Vec<_>>();
        let ranges = snapshot
            .by_thread
            .values()
            .filter_map(|entry| snapshot.recorded_range(entry));
        let first = ranges.clone().map(|(first, _)| first).min();
        let last = ranges.map(|(_, last)| last).max();
        let unavailable = snapshot
            .threads
            .iter()
            .filter(|(id, entry)| entry.status(snapshot.by_thread.get(*id)) == "unavailable")
            .count();
        (sources, first, last, unavailable)
    };
    let missing = sources
        .iter()
        .filter(|source| {
            source.status == "missing"
                && source
                    .thread_id
                    .as_ref()
                    .and_then(|id| snapshot.by_thread.get(id))
                    .is_none_or(|entry| !entry.present)
        })
        .count();
    json!({"discoveredSources":sources.len(),"processedSources":sources.len(),"missingSources":missing,"unreadableSources":sources.iter().filter(|s|s.status=="unreadable").count() as u64+snapshot.discovery_errors,
        "unsupportedSources":sources.iter().filter(|s|s.status=="unsupported").count(),"unassignedEvents":sources.iter().map(|s|s.state.unassigned_events).sum::<u64>()+if thread.is_some(){0}else{snapshot.events.iter().filter(|e|e.thread_id.is_none()).count() as u64},
        "gapEvents":sources.iter().map(|s|s.state.gap_events+s.state.malformed_lines+s.state.unsupported_records).sum::<u64>(),"unavailableThreads":unavailable,"indexUnavailable":snapshot.index_unavailable,"firstRecordedAt":first,"lastRecordedAt":last})
}
