mod accounts;
mod desktop_approval;
mod desktop_link;
mod login;
mod passkeys;
mod workspace;

use accounts::{digest, random_key, Account, ListedDesktop, SessionKey, SESSION_SECONDS};
pub use accounts::{AccountKeys, Accounts};
use axum::{
    body::Bytes,
    extract::{DefaultBodyLimit, Path, State},
    http::{header, HeaderMap, Method, StatusCode, Uri},
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse, Response,
    },
    routing::{delete, get, post},
    Json, Router,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use futures_util::{Stream, StreamExt};
pub use login::LoginConfig;
use serde::{Deserialize, Serialize};
use std::{
    collections::{hash_map::Entry, HashMap},
    convert::Infallible,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::{broadcast, mpsc};
use tokio_stream::wrappers::ReceiverStream;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const MAX_BATCH_BYTES: usize = 8 * (65_535 + 2);
const MAX_SESSIONS: usize = 32;
const STREAM_LIFETIME: Duration = Duration::from_secs(15);
const MOBILE_FLUSH_DELAY: Duration = Duration::from_millis(100);
const SESSION_HEADER: &str = "x-codex-relay-session";
const DESKTOP_NAME_HEADER: &str = "x-codex-desktop-name";
const ACCOUNT_COOKIE: &str = "__Host-codex-relay";
type DesktopKey = (String, String);
type OnlineDesktops = Arc<Mutex<HashMap<DesktopKey, Arc<Desktop>>>>;

#[derive(Clone)]
enum AccountChange {
    Directory(String),
    SessionClosed(SessionKey),
}

#[derive(Clone)]
struct Relay {
    origin: Arc<str>,
    accounts: Arc<Accounts>,
    passkeys: Option<Arc<passkeys::Passkeys>>,
    approvals: desktop_approval::Approvals,
    desktop_links: desktop_link::DesktopLinks,
    login: Arc<login::Login>,
    online: OnlineDesktops,
    account_changes: broadcast::Sender<AccountChange>,
}

struct Desktop {
    events: mpsc::Sender<DesktopEvent>,
    workspace: bool,
    sessions: Mutex<MobileSessions>,
    closed: CancellationToken,
}

#[derive(Default)]
struct MobileSessions {
    active: HashMap<Uuid, MobileSession>,
    pending: HashMap<Uuid, PendingStream>,
}

struct PendingStream {
    key: SessionKey,
    source_desktop: Option<String>,
    peer: Option<String>,
    expires: Instant,
}

struct MobileSession {
    sender: mpsc::Sender<Bytes>,
    key: SessionKey,
    source_desktop: Option<String>,
    closed: CancellationToken,
    uploads: CancellationToken,
}

impl Drop for MobileSession {
    fn drop(&mut self) {
        // 显式关闭仍让SSE排空已提交帧，只取消尚未完成的上行HTTP读取。
        self.uploads.cancel();
    }
}

enum DesktopEvent {
    Open(Uuid, Option<String>),
    Batch(Uuid, Bytes),
    Close(Uuid),
    Approval { request: Uuid, proof: String },
}

struct DesktopRegistration {
    relay: Relay,
    key: DesktopKey,
    desktop: Arc<Desktop>,
}

impl Drop for DesktopRegistration {
    fn drop(&mut self) {
        self.desktop.closed.cancel();
        let mut online = self.relay.online.lock().unwrap();
        if online
            .get(&self.key)
            .is_some_and(|current| Arc::ptr_eq(current, &self.desktop))
        {
            online.remove(&self.key);
            self.relay.directory_changed(self.key.0.clone());
        }
    }
}

struct MobileRegistration {
    desktop: Arc<Desktop>,
    session: Uuid,
    close: Option<mpsc::OwnedPermit<DesktopEvent>>,
}

impl Drop for MobileRegistration {
    fn drop(&mut self) {
        let registered = self
            .desktop
            .sessions
            .lock()
            .unwrap()
            .active
            .remove(&self.session);
        if registered.is_some() && !self.desktop.closed.is_cancelled() {
            self.close
                .take()
                .unwrap()
                .send(DesktopEvent::Close(self.session));
        }
    }
}

fn valid_id(id: &str) -> bool {
    id.len() == 64
        && id
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

fn valid_desktop_name(name: &str) -> bool {
    !name.trim().is_empty() && name.chars().count() <= 48 && !name.chars().any(char::is_control)
}

fn bearer_token(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(header::AUTHORIZATION)?
        .to_str()
        .ok()?
        .strip_prefix("Bearer ")
}

fn session_id(headers: &HeaderMap) -> Result<Uuid, StatusCode> {
    headers
        .get(SESSION_HEADER)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| Uuid::parse_str(value).ok())
        .ok_or(StatusCode::BAD_REQUEST)
}

impl Relay {
    fn desktop_key(&self, headers: &HeaderMap, id: String) -> Result<DesktopKey, StatusCode> {
        let token = bearer_token(headers)
            .filter(|value| {
                value
                    .strip_prefix("cm_desktop_")
                    .or_else(|| value.strip_prefix("cm_device_"))
                    .is_some_and(valid_key)
                    && valid_id(&id)
            })
            .ok_or(StatusCode::FORBIDDEN)?;
        let owner = self
            .accounts
            .desktop_owner(token, &id)
            .map_err(database_error)?
            .ok_or(StatusCode::FORBIDDEN)?;
        Ok((owner, id))
    }

    fn mobile_allowed(&self, headers: &HeaderMap) -> bool {
        let origin = headers
            .get(header::ORIGIN)
            .and_then(|origin| origin.to_str().ok());
        origin == Some(&self.origin) || origin == Some(self.login.config.origin.as_str())
    }

    fn mobile_session(&self, key: SessionKey) -> Result<(Account, u64), StatusCode> {
        self.accounts
            .session(key)
            .map_err(database_error)?
            .ok_or(StatusCode::UNAUTHORIZED)
    }

    fn desktop(&self, key: &DesktopKey) -> Result<Arc<Desktop>, StatusCode> {
        self.online
            .lock()
            .unwrap()
            .get(key)
            .cloned()
            .ok_or(StatusCode::NOT_FOUND)
    }

    fn account_view(&self, account: Account, key: SessionKey) -> Result<AccountView, StatusCode> {
        let mut desktops = self
            .accounts
            .desktops(&account.id)
            .map_err(database_error)?;
        let online = self.online.lock().unwrap();
        for desktop in &mut desktops {
            desktop.online = online.contains_key(&(account.id.clone(), desktop.id.clone()));
        }
        drop(online);
        let has_passkey = self
            .accounts
            .has_passkey(&account.id)
            .map_err(database_error)?;
        Ok(AccountView {
            account,
            desktops,
            has_passkey,
            account_events: true,
            source_desktop_id: self.accounts.device_session(key).map_err(database_error)?,
        })
    }

    fn signed_in(
        &self,
        account: Account,
        key: &str,
        previous: Option<SessionKey>,
    ) -> Result<Response, StatusCode> {
        if let Some(previous) = previous {
            self.close_session(previous);
        }
        Ok((
            [
                (
                    header::SET_COOKIE,
                    secure_cookie(ACCOUNT_COOKIE, key, SESSION_SECONDS),
                ),
                (header::CACHE_CONTROL, "private, no-store".parse().unwrap()),
            ],
            Json(self.account_view(account, digest(key))?),
        )
            .into_response())
    }

    fn directory_changed(&self, owner: String) {
        let _ = self.account_changes.send(AccountChange::Directory(owner));
    }

    fn close_session(&self, key: SessionKey) {
        let _ = self.account_changes.send(AccountChange::SessionClosed(key));
        let online = self.online.lock().unwrap();
        for desktop in online.values() {
            let mut sessions = desktop.sessions.lock().unwrap();
            sessions.pending.retain(|_, stream| stream.key != key);
            for session in sessions.active.values() {
                if session.key == key {
                    session.closed.cancel();
                }
            }
        }
    }
}

fn database_error(error: rusqlite::Error) -> StatusCode {
    eprintln!("Codex Mobile account database: {error}");
    StatusCode::INTERNAL_SERVER_ERROR
}

fn valid_key(key: &str) -> bool {
    key.len() == 43
        && key
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-_".contains(&byte))
}

fn session_key(headers: &HeaderMap) -> Option<SessionKey> {
    cookie_key(headers, ACCOUNT_COOKIE)
}

fn cookie_key(headers: &HeaderMap, cookie_name: &str) -> Option<SessionKey> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|header| header.to_str().ok())
        .flat_map(|header| header.split(';'))
        .filter_map(|cookie| cookie.trim().split_once('='))
        .find(|(name, token)| *name == cookie_name && valid_key(token))
        .map(|(_, token)| digest(token))
}

fn secure_cookie(name: &str, key: &str, max_age: i64) -> axum::http::HeaderValue {
    format!("{name}={key}; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age={max_age}")
        .parse()
        .unwrap()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Login {
    login_key: String,
}

#[derive(Serialize)]
struct AccountView {
    #[serde(flatten)]
    account: Account,
    desktops: Vec<ListedDesktop>,
    #[serde(rename = "hasPasskey")]
    has_passkey: bool,
    #[serde(rename = "accountEvents")]
    account_events: bool,
    #[serde(rename = "sourceDesktopId", skip_serializing_if = "Option::is_none")]
    source_desktop_id: Option<String>,
}

async fn account_events(
    State(relay): State<Relay>,
    headers: HeaderMap,
) -> Result<Response, StatusCode> {
    let key = session_key(&headers).ok_or(StatusCode::UNAUTHORIZED)?;
    // 先订阅再读基线，登记与初读交错时仍能补上变化。
    let changes = relay.account_changes.subscribe();
    let (account, _) = relay.mobile_session(key)?;
    let owner = account.id.clone();
    let initial = relay.account_view(account, key)?;
    let initial = serde_json::to_string(&initial).unwrap();
    let events = futures_util::stream::unfold(
        (relay, changes, owner, Some(initial)),
        move |(relay, mut changes, owner, initial)| async move {
            if let Some(initial) = initial {
                return Some((
                    Event::default().event("account").data(initial),
                    (relay, changes, owner, None),
                ));
            }
            let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
            loop {
                let changed = tokio::select! {
                    change = changes.recv() => match change {
                        Ok(AccountChange::Directory(id)) if id != owner => continue,
                        Ok(AccountChange::SessionClosed(closed)) if closed != key => continue,
                        Ok(_) | Err(broadcast::error::RecvError::Lagged(_)) => true,
                        Err(broadcast::error::RecvError::Closed) => return None,
                    },
                    _ = tokio::time::sleep_until(deadline) => false,
                };
                let (account, _) = relay.mobile_session(key).ok()?;
                if account.id != owner {
                    return None;
                }
                let event = if changed {
                    Event::default()
                        .event("account")
                        .data(serde_json::to_string(&relay.account_view(account, key).ok()?).ok()?)
                } else {
                    // 存活与会话校验不查询设备目录，不用心跳替代业务变化事件。
                    Event::default().event("heartbeat").data("0")
                };
                return Some((event, (relay, changes, owner, None)));
            }
        },
    );
    Ok(event_stream(events))
}

async fn get_account(
    State(relay): State<Relay>,
    uri: Uri,
    headers: HeaderMap,
) -> Result<impl IntoResponse, StatusCode> {
    let key = session_key(&headers).ok_or(StatusCode::UNAUTHORIZED)?;
    let (account, _) = relay.mobile_session(key)?;
    let response = if uri.query() == Some("fields=id") {
        Json(serde_json::json!({ "id": account.id })).into_response()
    } else {
        Json(relay.account_view(account, key)?).into_response()
    };
    Ok(([(header::CACHE_CONTROL, "private, no-store")], response))
}

async fn login(
    State(relay): State<Relay>,
    headers: HeaderMap,
    Json(login): Json<Login>,
) -> Result<Response, StatusCode> {
    if !relay.mobile_allowed(&headers) {
        return Err(StatusCode::FORBIDDEN);
    }
    if !login
        .login_key
        .strip_prefix("cm_login_")
        .is_some_and(valid_key)
    {
        return Err(StatusCode::UNAUTHORIZED);
    }
    let key = random_key();
    let previous = session_key(&headers);
    let account = relay
        .accounts
        .login(&login.login_key, digest(&key), previous)
        .map_err(database_error)?
        .ok_or(StatusCode::UNAUTHORIZED)?;
    relay.signed_in(account, &key, previous)
}

async fn remove_desktop(
    State(relay): State<Relay>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<StatusCode, StatusCode> {
    if !relay.mobile_allowed(&headers) {
        return Err(StatusCode::FORBIDDEN);
    }
    if !valid_id(&id) {
        return Err(StatusCode::BAD_REQUEST);
    }
    let key = session_key(&headers).ok_or(StatusCode::UNAUTHORIZED)?;
    let (account, _) = relay.require_manager(key)?;
    let mut online = relay.online.lock().unwrap();
    if !relay
        .accounts
        .remove_desktop(&account.id, &id)
        .map_err(database_error)?
    {
        return Err(StatusCode::NOT_FOUND);
    }
    if let Some(desktop) = online.remove(&(account.id.clone(), id.clone())) {
        desktop.closed.cancel();
    }
    for (_, desktop) in online.iter().filter(|((owner, _), _)| owner == &account.id) {
        let mut sessions = desktop.sessions.lock().unwrap();
        sessions
            .pending
            .retain(|_, stream| stream.source_desktop.as_deref() != Some(&id));
        for session in sessions.active.values() {
            if session.source_desktop.as_deref() == Some(&id) {
                session.closed.cancel();
            }
        }
    }
    drop(online);
    relay.directory_changed(account.id);
    Ok(StatusCode::NO_CONTENT)
}

async fn logout(
    State(relay): State<Relay>,
    headers: HeaderMap,
) -> Result<impl IntoResponse, StatusCode> {
    if !relay.mobile_allowed(&headers) {
        return Err(StatusCode::FORBIDDEN);
    }
    if let Some(key) = session_key(&headers) {
        for key in relay.accounts.logout_client(key).map_err(database_error)? {
            relay.close_session(key);
        }
    }
    Ok((
        [(header::SET_COOKIE, secure_cookie(ACCOUNT_COOKIE, "", 0))],
        StatusCode::NO_CONTENT,
    ))
}

fn event_stream(events: impl Stream<Item = Event> + Send + 'static) -> Response {
    let mut response = Sse::new(events.map(Ok::<_, Infallible>))
        .keep_alive(
            KeepAlive::new()
                .interval(Duration::from_secs(15))
                .event(Event::default().event("heartbeat").data("0")),
        )
        .into_response();
    let headers = response.headers_mut();
    headers.insert(
        header::CACHE_CONTROL,
        "no-store, no-transform".parse().unwrap(),
    );
    headers.insert("x-accel-buffering", "no".parse().unwrap());
    headers.insert("referrer-policy", "no-referrer".parse().unwrap());
    response
}

async fn desktop_events(
    State(relay): State<Relay>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Response, StatusCode> {
    let key = relay.desktop_key(&headers, id)?;
    let name = headers
        .get(DESKTOP_NAME_HEADER)
        .and_then(|value| value.to_str().ok())
        .filter(|encoded| encoded.len() <= 256)
        .and_then(|encoded| URL_SAFE_NO_PAD.decode(encoded).ok())
        .and_then(|bytes| String::from_utf8(bytes).ok())
        .filter(|name| valid_desktop_name(name))
        .ok_or(StatusCode::BAD_REQUEST)?;
    let (events, receiver) = mpsc::channel(128);
    let desktop = Arc::new(Desktop {
        events,
        workspace: headers
            .get("x-codex-workspace")
            .is_some_and(|value| value == "1"),
        sessions: Mutex::default(),
        closed: CancellationToken::new(),
    });
    match relay.online.lock().unwrap().entry(key.clone()) {
        Entry::Vacant(entry) => {
            // 删除与重新登记共用目录锁，旧凭据不能在撤销后重新写回设备。
            relay.desktop_key(&headers, key.1.clone())?;
            relay
                .accounts
                .register_desktop(&key.0, &key.1, &name)
                .map_err(database_error)?;
            entry.insert(desktop.clone());
        }
        Entry::Occupied(_) => return Err(StatusCode::CONFLICT),
    }
    let closed = desktop.closed.clone();
    relay.directory_changed(key.0.clone());
    let guard = DesktopRegistration {
        relay,
        key,
        desktop,
    };
    let events = ReceiverStream::new(receiver).map(move |event| {
        let _registration = &guard;
        match event {
            DesktopEvent::Open(id, None) => {
                Event::default().event("open").data(id.simple().to_string())
            }
            DesktopEvent::Open(id, Some(peer)) => Event::default()
                .event("workspace-open")
                .id(id.simple().to_string())
                .data(peer),
            DesktopEvent::Batch(id, bytes) => Event::default()
                .event("frame")
                .id(id.simple().to_string())
                .data(URL_SAFE_NO_PAD.encode(bytes)),
            DesktopEvent::Close(id) => Event::default()
                .event("close")
                .data(id.simple().to_string()),
            DesktopEvent::Approval { request, proof } => Event::default()
                .event("approval")
                .id(request.simple().to_string())
                .data(proof),
        }
    });
    Ok(event_stream(
        futures_util::stream::once(async { Event::default().event("ready").data("ready") })
            .chain(events)
            .take_until(closed.cancelled_owned()),
    ))
}

enum Downlink {
    Fetch,
    Reserve,
    Attach(Uuid),
}

impl MobileSessions {
    // 待接入与已连接共用名额，匹配成功后在同一把锁内将名额转给正式会话。
    fn admit(
        &mut self,
        downlink: &Downlink,
        key: SessionKey,
        source: Option<&str>,
        headers: &HeaderMap,
    ) -> Result<Option<String>, StatusCode> {
        let now = Instant::now();
        self.pending.retain(|_, stream| stream.expires > now);
        if let Downlink::Attach(id) = downlink {
            let Entry::Occupied(entry) = self.pending.entry(*id) else {
                return Err(StatusCode::NOT_FOUND);
            };
            if entry.get().key != key || entry.get().source_desktop.as_deref() != source {
                return Err(StatusCode::NOT_FOUND);
            }
            return Ok(entry.remove().peer);
        }
        if self.active.len() + self.pending.len() >= MAX_SESSIONS {
            return Err(StatusCode::TOO_MANY_REQUESTS);
        }
        if source.is_none() && !headers.contains_key("x-codex-client-key") {
            return Ok(None);
        }
        let peer = headers
            .get("x-codex-client-key")
            .and_then(|value| value.to_str().ok())
            .and_then(workspace::public_key_id)
            .ok_or(StatusCode::BAD_REQUEST)?;
        Ok(Some(peer))
    }
}

fn same_origin_fetch(headers: &HeaderMap) -> bool {
    headers
        .get("sec-fetch-site")
        .is_some_and(|site| site == "same-origin")
}

async fn mobile_session(
    State(relay): State<Relay>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Response, StatusCode> {
    if !relay.mobile_allowed(&headers) || !valid_id(&id) {
        return Err(StatusCode::FORBIDDEN);
    }
    // 缺少同源请求标记的旧浏览器继续使用原 POST 流。
    let native = same_origin_fetch(&headers)
        && headers
            .get(header::ACCEPT)
            .and_then(|value| value.to_str().ok())
            .and_then(|accept| accept.split(',').next())
            == Some("application/json");
    let downlink = if native {
        Downlink::Reserve
    } else {
        Downlink::Fetch
    };
    open_mobile(&relay, id, &headers, downlink)
}

async fn mobile_events(
    State(relay): State<Relay>,
    Path((id, stream)): Path<(String, String)>,
    method: Method,
    headers: HeaderMap,
) -> Result<Response, StatusCode> {
    // 同源 EventSource GET 通常不带 Origin，必须同时核对来源标记、登录会话及一次性编号。
    if method != Method::GET
        || !valid_id(&id)
        || !same_origin_fetch(&headers)
        || (headers.contains_key(header::ORIGIN) && !relay.mobile_allowed(&headers))
    {
        return Err(StatusCode::FORBIDDEN);
    }
    let stream = Uuid::parse_str(&stream).map_err(|_| StatusCode::BAD_REQUEST)?;
    open_mobile(&relay, id, &headers, Downlink::Attach(stream))
}

fn open_mobile(
    relay: &Relay,
    id: String,
    headers: &HeaderMap,
    downlink: Downlink,
) -> Result<Response, StatusCode> {
    let key = session_key(headers).ok_or(StatusCode::UNAUTHORIZED)?;
    let (account, _) = relay.mobile_session(key)?;
    let source_desktop = relay.accounts.device_session(key).map_err(database_error)?;
    let account_access = source_desktop.is_some() || headers.contains_key("x-codex-client-key");
    if account_access
        && !relay
            .accounts
            .has_device_access(&account.id, &id)
            .map_err(database_error)?
    {
        return Err(StatusCode::FORBIDDEN);
    }
    let desktop = relay.desktop(&(account.id, id))?;
    if account_access && !desktop.workspace {
        return Err(StatusCode::CONFLICT);
    }
    let (session, close, remaining, receiver, closed) = {
        let mut sessions = desktop.sessions.lock().unwrap();
        // 与退出账号关闭流使用同一把锁，确保刚建立的连接也能收到取消信号。
        let (_, remaining) = relay.mobile_session(key)?;
        if desktop.closed.is_cancelled() {
            return Err(StatusCode::NOT_FOUND);
        }
        let peer = sessions.admit(&downlink, key, source_desktop.as_deref(), headers)?;
        if matches!(downlink, Downlink::Reserve) {
            let stream = Uuid::new_v4();
            sessions.pending.insert(
                stream,
                PendingStream {
                    key,
                    source_desktop,
                    peer,
                    expires: Instant::now() + STREAM_LIFETIME,
                },
            );
            return Ok((
                [(header::CACHE_CONTROL, "private, no-store")],
                Json(serde_json::json!({ "streamId": stream.simple().to_string() })),
            )
                .into_response());
        }
        let session = Uuid::new_v4();
        // 给每个手机的断开事件预留一个位置，转发队列满时也能释放桌面的会话。
        let close = desktop
            .events
            .clone()
            .try_reserve_owned()
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        desktop
            .events
            .try_send(DesktopEvent::Open(session, peer))
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        let (sender, receiver) = mpsc::channel(8);
        let closed = desktop.closed.child_token();
        sessions.active.insert(
            session,
            MobileSession {
                sender,
                key,
                source_desktop,
                closed: closed.clone(),
                uploads: closed.child_token(),
            },
        );
        (session, close, remaining, receiver, closed)
    };
    let guard = MobileRegistration {
        desktop,
        session,
        close: Some(close),
    };
    let events =
        mobile_frame_events(receiver, matches!(downlink, Downlink::Fetch)).map(move |event| {
            let _registration = &guard;
            event
        });
    let ready = futures_util::stream::once(async move {
        Event::default()
            .event("ready")
            .data(session.simple().to_string())
    });
    Ok(event_stream(ready.chain(events).take_until(async move {
        tokio::select! {
            _ = closed.cancelled_owned() => {}
            _ = tokio::time::sleep(Duration::from_secs(remaining)) => {}
        }
    })))
}

fn mobile_frame_events(
    receiver: mpsc::Receiver<Bytes>,
    legacy_fetch: bool,
) -> impl Stream<Item = Event> {
    futures_util::stream::unfold(
        (receiver, false),
        move |(mut receiver, flush_pending)| async move {
            let bytes = if flush_pending {
                match tokio::time::timeout(MOBILE_FLUSH_DELAY, receiver.recv()).await {
                    Ok(bytes) => bytes?,
                    // WebKit 可能将大批响应的尾段留到下一次网络写入。密文队列空闲后补一条 SSE 注释。
                    Err(_) => return Some((Event::default().comment(""), (receiver, false))),
                }
            } else {
                receiver.recv().await?
            };
            let event = Event::default()
                .event("frame")
                .data(URL_SAFE_NO_PAD.encode(bytes));
            Some((event, (receiver, legacy_fetch)))
        },
    )
}

async fn mobile_send(
    State(relay): State<Relay>,
    Path(id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<StatusCode, StatusCode> {
    if !relay.mobile_allowed(&headers) {
        return Err(StatusCode::FORBIDDEN);
    }
    let key = session_key(&headers).ok_or(StatusCode::UNAUTHORIZED)?;
    let (account, _) = relay.mobile_session(key)?;
    let session = session_id(&headers)?;
    let desktop = relay.desktop(&(account.id, id))?;
    let sessions = desktop.sessions.lock().unwrap();
    if !sessions
        .active
        .get(&session)
        .is_some_and(|session| session.key == key && !session.closed.is_cancelled())
    {
        return Err(StatusCode::NOT_FOUND);
    }
    desktop
        .events
        .try_send(DesktopEvent::Batch(session, body))
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn desktop_send(
    State(relay): State<Relay>,
    Path(id): Path<String>,
    request: axum::extract::Request,
) -> Result<StatusCode, StatusCode> {
    let key = relay.desktop_key(request.headers(), id)?;
    let session = session_id(request.headers())?;
    let desktop = relay.desktop(&key)?;
    let (sender, uploads) = desktop
        .sessions
        .lock()
        .unwrap()
        .active
        .get(&session)
        .filter(|session| !session.closed.is_cancelled())
        .map(|session| (session.sender.clone(), session.uploads.clone()))
        .ok_or(StatusCode::NOT_FOUND)?;
    if request
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<usize>().ok())
        .is_some_and(|length| length > MAX_BATCH_BYTES)
    {
        return Err(StatusCode::PAYLOAD_TOO_LARGE);
    }
    let mut body = request.into_body().into_data_stream();
    let mut pending = Vec::new();
    let mut received = 0;
    while let Some(chunk) = tokio::select! {
        chunk = body.next() => chunk,
        _ = uploads.cancelled() => return Err(StatusCode::NOT_FOUND),
    } {
        let chunk = chunk.map_err(|_| StatusCode::BAD_REQUEST)?;
        received += chunk.len();
        if received > MAX_BATCH_BYTES {
            return Err(StatusCode::PAYLOAD_TOO_LARGE);
        }
        pending.extend_from_slice(&chunk);
        let mut complete = 0;
        while pending.len() - complete >= 2 {
            let size = usize::from(u16::from_be_bytes([
                pending[complete],
                pending[complete + 1],
            ]));
            if size == 0 {
                return Err(StatusCode::BAD_REQUEST);
            }
            if pending.len() - complete < size + 2 {
                break;
            }
            complete += size + 2;
        }
        if complete > 0 {
            // 仅转发完整密文帧；同批后续文件仍在上传时，小事件即可沿原SSE到达。
            let frames = Bytes::copy_from_slice(&pending[..complete]);
            pending.drain(..complete);
            // 等待下行队列只阻塞当前手机，容量及原超时保持。
            tokio::select! {
                _ = uploads.cancelled() => return Err(StatusCode::NOT_FOUND),
                sent = tokio::time::timeout(Duration::from_secs(10), sender.send(frames)) => sent,
            }
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
            .map_err(|_| StatusCode::NOT_FOUND)?;
        }
    }
    if !pending.is_empty() {
        return Err(StatusCode::BAD_REQUEST);
    }
    Ok(StatusCode::NO_CONTENT)
}

async fn desktop_close(
    State(relay): State<Relay>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<StatusCode, StatusCode> {
    let key = relay.desktop_key(&headers, id)?;
    let session = session_id(&headers)?;
    let desktop = relay.desktop(&key)?;
    // 关闭发送端，让手机先收完已经提交的下行帧。
    desktop.sessions.lock().unwrap().active.remove(&session);
    Ok(StatusCode::NO_CONTENT)
}

pub fn router(origin: String, accounts: Accounts) -> Router {
    let login = LoginConfig::disabled(origin.clone());
    router_with_login(origin, accounts, login)
}

pub fn router_with_login(origin: String, accounts: Accounts, login_config: LoginConfig) -> Router {
    let relay = Relay {
        passkeys: passkeys::Passkeys::new(&origin).map(Arc::new),
        approvals: Default::default(),
        desktop_links: Default::default(),
        login: Arc::new(login::Login::new(login_config)),
        origin: origin.into(),
        accounts: Arc::new(accounts),
        online: Arc::default(),
        account_changes: broadcast::channel(64).0,
    };
    Router::new()
        .route(
            "/relay/account",
            get(get_account).post(login).delete(logout),
        )
        .merge(passkeys::routes())
        .merge(login::routes())
        .route("/relay/account/events", get(account_events))
        .route("/relay/account/desktops/{id}", delete(remove_desktop))
        .merge(desktop_approval::routes())
        .merge(desktop_link::routes())
        .merge(workspace::routes())
        .route("/relay/desktop/{id}", get(desktop_events))
        .route("/relay/desktop/{id}/send", post(desktop_send))
        .route("/relay/desktop/{id}/close", post(desktop_close))
        .route("/relay/mobile/{id}/session", post(mobile_session))
        .route("/relay/mobile/{id}/events/{stream}", get(mobile_events))
        .route("/relay/mobile/{id}/send", post(mobile_send))
        .route("/relay/health", get(|| async { StatusCode::NO_CONTENT }))
        .layer(DefaultBodyLimit::max(MAX_BATCH_BYTES))
        .with_state(relay)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::time::timeout;

    #[test]
    fn pending_streams_share_capacity_and_expire_before_admission() {
        let mut sessions = MobileSessions::default();
        let headers = HeaderMap::new();
        let key = [1; 32];
        for _ in 0..MAX_SESSIONS {
            sessions.pending.insert(
                Uuid::new_v4(),
                PendingStream {
                    key,
                    source_desktop: None,
                    peer: None,
                    expires: Instant::now() + STREAM_LIFETIME,
                },
            );
        }
        for request in [Downlink::Fetch, Downlink::Reserve] {
            assert_eq!(
                sessions.admit(&request, key, None, &headers),
                Err(StatusCode::TOO_MANY_REQUESTS)
            );
        }
        let expired = *sessions.pending.keys().next().unwrap();
        sessions.pending.get_mut(&expired).unwrap().expires = Instant::now();
        assert_eq!(
            sessions.admit(&Downlink::Attach(expired), key, None, &headers),
            Err(StatusCode::NOT_FOUND)
        );
        assert_eq!(
            sessions.admit(&Downlink::Reserve, key, None, &headers),
            Ok(None)
        );
    }

    #[tokio::test]
    async fn native_downlink_needs_no_flush_comment() {
        let (sender, receiver) = mpsc::channel(8);
        let mut body = event_stream(mobile_frame_events(receiver, false))
            .into_body()
            .into_data_stream();
        sender.send(Bytes::from(vec![42; 12_497])).await.unwrap();
        assert_eq!(body.next().await.unwrap().unwrap().len(), 16_684);
        assert!(timeout(MOBILE_FLUSH_DELAY * 2, body.next()).await.is_err());
        drop(sender);
        assert!(body.next().await.is_none());
    }

    #[tokio::test]
    async fn mobile_frames_emit_one_comment_after_draining_the_queue() {
        let (sender, receiver) = mpsc::channel(8);
        let mut body = event_stream(mobile_frame_events(receiver, true))
            .into_body()
            .into_data_stream();
        assert!(timeout(MOBILE_FLUSH_DELAY, body.next()).await.is_err());

        sender.send(Bytes::from_static(b"abc")).await.unwrap();
        sender.send(Bytes::from_static(b"def")).await.unwrap();
        for expected in ["YWJj", "ZGVm"] {
            let chunk = body.next().await.unwrap().unwrap();
            assert_eq!(
                chunk.as_ref(),
                format!("event: frame\ndata: {expected}\n\n").as_bytes()
            );
        }
        let comment = timeout(Duration::from_secs(1), body.next())
            .await
            .expect("发完密文后应在常规心跳前写出注释")
            .unwrap()
            .unwrap();
        assert_eq!(comment.as_ref(), b": \n\n");
        assert!(timeout(MOBILE_FLUSH_DELAY * 2, body.next()).await.is_err());

        sender.send(Bytes::from_static(b"ghi")).await.unwrap();
        drop(sender);
        assert_eq!(
            body.next().await.unwrap().unwrap().as_ref(),
            b"event: frame\ndata: Z2hp\n\n"
        );
        assert!(body.next().await.is_none());
    }
}
