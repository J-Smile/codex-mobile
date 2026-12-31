use super::*;
use crate::{
    app_server::AppServerConnection,
    native_test_support::{NativePipe, CHAT, OTHER},
    test_support::Fixture,
};
use futures_util::SinkExt;
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::{accept_async, tungstenite::Message, WebSocketStream};

type Exchange = (&'static str, Value, Value);

fn thread(id: &str, provider: &str) -> Exchange {
    (
        "thread/read",
        json!({"threadId":id,"includeTurns":false}),
        json!({"result":{"thread":{"id":id,"modelProvider":provider}}}),
    )
}

fn page(params: Value, model: &str, next: Option<&str>) -> Exchange {
    (
        "model/list",
        params,
        json!({"result":{"data":[{"model":model,"supportedReasoningEfforts":[
            {"reasoningEffort":"high"},{"reasoningEffort":"unsupported"}
        ]}],"nextCursor":next}}),
    )
}

async fn read_request(
    socket: &mut WebSocketStream<TcpStream>,
    (method, params, mut reply): Exchange,
) -> Message {
    let message = socket.next().await.unwrap().unwrap();
    let request: Value = serde_json::from_str(message.to_text().unwrap()).unwrap();
    assert_eq!(request["method"], method);
    if method != "codexMobile/attach" {
        assert_eq!(request["params"], params);
    }
    reply["id"] = request["id"].clone();
    Message::Text(reply.to_string().into())
}

async fn respond(socket: &mut WebSocketStream<TcpStream>, exchange: Exchange) {
    let reply = read_request(socket, exchange).await;
    socket.send(reply).await.unwrap();
}

struct Client {
    app: Arc<Bridge>,
    cookie: String,
    socket: WebSocketStream<TcpStream>,
    peer: Arc<NativePipe>,
    _fixture: Fixture,
}

impl Client {
    async fn new() -> Self {
        let fixture = Fixture::new();
        let app = Bridge::open(fixture.paths.clone(), ServiceConfig::default(), false).unwrap();
        let (peer, native) = NativePipe::start(&fixture.paths).await;
        rusqlite::Connection::open(fixture.paths.codex_home.join("state_5.sqlite"))
            .unwrap()
            .execute("INSERT INTO threads(id,model) VALUES (?,'saved-a')", [CHAT])
            .unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let runtime = fixture.runtime(&format!("ws://{}", listener.local_addr().unwrap()));
        let (control, socket) = tokio::join!(
            AppServerConnection::connect_broker(&runtime.url, &runtime.auth_token),
            async {
                let mut socket = accept_async(listener.accept().await.unwrap().0)
                    .await
                    .unwrap();
                respond(
                    &mut socket,
                    ("codexMobile/attach", Value::Null, json!({"result":{}})),
                )
                .await;
                socket
            }
        );
        let control = control.unwrap();
        control.bind_runtime(fixture.paths.runtime_home.clone(), runtime);
        control.bind_official(native).unwrap();
        app.session.install_native(control);
        let token = app.native_workspace_session(None).await.unwrap().unwrap();
        Self {
            app,
            cookie: format!("cm_session={token}"),
            socket,
            peer,
            _fixture: fixture,
        }
    }

    async fn options(&mut self, query: &str, script: Vec<Exchange>) -> Result<Value> {
        let request = Request::get(format!("/api/model-options?{query}"))
            .header("cookie", &self.cookie)
            .body(Body::empty())
            .unwrap();
        let (response, ()) = tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(self.app.route(request, None), async {
                for exchange in script {
                    respond(&mut self.socket, exchange).await;
                }
            })
        })
        .await
        .unwrap();
        let response = response?;
        assert_eq!(response.status(), 200);
        assert_eq!(response.headers()["cache-control"], "no-store");
        let body = to_bytes(response.into_body(), 65536).await.unwrap();
        Ok(serde_json::from_slice(&body).unwrap())
    }
}

#[tokio::test]
async fn model_catalog_scopes_all_pages_and_history_without_overriding_defaults() {
    let mut client = Client::new().await;
    let preview = client.options("preview=1", vec![]).await.unwrap();
    assert!(preview.get("models").is_none() && preview.get("recentModels").is_none());
    let default = client
        .options("", vec![page(json!({}), "default", None)])
        .await
        .unwrap();
    assert_eq!(default["models"][0]["model"], "default");
    assert_eq!(
        default["recentModels"],
        json!(["desktop-default", "saved-a"])
    );
    let options = client
        .options(
            &format!("threadId={CHAT}&modelProvider=ignored"),
            vec![
                thread(CHAT, "provider-a"),
                page(json!({"modelProvider":"provider-a"}), "one", Some("next")),
                page(
                    json!({"modelProvider":"provider-a","cursor":"next"}),
                    "two",
                    None,
                ),
            ],
        )
        .await
        .unwrap();
    assert_eq!(
        options["models"],
        json!([
            {"model":"one","efforts":["high"]},{"model":"two","efforts":["high"]}
        ])
    );
    assert_eq!(options["recentModels"], json!(["saved-a"]));
    assert!(!options.to_string().contains("provider-a"));
    client.peer.reads.lock().await.get_mut(OTHER).unwrap()["thread"]["hostId"] = json!("remote");
    let denied = client
        .options(&format!("threadId={OTHER}"), vec![])
        .await
        .unwrap_err();
    assert_eq!(denied.status, 403);
}

#[tokio::test]
async fn model_catalog_keeps_overlapping_pages_on_their_own_channels() {
    let mut client = Client::new().await;
    let app = client.app.clone();
    let first = app.session.model_catalog(Some(CHAT), &[]);
    let second = async {
        // A 的下一页暂不回复。B 在同一连接使用相同游标，拒绝只能结束 B 的读取。
        respond(&mut client.socket, thread(CHAT, "a")).await;
        respond(
            &mut client.socket,
            page(json!({"modelProvider":"a"}), "a1", Some("shared")),
        )
        .await;
        let delayed = read_request(
            &mut client.socket,
            page(json!({"modelProvider":"a","cursor":"shared"}), "a2", None),
        )
        .await;
        let error = client
            .options(
                &format!("threadId={OTHER}"),
                vec![
                    thread(OTHER, "b"),
                    page(json!({"modelProvider":"b"}), "b1", Some("shared")),
                    (
                        "model/list",
                        json!({"modelProvider":"b","cursor":"shared"}),
                        json!({"error":{"code":-32600,"message":"private",
                            "data":{"type":"modelProviderMismatch"}}}),
                    ),
                ],
            )
            .await
            .unwrap_err();
        client.socket.send(delayed).await.unwrap();
        error
    };
    let (models, error) = tokio::time::timeout(Duration::from_secs(5), async {
        tokio::join!(first, second)
    })
    .await
    .unwrap();
    assert_eq!(error.status, 409);
    assert!(error.message.contains("不匹配"));
    assert_eq!(
        models.unwrap(),
        [
            json!({"model":"a1","efforts":[]}),
            json!({"model":"a2","efforts":[]})
        ]
    );
}

#[tokio::test]
async fn model_catalog_rejects_partial_results_and_rereads_only_the_original_channel() {
    let mut client = Client::new().await;
    let query = format!("threadId={CHAT}");
    for (kind, hint) in [
        ("modelProviderNotConfigured", "未配置"),
        ("modelProviderPolicyConflict", "管理策略"),
        ("modelProviderMismatch", "不匹配"),
        ("unknown", "未能确认"),
    ] {
        let error = client.options(&query, vec![
            thread(CHAT, "a"),
            page(json!({"modelProvider":"a"}), "partial", Some("2")),
            ("model/list", json!({"modelProvider":"a","cursor":"2"}),
                json!({"error":{"code":-32600,"message":"private","data":{"type":kind,"modelProvider":"a","baseUrl":"private"}}})),
        ]).await.unwrap_err();
        assert!(error.message.contains(hint));
        assert!(!serde_json::to_string(&error).unwrap().contains("private"));
    }
    for (id, provider) in [(OTHER, "b"), (CHAT, "a")] {
        let options = client
            .options(
                &format!("threadId={id}"),
                vec![
                    thread(id, provider),
                    page(json!({"modelProvider":provider}), provider, None),
                ],
            )
            .await
            .unwrap();
        assert_eq!(
            options["models"],
            json!([{"model":provider,"efforts":["high"]}])
        );
    }
}

#[tokio::test]
async fn model_catalog_never_retries_unknown_ownership_or_bad_pages_on_the_default() {
    let mut client = Client::new().await;
    let query = format!("threadId={CHAT}");
    for row in [
        json!({"id":OTHER,"modelProvider":"b"}),
        json!({"id":CHAT}),
        json!({"id":CHAT,"modelProvider":" "}),
    ] {
        let mut read = thread(CHAT, "a");
        read.2 = json!({"result":{"thread":row}});
        let error = client.options(&query, vec![read]).await.unwrap_err();
        assert!(error.message.contains("供应商"));
    }
    let error = client
        .options(
            &query,
            vec![
                thread(CHAT, "a"),
                page(json!({"modelProvider":"a"}), "one", Some("same")),
                page(
                    json!({"modelProvider":"a","cursor":"same"}),
                    "two",
                    Some("same"),
                ),
            ],
        )
        .await
        .unwrap_err();
    assert!(error.message.contains("分页"));
    let fallback = client
        .options(
            &query,
            vec![
                thread(CHAT, "a"),
                (
                    "model/list",
                    json!({"modelProvider":"a"}),
                    json!({"error":{"code":-32601}}),
                ),
            ],
        )
        .await
        .unwrap();
    assert!(fallback.get("models").is_none());
    assert_eq!(fallback["recentModels"], json!(["saved-a"]));
}
