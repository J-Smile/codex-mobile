//! 外部编码代理的启动与驱动层。
//!
//! 本 crate 只负责「怎样找到并启动一个外部代理、选哪一个通信协议和驱动」：
//!
//! - [`catalog`]：内置的代理定义（启动方式、默认协议、首选接口、环境变量）；
//! - [`drivers`] / [`driver`]：协议到驱动的默认对应、调用方覆盖与首选协议的选择规则；
//! - [`manifest`] / [`range`]：兼容清单的文档解析与版本范围判断（不做联网下载和签名校验）；
//! - [`find_command`]：像平台 shell 那样在 PATH 中查找可执行文件；
//! - [`process`] / [`spawn_retry`]：启动、等待与停止进程，文件忙时短暂重试。
//!
//! 不包含各协议本身的连接实现、会话归属、代理检测与安装流程。
//!
//! 行为按 Kettu（AGPL-3.0）的启动与驱动层重新实现，代码为独立编写，不包含其源码。
//! 本 crate 当前是可单独构建的库，不接入 bridge 运行时。

pub mod catalog;
pub mod driver;
pub mod drivers;
pub mod find_command;
pub mod manifest;
pub mod process;
pub mod range;
pub mod spawn_retry;

pub use catalog::{
    agents, chosen_env, model_catalog_scope_of, package_dir, protocol_of, AgentDefinition,
    LaunchKind, McpConfig, ModelCatalogScope, Preferred, EXTENSIONS_FOLDER,
};
pub use driver::{DirectReads, Driver, DriverKind};
pub use drivers::{
    default_driver, driver_of, preferred_protocol, protocol_for, select_protocol, DriverOverrides,
    Protocol, UnknownProtocol,
};
pub use find_command::{
    candidate_names, current_env, delete_env, extname, find_command, find_commands, get_env,
    is_absolute, is_executable_file, join, needs_shell, path_entries, Env, Platform,
};
pub use manifest::{
    held_back, in_npm_range, is_broken, let_through, parse_document, read_document, rule_for,
    usable, HarnessManifest, HarnessRule, MAX_BODY, MAX_PAYLOAD,
};
pub use process::{
    spawn, spawn_with_retry, CommandSpec, ExitInfo, SpawnOptions, SpawnedAgent, StopTimings,
    QUIT_KILL_WAIT_MS,
};
pub use range::{is_range_string, is_version_string, satisfies};
pub use spawn_retry::{
    retry_transient_spawn_busy, sleep_with_abort, transient_spawn_busy_code,
    transient_spawn_busy_failure_code, AbortHandle, RetryNotice, SpawnRetryAborted,
    SpawnRetryError, ABORT_CODE, DEFAULT_SPAWN_BUSY_RETRY_DELAYS_MS,
};
