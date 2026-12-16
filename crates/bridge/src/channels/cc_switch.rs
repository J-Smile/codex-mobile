use super::{Catalog, Channel, Channels};
use crate::{history::read_only, BridgeError, Result};
use serde::Serialize;
use serde_json::{json, Value};
use std::{collections::HashSet, path::Path};
use toml_edit::DocumentMut;
use uuid::Uuid;

#[derive(Serialize)]
pub(super) struct Candidate {
    name: String,
    base: String,
    reason: Option<&'static str>,
}

impl Channels {
    pub(super) fn cc_switch_rows(&self, path: &Path) -> Result<Vec<Candidate>> {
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
        // 只查询 Codex 配置和协议标记，不查询认证对象，不将原始配置或解析错误发给界面。
        let mut statement = db
            .prepare(
                "SELECT name,
                    CASE WHEN json_valid(settings_config) THEN json_extract(settings_config,'$.config') END,
                    CASE WHEN json_valid(meta) THEN json_extract(meta,'$.apiFormat') END,
                    CASE WHEN json_valid(settings_config) THEN json_extract(settings_config,'$.apiFormat') END
                 FROM providers WHERE app_type='codex'
                 ORDER BY COALESCE(sort_index,999999), id",
            )
            .map_err(unavailable)?;
        let rows = statement
            .query_map([], |row| {
                let name: String = row.get(0)?;
                let raw: Option<String> = row.get(1)?;
                let meta: Option<String> = row.get(2)?;
                let format: Option<String> = row.get(3)?;
                Ok(self.cc_switch_candidate(
                    name.trim(),
                    raw.as_deref().unwrap_or_default(),
                    meta.or(format).as_deref(),
                ))
            })
            .map_err(unavailable)?;
        rows.collect::<rusqlite::Result<_>>().map_err(unavailable)
    }

    pub(super) fn cc_switch_candidate(
        &self,
        name: &str,
        raw: &str,
        format: Option<&str>,
    ) -> Candidate {
        let skip = |reason| Candidate {
            name: name.to_owned(),
            base: String::new(),
            reason: Some(reason),
        };
        let Ok(doc) = raw.parse::<DocumentMut>() else {
            return skip("配置格式有误");
        };
        // 与 CC Switch 保持一致，仅取当前供应商的字段，缺失时才取顶层值。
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
        let Some(base) = field("base_url") else {
            return skip("没有接口地址");
        };
        let base = base.trim().trim_end_matches('/');
        if !matches!(format, None | Some("" | "openai_responses" | "responses"))
            || field("wire_api").is_some_and(|api| !api.eq_ignore_ascii_case("responses"))
        {
            return skip("协议不兼容");
        }
        if self.validate_channel(name, base).is_err() {
            return skip("名称或地址不符合要求");
        }
        Candidate {
            name: name.to_owned(),
            base: base.to_owned(),
            reason: None,
        }
    }
}

impl Catalog {
    pub(super) fn preview_channels(&self, mut rows: Vec<Candidate>) -> Value {
        let mut names: HashSet<_> = self.channels.values().map(|c| c.name.as_str()).collect();
        for row in &mut rows {
            if row.reason.is_none() && !names.insert(&row.name) {
                row.reason = Some("已有同名渠道");
            }
        }
        json!(rows)
    }

    pub(super) fn import_channels(&mut self, rows: &[Candidate], selected: &Value) -> Result<()> {
        let items = selected
            .as_array()
            .filter(|items| !items.is_empty())
            .ok_or_else(|| BridgeError::invalid("请选择要导入的渠道。"))?;
        for item in items {
            let row = rows
                .iter()
                .find(|r| r.reason.is_none() && item["name"] == r.name && item["base"] == r.base)
                .filter(|r| !self.channels.values().any(|c| c.name == r.name))
                .ok_or_else(|| BridgeError::new(409, "渠道列表已变化，请刷新后重新选择。"))?;
            self.channels.insert(
                Uuid::new_v4().to_string(),
                Channel {
                    name: row.name.clone(),
                    base: row.base.clone(),
                    ..Channel::default()
                },
            );
        }
        Ok(())
    }
}
