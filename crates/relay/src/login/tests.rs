use super::*;
use crate::{accounts::Accounts, AccountChange};
use std::{path::Path as FilePath, sync::Arc};
use tokio::sync::broadcast;

fn fixture() -> (Relay, String, SessionKey, HeaderMap) {
    let accounts = Accounts::open(FilePath::new(":memory:")).unwrap();
    let credential = accounts.create("合成账号").unwrap();
    let token = random_key();
    let session = digest(&token);
    let account = accounts
        .login(&credential.login_key, session, None)
        .unwrap()
        .unwrap();
    let relay = Relay {
        origin: "https://codex.example".into(),
        accounts: Arc::new(accounts),
        passkeys: None,
        approvals: Default::default(),
        desktop_links: Default::default(),
        login: Arc::new(Login::new(LoginConfig::disabled(
            "https://login.example".into(),
        ))),
        online: Arc::default(),
        account_changes: broadcast::channel::<AccountChange>(64).0,
    };
    let mut headers = HeaderMap::new();
    headers.insert(header::HOST, "login.example".parse().unwrap());
    headers.insert(header::ORIGIN, "https://login.example".parse().unwrap());
    headers.insert(
        header::COOKIE,
        format!("{}={token}", crate::ACCOUNT_COOKIE)
            .parse()
            .unwrap(),
    );
    (relay, account.id, session, headers)
}

#[tokio::test]
async fn web_transfer_requires_the_initiating_browser_and_is_single_use() {
    let (relay, owner, session, headers) = fixture();
    let browser = random_key();
    let flow = relay
        .login
        .insert(Destination::Web {
            browser: digest(&browser),
            origin: relay.origin.to_string(),
        })
        .unwrap();
    let approved = approve(State(relay.clone()), Path(flow.clone()), headers)
        .await
        .unwrap();
    assert!(approved.0["redirect"]
        .as_str()
        .unwrap()
        .starts_with("https://codex.example/relay/auth/complete/"));
    let mut receiver = HeaderMap::new();
    receiver.insert(header::HOST, "codex.example".parse().unwrap());
    assert_eq!(
        complete(State(relay.clone()), Path(flow.clone()), receiver.clone())
            .await
            .unwrap_err(),
        StatusCode::FORBIDDEN
    );
    receiver.insert(
        header::COOKIE,
        format!("{TRANSFER_COOKIE}={browser}").parse().unwrap(),
    );
    let response = complete(State(relay.clone()), Path(flow.clone()), receiver.clone())
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::SEE_OTHER);
    assert_eq!(
        response.headers()[header::LOCATION],
        "https://codex.example/"
    );
    let cookie = response
        .headers()
        .get_all(header::SET_COOKIE)
        .iter()
        .find(|value| value.to_str().unwrap().starts_with(crate::ACCOUNT_COOKIE))
        .unwrap()
        .to_str()
        .unwrap();
    let token = cookie.split(';').next().unwrap().split_once('=').unwrap().1;
    assert_eq!(
        relay.accounts.session(digest(token)).unwrap().unwrap().0.id,
        owner
    );
    assert_eq!(relay.accounts.logout_client(session).unwrap().len(), 2);
    assert!(relay.accounts.session(digest(token)).unwrap().is_none());
    assert_eq!(
        complete(State(relay.clone()), Path(flow), receiver)
            .await
            .unwrap_err(),
        StatusCode::GONE
    );
}

#[tokio::test]
async fn signing_out_before_web_handoff_invalidates_the_approval() {
    let (relay, _, session, headers) = fixture();
    let mut browser = HeaderMap::new();
    browser.insert(header::HOST, "codex.example".parse().unwrap());
    let start = web_start(State(relay.clone()), browser.clone())
        .await
        .unwrap();
    let flow = start.headers()[header::LOCATION]
        .to_str()
        .unwrap()
        .strip_prefix("https://login.example/account#authorize=")
        .unwrap()
        .to_owned();
    let cookie = start.headers()[header::SET_COOKIE].to_str().unwrap();
    assert!(cookie.starts_with("__Host-codex-transfer="));
    assert!(cookie.contains("Secure; HttpOnly; SameSite=Strict; Path=/"));
    assert!(!cookie.contains("Domain="));
    browser.insert(
        header::COOKIE,
        cookie.split(';').next().unwrap().parse().unwrap(),
    );
    let approved = approve(State(relay.clone()), Path(flow.clone()), headers.clone())
        .await
        .unwrap();
    assert_eq!(
        approved.0["redirect"],
        format!("https://codex.example/relay/auth/complete/{flow}")
    );

    // 登录站已批准，工作区尚未领取。此时退出不能让迟到的回跳重新登录。
    let response = crate::logout(State(relay.clone()), headers)
        .await
        .unwrap()
        .into_response();
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    assert!(relay.accounts.session(session).unwrap().is_none());
    assert_eq!(
        complete(State(relay), Path(flow), browser)
            .await
            .unwrap_err(),
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn desktop_approval_returns_to_its_credential_and_cancel_cannot_authorize() {
    let (relay, owner, _, headers) = fixture();
    let credential = format!("cm_device_{}", random_key());
    let mut native = HeaderMap::new();
    native.insert(
        header::AUTHORIZATION,
        format!("Bearer {credential}").parse().unwrap(),
    );
    let public = "ab".repeat(32);
    let started = desktop_start(
        State(relay.clone()),
        native.clone(),
        Json(DesktopStart {
            public_key: public.clone(),
            name: "合成电脑".into(),
        }),
    )
    .await
    .unwrap()
    .0;
    let flow = started["id"].as_str().unwrap().to_owned();
    assert_eq!(
        desktop_poll(State(relay.clone()), Path(flow.clone()), native.clone())
            .await
            .unwrap()
            .0["approved"],
        false
    );
    let mut wrong = native.clone();
    wrong.insert(
        header::AUTHORIZATION,
        format!("Bearer cm_device_{}", random_key())
            .parse()
            .unwrap(),
    );
    assert_eq!(
        desktop_poll(State(relay.clone()), Path(flow.clone()), wrong)
            .await
            .unwrap_err(),
        StatusCode::NOT_FOUND
    );
    let approved = approve(State(relay.clone()), Path(flow.clone()), headers.clone())
        .await
        .unwrap();
    assert_eq!(approved.0, json!({ "redirect": null }));
    assert_eq!(
        desktop_poll(State(relay.clone()), Path(flow.clone()), native.clone())
            .await
            .unwrap()
            .0["approved"],
        true
    );
    let id = crate::workspace::public_key_id(&public).unwrap();
    assert_eq!(
        relay.accounts.desktop_owner(&credential, &id).unwrap(),
        Some(owner.clone())
    );
    assert!(relay.accounts.has_device_access(&owner, &id).unwrap());
    assert_eq!(
        desktop_cancel(State(relay.clone()), Path(flow), native.clone())
            .await
            .unwrap_err(),
        StatusCode::CONFLICT
    );
    desktop_logout(State(relay.clone()), Path(id.clone()), native.clone())
        .await
        .unwrap();
    assert!(relay
        .accounts
        .desktop_owner(&credential, &id)
        .unwrap()
        .is_none());
    assert_eq!(relay.accounts.desktops(&owner).unwrap().len(), 1);
    let next = desktop_start(
        State(relay.clone()),
        native.clone(),
        Json(DesktopStart {
            public_key: public,
            name: "合成电脑".into(),
        }),
    )
    .await
    .unwrap()
    .0;
    let next = next["id"].as_str().unwrap().to_owned();
    desktop_cancel(State(relay.clone()), Path(next.clone()), native)
        .await
        .unwrap();
    assert_eq!(
        approve(State(relay.clone()), Path(next), headers)
            .await
            .unwrap_err(),
        StatusCode::GONE
    );
}

#[test]
fn github_identity_is_stable_and_legacy_link_preserves_account_and_client() {
    let (relay, owner, session, _) = fixture();
    let accounts = &relay.accounts;
    let peer = digest(&random_key());
    accounts
        .transfer_session(session, peer, None)
        .unwrap()
        .unwrap();
    let linked = digest(&random_key());
    assert_eq!(
        accounts
            .github_login("100", "synthetic", Some(session), linked, Some(session))
            .unwrap()
            .unwrap()
            .id,
        owner
    );
    let other_device = digest(&random_key());
    assert_eq!(
        accounts
            .github_login("100", "renamed", None, other_device, None)
            .unwrap()
            .unwrap()
            .id,
        owner
    );
    let another = accounts
        .github_login("200", "other", None, digest(&random_key()), None)
        .unwrap()
        .unwrap();
    assert_ne!(another.id, owner);
    assert!(accounts
        .github_login("200", "other", Some(linked), digest(&random_key()), None)
        .unwrap()
        .is_none());
    assert_eq!(accounts.logout_client(linked).unwrap().len(), 2);
    assert!(accounts.session(peer).unwrap().is_none());
    assert!(accounts.session(other_device).unwrap().is_some());
}

#[tokio::test]
async fn expired_or_cross_origin_approval_never_binds_a_desktop() {
    let (relay, _, _, mut headers) = fixture();
    let flow = relay
        .login
        .insert(Destination::Web {
            browser: digest(&random_key()),
            origin: relay.origin.to_string(),
        })
        .unwrap();
    headers.insert(header::ORIGIN, "https://unrelated.example".parse().unwrap());
    assert_eq!(
        approve(State(relay.clone()), Path(flow.clone()), headers.clone())
            .await
            .unwrap_err(),
        StatusCode::FORBIDDEN
    );
    headers.insert(header::ORIGIN, "https://login.example".parse().unwrap());
    relay
        .login
        .pending
        .lock()
        .unwrap()
        .get_mut(&digest(&flow))
        .unwrap()
        .expires = Instant::now();
    assert_eq!(
        approve(State(relay), Path(flow), headers)
            .await
            .unwrap_err(),
        StatusCode::GONE
    );
}

#[tokio::test]
async fn github_callback_requires_state_and_browser_and_cancellation_can_be_retried() {
    let (mut relay, _, _, headers) = fixture();
    let config = &mut Arc::get_mut(&mut relay.login).unwrap().config;
    config.github_client_id = "synthetic-client".into();
    config.github_client_secret = "synthetic-secret".into();
    let response = begin_github(&relay, &headers, None, false).unwrap();
    let url = Url::parse(response.headers()[header::LOCATION].to_str().unwrap()).unwrap();
    assert_eq!(url.origin().ascii_serialization(), "https://github.com");
    let params: HashMap<_, _> = url.query_pairs().into_owned().collect();
    assert_eq!(params["scope"], "");
    assert_eq!(params["code_challenge_method"], "S256");
    assert_eq!(
        params["redirect_uri"],
        "https://login.example/relay/auth/github/callback"
    );
    let state = params["state"].clone();
    let verifier = relay
        .login
        .oauth
        .lock()
        .unwrap()
        .get(&digest(&state))
        .unwrap()
        .verifier
        .clone();
    assert_eq!(
        params["code_challenge"],
        URL_SAFE_NO_PAD.encode(digest(&verifier))
    );
    let callback = || Callback {
        state: state.clone(),
        code: None,
        error: Some("access_denied".into()),
    };
    let rejected = github_callback(State(relay.clone()), headers.clone(), Query(callback()))
        .await
        .unwrap();
    assert!(rejected.headers()[header::LOCATION]
        .to_str()
        .unwrap()
        .contains("expired"));
    assert_eq!(relay.login.oauth.lock().unwrap().len(), 1);
    let cookie = response.headers()[header::SET_COOKIE]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap();
    let mut browser = headers;
    browser.insert(header::COOKIE, cookie.parse().unwrap());
    let cancelled = github_callback(State(relay.clone()), browser.clone(), Query(callback()))
        .await
        .unwrap();
    assert!(cancelled.headers()[header::LOCATION]
        .to_str()
        .unwrap()
        .contains("cancelled"));
    assert!(relay.login.oauth.lock().unwrap().is_empty());
    let replay = github_callback(State(relay.clone()), browser.clone(), Query(callback()))
        .await
        .unwrap();
    assert!(replay.headers()[header::LOCATION]
        .to_str()
        .unwrap()
        .contains("expired"));
    assert!(begin_github(&relay, &browser, None, false).is_ok());
}
