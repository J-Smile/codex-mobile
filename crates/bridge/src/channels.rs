mod cc_switch;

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
use rusqlite::{Connection, OptionalExtension};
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

pub(crate) fn uses_channel(thread: &Value, received: bool) -> bool {
    thread["usesChannel"]
        .as_bool()
        .or_else(|| {
            thread["modelProvider"]
                .as_str()
                .map(|name| name == PROVIDER)
        })
        .unwrap_or(received)
}

#[derive(Serialize, Deserialize)]
struct Channel {
    name: String,
    base: String,
    key: String,
}

#[derive(Default, Serialize, Deserialize)]
struct Catalog {
    channels: IndexMap<String, Channel>,
    #[serde(default)]
    restart_from: Option<String>,
    default: String,
    token: String,
    previous: Option<String>,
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
        let db = Connection::open(directory.join("channel-bindings.sqlite"))?;
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS bindings(thread TEXT PRIMARY KEY, channel TEXT NOT NULL)",
        )?;
        Ok(db)
    }

    pub(crate) fn bind_first(directory: &Path, thread: &str, channel: &str) -> Result<()> {
        Self::bindings(directory)?.execute(
            "INSERT INTO bindings(thread,channel) VALUES(?1,?2)",
            [thread, channel],
        )?;
        Ok(())
    }

    fn binding(&self, thread: Option<&str>) -> Result<Option<String>> {
        let Some(thread) = thread else {
            return Ok(None);
        };
        Self::bindings(&self.paths.runtime_home)?
            .query_row(
                "SELECT channel FROM bindings WHERE thread=?1",
                [thread],
                |row| row.get(0),
            )
            .optional()
            .map_err(Into::into)
    }

    // 仅在独立子对话的首次请求读取官方归属。后续始终以子对话自身的绑定为准。
    fn initial_channel(&self, thread: &str, catalog: &Catalog) -> Result<String> {
        let path = self.paths.codex_home.join("state_5.sqlite");
        if !path.try_exists()? {
            return Ok(catalog.default.clone());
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
                return self
                    .binding(parent)?
                    .ok_or_else(|| BridgeError::new(409, "无法确认子对话渠道，未转发。"));
            }
        }
        Ok(catalog.default.clone())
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
        Ok(data
            .map(serde_json::from_value)
            .transpose()?
            .unwrap_or_default())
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
        // 读取外部数据库时不持有转发锁，避免影响正在运行的聊天。
        let source = if change["action"] == "ccSwitch" {
            let home =
                dirs::home_dir().ok_or_else(|| BridgeError::unavailable("无法找到用户目录。"))?;
            self.cc_switch_rows(&home.join(".cc-switch/cc-switch.db"))?
        } else {
            Vec::new()
        };
        let mut routes = self.routes.lock().unwrap();
        let mut catalog = self.read()?;
        if change["action"] == "ccSwitch" && change.get("selected").is_none() {
            return Ok(catalog.preview_channels(source));
        }
        let db = Self::bindings(&self.paths.runtime_home)?;
        let mut counts = db.prepare("SELECT channel,count(*) FROM bindings GROUP BY channel")?;
        let counts = counts
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
            })?
            .collect::<rusqlite::Result<BTreeMap<_, _>>>()?;
        let field = |name: &str| change[name].as_str().unwrap_or("").trim();
        let id = field("id");
        match field("action") {
            "list" => {}
            "ccSwitch" => {
                catalog.import_channels(&source, &change["selected"])?;
                self.save(&catalog)?;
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
                let mut key = field("key").to_owned();
                if key.is_empty() {
                    key = catalog
                        .channels
                        .get(&id)
                        .filter(|entry| entry.base == base && !entry.key.is_empty())
                        .ok_or_else(|| BridgeError::invalid("新渠道或修改地址时请填写 API Key。"))?
                        .key
                        .clone();
                }
                if !key.bytes().all(|b| b.is_ascii_graphic()) {
                    return Err(BridgeError::invalid("请检查 API Key。"));
                }
                if counts.contains_key(&id) && catalog.channels[&id].base != base {
                    return Err(BridgeError::new(
                        409,
                        "此渠道已有绑定的对话。如需更换地址，请添加新渠道后在对话中选择。",
                    ));
                }
                let replaced = if catalog
                    .channels
                    .get(&id)
                    .is_some_and(|c| c.key != key || c.base != base)
                {
                    self.associated(&id)?
                } else {
                    vec![]
                };
                catalog.channels.insert(
                    id.clone(),
                    Channel {
                        name: name.to_owned(),
                        base: base.to_owned(),
                        key,
                    },
                );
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
                        .any(|(other, c)| other != id && !c.key.is_empty())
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
                json!({
                    "id":id,"name":c.name,"base":c.base,"needsKey":c.key.is_empty(),
                    "bound":counts.get(id).copied().unwrap_or_default()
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
        if catalog.token.is_empty()
            || doc.get("model_provider").and_then(|v| v.as_str()) != Some(PROVIDER)
            || entry.len() != 5
            || entry.get("name").and_then(|v| v.as_str()) != Some("Codex Mobile")
            || entry.get("base_url").and_then(|v| v.as_str()) != Some(base.as_str())
            || entry.get("wire_api").and_then(|v| v.as_str()) != Some("responses")
            || entry.get("supports_websockets").and_then(|v| v.as_bool()) != Some(true)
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
            catalog.previous = previous;
            let mut provider = Table::new();
            provider["name"] = value("Codex Mobile");
            provider["base_url"] = value(base);
            provider["wire_api"] = value("responses");
            provider["supports_websockets"] = value(true);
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
    ) -> Result<(String, String, Option<CancellationToken>)> {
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
        let (channel, route) = match ids.next() {
            Some(raw) => {
                let id = raw
                    .to_str()
                    .ok()
                    .filter(|v| !v.is_empty() && !v.contains(',') && ids.next().is_none())
                    .ok_or_else(|| BridgeError::invalid("聊天标识无效，未转发。"))?;
                let channel = if let Some(binding) = self.binding(Some(id))? {
                    catalog.require(&binding)?
                } else {
                    let initial = self.initial_channel(id, &catalog)?;
                    let channel = catalog.require(&initial)?;
                    Self::bind_first(&self.paths.runtime_home, id, &initial)?;
                    channel
                };
                let route = routes.entry(id.to_owned()).or_default().clone();
                (channel, Some(route))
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
                (catalog.require(&catalog.default)?, None)
            }
            None => {
                return Err(BridgeError::new(
                    409,
                    "请求缺少官方聊天标识，无法确认渠道，未转发。",
                ))
            }
        };
        Ok((channel.base.clone(), channel.key.clone(), route))
    }

    pub(crate) async fn forward(&self, mut request: Request<Body>) -> Result<Response<Body>> {
        let (base, key, route) = self.route(&request)?;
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
            .filter(|(_, c)| !c.key.is_empty())
            .map(|(id, c)| json!({"id":id,"name":c.name}))
            .collect();
        Ok(
            json!({"channels":rows,"defaultId":catalog.default,"channelId":self.binding(thread)?,
            "restart":catalog.awaiting_restart(instance.as_deref()) && routes.is_empty(),
            "received":thread.is_some_and(|id| routes.contains_key(id)),
            "conflict":self.check_config(&catalog).is_err()}),
        )
    }

    pub(crate) fn enabled(&self) -> bool {
        self.read().is_ok_and(|catalog| !catalog.token.is_empty())
    }

    // 只核对界面展示过的收件方。进入投递账本后再检查，已确认的操作仍能读取原回执。
    pub(crate) fn check_destination(&self, thread: Option<&str>, expected: &str) -> Result<()> {
        let _guard = self.routes.lock().unwrap();
        let catalog = self.read()?;
        let current = self.binding(thread)?;
        let destination = match (current.as_deref(), thread) {
            (Some(id), _) => id.to_owned(),
            (None, Some(thread)) => self.initial_channel(thread, &catalog)?,
            (None, None) => catalog.default.clone(),
        };
        if catalog.token.is_empty() || destination != expected {
            return Err(BridgeError::new(409, "渠道已变更，请确认后再发送。"));
        }
        self.check_config(&catalog)?;
        catalog.require(expected)?;
        if let Some(id) = thread.filter(|_| current.is_none()) {
            Self::bind_first(&self.paths.runtime_home, id, expected)?;
        }
        Ok(())
    }

    pub(crate) fn require_enabled(&self, id: &str) -> Result<()> {
        let _guard = self.routes.lock().unwrap();
        let catalog = self.read()?;
        if catalog.token.is_empty() {
            return Err(BridgeError::invalid("本机转发已关闭，请重新选择。"));
        }
        self.check_config(&catalog)?;
        catalog.require(id)?;
        Ok(())
    }

    pub(crate) fn bind(&self, thread: &str, id: &str, expected: &str) -> Result<()> {
        let mut routes = self.routes.lock().unwrap();
        let catalog = self.read()?;
        if catalog.token.is_empty() {
            return Err(BridgeError::invalid("本机转发已关闭。"));
        }
        self.check_config(&catalog)?;
        catalog.require(id)?;
        let mut db = Self::bindings(&self.paths.runtime_home)?;
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let binding: Option<String> = tx
            .query_row(
                "SELECT channel FROM bindings WHERE thread=?",
                [thread],
                |row| row.get(0),
            )
            .optional()?;
        if binding.as_deref().unwrap_or(&catalog.default) != expected {
            return Err(BridgeError::new(409, "当前渠道已变更，请重新选择。"));
        }
        tx.execute("INSERT INTO bindings(thread,channel) VALUES(?1,?2) ON CONFLICT(thread) DO UPDATE SET channel=excluded.channel", [thread,id])?;
        tx.commit()?;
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
        if channel.key.is_empty() {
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
    if upgrade {
        headers.insert(
            header::CONNECTION,
            header::HeaderValue::from_static("upgrade"),
        );
    } else {
        headers.remove(header::CONNECTION);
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

    #[test]
    fn cc_switch_only_previews_compatible_codex_metadata() {
        let dir = tempfile::tempdir().unwrap();
        let channels = local(dir.path());
        let path = dir.path().join("test.db");
        assert!(channels.cc_switch_rows(&path).is_err());
        assert!(!path.exists());
        let db = Connection::open(&path).unwrap();
        db.execute_batch(
            "CREATE TABLE providers(id INTEGER PRIMARY KEY, name TEXT, app_type TEXT, sort_index INTEGER, settings_config TEXT, meta TEXT);
             INSERT INTO providers VALUES(1, '其他', 'claude', 0, '{}', '{}');
             INSERT INTO providers VALUES(2, '异常', 'codex', 5, '{', '{}');",
        )
        .unwrap();
        let config = r#"model_provider = "chosen"
[model_providers.unused]
base_url = "https://unused.example/v1"
[model_providers.chosen]
base_url = "https://chosen.example/v1/"
wire_api = "responses"
"#;
        for (index, name, text, meta) in [
            (1, "工作", config, "{}"),
            (2, "备用", "base_url='https://other.example/v1'", "{}"),
            (3, "其他协议", config, r#"{"apiFormat":"openai_chat"}"#),
            (
                4,
                "带参数",
                "base_url='https://one.example/v1?private=omit'",
                "{}",
            ),
            (6, "工作", config, "{}"),
            (7, "本服务", "base_url='http://127.0.0.1:4319/v1'", "{}"),
        ] {
            let settings = json!({"config":text,"auth":{"example":"fixture-private"}});
            db.execute(
                "INSERT INTO providers(name,app_type,sort_index,settings_config,meta) VALUES(?,'codex',?,?,?)",
                rusqlite::params![name,index,settings.to_string(),meta],
            )
            .unwrap();
        }
        drop(db);
        let before = fs::read(&path).unwrap();
        let rows = channels.cc_switch_rows(&path).unwrap();
        let preview = Catalog::default().preview_channels(rows);
        assert_eq!(preview.as_array().unwrap().len(), 7);
        assert_eq!(preview[0]["base"], "https://chosen.example/v1");
        assert_eq!(preview[1]["base"], "https://other.example/v1");
        assert!(preview[0]["reason"].is_null());
        assert!(preview.as_array().unwrap()[2..]
            .iter()
            .all(|row| row["reason"].is_string()));
        for excluded in [
            "unused.example",
            "fixture-private",
            "private=omit",
            "127.0.0.1",
        ] {
            assert!(!preview.to_string().contains(excluded));
        }
        assert_eq!(fs::read(&path).unwrap(), before);
        assert!(!channels.paths.data_home.join("channels.json").exists());
    }

    #[test]
    fn cc_switch_import_needs_a_key_before_routing_and_keeps_existing_bindings() {
        let dir = tempfile::tempdir().unwrap();
        let channels = local(dir.path());
        let source = || {
            ["one", "two", "three"].map(|name| {
                channels.cc_switch_candidate(
                    name,
                    &format!("base_url='https://{name}.example/v1'"),
                    None,
                )
            })
        };
        let rows = source();
        let selected = json!([rows[0], rows[1]]);
        let mut catalog = Catalog::default();
        let mut stale = selected.clone();
        stale[1]["base"] = json!("https://stale.example");
        assert!(catalog.import_channels(&rows, &stale).is_err());
        assert!(channels.read().unwrap().channels.is_empty());
        let mut catalog = channels.read().unwrap();
        catalog.import_channels(&rows, &selected).unwrap();
        channels.save(&catalog).unwrap();
        let list = channels.manage(json!({"action":"list"})).unwrap();
        assert_eq!(list["enabled"], false);
        assert_eq!(list["defaultId"], "");
        assert_eq!(list["channels"].as_array().unwrap().len(), 2);
        assert_eq!(list["channels"][0]["needsKey"], true);
        assert!(channels.manage(json!({"action":"enable"})).is_err());
        let pending = &list["channels"][0]["id"];
        let ready = &list["channels"][1]["id"];
        assert!(channels
            .manage(json!({"action":"default","id":pending}))
            .is_err());
        let mut save =
            json!({"action":"save","id":ready,"name":"two","base":"https://two.example/v1"});
        assert!(channels.manage(save.clone()).is_err());
        save["key"] = json!("synthetic-only");
        assert_eq!(channels.manage(save).unwrap()["defaultId"], *ready);
        channels.manage(json!({"action":"enable"})).unwrap();
        let choices = channels.choices(None, None).unwrap();
        assert_eq!(choices["channels"].as_array().unwrap().len(), 1);
        assert_eq!(choices["channels"][0]["id"], *ready);
        let first = ready.as_str().unwrap();
        channels.check_destination(Some("chat"), first).unwrap();
        assert!(channels
            .bind("chat", pending.as_str().unwrap(), first)
            .is_err());
        let mut catalog = channels.read().unwrap();
        assert!(catalog.preview_channels(source().into())[0]["reason"].is_string());
        assert!(catalog.import_channels(&rows, &selected).is_err());
        catalog.import_channels(&rows, &json!([rows[2]])).unwrap();
        channels.save(&catalog).unwrap();
        assert_eq!(channels.read().unwrap().default, first);
        assert_eq!(channels.associated(first).unwrap(), vec!["chat"]);
        channels
            .manage(json!({"action":"delete","id":pending}))
            .unwrap();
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
        channels.check_destination(Some("chat"), &first).unwrap();
        let list = channels
            .manage(json!({"action":"default","id":second}))
            .unwrap();
        assert_eq!(list["channels"][0]["id"], first);
        assert_eq!(list["channels"][1]["id"], second);
        assert!(channels.check_destination(None, &first).is_err());
        assert!(channels.check_destination(Some("chat"), &first).is_ok());
        assert!(channels.bind("chat", "", &first).is_err());
        assert!(channels.bind("chat", &second, &second).is_err());
        assert_eq!(channels.associated(&first).unwrap(), vec!["chat"]);
        channels.bind("chat", &second, &first).unwrap();
        assert!(channels.check_destination(Some("chat"), &first).is_err());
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
        assert!(channels.check_destination(Some("child"), &a).is_err());
        channels.bind("parent", &b, &a).unwrap();
        channels.check_destination(Some("child"), &b).unwrap();
        channels.bind("parent", &a, &b).unwrap();
        assert_eq!(channels.binding(Some("child")).unwrap(), Some(b));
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
        let (url, _, route) = channels.route(&chat("a")).unwrap();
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
        channels.bind("a", &second, &first).unwrap();
        assert!(route.unwrap().is_cancelled());
        assert_eq!(
            channels.route(&chat("a")).unwrap().0,
            "https://second.example/v1"
        );
        channels.forget("a").unwrap();
        assert!(channels.binding(Some("a")).unwrap().is_none());
        channels.manage(json!({"action":"disable"})).unwrap();
        assert!(channels.route(&chat("b")).is_err());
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
        assert!(!active.contains("synthetic-key"));
        assert!(channels.route(&Request::new(Body::empty())).is_err());
        let modified = active.replace("4319", "4419");
        write_private(&path, modified.as_bytes()).unwrap();
        assert_eq!(channels.choices(None, None).unwrap()["conflict"], true);
        assert!(channels.require_enabled(&id).is_err());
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
        channels.bind("chat-a", &a, &a).unwrap();
        Channels::bind_first(&channels.paths.runtime_home, "chat-b", &b).unwrap();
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
