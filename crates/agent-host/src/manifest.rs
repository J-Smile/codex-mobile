//! 代理兼容清单：按代理 id 列出规则，每条规则对应一段宿主版本范围，写明推荐版本、可用范围、
//! 不可用的版本与范围、以及回退到另一接口的版本范围。
//!
//! 这里只做文档解析和规则判断。联网下载清单与签名校验属于宿主自身的更新链路，不在本模块内。

use std::collections::BTreeMap;

use serde_json::Value;

use crate::range::{is_range_string, is_version_string, satisfies};

/// 清单文档最多这么大；再大的不是清单。
pub const MAX_PAYLOAD: usize = 128 * 1024;
/// 响应的正文上限，留出签名外壳的余量。
pub const MAX_BODY: usize = 2 * MAX_PAYLOAD;

/// 某代理在某段宿主版本范围内的规则。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HarnessRule {
    /// 适用的宿主版本范围。
    pub kettu: String,
    /// 能工作的版本范围；未给出表示都可以。
    pub supported: Option<String>,
    /// 推荐的版本。
    pub recommended: Option<String>,
    /// 不能工作的版本和范围。
    pub broken: Vec<String>,
    /// 首选接口不能工作的版本范围，这些版本改用代理的另一接口。
    pub fallback: Option<String>,
    /// 超出目录核对过首选接口的范围、但仍可采用首选接口的版本范围。
    pub preferred: Option<String>,
    /// 按 `<平台>-<架构>` 归档的 SHA-256，键与 ACP Registry 的归档键一致。
    pub sha256: BTreeMap<String, String>,
}

/// 解析后的清单。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HarnessManifest {
    /// 清单序号，正整数。
    pub sequence: u64,
    /// 更新时间，原样保留。
    pub updated_at: String,
    /// 每个代理 id 对应的规则，按尝试顺序排列。
    pub harnesses: BTreeMap<String, Vec<HarnessRule>>,
}

/// 解析清单文档。失败时返回英文原因，便于诊断。
pub fn read_document(document: &Value) -> Result<HarnessManifest, String> {
    let Some(record) = document.as_object() else {
        return Err("it is not an object".into());
    };
    let sequence = match record.get("sequence") {
        Some(Value::Number(number)) => match number.as_u64() {
            // JavaScript 的安全整数上限。
            Some(value) if (1..=9_007_199_254_740_991).contains(&value) => value,
            _ => return Err("its sequence is not a positive integer".into()),
        },
        _ => return Err("its sequence is not a positive integer".into()),
    };
    let Some(updated_at) = record.get("updatedAt").and_then(Value::as_str) else {
        return Err("it has no updatedAt".into());
    };
    let Some(harness_map) = record.get("harnesses").and_then(Value::as_object) else {
        return Err("it has no harnesses".into());
    };
    let mut harnesses = BTreeMap::new();
    for (id, rules) in harness_map {
        if !is_harness_id(id) {
            continue;
        }
        let Some(rules) = rules.as_array() else {
            continue;
        };
        let mut parsed = Vec::with_capacity(rules.len());
        let mut all_read = true;
        for rule in rules {
            match read_rule(rule) {
                Some(rule) => parsed.push(rule),
                None => {
                    all_read = false;
                    break;
                }
            }
        }
        if all_read {
            harnesses.insert(id.clone(), parsed);
        }
    }
    Ok(HarnessManifest {
        sequence,
        updated_at: updated_at.to_owned(),
        harnesses,
    })
}

/// 解析清单正文。校验正文长度与 JSON 格式，不做签名校验。
pub fn parse_document(body: &str) -> Result<HarnessManifest, String> {
    if body.len() > MAX_BODY {
        return Err("it is too long".into());
    }
    let document: Value = serde_json::from_str(body).map_err(|_| "it is not JSON".to_string())?;
    read_document(&document)
}

fn is_harness_id(id: &str) -> bool {
    let mut chars = id.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return false;
    }
    let rest: Vec<char> = chars.collect();
    rest.len() <= 63
        && rest
            .iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == '-')
}

fn is_archive_key(key: &str) -> bool {
    match key.split_once('-') {
        Some((platform, arch)) => {
            let platform_ok = (1..=16).contains(&platform.len())
                && platform
                    .chars()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit());
            let arch_ok = (1..=16).contains(&arch.len())
                && arch
                    .chars()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_');
            platform_ok && arch_ok
        }
        None => false,
    }
}

fn is_sha256_hex(value: &str) -> bool {
    value.len() == 64 && value.chars().all(|c| c.is_ascii_hexdigit())
}

fn is_version_or_range(value: &Value) -> bool {
    match value.as_str() {
        Some(text) => is_version_string(text) || is_range_string(text),
        None => false,
    }
}

/// 读取一条规则；任一字段不合要求时整条规则作废。不认识的字段直接忽略。
fn read_rule(value: &Value) -> Option<HarnessRule> {
    let record = value.as_object()?;
    let kettu = record.get("kettu")?.as_str()?;
    if !is_range_string(kettu) {
        return None;
    }
    let optional_range = |name: &str| -> Result<Option<String>, ()> {
        match record.get(name) {
            None => Ok(None),
            Some(Value::String(text)) if is_range_string(text) => Ok(Some(text.clone())),
            Some(_) => Err(()),
        }
    };
    let supported = optional_range("supported").ok()?;
    let fallback = optional_range("fallback").ok()?;
    let preferred = optional_range("preferred").ok()?;
    let recommended = match record.get("recommended") {
        None => None,
        Some(Value::String(text)) if is_version_string(text) => Some(text.clone()),
        Some(_) => return None,
    };
    let broken = match record.get("broken") {
        None => Vec::new(),
        Some(Value::Array(entries)) => {
            let mut broken = Vec::with_capacity(entries.len());
            for entry in entries {
                if !is_version_or_range(entry) {
                    return None;
                }
                broken.push(entry.as_str()?.to_owned());
            }
            broken
        }
        Some(_) => return None,
    };
    let mut sha256 = BTreeMap::new();
    match record.get("sha256") {
        None => {}
        Some(Value::Object(hashes)) => {
            for (key, hash) in hashes {
                let hash = hash.as_str()?;
                if !is_archive_key(key) || !is_sha256_hex(hash) {
                    return None;
                }
                sha256.insert(key.clone(), hash.to_ascii_lowercase());
            }
        }
        Some(_) => return None,
    }
    Some(HarnessRule {
        kettu: kettu.to_owned(),
        supported,
        recommended,
        broken,
        fallback,
        preferred,
        sha256,
    })
}

/// 适用于该宿主版本的规则：第一条命中的。
pub fn rule_for<'a>(
    manifest: Option<&'a HarnessManifest>,
    harness_id: &str,
    host_version: &str,
) -> Option<&'a HarnessRule> {
    manifest?
        .harnesses
        .get(harness_id)?
        .iter()
        .find(|rule| satisfies(host_version, &rule.kettu))
}

/// 规则是否把这个版本标为不可用。
pub fn is_broken(rule: Option<&HarnessRule>, version: &str) -> bool {
    rule.is_some_and(|rule| rule.broken.iter().any(|entry| satisfies(version, entry)))
}

/// 规则是否认为这个版本可用：不在不可用列表里，且落在支持范围内（若给出）。
pub fn usable(rule: Option<&HarnessRule>, version: &str) -> bool {
    let Some(rule) = rule else {
        return true;
    };
    if is_broken(Some(rule), version) {
        return false;
    }
    rule.supported
        .as_deref()
        .is_none_or(|supported| satisfies(version, supported))
}

/// 规则是否阻止这个版本使用该代理的首选接口。
pub fn held_back(rule: Option<&HarnessRule>, version: &str) -> bool {
    rule.and_then(|rule| rule.fallback.as_deref())
        .is_some_and(|fallback| satisfies(version, fallback))
}

/// 规则是否允许超出目录核对范围的版本采用首选接口。
pub fn let_through(rule: Option<&HarnessRule>, version: &str) -> bool {
    rule.and_then(|rule| rule.preferred.as_deref())
        .is_some_and(|preferred| satisfies(version, preferred))
}

/// 版本是否落在 npm 范围里（预发布版本参与比较）。
pub fn in_npm_range(version: &str, range: &str) -> bool {
    satisfies(version, range)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn manifest() -> HarnessManifest {
        read_document(&json!({
            "sequence": 3,
            "updatedAt": "2026-12-01T00:00:00Z",
            "harnesses": {
                "opencode": [
                    { "kettu": ">=0.1.0", "supported": ">=0.1.0 <1.0.0", "recommended": "0.1.5", "broken": ["0.1.2", "<0.1.1"], "fallback": "0.1.3", "preferred": ">=0.2.0" }
                ]
            }
        }))
        .unwrap()
    }

    #[test]
    fn reads_a_valid_document() {
        let read = manifest();
        assert_eq!(read.sequence, 3);
        assert_eq!(read.updated_at, "2026-12-01T00:00:00Z");
        let rule = rule_for(Some(&read), "opencode", "0.1.1").unwrap();
        assert_eq!(rule.kettu, ">=0.1.0");
        assert_eq!(rule.supported.as_deref(), Some(">=0.1.0 <1.0.0"));
        assert_eq!(rule.recommended.as_deref(), Some("0.1.5"));
        assert_eq!(rule.broken, vec!["0.1.2", "<0.1.1"]);
        assert_eq!(rule.fallback.as_deref(), Some("0.1.3"));
        assert_eq!(rule.preferred.as_deref(), Some(">=0.2.0"));
        assert!(rule.sha256.is_empty());
    }

    #[test]
    fn rule_lookups_respect_ranges_and_order() {
        let read = read_document(&json!({
            "sequence": 1,
            "updatedAt": "x",
            "harnesses": {
                "a": [
                    { "kettu": "<1.0.0", "preferred": ">=0.5.0" },
                    { "kettu": "*", "preferred": ">=0.2.0" }
                ]
            }
        }))
        .unwrap();
        assert_eq!(rule_for(Some(&read), "a", "0.9.0").unwrap().kettu, "<1.0.0");
        assert_eq!(rule_for(Some(&read), "a", "1.0.0").unwrap().kettu, "*");
        assert!(rule_for(Some(&read), "b", "1.0.0").is_none());
        assert!(rule_for(None, "a", "1.0.0").is_none());
    }

    #[test]
    fn rule_predicates() {
        let read = manifest();
        let rule = rule_for(Some(&read), "opencode", "0.1.1");
        assert!(is_broken(rule, "0.1.2"));
        assert!(is_broken(rule, "0.1.0"));
        assert!(!is_broken(rule, "0.1.5"));
        assert!(usable(rule, "0.1.5"));
        assert!(usable(rule, "0.2.0"));
        assert!(!usable(rule, "1.0.0"));
        assert!(!usable(rule, "0.1.2"));
        assert!(usable(None, "0.2.0"));
        assert!(held_back(rule, "0.1.3"));
        assert!(!held_back(rule, "0.1.4"));
        assert!(!held_back(None, "0.1.3"));
        assert!(let_through(rule, "0.2.0"));
        assert!(!let_through(rule, "0.1.9"));
        assert!(in_npm_range("0.2.0", ">=0.2.0 <0.3.0"));
        assert!(!in_npm_range("0.3.0", ">=0.2.0 <0.3.0"));
    }

    #[test]
    fn document_shape_errors_have_exact_reasons() {
        assert_eq!(
            read_document(&json!([])).unwrap_err(),
            "it is not an object"
        );
        assert_eq!(
            read_document(&json!("x")).unwrap_err(),
            "it is not an object"
        );
        for sequence in [json!(0), json!(-1), json!(1.5), json!("1"), json!(null)] {
            assert_eq!(
                read_document(&json!({ "sequence": sequence, "updatedAt": "x", "harnesses": {} }))
                    .unwrap_err(),
                "its sequence is not a positive integer"
            );
        }
        assert_eq!(
            read_document(&json!({ "updatedAt": "x", "harnesses": {} })).unwrap_err(),
            "its sequence is not a positive integer"
        );
        assert_eq!(
            read_document(&json!({ "sequence": 1, "harnesses": {} })).unwrap_err(),
            "it has no updatedAt"
        );
        assert_eq!(
            read_document(&json!({ "sequence": 1, "updatedAt": 5, "harnesses": {} })).unwrap_err(),
            "it has no updatedAt"
        );
        assert_eq!(
            read_document(&json!({ "sequence": 1, "updatedAt": "x" })).unwrap_err(),
            "it has no harnesses"
        );
        assert_eq!(
            read_document(&json!({ "sequence": 1, "updatedAt": "x", "harnesses": [] }))
                .unwrap_err(),
            "it has no harnesses"
        );
    }

    #[test]
    fn bad_harness_ids_and_non_arrays_are_skipped() {
        let read = read_document(&json!({
            "sequence": 1,
            "updatedAt": "x",
            "harnesses": {
                "ok-1": [{ "kettu": "*" }],
                "Upper": [{ "kettu": "*" }],
                "-dash": [{ "kettu": "*" }],
                "": [{ "kettu": "*" }],
                "not-array": { "kettu": "*" }
            }
        }))
        .unwrap();
        assert_eq!(read.harnesses.keys().collect::<Vec<_>>(), vec!["ok-1"]);
    }

    #[test]
    fn one_bad_rule_drops_the_whole_harness() {
        let read = read_document(&json!({
            "sequence": 1,
            "updatedAt": "x",
            "harnesses": {
                "a": [{ "kettu": "*" }, { "kettu": "not a range!!" }],
                "b": [{ "kettu": "*", "recommended": ">=1.0.0" }],
                "c": [{ "kettu": "*", "broken": "1.0.0" }],
                "d": [{ "kettu": "*", "broken": [1] }],
                "e": [{ "kettu": "*", "supported": null }],
                "f": [{ "kettu": "*", "fallback": 7 }],
                "g": [{ "kettu": "*", "preferred": null }],
                "h": [{ "kettu": "*", "recommended": null }],
                "i": [{ "kettu": "*", "sha256": [] }],
                "j": [{ "kettu": "*", "sha256": { "BAD": "a".repeat(64) } }],
                "k": [{ "kettu": "*", "sha256": { "linux-x64": "not-hex" } }],
                "l": [{ "kettu": "*", "sha256": { "linux-x64": "a".repeat(63) } }],
                "m": [{ "kettu": "*", "sha256": { "linux-x64": 1 } }],
                "n": [null],
                "o": [{ "kettu": 1 }]
            }
        }))
        .unwrap();
        assert!(
            read.harnesses.is_empty(),
            "left over: {:?}",
            read.harnesses.keys().collect::<Vec<_>>()
        );
    }

    #[test]
    fn optional_fields_accept_expected_types_and_unknown_fields_are_dropped() {
        let read = read_document(&json!({
            "sequence": 1,
            "updatedAt": "x",
            "harnesses": {
                "a": [{
                    "kettu": "*",
                    "recommended": "1.2.3",
                    "broken": ["1.0.0", ">=2.0.0 <2.1.0"],
                    "sha256": { "linux-x64": "ABCDEF0123456789".repeat(4) },
                    "future": { "anything": true }
                }]
            }
        }))
        .unwrap();
        let rule = &read.harnesses["a"][0];
        assert_eq!(rule.recommended.as_deref(), Some("1.2.3"));
        assert_eq!(rule.broken.len(), 2);
        assert_eq!(rule.sha256["linux-x64"], "abcdef0123456789".repeat(4));
        assert!(rule.supported.is_none());
        assert!(rule.fallback.is_none());
        assert!(rule.preferred.is_none());
    }

    #[test]
    fn archive_keys_follow_the_registry_shape() {
        for key in ["linux-x64", "darwin-arm64", "win32-x86_64", "a-b", "1-2"] {
            assert!(is_archive_key(key), "{key}");
        }
        for key in [
            "linux",
            "LINUX-x64",
            "linux-x64-extra",
            "-x64",
            "linux-",
            "a__b-c",
        ] {
            // `linux__` has no dash; "a__b-c" splits into platform "a__b" which has underscores.
            assert!(!is_archive_key(key), "{key}");
        }
    }

    #[test]
    fn parse_document_checks_length_and_json() {
        assert_eq!(parse_document("{").unwrap_err(), "it is not JSON");
        assert_eq!(parse_document("").unwrap_err(), "it is not JSON");
        let big = " ".repeat(MAX_BODY + 1);
        assert_eq!(parse_document(&big).unwrap_err(), "it is too long");
        let exact = format!("{}{}", "{", " ".repeat(MAX_BODY - 1));
        assert_eq!(parse_document(&exact).unwrap_err(), "it is not JSON");
        let ok =
            parse_document(r#"{"sequence":1,"updatedAt":"x","harnesses":{"a":[{"kettu":"*"}]}}"#)
                .unwrap();
        assert_eq!(ok.sequence, 1);
    }

    #[test]
    fn range_and_version_strings_are_bounded() {
        assert!(is_range_string("*"));
        assert!(!is_range_string(&"'x'".repeat(100)));
        assert!(!is_range_string(&(" ".repeat(200) + "*")));
        assert!(is_version_string("1.2.3"));
        assert!(!is_version_string("v1.2.3"));
        assert!(!is_version_string("1.2.3+build"));
    }
}
