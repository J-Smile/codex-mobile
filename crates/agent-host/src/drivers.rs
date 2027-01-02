//! 协议与驱动的对应关系，以及首选协议的选择规则。

use std::collections::HashMap;
use std::fmt;
use std::str::FromStr;

use crate::catalog::AgentDefinition;
use crate::driver::{DirectReads, Driver};
use crate::manifest::{held_back, in_npm_range, let_through, HarnessRule};

/// 代理与宿主之间的通信协议。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Protocol {
    Acp,
    AcpFolders,
    AcpProviders,
    ClaudeSdk,
    ClineSdk,
    CodexAppServer,
    DshSdk,
    External,
    OpencodeServer,
    PiRpc,
    ZcodeCli,
}

impl Protocol {
    /// 全部协议。
    pub const ALL: [Protocol; 11] = [
        Protocol::Acp,
        Protocol::AcpFolders,
        Protocol::AcpProviders,
        Protocol::ClaudeSdk,
        Protocol::ClineSdk,
        Protocol::CodexAppServer,
        Protocol::DshSdk,
        Protocol::External,
        Protocol::OpencodeServer,
        Protocol::PiRpc,
        Protocol::ZcodeCli,
    ];

    /// 协议在清单和配置里使用的名称。
    pub const fn as_str(self) -> &'static str {
        match self {
            Protocol::Acp => "acp",
            Protocol::AcpFolders => "acp-folders",
            Protocol::AcpProviders => "acp-providers",
            Protocol::ClaudeSdk => "claude-sdk",
            Protocol::ClineSdk => "cline-sdk",
            Protocol::CodexAppServer => "codex-app-server",
            Protocol::DshSdk => "dsh-sdk",
            Protocol::External => "external",
            Protocol::OpencodeServer => "opencode-server",
            Protocol::PiRpc => "pi-rpc",
            Protocol::ZcodeCli => "zcode-cli",
        }
    }
}

impl fmt::Display for Protocol {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// 协议名称无法识别。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnknownProtocol(pub String);

impl fmt::Display for UnknownProtocol {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "unknown protocol: {}", self.0)
    }
}

impl std::error::Error for UnknownProtocol {}

impl FromStr for Protocol {
    type Err = UnknownProtocol;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        Protocol::ALL
            .into_iter()
            .find(|protocol| protocol.as_str() == value)
            .ok_or_else(|| UnknownProtocol(value.to_owned()))
    }
}

/// 各协议的默认驱动形态。
///
/// 只有 ACP 与 Codex app-server 只与所启动进程的 stdio 通信；其余驱动运行在宿主内部。
/// Codex app-server 能直接读取限额与上下文估算，Claude SDK 能直接读取限额与已用上下文。
pub fn default_driver(protocol: Protocol) -> Driver {
    match protocol {
        Protocol::Acp => Driver::process(DirectReads::NONE),
        Protocol::CodexAppServer => Driver::process(DirectReads::new(true, false, true)),
        Protocol::ClaudeSdk => Driver::hosted_with_reads(DirectReads::new(true, true, false)),
        Protocol::AcpFolders
        | Protocol::AcpProviders
        | Protocol::ClineSdk
        | Protocol::DshSdk
        | Protocol::External
        | Protocol::OpencodeServer
        | Protocol::PiRpc
        | Protocol::ZcodeCli => Driver::hosted(),
    }
}

/// 调用方对协议和驱动的覆盖。
#[derive(Debug, Clone, Default)]
pub struct DriverOverrides {
    /// 按代理 id 覆盖协议。
    pub protocols: HashMap<String, Protocol>,
    /// 按协议覆盖驱动。
    pub drivers: HashMap<Protocol, Driver>,
}

/// 首选协议：代理声明了首选接口，已知版本，版本没有刚失败过，并且处在目录核对过的范围或
/// 清单放行的范围里，也没有被清单挡回另一个接口。
pub fn preferred_protocol(
    def: &AgentDefinition,
    version: Option<&str>,
    rule: Option<&HarnessRule>,
    failed: Option<&str>,
) -> Option<Protocol> {
    let preferred = def.preferred.as_ref()?;
    let version = version?;
    if failed == Some(version) {
        return None;
    }
    let checked = in_npm_range(version, &preferred.checked) || let_through(rule, version);
    if !checked || held_back(rule, version) {
        return None;
    }
    Some(preferred.protocol)
}

/// 实际使用的协议：调用方指定的优先，其次覆盖，再次是代理定义。
pub fn protocol_for(
    def: &AgentDefinition,
    overrides: Option<&DriverOverrides>,
    chosen: Option<Protocol>,
) -> Protocol {
    chosen
        .or_else(|| overrides.and_then(|overrides| overrides.protocols.get(&def.id).copied()))
        .unwrap_or_else(|| crate::catalog::protocol_of(def))
}

/// 实际使用的驱动：覆盖优先，否则取协议的默认驱动。
pub fn driver_of(
    def: &AgentDefinition,
    overrides: Option<&DriverOverrides>,
    chosen: Option<Protocol>,
) -> Driver {
    let protocol = protocol_for(def, overrides, chosen);
    overrides
        .and_then(|overrides| overrides.drivers.get(&protocol).copied())
        .unwrap_or_else(|| default_driver(protocol))
}

/// 便捷入口：先按清单与版本选首选协议，再交给 [`protocol_for`]；两者都没有时返回 `None`。
///
/// 这只是把 [`preferred_protocol`] 与 [`protocol_for`] 串起来，不是代理定义里的字段。
pub fn select_protocol(
    def: &AgentDefinition,
    overrides: Option<&DriverOverrides>,
    chosen: Option<Protocol>,
    version: Option<&str>,
    rule: Option<&HarnessRule>,
    failed: Option<&str>,
) -> Option<Protocol> {
    let preferred = preferred_protocol(def, version, rule, failed);
    if chosen.is_none() && preferred.is_none() && overrides.is_none() {
        return None;
    }
    Some(protocol_for(def, overrides, chosen.or(preferred)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::{agents, Preferred};

    fn rule(kettu: &str) -> HarnessRule {
        HarnessRule {
            kettu: kettu.into(),
            supported: None,
            recommended: None,
            broken: Vec::new(),
            fallback: None,
            preferred: None,
            sha256: Default::default(),
        }
    }

    #[test]
    fn protocol_names_round_trip() {
        for protocol in Protocol::ALL {
            assert_eq!(protocol.as_str().parse::<Protocol>(), Ok(protocol));
            assert_eq!(protocol.to_string(), protocol.as_str());
        }
        assert_eq!(
            "nope".parse::<Protocol>(),
            Err(UnknownProtocol("nope".into()))
        );
    }

    #[test]
    fn only_acp_and_codex_are_process_drivers() {
        for protocol in Protocol::ALL {
            let driver = default_driver(protocol);
            let expected_process = matches!(protocol, Protocol::Acp | Protocol::CodexAppServer);
            assert_eq!(driver.is_process(), expected_process, "{protocol}");
            assert_eq!(driver.is_hosted(), !expected_process, "{protocol}");
        }
        assert_eq!(
            default_driver(Protocol::CodexAppServer).reads(),
            DirectReads::new(true, false, true)
        );
        assert_eq!(
            default_driver(Protocol::ClaudeSdk).reads(),
            DirectReads::new(true, true, false)
        );
        for protocol in Protocol::ALL {
            if !matches!(protocol, Protocol::CodexAppServer | Protocol::ClaudeSdk) {
                assert_eq!(
                    default_driver(protocol).reads(),
                    DirectReads::NONE,
                    "{protocol}"
                );
            }
        }
    }

    #[test]
    fn opencode_preferred_protocol_by_version() {
        let def = &agents::opencode();
        assert_eq!(
            preferred_protocol(def, Some("2.3.2"), None, None),
            Some(Protocol::OpencodeServer)
        );
        assert_eq!(
            preferred_protocol(def, Some("2.4.1"), None, None),
            Some(Protocol::OpencodeServer)
        );
        assert_eq!(preferred_protocol(def, Some("2.0.32"), None, None), None);
        assert_eq!(preferred_protocol(def, Some("2.3.1"), None, None), None);
        assert_eq!(preferred_protocol(def, Some("3.0.0"), None, None), None);
        assert_eq!(
            preferred_protocol(def, Some("3.0.0-rc.1"), None, None),
            Some(Protocol::OpencodeServer)
        );
        assert_eq!(preferred_protocol(def, None, None, None), None);
    }

    #[test]
    fn preferred_protocol_uses_manifest_rule() {
        let def = &agents::opencode();
        let mut held = rule("*");
        held.fallback = Some(">=2.3.2 <2.3.4".into());
        assert_eq!(
            preferred_protocol(def, Some("2.3.3"), Some(&held), None),
            None
        );
        assert_eq!(
            preferred_protocol(def, Some("2.3.4"), Some(&held), None),
            Some(Protocol::OpencodeServer)
        );

        let mut past = rule("*");
        past.preferred = Some("3.0.0 || 3.0.1".into());
        assert_eq!(
            preferred_protocol(def, Some("3.0.1"), Some(&past), None),
            Some(Protocol::OpencodeServer)
        );
        assert_eq!(
            preferred_protocol(def, Some("3.0.2"), Some(&past), None),
            None
        );
        assert_eq!(
            preferred_protocol(def, Some("3.0.0"), Some(&past), None),
            Some(Protocol::OpencodeServer)
        );

        let mut both = past.clone();
        both.fallback = Some("3.0.1".into());
        assert_eq!(
            preferred_protocol(def, Some("3.0.1"), Some(&both), None),
            None
        );
    }

    #[test]
    fn failed_version_falls_back() {
        let def = &agents::opencode();
        assert_eq!(
            preferred_protocol(def, Some("2.3.2"), None, Some("2.3.2")),
            None
        );
        assert_eq!(
            preferred_protocol(def, Some("2.3.3"), None, Some("2.3.2")),
            Some(Protocol::OpencodeServer)
        );
    }

    #[test]
    fn definitions_without_preferred_never_choose_one() {
        for def in [
            agents::codex(),
            agents::claude_code(),
            agents::gemini(),
            agents::pi(),
            agents::zcode(),
            agents::fast_agent(),
        ] {
            assert!(def.preferred.is_none());
            assert_eq!(preferred_protocol(&def, Some("9.9.9"), None, None), None);
        }
        let cline = agents::cline();
        assert_eq!(
            preferred_protocol(&cline, Some("3.0.74"), None, None),
            Some(Protocol::ClineSdk)
        );
        assert_eq!(preferred_protocol(&cline, Some("3.0.73"), None, None), None);
        assert_eq!(preferred_protocol(&cline, Some("4.0.0"), None, None), None);
    }

    #[test]
    fn preferred_range_is_checked_with_prereleases() {
        let def = AgentDefinition {
            preferred: Some(Preferred {
                protocol: Protocol::OpencodeServer,
                checked: ">=2.3.2 <3.0.0".into(),
            }),
            ..agents::opencode()
        };
        // 预发布版本参与比较：3.0.0-rc.1 在 3.0.0 之前，2.3.2-rc.1 在 2.3.2 之前。
        assert_eq!(
            preferred_protocol(&def, Some("3.0.0-rc.1"), None, None),
            Some(Protocol::OpencodeServer)
        );
        assert_eq!(
            preferred_protocol(&def, Some("2.3.2-rc.1"), None, None),
            None
        );
        assert_eq!(
            preferred_protocol(&def, Some("2.3.3-rc.1"), None, None),
            Some(Protocol::OpencodeServer)
        );
    }

    #[test]
    fn protocol_and_driver_resolution_order() {
        let def = agents::opencode();
        assert_eq!(protocol_for(&def, None, None), Protocol::Acp);
        assert!(default_driver(Protocol::Acp).is_process());
        assert!(driver_of(&def, None, None).is_process());

        let mut overrides = DriverOverrides::default();
        overrides
            .protocols
            .insert("opencode".into(), Protocol::OpencodeServer);
        assert_eq!(
            protocol_for(&def, Some(&overrides), None),
            Protocol::OpencodeServer
        );
        assert!(driver_of(&def, Some(&overrides), None).is_hosted());

        // 调用方指定的协议压在覆盖之上。
        assert_eq!(
            protocol_for(&def, Some(&overrides), Some(Protocol::PiRpc)),
            Protocol::PiRpc
        );
        assert!(driver_of(&def, Some(&overrides), Some(Protocol::PiRpc)).is_hosted());

        // 覆盖驱动优先于协议默认驱动。
        let mut drivers = DriverOverrides::default();
        drivers.drivers.insert(
            Protocol::Acp,
            Driver::hosted_with_reads(DirectReads::new(true, false, false)),
        );
        assert!(driver_of(&def, Some(&drivers), None).is_hosted());
        assert_eq!(
            driver_of(&def, Some(&drivers), None).reads(),
            DirectReads::new(true, false, false)
        );
    }

    #[test]
    fn select_protocol_combines_preferred_and_overrides() {
        let def = agents::opencode();
        assert_eq!(
            select_protocol(&def, None, None, Some("2.4.0"), None, None),
            Some(Protocol::OpencodeServer)
        );
        assert_eq!(
            select_protocol(&def, None, None, Some("2.0.0"), None, None),
            None
        );
        assert_eq!(select_protocol(&def, None, None, None, None, None), None);
        assert_eq!(
            select_protocol(&def, None, Some(Protocol::Acp), Some("2.4.0"), None, None),
            Some(Protocol::Acp)
        );
    }
}
