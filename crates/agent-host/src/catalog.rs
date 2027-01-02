//! 代理目录：每个代理的启动方式、默认协议、首选接口与环境变量。
//!
//! 目录只保留启动与协议选择需要的字段。Kettu 目录里的安装提示、命令行检测、配置写入等
//! 宿主维护字段不在本模块内。

use std::path::PathBuf;

use crate::drivers::Protocol;

/// 存放代理适配包的目录名。
pub const EXTENSIONS_FOLDER: &str = ".extensions";

/// 模型目录按代理还是按项目文件夹区分。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ModelCatalogScope {
    Agent,
    Folder,
}

/// 代理的首选接口，以及目录核对过它的版本范围。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Preferred {
    pub protocol: Protocol,
    pub checked: String,
}

/// 代理的项目级 MCP 配置。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpConfig {
    /// 项目内配置文件相对路径。
    pub project: String,
    /// 在对话里列出 MCP 服务的命令，例如 `/mcp`。
    pub list_command: Option<String>,
}

/// 代理的启动方式。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LaunchKind {
    /// 从 npm 包目录启动；`library` 表示直接加载库，`from_vendor` 表示包由厂商自带。
    Package {
        package: String,
        command: Option<String>,
        args: Vec<String>,
        env: Vec<(String, String)>,
        library: bool,
        from_vendor: bool,
        /// 目录核对过的包版本范围。
        updates: Option<String>,
    },
    /// 直接运行已安装的命令。
    Binary { command: String, args: Vec<String> },
    /// 通过 uvx 运行 Python 包。
    Uvx { package: String, args: Vec<String> },
    /// 用 Node 运行脚本，仅供测试替身。
    NodeScript { script: String },
}

/// 一个代理的定义。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentDefinition {
    pub id: String,
    pub name: String,
    pub registry_id: Option<String>,
    /// 默认协议；缺省为 ACP。
    pub protocol: Option<Protocol>,
    pub preferred: Option<Preferred>,
    pub launch: LaunchKind,
    /// 启动时追加的环境变量。
    pub env: Vec<(String, String)>,
    /// 所需 Node 版本范围。
    pub requires_node: Option<String>,
    /// 所需 uv 最低版本。
    pub requires_uv: Option<String>,
    pub reports_account: bool,
    pub defers_mcp_tools: bool,
    pub model_catalog_scope: Option<ModelCatalogScope>,
    pub mcp_config: Option<McpConfig>,
    pub shares_sign_in: bool,
    pub limits_reason: Option<String>,
}

impl AgentDefinition {
    fn base(id: &str, name: &str, registry_id: &str, launch: LaunchKind) -> Self {
        Self {
            id: id.into(),
            name: name.into(),
            registry_id: Some(registry_id.into()),
            protocol: None,
            preferred: None,
            launch,
            env: Vec::new(),
            requires_node: None,
            requires_uv: None,
            reports_account: false,
            defers_mcp_tools: false,
            model_catalog_scope: None,
            mcp_config: None,
            shares_sign_in: false,
            limits_reason: None,
        }
    }
}

/// 代理的默认协议。
pub fn protocol_of(def: &AgentDefinition) -> Protocol {
    def.protocol.unwrap_or(Protocol::Acp)
}

/// 模型目录范围；缺省按项目文件夹。
pub fn model_catalog_scope_of(def: Option<&AgentDefinition>) -> ModelCatalogScope {
    def.and_then(|def| def.model_catalog_scope)
        .unwrap_or(ModelCatalogScope::Folder)
}

/// npm 包形式的代理在某版本下的包目录；其他启动方式返回 `None`。
pub fn package_dir(adapters_dir: &str, def: &AgentDefinition, version: &str) -> Option<PathBuf> {
    match &def.launch {
        LaunchKind::Package { package, .. } => {
            let mut dir = PathBuf::from(adapters_dir);
            dir.push(&def.id);
            dir.push(version);
            dir.push("node_modules");
            dir.push(package);
            Some(dir)
        }
        _ => None,
    }
}

/// 代理定义与启动配置合并后的环境变量，后者覆盖前者。
pub fn chosen_env(def: &AgentDefinition) -> Vec<(String, String)> {
    let mut env = def.env.clone();
    if let LaunchKind::Package {
        env: launch_env, ..
    } = &def.launch
    {
        for (key, value) in launch_env {
            if let Some(existing) = env.iter_mut().find(|(name, _)| name == key) {
                existing.1 = value.clone();
            } else {
                env.push((key.clone(), value.clone()));
            }
        }
    }
    env
}

/// 内置的代理定义。
pub mod agents {
    use super::*;

    fn pairs(entries: &[(&str, &str)]) -> Vec<(String, String)> {
        entries
            .iter()
            .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
            .collect()
    }

    fn strings(entries: &[&str]) -> Vec<String> {
        entries.iter().map(|value| (*value).to_owned()).collect()
    }

    pub fn codex() -> AgentDefinition {
        AgentDefinition {
            protocol: Some(Protocol::CodexAppServer),
            defers_mcp_tools: true,
            reports_account: true,
            model_catalog_scope: Some(ModelCatalogScope::Agent),
            mcp_config: Some(McpConfig {
                project: ".codex/config.toml".into(),
                list_command: Some("/mcp".into()),
            }),
            ..AgentDefinition::base(
                "codex",
                "Codex",
                "codex-acp",
                LaunchKind::Binary {
                    command: "codex".into(),
                    args: strings(&["app-server"]),
                },
            )
        }
    }

    pub fn opencode() -> AgentDefinition {
        AgentDefinition {
            preferred: Some(Preferred {
                protocol: Protocol::OpencodeServer,
                checked: ">=2.3.2 <3.0.0".into(),
            }),
            mcp_config: Some(McpConfig {
                project: "opencode.json".into(),
                list_command: None,
            }),
            ..AgentDefinition::base(
                "opencode",
                "OpenCode",
                "opencode",
                LaunchKind::Binary {
                    command: "opencode".into(),
                    args: strings(&["acp"]),
                },
            )
        }
    }

    pub fn cline() -> AgentDefinition {
        AgentDefinition {
            preferred: Some(Preferred {
                protocol: Protocol::ClineSdk,
                checked: ">=3.0.74 <4.0.0".into(),
            }),
            requires_node: Some(">=22".into()),
            ..AgentDefinition::base(
                "cline",
                "Cline",
                "cline",
                LaunchKind::Package {
                    package: "cline".into(),
                    command: Some("cline".into()),
                    args: strings(&["--acp"]),
                    env: pairs(&[("CLINE_NO_AUTO_UPDATE", "1")]),
                    library: false,
                    from_vendor: false,
                    updates: None,
                },
            )
        }
    }

    pub fn claude_code() -> AgentDefinition {
        AgentDefinition {
            protocol: Some(Protocol::ClaudeSdk),
            defers_mcp_tools: true,
            mcp_config: Some(McpConfig {
                project: ".mcp.json".into(),
                list_command: None,
            }),
            ..AgentDefinition::base(
                "claude-code",
                "Claude Code",
                "claude-acp",
                LaunchKind::Package {
                    package: "@anthropic-ai/claude-agent-sdk".into(),
                    command: None,
                    args: Vec::new(),
                    env: Vec::new(),
                    library: true,
                    from_vendor: true,
                    updates: Some("~0.3.314".into()),
                },
            )
        }
    }

    pub fn gemini() -> AgentDefinition {
        AgentDefinition {
            protocol: Some(Protocol::AcpFolders),
            requires_node: Some(">=22".into()),
            limits_reason: Some("vendor-disallows".into()),
            ..AgentDefinition::base(
                "gemini",
                "Gemini CLI",
                "gemini",
                LaunchKind::Package {
                    package: "@google/gemini-cli".into(),
                    command: Some("gemini".into()),
                    args: strings(&["--acp"]),
                    env: Vec::new(),
                    library: false,
                    from_vendor: false,
                    updates: None,
                },
            )
        }
    }

    pub fn pi() -> AgentDefinition {
        AgentDefinition {
            protocol: Some(Protocol::PiRpc),
            defers_mcp_tools: true,
            limits_reason: Some("model-provider-managed".into()),
            ..AgentDefinition::base(
                "pi",
                "Pi",
                "pi-acp",
                LaunchKind::Binary {
                    command: "pi".into(),
                    args: strings(&["--mode", "rpc"]),
                },
            )
        }
    }

    pub fn zcode() -> AgentDefinition {
        AgentDefinition {
            protocol: Some(Protocol::ZcodeCli),
            shares_sign_in: true,
            limits_reason: Some("not-yet-supported".into()),
            mcp_config: Some(McpConfig {
                project: ".zcode/config.json".into(),
                list_command: None,
            }),
            ..AgentDefinition::base(
                "zcode",
                "ZCode",
                "zcode",
                LaunchKind::Binary {
                    command: "zcode".into(),
                    args: Vec::new(),
                },
            )
        }
    }

    pub fn fast_agent() -> AgentDefinition {
        AgentDefinition {
            protocol: Some(Protocol::AcpProviders),
            requires_uv: Some("0.12.0".into()),
            env: pairs(&[("FAST_AGENT_MODEL", "codexplan")]),
            limits_reason: Some("model-provider-managed".into()),
            ..AgentDefinition::base(
                "fast-agent",
                "fast-agent",
                "fast-agent",
                LaunchKind::Uvx {
                    package: "fast-agent-acp".into(),
                    args: strings(&["-x"]),
                },
            )
        }
    }

    /// 测试替身：由 `script` 指向一个 Node 脚本。
    pub fn fake_agent(script: impl Into<String>) -> AgentDefinition {
        AgentDefinition {
            reports_account: true,
            registry_id: None,
            ..AgentDefinition::base(
                "fake-agent",
                "Fake agent",
                "fake-agent",
                LaunchKind::NodeScript {
                    script: script.into(),
                },
            )
        }
    }

    /// 本模块内置的八个定义；测试替身不在其中。
    pub fn built_in() -> Vec<AgentDefinition> {
        vec![
            codex(),
            claude_code(),
            opencode(),
            pi(),
            gemini(),
            cline(),
            zcode(),
            fast_agent(),
        ]
    }
}

#[cfg(test)]
mod tests {
    use super::agents::*;
    use super::*;

    #[test]
    fn codex_defaults() {
        let def = codex();
        assert_eq!(def.id, "codex");
        assert_eq!(protocol_of(&def), Protocol::CodexAppServer);
        assert_eq!(model_catalog_scope_of(Some(&def)), ModelCatalogScope::Agent);
        assert!(
            matches!(&def.launch, LaunchKind::Binary { command, args } if command == "codex" && args.as_slice() == ["app-server"])
        );
        assert_eq!(
            def.mcp_config.as_ref().unwrap().list_command.as_deref(),
            Some("/mcp")
        );
        assert!(def.reports_account);
        assert!(def.defers_mcp_tools);
        assert_eq!(package_dir("/adapters", &def, "1.0.0"), None);
    }

    #[test]
    fn package_agents_expose_dirs_and_env() {
        let claude = claude_code();
        assert_eq!(protocol_of(&claude), Protocol::ClaudeSdk);
        assert_eq!(
            package_dir("/adapters", &claude, "0.3.314"),
            Some(
                PathBuf::from("/adapters")
                    .join("claude-code")
                    .join("0.3.314")
                    .join("node_modules")
                    .join("@anthropic-ai")
                    .join("claude-agent-sdk")
            )
        );
        assert!(chosen_env(&claude).is_empty());

        let cline = cline();
        assert_eq!(protocol_of(&cline), Protocol::Acp);
        assert_eq!(
            chosen_env(&cline),
            vec![("CLINE_NO_AUTO_UPDATE".to_owned(), "1".to_owned())]
        );
        assert_eq!(
            package_dir("/adapters", &cline, "3.0.74"),
            Some(
                PathBuf::from("/adapters")
                    .join("cline")
                    .join("3.0.74")
                    .join("node_modules")
                    .join("cline")
            )
        );
    }

    #[test]
    fn chosen_env_lets_launch_env_win() {
        let mut merged = fast_agent();
        merged.launch = LaunchKind::Package {
            package: "p".into(),
            command: None,
            args: Vec::new(),
            env: vec![
                ("FAST_AGENT_MODEL".into(), "codexplan".into()),
                ("NEW".into(), "1".into()),
            ],
            library: false,
            from_vendor: false,
            updates: None,
        };
        merged.env = vec![
            ("A".into(), "1".into()),
            ("FAST_AGENT_MODEL".into(), "other".into()),
        ];
        assert_eq!(
            chosen_env(&merged),
            vec![
                ("A".to_owned(), "1".to_owned()),
                ("FAST_AGENT_MODEL".to_owned(), "codexplan".to_owned()),
                ("NEW".to_owned(), "1".to_owned()),
            ]
        );
    }

    #[test]
    fn remaining_definitions() {
        let table = [
            (
                opencode(),
                Protocol::Acp,
                Some(Protocol::OpencodeServer),
                Some(">=2.3.2 <3.0.0"),
            ),
            (
                cline(),
                Protocol::Acp,
                Some(Protocol::ClineSdk),
                Some(">=3.0.74 <4.0.0"),
            ),
            (claude_code(), Protocol::ClaudeSdk, None, None),
            (gemini(), Protocol::AcpFolders, None, None),
            (pi(), Protocol::PiRpc, None, None),
            (zcode(), Protocol::ZcodeCli, None, None),
            (fast_agent(), Protocol::AcpProviders, None, None),
            (fake_agent("x.js"), Protocol::Acp, None, None),
        ];
        for (def, default, preferred, checked) in table {
            assert_eq!(protocol_of(&def), default, "{}", def.id);
            assert_eq!(
                def.preferred.as_ref().map(|p| p.protocol),
                preferred,
                "{}",
                def.id
            );
            assert_eq!(
                def.preferred.as_ref().map(|p| p.checked.as_str()),
                checked,
                "{}",
                def.id
            );
        }
        assert_eq!(model_catalog_scope_of(None), ModelCatalogScope::Folder);
        assert_eq!(
            model_catalog_scope_of(Some(&opencode())),
            ModelCatalogScope::Folder
        );
    }

    #[test]
    fn fast_agent_and_gemini_details() {
        let fast = fast_agent();
        assert_eq!(fast.requires_uv.as_deref(), Some("0.12.0"));
        assert!(
            matches!(&fast.launch, LaunchKind::Uvx { package, args } if package == "fast-agent-acp" && args.as_slice() == ["-x"])
        );
        assert_eq!(
            chosen_env(&fast),
            vec![("FAST_AGENT_MODEL".to_owned(), "codexplan".to_owned())]
        );
        assert_eq!(
            fast.limits_reason.as_deref(),
            Some("model-provider-managed")
        );

        let gemini = gemini();
        assert_eq!(gemini.requires_node.as_deref(), Some(">=22"));
        assert_eq!(gemini.limits_reason.as_deref(), Some("vendor-disallows"));
        assert!(
            matches!(&gemini.launch, LaunchKind::Package { package, .. } if package == "@google/gemini-cli")
        );

        let zcode = zcode();
        assert!(zcode.shares_sign_in);
        assert_eq!(zcode.limits_reason.as_deref(), Some("not-yet-supported"));

        let fake = fake_agent("fake.js");
        assert_eq!(fake.id, "fake-agent");
        assert!(fake.reports_account);
        assert!(matches!(&fake.launch, LaunchKind::NodeScript { script } if script == "fake.js"));

        assert_eq!(built_in().len(), 8);
        assert_eq!(EXTENSIONS_FOLDER, ".extensions");
    }
}
