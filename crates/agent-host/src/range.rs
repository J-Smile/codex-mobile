//! npm 风格版本范围的子集：预发布版本参与比较（对应 node-semver 的 includePrerelease）。
//! 支持 `||`、`^`、`~`、比较符、`x` 通配、部分版本和连字符区间；不支持的写法一律视为无效范围。

use std::cmp::Ordering;

use semver::{BuildMetadata, Prerelease, Version};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Op {
    Lt,
    Lte,
    Gt,
    Gte,
    Eq,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Comp {
    op: Op,
    version: Version,
}

impl Comp {
    fn new(op: Op, version: Version) -> Self {
        Self { op, version }
    }

    fn matches(&self, version: &Version) -> bool {
        let order = version.cmp_precedence(&self.version);
        match self.op {
            Op::Lt => order == Ordering::Less,
            Op::Lte => order != Ordering::Greater,
            Op::Gt => order == Ordering::Greater,
            Op::Gte => order != Ordering::Less,
            Op::Eq => order == Ordering::Equal,
        }
    }
}

/// 判断 `version` 是否落在 npm 风格范围 `range` 内；任一无法解析时返回 false。
pub fn satisfies(version: &str, range: &str) -> bool {
    let Ok(parsed) = Version::parse(version.trim()) else {
        return false;
    };
    let Some(alternatives) = parse_range(range) else {
        return false;
    };
    alternatives
        .iter()
        .any(|comparators| comparators.iter().all(|c| c.matches(&parsed)))
}

fn parse_range(range: &str) -> Option<Vec<Vec<Comp>>> {
    range
        .split("||")
        .map(|alternative| parse_alternative(alternative.trim()))
        .collect()
}

/// 与 `semver.valid(value) === value` 对齐：完整、规范、不带 `v` 前缀、不带构建元数据的版本号。
pub fn is_version_string(value: &str) -> bool {
    if value.len() > 128 {
        return false;
    }
    match Version::parse(value) {
        Ok(parsed) => parsed.build == BuildMetadata::EMPTY && parsed.to_string() == value,
        Err(_) => false,
    }
}

/// 与 `semver.validRange(value) !== null` 对齐（长度上限 128 字节）。
pub fn is_range_string(value: &str) -> bool {
    value.len() <= 128 && parse_range(value).is_some()
}

fn parse_alternative(text: &str) -> Option<Vec<Comp>> {
    let tokens: Vec<&str> = text.split_whitespace().collect();
    if tokens.is_empty() {
        return Some(Vec::new());
    }
    if tokens.contains(&"-") {
        if tokens.len() != 3 || tokens[1] != "-" {
            return None;
        }
        return hyphen_range(tokens[0], tokens[2]);
    }
    let mut joined: Vec<String> = Vec::new();
    let mut index = 0;
    while index < tokens.len() {
        let token = tokens[index];
        if is_bare_operator(token) {
            let next = tokens.get(index + 1)?;
            joined.push(format!("{token}{next}"));
            index += 2;
        } else {
            joined.push(token.to_string());
            index += 1;
        }
    }
    let mut comparators = Vec::new();
    for token in &joined {
        comparators.extend(parse_comparator(token)?);
    }
    Some(comparators)
}

fn is_bare_operator(token: &str) -> bool {
    matches!(token, ">=" | "<=" | ">" | "<" | "=" | "^" | "~" | "~>")
}

#[derive(Debug, Clone)]
struct Partial {
    major: Option<u64>,
    minor: Option<u64>,
    patch: Option<u64>,
    pre: Option<String>,
}

impl Partial {
    fn is_full(&self) -> bool {
        self.major.is_some() && self.minor.is_some() && self.patch.is_some()
    }
}

fn version_with(major: u64, minor: u64, patch: u64, pre: Option<&str>) -> Option<Version> {
    let pre = match pre {
        Some(text) => Prerelease::new(text).ok()?,
        None => Prerelease::EMPTY,
    };
    Some(Version {
        major,
        minor,
        patch,
        pre,
        build: BuildMetadata::EMPTY,
    })
}

/// 上界用的 `-0` 预发布：排除下一版本自身的预发布。
fn pre_zero(major: u64, minor: u64, patch: u64) -> Version {
    Version {
        major,
        minor,
        patch,
        pre: Prerelease::new("0").unwrap_or(Prerelease::EMPTY),
        build: BuildMetadata::EMPTY,
    }
}

fn parse_number(part: &str) -> Option<u64> {
    if part.len() > 1 && part.starts_with('0') {
        return None;
    }
    if !part.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    part.parse::<u64>().ok()
}

fn parse_partial(text: &str) -> Option<Partial> {
    let mut text = text.trim();
    if let Some(rest) = text.strip_prefix('v').or_else(|| text.strip_prefix('V')) {
        if rest.starts_with(|c: char| c.is_ascii_digit()) {
            text = rest;
        }
    }
    if text.is_empty() {
        return None;
    }
    let text = text.split('+').next().unwrap_or(text);
    let (core, pre) = match text.split_once('-') {
        Some((core, pre)) => (core, Some(pre)),
        None => (text, None),
    };
    let parts: Vec<&str> = core.split('.').collect();
    if parts.is_empty() || parts.len() > 3 {
        return None;
    }
    let mut numbers: [Option<u64>; 3] = [None; 3];
    let mut wildcard = false;
    for (index, part) in parts.iter().enumerate() {
        if matches!(*part, "x" | "X" | "*") {
            wildcard = true;
            continue;
        }
        if wildcard {
            return None;
        }
        numbers[index] = Some(parse_number(part)?);
    }
    if pre.is_some() && numbers.iter().any(Option::is_none) {
        return None;
    }
    Some(Partial {
        major: numbers[0],
        minor: numbers[1],
        patch: numbers[2],
        pre: pre.map(str::to_string),
    })
}

fn split_operator(token: &str) -> (&str, &str) {
    for prefix in [">=", "<=", "~>", ">", "<", "=", "^", "~"] {
        if let Some(rest) = token.strip_prefix(prefix) {
            return (prefix, rest);
        }
    }
    ("", token)
}

fn parse_comparator(token: &str) -> Option<Vec<Comp>> {
    let (operator, rest) = split_operator(token);
    let partial = parse_partial(rest)?;
    if partial.major.is_none() {
        return Some(Vec::new());
    }
    match operator {
        "^" => Some(caret(&partial)?),
        "~" | "~>" => Some(tilde(&partial)?),
        ">=" => Some(greater_or_equal(&partial)?),
        ">" => Some(greater_than(&partial)?),
        "<=" => Some(less_or_equal(&partial)?),
        "<" => Some(less_than(&partial)?),
        "=" | "" => Some(x_range(&partial)?),
        _ => None,
    }
}

fn full_version(partial: &Partial) -> Option<Version> {
    version_with(
        partial.major?,
        partial.minor?,
        partial.patch?,
        partial.pre.as_deref(),
    )
}

fn greater_or_equal(partial: &Partial) -> Option<Vec<Comp>> {
    if partial.minor.is_none() || partial.patch.is_none() {
        let lower = pre_zero(
            partial.major?,
            partial.minor.unwrap_or(0),
            partial.patch.unwrap_or(0),
        );
        return Some(vec![Comp::new(Op::Gte, lower)]);
    }
    Some(vec![Comp::new(Op::Gte, full_version(partial)?)])
}

fn caret(partial: &Partial) -> Option<Vec<Comp>> {
    let Some(major) = partial.major else {
        return Some(Vec::new());
    };
    match (partial.minor, partial.patch) {
        (None, _) => Some(vec![
            Comp::new(Op::Gte, pre_zero(major, 0, 0)),
            Comp::new(Op::Lt, pre_zero(major + 1, 0, 0)),
        ]),
        (Some(minor), None) => Some(if major == 0 {
            vec![
                Comp::new(Op::Gte, pre_zero(0, minor, 0)),
                Comp::new(Op::Lt, pre_zero(0, minor + 1, 0)),
            ]
        } else {
            vec![
                Comp::new(Op::Gte, pre_zero(major, minor, 0)),
                Comp::new(Op::Lt, pre_zero(major + 1, 0, 0)),
            ]
        }),
        (Some(minor), Some(patch)) => {
            let lower = full_version(partial)?;
            let upper = if major > 0 {
                pre_zero(major + 1, 0, 0)
            } else if minor > 0 {
                pre_zero(0, minor + 1, 0)
            } else {
                pre_zero(0, 0, patch + 1)
            };
            Some(vec![Comp::new(Op::Gte, lower), Comp::new(Op::Lt, upper)])
        }
    }
}

fn tilde(partial: &Partial) -> Option<Vec<Comp>> {
    let Some(major) = partial.major else {
        return Some(Vec::new());
    };
    match (partial.minor, partial.patch) {
        (None, _) => Some(vec![
            Comp::new(Op::Gte, pre_zero(major, 0, 0)),
            Comp::new(Op::Lt, pre_zero(major + 1, 0, 0)),
        ]),
        (Some(minor), None) => Some(vec![
            Comp::new(Op::Gte, pre_zero(major, minor, 0)),
            Comp::new(Op::Lt, pre_zero(major, minor + 1, 0)),
        ]),
        (Some(minor), Some(_patch)) => Some(vec![
            Comp::new(Op::Gte, full_version(partial)?),
            Comp::new(Op::Lt, pre_zero(major, minor + 1, 0)),
        ]),
    }
}

fn greater_than(partial: &Partial) -> Option<Vec<Comp>> {
    let Some(major) = partial.major else {
        return Some(Vec::new());
    };
    match (partial.minor, partial.patch) {
        (None, _) => Some(vec![Comp::new(Op::Gte, pre_zero(major + 1, 0, 0))]),
        (Some(minor), None) => Some(vec![Comp::new(Op::Gte, pre_zero(major, minor + 1, 0))]),
        (Some(_), Some(_)) => Some(vec![Comp::new(Op::Gt, full_version(partial)?)]),
    }
}

fn less_or_equal(partial: &Partial) -> Option<Vec<Comp>> {
    let Some(major) = partial.major else {
        return Some(Vec::new());
    };
    match (partial.minor, partial.patch) {
        (None, _) => Some(vec![Comp::new(Op::Lt, pre_zero(major + 1, 0, 0))]),
        (Some(minor), None) => Some(vec![Comp::new(Op::Lt, pre_zero(major, minor + 1, 0))]),
        (Some(_), Some(_)) => Some(vec![Comp::new(Op::Lte, full_version(partial)?)]),
    }
}

fn less_than(partial: &Partial) -> Option<Vec<Comp>> {
    let Some(major) = partial.major else {
        return Some(Vec::new());
    };
    match (partial.minor, partial.patch) {
        (None, _) => Some(vec![Comp::new(Op::Lt, pre_zero(major, 0, 0))]),
        (Some(minor), None) => Some(vec![Comp::new(Op::Lt, pre_zero(major, minor, 0))]),
        (Some(_), Some(_)) => Some(vec![Comp::new(Op::Lt, full_version(partial)?)]),
    }
}

fn x_range(partial: &Partial) -> Option<Vec<Comp>> {
    let Some(major) = partial.major else {
        return Some(Vec::new());
    };
    match (partial.minor, partial.patch) {
        (None, _) => Some(vec![
            Comp::new(Op::Gte, pre_zero(major, 0, 0)),
            Comp::new(Op::Lt, pre_zero(major + 1, 0, 0)),
        ]),
        (Some(minor), None) => Some(vec![
            Comp::new(Op::Gte, pre_zero(major, minor, 0)),
            Comp::new(Op::Lt, pre_zero(major, minor + 1, 0)),
        ]),
        (Some(_), Some(_)) => Some(vec![Comp::new(Op::Eq, full_version(partial)?)]),
    }
}

fn hyphen_range(lower: &str, upper: &str) -> Option<Vec<Comp>> {
    let low = parse_partial(lower)?;
    let high = parse_partial(upper)?;
    let mut comparators = Vec::new();
    if low.major.is_some() {
        // 下界完整但没有预发布时按 `-0` 计，与 node-semver 的 includePrerelease 一致。
        let bound = if low.is_full() && low.pre.is_some() {
            full_version(&low)?
        } else {
            pre_zero(low.major?, low.minor.unwrap_or(0), low.patch.unwrap_or(0))
        };
        comparators.push(Comp::new(Op::Gte, bound));
    }
    if let Some(major) = high.major {
        let bound = match (high.minor, high.patch) {
            (None, _) => Comp::new(Op::Lt, pre_zero(major + 1, 0, 0)),
            (Some(minor), None) => Comp::new(Op::Lt, pre_zero(major, minor + 1, 0)),
            (Some(minor), Some(patch)) => {
                if high.pre.is_some() {
                    Comp::new(Op::Lte, full_version(&high)?)
                } else {
                    Comp::new(Op::Lt, pre_zero(major, minor, patch + 1))
                }
            }
        };
        comparators.push(bound);
    }
    Some(comparators)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[track_caller]
    fn check(cases: &[(&str, &str, bool)]) {
        for (version, range, expected) in cases {
            assert_eq!(
                satisfies(version, range),
                *expected,
                "satisfies({version:?}, {range:?})"
            );
        }
    }

    #[test]
    fn basic_comparators_include_prerelease() {
        check(&[
            ("0.1.0-beta.1", ">=0.1.0-alpha", true),
            ("0.1.0-beta.1", ">=0.1.0", false),
            ("0.1.0", ">=0.1.0", true),
            ("0.2.0-alpha", ">=0.1.0", true),
            ("1.0.0-alpha", ">=1.0.0", false),
            ("1.0.1-alpha", ">=1.0.0 <1.0.1", true),
            ("3.1.0", ">=3.0.74 <4.0.0", true),
            ("3.0.74-alpha", ">=3.0.74 <4.0.0", false),
            ("2.3.2-rc.1", ">=2.3.2 <3.0.0", false),
            ("2.3.2", ">=2.3.2 <3.0.0", true),
            ("2.9.9", ">=2.3.2 <3.0.0", true),
            ("3.0.0-rc.1", ">=2.3.2 <3.0.0", true),
            ("3.0.0", ">=2.3.2 <3.0.0", false),
            ("1.0.0-alpha", ">=1.0.0-alpha <1.0.0-beta", true),
            ("1.0.0-beta", ">=1.0.0-alpha <1.0.0-beta", false),
            ("1.0.0-alpha.1", ">=1.0.0-alpha", true),
            ("1.0.0-alpha.beta", ">1.0.0-alpha", true),
            ("1.0.0", ">1.0.0-alpha", true),
            ("1.0.0-alpha", ">1.0.0", false),
            ("1.0.0-alpha", ">1.0.0-alpha.1", false),
            ("1.0.0-alpha", ">1.0.0-alpha.0", false),
            ("1.2.0", ">1.2", false),
            ("1.3.0-alpha", ">1.2", true),
            ("1.3.0", ">1.2", true),
            ("1.2.5", ">1.2.3", true),
            ("1.2.4-alpha", ">1.2.3", true),
            ("1.2.4-alpha", "<=1.2.4", true),
            ("1.2.4", "<=1.2.4", true),
            ("1.2.5-alpha", "<=1.2.4", false),
            ("1.3.0-alpha", "<=1.2", false),
            ("1.2.9", "<=1.2", true),
            ("1.2.0-alpha", "<1.2", false),
            ("1.1.9", "<1.2", true),
            ("1.0.0-alpha", "<1", false),
            ("0.9.9", "<1", true),
            ("1.2.3", ">1.x", false),
            ("2.0.0-alpha", ">1.x", true),
            ("1.9.9", ">1.x", false),
            ("2.0.0-alpha", ">=1.x", true),
            ("1.9.9", ">=1.x", true),
            ("1.0.0-alpha", ">=1.x", true),
            ("1.0.0-alpha", "<=1", true),
            ("2.0.0-alpha", "<=1", false),
            ("1.0.0", "<=1", true),
            ("1.0.0", ">= 1.0.0 < 2.0.0", true),
            ("1.2.3", ">= 1.2.3", true),
            ("1.2.3", ">=v1.0.0", true),
            ("0.5.0", ">=v1.0.0", false),
            ("1.2.3", "<=v1.2.3", true),
        ]);
    }

    #[test]
    fn caret_rules() {
        check(&[
            ("1.2.0", "^1", true),
            ("1.2.0-alpha", "^1", true),
            ("2.0.0-alpha", "^1", false),
            ("0.2.0-alpha", "^0.1", false),
            ("0.1.0-alpha", "^0.1", true),
            ("0.0.3-alpha", "^0.0.3", false),
            ("0.0.4-alpha", "^0.0.3", false),
            ("0.0.3", "^0.0.3", true),
            ("0.0.3", "^0.0", true),
            ("0.0.4-alpha", "^0.0", true),
            ("0.1.0", "^0.0", false),
            ("2.0.0-rc.1", "^0.0.0", false),
            ("0.0.1-alpha", "^0.0.0", false),
            ("0.0.0-alpha", "^0.0.0", false),
            ("1.0.0", "^0.0.0", false),
            ("0.1.0", "^0.0.0", false),
            ("2.0.0-rc.1", "^1.2.3", false),
            ("1.2.3-rc.1", "^1.2.3", false),
            ("1.2.4-rc.1", "^1.2.3", true),
            ("1.2.3", "^1.2.3", true),
            ("1.0.0-rc.1", "^1.2.3", false),
            ("1.2.3", "^v1.2.3", true),
        ]);
    }

    #[test]
    fn tilde_rules() {
        check(&[
            ("0.3.400", "~0.3.314", true),
            ("0.4.0", "~0.3.314", false),
            ("0.3.314-rc.1", "~0.3.314", false),
            ("0.3.315-rc.1", "~0.3.314", true),
            ("0.3.314", "~0.3.314", true),
            ("2.0.0", "~0.3.314", false),
            ("3.0.0", "~0.3.314", false),
            ("0.3.314-plus", "~0.3.314", false),
            ("1.2.3", "~1.2", true),
            ("1.3.0-alpha", "~1.2", false),
            ("1.3.0", "~1.2", false),
            ("1.2.0-alpha", "~1.2", true),
            ("1.2.1-alpha", "~1.2.0", true),
            ("2.0.0-alpha", "~1", false),
            ("1.9.9", "~1", true),
            ("1.0.0-alpha", "~1", true),
            ("1.2.3", "~>1.2.3", true),
            ("1.2.3", "~v1.2.3", true),
        ]);
    }

    #[test]
    fn wildcards_partials_and_unions() {
        check(&[
            ("1.2.3", "1.2", true),
            ("1.2.9", "1.2", true),
            ("1.2.0-alpha", "1.2", true),
            ("1.3.0-alpha", "1.2", false),
            ("1.9.9", "1", true),
            ("2.0.0-alpha", "1", false),
            ("2.0.0", "1", false),
            ("1.2.3", "1.2.3", true),
            ("1.2.3-alpha", "1.2.3-alpha", true),
            ("1.2.3-alpha.1", "1.2.3-alpha", false),
            ("1.2.3", "v1.2.3", true),
            ("1.2.3", "=1.2.3", true),
            ("1.2.3", ">=1.2.3 <2.0.0 || >=3.0.0", true),
            ("3.5.0", ">=1.2.3 <2.0.0 || >=3.0.0", true),
            ("2.5.0", ">=1.2.3 <2.0.0 || >=3.0.0", false),
            ("3.0.1", "3.0.0 || 3.0.1", true),
            ("3.0.2", "3.0.0 || 3.0.1", false),
            ("1.0.0", "*", true),
            ("1.0.0-alpha", "*", true),
            ("1.0.0-alpha", "", true),
            ("1.2.3", "1.2.3 || ", true),
            ("1.2.3", "1.2.3 ||", true),
            ("1.2.3", "x.x.x", true),
            ("1.2.3", "*.*.*", true),
            ("2.0.0-alpha", "1.x.x", false),
            ("1.0.0-alpha", "1.x", true),
            ("1.2.3", "1.x.x", true),
        ]);
    }

    #[test]
    fn hyphen_ranges() {
        check(&[
            ("1.2.3", "1.2.3 - 2.3.4", true),
            ("2.3.4", "1.2.3 - 2.3.4", true),
            ("2.3.5-alpha", "1.2.3 - 2.3.4", false),
            ("2.3.4-alpha", "1.2.3 - 2.3.4", true),
            ("1.2.3-alpha", "1.2.3 - 2.3.4", true),
            ("1.2.2", "1.2.3 - 2.3.4", false),
            ("2.3.5", "1.2.3 - 2.3", true),
            ("2.4.0-alpha", "1.2.3 - 2.3", false),
            ("2.3.0-alpha", "1.2.3 - 2.3", true),
            ("2.9.9", "1.2.3 - 2", true),
            ("3.0.0-alpha", "1.2.3 - 2", false),
            ("1.0.0", "1 - 2", true),
            ("2.0.5", "1 - 2", true),
            ("3.0.0-0", "1 - 2", false),
            ("1.5.0", "1.2.3 - *", true),
            ("2.0.0", "1.2.3 - x", true),
            ("1.2.3", "1.2.3 - 2.3.4 || 5.x", true),
            ("5.4.0", "1.2.3 - 2.3.4 || 5.x", true),
            ("6.0.0-alpha", "1.2.3 - 2.3.4 || 5.x", false),
        ]);
    }

    #[test]
    fn invalid_ranges_and_versions() {
        for range in [
            "latest",
            ">=1.2.3 garbage",
            "1.2.3.4",
            "01.2.3",
            ">=01.2.3",
            "x.1.2",
            "1.x.2",
            "1.2.3 - ",
            "- 1.0.0",
            "a",
            ">=",
            "1.2.3 - 2.3.4 - 5.6.7",
            "1.*.3",
        ] {
            assert!(
                !satisfies("1.2.3", range),
                "range {range:?} must be invalid"
            );
            assert!(!is_range_string(range), "range {range:?} must be invalid");
        }
        for range in [
            "*  || 1.2.3",
            "||",
            ">=v1.0.0",
            "v1.0.0",
            "1.0.0-beta",
            "<=v1.2.3",
            "~v1.2.3",
            "^v1.2.3",
            "x.x.x",
            "1.x.x",
            "*.*.*",
            "~>1.0.0",
            ">= 1.0.0 < 2.0.0",
            "1.2.3 - 2.3.4 || 5.x",
        ] {
            assert!(is_range_string(range), "range {range:?} must be valid");
        }
        assert!(!satisfies("not-a-version", "*"));
        assert!(!satisfies("", "*"));
    }

    #[test]
    fn version_strings_must_be_canonical() {
        for good in ["1.2.3", "1.2.3-0", "1.2.3-alpha", "0.0.0", "10.20.30-rc.1"] {
            assert!(is_version_string(good), "{good:?} should be canonical");
            assert!(satisfies(good, &format!("={good}")));
        }
        for bad in [
            "1.2.3",
            "1.2",
            "01.2.3",
            "1.2.3-01",
            "1.2.3-alpha.01",
            "1.2.3beta",
            "1.2.3beta.1",
            "1.2.3-",
            "1.2.3-alpha_1",
        ] {
            let value = if bad == "1.2.3" { "1.2.3+build" } else { bad };
            assert!(
                !is_version_string(value),
                "{value:?} should not be canonical"
            );
        }
        assert!(!is_version_string("v1.2.3"));
        assert!(!is_version_string("=1.2.3"));
        assert!(!is_version_string(" 1.2.3"));
        assert!(!is_version_string("1.2.3-alpha+b"));
        assert!(!is_version_string(&"1".repeat(129)));
    }
}
