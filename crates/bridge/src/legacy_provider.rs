//! 仅在升级旧版转发配置时恢复原供应商。保留用户的本地资料，不加载任何上游密钥。
use crate::{
    paths::{write_private, Paths},
    BridgeError, Result,
};
use serde::Deserialize;
use std::fs;
use toml_edit::DocumentMut;

const PROVIDER: &str = "codex_mobile";
const LOCAL_KEY: &str = "x-codex-mobile-route";

#[derive(Deserialize)]
struct Saved {
    token: String,
    // 必须有原选择的备份，明确的 null 才代表没有配置此项。
    #[serde(deserialize_with = "Option::deserialize")]
    previous: Option<String>,
    forward_provider: Option<ForwardProvider>,
}
#[derive(Deserialize)]
struct ForwardProvider {
    name: String,
    supports_websockets: bool,
}

pub(crate) fn restore(paths: &Paths, port: u16) -> Result<()> {
    let catalog = paths.data_home.join("channels.json");
    let path = paths.codex_home.join("config.toml");
    if !path.try_exists()? {
        return Ok(());
    }
    let original = fs::read_to_string(&path)?;
    if !original.contains(LOCAL_KEY) && !original.contains("/codex-forward/v1") {
        return Ok(());
    }
    let conflict = || {
        BridgeError::new(
            409,
            "旧版转发配置与备份不一致，未修改 config.toml。请核对官方 Codex 的 model_provider。",
        )
    };
    let mut doc = original.parse::<DocumentMut>().map_err(|_| conflict())?;
    if doc.get("model_provider").and_then(|v| v.as_str()) != Some(PROVIDER) {
        return Ok(());
    }
    let entry = doc.get("model_providers").and_then(|p| p.get(PROVIDER));
    let marked = entry
        .and_then(|p| p.get("http_headers"))
        .and_then(|h| h.get(LOCAL_KEY))
        .is_some();
    let local = entry
        .and_then(|p| p.get("base_url"))
        .and_then(|v| v.as_str())
        .is_some_and(|url| {
            url.starts_with("http://127.0.0.1:") && url.ends_with("/codex-forward/v1")
        });
    if !marked && !local {
        return Ok(());
    }
    let entry = entry
        .and_then(|item| item.as_table())
        .ok_or_else(conflict)?;
    let backup = fs::read(catalog).map_err(|_| conflict())?;
    let saved: Saved = serde_json::from_slice(&backup).map_err(|_| conflict())?;
    let base = format!("http://127.0.0.1:{}/codex-forward/v1", port);
    let (name, websockets) = saved
        .forward_provider
        .as_ref()
        .map_or(("Codex Mobile", true), |p| {
            (p.name.as_str(), p.supports_websockets)
        });
    if saved.token.is_empty()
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
            != Some(saved.token.as_str())
    {
        return Err(conflict());
    }
    doc["model_providers"]
        .as_table_mut()
        .ok_or_else(conflict)?
        .remove(PROVIDER);
    if let Some(previous) = saved.previous {
        if previous == PROVIDER {
            return Err(conflict());
        }
        let mut next = toml_edit::Value::from(previous);
        if let Some(value) = doc.get("model_provider").and_then(|v| v.as_value()) {
            *next.decor_mut() = value.decor().clone();
        }
        doc["model_provider"] = toml_edit::Item::Value(next);
    } else {
        doc.remove("model_provider");
    }
    let edited = doc.to_string();
    edited.parse::<DocumentMut>().map_err(|_| conflict())?;
    if fs::read_to_string(&path)? != original {
        return Err(conflict());
    }
    write_private(&path, edited.as_bytes())?;
    tracing::info!("已恢复旧版转发之前的模型配置，请重启官方 Codex。");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn restore_only_owned_provider_and_keep_manual_changes() {
        let tmp = tempfile::tempdir().unwrap();
        let paths = Paths {
            data_home: tmp.path().join("mobile"),
            codex_home: tmp.path().join("codex"),
            web_root: tmp.path().join("web"),
            runtime_home: tmp.path().join("runtime"),
        };
        let path = paths.codex_home.join("config.toml");
        let original = "# keep\nmodel='example'\nmodel_provider='codex_mobile'\n[model_providers.codex_mobile]\nname='Codex Mobile'\nbase_url='http://127.0.0.1:4319/codex-forward/v1'\nwire_api='responses'\nsupports_websockets=true\nhttp_headers={x-codex-mobile-route='fixture'}\n";
        write_private(&path, original.as_bytes()).unwrap();
        assert!(restore(&paths, 4319).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), original);
        for manual in [
            original.replace("model_provider='codex_mobile'", "model_provider='other'"),
            original
                .replace("127.0.0.1:4319", "example.invalid")
                .replace(LOCAL_KEY, "custom"),
        ] {
            write_private(&path, manual.as_bytes()).unwrap();
            restore(&paths, 4319).unwrap();
            assert_eq!(fs::read_to_string(&path).unwrap(), manual);
        }
        write_private(&path, original.as_bytes()).unwrap();
        for invalid in [
            r#"{"token":"fixture"}"#,
            r#"{"token":"different","previous":null}"#,
            r#"{"token":"fixture","previous":"codex_mobile"}"#,
        ] {
            write_private(&paths.data_home.join("channels.json"), invalid.as_bytes()).unwrap();
            assert!(restore(&paths, 4319).is_err());
            assert_eq!(fs::read_to_string(&path).unwrap(), original);
        }
        for previous in [None, Some("prior")] {
            let data = serde_json::json!({"previous":previous,"token":"fixture"});
            write_private(
                &paths.data_home.join("channels.json"),
                data.to_string().as_bytes(),
            )
            .unwrap();
            for manual in [
                format!("{original}user_option=true\n"),
                original.replace(LOCAL_KEY, "custom"),
                original.replace(":4319/", ":4320/"),
            ] {
                write_private(&path, manual.as_bytes()).unwrap();
                assert!(restore(&paths, 4319).is_err());
                assert_eq!(fs::read_to_string(&path).unwrap(), manual);
            }
            write_private(&path, original.as_bytes()).unwrap();
            restore(&paths, 4319).unwrap();
            let restored = fs::read_to_string(&path).unwrap();
            assert!(restored.contains("# keep"));
            assert!(!restored.contains(PROVIDER));
            assert_eq!(
                restored
                    .parse::<DocumentMut>()
                    .unwrap()
                    .get("model_provider")
                    .and_then(|v| v.as_str()),
                previous
            );
            restore(&paths, 4319).unwrap();
            assert_eq!(fs::read_to_string(&path).unwrap(), restored);
        }
        let custom = original
            .replace("Codex Mobile", "Custom")
            .replace("=true", "=false");
        write_private(&path, custom.as_bytes()).unwrap();
        write_private(
            &paths.data_home.join("channels.json"),
            br#"{"previous":"prior","token":"fixture","forward_provider":{"name":"Custom","supports_websockets":false}}"#,
        ).unwrap();
        restore(&paths, 4319).unwrap();
        let restored = fs::read_to_string(&path)
            .unwrap()
            .parse::<DocumentMut>()
            .unwrap();
        assert_eq!(restored["model_provider"].as_str(), Some("prior"));
    }
}
