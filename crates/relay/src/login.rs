use super::{
    bearer_token, cookie_key, database_error, digest, random_key, secure_cookie, session_key,
    valid_desktop_name, valid_key, Relay, SessionKey,
};
use axum::{
    extract::{Path, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Redirect, Response},
    routing::{get, post},
    Json, Router,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use reqwest::Url;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant},
};

const ATTEMPT_COOKIE: &str = "__Host-codex-login";
const TRANSFER_COOKIE: &str = "__Host-codex-transfer";
const LIFETIME: Duration = Duration::from_secs(300);
const MAX_PENDING: usize = 512;

#[cfg(test)]
mod tests;

pub struct LoginConfig {
    pub origin: String,
    pub github_client_id: String,
    pub github_client_secret: String,
}

impl LoginConfig {
    pub fn disabled(origin: String) -> Self {
        Self {
            origin,
            github_client_id: String::new(),
            github_client_secret: String::new(),
        }
    }

    pub fn from_env(web_origin: &str) -> Result<Self, Box<dyn std::error::Error>> {
        let web = Url::parse(web_origin)?;
        if web.origin().ascii_serialization() != web_origin || web.scheme() != "https" {
            return Err("CODEX_MOBILE_WEB_ORIGIN 必须为不带路径的 HTTPS 来源。".into());
        }
        let origin = std::env::var("CODEX_MOBILE_LOGIN_ORIGIN")
            .ok()
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| web_origin.to_owned());
        let url = Url::parse(&origin)?;
        if url.origin().ascii_serialization() != origin || url.scheme() != "https" {
            return Err("CODEX_MOBILE_LOGIN_ORIGIN 必须为不带路径的 HTTPS 来源。".into());
        }
        let github_client_id = std::env::var("CODEX_MOBILE_GITHUB_CLIENT_ID").unwrap_or_default();
        let github_client_secret =
            std::env::var("CODEX_MOBILE_GITHUB_CLIENT_SECRET").unwrap_or_default();
        if github_client_id.is_empty() != github_client_secret.is_empty() {
            return Err("GitHub OAuth Client ID 与 Client Secret 必须同时配置。".into());
        }
        Ok(Self {
            origin,
            github_client_id,
            github_client_secret,
        })
    }
}

pub(crate) struct Login {
    pub config: LoginConfig,
    client: reqwest::Client,
    oauth: Mutex<HashMap<SessionKey, OAuthAttempt>>,
    pending: Mutex<HashMap<SessionKey, Pending>>,
}

struct OAuthAttempt {
    expires: Instant,
    browser: SessionKey,
    verifier: String,
    previous: Option<SessionKey>,
    link: Option<SessionKey>,
    flow: Option<String>,
}

enum Destination {
    Web {
        browser: SessionKey,
        origin: String,
    },
    Desktop {
        id: String,
        name: String,
        public_key: String,
        credential: SessionKey,
    },
}

struct Pending {
    expires: Instant,
    destination: Destination,
    approved: Option<SessionKey>,
}

impl Login {
    pub(crate) fn new(config: LoginConfig) -> Self {
        Self {
            config,
            client: reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(15))
                .user_agent("Codex-Mobile-Login")
                .build()
                .expect("GitHub HTTP client"),
            oauth: Mutex::default(),
            pending: Mutex::default(),
        }
    }

    fn enabled(&self) -> bool {
        !self.config.github_client_id.is_empty() && !self.config.github_client_secret.is_empty()
    }

    fn page(&self, flow: Option<&str>, error: Option<&str>) -> String {
        let mut url = Url::parse(&format!("{}/account", self.config.origin)).unwrap();
        let mut fragment = url::form_urlencoded::Serializer::new(String::new());
        if let Some(flow) = flow {
            fragment.append_pair("authorize", flow);
        }
        if let Some(error) = error {
            fragment.append_pair("error", error);
        }
        let fragment = fragment.finish();
        if !fragment.is_empty() {
            url.set_fragment(Some(&fragment));
        }
        url.into()
    }

    fn insert(&self, destination: Destination) -> Result<String, StatusCode> {
        let mut pending = self.pending.lock().unwrap();
        pending.retain(|_, flow| flow.expires > Instant::now());
        if pending.len() >= MAX_PENDING {
            return Err(StatusCode::TOO_MANY_REQUESTS);
        }
        let id = random_key();
        pending.insert(
            digest(&id),
            Pending {
                expires: Instant::now() + LIFETIME,
                destination,
                approved: None,
            },
        );
        Ok(id)
    }
}

fn host_is(headers: &HeaderMap, origin: &str) -> bool {
    let url = Url::parse(origin).unwrap();
    headers.get(header::HOST).and_then(|v| v.to_str().ok())
        == Some(&url[url::Position::BeforeHost..url::Position::AfterPort])
}

async fn config(State(relay): State<Relay>) -> Json<Value> {
    Json(
        json!({ "webOrigin": relay.origin.as_ref(), "loginOrigin": relay.login.config.origin, "githubEnabled": relay.login.enabled() }),
    )
}

#[derive(Default, Deserialize)]
struct Start {
    flow: Option<String>,
}

async fn github_start(
    State(relay): State<Relay>,
    headers: HeaderMap,
    Query(input): Query<Start>,
) -> Result<Response, StatusCode> {
    begin_github(&relay, &headers, input.flow, false)
}

async fn github_link(
    State(relay): State<Relay>,
    headers: HeaderMap,
) -> Result<Response, StatusCode> {
    if !relay.mobile_allowed(&headers) {
        return Err(StatusCode::FORBIDDEN);
    }
    relay.require_manager(session_key(&headers).ok_or(StatusCode::UNAUTHORIZED)?)?;
    let response = begin_github(&relay, &headers, None, true)?;
    let url = response.headers()[header::LOCATION]
        .to_str()
        .unwrap()
        .to_owned();
    Ok((
        [(
            header::SET_COOKIE,
            response.headers()[header::SET_COOKIE].clone(),
        )],
        Json(json!({ "url": url })),
    )
        .into_response())
}

fn begin_github(
    relay: &Relay,
    headers: &HeaderMap,
    flow: Option<String>,
    linking: bool,
) -> Result<Response, StatusCode> {
    let login = &relay.login;
    if !host_is(headers, &login.config.origin) {
        return Err(StatusCode::FORBIDDEN);
    }
    if !login.enabled() {
        return Err(StatusCode::SERVICE_UNAVAILABLE);
    }
    let flow = flow.filter(|id| valid_key(id));
    let previous = session_key(headers);
    let state = random_key();
    let browser = random_key();
    let verifier = random_key();
    let challenge = URL_SAFE_NO_PAD.encode(digest(&verifier));
    let mut pending = login.oauth.lock().unwrap();
    pending.retain(|_, attempt| attempt.expires > Instant::now());
    if pending.len() >= MAX_PENDING {
        return Err(StatusCode::TOO_MANY_REQUESTS);
    }
    pending.insert(
        digest(&state),
        OAuthAttempt {
            expires: Instant::now() + LIFETIME,
            browser: digest(&browser),
            verifier,
            previous,
            link: if linking { previous } else { None },
            flow,
        },
    );
    let mut url = Url::parse("https://github.com/login/oauth/authorize").unwrap();
    url.query_pairs_mut()
        .append_pair("client_id", &login.config.github_client_id)
        .append_pair(
            "redirect_uri",
            &format!("{}/relay/auth/github/callback", login.config.origin),
        )
        .append_pair("state", &state)
        .append_pair("scope", "")
        .append_pair("code_challenge", &challenge)
        .append_pair("code_challenge_method", "S256");
    // GitHub 是跨站回调，仅本次 OAuth 状态 Cookie 使用 Lax；账号 Cookie 仍为 Strict。
    let cookie =
        format!("{ATTEMPT_COOKIE}={browser}; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=300");
    Ok(([(header::SET_COOKIE, cookie)], Redirect::to(url.as_str())).into_response())
}

#[derive(Deserialize)]
struct Callback {
    state: String,
    code: Option<String>,
    error: Option<String>,
}
#[derive(Deserialize)]
struct GithubToken {
    access_token: String,
}
#[derive(Deserialize)]
struct GithubUser {
    id: u64,
    login: String,
}

async fn github_callback(
    State(relay): State<Relay>,
    headers: HeaderMap,
    Query(input): Query<Callback>,
) -> Result<Response, StatusCode> {
    let login = &relay.login;
    if !host_is(&headers, &login.config.origin) {
        return Err(StatusCode::FORBIDDEN);
    }
    let attempt = {
        let mut pending = login.oauth.lock().unwrap();
        let key = digest(&input.state);
        let found = pending.get(&key).filter(|attempt| {
            attempt.expires > Instant::now()
                && cookie_key(&headers, ATTEMPT_COOKIE) == Some(attempt.browser)
        });
        if found.is_none() {
            return Ok(Redirect::to(&login.page(None, Some("expired"))).into_response());
        }
        pending.remove(&key).unwrap()
    };
    let result = async {
        if input.error.is_some() {
            return Err("cancelled");
        }
        let code = input.code.ok_or("cancelled")?;
        let token: GithubToken = login
            .client
            .post("https://github.com/login/oauth/access_token")
            .header(header::ACCEPT, "application/json")
            .form(&[
                ("client_id", login.config.github_client_id.as_str()),
                ("client_secret", login.config.github_client_secret.as_str()),
                ("code", &code),
                (
                    "redirect_uri",
                    &format!("{}/relay/auth/github/callback", login.config.origin),
                ),
                ("code_verifier", &attempt.verifier),
            ])
            .send()
            .await
            .map_err(|_| "github")?
            .error_for_status()
            .map_err(|_| "github")?
            .json()
            .await
            .map_err(|_| "github")?;
        // GitHub 凭据仅用于本次身份读取，不进入数据库、网页或日志。
        let user: GithubUser = login
            .client
            .get("https://api.github.com/user")
            .bearer_auth(token.access_token)
            .header(header::ACCEPT, "application/vnd.github+json")
            .send()
            .await
            .map_err(|_| "github")?
            .error_for_status()
            .map_err(|_| "github")?
            .json()
            .await
            .map_err(|_| "github")?;
        if user.id == 0 || user.login.is_empty() {
            return Err("github");
        }
        let key = random_key();
        let account = relay
            .accounts
            .github_login(
                &user.id.to_string(),
                &user.login,
                attempt.link,
                digest(&key),
                attempt.previous,
            )
            .map_err(|_| "database")?
            .ok_or("linked")?;
        let agent = headers
            .get(header::USER_AGENT)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default();
        let label = if agent.contains("iPhone") {
            "iPhone 浏览器"
        } else if agent.contains("Android") {
            "Android 浏览器"
        } else {
            "电脑浏览器"
        };
        relay
            .accounts
            .label_session(digest(&key), label)
            .map_err(|_| "database")?;
        let mut response = relay
            .signed_in(account, &key, attempt.previous)
            .map_err(|_| "database")?;
        *response.status_mut() = StatusCode::SEE_OTHER;
        response.headers_mut().insert(
            header::LOCATION,
            login.page(attempt.flow.as_deref(), None).parse().unwrap(),
        );
        Ok(response)
    }
    .await;
    let mut response = result.unwrap_or_else(|error| {
        Redirect::to(&login.page(attempt.flow.as_deref(), Some(error))).into_response()
    });
    response
        .headers_mut()
        .append(header::SET_COOKIE, secure_cookie(ATTEMPT_COOKIE, "", 0));
    Ok(response)
}

async fn web_start(State(relay): State<Relay>, headers: HeaderMap) -> Result<Response, StatusCode> {
    begin_transfer(&relay, &headers, false)
}
async fn migration_start(
    State(relay): State<Relay>,
    headers: HeaderMap,
) -> Result<Response, StatusCode> {
    begin_transfer(&relay, &headers, true)
}
fn begin_transfer(
    relay: &Relay,
    headers: &HeaderMap,
    migration: bool,
) -> Result<Response, StatusCode> {
    let destination = if migration {
        relay.login.config.origin.as_str()
    } else {
        &relay.origin
    };
    if !host_is(headers, destination) {
        return Err(StatusCode::FORBIDDEN);
    }
    let browser = random_key();
    let id = relay.login.insert(Destination::Web {
        browser: digest(&browser),
        origin: destination.to_owned(),
    })?;
    let next = if migration {
        format!("{}/legacy-login#authorize={id}", relay.origin)
    } else {
        relay.login.page(Some(&id), None)
    };
    Ok((
        [(
            header::SET_COOKIE,
            secure_cookie(TRANSFER_COOKIE, &browser, 300),
        )],
        Redirect::to(&next),
    )
        .into_response())
}

async fn preview(
    State(relay): State<Relay>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<Value>, StatusCode> {
    relay.require_manager(session_key(&headers).ok_or(StatusCode::UNAUTHORIZED)?)?;
    let pending = relay.login.pending.lock().unwrap();
    let flow = pending
        .get(&digest(&id))
        .filter(|f| f.expires > Instant::now())
        .ok_or(StatusCode::GONE)?;
    Ok(Json(match &flow.destination {
        Destination::Web { origin, .. } => json!({ "kind": "web", "name": origin }),
        Destination::Desktop { name, .. } => json!({ "kind": "desktop", "name": name }),
    }))
}

async fn approve(
    State(relay): State<Relay>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<Value>, StatusCode> {
    if !relay.mobile_allowed(&headers) {
        return Err(StatusCode::FORBIDDEN);
    }
    let session = session_key(&headers).ok_or(StatusCode::UNAUTHORIZED)?;
    relay.require_manager(session)?;
    let mut pending = relay.login.pending.lock().unwrap();
    let flow = pending
        .get_mut(&digest(&id))
        .filter(|f| f.expires > Instant::now())
        .ok_or(StatusCode::GONE)?;
    if flow.approved.is_some() {
        return Err(StatusCode::CONFLICT);
    }
    let redirect = match &flow.destination {
        Destination::Web { origin, .. } => Some(format!("{origin}/relay/auth/complete/{id}")),
        Destination::Desktop {
            id,
            name,
            public_key,
            credential,
        } => {
            let owner = relay
                .accounts
                .sign_in_desktop(session, id, name, public_key, *credential)
                .map_err(database_error)?
                .ok_or(StatusCode::CONFLICT)?;
            relay.directory_changed(owner);
            None
        }
    };
    flow.approved = Some(session);
    Ok(Json(json!({ "redirect": redirect })))
}

async fn complete(
    State(relay): State<Relay>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Response, StatusCode> {
    let mut pending = relay.login.pending.lock().unwrap();
    let lookup = digest(&id);
    let flow = pending
        .get(&lookup)
        .filter(|f| f.expires > Instant::now())
        .ok_or(StatusCode::GONE)?;
    let Destination::Web { browser, origin } = &flow.destination else {
        return Err(StatusCode::BAD_REQUEST);
    };
    if cookie_key(&headers, TRANSFER_COOKIE) != Some(*browser) || !host_is(&headers, origin) {
        return Err(StatusCode::FORBIDDEN);
    }
    let source = flow.approved.ok_or(StatusCode::CONFLICT)?;
    let next = if origin == &relay.login.config.origin {
        relay.login.page(None, None)
    } else {
        format!("{}/", relay.origin)
    };
    let key = random_key();
    let previous = session_key(&headers);
    let account = relay
        .accounts
        .transfer_session(source, digest(&key), previous)
        .map_err(database_error)?
        .ok_or(StatusCode::UNAUTHORIZED)?;
    pending.remove(&lookup);
    let mut response = relay.signed_in(account, &key, previous)?;
    *response.status_mut() = StatusCode::SEE_OTHER;
    response
        .headers_mut()
        .insert(header::LOCATION, next.parse().unwrap());
    response
        .headers_mut()
        .append(header::SET_COOKIE, secure_cookie(TRANSFER_COOKIE, "", 0));
    Ok(response)
}

async fn cancel(
    State(relay): State<Relay>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<StatusCode, StatusCode> {
    if !relay.mobile_allowed(&headers) {
        return Err(StatusCode::FORBIDDEN);
    }
    relay.require_manager(session_key(&headers).ok_or(StatusCode::UNAUTHORIZED)?)?;
    let mut pending = relay.login.pending.lock().unwrap();
    if pending
        .get(&digest(&id))
        .is_some_and(|flow| flow.approved.is_some())
    {
        return Err(StatusCode::CONFLICT);
    }
    pending.remove(&digest(&id));
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DesktopStart {
    public_key: String,
    name: String,
}

fn device_credential(headers: &HeaderMap) -> Result<SessionKey, StatusCode> {
    bearer_token(headers)
        .filter(|v| v.strip_prefix("cm_device_").is_some_and(valid_key))
        .map(digest)
        .ok_or(StatusCode::UNAUTHORIZED)
}

async fn desktop_start(
    State(relay): State<Relay>,
    headers: HeaderMap,
    Json(input): Json<DesktopStart>,
) -> Result<Json<Value>, StatusCode> {
    let credential = device_credential(&headers)?;
    let id = super::workspace::public_key_id(&input.public_key).ok_or(StatusCode::BAD_REQUEST)?;
    if !valid_desktop_name(&input.name) {
        return Err(StatusCode::BAD_REQUEST);
    }
    let flow = relay.login.insert(Destination::Desktop {
        id,
        name: input.name,
        public_key: input.public_key,
        credential,
    })?;
    Ok(Json(
        json!({ "id": flow, "url": relay.login.page(Some(&flow), None), "expiresIn": LIFETIME.as_secs() }),
    ))
}

async fn desktop_poll(
    State(relay): State<Relay>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<Value>, StatusCode> {
    let credential = device_credential(&headers)?;
    let pending = relay.login.pending.lock().unwrap();
    let flow = pending
        .get(&digest(&id))
        .filter(|f| f.expires > Instant::now())
        .ok_or(StatusCode::GONE)?;
    let Destination::Desktop {
        credential: expected,
        id,
        ..
    } = &flow.destination
    else {
        return Err(StatusCode::NOT_FOUND);
    };
    if *expected != credential {
        return Err(StatusCode::NOT_FOUND);
    }
    let approved = flow.approved.is_some()
        && relay
            .accounts
            .linked_desktop(credential, id)
            .map_err(database_error)?;
    Ok(Json(json!({ "approved": approved })))
}

async fn desktop_cancel(
    State(relay): State<Relay>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<StatusCode, StatusCode> {
    let credential = device_credential(&headers)?;
    let mut pending = relay.login.pending.lock().unwrap();
    let key = digest(&id);
    if let Some(flow) = pending.get(&key) {
        if !matches!(&flow.destination, Destination::Desktop { credential: expected, .. } if *expected == credential)
        {
            return Err(StatusCode::NOT_FOUND);
        }
        if flow.approved.is_some() {
            return Err(StatusCode::CONFLICT);
        }
        pending.remove(&key);
    }
    Ok(StatusCode::NO_CONTENT)
}

async fn desktop_logout(
    State(relay): State<Relay>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<StatusCode, StatusCode> {
    let (owner, id) = relay.desktop_key(&headers, id)?;
    for key in relay
        .accounts
        .sign_out_desktop(&owner, &id)
        .map_err(database_error)?
    {
        relay.close_session(key);
    }
    if let Some(desktop) = relay.online.lock().unwrap().remove(&(owner.clone(), id)) {
        desktop.closed.cancel();
    }
    relay.directory_changed(owner);
    Ok(StatusCode::NO_CONTENT)
}

async fn details(
    State(relay): State<Relay>,
    headers: HeaderMap,
) -> Result<Json<Value>, StatusCode> {
    let key = session_key(&headers).ok_or(StatusCode::UNAUTHORIZED)?;
    let (account, _) = relay.require_manager(key)?;
    Ok(Json(
        relay
            .accounts
            .login_details(&account.id, key)
            .map_err(database_error)?,
    ))
}

async fn revoke(
    State(relay): State<Relay>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<StatusCode, StatusCode> {
    if !relay.mobile_allowed(&headers) {
        return Err(StatusCode::FORBIDDEN);
    }
    let (account, _) =
        relay.require_manager(session_key(&headers).ok_or(StatusCode::UNAUTHORIZED)?)?;
    for key in relay
        .accounts
        .revoke_client(&account.id, &id)
        .map_err(database_error)?
    {
        relay.close_session(key);
    }
    Ok(StatusCode::NO_CONTENT)
}

pub(crate) fn routes() -> Router<Relay> {
    Router::new()
        .route("/relay/auth/config", get(config))
        .route("/relay/auth/github/start", get(github_start))
        .route("/relay/auth/github/link", post(github_link))
        .route("/relay/auth/github/callback", get(github_callback))
        .route("/relay/auth/web", get(web_start))
        .route("/relay/auth/migration", get(migration_start))
        .route(
            "/relay/auth/approve/{id}",
            get(preview).post(approve).delete(cancel),
        )
        .route("/relay/auth/complete/{id}", get(complete))
        .route("/relay/auth/desktop", post(desktop_start))
        .route(
            "/relay/auth/desktop/{id}",
            get(desktop_poll).delete(desktop_cancel),
        )
        .route("/relay/desktop/{id}/logout", post(desktop_logout))
        .route("/relay/account/login", get(details))
        .route("/relay/account/clients/{id}", axum::routing::delete(revoke))
        .layer(axum::extract::DefaultBodyLimit::max(2048))
        .layer(axum::middleware::map_response(
            |mut response: Response| async {
                response
                    .headers_mut()
                    .insert(header::CACHE_CONTROL, "private, no-store".parse().unwrap());
                response
                    .headers_mut()
                    .insert(header::REFERRER_POLICY, "no-referrer".parse().unwrap());
                response
            },
        ))
}
