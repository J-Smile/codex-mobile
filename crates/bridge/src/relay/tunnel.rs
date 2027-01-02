use super::{
    link::{
        append_frame, protocol_error, DesktopSender, BATCH_RECORDS, CONNECT_TIMEOUT, FRAME_LIMIT,
    },
    Identity, RemoteAccess, NOISE, PROLOGUE,
};
use crate::{auth::RelayPhone, http::Bridge, images::MAX_IMAGE_BYTES, BridgeError, Result};
use axum::{
    body::Body,
    http::{Method, Request, Uri},
};
use bytes::{Buf, Bytes, BytesMut};
use futures_util::{future::BoxFuture, FutureExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::HashMap, sync::Arc};
use tokio::{
    sync::{broadcast, mpsc, Semaphore},
    task::JoinSet,
};
use tokio_util::sync::CancellationToken;

// 两片文件与正文、窗口确认共用原 16 KiB 预算。
const CHUNK: usize = 7 * 1024;
const LIVE_BATCH_BYTES: usize = 16 * 1024;
const AUTH: u8 = 1;
const AUTH_RESULT: u8 = 2;
const REQUEST: u8 = 3;
const REQUEST_DATA: u8 = 4;
const CANCEL: u8 = 5;
const RESPONSE: u8 = 6;
const RESPONSE_DATA: u8 = 7;
const RESPONSE_END: u8 = 8;
const RESPONSE_ERROR: u8 = 9;
const RESPONSE_NEXT: u8 = 10;
const RESPONSE_HEADERS: &[&str] = &[
    "content-type",
    "content-length",
    "content-range",
    "accept-ranges",
    "cache-control",
    "content-disposition",
];

const RECEIVE_WINDOW: usize = 8;

struct Frames {
    incoming: mpsc::Receiver<Bytes>,
    batch: Bytes,
}

impl Frames {
    async fn next(&mut self) -> Result<Bytes> {
        if self.batch.is_empty() {
            self.batch = self
                .incoming
                .recv()
                .await
                .ok_or_else(|| BridgeError::unavailable("手机加密连接已关闭。"))?;
        }
        if self.batch.len() < 2 {
            return Err(protocol_error("short ciphertext batch"));
        }
        let size = usize::from(self.batch.get_u16());
        if size == 0 || self.batch.len() < size {
            return Err(protocol_error("invalid ciphertext length"));
        }
        Ok(self.batch.split_to(size))
    }
}

// 参数对应现有加密会话边界，peer 仅增加本次设备授权，不另建状态包装。
#[allow(clippy::too_many_arguments)]
pub(super) async fn serve(
    app: Arc<Bridge>,
    access: &RemoteAccess,
    identity: &Identity,
    sender: &DesktopSender,
    session: &str,
    origin: &str,
    incoming: mpsc::Receiver<Bytes>,
    peer: Option<String>,
) -> Result<()> {
    let mut revoked = access.revoked.subscribe();
    let mut frames = Frames {
        incoming,
        batch: Bytes::new(),
    };
    let (mut cipher, phone_id, allowed) = tokio::time::timeout(CONNECT_TIMEOUT, async {
        let private = hex::decode(&identity.private).map_err(protocol_error)?;
        let mut handshake = snow::Builder::new(NOISE.parse().map_err(protocol_error)?)
            .prologue(PROLOGUE)
            .map_err(protocol_error)?
            .local_private_key(&private)
            .map_err(protocol_error)?
            .build_responder()
            .map_err(protocol_error)?;
        let mut output = [0; 256];
        if handshake
            .read_message(&frames.next().await?, &mut output)
            .map_err(protocol_error)?
            != 0
        {
            return Err(protocol_error("unexpected handshake payload"));
        }
        let phone_id = crate::digest(
            handshake
                .get_remote_static()
                .ok_or_else(|| protocol_error("phone key"))?,
        );
        let size = handshake
            .write_message(&[], &mut output)
            .map_err(protocol_error)?;
        let mut batch = Vec::new();
        append_frame(&mut batch, &output[..size]);
        sender.send(session, batch).await?;

        let mut cipher = handshake.into_transport_mode().map_err(protocol_error)?;
        let encrypted = frames.next().await?;
        let mut plaintext = vec![0; encrypted.len()];
        let size = cipher
            .read_message(&encrypted, &mut plaintext)
            .map_err(protocol_error)?;
        let (kind, id, data) = decode(&plaintext[..size])?;
        if kind != AUTH || id != 0 || data.len() > 1024 {
            return Err(protocol_error("expected authentication"));
        }
        let auth = serde_json::from_slice::<Value>(data)?;
        // 云端将设备授权绑定到本次连接和 Noise 公钥，不写入手机长期信任。
        let allowed = if let Some(peer) = peer {
            peer == phone_id
        } else {
            access
                .authorize(
                    &phone_id,
                    auth["ticket"].as_str().unwrap_or(""),
                    auth["name"].as_str().unwrap_or(""),
                )
                .await?
        };
        Ok::<_, BridgeError>((cipher, phone_id, allowed))
    })
    .await
    .map_err(protocol_error)??;

    let status: &[u8] = if allowed { b"ok" } else { b"revoked" };
    let mut batch = Vec::new();
    encrypt_record(&mut cipher, &record(AUTH_RESULT, 0, status), &mut batch)?;
    sender.send(session, batch).await?;
    if !allowed {
        return Ok(());
    }

    tokio::select! {
        result = requests(app, sender, session, origin, cipher, frames, RelayPhone::new(&phone_id)) => result,
        _ = async {
            loop {
                match revoked.recv().await {
                    Ok(id) if id != phone_id => continue,
                    Ok(_) | Err(broadcast::error::RecvError::Closed | broadcast::error::RecvError::Lagged(_)) => break,
                }
            }
        } => Ok(())
    }
}

struct Active {
    cancel: CancellationToken,
    credit: Arc<Semaphore>,
    realtime: bool,
}

async fn requests(
    app: Arc<Bridge>,
    sender: &DesktopSender,
    session: &str,
    origin: &str,
    mut cipher: snow::TransportState,
    mut frames: Frames,
    phone: RelayPhone,
) -> Result<()> {
    let (responses, mut output) = mpsc::channel::<Outgoing>(16);
    let (events, mut event_output) = mpsc::channel::<Outgoing>(16);
    let mut incoming = HashMap::<u32, Incoming>::new();
    let mut active = HashMap::<u32, Active>::new();
    let mut tasks = JoinSet::<u32>::new();
    let mut plaintext = vec![0; FRAME_LIMIT];
    let mut sending: Option<BoxFuture<'static, Result<()>>> = None;
    let mut pending_response: Option<Outgoing> = None;
    let mut pending_event: Option<Outgoing> = None;
    loop {
        let ciphertext = tokio::select! {
            frame = frames.next() => frame?,
            result = async { sending.as_mut().unwrap().await }, if sending.is_some() => {
                result?;
                sending = None;
                continue;
            }
            message = async {
                tokio::select! {
                    biased;
                    message = async { pending_event.take().unwrap() }, if pending_event.is_some() => message,
                    Some(message) = event_output.recv() => message,
                    message = async { pending_response.take().unwrap() }, if pending_response.is_some() => message,
                    Some(message) = output.recv() => message,
                }
            }, if sending.is_none() => {
                let mut batch = Vec::new();
                if !message.cancel.is_cancelled() {
                    encrypt_record(&mut cipher, &message.bytes, &mut batch)?;
                }
                // 小事件连续先发。给普通响应留出最后一个槽位和至少一片空间，避免文件饿死。
                let batch_limit = if active.values().any(|request| request.realtime) { LIVE_BATCH_BYTES } else { BATCH_RECORDS * (CHUNK + 23) };
                for index in 1..BATCH_RECORDS {
                    let mut appended = false;
                    let events_first = index < BATCH_RECORDS - 1 && batch.len() <= LIVE_BATCH_BYTES - 2 * (CHUNK + 23);
                    for realtime in [events_first, !events_first] {
                        let message = if realtime {
                            pending_event.take().or_else(|| event_output.try_recv().ok())
                        } else {
                            pending_response.take().or_else(|| output.try_recv().ok())
                        };
                        let Some(message) = message else { continue; };
                        if message.cancel.is_cancelled() { continue; }
                        // 文件放不下时保留原通道顺序，剩余空间继续装小事件。
                        if batch.len() + message.bytes.len() + 18 > batch_limit {
                            if realtime { pending_event = Some(message); } else { pending_response = Some(message); }
                            continue;
                        }
                        encrypt_record(&mut cipher, &message.bytes, &mut batch)?;
                        appended = true;
                        break;
                    }
                    if !appended { break; }
                }
                if !batch.is_empty() {
                    let sender = sender.clone();
                    let session = session.to_owned();
                    sending = Some(async move { sender.send(&session, batch).await }.boxed());
                }
                continue;
            }
            Some(task) = tasks.join_next(), if !tasks.is_empty() => {
                active.remove(&task.map_err(protocol_error)?);
                continue;
            }
        };
        let len = cipher
            .read_message(&ciphertext, &mut plaintext)
            .map_err(protocol_error)?;
        let (kind, id, data) = decode(&plaintext[..len])?;
        if id == 0 {
            return Err(protocol_error("invalid request id"));
        }
        match kind {
            REQUEST if !incoming.contains_key(&id) && !active.contains_key(&id) => {
                if incoming.len() + active.len() >= 48 {
                    events
                        .try_send(Outgoing {
                            bytes: record(RESPONSE_ERROR, id, &[]),
                            cancel: CancellationToken::new(),
                        })
                        .map_err(protocol_error)?;
                    continue;
                }
                incoming.insert(id, Incoming::start(data)?);
            }
            REQUEST_DATA => {
                if let Some(request) = incoming.get_mut(&id) {
                    request.append(data)?;
                }
            }
            CANCEL => {
                incoming.remove(&id);
                if let Some(task) = active.get(&id) {
                    task.cancel.cancel();
                }
                continue;
            }
            RESPONSE_NEXT => {
                let granted = match data {
                    [] => 1,
                    [count] if (1..=RECEIVE_WINDOW).contains(&usize::from(*count)) => {
                        usize::from(*count)
                    }
                    _ => return Err(protocol_error("invalid response window")),
                };
                if let Some(task) = active.get(&id) {
                    task.credit.add_permits(
                        granted.min(RECEIVE_WINDOW.saturating_sub(task.credit.available_permits())),
                    );
                }
                continue;
            }
            _ => return Err(protocol_error("unknown record")),
        }
        if incoming
            .get(&id)
            .is_some_and(|request| request.body.len() == request.head.length)
        {
            let request = incoming.remove(&id).unwrap();
            let credit = Arc::new(Semaphore::new(request.head.response_window));
            let realtime = request
                .head
                .path
                .split('?')
                .next()
                .is_some_and(|path| path.ends_with("/events"));
            let request = request.request(origin);
            let app = app.clone();
            let phone = phone.clone();
            let responses = if realtime {
                events.clone()
            } else {
                responses.clone()
            };
            let cancel = CancellationToken::new();
            active.insert(
                id,
                Active {
                    cancel: cancel.clone(),
                    credit: credit.clone(),
                    realtime,
                },
            );
            tasks.spawn(async move {
                tokio::select! {
                    _ = cancel.cancelled() => {},
                    _ = respond(app, request, phone, id, responses, credit, cancel.clone()) => {},
                }
                id
            });
        }
    }
}

struct Outgoing {
    bytes: Vec<u8>,
    cancel: CancellationToken,
}

fn encrypt_record(
    cipher: &mut snow::TransportState,
    message: &[u8],
    batch: &mut Vec<u8>,
) -> Result<()> {
    let mut bytes = vec![0; message.len() + 16];
    let length = cipher
        .write_message(message, &mut bytes)
        .map_err(protocol_error)?;
    append_frame(batch, &bytes[..length]);
    Ok(())
}

async fn respond(
    app: Arc<Bridge>,
    request: Result<Request<Body>>,
    phone: RelayPhone,
    id: u32,
    responses: mpsc::Sender<Outgoing>,
    credit: Arc<Semaphore>,
    cancel: CancellationToken,
) -> Result<()> {
    use axum::response::IntoResponse;
    let response = match request {
        Ok(request) => app.relay_http(request, phone).await,
        Err(error) => error.into_response(),
    };
    let (parts, body) = response.into_parts();
    let headers: HashMap<_, _> = RESPONSE_HEADERS
        .iter()
        .filter_map(|name| {
            parts
                .headers
                .get(*name)
                .and_then(|value| value.to_str().ok())
                .map(|value| (*name, value))
        })
        .collect();
    let head = serde_json::to_vec(&json!({"status":parts.status.as_u16(),"headers":headers}))?;
    responses
        .send(Outgoing {
            bytes: record(RESPONSE, id, &head),
            cancel: cancel.clone(),
        })
        .await
        .map_err(protocol_error)?;
    let mut stream = body.into_data_stream();
    while let Some(chunk) = stream.next().await {
        let Ok(chunk) = chunk else {
            responses
                .send(Outgoing {
                    bytes: record(RESPONSE_ERROR, id, &[]),
                    cancel: cancel.clone(),
                })
                .await
                .map_err(protocol_error)?;
            return Ok(());
        };
        for part in chunk.chunks(CHUNK) {
            credit.acquire().await.map_err(protocol_error)?.forget();
            responses
                .send(Outgoing {
                    bytes: record(RESPONSE_DATA, id, part),
                    cancel: cancel.clone(),
                })
                .await
                .map_err(protocol_error)?;
        }
    }
    responses
        .send(Outgoing {
            bytes: record(RESPONSE_END, id, &[]),
            cancel,
        })
        .await
        .map_err(protocol_error)?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RequestHead {
    method: String,
    path: String,
    length: usize,
    content_type: Option<String>,
    contract: Option<String>,
    range: Option<String>,
    last_event_id: Option<String>,
    file_name: Option<String>,
    #[serde(default)]
    response_window: usize,
}

struct Incoming {
    head: RequestHead,
    body: BytesMut,
}

impl Incoming {
    fn start(data: &[u8]) -> Result<Self> {
        let head = serde_json::from_slice::<RequestHead>(data)?;
        let max = if head.path == "/api/images" {
            MAX_IMAGE_BYTES
        } else {
            1024 * 1024
        };
        if head.length > max || head.response_window > RECEIVE_WINDOW {
            return Err(protocol_error("request body size"));
        }
        Ok(Self {
            head,
            body: BytesMut::new(),
        })
    }
    fn append(&mut self, data: &[u8]) -> Result<()> {
        if data.len() > 48 * 1024 || self.body.len() + data.len() > self.head.length {
            return Err(protocol_error("invalid request chunk"));
        }
        self.body.extend_from_slice(data);
        Ok(())
    }
    fn request(self, origin: &str) -> Result<Request<Body>> {
        let uri = self.head.path.parse::<Uri>().map_err(protocol_error)?;
        let method = self.head.method.parse::<Method>().map_err(protocol_error)?;
        if !self.head.path.starts_with("/api/")
            || uri.authority().is_some()
            || !matches!(
                method,
                Method::GET
                    | Method::HEAD
                    | Method::POST
                    | Method::PATCH
                    | Method::DELETE
                    | Method::PUT
            )
        {
            return Err(BridgeError::invalid("云连接只支持本机 Codex Mobile API。"));
        }
        let host = origin.split_once("://").expect("云端地址已校验").1;
        let mut builder = Request::builder()
            .method(method)
            .uri(uri)
            .header("host", host)
            .header("origin", origin);
        if let Some(content_type) = self.head.content_type {
            builder = builder.header("content-type", content_type);
        }
        if let Some(contract) = self.head.contract {
            builder = builder.header("x-codex-mobile-contract", contract);
        }
        if let Some(file_name) = self.head.file_name {
            builder = builder.header("x-file-name", file_name);
        }
        if let Some(range) = self.head.range {
            builder = builder.header("range", range);
        }
        if let Some(last_event_id) = self.head.last_event_id {
            builder = builder.header("last-event-id", last_event_id);
        }
        builder
            .body(Body::from(self.body.freeze()))
            .map_err(protocol_error)
    }
}

fn record(kind: u8, id: u32, data: &[u8]) -> Vec<u8> {
    let mut output = Vec::with_capacity(5 + data.len());
    output.push(kind);
    output.extend_from_slice(&id.to_be_bytes());
    output.extend_from_slice(data);
    output
}

fn decode(message: &[u8]) -> Result<(u8, u32, &[u8])> {
    let (head, data) = message
        .split_at_checked(5)
        .ok_or_else(|| protocol_error("short record"))?;
    Ok((
        head[0],
        u32::from_be_bytes(head[1..].try_into().unwrap()),
        data,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn old_clients_can_upload_full_size_frames_to_the_smaller_batch_sender() {
        let mut request = Incoming::start(
            &serde_json::to_vec(
                &json!({"method":"POST","path":"/api/images","length":96*1024,"responseWindow":8}),
            )
            .unwrap(),
        )
        .unwrap();
        request.append(&vec![7; 48 * 1024]).unwrap();
        request.append(&vec![8; 48 * 1024]).unwrap();
        assert_eq!(request.body.len(), 96 * 1024);
        assert!(request.append(&[1]).is_err());
    }
    use crate::{
        config::ServiceConfig,
        test_support::{Fixture, MockDesktop},
    };
    use axum::{http::StatusCode, routing::post, Router};
    use std::time::Duration;

    #[tokio::test]
    #[ignore = "通过 npm run test:relay 使用实际手机客户端和隔离 core"]
    async fn realtime_large_transfers_keep_text_events_flowing() {
        use tokio::io::AsyncWriteExt;
        let shaped = std::env::var_os("CODEX_MOBILE_TEST_SHAPED").is_some();
        tokio::time::timeout(Duration::from_secs(if shaped { 600 } else { 30 }), async {
            let accounts = codex_mobile_relay::Accounts::open(std::path::Path::new(":memory:")).unwrap();
            let keys = accounts.create("实时压力夹具").unwrap();
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let origin = format!("http://{}", listener.local_addr().unwrap());
            let mut router = codex_mobile_relay::router(origin.clone(), accounts);
            if shaped {
                // 每次请求入口及响应头各延迟50ms，各流单独限速；不模拟公网共享带宽或SSE逐消息传播时延。
                router = router.layer(axum::middleware::from_fn(|request: Request<Body>, next: axum::middleware::Next| async move {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    let (head, body) = request.into_parts();
                    let body = Body::from_stream(body.into_data_stream().then(|chunk| async move {
                        if let Ok(bytes) = &chunk { tokio::time::sleep(Duration::from_secs_f64(bytes.len() as f64 / 250_000.0)).await; }
                        chunk
                    }));
                    let response = next.run(Request::from_parts(head, body)).await;
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    let (head, body) = response.into_parts();
                    axum::http::Response::from_parts(head, Body::from_stream(body.into_data_stream().then(|chunk| async move {
                        if let Ok(bytes) = &chunk { tokio::time::sleep(Duration::from_secs_f64(bytes.len() as f64 / 250_000.0)).await; }
                        chunk
                    })))
                }));
            }
            let relay = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
            let login = reqwest::Client::new().post(format!("{origin}/relay/account")).header("origin", &origin).json(&json!({"loginKey":keys.login_key})).send().await.unwrap();
            assert_eq!(login.status(), 200);
            let cookie = login.headers()["set-cookie"].to_str().unwrap().split(';').next().unwrap();
            let fixture = Fixture::new();
            let mock = MockDesktop::start_control_fixture(&fixture).await;
            let id = crate::native_test_support::CHAT;
            let thread = crate::test_support::official_thread(id, true);
            mock.set_thread(id, thread).await;
            mock.native_threads.lock().await.push(crate::test_support::native_thread(id, json!("project")));
            rusqlite::Connection::open(fixture.paths.codex_home.join("state_5.sqlite")).unwrap()
                .execute("INSERT INTO threads (id,title,cwd,thread_source) VALUES (?,'实时压力夹具','/fixture','user')", [id]).unwrap();
            let access = Arc::new(RemoteAccess::open(fixture.paths.data_home.clone()).unwrap());
            access.configure(&origin, "隔离电脑", &keys.desktop_key).await.unwrap();
            let app = Bridge::open_with_host(fixture.paths.clone(), ServiceConfig { port: 0, bind: "127.0.0.1".into(), ..Default::default() }, false, std::sync::Weak::new(), access.clone()).unwrap();
            app.session.enable_shared_fixture();
            app.session.connect().await.unwrap();
            let server = app.start().await.unwrap();
            tokio::time::timeout(Duration::from_secs(3), async {
                while access.status().await["state"] != "online" { tokio::time::sleep(Duration::from_millis(10)).await; }
            }).await.unwrap();
            let invitation = access.pairing().await.unwrap()["link"].clone();
            // 注入端与客户端读取使用同一 Node 单调时钟；不把结果当作公网或 paint 延迟。
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let probe_url = format!("http://{}/probe", listener.local_addr().unwrap());
            let events = mock.broadcasts.clone();
            let probe = tokio::spawn(async move {
                axum::serve(listener, Router::new().route("/probe", post(move |axum::Json(value): axum::Json<Value>| {
                    let events = events.clone();
                    async move {
                        if value["id"] == 1 { events.send(json!({"method":"item/started","params":{"threadId":id,"turnId":format!("turn-{id}"),"item":{"id":"relay-probe","type":"agentMessage","text":""}}})).unwrap(); }
                        events.send(json!({"method":"item/agentMessage/delta","params":{"threadId":id,"turnId":format!("turn-{id}"),"itemId":"relay-probe","delta":format!("probe:{} ", value["id"].as_u64().unwrap())}})).unwrap();
                        StatusCode::NO_CONTENT
                    }
                }))).await.unwrap();
            });
            let node = std::env::var_os("CODEX_MOBILE_TEST_NODE").expect("请运行 npm run test:relay");
            let project = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
            let mut child = tokio::process::Command::new(node).args(["--disable-warning=ExperimentalWarning", "tests/fixtures/relay-realtime-client.mjs"]).current_dir(project)
                .stdin(std::process::Stdio::piped()).stdout(if shaped { std::process::Stdio::inherit() } else { std::process::Stdio::piped() }).stderr(if shaped { std::process::Stdio::inherit() } else { std::process::Stdio::piped() }).kill_on_drop(true).spawn().unwrap();
            child.stdin.take().unwrap().write_all(&serde_json::to_vec(&json!({"origin":origin,"cookie":cookie,"invitation":invitation,"probeUrl":probe_url,"threadId":id})).unwrap()).await.unwrap();
            let output = child.wait_with_output().await.unwrap();
            assert!(output.status.success(), "{}\n{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
            print!("{}", String::from_utf8_lossy(&output.stdout));
            assert_eq!(mock.count("thread/resume").await, 1);
            assert_eq!(mock.count("turn/start").await, 0);
            server.stop().await.unwrap();
            probe.abort();
            relay.abort();
        }).await.unwrap();
    }

    #[tokio::test]
    async fn slow_post_keeps_receiving_cancel_and_releases_core_subscription() {
        let started = std::time::Instant::now();
        tokio::time::timeout(Duration::from_secs(12), async {
            let fixture = Fixture::new();
            eprintln!("中转样例就绪 {:?}", started.elapsed());
            let mock = MockDesktop::start_control_fixture(&fixture).await;
            let id = crate::native_test_support::CHAT;
            let mut thread = crate::test_support::official_thread(id, true);
            thread["thread"]["turns"][0]["items"][0]["text"] = json!("实时正文".repeat(16 * 1024));
            mock.set_thread(id, thread).await;
            mock.native_threads.lock().await.push(crate::test_support::native_thread(id, json!("project")));
            let app = Bridge::open(fixture.paths.clone(), ServiceConfig { port: 0, bind: "127.0.0.1".into(), ..Default::default() }, false).unwrap();
            app.session.enable_shared_fixture();
            app.session.connect().await.unwrap();
            let server = app.start().await.unwrap();
            eprintln!("桥接已启动 {:?}", started.elapsed());
            let mut image = vec![7; 256 * 1024];
            image[..8].copy_from_slice(&[137, 80, 78, 71, 13, 10, 26, 10]);
            let image = (crate::images::Images { directory: fixture.paths.data_home.join("images") })
                .save(&image, "并发取消.png").unwrap();
            let (posted, mut received) = mpsc::channel::<Bytes>(8);
            let release = Arc::new(Semaphore::new(0));
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let endpoint = format!("http://{}", listener.local_addr().unwrap());
            let sink = {
                let release = release.clone();
                tokio::spawn(async move {
                    axum::serve(listener, Router::new().route("/send", post(move |body: Bytes| {
                        let posted = posted.clone();
                        let release = release.clone();
                        async move {
                            posted.send(body).await.unwrap();
                            release.acquire().await.unwrap().forget();
                            StatusCode::NO_CONTENT
                        }
                    }))).await.unwrap();
                })
            };
            let builder = || snow::Builder::new(NOISE.parse().unwrap());
            let desktop_key = builder().generate_keypair().unwrap();
            let phone_key = builder().generate_keypair().unwrap();
            let mut phone = builder().local_private_key(&phone_key.private).unwrap().remote_public_key(&desktop_key.public).unwrap().build_initiator().unwrap();
            let mut desktop = builder().local_private_key(&desktop_key.private).unwrap().build_responder().unwrap();
            let mut input = [0; 256];
            let mut output = [0; 256];
            let length = phone.write_message(&[], &mut input).unwrap();
            desktop.read_message(&input[..length], &mut output).unwrap();
            let length = desktop.write_message(&[], &mut input).unwrap();
            phone.read_message(&input[..length], &mut output).unwrap();
            let mut phone = phone.into_transport_mode().unwrap();
            let (send, incoming) = mpsc::channel(8);
            let sender = DesktopSender::new(endpoint, "fixture").unwrap();
            let task = tokio::spawn(async move {
                requests(app, &sender, "fixture", "http://localhost", desktop.into_transport_mode().unwrap(), Frames { incoming, batch: Bytes::new() }, RelayPhone::new("fixture")).await
            });
            let mut batch = Vec::new();
            encrypt_record(&mut phone, &record(REQUEST, 1, &serde_json::to_vec(&json!({"method":"GET","path":format!("/api/threads/{id}/events"),"length":0,"responseWindow":8})).unwrap()), &mut batch).unwrap();
            send.send(batch.into()).await.unwrap();
            let mut posted = received.recv().await.unwrap();
            eprintln!("首批实时数据已扣留 {:?}", started.elapsed());
            assert_eq!(release.available_permits(), 0);

            // 第一份实时POST被扣住时开始文件读取，让两个有界通道都持续有数据。
            let mut batch = Vec::new();
            encrypt_record(&mut phone, &record(REQUEST, 2, &serde_json::to_vec(&json!({"method":"GET","path":image["url"],"length":0,"responseWindow":8})).unwrap()), &mut batch).unwrap();
            send.send(batch.into()).await.unwrap();
            let decode_batch = |phone: &mut snow::TransportState, mut batch: Bytes| {
                assert!(batch.len() <= LIVE_BATCH_BYTES, "实际密文批次不能超过实时预算");
                let mut records = Vec::new();
                let mut plaintext = vec![0; FRAME_LIMIT];
                while !batch.is_empty() {
                    let length = usize::from(batch.get_u16());
                    let ciphertext = batch.split_to(length);
                    let length = phone.read_message(&ciphertext, &mut plaintext).expect("所有批次必须保持连续nonce");
                    let (kind, request, data) = decode(&plaintext[..length]).unwrap();
                    records.push((kind, request, data.to_vec()));
                }
                assert!(records.len() <= BATCH_RECORDS);
                records
            };
            let mut file_bytes = Vec::new();
            let mut progress = Vec::new();
            let mut realtime_batches = 0;
            let mut file_batches = 0;
            loop {
                let records = decode_batch(&mut phone, posted);
                let mut credits = [0_u8; 3];
                let mut full_file_parts = 0;
                for (kind, request, data) in records {
                    assert!(request == 1 || request == 2);
                    if kind == RESPONSE {
                        assert_eq!(serde_json::from_slice::<Value>(&data).unwrap()["status"], 200);
                    }
                    if kind == RESPONSE_DATA {
                        credits[request as usize] += 1;
                        if request == 2 {
                            full_file_parts += usize::from(data.len() == CHUNK);
                            file_bytes.extend_from_slice(&data);
                        }
                    }
                }
                if credits[1] > 0 { realtime_batches += 1; progress.push(1); }
                if credits[2] > 0 { file_batches += 1; progress.push(2); }
                if realtime_batches >= 2 && file_batches >= 3 && full_file_parts == 2 {
                    // 两片满帧已用尽预算；同一次64KiB读取的后续帧已排队，下一片由pending保留。
                    break;
                }
                let mut batch = Vec::new();
                for (request, &credit) in credits.iter().enumerate().skip(1) {
                    if credit > 0 {
                        encrypt_record(&mut phone, &record(RESPONSE_NEXT, request as u32, &[credit]), &mut batch).unwrap();
                    }
                }
                if !batch.is_empty() { send.send(batch.into()).await.unwrap(); }
                release.add_permits(1);
                posted = received.recv().await.unwrap();
            }
            assert!(progress.contains(&1) && progress.contains(&2), "实时与文件必须都持续前进");
            assert!(file_bytes.len() < 256 * 1024, "文件仍在传输才能验收取消");
            assert_eq!(&file_bytes[..8], &[137, 80, 78, 71, 13, 10, 26, 10]);
            assert!(file_bytes[8..].iter().all(|byte| *byte == 7));
            eprintln!("实时与文件并发传输已核对 {:?}", started.elapsed());

            let mut batch = Vec::new();
            encrypt_record(&mut phone, &record(CANCEL, 2, &[]), &mut batch).unwrap();
            encrypt_record(&mut phone, &record(CANCEL, 1, &[]), &mut batch).unwrap();
            encrypt_record(&mut phone, &record(REQUEST, 3, &serde_json::to_vec(&json!({"method":"GET","path":"/api/session","length":0,"responseWindow":8})).unwrap()), &mut batch).unwrap();
            send.send(batch.into()).await.unwrap();
            tokio::time::timeout(Duration::from_secs(3), async {
                while mock.count("thread/unsubscribe").await == 0 {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            }).await.expect("发送回执未完成时也必须处理取消并释放原 core 订阅");
            eprintln!("已释放原订阅 {:?}", started.elapsed());
            assert_eq!(release.available_permits(), 0);
            release.add_permits(1);
            loop {
                let records = decode_batch(&mut phone, received.recv().await.unwrap());
                assert!(records.iter().all(|record| record.1 == 3), "取消后的pending和排队数据不得再加密发送");
                let finished = records.iter().any(|record| record.0 == RESPONSE_END);
                for (kind, _, data) in records {
                    if kind == RESPONSE { assert_eq!(serde_json::from_slice::<Value>(&data).unwrap()["status"], 200); }
                }
                release.add_permits(1);
                if finished { break; }
            }
            assert_eq!(mock.count("turn/start").await, 0);
            drop(send);
            let _ = task.await.unwrap();
            eprintln!("取消后的会话响应已核对，中转已退出 {:?}", started.elapsed());
            server.stop().await.unwrap();
            sink.abort();
        }).await.unwrap();
    }
}
