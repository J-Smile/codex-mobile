use super::{database_error, session_key, Account, Relay, SessionKey};
use axum::{
    extract::{Path, State},
    http::{header, HeaderMap, StatusCode},
    routing::post,
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

impl Relay {
    pub(crate) fn require_manager(&self, key: SessionKey) -> Result<(Account, u64), StatusCode> {
        let session = self.mobile_session(key)?;
        if !self
            .accounts
            .is_manager_session(key)
            .map_err(database_error)?
        {
            return Err(StatusCode::FORBIDDEN);
        }
        Ok(session)
    }
}

pub(crate) fn public_key_id(value: &str) -> Option<String> {
    if !super::valid_id(value) {
        return None;
    }
    let bytes: Vec<u8> = (0..64)
        .step_by(2)
        .map(|i| u8::from_str_radix(&value[i..i + 2], 16).unwrap())
        .collect();
    Some(format!("{:x}", Sha256::digest(bytes)))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Grant {
    public_key: String,
}

async fn grant(
    State(relay): State<Relay>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(input): Json<Grant>,
) -> Result<StatusCode, StatusCode> {
    if !relay.mobile_allowed(&headers) {
        return Err(StatusCode::FORBIDDEN);
    }
    let key = session_key(&headers).ok_or(StatusCode::UNAUTHORIZED)?;
    let (account, _) = relay.require_manager(key)?;
    if public_key_id(&input.public_key).as_deref() != Some(&id) {
        return Err(StatusCode::BAD_REQUEST);
    }
    if !relay
        .accounts
        .grant_device_access(&account.id, &id, &input.public_key)
        .map_err(database_error)?
    {
        return Err(StatusCode::NOT_FOUND);
    }
    // 补授权的 204 不带公钥，仍需推送目录让手机更新旧快照。
    relay.directory_changed(account.id);
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct Bootstrap {
    previous: Option<String>,
}

async fn bootstrap(
    State(relay): State<Relay>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(input): Json<Bootstrap>,
) -> Result<([(header::HeaderName, &'static str); 1], Json<Value>), StatusCode> {
    let (account, id) = relay.desktop_key(&headers, id)?;
    let previous = input.previous.filter(|value| super::valid_key(value));
    let session = relay
        .accounts
        .workspace_session(&account, &id, previous.as_deref())
        .map_err(database_error)?
        .ok_or(StatusCode::FORBIDDEN)?;
    Ok((
        [(header::CACHE_CONTROL, "private, no-store")],
        Json(json!({"session": session})),
    ))
}

pub(crate) fn routes() -> Router<Relay> {
    Router::new()
        .route("/relay/account/desktops/{id}/access", post(grant))
        .route("/relay/desktop/{id}/workspace", post(bootstrap))
        .layer(axum::extract::DefaultBodyLimit::max(1024))
}
