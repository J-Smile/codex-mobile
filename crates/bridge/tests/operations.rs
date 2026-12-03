use codex_mobile_bridge::{
    interactions::interaction_delivery,
    operations::{Claim, Operations},
    submissions::{creation_pending, CONTINUE, CREATE, MESSAGE, REPLY},
    BridgeError,
};
use serde_json::json;

#[test]
fn native_reply_delivery_and_continue_deduplicate_across_devices_and_restart() {
    let directory = tempfile::tempdir().unwrap();
    let store = Operations::open(directory.path()).unwrap();
    for (kind, target) in [
        (REPLY, "reply:chat:question"),
        (CONTINUE, "continue:chat:turn"),
    ] {
        store
            .claim("device-one", kind.name, "hash", "native", target, kind)
            .unwrap();
        assert!(store
            .claim("device-two", kind.name, "hash", "native", target, kind)
            .is_err());
        store.finish("device-one", kind.name, kind, &Ok(json!({"status":"accepted","deliveryStatus":"accepted","resolved":false,"answer":"private-answer"}))).unwrap();
        assert!(store
            .claim("device-two", kind.name, "hash", "native", target, kind)
            .is_err());
    }
    drop(store);
    let store = Operations::open(directory.path()).unwrap();
    let mut entries = vec![
        json!({"id":"question","source":"async-message","replySupported":true}),
        json!({"id":"question","kind":"approval"}),
    ];
    interaction_delivery(&store, "chat", &mut entries).unwrap();
    assert_eq!(entries[0]["deliveryStatus"], "accepted");
    assert_eq!(entries[0]["replySupported"], false);
    assert!(entries[1].get("deliveryStatus").is_none());
    assert!(!serde_json::to_string(&entries)
        .unwrap()
        .contains("private-answer"));
    assert_eq!(
        store.lookup("device-two", &["reply".into()]).unwrap()[0]["phase"],
        "missing"
    );
    assert!(!store.lookup("device-one", &["reply".into()]).unwrap()[0]
        .to_string()
        .contains("private-answer"));
}

#[test]
fn unsent_reply_is_retryable_but_crashed_delivery_remains_unknown_after_closure() {
    let directory = tempfile::tempdir().unwrap();
    let store = Operations::open(directory.path()).unwrap();
    let target = "reply:chat:question";
    store
        .claim("device-one", "reply", "hash", "native", target, REPLY)
        .unwrap();
    store
        .finish(
            "device-one",
            "reply",
            REPLY,
            &Err(BridgeError::unavailable("offline").before_send()),
        )
        .unwrap();
    let mut entries = vec![json!({"id":"question","source":"async-message","replySupported":true})];
    interaction_delivery(&store, "chat", &mut entries).unwrap();
    assert!(entries[0]["deliveryStatus"].is_null());
    assert_eq!(entries[0]["replySupported"], true);
    store
        .claim("device-two", "reply", "hash", "native", target, REPLY)
        .unwrap();
    drop(store);
    let store = Operations::open(directory.path()).unwrap();
    store.close_unknown("device-two", "reply").unwrap();
    interaction_delivery(&store, "chat", &mut entries).unwrap();
    assert_eq!(entries[0]["deliveryStatus"], "unknown");
    assert_eq!(entries[0]["replySupported"], false);
    assert!(store
        .claim("device-one", "reply", "hash", "native", target, REPLY)
        .is_err());
}

#[test]
fn shared_reply_confirmation_survives_restart_and_unsent_does_not_enable_readonly_requests() {
    let directory = tempfile::tempdir().unwrap();
    let store = Operations::open(directory.path()).unwrap();
    for (id, receipt) in [
        (
            "new",
            json!({"resolved":false,"deliveryStatus":"confirming"}),
        ),
        ("old", json!({"resolved":false})),
    ] {
        store
            .claim(
                "phone",
                id,
                "hash",
                "runtime",
                &format!("reply:chat:{id}"),
                REPLY,
            )
            .unwrap();
        store.finish("phone", id, REPLY, &Ok(receipt)).unwrap();
    }
    store
        .claim(
            "phone",
            "unsent",
            "hash",
            "runtime",
            "reply:chat:unsent",
            REPLY,
        )
        .unwrap();
    store
        .finish(
            "phone",
            "unsent",
            REPLY,
            &Err(BridgeError::invalid("invalid").before_send()),
        )
        .unwrap();
    drop(store);
    let store = Operations::open(directory.path()).unwrap();
    let mut entries = vec![
        json!({"id":"new","kind":"approval","replySupported":true}),
        json!({"id":"old","kind":"form","replySupported":true}),
        json!({"id":"unsent","kind":"desktop","replySupported":false}),
        json!({"id":"unsent","source":"async-message","deliveryStatus":"accepted","replySupported":false}),
    ];
    interaction_delivery(&store, "chat", &mut entries).unwrap();
    for entry in &entries[..2] {
        assert_eq!(entry["deliveryStatus"], "confirming");
        assert_eq!(entry["replySupported"], false);
    }
    assert_eq!(entries[2]["replySupported"], false);
    assert!(entries[2]["deliveryStatus"].is_null());
    assert_eq!(entries[3]["deliveryStatus"], "accepted");
    assert!(store
        .claim(
            "second-phone",
            "new",
            "hash",
            "runtime",
            "reply:chat:new",
            REPLY
        )
        .is_err());
    let mut other_thread = vec![json!({"id":"new","replySupported":true})];
    interaction_delivery(&store, "other", &mut other_thread).unwrap();
    assert!(other_thread[0].get("deliveryStatus").is_none());
}

#[test]
fn creation_receipt_does_not_accept_first_turn_and_never_recreates() {
    let directory = tempfile::tempdir().unwrap();
    let store = Operations::open(directory.path()).unwrap();
    store
        .claim("owner", "create", "hash", "native", "new:project", CREATE)
        .unwrap();
    store
        .finish(
            "owner",
            "create",
            CREATE,
            &Ok(json!({"status":"created","threadId":"chat","firstTurnAccepted":false})),
        )
        .unwrap();
    assert!(creation_pending(&store, "chat", None).unwrap());
    let Claim::Saved(Ok(receipt)) = store
        .claim(
            "owner",
            "create",
            "hash",
            "new-native",
            "new:project",
            CREATE,
        )
        .unwrap()
    else {
        panic!("不能重复创建");
    };
    assert_eq!(receipt["accepted"], false);
    assert_eq!(receipt["threadId"], "chat");
    assert!(!creation_pending(&store, "chat", Some("official-first-turn")).unwrap());
    drop(store);
    let reopened = Operations::open(directory.path()).unwrap();
    assert!(!creation_pending(&reopened, "chat", None).unwrap());
}

#[test]
fn crash_after_claim_never_replays_even_on_a_new_runtime() {
    let directory = tempfile::tempdir().unwrap();
    let store = Operations::open(directory.path()).unwrap();
    assert!(matches!(
        store
            .claim("owner", "id", "hash", "runtime-one", "chat", MESSAGE)
            .unwrap(),
        Claim::Dispatch
    ));
    drop(store);
    let store = Operations::open(directory.path()).unwrap();
    assert!(matches!(
        store
            .claim("owner", "id", "hash", "runtime-two", "chat", MESSAGE)
            .unwrap(),
        Claim::Saved(Err(_))
    ));
    assert_eq!(store.pending("owner").unwrap().len(), 1);
    assert!(store
        .claim(
            "owner",
            "new-id",
            "new-content",
            "runtime-two",
            "chat",
            MESSAGE
        )
        .is_err());
    assert!(store.pending("other").unwrap().is_empty());
    assert!(store.close_unknown("other", "id").is_err());
    store.close_unknown("owner", "id").unwrap();
    assert!(store.pending("owner").unwrap().is_empty());
    assert!(matches!(
        store
            .claim("owner", "id", "hash", "runtime-two", "chat", MESSAGE)
            .unwrap(),
        Claim::Saved(Err(_))
    ));
}

#[test]
fn second_service_cannot_recover_an_active_operation_store() {
    let directory = tempfile::tempdir().unwrap();
    let store = Operations::open(directory.path()).unwrap();
    store
        .claim("owner", "id", "hash", "runtime", "chat", MESSAGE)
        .unwrap();
    assert!(Operations::open(directory.path()).is_err());
    assert_eq!(store.pending("owner").unwrap()[0]["phase"], "dispatching");
    assert!(store.close_unknown("owner", "id").is_err());
    store.interrupted().unwrap();
    assert_eq!(store.pending("owner").unwrap()[0]["phase"], "unknown");
}

#[test]
fn retry_of_an_unsent_operation_cannot_bypass_a_later_unknown_result() {
    let directory = tempfile::tempdir().unwrap();
    let store = Operations::open(directory.path()).unwrap();
    store
        .claim("owner", "first", "hash-one", "runtime", "chat", MESSAGE)
        .unwrap();
    store
        .finish(
            "owner",
            "first",
            MESSAGE,
            &Err(BridgeError::unavailable("offline").before_send()),
        )
        .unwrap();
    store
        .claim("owner", "second", "hash-two", "runtime", "chat", MESSAGE)
        .unwrap();
    store.interrupted().unwrap();
    assert!(store
        .claim("owner", "first", "hash-one", "runtime", "chat", MESSAGE)
        .is_err());
    store.close_unknown("owner", "second").unwrap();
    assert!(store.close_unknown("owner", "second").is_err());
    assert!(matches!(
        store
            .claim("owner", "first", "hash-one", "runtime", "chat", MESSAGE)
            .unwrap(),
        Claim::Dispatch
    ));
}

#[test]
fn only_proven_unsent_requests_retry_and_receipts_omit_content() {
    let directory = tempfile::tempdir().unwrap();
    let store = Operations::open(directory.path()).unwrap();
    store
        .claim("owner", "id", "hash", "runtime", "chat", MESSAGE)
        .unwrap();
    store
        .finish(
            "owner",
            "id",
            MESSAGE,
            &Err(BridgeError::unavailable("offline").before_send()),
        )
        .unwrap();
    assert!(matches!(
        store
            .claim("owner", "id", "hash", "runtime", "chat", MESSAGE)
            .unwrap(),
        Claim::Dispatch
    ));
    store
        .finish(
            "owner",
            "id",
            MESSAGE,
            &Ok(json!({"status":"queued","messageId":"id","input":"secret prompt"})),
        )
        .unwrap();
    let Claim::Saved(Ok(result)) = store
        .claim("owner", "id", "hash", "runtime", "chat", MESSAGE)
        .unwrap()
    else {
        panic!("missing receipt")
    };
    assert_eq!(result["status"], "queued");
    assert!(result.get("input").is_none());
    assert!(store
        .claim("owner", "id", "changed", "runtime", "chat", MESSAGE)
        .is_err());
}

#[test]
fn creation_from_a_legacy_receipt_reopens_and_confirms_the_original_thread() {
    let directory = tempfile::tempdir().unwrap();
    drop(Operations::open(directory.path()).unwrap());
    let db = rusqlite::Connection::open(directory.path().join("operations.sqlite")).unwrap();
    let receipt = json!({
        "status": "created", "messageId": null, "threadId": "original", "deleted": null,
        "turnId": null, "firstTurnAccepted": false, "firstTurnPending": null,
        "execution": null, "resolved": null, "deliveryStatus": null, "accepted": false
    });
    db.execute("INSERT INTO operations(owner,id,hash,instance,target,kind,phase,receipt,updated) VALUES('owner','id','hash','old','new:project','create','accepted',?,0)", [receipt.to_string()]).unwrap();
    drop(db);
    let store = Operations::open(directory.path()).unwrap();
    assert!(creation_pending(&store, "original", None).unwrap());
    let Claim::Saved(Ok(saved)) = store
        .claim("owner", "id", "hash", "new", "new:project", CREATE)
        .unwrap()
    else {
        panic!("旧回执必须返回原聊天");
    };
    assert_eq!(saved, receipt);
    assert!(!creation_pending(&store, "original", Some("turn-one")).unwrap());
    assert_eq!(
        store.lookup("owner", &["id".into()]).unwrap()[0]["receipt"]["firstTurnId"],
        "turn-one"
    );
}
