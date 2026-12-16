use super::{
    keys::{valid_api_key, ApiKey},
    Catalog, Channel, Channels,
};
use crate::{history::read_only, BridgeError, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::HashSet, path::Path};
use toml_edit::DocumentMut;
use uuid::{Builder, Uuid};

#[derive(Deserialize, Serialize, PartialEq)]
struct Selection {
    id: String,
    name: String,
    base: String,
}

#[derive(Serialize)]
pub(super) struct Candidate {
    #[serde(flatten)]
    item: Selection,
    reason: Option<&'static str>,
    #[serde(skip)]
    api_key: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ImportGroup<'a> {
    target_id: Option<String>,
    name: String,
    base: &'a str,
    entries: Vec<&'a Selection>,
    merge: Vec<Existing>,
    retain: Vec<Existing>,
}

#[derive(Serialize)]
struct Existing {
    id: String,
    name: String,
}

pub(super) fn selection_ids(selected: &Value) -> Result<Vec<String>> {
    let items: Vec<Selection> = serde_json::from_value(selected.clone())
        .map_err(|_| BridgeError::invalid("请选择要导入的条目。"))?;
    let mut ids = HashSet::new();
    if items.is_empty() || items.iter().any(|item| !ids.insert(&item.id)) {
        return Err(BridgeError::invalid("请选择不同的条目导入。"));
    }
    Ok(items.into_iter().map(|item| item.id).collect())
}

fn changed() -> BridgeError {
    BridgeError::new(409, "来源或本机渠道已变化，请刷新后重新选择。")
}

impl Channels {
    pub(super) fn cc_switch_rows(
        &self,
        path: &Path,
        selected: Option<&[String]>,
        confirmed: bool,
    ) -> Result<Vec<Candidate>> {
        if !path.is_file() {
            return Err(BridgeError::invalid(
                "未在默认目录找到 CC Switch 数据库，请确认已在本机配置 Codex 渠道。",
            ));
        }
        let unavailable =
            |_| BridgeError::unavailable("读取 CC Switch 渠道失败，请检查版本或稍后重试。");
        let db = read_only(path).map_err(|_| {
            BridgeError::unavailable("无法只读打开 CC Switch 数据库，请检查访问权限。")
        })?;
        // 浏览和核对时仅读取渠道元数据及地址所需的 TOML。确认后仅取所选条目的认证配置。
        let mut statement = db
            .prepare(
                "SELECT CAST(id AS TEXT), name,
                    CASE WHEN json_valid(settings_config) THEN CAST(json_extract(settings_config,'$.config') AS TEXT) END,
                    CASE WHEN json_valid(meta) THEN CAST(json_extract(meta,'$.apiFormat') AS TEXT) END,
                    CASE WHEN json_valid(settings_config) THEN CAST(json_extract(settings_config,'$.apiFormat') AS TEXT) END,
                    CASE WHEN json_valid(meta) THEN
                        json_extract(meta,'$.isFullUrl') IS TRUE OR
                        COALESCE(json_extract(meta,'$.providerType') IN ('codex_oauth','xai_oauth','github_copilot'),0) OR
                        COALESCE(json_extract(meta,'$.authBinding.authProvider') IN ('codex_oauth','xai_oauth','github_copilot'),0)
                    ELSE 0 END,
                    CASE WHEN ?2 AND ?1 IS NOT NULL AND json_valid(settings_config) THEN json_array(
                        json_extract(settings_config,'$.env.OPENAI_API_KEY'),
                        json_extract(settings_config,'$.auth.OPENAI_API_KEY'),
                        json_extract(settings_config,'$.apiKey'),
                        json_extract(settings_config,'$.api_key')
                    ) END
                 FROM providers WHERE app_type='codex'
                    AND (?1 IS NULL OR CAST(id AS TEXT) IN (SELECT value FROM json_each(?1)))
                 ORDER BY COALESCE(sort_index,999999), id",
            )
            .map_err(unavailable)?;
        let selected = selected.map(|ids| json!(ids).to_string());
        let rows = statement
            .query_map(rusqlite::params![selected, confirmed], |row| {
                let id: String = row.get(0)?;
                let name: String = row.get(1)?;
                let config: Option<String> = row.get(2)?;
                let meta: Option<String> = row.get(3)?;
                let format: Option<String> = row.get(4)?;
                let unsupported: bool = row.get(5)?;
                let credentials: Option<String> = row.get(6)?;
                let format = if unsupported {
                    Some("unsupported")
                } else {
                    meta.as_deref().or(format.as_deref())
                };
                Ok(self.cc_switch_candidate(
                    id,
                    name.trim(),
                    config.as_deref().unwrap_or_default(),
                    format,
                    credentials.as_deref(),
                ))
            })
            .map_err(unavailable)?;
        rows.collect::<rusqlite::Result<_>>().map_err(unavailable)
    }

    fn cc_switch_candidate(
        &self,
        id: String,
        name: &str,
        raw: &str,
        format: Option<&str>,
        credentials: Option<&str>,
    ) -> Candidate {
        let mut candidate = Candidate {
            item: Selection {
                id,
                name: name.to_owned(),
                base: String::new(),
            },
            reason: None,
            api_key: None,
        };
        let parsed = (|| {
            let doc = raw.parse::<DocumentMut>().map_err(|_| "配置格式有误")?;
            // 只使用当前供应商及顶层回退字段，避免拿到其他供应商的密钥。
            let active = doc
                .get("model_provider")
                .and_then(|v| v.as_str())
                .and_then(|id| doc.get("model_providers")?.get(id));
            let field = |key: &str| {
                active
                    .and_then(|table| table.get(key))
                    .or_else(|| doc.get(key))
                    .and_then(|value| value.as_str())
            };
            let base = field("base_url")
                .ok_or("没有接口地址")?
                .trim()
                .trim_end_matches('/');
            if !matches!(format, None | Some("" | "openai_responses" | "responses"))
                || field("wire_api").is_some_and(|api| !api.eq_ignore_ascii_case("responses"))
            {
                return Err("协议或认证方式不兼容");
            }
            self.validate_channel(name, base)
                .map_err(|_| "名称或地址不符合要求")?;
            let base = base_identity(base).ok_or("名称或地址不符合要求")?;
            if let Some(credentials) = credentials {
                let stored: Vec<Value> = serde_json::from_str(credentials).unwrap_or_default();
                let api_key = stored
                    .iter()
                    .filter_map(Value::as_str)
                    .chain(
                        [field("api_key"), field("experimental_bearer_token")]
                            .into_iter()
                            .flatten(),
                    )
                    .map(str::trim)
                    .find(|key| !key.is_empty());
                candidate.api_key = api_key.filter(|key| valid_api_key(key)).map(str::to_owned);
            }
            Ok(base)
        })();
        match parsed {
            Ok(base) => candidate.item.base = base,
            Err(reason) => candidate.reason = Some(reason),
        }
        candidate
    }
}

fn base_identity(base: &str) -> Option<String> {
    // 统一主机和默认端口，保留原路径字面值，避免合并依赖不同路径的端点。
    let (_, authority_and_path) = base.split_once("://")?;
    if authority_and_path.starts_with('/') || base.contains('\\') {
        return None;
    }
    let path = authority_and_path
        .find('/')
        .map_or("", |index| &authority_and_path[index..]);
    let origin = url::Url::parse(base).ok()?.origin().ascii_serialization();
    Some(format!("{origin}{}", path.trim_end_matches('/')))
}

fn unique_name(name: &str, limit: usize, mut used: impl FnMut(&str) -> bool) -> String {
    for i in 1.. {
        let suffix = if i == 1 {
            String::new()
        } else {
            format!(" ({i})")
        };
        let label: String = name.chars().take(limit - suffix.len()).collect();
        let label = format!("{}{suffix}", label.trim_end());
        if !used(&label) {
            return label;
        }
    }
    unreachable!()
}

fn key_id(item: &Selection) -> String {
    // 来源条目 ID 区分有意同值的 Key，地址变化时得到独立身份。
    let mut hash = Sha256::new();
    hash.update(b"cc-switch\0");
    hash.update(item.base.as_bytes());
    hash.update(b"\0");
    hash.update(item.id.as_bytes());
    let bytes = hash.finalize();
    Builder::from_custom_bytes(bytes[..16].try_into().unwrap())
        .into_uuid()
        .to_string()
}

impl Catalog {
    pub(super) fn cc_switch_plan<'a>(
        &self,
        rows: &'a [Candidate],
        selected: &Value,
        is_bound: impl Fn(&str) -> bool,
    ) -> Result<Vec<ImportGroup<'a>>> {
        let selected: Vec<Selection> =
            serde_json::from_value(selected.clone()).map_err(|_| changed())?;
        if rows.len() != selected.len()
            || rows
                .iter()
                .any(|row| row.reason.is_some() || !selected.contains(&row.item))
        {
            return Err(changed());
        }
        let mut grouped = indexmap::IndexMap::<&str, Vec<&Selection>>::new();
        for row in rows {
            grouped.entry(&row.item.base).or_default().push(&row.item);
        }
        let mut names: HashSet<String> = self.channels.values().map(|c| c.name.clone()).collect();
        let mut plan = Vec::new();
        for (base, entries) in grouped {
            let matches: Vec<_> = self
                .channels
                .iter()
                .filter(|(_, c)| base_identity(&c.base).as_deref() == Some(base))
                .collect();
            let target = matches
                .iter()
                .min_by_key(|(id, c)| {
                    (
                        id.as_str() != self.default,
                        c.keys.is_empty() && !is_bound(id),
                        !entries.iter().any(|entry| entry.name == c.name),
                    )
                })
                .map(|&(id, c)| (id.clone(), c.name.clone()));
            let (target_id, name) = match target {
                Some((id, name)) => (Some(id), name),
                None => {
                    let name = unique_name(&entries[0].name, 64, |name| names.contains(name));
                    names.insert(name.clone());
                    (None, name)
                }
            };
            let mut group = ImportGroup {
                target_id,
                name,
                base,
                entries,
                merge: Vec::new(),
                retain: Vec::new(),
            };
            for (id, channel) in matches {
                if Some(id) == group.target_id.as_ref() {
                    continue;
                }
                let existing = Existing {
                    id: id.clone(),
                    name: channel.name.clone(),
                };
                if id != &self.default
                    && channel.keys.is_empty()
                    && channel.pending_keys.is_empty()
                    && !is_bound(id)
                    && group.entries.iter().any(|entry| entry.name == channel.name)
                {
                    group.merge.push(existing);
                } else {
                    group.retain.push(existing);
                }
            }
            plan.push(group);
        }
        Ok(plan)
    }

    pub(super) fn import_channels(
        &mut self,
        rows: &[Candidate],
        selected: &Value,
        confirmation: &Value,
        is_bound: impl Fn(&str) -> bool,
    ) -> Result<bool> {
        let plan = self.cc_switch_plan(rows, selected, is_bound)?;
        if json!(plan) != *confirmation {
            return Err(changed());
        }
        // 完整核对后再修改目录。旧行仅在确认过且无凭据、无绑定时移除。
        let mut modified = false;
        for group in plan {
            for entry in group.merge {
                self.channels.shift_remove(&entry.id);
                modified = true;
            }
            let base = group.base;
            let target = group.target_id.unwrap_or_else(|| {
                let id = Uuid::new_v4().to_string();
                self.channels.insert(
                    id.clone(),
                    Channel {
                        name: group.name,
                        base: base.to_owned(),
                        ..Channel::default()
                    },
                );
                modified = true;
                id
            });
            for row in rows.iter().filter(|row| row.item.base == base) {
                let id = key_id(&row.item);
                if self.channels.values().any(|c| {
                    c.keys.contains_key(&id) && base_identity(&c.base).as_deref() == Some(base)
                }) {
                    continue;
                }
                // 已经预留名称的 Key 在原渠道补齐，保持手工编辑过的名称。
                let channel = self
                    .channels
                    .iter()
                    .find(|(_, c)| {
                        c.pending_keys.contains_key(&id)
                            && base_identity(&c.base).as_deref() == Some(base)
                    })
                    .map(|(id, _)| id.clone())
                    .unwrap_or_else(|| target.clone());
                let destination = self.channels.get_mut(&channel).unwrap();
                if let Some(value) = &row.api_key {
                    let name = destination
                        .pending_keys
                        .shift_remove(&id)
                        .unwrap_or_else(|| {
                            unique_name(&row.item.name, 40, |name| key_name_used(destination, name))
                        });
                    if destination.default_key.is_empty() {
                        destination.default_key.clone_from(&id);
                    }
                    destination.keys.insert(
                        id,
                        ApiKey {
                            name,
                            value: value.clone(),
                        },
                    );
                    if self.default.is_empty() {
                        self.default = channel;
                    }
                    modified = true;
                } else if !destination.pending_keys.contains_key(&id) {
                    let name =
                        unique_name(&row.item.name, 40, |name| key_name_used(destination, name));
                    destination.pending_keys.insert(id, name);
                    modified = true;
                }
            }
        }
        Ok(modified)
    }
}

fn key_name_used(channel: &Channel, name: &str) -> bool {
    channel.keys.values().any(|key| key.name == name)
        || channel.pending_keys.values().any(|label| label == name)
}
