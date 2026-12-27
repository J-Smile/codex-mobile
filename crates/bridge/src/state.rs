use crate::{BridgeError, Result};
use serde_json::{json, Value};
use std::io;

pub(crate) const WINDOW_ITEMS: usize = 40;
pub(crate) const WINDOW_BYTES: usize = 128 * 1024;

pub(crate) fn json_byte_len(value: &Value) -> usize {
    struct ByteCount(usize);

    impl io::Write for ByteCount {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            self.0 += buf.len();
            Ok(buf.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    let mut count = ByteCount(0);
    serde_json::to_writer(&mut count, value).unwrap();
    count.0
}

// 长正文通过原条目接口读取。版本绑定前缀，正常追加不会使在途全文失效。
pub(crate) fn defer_snapshot(snapshot: &mut Value, previous: Option<&Value>) {
    let old = std::cell::LazyCell::new(|| {
        previous
            .into_iter()
            .flat_map(|view| view["turns"].as_array().into_iter().flatten())
            .flat_map(|turn| {
                turn["items"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(move |item| ((turn["id"].as_str(), item["id"].as_str()), item))
            })
            .collect::<std::collections::HashMap<_, _>>()
    });
    for turn in snapshot["turns"].as_array_mut().into_iter().flatten() {
        let turn_id = turn["id"].as_str().unwrap_or_default().to_owned();
        for item in turn["items"].as_array_mut().into_iter().flatten() {
            if matches!(item["type"].as_str(), Some("agentMessage" | "plan")) {
                let Some(text) = item["text"].as_str().filter(|text| text.len() > 16 * 1024) else {
                    continue;
                };
                let previous = old
                    .get(&(Some(turn_id.as_str()), item["id"].as_str()))
                    .copied();
                let retained = previous.and_then(|old| {
                    let version = old["deferredText"]["version"].as_str()?;
                    let prefix = text_prefix(text, version)?;
                    if text.len() - prefix.len() > WINDOW_BYTES {
                        return None;
                    }
                    Some((
                        version.to_owned(),
                        prefix.encode_utf16().count(),
                        &text[prefix.len()..],
                    ))
                });
                let (version, length, tail) = retained.unwrap_or_else(|| {
                    (
                        format!("text:{}:{}", text.len(), crate::digest(text)),
                        text.encode_utf16().count(),
                        "",
                    )
                });
                let deferred_text = json!({"version":version,"length":length,"tail":tail});
                item["text"] = Value::String(text.chars().take(2048).collect());
                item["deferredText"] = deferred_text;
                item["detailsAvailable"] = json!(true);
                item["detailVersion"] = Value::String(version);
            } else if item["type"] == "userMessage" && json_byte_len(&item["content"]) > 16 * 1024 {
                let version = format!("body:{}", crate::digest(item.to_string()));
                for part in item["content"].as_array_mut().into_iter().flatten() {
                    if let Some(text) = part["text"].as_str() {
                        part["text"] = Value::String(text.chars().take(2048).collect());
                    }
                }
                item["deferredBody"] = json!(true);
                item["detailsAvailable"] = json!(true);
                item["detailVersion"] = Value::String(version);
            }
        }
    }
}

fn text_prefix<'a>(text: &'a str, version: &str) -> Option<&'a str> {
    let (length, digest) = version.strip_prefix("text:")?.split_once(':')?;
    let prefix = text.get(..length.parse().ok()?)?;
    (crate::digest(prefix) == digest).then_some(prefix)
}

pub(crate) fn item_at_version(mut item: Value, version: Option<&str>) -> Result<Value> {
    if !visible_item(&item) {
        return Err(BridgeError::new(404, "该输出还未保存，请稍后重试。"));
    }
    if item["type"] == "reasoning" {
        item = summarize_item(&item);
    }
    if let Some(version) = version {
        if version.starts_with("text:") {
            let prefix_len = item["text"]
                .as_str()
                .and_then(|text| text_prefix(text, version))
                .map(str::len)
                .ok_or_else(|| BridgeError::new(409, "正文已更正，正在读取最新版本。"))?;
            if let Some(Value::String(text)) = item.get_mut("text") {
                text.truncate(prefix_len);
            }
        } else if let Some(digest) = version.strip_prefix("body:") {
            if crate::digest(summarize_item(&item).to_string()) != digest {
                return Err(BridgeError::new(409, "消息已更正，正在读取最新版本。"));
            }
        }
    }
    Ok(item)
}

pub(crate) struct SavedPrefix {
    pub index: usize,
    pub items: Vec<Value>,
    pub partial: bool,
}

// 只有实际裁过的轮内起点需要固定。历史库探测到的同轮前缀也会标记
// itemsPartial，但此时实时源补回的前置摘要仍应进入窗口。
#[derive(Default)]
pub(crate) struct ItemWindow {
    clipped_turn: Option<String>,
    // 只记录补入历史的轮次与实时起点，正文复用上一帧。
    saved_starts: std::collections::HashMap<String, String>,
}

impl ItemWindow {
    pub(crate) fn live_start<'a>(&'a self, turn: &'a Value) -> Option<&'a str> {
        self.saved_starts
            .get(turn["id"].as_str()?)
            .map(String::as_str)
            .or_else(|| turn["items"][0]["id"].as_str())
    }

    pub(crate) fn snapshot(&mut self, mut snapshot: Value, previous: Option<&Value>) -> Value {
        let Some(turns) = snapshot.get_mut("turns").and_then(Value::as_array_mut) else {
            return snapshot;
        };
        let old = previous.and_then(|view| view["turns"].as_array());
        self.saved_starts.retain(|id, anchor| {
            let Some(turn) = turns.iter_mut().find(|turn| turn["id"] == id.as_str()) else {
                return false;
            };
            if turn["items"][0]["id"] != anchor.as_str() {
                return false;
            }
            let Some(old) =
                old.and_then(|turns| turns.iter().find(|turn| turn["id"] == id.as_str()))
            else {
                return false;
            };
            let saved = old["items"].as_array().unwrap();
            let Some(end) = saved.iter().position(|item| item["id"] == anchor.as_str()) else {
                return false;
            };
            let items = turn["items"].as_array_mut().unwrap();
            // 实时源可能把摘要追加到正文后，首项和条目数都没变。此时重新按实时顺序合并。
            let prefix: std::collections::HashSet<_> =
                saved[..end].iter().map(|item| &item["id"]).collect();
            if items.iter().any(|item| prefix.contains(&item["id"])) {
                return false;
            }
            items.splice(..0, saved[..end].iter().cloned());
            if old["itemsPartial"] == true {
                turn["itemsPartial"] = json!(true);
            }
            end > 0
        });
        let retained = previous.and_then(|previous| {
            let first = previous["turns"].as_array()?.first()?;
            let turn = turns.iter().position(|turn| turn["id"] == first["id"])?;
            let item = if self.clipped_turn.as_deref() == first["id"].as_str() {
                let anchor = first["items"].as_array()?.first()?;
                turns[turn]["items"]
                    .as_array()?
                    .iter()
                    .position(|entry| entry["id"] == anchor["id"])?
            } else {
                0
            };
            if first["items"][0]["id"] != turns[turn]["items"][item]["id"] {
                return Some((turn, item, Value::Null, false));
            }
            Some((
                turn,
                item,
                previous["nextCursor"].clone(),
                first["itemsPartial"] == true,
            ))
        });
        if let Some((turn, item, cursor, partial)) = retained {
            return Self::slice(snapshot, turn, item, cursor, partial);
        }
        self.clipped_turn = turns
            .first()
            .filter(|turn| turn["itemsPartial"] == true)
            .and_then(|turn| turn["id"].as_str())
            .map(str::to_owned);
        if snapshot.get("nextCursor").is_none() {
            snapshot["nextCursor"] = Value::Null;
        }
        self.latest(snapshot)
    }

    pub(crate) fn prepend_saved(
        &mut self,
        mut snapshot: Value,
        prefixes: Vec<SavedPrefix>,
        previous: Option<&Value>,
    ) -> Value {
        for mut prefix in prefixes {
            let turn = &mut snapshot["turns"][prefix.index];
            let anchor = self
                .saved_starts
                .entry(turn["id"].as_str().unwrap().to_owned())
                .or_insert_with(|| turn["items"][0]["id"].as_str().unwrap().to_owned());
            let items = turn["items"].as_array_mut().unwrap();
            let start = items
                .iter()
                .position(|item| item["id"] == anchor.as_str())
                .unwrap();
            // 实时内容优先，同一摘要后来出现在实时列表中也只展示一次。
            prefix
                .items
                .retain(|saved| !items[start..].iter().any(|live| live["id"] == saved["id"]));
            items.splice(..start, prefix.items);
            if prefix.partial {
                turn["itemsPartial"] = json!(true);
            } else {
                turn.as_object_mut().unwrap().shift_remove("itemsPartial");
            }
        }
        // 首帧计入补回的条目，持续输出时沿用已显示的起点。
        if previous.is_some_and(|view| view["turns"][0]["id"] == snapshot["turns"][0]["id"]) {
            snapshot
        } else {
            self.latest(snapshot)
        }
    }

    fn latest(&mut self, mut snapshot: Value) -> Value {
        let turns = snapshot["turns"].as_array().unwrap();
        let mut count = 0;
        let mut bytes = 0;
        let mut start = (0, 0);
        'window: for (turn_index, turn) in turns.iter().enumerate().rev() {
            let items = turn["items"].as_array().unwrap();
            if items.is_empty() {
                if count == WINDOW_ITEMS {
                    break;
                }
                count += 1;
                start = (turn_index, 0);
            }
            for (item_index, item) in items.iter().enumerate().rev() {
                if count == WINDOW_ITEMS || bytes >= WINDOW_BYTES {
                    break 'window;
                }
                let size = json_byte_len(item);
                // 单个超大条目仍完整可读；软预算不能静默截断正文。
                if bytes > 0 && bytes + size > WINDOW_BYTES {
                    break 'window;
                }
                bytes += size;
                count += 1;
                start = (turn_index, item_index);
            }
        }
        snapshot["itemWindow"] = json!(true);
        if start == (0, 0) {
            return snapshot;
        }
        let partial = start.1 > 0 || snapshot["turns"][start.0]["itemsPartial"] == true;
        self.clipped_turn = partial.then(|| {
            snapshot["turns"][start.0]["id"]
                .as_str()
                .unwrap()
                .to_owned()
        });
        Self::slice(snapshot, start.0, start.1, Value::Null, partial)
    }

    fn slice(
        mut snapshot: Value,
        start_turn: usize,
        start_item: usize,
        cursor: Value,
        partial: bool,
    ) -> Value {
        let turns = snapshot["turns"].as_array().unwrap();
        let cursor = if cursor.is_null() && (start_turn, start_item) != (0, 0) {
            json!(crate::history::encode_cursor(&json!({
                "window":1, "threadId":snapshot["thread"]["id"],
                "turnId":turns[start_turn]["id"], "itemId":turns[start_turn]["items"][start_item]["id"]
            })))
        } else {
            cursor
        };
        if let Some(turns) = snapshot["turns"].as_array_mut() {
            turns.drain(..start_turn);
            if let Some(first) = turns.first_mut() {
                first["items"].as_array_mut().unwrap().drain(..start_item);
                if partial {
                    first["itemsPartial"] = json!(true);
                }
            }
        }
        snapshot["nextCursor"] = cursor;
        snapshot["itemWindow"] = json!(true);
        snapshot
    }
}

pub fn select(value: &Value, keys: &[&str]) -> Value {
    Value::Object(
        keys.iter()
            .filter_map(|key| value.get(*key).map(|v| ((*key).into(), v.clone())))
            .collect(),
    )
}

pub fn permissions(mode: &str) -> Result<Value> {
    let (profile, policy) = match mode {
        "read-only" => (":read-only", "on-request"),
        "workspace-write" => (":workspace", "on-request"),
        "full-access" => (":danger-full-access", "never"),
        _ => return Err(BridgeError::invalid("请选择有效的访问权限。")),
    };
    Ok(json!({"permissions":profile,"approvalPolicy":policy,"approvalsReviewer":"user"}))
}

pub fn read_permissions(settings: &Value) -> Value {
    let profile = settings
        .get("permissions")
        .unwrap_or(&settings["activePermissionProfile"]["id"]);
    let matching = match profile.as_str() {
        Some(":read-only") => Some(("read-only", "readOnly", "on-request")),
        Some(":workspace") => Some(("workspace-write", "workspaceWrite", "on-request")),
        Some(":danger-full-access") => Some(("full-access", "dangerFullAccess", "never")),
        _ => None,
    };
    let sandbox = matching
        .map(|(_, s, _)| Value::String(s.into()))
        .unwrap_or_else(|| settings["sandboxPolicy"]["type"].clone());
    let entry = matching.or_else(|| {
        if profile.is_null() {
            match sandbox.as_str() {
                Some("readOnly") => Some(("read-only", "readOnly", "on-request")),
                Some("workspaceWrite") => Some(("workspace-write", "workspaceWrite", "on-request")),
                Some("dangerFullAccess") => Some(("full-access", "dangerFullAccess", "never")),
                _ => None,
            }
        } else {
            None
        }
    });
    let reviewer = &settings["approvalsReviewer"];
    let policy = &settings["approvalPolicy"];
    let mode = entry
        .filter(|(_, _, p)| {
            (reviewer.is_null() || reviewer == "user") && (policy.is_null() || policy == *p)
        })
        .map(|(m, _, _)| m)
        .unwrap_or("custom");
    let mut result = json!({"mode":mode,"profile":profile});
    if !sandbox.is_null() {
        result["sandboxType"] = sandbox;
    }
    result
}

pub fn chat_creation_input(item: &Value) -> Option<std::borrow::Cow<'_, str>> {
    if item["type"] != "functionCallOutput"
        || (item["name"] != "create_thread" && item["name"] != "send_message_to_thread")
        || item["namespace"] != "codex_app"
    {
        return None;
    }
    let delegation = item["output"]
        .as_str()?
        .trim()
        .strip_prefix("<codex_delegation>")?
        .strip_suffix("</codex_delegation>")?
        .trim();
    let (source, request) = delegation
        .strip_prefix("<source_thread_id>")?
        .split_once("</source_thread_id>")?;
    if source.trim().is_empty() || source.contains(['<', '>']) {
        return None;
    }
    let input = request
        .trim()
        .strip_prefix("<input>")?
        .strip_suffix("</input>")?;
    if input.trim().is_empty() {
        return None;
    }
    // 官方 delegation 按 XML 转义输入；只解码一层，保留用户原有实体文本。
    Some(if input.contains('&') {
        std::borrow::Cow::Owned(
            input
                .replace("&lt;", "<")
                .replace("&gt;", ">")
                .replace("&quot;", "\"")
                .replace("&apos;", "'")
                .replace("&amp;", "&"),
        )
    } else {
        std::borrow::Cow::Borrowed(input)
    })
}

pub(crate) fn visible_item(item: &Value) -> bool {
    item["type"] != "reasoning" || item["summary"].as_array().is_some_and(|s| !s.is_empty())
}

pub fn summarize_item(item: &Value) -> Value {
    replacement_summary(item).unwrap_or_else(|| item.clone())
}

// 无需替换的条目留在原快照中，只有借用方需要复制原值。
fn replacement_summary(item: &Value) -> Option<Value> {
    // 推理只公开摘要，详情标记也不能绕过过滤。
    if item["type"] == "reasoning" {
        return Some(json!({
            "id": item["id"],
            "type": "reasoning",
            "summary": item.get("summary").unwrap_or(&json!([])),
        }));
    }
    // 官方原生创建和追加使用 delegation 条目承载输入，保留原文供消息渲染。
    if item["detailsAvailable"] == true || chat_creation_input(item).is_some() {
        return None;
    }
    Some(match item["type"].as_str().unwrap_or("") {
        "userMessage" | "agentMessage" | "plan" => select(
            item,
            &[
                "id",
                "type",
                "text",
                "phase",
                "content",
                "clientId",
                "pending",
                "questions",
                "contentSource",
            ],
        ),
        _ => {
            let mut result = select(
                item,
                &[
                    "id",
                    "type",
                    "status",
                    "tool",
                    "server",
                    "name",
                    "path",
                    "exitCode",
                    "durationMs",
                    "startedAtMs",
                    "completedAtMs",
                    "kind",
                    "agentThreadId",
                    "agentPath",
                    "model",
                    "reasoningEffort",
                    "receiverThreadIds",
                ],
            );
            if let Some(command) = item["command"].as_str() {
                result["command"] = json!(command.chars().take(1200).collect::<String>());
            }
            if let Some(actions) = item["commandActions"].as_array() {
                result["commandActions"] = Value::Array(
                    actions
                        .iter()
                        .map(|action| {
                            let mut a = action.clone();
                            if let Some(command) = action["command"].as_str() {
                                a["command"] = json!(command.chars().take(300).collect::<String>());
                            }
                            a
                        })
                        .collect(),
                );
            }
            if !item["arguments"]["title"].is_null() {
                result["arguments"] = json!({"title":item["arguments"]["title"]});
            }
            if let Some(changes) = item["changes"].as_array() {
                result["changes"] = Value::Array(
                    changes
                        .iter()
                        .map(|change| {
                            let mut c = select(change, &["path", "kind"]);
                            if let Some(diff) = change["diff"]
                                .as_str()
                                .or_else(|| change["diff"]["text"].as_str())
                            {
                                let kind = change["kind"]
                                    .as_str()
                                    .or_else(|| change["kind"]["type"].as_str())
                                    .unwrap_or("");
                                let mut line_count = 0usize;
                                let mut additions = 0;
                                let mut deletions = 0;
                                let mut unified = false;
                                // 分块头可能在文件头之后，读完再决定是否按整文件计数。
                                for line in diff.lines() {
                                    line_count += 1;
                                    if line.starts_with("@@ ") {
                                        unified = true;
                                    } else if line.starts_with('+') && !line.starts_with("+++ ") {
                                        additions += 1;
                                    } else if line.starts_with('-') && !line.starts_with("--- ") {
                                        deletions += 1;
                                    }
                                }
                                let (additions, deletions) = match (unified, kind) {
                                    (false, "add") => (line_count, 0),
                                    (false, "delete") => (0, line_count),
                                    _ => (additions, deletions),
                                };
                                c["additions"] = json!(additions);
                                c["deletions"] = json!(deletions);
                            }
                            c
                        })
                        .collect(),
                );
            }
            result["detailsAvailable"] = json!(true);
            result["detailVersion"] = item
                .get("detailVersion")
                .cloned()
                .unwrap_or_else(|| json!(&crate::digest(item.to_string())[..16]));
            result
        }
    })
}

pub fn summarize_snapshot(mut snapshot: Value) -> Value {
    if let Some(turns) = snapshot["turns"].as_array_mut() {
        for turn in turns {
            let Some(items) = turn["items"].as_array_mut() else {
                turn["items"] = json!([]);
                continue;
            };
            items.retain_mut(|item| {
                if !visible_item(item) {
                    return false;
                }
                if let Some(summary) = replacement_summary(item) {
                    *item = summary;
                }
                true
            });
        }
    }
    snapshot
}

pub fn text_append(previous: &Value, item: &Value, min_offset: usize) -> Option<Value> {
    if item["type"] != "agentMessage" {
        return None;
    }
    if let Some(version) = previous["deferredText"]["version"].as_str() {
        if item["deferredText"]["version"] != version {
            return None;
        }
        let before = previous["deferredText"]["tail"].as_str()?;
        let after = item["deferredText"]["tail"].as_str()?;
        let offset =
            previous["deferredText"]["length"].as_u64()? as usize + before.encode_utf16().count();
        return (offset >= min_offset)
            .then(|| after.strip_prefix(before))
            .flatten()
            .filter(|text| !text.is_empty())
            .map(|text| json!({"itemId":item["id"],"offset":offset,"text":text}));
    }
    let before = previous["text"].as_str()?;
    let after = item["text"].as_str()?;
    let offset = before.encode_utf16().count();
    if offset < min_offset || after.len() <= before.len() || !after.starts_with(before) {
        return None;
    }
    let old = previous.as_object()?;
    let new = item.as_object()?;
    let same_fields = old.len() == new.len()
        && old
            .iter()
            .all(|(key, value)| key == "text" || new.get(key) == Some(value));
    same_fields.then(|| json!({"itemId":item["id"],"offset":offset,"text":&after[before.len()..]}))
}

#[cfg(test)]
mod window_tests {
    use super::*;

    #[test]
    fn user_message_defers_only_above_the_encoded_content_limit() {
        let text = "中文🙂\"\\\n\t\u{0001}";
        let mut content = json!([{"type":"text","text":text}]);
        let padding = 16 * 1024 - content.to_string().len();
        for extra in 0..=1 {
            content[0]["text"] = json!(format!("{text}{}", "x".repeat(padding + extra)));
            assert_eq!(json_byte_len(&content), content.to_string().len());
            let item = json!({"id":"user","type":"userMessage","content":content});
            let mut page = json!({"turns":[{"id":"turn","items":[item]}]});
            defer_snapshot(&mut page, None);
            let message = &page["turns"][0]["items"][0];
            assert_eq!(message["deferredBody"] == true, extra == 1);
        }
    }

    #[test]
    fn item_window_counts_escaped_json_and_utf8_at_the_byte_limit() {
        let older = json!({"id":"older","type":"agentMessage","text":"旧🙂\n\"\\"});
        let mut latest = json!({"id":"latest","type":"agentMessage","text":""});
        let padding = WINDOW_BYTES - older.to_string().len() - latest.to_string().len();
        for extra in 0..=1 {
            latest["text"] = json!("x".repeat(padding + extra));
            let source =
                json!({"thread":{"id":"chat"},"turns":[{"id":"turn","items":[older,latest]}]});
            let page = ItemWindow::default().snapshot(source, None);
            let items = page["turns"][0]["items"].as_array().unwrap();
            assert_eq!(items.len(), 2 - extra);
            assert_eq!(items.last().unwrap()["id"], "latest");
            assert_eq!(page["nextCursor"].is_string(), extra == 1);
        }
    }

    #[test]
    fn text_append_ignores_field_order_but_distinguishes_missing_and_null() {
        let mut previous =
            json!({"id":"answer","type":"agentMessage","text":"中🙂","phase":"commentary"});
        let mut item =
            json!({"phase":"commentary","text":"中🙂追加","type":"agentMessage","id":"answer"});
        assert_eq!(
            text_append(&previous, &item, 3),
            Some(json!({"itemId":"answer","offset":3,"text":"追加"}))
        );
        item["source"] = Value::Null;
        assert!(text_append(&previous, &item, 0).is_none());
        previous["other"] = Value::Null;
        assert!(text_append(&previous, &item, 0).is_none());
    }

    #[test]
    fn deferred_megabyte_body_keeps_appends_and_rejects_corrected_versions() {
        let text = "中文🙂é".repeat(100_000);
        let item = json!({"id":"answer","type":"agentMessage","text":text});
        let mut snapshot = json!({"turns":[{"id":"turn","items":[item]}]});
        defer_snapshot(&mut snapshot, None);
        let summary = &snapshot["turns"][0]["items"][0];
        assert!(summary.to_string().len() < 16 * 1024);
        let version = summary["detailVersion"].as_str().unwrap();
        let mut current = item.clone();
        current["text"] = json!(format!("{text}追加👩🏽‍💻"));
        let detail = item_at_version(current.clone(), Some(version)).unwrap();
        assert_eq!(detail["text"], text);
        let mut next = json!({"turns":[{"id":"turn","items":[current]}]});
        defer_snapshot(&mut next, Some(&snapshot));
        let updated = &next["turns"][0]["items"][0];
        assert_eq!(updated["detailVersion"], version);
        assert_eq!(updated["deferredText"]["tail"], "追加👩🏽‍💻");
        assert_eq!(
            text_append(summary, updated, 0).unwrap()["offset"],
            text.encode_utf16().count()
        );
        current["text"] = json!(format!("更正{text}"));
        assert_eq!(
            item_at_version(current.clone(), Some(version))
                .unwrap_err()
                .status,
            409
        );
        let mut corrected = json!({"turns":[{"id":"turn","items":[current]}]});
        defer_snapshot(&mut corrected, Some(&next));
        let corrected_item = &corrected["turns"][0]["items"][0];
        assert_ne!(corrected_item["detailVersion"], version);
        assert!(text_append(updated, corrected_item, 0).is_none());
    }

    #[test]
    fn deferred_text_reuses_the_last_matching_item_in_each_turn() {
        let answer = "答🙂".repeat(2400);
        let plan = "计划".repeat(3000);
        let mut previous = json!({"turns":[
            {"id":"a","items":[
                {"id":"same","type":"agentMessage","text":plan},
                {"id":"same","type":"agentMessage","text":answer}
            ]},
            {"id":"b","items":[{"id":"same","type":"plan","text":plan}]}
        ]});
        defer_snapshot(&mut previous, None);
        let mut next = json!({"turns":[
            {"id":"a","items":[
                {"id":"short","type":"agentMessage","text":"x".repeat(16 * 1024)},
                {"id":"same","type":"agentMessage","text":format!("{answer}追加")}
            ]},
            {"id":"b","items":[{"id":"same","type":"plan","text":format!("{plan}🙂")}]}
        ]});
        defer_snapshot(&mut next, Some(&previous));
        let turns = &next["turns"];
        assert!(turns[0]["items"][0].get("deferredText").is_none());
        assert_eq!(turns[0]["items"][1]["deferredText"]["tail"], "追加");
        assert_eq!(turns[1]["items"][0]["deferredText"]["tail"], "🙂");
    }

    #[test]
    fn deferred_user_message_retains_attachment_and_full_text_endpoint() {
        let item = json!({"id":"user","type":"userMessage","content":[{"type":"text","text":"原文".repeat(10000)},{"type":"localImage","path":"/fixture/image.png"}]});
        let mut page = json!({"turns":[{"id":"turn","items":[summarize_item(&item)]}]});
        defer_snapshot(&mut page, None);
        let short = &page["turns"][0]["items"][0];
        assert_eq!(short["content"][1], item["content"][1]);
        assert_eq!(
            item_at_version(item.clone(), short["detailVersion"].as_str()).unwrap(),
            item
        );
    }

    #[test]
    fn item_window_keeps_latest_items_and_preserves_its_start_during_updates() {
        let items: Vec<_> = (0..7000)
            .map(
                |index| json!({"id":format!("item-{index}"),"type":"agentMessage","text":"正文🙂"}),
            )
            .collect();
        let mut source = json!({"thread":{"id":"chat"},"turns":[{"id":"turn","status":"inProgress","items":items}],"nextCursor":"older-turns"});
        let mut window = ItemWindow::default();
        let initial = window.snapshot(source.clone(), None);
        assert_eq!(initial["turns"][0]["items"].as_array().unwrap().len(), 40);
        assert_eq!(initial["turns"][0]["items"][0]["id"], "item-6960");
        assert_eq!(initial["turns"][0]["itemsPartial"], true);
        let cursor =
            crate::history::decode_cursor(initial["nextCursor"].as_str().unwrap()).unwrap();
        assert_eq!(cursor["itemId"], "item-6960");
        source["turns"][0]["items"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id":"latest","type":"agentMessage","text":"继续"}));
        source["turns"][0]["status"] = json!("completed");
        let next = window.snapshot(source, Some(&initial));
        assert_eq!(next["turns"][0]["items"].as_array().unwrap().len(), 41);
        assert_eq!(next["turns"][0]["items"][0]["id"], "item-6960");
        assert_eq!(next["turns"][0]["status"], "completed");
        assert_eq!(next["nextCursor"], initial["nextCursor"]);
    }

    #[test]
    fn item_window_budget_preserves_empty_turns_and_never_truncates_one_large_message() {
        let body = "🙂".repeat(256 * 1024);
        let source = json!({"thread":{"id":"chat"},"turns":[
            {"id":"old","items":[{"id":"old","type":"agentMessage","text":"旧消息"}]},
            {"id":"large","items":[{"id":"large","type":"agentMessage","text":body}]},
            {"id":"new","status":"inProgress","items":[]}
        ]});
        let page = ItemWindow::default().snapshot(source, None);
        assert_eq!(page["turns"][0]["items"][0]["text"], body);
        assert_eq!(page["turns"][1]["id"], "new");
        assert_eq!(page["turns"].as_array().unwrap().len(), 2);
        assert!(page["nextCursor"].is_string());
    }

    #[test]
    fn file_change_counts_follow_hunks_even_for_added_and_deleted_files() {
        let patch = "--- a/x\r\n+++ b/x\r\n@@ -1 +1,2 @@\r\n---旧\r\n+++新\r\n+末行";
        for (kind, diff, additions, deletions) in [
            ("add", "-正文\r\n\r\n末行", 3, 0),
            ("delete", "+正文\r\n@@说明\r\n", 0, 2),
            ("add", patch, 2, 1),
            ("delete", patch, 2, 1),
            ("update", "-旧\n+新", 1, 1),
            ("add", "", 0, 0),
        ] {
            let item = json!({"type":"fileChange","changes":[{"kind":kind,"diff":{"text":diff}}]});
            let summary = summarize_item(&item);
            let change = &summary["changes"][0];
            assert_eq!(change["additions"], additions, "{kind} {diff:?}");
            assert_eq!(change["deletions"], deletions, "{kind} {diff:?}");
        }
    }
}
