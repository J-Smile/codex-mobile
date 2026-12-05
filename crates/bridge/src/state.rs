use crate::{BridgeError, Result};
use serde_json::{json, Value};

pub(crate) const WINDOW_ITEMS: usize = 40;
pub(crate) const WINDOW_BYTES: usize = 128 * 1024;

// 长正文通过原条目接口读取。版本绑定前缀，正常追加不会使在途全文失效。
pub(crate) fn defer_snapshot(snapshot: &mut Value, previous: Option<&Value>) {
    let old: std::collections::HashMap<_, _> = previous
        .into_iter()
        .flat_map(|view| view["turns"].as_array().into_iter().flatten())
        .flat_map(|turn| {
            turn["items"]
                .as_array()
                .into_iter()
                .flatten()
                .map(move |item| ((turn["id"].as_str(), item["id"].as_str()), item))
        })
        .collect();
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
                        text[prefix.len()..].to_owned(),
                    ))
                });
                let (version, length, tail) = retained.unwrap_or_else(|| {
                    (
                        format!("text:{}:{}", text.len(), crate::digest(text)),
                        text.encode_utf16().count(),
                        String::new(),
                    )
                });
                let preview = text.chars().take(2048).collect::<String>();
                item["text"] = json!(preview);
                item["deferredText"] = json!({"version":version,"length":length,"tail":tail});
                item["detailsAvailable"] = json!(true);
                item["detailVersion"] = json!(version);
            } else if item["type"] == "userMessage" && item["content"].to_string().len() > 16 * 1024
            {
                let version = format!("body:{}", crate::digest(item.to_string()));
                for part in item["content"].as_array_mut().into_iter().flatten() {
                    if let Some(text) = part["text"].as_str() {
                        part["text"] = json!(text.chars().take(2048).collect::<String>());
                    }
                }
                item["deferredBody"] = json!(true);
                item["detailsAvailable"] = json!(true);
                item["detailVersion"] = json!(version);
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
    if let Some(version) = version {
        if version.starts_with("text:") {
            let text = item["text"]
                .as_str()
                .and_then(|text| text_prefix(text, version))
                .ok_or_else(|| BridgeError::new(409, "正文已更正，正在读取最新版本。"))?
                .to_owned();
            item["text"] = json!(text);
        } else if let Some(digest) = version.strip_prefix("body:") {
            if crate::digest(summarize_item(&item).to_string()) != digest {
                return Err(BridgeError::new(409, "消息已更正，正在读取最新版本。"));
            }
        }
    }
    Ok(item)
}

// 订阅期间固定窗口起点；新增内容向后增长，不能在每次状态变化时裁掉用户正在读的条目。
pub(crate) fn window_snapshot(mut snapshot: Value, previous: Option<&Value>) -> Value {
    let Some(turns) = snapshot["turns"].as_array() else {
        return snapshot;
    };
    let retained = previous.and_then(|previous| {
        let first = previous["turns"].as_array()?.first()?;
        let turn = turns.iter().position(|turn| turn["id"] == first["id"])?;
        let item = match first["items"].as_array()?.first() {
            Some(item) => turns[turn]["items"]
                .as_array()?
                .iter()
                .position(|entry| entry["id"] == item["id"])?,
            None => 0,
        };
        Some((
            turn,
            item,
            previous["nextCursor"].clone(),
            first["itemsPartial"] == true,
        ))
    });
    let (start_turn, start_item, cursor, partial) = if let Some(start) = retained {
        start
    } else {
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
                let size = item.to_string().len();
                // 单个超大条目仍完整可读；软预算不能静默截断正文。
                if count == WINDOW_ITEMS || (bytes > 0 && bytes + size > WINDOW_BYTES) {
                    break 'window;
                }
                bytes += size;
                count += 1;
                start = (turn_index, item_index);
            }
        }
        let cursor = if start != (0, 0) {
            json!(crate::history::encode_cursor(
                &json!({"window":1,"threadId":snapshot["thread"]["id"],
                "turnId":turns[start.0]["id"],"itemId":turns[start.0]["items"][start.1]["id"]})
            ))
        } else {
            snapshot["nextCursor"].clone()
        };
        (start.0, start.1, cursor, start.1 > 0)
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

pub fn summarize_item(item: &Value) -> Value {
    // 官方原生创建和追加使用 delegation 条目承载输入，保留原文供消息渲染。
    if item["detailsAvailable"] == true || chat_creation_input(item).is_some() {
        return item.clone();
    }
    match item["type"].as_str().unwrap_or("") {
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
        "reasoning" => {
            json!({"id":item["id"],"type":"reasoning","summary":item.get("summary").cloned().unwrap_or(json!([]))})
        }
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
                                let lines: Vec<&str> = diff.lines().collect();
                                let kind = change["kind"]
                                    .as_str()
                                    .or_else(|| change["kind"]["type"].as_str())
                                    .unwrap_or("");
                                let unified = lines.iter().any(|line| line.starts_with("@@ "));
                                c["additions"] = json!(if !unified && kind == "add" {
                                    lines.len()
                                } else if !unified && kind == "delete" {
                                    0
                                } else {
                                    lines
                                        .iter()
                                        .filter(|line| {
                                            line.starts_with('+') && !line.starts_with("+++ ")
                                        })
                                        .count()
                                });
                                c["deletions"] = json!(if !unified && kind == "delete" {
                                    lines.len()
                                } else if !unified && kind == "add" {
                                    0
                                } else {
                                    lines
                                        .iter()
                                        .filter(|line| {
                                            line.starts_with('-') && !line.starts_with("--- ")
                                        })
                                        .count()
                                });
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
    }
}

pub fn summarize_snapshot(mut snapshot: Value) -> Value {
    if let Some(turns) = snapshot["turns"].as_array_mut() {
        for turn in turns {
            turn["items"] = Value::Array(
                turn["items"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|i| {
                        i["type"] != "reasoning"
                            || i["summary"].as_array().is_some_and(|s| !s.is_empty())
                    })
                    .map(summarize_item)
                    .collect(),
            );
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
    let mut old = previous.clone();
    let mut new = item.clone();
    old.as_object_mut()?.shift_remove("text");
    new.as_object_mut()?.shift_remove("text");
    (old == new).then(|| json!({"itemId":item["id"],"offset":offset,"text":&after[before.len()..]}))
}

#[cfg(test)]
mod window_tests {
    use super::*;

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
        assert_ne!(corrected["turns"][0]["items"][0]["detailVersion"], version);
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
        let initial = window_snapshot(source.clone(), None);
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
        let next = window_snapshot(source, Some(&initial));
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
        let page = window_snapshot(source, None);
        assert_eq!(page["turns"][0]["items"][0]["text"], body);
        assert_eq!(page["turns"][1]["id"], "new");
        assert_eq!(page["turns"].as_array().unwrap().len(), 2);
        assert!(page["nextCursor"].is_string());
    }
}
