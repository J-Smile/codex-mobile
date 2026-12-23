use super::{Channel, Channels};
use crate::{BridgeError, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};
use uuid::Uuid;

#[derive(Serialize, Deserialize)]
pub(super) struct ApiKey {
    pub name: String,
    pub value: String,
}

pub(super) fn valid_api_key(value: &str) -> bool {
    !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_graphic())
}

// 对话选择只含编号。未指定 Key 时，首次分配的结果另存于绑定表。
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Destination {
    pub channel_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel_key_id: Option<String>,
}

impl Destination {
    pub(crate) fn automatic(channel: &str) -> Self {
        Self {
            channel_id: channel.to_owned(),
            channel_key_id: None,
        }
    }

    pub(crate) fn selected(input: &Value) -> Result<Option<Self>> {
        Self::parse(input.get("channelId"), input.get("channelKeyId"))
    }

    pub(super) fn require_automatic(&self) -> Result<()> {
        if self.channel_key_id.is_some() {
            return Err(BridgeError::invalid(
                "密钥由渠道统一分配，请刷新后重新确认渠道。",
            ));
        }
        Ok(())
    }

    pub(crate) fn expected(input: &Value) -> Result<Option<Self>> {
        Self::parse(
            input.get("expectedChannelId"),
            input.get("expectedChannelKeyId"),
        )
    }

    fn parse(channel: Option<&Value>, key: Option<&Value>) -> Result<Option<Self>> {
        let id = |value: &Value| {
            value
                .as_str()
                .filter(|id| Uuid::parse_str(id).is_ok())
                .map(str::to_owned)
                .ok_or_else(|| BridgeError::invalid("渠道或 Key 编号无效。"))
        };
        if channel.is_none_or(Value::is_null) && key.is_none() {
            return Ok(None);
        }
        Ok(Some(Self {
            channel_id: id(channel.unwrap_or(&Value::Null))?,
            channel_key_id: key.map(id).transpose()?,
        }))
    }
}

impl Channel {
    pub(super) fn edited(
        original: Option<&Self>,
        change: &Value,
        name: &str,
        base: &str,
        bound_keys: &BTreeMap<String, i64>,
    ) -> Result<Self> {
        let stale = || BridgeError::new(409, "Key 列表已变化，请重新打开渠道。");
        let mut channel = Self {
            name: name.to_owned(),
            base: base.to_owned(),
            round_robin: change["roundRobin"] == true,
            ..Self::default()
        };
        // 兼容原单 Key 的保存入口。多 Key 编辑必须显式标明保留和移除的条目。
        let single;
        let rows = match change.get("keys") {
            Some(value) => value.as_array().ok_or_else(stale)?.as_slice(),
            None => {
                let first = original.and_then(|c| c.keys.first());
                single = [
                    json!({"id":first.map(|(id,_)|id), "name":first.map_or("Key 1", |(_,key)| &key.name),
                    "key":change["key"],"default":true}),
                ];
                &single
            }
        };
        let mut seen = HashSet::new();
        let mut names = HashSet::new();
        for row in rows {
            let id = row["id"].as_str().unwrap_or_default();
            let pending = original.is_some_and(|channel| channel.pending_keys.contains_key(id));
            let old = if id.is_empty() {
                None
            } else {
                if !seen.insert(id) {
                    return Err(stale());
                }
                let old = original.and_then(|c| c.keys.get(id));
                if old.is_none() && !pending {
                    return Err(stale());
                }
                old
            };
            if row["remove"] == true {
                if bound_keys.contains_key(id) {
                    return Err(BridgeError::new(
                        409,
                        "仍有对话使用此 Key，请先将关联对话切换到其他渠道。",
                    ));
                }
                continue;
            }
            let label = row["name"].as_str().unwrap_or_default().trim();
            if label.is_empty() || label.chars().count() > 40 || !names.insert(label) {
                return Err(BridgeError::invalid(
                    "Key 名称须为 1 到 40 个字符，且不能重复。",
                ));
            }
            let mut value = row["key"].as_str().unwrap_or_default().trim();
            if pending && value.is_empty() && row["default"] != true {
                channel.pending_keys.insert(id.to_owned(), label.to_owned());
                continue;
            }
            if value.is_empty() {
                value = old
                    .filter(|_| original.is_some_and(|c| c.base == base))
                    .ok_or_else(|| BridgeError::invalid("新增 Key 或修改地址时请填写 API Key。"))?
                    .value
                    .as_str();
            }
            if !valid_api_key(value) {
                return Err(BridgeError::invalid("请检查 API Key。"));
            }
            let id = if id.is_empty() {
                Uuid::new_v4().to_string()
            } else {
                id.to_owned()
            };
            if row["default"] == true {
                if !channel.default_key.is_empty() {
                    return Err(BridgeError::invalid("只能指定一把默认 Key。"));
                }
                channel.default_key = id.clone();
            }
            channel.keys.insert(
                id,
                ApiKey {
                    name: label.to_owned(),
                    value: value.to_owned(),
                },
            );
        }
        if original.is_some_and(|c| seen.len() != c.keys.len() + c.pending_keys.len()) {
            return Err(stale());
        }
        if channel.default_key.is_empty() {
            return Err(BridgeError::invalid("请保留一把默认 Key。"));
        }
        Ok(channel)
    }

    pub(super) fn key(&self, id: &str) -> Result<&ApiKey> {
        self.keys
            .get(id)
            .ok_or_else(|| BridgeError::new(409, "原 Key 不可用，请在「设置 → 渠道」检查。"))
    }

    pub(super) fn assign(&self, db: &Connection, channel: &str) -> Result<String> {
        if !self.round_robin || self.keys.len() < 2 {
            self.key(&self.default_key)?;
            return Ok(self.default_key.clone());
        }
        let last: Option<String> = db
            .query_row(
                "SELECT last_key FROM key_cursor WHERE channel=?",
                [channel],
                |row| row.get(0),
            )
            .optional()?;
        let next = last
            .and_then(|id| self.keys.get_index_of(&id))
            .map_or(0, |index| (index + 1) % self.keys.len());
        let (key, _) = self.keys.get_index(next).unwrap();
        db.execute("INSERT INTO key_cursor(channel,last_key) VALUES(?,?) ON CONFLICT(channel) DO UPDATE SET last_key=excluded.last_key", [channel, key])?;
        Ok(key.clone())
    }
}

impl Channels {
    // 追加、改名、调整分配策略都不影响已有连接。只检查被替换或移除的 Key。
    pub(crate) fn affected(&self, id: &str, change: &Value) -> Result<Option<Vec<String>>> {
        if id.is_empty() || change["action"] != "save" {
            return Ok(None);
        }
        let filled = |row: &Value| {
            row["key"]
                .as_str()
                .is_some_and(|key| !key.trim().is_empty())
        };
        let Some(rows) = change["keys"].as_array() else {
            return filled(change).then(|| self.associated(id)).transpose();
        };
        let ids: Vec<_> = rows
            .iter()
            .filter(|row| row["remove"] == true || filled(row))
            .filter_map(|row| row["id"].as_str().filter(|id| !id.is_empty()))
            .collect();
        if ids.is_empty() {
            return Ok(None);
        }
        let db = Self::bindings(&self.paths.runtime_home)?;
        let mut query = db.prepare(
            "SELECT thread FROM bindings WHERE channel=? AND COALESCE(key_id,assigned) IN (SELECT value FROM json_each(?))"
        )?;
        let rows = query.query_map(params![id, json!(ids).to_string()], |row| row.get(0))?;
        Ok(Some(rows.collect::<rusqlite::Result<_>>()?))
    }
}
