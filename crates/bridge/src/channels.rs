mod cc_switch;
mod keys;

use keys::ApiKey;
pub use keys::Destination;

use crate::{
    paths::{read_json_optional, write_private, Paths},
    BridgeError, Result,
};
use axum::{
    body::Body,
    http::{header, HeaderMap, Method, Request, Response},
};
use hyper_rustls::{HttpsConnector, HttpsConnectorBuilder};
use hyper_util::{
    client::legacy::{connect::HttpConnector, Client},
    rt::{TokioExecutor, TokioIo},
};
use indexmap::IndexMap;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    path::Path,
    sync::{Mutex, OnceLock},
};
use tokio_util::sync::CancellationToken;
use toml_edit::{value, DocumentMut, Table};
use uuid::Uuid;

pub(crate) const PROVIDER: &str = "codex_mobile";
const LOCAL_KEY: &str = "x-codex-mobile-route";

#[derive(Default, Serialize, Deserialize)]
struct Channel {
    name: String,
    base: String,
    #[serde(default, rename = "key", skip_serializing)]
    legacy_key: String,
    #[serde(default)]
    keys: IndexMap<String, ApiKey>,
    #[serde(default, skip_serializing_if = "IndexMap::is_empty")]
    pending_keys: IndexMap<String, String>,
    #[serde(default)]
    default_key: String,
    #[serde(default)]
    round_robin: bool,
}

#[derive(Default, Serialize, Deserialize)]
struct Catalog {
    channels: IndexMap<String, Channel>,
    #[serde(default)]
    restart_from: Option<String>,
    default: String,
    token: String,
    previous: Option<String>,
    // 旧版固定写入 Codex Mobile 和 true，保留原校验，直到重新启用。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    forward_provider: Option<ForwardProvider>,
}

#[derive(Serialize, Deserialize)]
struct ForwardProvider {
    name: String,
    supports_websockets: bool,
}

struct Binding {
    choice: Destination,
    assigned: Option<String>,
}

impl Binding {
    fn automatic(channel: &str) -> Self {
        Self {
            choice: Destination::automatic(channel),
            assigned: None,
        }
    }
}

pub struct Channels {
    paths: Paths,
    port: u16,
    // 同一聊天更换渠道后，不能继续复用指向旧供应商的长连接。
    routes: Mutex<BTreeMap<String, CancellationToken>>,
    client: OnceLock<Client<HttpsConnector<HttpConnector>, Body>>,
}

impl Channels {
    fn bindings(directory: &Path) -> Result<Connection> {
        fs::create_dir_all(directory)?;
        let mut db = Connection::open(directory.join("channel-bindings.sqlite"))?;
        if db.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))? == 0 {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            if tx.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))? == 0 {
                tx.execute_batch(
                    "CREATE TABLE IF NOT EXISTS bindings(thread TEXT PRIMARY KEY, channel TEXT NOT NULL);
                     ALTER TABLE bindings ADD COLUMN key_id TEXT;
                     ALTER TABLE bindings ADD COLUMN assigned TEXT;
                     UPDATE bindings SET assigned=channel;
                     CREATE TABLE key_cursor(channel TEXT PRIMARY KEY,last_key TEXT NOT NULL);
                     PRAGMA user_version=1;"
                )?;
            }
            tx.commit()?;
        }
        Ok(db)
    }

    pub(crate) fn bind_first(directory: &Path, thread: &str, target: &Destination) -> Result<()> {
        Self::bindings(directory)?.execute(
            "INSERT INTO bindings(thread,channel,key_id) VALUES(?1,?2,?3)",
            params![thread, target.channel_id, target.channel_key_id],
        )?;
        Ok(())
    }

    fn binding(db: &Connection, thread: &str) -> Result<Option<Binding>> {
        db.query_row(
            "SELECT channel,key_id,assigned FROM bindings WHERE thread=?1",
            [thread],
            |row| {
                Ok(Binding {
                    choice: Destination {
                        channel_id: row.get(0)?,
                        channel_key_id: row.get(1)?,
                    },
                    assigned: row.get(2)?,
                })
            },
        )
        .optional()
        .map_err(Into::into)
    }

    // 仅在独立子对话的首次请求读取官方归属。后续始终以子对话自身的绑定为准。
    fn initial_channel(
        &self,
        bindings: &Connection,
        thread: &str,
        catalog: &Catalog,
    ) -> Result<Binding> {
        let path = self.paths.codex_home.join("state_5.sqlite");
        if !path.try_exists()? {
            return Ok(Binding::automatic(&catalog.default));
        }
        let db = crate::history::read_only(&path)?;
        let row: Option<(String, String)> = db
            .query_row(
                "SELECT COALESCE(source,''), COALESCE(thread_source,'') FROM threads WHERE id=?",
                [thread],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        if let Some((source, kind)) = row {
            let source = serde_json::from_str::<Value>(&source).unwrap_or_default();
            if kind == "subagent" || !source["subagent"].is_null() {
                let parent = source["subagent"]["thread_spawn"]["parent_thread_id"]
                    .as_str()
                    .filter(|p| !p.is_empty() && *p != thread);
                return parent
                    .map(|id| Self::binding(bindings, id))
                    .transpose()?
                    .flatten()
                    .ok_or_else(|| BridgeError::new(409, "无法确认子对话渠道，未转发。"));
            }
        }
        Ok(Binding::automatic(&catalog.default))
    }

    // 自动分配与首次绑定一起提交，读列表、手选和同一聊天后续请求不推进轮换。
    fn resolve(
        &self,
        thread: &str,
        catalog: &Catalog,
        expected: Option<&Destination>,
        replacement: Option<&Destination>,
    ) -> Result<(String, String)> {
        let mut db = Self::bindings(&self.paths.runtime_home)?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let saved = Self::binding(&tx, thread)?;
        let first = saved.is_none();
        let binding = match saved {
            Some(binding) => binding,
            None => self.initial_channel(&tx, thread, catalog)?,
        };
        if expected.is_some_and(|target| target != &binding.choice) {
            return Err(BridgeError::new(409, "渠道已变更，请确认后再发送。"));
        }
        let choice = replacement.unwrap_or(&binding.choice);
        let id = &choice.channel_id;
        let channel = catalog.require(id)?;
        let assigned = if choice == &binding.choice {
            binding.assigned
        } else {
            None
        };
        let key = match choice.channel_key_id.as_ref().or(assigned.as_ref()) {
            Some(key) => {
                channel.key(key)?;
                key.clone()
            }
            None => channel.assign(&tx, id)?,
        };
        if first || replacement.is_some() || (choice.channel_key_id.is_none() && assigned.is_none())
        {
            tx.execute("INSERT INTO bindings(thread,channel,key_id,assigned) VALUES(?,?,?,?)
                    ON CONFLICT(thread) DO UPDATE SET channel=excluded.channel,key_id=excluded.key_id,assigned=excluded.assigned",
                params![thread,id,choice.channel_key_id,choice.channel_key_id.is_none().then_some(&key)])?;
        }
        tx.commit()?;
        Ok((id.clone(), key))
    }

    pub(crate) fn new(paths: Paths, port: u16) -> Self {
        Self {
            paths,
            port,
            routes: Mutex::new(BTreeMap::new()),
            client: OnceLock::new(),
        }
    }

    fn read(&self) -> Result<Catalog> {
        let data = read_json_optional(&self.paths.data_home.join("channels.json"))?;
        let mut catalog: Catalog = data
            .map(serde_json::from_value)
            .transpose()?
            .unwrap_or_default();
        // 旧渠道的首把 Key 以渠道编号作为稳定标识，与已有聊天的迁移一致。
        for (id, channel) in &mut catalog.channels {
            if channel.keys.is_empty() && !channel.legacy_key.is_empty() {
                channel.default_key = id.clone();
                channel.keys.insert(
                    id.clone(),
                    ApiKey {
                        name: "Key 1".into(),
                        value: std::mem::take(&mut channel.legacy_key),
                    },
                );
            }
        }
        Ok(catalog)
    }

    fn save(&self, catalog: &Catalog) -> Result<()> {
        write_private(
            &self.paths.data_home.join("channels.json"),
            &serde_json::to_vec(catalog)?,
        )
    }

    pub(crate) fn associated(&self, id: &str) -> Result<Vec<String>> {
        let db = Self::bindings(&self.paths.runtime_home)?;
        let mut query = db.prepare("SELECT thread FROM bindings WHERE channel=?")?;
        let rows = query.query_map([id], |row| row.get(0))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    #[cfg(test)]
    fn manage(&self, change: Value) -> Result<Value> {
        self.manage_local(change, None)
    }

    pub(crate) fn manage_local(&self, change: Value, instance: Option<String>) -> Result<Value> {
        let is_import = change["action"] == "ccSwitch";
        let selected = change.get("selected");
        let confirmation = change.get("confirmation");
        // 读取外部数据库时不持有转发锁，避免影响正在运行的聊天。
        let source = if is_import {
            if confirmation.is_some_and(|plan| !plan.is_array() || selected.is_none()) {
                return Err(BridgeError::invalid("请先核对要导入的条目。"));
            }
            let ids = selected.map(cc_switch::selection_ids).transpose()?;
            let home =
                dirs::home_dir().ok_or_else(|| BridgeError::unavailable("无法找到用户目录。"))?;
            self.cc_switch_rows(
                &home.join(".cc-switch/cc-switch.db"),
                ids.as_deref(),
                confirmation.is_some(),
            )?
        } else {
            Vec::new()
        };
        let mut routes = self.routes.lock().unwrap();
        let mut catalog = self.read()?;
        if is_import && confirmation.is_none() {
            let Some(selected) = selected else {
                return Ok(json!(source));
            };
            let path = self.paths.runtime_home.join("channel-bindings.sqlite");
            let mut bound = std::collections::HashSet::<String>::new();
            if path.try_exists()? {
                let db = crate::history::read_only(&path)?;
                let mut query = db.prepare("SELECT DISTINCT channel FROM bindings")?;
                for id in query.query_map([], |row| row.get(0))? {
                    bound.insert(id?);
                }
            }
            return Ok(json!(
                catalog.cc_switch_plan(&source, selected, |id| bound.contains(id))?
            ));
        }
        let db = Self::bindings(&self.paths.runtime_home)?;
        let mut counts: BTreeMap<String, BTreeMap<String, i64>> = BTreeMap::new();
        let mut query = db.prepare(
            "SELECT channel,COALESCE(key_id,assigned,''),count(*) FROM bindings GROUP BY 1,2",
        )?;
        let mut rows = query.query([])?;
        while let Some(row) = rows.next()? {
            counts
                .entry(row.get(0)?)
                .or_default()
                .insert(row.get(1)?, row.get(2)?);
        }
        let field = |name: &str| change[name].as_str().unwrap_or("").trim();
        let id = field("id");
        match field("action") {
            "list" => {}
            "ccSwitch" => {
                if catalog.import_channels(
                    &source,
                    &change["selected"],
                    &change["confirmation"],
                    |id| counts.contains_key(id),
                )? {
                    self.save(&catalog)?;
                }
            }
            "save" => {
                let name = field("name");
                let base = field("base").trim_end_matches('/');
                self.validate_channel(name, base)?;
                if catalog
                    .channels
                    .iter()
                    .any(|(key, channel)| key != id && channel.name == name)
                {
                    return Err(BridgeError::invalid("已存在同名渠道。"));
                }
                let id = if id.is_empty() {
                    Uuid::new_v4().to_string()
                } else {
                    catalog.entry(id)?;
                    id.to_owned()
                };
                if counts.contains_key(&id) && catalog.channels[&id].base != base {
                    return Err(BridgeError::new(
                        409,
                        "此渠道已有绑定的对话。如需更换地址，请添加新渠道后在对话中选择。",
                    ));
                }
                let channel = Channel::edited(
                    catalog.channels.get(&id),
                    &change,
                    name,
                    base,
                    counts.get(&id).unwrap_or(&BTreeMap::new()),
                )?;
                let replaced = self.affected(&id, &change)?.unwrap_or_default();
                catalog.channels.insert(id.clone(), channel);
                if catalog.default.is_empty() {
                    catalog.default = id;
                }
                self.save(&catalog)?;
                for thread in replaced {
                    if let Some(route) = routes.get_mut(&thread) {
                        std::mem::take(route).cancel();
                    }
                }
            }
            "default" => {
                catalog.require(id)?;
                catalog.default = id.to_owned();
                self.save(&catalog)?;
            }
            "delete" => {
                catalog.entry(id)?;
                if counts.contains_key(id) {
                    return Err(BridgeError::invalid(
                        "还有聊天绑定此渠道，请先为这些聊天改选渠道。",
                    ));
                }
                if catalog.default == id {
                    if catalog
                        .channels
                        .iter()
                        .any(|(other, c)| other != id && !c.keys.is_empty())
                        || !catalog.token.is_empty()
                        || catalog.awaiting_restart(instance.as_deref())
                    {
                        return Err(BridgeError::invalid("请先更换默认渠道或关闭转发。"));
                    }
                    catalog.default.clear();
                }
                catalog.channels.shift_remove(id);
                self.save(&catalog)?;
            }
            "enable" | "disable" => {
                catalog.restart_from = instance.clone();
                self.switch(&mut catalog, field("action") == "enable")?;
                for route in std::mem::take(&mut *routes).into_values() {
                    route.cancel();
                }
            }
            _ => return Err(BridgeError::invalid("未知渠道操作。")),
        }
        let provider = fs::read_to_string(self.paths.codex_home.join("config.toml"))
            .ok()
            .and_then(|text| text.parse::<DocumentMut>().ok())
            .and_then(|doc| doc.get("model_provider")?.as_str().map(str::to_owned));
        let pending = catalog.awaiting_restart(instance.as_deref()) && routes.is_empty();
        let rows: Vec<_> = catalog
            .channels
            .iter()
            .map(|(id, c)| {
                let bound = counts.get(id);
                let keys:Vec<_> = c.keys.iter().map(|(key_id,key)| json!({
                    "id":key_id,"name":key.name,"bound":bound.and_then(|m|m.get(key_id)).copied().unwrap_or_default()
                })).chain(c.pending_keys.iter().map(|(id, name)| json!({"id":id,"name":name,"bound":0,"pending":true}))).collect();
                json!({
                    "id":id,"name":c.name,"base":c.base,"needsKey":c.keys.is_empty(),
                    "keys":keys,"roundRobin":c.round_robin,"defaultKeyId":c.default_key,
                    "bound":bound.map(|m|m.values().sum::<i64>()).unwrap_or_default()
                })
            })
            .collect();
        Ok(
            json!({"enabled":!catalog.token.is_empty(), "channels":rows, "defaultId":catalog.default,
                "received":!routes.is_empty(), "restart":pending, "provider":provider,
                "conflict":!catalog.token.is_empty() && self.check_config(&catalog).is_err()}),
        )
    }

    fn validate_channel(&self, name: &str, base: &str) -> Result<()> {
        let url =
            url::Url::parse(base).map_err(|_| BridgeError::invalid("请输入有效的渠道地址。"))?;
        let local = matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
        if url
            .path()
            .trim_end_matches('/')
            .rsplit('/')
            .next()
            .is_some_and(|v| v.eq_ignore_ascii_case("responses"))
        {
            return Err(BridgeError::invalid("请填写基础地址。"));
        }
        if name.is_empty()
            || name.chars().count() > 64
            || !url.has_host()
            || base.chars().any(char::is_whitespace)
            || !base.contains("://")
            || !(url.scheme() == "https" || local && url.scheme() == "http")
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
            || local && url.port_or_known_default() == Some(self.port)
        {
            return Err(BridgeError::invalid(
                "请检查名称和地址。仅接受 HTTPS 或本机 HTTP，不含凭据、参数或本服务地址。",
            ));
        }
        Ok(())
    }

    fn check_config(&self, catalog: &Catalog) -> Result<()> {
        let text = fs::read_to_string(self.paths.codex_home.join("config.toml"))?;
        let doc = text
            .parse::<DocumentMut>()
            .map_err(|_| BridgeError::invalid("请检查 Codex 配置格式。"))?;
        self.verify_provider(&doc, catalog)
    }

    fn verify_provider(&self, doc: &DocumentMut, catalog: &Catalog) -> Result<()> {
        let conflict =
            || BridgeError::new(409, "Codex 渠道配置已变化，请核对 config.toml 后再操作。");
        let entry = doc
            .get("model_providers")
            .and_then(|p| p.get(PROVIDER))
            .and_then(|item| item.as_table())
            .ok_or_else(conflict)?;
        let base = format!("http://127.0.0.1:{}/codex-forward/v1", self.port);
        let (name, websockets) = catalog
            .forward_provider
            .as_ref()
            .map_or(("Codex Mobile", true), |p| {
                (p.name.as_str(), p.supports_websockets)
            });
        if catalog.token.is_empty()
            || doc.get("model_provider").and_then(|v| v.as_str()) != Some(PROVIDER)
            || entry.len() != 5
            || entry.get("name").and_then(|v| v.as_str()) != Some(name)
            || entry.get("base_url").and_then(|v| v.as_str()) != Some(base.as_str())
            || entry.get("wire_api").and_then(|v| v.as_str()) != Some("responses")
            || entry.get("supports_websockets").and_then(|v| v.as_bool()) != Some(websockets)
            || entry
                .get("http_headers")
                .and_then(|v| v.as_inline_table())
                .filter(|h| h.len() == 1)
                .and_then(|h| h.get(LOCAL_KEY))
                .and_then(|v| v.as_str())
                != Some(catalog.token.as_str())
        {
            return Err(conflict());
        }
        Ok(())
    }

    fn switch(&self, catalog: &mut Catalog, enable: bool) -> Result<()> {
        let path = self.paths.codex_home.join("config.toml");
        let original = match fs::read_to_string(&path) {
            Ok(text) => text,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
            Err(e) => return Err(e.into()),
        };
        let mut doc = original
            .parse::<DocumentMut>()
            .map_err(|_| BridgeError::invalid("Codex 配置格式有误，请先检查 config.toml。"))?;
        let conflict =
            || BridgeError::new(409, "Codex 渠道配置已变化，请核对 config.toml 后再操作。");
        let previous = doc
            .get("model_provider")
            .and_then(|v| v.as_str())
            .map(str::to_owned);
        let base = format!("http://127.0.0.1:{}/codex-forward/v1", self.port);
        if enable {
            catalog.require(&catalog.default)?;
            if !catalog.token.is_empty()
                || doc.contains_key("model_provider") && previous.is_none()
                || previous.as_deref() == Some(PROVIDER)
                || doc
                    .get("model_providers")
                    .is_some_and(|v| !v.is_table() || v.get(PROVIDER).is_some())
            {
                return Err(conflict());
            }
            catalog.token = Uuid::new_v4().simple().to_string();
            // Codex 按供应商名称生成推理流与消息元数据。只继承名称和传输方式，不复制原认证。
            let original = previous.as_deref().unwrap_or("openai");
            let settings = doc
                .get("model_providers")
                .and_then(|providers| providers.get(original));
            let builtin = original == "openai";
            let name = settings
                .and_then(|provider| provider.get("name"))
                .and_then(|item| item.as_str())
                .unwrap_or(if builtin { "OpenAI" } else { "Codex Mobile" });
            let websockets = settings
                .and_then(|provider| provider.get("supports_websockets"))
                .and_then(|item| item.as_bool())
                .unwrap_or(builtin);
            catalog.forward_provider = Some(ForwardProvider {
                name: name.to_owned(),
                supports_websockets: websockets,
            });
            catalog.previous = previous;
            let mut provider = Table::new();
            provider["name"] = value(name);
            provider["base_url"] = value(base);
            provider["wire_api"] = value("responses");
            provider["supports_websockets"] = value(websockets);
            let mut headers = toml_edit::InlineTable::new();
            headers.insert(LOCAL_KEY, catalog.token.clone().into());
            provider["http_headers"] = value(headers);
            set_provider(&mut doc, PROVIDER);
            if !doc.contains_key("model_providers") {
                let mut providers = Table::new();
                providers.set_implicit(true);
                doc["model_providers"] = toml_edit::Item::Table(providers);
            }
            doc["model_providers"][PROVIDER] = toml_edit::Item::Table(provider);
        } else {
            self.verify_provider(&doc, catalog)?;
            doc["model_providers"]
                .as_table_mut()
                .ok_or_else(conflict)?
                .remove(PROVIDER);
            if let Some(previous) = catalog.previous.take() {
                set_provider(&mut doc, &previous);
            } else {
                doc.remove("model_provider");
            }
            catalog.token.clear();
            catalog.forward_provider = None;
        }
        let edited = doc.to_string();
        edited.parse::<DocumentMut>().map_err(|_| conflict())?;
        write_private(&path, edited.as_bytes())?;
        if let Err(error) = self.save(catalog) {
            write_private(&path, original.as_bytes())?;
            return Err(error);
        }
        Ok(())
    }

    fn route(
        &self,
        request: &Request<Body>,
    ) -> Result<(String, String, Option<CancellationToken>, bool)> {
        let mut routes = self.routes.lock().unwrap();
        let headers = request.headers();
        let catalog = self.read()?;
        if catalog.token.is_empty()
            || headers.get(LOCAL_KEY).map(|v| v.as_bytes()) != Some(catalog.token.as_bytes())
        {
            return Err(BridgeError::new(403, "本机转发未授权。"));
        }
        // session-id 可能是缓存标识。仅没有聊天归属的全局请求可用默认渠道。
        let mut ids = headers.get_all("thread-id").iter();
        let (channel, key_id, route) = match ids.next() {
            Some(raw) => {
                let id = raw
                    .to_str()
                    .ok()
                    .filter(|v| !v.is_empty() && !v.contains(',') && ids.next().is_none())
                    .ok_or_else(|| BridgeError::invalid("聊天标识无效，未转发。"))?;
                let (channel, key) = self.resolve(id, &catalog, None, None)?;
                let route = routes.entry(id.to_owned()).or_default().clone();
                (catalog.entry(&channel)?, key, Some(route))
            }
            None if !headers.contains_key(header::UPGRADE)
                && matches!(
                    *request.method(),
                    Method::GET | Method::HEAD | Method::OPTIONS
                )
                && matches!(
                    request.uri().path().strip_prefix("/codex-forward/v1"),
                    Some("/models" | "/models/")
                ) =>
            {
                let channel = catalog.require(&catalog.default)?;
                (channel, channel.default_key.clone(), None)
            }
            None => {
                return Err(BridgeError::new(
                    409,
                    "请求缺少官方聊天标识，无法确认渠道，未转发。",
                ))
            }
        };
        Ok((
            channel.base.clone(),
            channel.key(&key_id)?.value.clone(),
            route,
            catalog.forward_provider.is_some()
                && catalog.previous.as_deref().unwrap_or("openai") == "openai",
        ))
    }

    pub(crate) async fn forward(&self, mut request: Request<Body>) -> Result<Response<Body>> {
        let (base, key, route, builtin) = self.route(&request)?;
        let path = request
            .uri()
            .path_and_query()
            .and_then(|uri| uri.as_str().strip_prefix("/codex-forward/v1"))
            .ok_or_else(|| BridgeError::invalid("转发路径无效。"))?;
        *request.uri_mut() = format!("{base}{path}")
            .parse()
            .map_err(|_| BridgeError::invalid("渠道地址无效。"))?;
        let headers = request.headers_mut();
        let upgrade = headers.contains_key(header::UPGRADE);
        strip_transport_headers(headers, upgrade);
        headers.remove(header::HOST);
        headers.remove(LOCAL_KEY);
        // 内置 OpenAI 另发 version。自定义转发入口只能从同一请求的官方 User-Agent 取得该值。
        if builtin && !headers.contains_key("version") {
            if let Some(version) = headers
                .get(header::USER_AGENT)
                .and_then(|value| value.to_str().ok())
                .and_then(crate::session::client_version)
                .and_then(|v| header::HeaderValue::from_str(v).ok())
            {
                headers.insert("version", version);
            }
        }
        let mut auth = header::HeaderValue::from_str(&format!("Bearer {key}"))
            .map_err(|_| BridgeError::invalid("渠道密钥无效。"))?;
        auth.set_sensitive(true);
        headers.insert(header::AUTHORIZATION, auth);
        let downstream = upgrade.then(|| hyper::upgrade::on(&mut request));
        let client = self.client.get_or_init(|| {
            let https = HttpsConnectorBuilder::new()
                .with_webpki_roots()
                .https_or_http()
                .enable_http1()
                .build();
            Client::builder(TokioExecutor::new())
                .retry_canceled_requests(false)
                .build(https)
        });
        let mut response = client
            .request(request)
            .await
            .map_err(|_| BridgeError::new(502, "无法连接所选渠道。"))?;
        let switched = response.status() == 101;
        strip_transport_headers(response.headers_mut(), switched);
        if let (Some(downstream), Some(route)) = (downstream.filter(|_| switched), route) {
            let upstream = hyper::upgrade::on(&mut response);
            tokio::spawn(async move {
                if let Ok((client, server)) = tokio::try_join!(downstream, upstream) {
                    let mut client = TokioIo::new(client);
                    let mut server = TokioIo::new(server);
                    tokio::select! {
                        _ = route.cancelled() => {}
                        _ = tokio::io::copy_bidirectional(&mut client, &mut server) => {}
                    }
                }
            });
        }
        Ok(response.map(Body::new))
    }

    pub(crate) fn choices(&self, thread: Option<&str>, instance: Option<String>) -> Result<Value> {
        let routes = self.routes.lock().unwrap();
        let catalog = self.read()?;
        if catalog.token.is_empty() {
            return Ok(Value::Null);
        }
        let rows: Vec<_> = catalog
            .channels
            .iter()
            .filter(|(_, c)| !c.keys.is_empty())
            .map(|(id, c)| json!({"id":id,"name":c.name}))
            .collect();
        let binding = match thread {
            Some(thread) => Self::binding(&Self::bindings(&self.paths.runtime_home)?, thread)?,
            None => None,
        };
        Ok(json!({"channels":rows,"defaultId":catalog.default,
            "channelId":binding.as_ref().map(|b| &b.choice.channel_id),
            "channelKeyId":binding.as_ref().and_then(|b| b.choice.channel_key_id.as_ref()),
            "restart":catalog.awaiting_restart(instance.as_deref()) && routes.is_empty(),
            "received":thread.is_some_and(|id| routes.contains_key(id)),
            "conflict":self.check_config(&catalog).is_err()}))
    }

    pub(crate) fn enabled(&self) -> bool {
        self.read().is_ok_and(|catalog| !catalog.token.is_empty())
    }

    // 只核对界面展示过的收件方。进入投递账本后再检查，已确认的操作仍能读取原回执。
    pub(crate) fn check_destination(
        &self,
        thread: Option<&str>,
        expected: &Destination,
    ) -> Result<()> {
        let _guard = self.routes.lock().unwrap();
        let catalog = self.read()?;
        if catalog.token.is_empty() {
            return Err(BridgeError::new(409, "渠道已变更，请确认后再发送。"));
        }
        self.check_config(&catalog)?;
        if let Some(thread) = thread {
            self.resolve(thread, &catalog, Some(expected), None)?;
        } else {
            if expected.channel_id != catalog.default || expected.channel_key_id.is_some() {
                return Err(BridgeError::new(409, "默认渠道已变更，请确认后再发送。"));
            }
            catalog.require(&catalog.default)?;
        }
        Ok(())
    }

    pub(crate) fn require_enabled(&self, target: &Destination) -> Result<()> {
        let _guard = self.routes.lock().unwrap();
        let catalog = self.read()?;
        if catalog.token.is_empty() {
            return Err(BridgeError::invalid("本机转发已关闭，请重新选择。"));
        }
        self.check_config(&catalog)?;
        catalog.require(&target.channel_id)?;
        target.require_automatic()
    }

    pub(crate) fn bind(
        &self,
        thread: &str,
        target: &Destination,
        expected: &Destination,
    ) -> Result<()> {
        let mut routes = self.routes.lock().unwrap();
        let catalog = self.read()?;
        if catalog.token.is_empty() {
            return Err(BridgeError::invalid("本机转发已关闭。"));
        }
        self.check_config(&catalog)?;
        target.require_automatic()?;
        if target.channel_id == expected.channel_id && expected.channel_key_id.is_some() {
            return Err(BridgeError::invalid("请选择不同的渠道。"));
        }
        self.resolve(thread, &catalog, Some(expected), Some(target))?;
        if let Some(route) = routes.get_mut(thread) {
            std::mem::take(route).cancel();
        }
        Ok(())
    }

    pub(crate) fn forget(&self, thread: &str) -> Result<()> {
        let mut routes = self.routes.lock().unwrap();
        if self
            .paths
            .runtime_home
            .join("channel-bindings.sqlite")
            .is_file()
        {
            Self::bindings(&self.paths.runtime_home)?
                .execute("DELETE FROM bindings WHERE thread=?1", [thread])?;
        }
        if let Some(route) = routes.remove(thread) {
            route.cancel();
        }
        Ok(())
    }
}

impl Catalog {
    fn awaiting_restart(&self, instance: Option<&str>) -> bool {
        self.restart_from.is_some()
            && (instance.is_none() || self.restart_from.as_deref() == instance)
    }

    fn entry(&self, id: &str) -> Result<&Channel> {
        self.channels
            .get(id)
            .ok_or_else(|| BridgeError::invalid("渠道已不可用，请重新选择。"))
    }

    fn require(&self, id: &str) -> Result<&Channel> {
        let channel = self.entry(id)?;
        if channel.keys.is_empty() {
            return Err(BridgeError::invalid("请先填写此渠道的 API Key。"));
        }
        Ok(channel)
    }
}

fn set_provider(doc: &mut DocumentMut, provider: &str) {
    let mut next = toml_edit::Value::from(provider);
    if let Some(previous) = doc.get("model_provider").and_then(|v| v.as_value()) {
        *next.decor_mut() = previous.decor().clone();
    }
    doc["model_provider"] = toml_edit::Item::Value(next);
}

fn strip_transport_headers(headers: &mut HeaderMap, upgrade: bool) {
    let connection = headers
        .get_all(header::CONNECTION)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .collect::<Vec<_>>()
        .join(",");
    for name in connection.split(',').map(str::trim) {
        if !(upgrade && name.eq_ignore_ascii_case("upgrade")) {
            headers.remove(name);
        }
    }
    for name in [
        "keep-alive",
        "proxy-connection",
        "proxy-authenticate",
        "proxy-authorization",
        "transfer-encoding",
        "te",
        "trailer",
    ] {
        headers.remove(name);
    }
    if !upgrade {
        headers.remove(header::CONNECTION);
    } else if !connection.eq_ignore_ascii_case("upgrade") {
        headers.insert(
            header::CONNECTION,
            header::HeaderValue::from_static("Upgrade"),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::to_bytes, Router};

    fn local(home: &Path) -> Channels {
        Channels::new(
            Paths {
                data_home: home.join("mobile"),
                codex_home: home.join("codex"),
                runtime_home: home.join("runtime"),
                web_root: home.join("web"),
            },
            4319,
        )
    }

    fn add(channels: &Channels, name: &str, url: &str) -> String {
        let visible = channels
            .manage(json!({"action":"save","name":name,"base":url,"key":"synthetic-key"}))
            .unwrap();
        assert!(!visible.to_string().contains("synthetic-key"));
        visible["channels"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["name"] == name)
            .unwrap()["id"]
            .as_str()
            .unwrap()
            .into()
    }

    fn cc_switch_db(path: &Path) -> Connection {
        let db = Connection::open(path).unwrap();
        db.execute_batch(
            "CREATE TABLE providers(id TEXT PRIMARY KEY, name TEXT, app_type TEXT, sort_index INTEGER, settings_config TEXT, meta TEXT);
             INSERT INTO providers VALUES('other-app', '其他应用', 'claude', 0, '{}', '{}');",
        )
        .unwrap();
        db
    }

    fn add_cc_source(db: &Connection, id: &str, name: &str, config: &str, key: Value, meta: &str) {
        db.execute(
            "INSERT INTO providers VALUES(?1,?2,'codex',NULL,?3,?4)",
            params![
                id,
                name,
                json!({"config":config,"auth":{"OPENAI_API_KEY":key}}).to_string(),
                meta
            ],
        )
        .unwrap();
    }

    #[test]
    fn cc_switch_only_previews_compatible_codex_metadata() {
        let dir = tempfile::tempdir().unwrap();
        let channels = local(dir.path());
        let path = dir.path().join("test.db");
        assert!(channels.cc_switch_rows(&path, None, false).is_err());
        assert!(!path.exists());
        let db = cc_switch_db(&path);
        let config = r#"model_provider = "chosen"
[model_providers.unused]
base_url = "https://unused.example/v1"
experimental_bearer_token = "unused-fixture-key"
[model_providers.chosen]
base_url = "https://CHOSEN.example:443/v1/"
wire_api = "responses"
"#;
        for (id, name, config, meta) in [
            ("a", "工作", config, "{}"),
            ("b", "工作", "base_url='https://other.example/v1'", "{}"),
            ("c", "其他协议", config, r#"{"apiFormat":"openai_chat"}"#),
            (
                "d",
                "带参数",
                "base_url='https://one.example/v1?private=omit'",
                "{}",
            ),
            ("e", "托管", config, r#"{"providerType":"codex_oauth"}"#),
            ("f", "本服务", "base_url='http://127.0.0.1:4319/v1'", "{}"),
            ("g", "完整端点", config, r#"{"isFullUrl":true}"#),
            ("h", "无效", "not TOML", "{}"),
        ] {
            add_cc_source(&db, id, name, config, json!("fixture-private"), meta);
        }
        drop(db);
        let before = fs::read(&path).unwrap();
        let preview = json!(channels.cc_switch_rows(&path, None, false).unwrap());
        assert_eq!(preview.as_array().unwrap().len(), 8);
        assert_eq!(preview[0]["base"], "https://chosen.example/v1");
        assert_eq!(preview[1]["base"], "https://other.example/v1");
        assert!(preview.as_array().unwrap()[..2]
            .iter()
            .all(|row| row["reason"].is_null()));
        assert!(preview.as_array().unwrap()[2..]
            .iter()
            .all(|row| row["reason"].is_string()));
        for excluded in [
            "unused.example",
            "fixture-private",
            "unused-fixture-key",
            "private=omit",
            "127.0.0.1",
        ] {
            assert!(!preview.to_string().contains(excluded));
        }
        assert_eq!(fs::read(&path).unwrap(), before);
        assert!(!channels.paths.data_home.join("channels.json").exists());
    }

    #[test]
    fn cc_switch_groups_selected_rows_and_keeps_equal_values_and_pending_labels() {
        let dir = tempfile::tempdir().unwrap();
        let channels = local(dir.path());
        let path = dir.path().join("test.db");
        let db = cc_switch_db(&path);
        let base = "https://fixture.example/v1";
        let config = "base_url='https://fixture.example/v1'";
        for (id, name, credential) in [
            ("one", "条目", json!("equal-fixture")),
            ("two", "条目", json!("equal-fixture")),
            ("three", "待填写", json!("invalid fixture")),
            ("unselected", "未勾选", json!("unselected-fixture")),
        ] {
            add_cc_source(&db, id, name, config, credential, "{}");
        }
        let ids = ["one", "two", "three"].map(str::to_owned);
        let preview = channels.cc_switch_rows(&path, Some(&ids), false).unwrap();
        let selected = json!(preview);
        let mut catalog = Catalog::default();
        let plan = json!(catalog
            .cc_switch_plan(&preview, &selected, |_| false)
            .unwrap());
        assert_eq!(plan[0]["entries"].as_array().unwrap().len(), 3);
        assert!(catalog.channels.is_empty());
        let source = channels.cc_switch_rows(&path, Some(&ids), true).unwrap();
        assert_eq!(json!(source), selected);
        let mut stale = selected.clone();
        stale[1]["base"] = json!("https://stale.example/v1");
        assert!(catalog
            .import_channels(&source, &stale, &plan, |_| false)
            .is_err());
        assert!(catalog
            .import_channels(&source, &selected, &json!([]), |_| false)
            .is_err());
        assert!(catalog.channels.is_empty());
        assert!(catalog
            .import_channels(&source, &selected, &plan, |_| false)
            .unwrap());
        let id = catalog.default.clone();
        let channel = &catalog.channels[&id];
        assert_eq!(channel.base, base);
        assert_eq!(channel.keys.len(), 2);
        assert_eq!(channel.keys[&channel.default_key].name, "条目");
        assert_eq!(
            channel
                .keys
                .values()
                .map(|key| key.name.as_str())
                .collect::<Vec<_>>(),
            ["条目", "条目 (2)"]
        );
        assert!(channel
            .keys
            .values()
            .all(|key| key.value == "equal-fixture"));
        assert_eq!(channel.pending_keys.values().next().unwrap(), "待填写");
        let pending_id = channel.pending_keys.first().unwrap().0.clone();
        channels.save(&catalog).unwrap();
        let visible = channels.manage(json!({"action":"list"})).unwrap();
        assert_eq!(visible["enabled"], false);
        assert_eq!(visible["channels"][0]["keys"][2]["pending"], true);
        assert!(!visible.to_string().contains("equal-fixture"));
        assert!(!serde_json::to_string(&catalog)
            .unwrap()
            .contains("unselected-fixture"));

        let repeated = json!(catalog
            .cc_switch_plan(&preview, &selected, |_| false)
            .unwrap());
        assert!(!catalog
            .import_channels(&source, &selected, &repeated, |_| false)
            .unwrap());
        db.execute(
            "UPDATE providers SET settings_config=json_set(settings_config,'$.auth.OPENAI_API_KEY',?1) WHERE id='one'",
            ["source-replacement-fixture"],
        ).unwrap();
        db.execute("UPDATE providers SET settings_config=?1 WHERE id='three'", [json!({
            "config": "base_url='https://fixture.example/v1'\nexperimental_bearer_token='filled-fixture'",
            "auth":{"tokens":{"access_token":"unused-oauth-fixture"}}
        }).to_string()]).unwrap();
        let source = channels.cc_switch_rows(&path, Some(&ids), true).unwrap();
        assert!(catalog
            .import_channels(&source, &selected, &repeated, |_| false)
            .unwrap());
        assert_eq!(
            catalog.channels[&id].keys[&pending_id].value,
            "filled-fixture"
        );
        assert_eq!(
            catalog.channels[&id].keys[&catalog.channels[&id].default_key].value,
            "equal-fixture"
        );
        assert!(catalog.channels[&id].pending_keys.is_empty());
    }

    #[test]
    fn cc_switch_confirms_legacy_empty_channel_merge_and_preserves_default_and_bindings() {
        let dir = tempfile::tempdir().unwrap();
        let channels = local(dir.path());
        let path = dir.path().join("test.db");
        let db = cc_switch_db(&path);
        let base = "https://fixture.example/v1";
        for (id, name) in [("one", "甲"), ("two", "乙"), ("three", "丙")] {
            add_cc_source(
                &db,
                id,
                name,
                "base_url='https://fixture.example/v1'",
                json!("import-fixture"),
                "{}",
            );
        }
        let ids = ["one", "two", "three"].map(str::to_owned);
        let source = channels.cc_switch_rows(&path, Some(&ids), true).unwrap();
        let selected = json!(source);
        let default = add(&channels, "现用", base);
        let second = add(&channels, "其他有密钥", base);
        let mut catalog = channels.read().unwrap();
        let key = catalog.channels[&default].default_key.clone();
        let binding = Destination {
            channel_id: default.clone(),
            channel_key_id: Some(key.clone()),
        };
        Channels::bind_first(&channels.paths.runtime_home, "chat", &binding).unwrap();
        for (id, name) in [
            ("legacy-a", "甲"),
            ("legacy-b", "乙"),
            ("legacy-c", "丙"),
            ("unselected-empty", "另一个空渠道"),
        ] {
            catalog.channels.insert(
                id.into(),
                Channel {
                    name: name.into(),
                    base: base.into(),
                    ..Channel::default()
                },
            );
        }
        let plan = json!(catalog
            .cc_switch_plan(&source, &selected, |id| id == default)
            .unwrap());
        assert_eq!(plan[0]["targetId"], default);
        assert_eq!(plan[0]["merge"].as_array().unwrap().len(), 3);
        assert_eq!(plan[0]["retain"].as_array().unwrap().len(), 2);
        assert!(catalog
            .import_channels(&source, &selected, &plan, |id| id == "legacy-b")
            .is_err());
        assert_eq!(catalog.channels.len(), 6);
        assert!(catalog
            .import_channels(&source, &selected, &plan, |id| id == default)
            .unwrap());
        channels.save(&catalog).unwrap();
        assert_eq!(catalog.channels.len(), 3);
        assert_eq!(catalog.default, default);
        assert_eq!(catalog.channels[&default].default_key, key);
        assert_eq!(catalog.channels[&default].keys[&key].value, "synthetic-key");
        assert_eq!(catalog.channels[&default].keys.len(), 4);
        assert_eq!(catalog.channels[&second].keys.len(), 1);
        assert!(catalog.channels.contains_key("unselected-empty"));
        let bindings = Channels::bindings(&channels.paths.runtime_home).unwrap();
        assert_eq!(
            Channels::binding(&bindings, "chat")
                .unwrap()
                .unwrap()
                .choice,
            binding
        );
    }

    #[test]
    fn cc_switch_reimport_reuses_first_empty_channel_and_preserves_pending_until_filled() {
        let dir = tempfile::tempdir().unwrap();
        let channels = local(dir.path());
        let path = dir.path().join("test.db");
        let db = cc_switch_db(&path);
        let base = "https://fixture.example/v1";
        for (id, name) in [("one", "甲"), ("two", "乙"), ("three", "丙")] {
            add_cc_source(
                &db,
                id,
                name,
                "base_url='https://fixture.example/v1'",
                Value::Null,
                "{}",
            );
        }
        let ids = ["one", "two", "three"].map(str::to_owned);
        let source = channels.cc_switch_rows(&path, Some(&ids), true).unwrap();
        let selected = json!(source);
        let mut catalog = Catalog::default();
        let mut original = Vec::new();
        for name in ["甲", "乙", "丙"] {
            let id = Uuid::new_v4().to_string();
            catalog.channels.insert(
                id.clone(),
                Channel {
                    name: name.into(),
                    base: base.into(),
                    ..Channel::default()
                },
            );
            original.push(id);
        }
        let target = &original[0];
        let plan = json!(catalog
            .cc_switch_plan(&source, &selected, |_| false)
            .unwrap());
        assert_eq!(plan[0]["targetId"], *target);
        assert_eq!(plan[0]["merge"].as_array().unwrap().len(), 2);
        assert!(catalog
            .import_channels(&source, &selected, &plan, |_| false)
            .unwrap());
        assert_eq!(catalog.channels.len(), 1);
        assert!(catalog.require(target).is_err());
        assert!(catalog.default.is_empty());
        channels.save(&catalog).unwrap();
        assert!(channels.manage(json!({"action":"enable"})).is_err());
        let pending = &catalog.channels[target].pending_keys;
        let keys: Vec<_> = pending.iter().enumerate().map(|(index, (id, name))| {
            json!({"id":id,"name":name,"key":if index == 0 { "manual-fixture" } else { "" }, "default":index == 0})
        }).collect();
        let visible = channels
            .manage(json!({"action":"save","id":target,"name":"甲","base":base,"keys":keys}))
            .unwrap();
        assert_eq!(visible["defaultId"], *target);
        let saved = channels.read().unwrap();
        assert_eq!(saved.channels[target].keys.len(), 1);
        assert_eq!(saved.channels[target].pending_keys.len(), 2);
        assert!(!visible.to_string().contains("manual-fixture"));
    }

    #[test]
    fn legacy_key_stays_with_existing_threads_after_adding_duplicates() {
        let dir = tempfile::tempdir().unwrap();
        let channels = local(dir.path());
        let id = Uuid::new_v4().to_string();
        let base = "https://legacy.example/v1";
        let old = json!({"channels":{(id.clone()):{"name":"已有","base":base,"key":"legacy-fixture"}},
            "token":"","previous":null,"default":id});
        let file = channels.paths.data_home.join("channels.json");
        write_private(&file, old.to_string().as_bytes()).unwrap();
        fs::create_dir_all(&channels.paths.runtime_home).unwrap();
        let db =
            Connection::open(channels.paths.runtime_home.join("channel-bindings.sqlite")).unwrap();
        db.execute_batch("CREATE TABLE bindings(thread TEXT PRIMARY KEY, channel TEXT NOT NULL)")
            .unwrap();
        db.execute("INSERT INTO bindings VALUES('old',?)", [&id])
            .unwrap();
        drop(db);
        let list = channels.manage(json!({"action":"list"})).unwrap();
        assert_eq!(list["channels"][0]["keys"][0]["bound"], 1);
        assert!(!list.to_string().contains("legacy-fixture"));
        assert_eq!(fs::read_to_string(&file).unwrap(), old.to_string());
        let mut change = json!({"action":"save","id":id,"name":"已有","base":base,"keys":[
            {"id":id,"name":"保留","key":""},
            {"name":"第二把","key":"legacy-fixture","default":true}
        ]});
        let saved = channels.manage(change.clone()).unwrap();
        let second = &saved["channels"][0]["keys"][1]["id"];
        assert_ne!(second, &id);
        assert!(!saved.to_string().contains("legacy-fixture"));
        assert!(channels.manage(change.clone()).is_err());
        change["keys"][1]["id"] = second.clone();
        change["keys"][1]["key"] = json!("second-fixture");
        channels.manage(change.clone()).unwrap();
        channels.manage(json!({"action":"enable"})).unwrap();
        let channels = local(dir.path());
        let token = channels.read().unwrap().token;
        let chat = |thread: &str| {
            Request::builder()
                .header(LOCAL_KEY, &token)
                .header("thread-id", thread)
                .body(Body::empty())
                .unwrap()
        };
        let (_, old_key, first_route, _) = channels.route(&chat("old")).unwrap();
        let (_, new_key, second_route, _) = channels.route(&chat("new")).unwrap();
        assert_eq!(old_key, "legacy-fixture");
        assert_eq!(new_key, "second-fixture");
        assert_eq!(
            channels.affected(&id, &change).unwrap().unwrap(),
            vec!["new"]
        );
        change["keys"][1]["key"] = json!("updated-fixture");
        channels.manage(change.clone()).unwrap();
        assert!(!first_route.unwrap().is_cancelled());
        assert!(second_route.unwrap().is_cancelled());
        assert_eq!(channels.route(&chat("new")).unwrap().1, "updated-fixture");
        change["keys"][0]["remove"] = json!(true);
        assert!(channels.manage(change.clone()).is_err());
        assert_eq!(channels.route(&chat("old")).unwrap().1, "legacy-fixture");
        channels.forget("old").unwrap();
        change["keys"][1]["key"] = json!("");
        channels.manage(change).unwrap();
        assert!(!fs::read_to_string(file).unwrap().contains("legacy-fixture"));
    }

    #[test]
    fn automatic_round_robin_is_per_chat_and_explicit_choices_are_checked() {
        let dir = tempfile::tempdir().unwrap();
        let channels = local(dir.path());
        let list=channels.manage(json!({"action":"save","name":"轮换","base":"https://keys.example/v1",
            "roundRobin":true,"keys":[{"name":"一","key":"fixture-a"},{"name":"二","key":"fixture-b","default":true}]})).unwrap();
        let channel = &list["channels"][0];
        let id = channel["id"].as_str().unwrap();
        let auto = Destination::automatic(id);
        let manual = Destination {
            channel_id: id.to_owned(),
            channel_key_id: Some(channel["keys"][1]["id"].as_str().unwrap().to_owned()),
        };
        let other = add(&channels, "其他", "https://other.example/v1");
        channels.manage(json!({"action":"enable"})).unwrap();
        let token = channels.read().unwrap().token;
        let chat = |thread: &str| {
            Request::builder()
                .header(LOCAL_KEY, &token)
                .header("thread-id", thread)
                .body(Body::empty())
                .unwrap()
        };
        let global = Request::builder()
            .header(LOCAL_KEY, &token)
            .uri("/codex-forward/v1/models")
            .body(Body::empty())
            .unwrap();
        assert_eq!(channels.route(&global).unwrap().1, "fixture-b");
        let options = channels.choices(None, None).unwrap();
        assert_eq!(options["channels"][0], json!({"id": id, "name":"轮换"}));
        let visible = options.to_string();
        assert!(!visible.contains("fixture-") && !visible.contains("keys.example"));
        assert!(channels.require_enabled(&manual).is_err());
        channels.check_destination(Some("first"), &auto).unwrap();
        Channels::bind_first(&channels.paths.runtime_home, "manual", &manual).unwrap();
        assert_eq!(channels.route(&chat("manual")).unwrap().1, "fixture-b");
        for _ in 0..2 {
            assert_eq!(channels.route(&chat("first")).unwrap().1, "fixture-a");
        }
        let channels = local(dir.path());
        assert_eq!(channels.route(&chat("second")).unwrap().1, "fixture-b");
        assert_eq!(channels.route(&chat("third")).unwrap().1, "fixture-a");
        let wrong = Destination {
            channel_id: other,
            channel_key_id: manual.channel_key_id.clone(),
        };
        assert!(channels.require_enabled(&wrong).is_err());
        assert!(channels.bind("first", &wrong, &auto).is_err());
        let route = channels.route(&chat("manual")).unwrap().2.unwrap();
        assert!(channels.bind("first", &manual, &auto).is_err());
        assert!(channels.bind("manual", &auto, &manual).is_err());
        assert!(!route.is_cancelled());
        assert_eq!(
            channels.choices(Some("manual"), None).unwrap()["channelKeyId"],
            channel["keys"][1]["id"]
        );
        channels.check_destination(Some("manual"), &manual).unwrap();
        assert!(channels.check_destination(Some("manual"), &auto).is_err());
        assert_eq!(channels.route(&chat("manual")).unwrap().1, "fixture-b");
        let next = Destination::automatic(&wrong.channel_id);
        assert!(channels.bind("manual", &next, &auto).is_err());
        channels.bind("manual", &next, &manual).unwrap();
        assert!(route.is_cancelled());
        assert!(channels.check_destination(Some("manual"), &manual).is_err());
        assert_eq!(
            channels.route(&chat("manual")).unwrap().0,
            "https://other.example/v1"
        );
        assert_eq!(channels.route(&chat("first")).unwrap().1, "fixture-a");
        assert_eq!(channels.route(&chat("third")).unwrap().1, "fixture-a");
    }

    #[test]
    fn order_validation_restart_and_stale_destination() {
        let dir = tempfile::tempdir().unwrap();
        let channels = local(dir.path());
        let first = add(&channels, "工作", "https://one.example/v1");
        let second = add(&channels, "个人", "https://two.example/v1");
        for base in [
            "https://one.example/v1/responses/",
            "https://one.example?key=example",
            "http://one.example/v1",
        ] {
            assert!(channels
                .manage(json!({"action":"save","name":"无效","base":base,"key":"test"}))
                .is_err());
        }
        let result = channels
            .manage_local(json!({"action":"enable"}), Some("instance".into()))
            .unwrap();
        assert_eq!(result["restart"], true);
        assert_eq!(
            channels.choices(None, Some("instance".into())).unwrap()["restart"],
            true
        );
        assert_eq!(
            channels.choices(None, Some("next".into())).unwrap()["restart"],
            false
        );
        channels
            .check_destination(Some("chat"), &Destination::automatic(&first))
            .unwrap();
        let list = channels
            .manage(json!({"action":"default","id":second}))
            .unwrap();
        assert_eq!(list["channels"][0]["id"], first);
        assert_eq!(list["channels"][1]["id"], second);
        assert!(channels
            .check_destination(None, &Destination::automatic(&first))
            .is_err());
        assert!(channels
            .check_destination(Some("chat"), &Destination::automatic(&first))
            .is_ok());
        assert!(channels
            .bind(
                "chat",
                &Destination::automatic(""),
                &Destination::automatic(&first)
            )
            .is_err());
        assert!(channels
            .bind(
                "chat",
                &Destination::automatic(&second),
                &Destination::automatic(&second)
            )
            .is_err());
        assert_eq!(channels.associated(&first).unwrap(), vec!["chat"]);
        channels
            .bind(
                "chat",
                &Destination::automatic(&second),
                &Destination::automatic(&first),
            )
            .unwrap();
        assert!(channels
            .check_destination(Some("chat"), &Destination::automatic(&first))
            .is_err());
        assert!(channels.associated(&first).unwrap().is_empty());
    }

    #[test]
    fn child_inherits_only_a_confirmed_parent_once() {
        let dir = tempfile::tempdir().unwrap();
        let channels = local(dir.path());
        let a = add(&channels, "工作", "https://one.example/v1");
        let b = add(&channels, "个人", "https://two.example/v1");
        channels.manage(json!({"action":"enable"})).unwrap();
        let state = Connection::open(channels.paths.codex_home.join("state_5.sqlite")).unwrap();
        state
            .execute_batch("CREATE TABLE threads(id TEXT, source TEXT, thread_source TEXT);")
            .unwrap();
        let source = json!({"subagent":{"thread_spawn":{"parent_thread_id":"parent"}}}).to_string();
        state
            .execute("INSERT INTO threads VALUES('child',?,'subagent')", [source])
            .unwrap();
        assert!(channels
            .check_destination(Some("child"), &Destination::automatic(&a))
            .is_err());
        channels
            .bind(
                "parent",
                &Destination::automatic(&b),
                &Destination::automatic(&a),
            )
            .unwrap();
        channels
            .check_destination(Some("child"), &Destination::automatic(&b))
            .unwrap();
        channels
            .bind(
                "parent",
                &Destination::automatic(&a),
                &Destination::automatic(&b),
            )
            .unwrap();
        assert_eq!(
            channels.choices(Some("child"), None).unwrap()["channelId"],
            b
        );
    }

    #[test]
    fn default_is_pinned_and_a_cache_id_cannot_route_chat_content() {
        let dir = tempfile::tempdir().unwrap();
        let channels = local(dir.path());
        let first = add(&channels, "first", "https://first.example/v1");
        let second = add(&channels, "second", "https://second.example/v1");
        channels.manage(json!({"action":"enable"})).unwrap();
        let token = channels.read().unwrap().token;
        let request = |path: &str| {
            Request::builder()
                .method("POST")
                .uri(format!("/codex-forward/v1/{path}"))
                .header(LOCAL_KEY, &token)
                .header("session-id", "cache-key")
        };
        let chat = |thread: &str| {
            request("responses")
                .header("thread-id", thread)
                .body(Body::empty())
                .unwrap()
        };
        let (url, _, route, _) = channels.route(&chat("a")).unwrap();
        assert_eq!(url, "https://first.example/v1");
        channels
            .manage(json!({"action":"default","id":second}))
            .unwrap();
        assert_eq!(channels.route(&chat("a")).unwrap().0, url);
        assert_eq!(
            channels.route(&chat("b")).unwrap().0,
            "https://second.example/v1"
        );
        let global = request("models?client=desktop")
            .method("GET")
            .body(Body::empty())
            .unwrap();
        assert_eq!(
            channels.route(&global).unwrap().0,
            "https://second.example/v1"
        );
        let no_thread = request("responses/compact").body(Body::empty()).unwrap();
        assert_eq!(channels.route(&no_thread).unwrap_err().status, 409);
        let duplicate = request("responses")
            .header("thread-id", "a")
            .header("thread-id", "b")
            .body(Body::empty())
            .unwrap();
        assert!(channels.route(&duplicate).is_err());
        assert_eq!(
            channels.choices(Some("a"), None).unwrap()["channelId"],
            first
        );
        channels
            .bind(
                "a",
                &Destination::automatic(&second),
                &Destination::automatic(&first),
            )
            .unwrap();
        assert!(route.unwrap().is_cancelled());
        assert_eq!(
            channels.route(&chat("a")).unwrap().0,
            "https://second.example/v1"
        );
        channels.forget("a").unwrap();
        assert!(channels.choices(Some("a"), None).unwrap()["channelId"].is_null());
        channels.manage(json!({"action":"disable"})).unwrap();
        assert!(channels.route(&chat("b")).is_err());
    }

    #[test]
    fn websocket_preserves_the_original_upgrade_token_without_other_hop_headers() {
        for token in ["Upgrade", "upgrade", "keep-alive, Upgrade, x-local"] {
            let mut headers = HeaderMap::new();
            headers.insert(header::CONNECTION, token.parse().unwrap());
            headers.insert(header::UPGRADE, "websocket".parse().unwrap());
            headers.insert("x-local", "fixture".parse().unwrap());
            strip_transport_headers(&mut headers, true);
            assert_eq!(headers[header::UPGRADE], "websocket");
            if token.contains(',') {
                assert_eq!(headers[header::CONNECTION], "Upgrade");
                assert!(!headers.contains_key("x-local"));
            } else {
                assert_eq!(headers[header::CONNECTION], token);
                assert_eq!(headers["x-local"], "fixture");
            }
        }
    }

    #[test]
    fn forward_uses_original_transport_and_guards_legacy_config() {
        for (original, enabled) in [
            ("", true),
            ("model_provider='openai'\n", true),
            (
                "model_provider='custom'\n[model_providers.custom]\nsupports_websockets=true\n",
                true,
            ),
            (
                "model_provider='custom'\n[model_providers.custom]\nsupports_websockets=false\n",
                false,
            ),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let channels = local(dir.path());
            let path = channels.paths.codex_home.join("config.toml");
            write_private(&path, original.as_bytes()).unwrap();
            add(&channels, "one", "https://example.org/v1");
            channels.manage(json!({"action":"enable"})).unwrap();
            let active = fs::read_to_string(&path).unwrap();
            let mut doc = active.parse::<DocumentMut>().unwrap();
            let mut catalog = channels.read().unwrap();
            let builtin = !original.contains("custom");
            assert_eq!(
                doc["model_providers"][PROVIDER]["name"].as_str(),
                Some(if builtin { "OpenAI" } else { "Codex Mobile" })
            );
            assert_eq!(
                doc["model_providers"][PROVIDER]["supports_websockets"].as_bool(),
                Some(enabled)
            );
            channels.verify_provider(&doc, &catalog).unwrap();
            doc["model_providers"][PROVIDER]["supports_websockets"] = value(!enabled);
            assert!(channels.verify_provider(&doc, &catalog).is_err());
            catalog.forward_provider = None;
            doc["model_providers"][PROVIDER]["name"] = value("Codex Mobile");
            doc["model_providers"][PROVIDER]["supports_websockets"] = value(true);
            write_private(&path, doc.to_string().as_bytes()).unwrap();
            channels.save(&catalog).unwrap();
            channels.manage(json!({"action":"disable"})).unwrap();
            let restored = fs::read_to_string(path).unwrap();
            assert!(!restored.contains(PROVIDER));
            assert_eq!(
                toml::from_str::<toml::Table>(&restored).unwrap(),
                toml::from_str::<toml::Table>(original).unwrap()
            );
        }
    }

    #[test]
    fn config_round_trip_and_manual_edits() {
        let dir = tempfile::tempdir().unwrap();
        let channels = local(dir.path());
        let path = channels.paths.codex_home.join("config.toml");
        write_private(
            &path,
            b"# keep\nmodel_provider = 'prior'\n[model_providers.prior]\nname = 'original'\n",
        )
        .unwrap();
        let id = add(&channels, "one", "https://example.org/v1");
        assert!(channels.choices(None, None).unwrap().is_null());
        assert!(channels
            .manage(
                json!({"action":"save","id":id,"name":"one","base":"https://other.example.org/v1"})
            )
            .is_err());
        channels.manage(json!({"action":"enable"})).unwrap();
        let active = fs::read_to_string(&path).unwrap();
        assert!(active.contains("codex-forward/v1"));
        assert!(active.contains("supports_websockets = false"));
        assert_eq!(
            active.parse::<DocumentMut>().unwrap()["model_providers"][PROVIDER]["name"].as_str(),
            Some("original")
        );
        assert!(!active.contains("synthetic-key"));
        assert!(channels.route(&Request::new(Body::empty())).is_err());
        let modified = active.replace("4319", "4419");
        write_private(&path, modified.as_bytes()).unwrap();
        assert_eq!(channels.choices(None, None).unwrap()["conflict"], true);
        assert!(channels
            .require_enabled(&Destination::automatic(&id))
            .is_err());
        assert!(channels.manage(json!({"action":"disable"})).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), modified);
        write_private(&path, active.as_bytes()).unwrap();
        channels.manage(json!({"action":"disable"})).unwrap();
        let restored = fs::read_to_string(path).unwrap();
        assert!(restored.contains("# keep") && !restored.contains("codex-forward"));
        let parsed = restored.parse::<DocumentMut>().unwrap();
        assert_eq!(parsed["model_provider"].as_str(), Some("prior"));
        assert_eq!(
            parsed["model_providers"]["prior"]["name"].as_str(),
            Some("original")
        );
    }

    async fn upstream(name: &'static str) -> (String, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/v1", listener.local_addr().unwrap());
        let app = Router::new().fallback(move |r: Request<Body>| async move {
            assert_eq!(r.method(), "PATCH");
            assert_eq!(
                r.uri().path_and_query().unwrap().as_str(),
                "/v1/custom/abc%2Fdef?k=1&k=2"
            );
            assert_eq!(r.headers()["authorization"], "Bearer synthetic-key");
            assert_eq!(r.headers()["x-test"], "pass");
            assert_eq!(r.headers()["version"], "explicit");
            assert!(!r.headers().contains_key(LOCAL_KEY));
            Response::builder()
                .status(429)
                .header("x-target", name)
                .header("retry-after", "3")
                .body(r.into_body())
                .unwrap()
        });
        (
            base,
            tokio::spawn(async move { axum::serve(listener, app).await.unwrap() }),
        )
    }

    #[tokio::test]
    async fn streams_without_waiting_for_the_last_event_or_rewriting_json() {
        use futures_util::StreamExt;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/v1", listener.local_addr().unwrap());
        let body = b"{ \"model\" : \"same-id\", \"stream\":true, \"input\":[] }\r\n";
        let (finish, pending) = tokio::sync::watch::channel(false);
        let upstream = Router::new().fallback(move |request: Request<Body>| {
            let mut pending = pending.clone();
            async move {
                assert_eq!(request.uri().path(), "/v1/responses");
                assert_eq!(request.headers()["version"], "1.2.3-alpha.1");
                assert_eq!(
                    &to_bytes(request.into_body(), 1024).await.unwrap()[..],
                    body
                );
                let stream = tokio_stream::once(Ok::<_, std::io::Error>("data: first\n\n")).chain(
                    futures_util::stream::once(async move {
                        pending.changed().await.unwrap();
                        Ok("data: last\n\n")
                    }),
                );
                Response::builder()
                    .header("content-type", "text/event-stream")
                    .body(Body::from_stream(stream))
                    .unwrap()
            }
        });
        let server = tokio::spawn(async move { axum::serve(listener, upstream).await.unwrap() });
        let dir = tempfile::tempdir().unwrap();
        let channels = local(dir.path());
        add(&channels, "sse", &base);
        channels.manage(json!({"action":"enable"})).unwrap();
        let request = Request::builder()
            .uri("/codex-forward/v1/responses")
            .method("POST")
            .header(LOCAL_KEY, channels.read().unwrap().token)
            .header("thread-id", "stream")
            .header("user-agent", "fixture/1.2.3-alpha.1 (synthetic)")
            .body(Body::from(body.as_slice()))
            .unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            let response = channels.forward(request).await.unwrap();
            assert_eq!(response.headers()["content-type"], "text/event-stream");
            let mut events = response.into_body().into_data_stream();
            let mut received = Vec::new();
            while received.len() < b"data: first\n\n".len() {
                received.extend_from_slice(&events.next().await.unwrap().unwrap());
            }
            assert_eq!(received, b"data: first\n\n");
            finish.send(true).unwrap();
            while let Some(chunk) = events.next().await {
                received.extend_from_slice(&chunk.unwrap());
            }
            assert_eq!(received, b"data: first\n\ndata: last\n\n");
        })
        .await
        .unwrap();
        server.abort();
    }

    #[tokio::test]
    async fn independent_threads_keep_octets_and_status() {
        let (first, one) = upstream("first").await;
        let (second, two) = upstream("second").await;
        let dir = tempfile::tempdir().unwrap();
        let channels = local(dir.path());
        let a = add(&channels, "one", &first);
        let b = add(&channels, "two", &second);
        channels.manage(json!({"action":"enable"})).unwrap();
        channels
            .bind(
                "chat-a",
                &Destination::automatic(&a),
                &Destination::automatic(&a),
            )
            .unwrap();
        Channels::bind_first(
            &channels.paths.runtime_home,
            "chat-b",
            &Destination::automatic(&b),
        )
        .unwrap();
        assert!(channels.manage(json!({"action":"delete","id":b})).is_err());
        let channels = local(dir.path());
        let catalog = channels.read().unwrap();
        let send = |thread: &str| {
            channels.forward(
                Request::builder()
                    .method("PATCH")
                    .uri("/codex-forward/v1/custom/abc%2Fdef?k=1&k=2")
                    .header(LOCAL_KEY, &catalog.token)
                    .header("thread-id", thread)
                    .header("authorization", "Bearer original")
                    .header("x-test", "pass")
                    .header("version", "explicit")
                    .header("user-agent", "fixture/2.0.0")
                    .body(Body::from(vec![0, 255, 13, 10, 32]))
                    .unwrap(),
            )
        };
        let (left, right) = tokio::join!(send("chat-a"), send("chat-b"));
        for (response, target) in [(left.unwrap(), "first"), (right.unwrap(), "second")] {
            assert_eq!(response.status(), 429);
            assert_eq!(response.headers()["x-target"], target);
            assert_eq!(response.headers()["retry-after"], "3");
            assert_eq!(
                &to_bytes(response.into_body(), 128).await.unwrap()[..],
                &[0, 255, 13, 10, 32]
            );
        }
        one.abort();
        two.abort();
    }
}
