use crate::runtime::process_alive;
use crate::{
    paths::{normalized, read_json_optional, write_private},
    BridgeError, Result,
};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    future::Future,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use tokio::io::AsyncWriteExt;
use tokio::sync::RwLock;

#[cfg(target_os = "macos")]
mod macos;
#[cfg(windows)]
mod windows;

const WINDOWS_EXECUTABLE: &str = "Codex Mobile.exe";
const MANIFEST_URL: &str =
    "https://github.com/J-Smile/codex-mobile/releases/latest/download/update.json";

struct PreparationProgress {
    started: Instant,
    stage_started: Instant,
    stage: &'static str,
    downloaded: u64,
    total: Option<u64>,
    timings: BTreeMap<&'static str, u64>,
}
impl PreparationProgress {
    fn new() -> Self {
        let now = Instant::now();
        Self {
            started: now,
            stage_started: now,
            stage: "checking",
            downloaded: 0,
            total: None,
            timings: BTreeMap::new(),
        }
    }
    fn start(&mut self, stage: &'static str) {
        self.timings
            .insert(self.stage, self.stage_started.elapsed().as_millis() as u64);
        self.stage = stage;
        self.stage_started = Instant::now();
    }
    fn snapshot(&self) -> Value {
        let elapsed = self.stage_started.elapsed();
        let label = match self.stage {
            "downloading" => "正在下载安装包",
            "verifying" => "正在校验安装包",
            "extracting" => "正在解压并检查运行文件",
            _ => "正在检查正式版本",
        };
        let bytes = if self.stage == "downloading" {
            let downloaded = self.downloaded as f64 / 1_048_576.0;
            match self.total {
                Some(total) => format!(" · {downloaded:.1} / {:.1} MB", total as f64 / 1_048_576.0),
                None => format!(" · 已下载 {downloaded:.1} MB"),
            }
        } else {
            String::new()
        };
        let mut timings = self.timings.clone();
        timings.insert(self.stage, elapsed.as_millis() as u64);
        // phase 保持旧页面认识的 checking，具体阶段作为增量字段提供。
        json!({"phase":"checking","stage":self.stage,"message":format!("{label}{bytes}"),
            "downloadedBytes":self.downloaded,"totalBytes":self.total,"elapsedMs":self.started.elapsed().as_millis() as u64,
            "stageElapsedMs":elapsed.as_millis() as u64,"stageTimingsMs":timings})
    }
}
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum UpdateTrigger {
    Automatic,
    Manual,
}

pub struct Updates {
    directory: PathBuf,
    pub packaged: bool,
    client: reqwest::Client,
    pub release: RwLock<Option<ReleasePreview>>,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleasePreview {
    pub version: String,
    pub notes: String,
    pub published_at: Option<String>,
}
#[derive(Deserialize)]
struct ReleaseManifest {
    version: String,
    notes: String,
    assets: Vec<ReleaseAsset>,
}
#[derive(Deserialize)]
struct ReleaseAsset {
    name: String,
    url: String,
    sha256: String,
}
fn release_name(version: &str) -> String {
    let platform = if cfg!(windows) {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else {
        "linux"
    };
    let arch = if cfg!(target_arch = "aarch64") {
        "arm64"
    } else {
        "x64"
    };
    format!("codex-mobile-{version}-{platform}-{arch}")
}

#[derive(Clone, Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub root: PathBuf,
    pub version: String,
    pub executable: PathBuf,
    // Windows 换版时从归档复制到原有监听路径。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archive_executable: Option<PathBuf>,
}

impl Updates {
    pub fn new(directory: PathBuf, packaged: bool) -> Result<Self> {
        Ok(Self {
            directory,
            packaged,
            release: RwLock::new(None),
            client: reqwest::Client::builder()
                .user_agent("Codex-Mobile-Updater")
                .timeout(Duration::from_secs(15))
                .build()?,
        })
    }
    pub fn status(&self) -> Value {
        json!({"version":env!("CARGO_PKG_VERSION"),"mode":if !self.packaged{"source"}else if std::env::var("CODEX_MOBILE_AUTO_UPDATE").as_deref()==Ok("0"){"paused"}else{"automatic"}})
    }
    pub(crate) fn last_failure(&self, current: &str) -> Result<Option<String>> {
        if !self.packaged {
            return Ok(None);
        }
        let Some(error) =
            read_json_optional(&self.directory.join("updates/native/last-error.json"))?
        else {
            return Ok(None);
        };
        // 旧更新器只在 installed.json 里记录失败版本。
        let version = match error["version"].as_str() {
            Some(version) => Some(version.to_owned()),
            None => installed(&self.directory)?.and_then(|state| state.failed_version),
        };
        let failed = version
            .as_deref()
            .and_then(|v| semver::Version::parse(v).ok());
        if failed
            .zip(semver::Version::parse(current).ok())
            .is_some_and(|(failed, running)| failed <= running)
        {
            return Ok(None);
        }
        Ok(Some(failure_message(version.as_deref(), Some(&error))))
    }
    async fn get(&self, url: &str, asset: bool, timeout: Duration) -> Result<reqwest::Response> {
        Ok(self
            .client
            .get(url)
            .header(
                "Accept",
                if asset {
                    "application/octet-stream"
                } else {
                    "application/json"
                },
            )
            .timeout(timeout)
            .send()
            .await?)
    }
    pub async fn prepare<F, R>(
        &self,
        current: &str,
        trigger: UpdateTrigger,
        report: F,
    ) -> Result<Option<Candidate>>
    where
        F: FnMut(Value) -> R,
        R: Future<Output = ()>,
    {
        self.prepare_from(current, MANIFEST_URL, trigger, report)
            .await
    }
    async fn prepare_from<F, R>(
        &self,
        current: &str,
        manifest_url: &str,
        trigger: UpdateTrigger,
        mut report: F,
    ) -> Result<Option<Candidate>>
    where
        F: FnMut(Value) -> R,
        R: Future<Output = ()>,
    {
        let mut progress = PreparationProgress::new();
        report(progress.snapshot()).await;
        let result = async {
            if !self.packaged {
                return Err(BridgeError::invalid(
                    "源码运行不安装发布更新，请使用桌面安装包。",
                ));
            }
            let response = self
                .get(manifest_url, false, Duration::from_secs(15))
                .await?;
            if response.status() == reqwest::StatusCode::NOT_FOUND {
                return Err(BridgeError::unavailable(
                    "尚无可读取的更新清单，请等待发布后重试。",
                ));
            }
            if matches!(response.status().as_u16(), 403 | 429) {
                return Err(BridgeError::unavailable(
                    "GitHub 暂时无法提供更新文件，请稍后重试。",
                ));
            }
            if !response.status().is_success() {
                return Err(BridgeError::unavailable(format!(
                    "读取更新清单失败（HTTP {}）。",
                    response.status().as_u16()
                )));
            }
            let release: ReleaseManifest = response
                .json()
                .await
                .map_err(|_| BridgeError::unavailable("更新清单格式无效。"))?;
            let version = release.version.as_str();
            let candidate = semver::Version::parse(version)
                .map_err(|_| BridgeError::unavailable("正式版本编号无效。"))?;
            let current = semver::Version::parse(current)
                .map_err(|_| BridgeError::unavailable("当前版本编号无效。"))?;
            if !candidate.pre.is_empty() {
                return Ok(None);
            }
            *self.release.write().await = Some(ReleasePreview {
                version: version.into(),
                notes: release.notes.clone(),
                published_at: None,
            });
            if candidate <= current {
                return Ok(None);
            }
            let failed = installed(&self.directory)?
                .is_some_and(|state| state.failed_version.as_deref() == Some(version));
            if failed && trigger == UpdateTrigger::Automatic {
                let last_error =
                    read_json_optional(&self.directory.join("updates/native/last-error.json"))?;
                return Err(BridgeError::unavailable(failure_message(
                    Some(version),
                    last_error.as_ref(),
                )));
            }
            let name = release_name(version);
            let archive_name = format!("{name}.zip");
            let asset = release
                .assets
                .iter()
                .find(|asset| asset.name == archive_name)
                .ok_or_else(|| {
                    BridgeError::unavailable(format!("正式版本缺少更新文件：{archive_name}"))
                })?;
            let releases = manifest_url
                .strip_suffix("/latest/download/update.json")
                .ok_or_else(|| BridgeError::unavailable("更新来源地址无效。"))?;
            if asset.url != format!("{releases}/download/v{version}/{archive_name}") {
                return Err(BridgeError::unavailable("更新文件地址无效。"));
            }
            if asset.sha256.len() != 64 || !asset.sha256.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err(BridgeError::unavailable("更新清单的 SHA256 格式不正确。"));
            }
            let versions = self.directory.join("updates/native");
            tokio::fs::create_dir_all(&versions).await?;
            let target = versions.join(&name);
            if target.exists() && !failed {
                progress.start("verifying");
                report(progress.snapshot()).await;
                let version = version.to_owned();
                return tokio::task::spawn_blocking(move || {
                    read_candidate(&target, &version).map(Some)
                })
                .await
                .map_err(|error| BridgeError::unavailable(error.to_string()))?;
            }
            let temporary = versions.join(format!(".download-{}", uuid::Uuid::new_v4()));
            tokio::fs::create_dir(&temporary).await?;
            let cleanup = temporary.clone();
            let result = async {
                let archive = temporary.join(&archive_name);
                progress.start("downloading");
                report(progress.snapshot()).await;
                let response = self
                    .get(&asset.url, true, Duration::from_secs(300))
                    .await?
                    .error_for_status()?;
                progress.total = response.content_length().filter(|total| *total > 0);
                report(progress.snapshot()).await;
                let mut stream = response.bytes_stream();
                let mut file = tokio::fs::File::create(&archive).await?;
                let mut hash = Sha256::new();
                let mut reported = Instant::now();
                while let Some(chunk) = stream.next().await {
                    let chunk = chunk?;
                    hash.update(&chunk);
                    file.write_all(&chunk).await?;
                    progress.downloaded += chunk.len() as u64;
                    if reported.elapsed() >= Duration::from_millis(200) {
                        report(progress.snapshot()).await;
                        reported = Instant::now();
                    }
                }
                file.flush().await?;
                file.sync_all().await?;
                drop(file);
                report(progress.snapshot()).await;
                progress.start("verifying");
                report(progress.snapshot()).await;
                if hex::encode(hash.finalize()) != asset.sha256.to_lowercase() {
                    return Err(BridgeError::unavailable("更新包 SHA256 校验失败。"));
                }
                progress.start("extracting");
                report(progress.snapshot()).await;
                let version = version.to_owned();
                tokio::task::spawn_blocking(move || {
                    let unpacked = temporary.join("unpacked");
                    std::fs::create_dir(&unpacked)?;
                    let archive_file = std::fs::File::open(&archive)?;
                    let mut zip = zip::ZipArchive::new(archive_file)
                        .map_err(|_| BridgeError::unavailable("更新压缩包格式无效。"))?;
                    for index in 0..zip.len() {
                        let mut entry = zip
                            .by_index(index)
                            .map_err(|_| BridgeError::unavailable("无法读取更新压缩包。"))?;
                        let relative = entry
                            .enclosed_name()
                            .ok_or_else(|| BridgeError::unavailable("更新包包含越界路径。"))?;
                        if entry
                            .unix_mode()
                            .is_some_and(|mode| mode & 0o170000 == 0o120000)
                        {
                            return Err(BridgeError::unavailable("更新包不能包含符号链接。"));
                        }
                        let path = unpacked.join(relative);
                        if entry.is_dir() {
                            std::fs::create_dir_all(&path)?;
                        } else {
                            std::fs::create_dir_all(path.parent().unwrap())?;
                            let mut output = std::fs::File::create(&path)?;
                            std::io::copy(&mut entry, &mut output)?;
                            #[cfg(unix)]
                            if let Some(mode) = entry.unix_mode() {
                                use std::os::unix::fs::PermissionsExt;
                                std::fs::set_permissions(
                                    &path,
                                    std::fs::Permissions::from_mode(mode),
                                )?;
                            }
                        }
                    }
                    let candidate = unpacked.join(&name);
                    read_candidate(&candidate, &version)?;
                    // 手动重试先完整验证新下载的包，切换失败时保留之前的缓存。
                    if failed && target.exists() {
                        let old =
                            target.with_file_name(format!(".previous-{}", uuid::Uuid::new_v4()));
                        std::fs::rename(&target, &old)?;
                        if let Err(error) = std::fs::rename(candidate, &target) {
                            std::fs::rename(old, &target)?;
                            return Err(error.into());
                        }
                        if let Err(error) = std::fs::remove_dir_all(old) {
                            tracing::warn!("无法清理失败版本的旧缓存：{error}");
                        }
                    } else {
                        std::fs::rename(candidate, &target)?;
                    }
                    // 只清理由本轮在更新目录内创建的临时路径。
                    std::fs::remove_dir_all(&temporary)?;
                    read_candidate(&target, &version).map(Some)
                })
                .await
                .map_err(|error| BridgeError::unavailable(error.to_string()))?
            }
            .await;
            if result.is_err() {
                // 下载失败也释放本轮临时包，保留最初失败原因供用户重试。
                if let Err(error) = tokio::fs::remove_dir_all(cleanup).await {
                    tracing::warn!("无法清理本轮更新临时文件：{error}");
                }
            }
            result
        }
        .await;
        report(progress.snapshot()).await;
        result
    }
}

fn failure_message(version: Option<&str>, error: Option<&Value>) -> String {
    let reason = error
        .filter(|error| error["version"].is_null() || error["version"].as_str() == version)
        .and_then(|error| error["message"].as_str())
        .unwrap_or("上次启动失败");
    let label = version
        .map(|value| format!("v{value} "))
        .unwrap_or_default();
    format!("{label}更新未完成。{reason}")
}

#[derive(Clone, Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Installation {
    pub current: Candidate,
    pub previous: Option<Candidate>,
    pub failed_version: Option<String>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Handoff {
    pub parent_pid: u32,
    pub current: Candidate,
    pub candidate: Candidate,
    pub data_home: PathBuf,
    #[serde(default)]
    pub launch: LaunchOptions,
}
#[derive(Clone, Copy, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LaunchOptions {
    pub background: bool,
    pub resume_service: bool,
}
pub fn installed(data: &Path) -> Result<Option<Installation>> {
    read_json_optional(&data.join("updates/native/installed.json"))?
        .map(serde_json::from_value)
        .transpose()
        .map_err(Into::into)
}
fn save_installation(data: &Path, state: &Installation) -> Result<()> {
    write_private(
        &data.join("updates/native/installed.json"),
        &serde_json::to_vec_pretty(state)?,
    )
}
fn current_candidate(data: &Path) -> Result<Candidate> {
    let executable = std::env::current_exe()?;
    let current = Candidate {
        root: executable.parent().unwrap().to_path_buf(),
        version: env!("CARGO_PKG_VERSION").into(),
        executable,
        archive_executable: None,
    };
    #[cfg(windows)]
    let current = windows::archive_current(data, current)?;
    #[cfg(not(windows))]
    let _ = data;
    Ok(current)
}

#[cfg(windows)]
pub use windows::resource_root as windows_resource_root;

pub fn spawn_handoff(
    data: &Path,
    binaries: &Path,
    candidate: Candidate,
    launch: LaunchOptions,
) -> Result<()> {
    let handoff = Handoff {
        parent_pid: std::process::id(),
        current: current_candidate(data)?,
        candidate,
        data_home: data.to_path_buf(),
        launch,
    };
    let plan = data.join("updates/native/handoff.json");
    write_private(&plan, &serde_json::to_vec(&handoff)?)?;
    let helper = binaries.join(if cfg!(windows) {
        "codex-mobile-updater.exe"
    } else {
        "codex-mobile-updater"
    });
    let mut command = std::process::Command::new(helper);
    command
        .arg(&plan)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000 | 0x00000200);
    }
    command.spawn()?;
    Ok(())
}
pub fn acknowledge(args: &[String]) -> Result<()> {
    let Some(index) = args.iter().position(|arg| arg == "--update-ready") else {
        return Ok(());
    };
    let path = args
        .get(index + 1)
        .ok_or_else(|| BridgeError::invalid("更新就绪参数不完整。"))?;
    let run = args
        .get(index + 2)
        .ok_or_else(|| BridgeError::invalid("更新就绪参数不完整。"))?;
    write_private(
        Path::new(path),
        &serde_json::to_vec(
            &json!({"run":run,"version":env!("CARGO_PKG_VERSION"),"pid":std::process::id()}),
        )?,
    )
}
enum LaunchedApplication {
    Process(tokio::process::Child),
    #[cfg(target_os = "macos")]
    Macos(objc2::rc::Retained<objc2_app_kit::NSRunningApplication>),
}
impl LaunchedApplication {
    fn failure(&mut self) -> Result<Option<std::process::ExitStatus>> {
        match self {
            Self::Process(child) => Ok(child.try_wait()?.filter(|status| !status.success())),
            #[cfg(target_os = "macos")]
            Self::Macos(_) => Ok(None),
        }
    }
    async fn stop(&mut self) -> Result<()> {
        match self {
            Self::Process(child) => {
                if child.try_wait()?.is_none() {
                    child.kill().await?;
                }
            }
            #[cfg(target_os = "macos")]
            Self::Macos(app) => {
                let pid = app.processIdentifier();
                if pid > 0 && process_alive(pid as u32) {
                    if !app.forceTerminate() {
                        return Err(BridgeError::unavailable("未能关闭启动失败的桌面程序。"));
                    }
                    // 系统终止为异步操作，等待候选退出后才能让回滚版本接管单实例入口。
                    for _ in 0..50 {
                        if !process_alive(pid as u32) {
                            return Ok(());
                        }
                        tokio::time::sleep(Duration::from_millis(100)).await;
                    }
                    return Err(BridgeError::unavailable("启动失败的桌面程序尚未退出。"));
                }
            }
        }
        Ok(())
    }
}

async fn launch_ready(
    candidate: &Candidate,
    data: &Path,
    launch: LaunchOptions,
    updating: bool,
) -> Result<()> {
    require_boundary(&candidate.root)?;
    let run = uuid::Uuid::new_v4().to_string();
    let marker = data
        .join("updates/native")
        .join(format!("ready-{run}.json"));
    let mut command = tokio::process::Command::new(&candidate.executable);
    command
        .current_dir(&candidate.root)
        .arg("--update-ready")
        .arg(&marker)
        .arg(&run)
        .env("CODEX_MOBILE_HOME", data)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    if launch.background {
        command.arg("--autostart");
    }
    if launch.resume_service {
        command.arg("--resume-service");
    }
    if updating {
        command.arg("--update-handoff");
    }
    // 后续关闭启动终端时，避免把新版桌面窗口随原进程组一起退出。
    #[cfg(unix)]
    command.process_group(0);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    #[cfg(target_os = "macos")]
    let mut child = match macos::launch(&command, launch.background).await? {
        Some(app) => LaunchedApplication::Macos(app),
        None => LaunchedApplication::Process(command.spawn()?),
    };
    #[cfg(windows)]
    let mut child = LaunchedApplication::Process(
        windows::retry_file_operation(|| command.spawn())
            .map_err(|error| BridgeError::unavailable(format!("启动桌面程序失败：{error}")))?,
    );
    #[cfg(not(any(windows, target_os = "macos")))]
    let mut child = LaunchedApplication::Process(command.spawn()?);
    // 单实例副本可能先正常退出，由已运行的主实例异步回写就绪回执。
    for _ in 0..300 {
        let status = child.failure()?;
        match read_json_optional(&marker) {
            Ok(Some(value)) if value["run"] == run && value["version"] == candidate.version => {
                let _ = std::fs::remove_file(&marker);
                return Ok(());
            }
            Err(error) => {
                child.stop().await?;
                return Err(error);
            }
            _ => {}
        }
        if let Some(status) = status {
            return Err(BridgeError::unavailable(format!(
                "新版桌面程序在就绪前退出（{status}）。"
            )));
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    child.stop().await?;
    Err(BridgeError::unavailable("桌面程序启动超时。"))
}
pub async fn apply_handoff(plan: &Path) -> Result<()> {
    let handoff: Handoff = serde_json::from_value(
        read_json_optional(plan)?.ok_or_else(|| BridgeError::invalid("找不到更新切换记录。"))?,
    )?;
    for _ in 0..300 {
        if !process_alive(handoff.parent_pid) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    if process_alive(handoff.parent_pid) {
        return Err(BridgeError::unavailable("原连接服务尚未关闭，未切换版本。"));
    }
    let previous = installed(&handoff.data_home)?;
    #[cfg(windows)]
    let candidate = windows::with_listener(handoff.candidate, &handoff.current);
    #[cfg(not(windows))]
    let candidate = handoff.candidate;
    require_boundary(&candidate.root)?;
    #[cfg(windows)]
    let activation = windows::activate(&candidate);
    #[cfg(not(windows))]
    let activation: Result<()> = Ok(());
    #[cfg(windows)]
    let replaced = activation.is_ok() && candidate.archive_executable.is_some();
    let ready = match activation {
        Ok(()) => launch_ready(&candidate, &handoff.data_home, handoff.launch, true).await,
        Err(error) => Err(error),
    };
    match ready {
        Ok(()) => {
            #[cfg(windows)]
            let old = windows::as_archive(handoff.current);
            #[cfg(not(windows))]
            let old = handoff.current;
            save_installation(
                &handoff.data_home,
                &Installation {
                    current: candidate,
                    previous: Some(old),
                    failed_version: None,
                },
            )?;
            let error_file = handoff.data_home.join("updates/native/last-error.json");
            if error_file.exists() {
                std::fs::remove_file(error_file)?;
            }
        }
        Err(error) => {
            require_boundary(&handoff.current.root)?;
            let mut restored = previous.unwrap_or(Installation {
                current: handoff.current.clone(),
                previous: None,
                failed_version: None,
            });
            restored.current = handoff.current.clone();
            restored.failed_version = Some(candidate.version);
            #[cfg(windows)]
            if replaced {
                windows::activate(&handoff.current)?;
            }
            save_installation(&handoff.data_home, &restored)?;
            write_private(
                &handoff.data_home.join("updates/native/last-error.json"),
                &serde_json::to_vec(
                    &json!({"message":error.message,"version":restored.failed_version}),
                )?,
            )?;
            launch_ready(&handoff.current, &handoff.data_home, handoff.launch, true)
                .await
                .map_err(|e| {
                    BridgeError::unavailable(format!("新版启动失败，旧版也未能恢复：{}", e.message))
                })?;
        }
    }
    std::fs::remove_file(plan)?;
    Ok(())
}
pub async fn redirect_installed(data: &Path, args: &[String]) -> Result<bool> {
    if args.iter().any(|arg| arg == "--update-ready") {
        return Ok(false);
    }
    let Some(mut state) = installed(data)? else {
        return Ok(false);
    };
    // 通过安装包手动安装的新版可以直接启动，避免被旧的在线升级记录拉回旧版。
    if semver::Version::parse(&state.current.version)
        .is_ok_and(|version| version < semver::Version::parse(env!("CARGO_PKG_VERSION")).unwrap())
    {
        return Ok(false);
    }
    let current = std::env::current_exe()?;
    if normalized(&current) == normalized(&state.current.executable) {
        return Ok(false);
    }
    let launch = LaunchOptions {
        background: args.iter().any(|arg| arg == "--autostart"),
        ..Default::default()
    };
    match launch_ready(&state.current, data, launch, false).await {
        Ok(()) => Ok(true),
        Err(error) => {
            let Some(previous) = state.previous.take() else {
                return Err(error);
            };
            require_boundary(&previous.root)?;
            #[cfg(windows)]
            let previous = windows::with_listener(previous, &state.current);
            #[cfg(windows)]
            windows::activate(&previous)?;
            state.failed_version = Some(state.current.version);
            state.current = previous;
            save_installation(data, &state)?;
            if normalized(&current) == normalized(&state.current.executable) {
                Ok(false)
            } else {
                launch_ready(&state.current, data, launch, false).await?;
                Ok(true)
            }
        }
    }
}
pub fn read_candidate(root: &Path, version: &str) -> Result<Candidate> {
    require_boundary(root)?;
    let value = read_json_optional(&root.join("release.json"))?
        .ok_or_else(|| BridgeError::unavailable("更新包缺少版本信息。"))?;
    let platform = if cfg!(windows) {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    };
    let arch = if cfg!(target_arch = "aarch64") {
        "arm64"
    } else {
        "x64"
    };
    if value["backend"] != "rust"
        || value["version"] != version
        || value["platform"] != platform
        || value["arch"] != arch
    {
        return Err(BridgeError::unavailable("更新包的版本或平台不匹配。"));
    }
    let executable = if cfg!(windows) {
        root.join(WINDOWS_EXECUTABLE)
    } else if cfg!(target_os = "macos") {
        root.join("Codex Mobile.app/Contents/MacOS/codex-mobile-desktop")
    } else {
        root.join("codex-mobile-desktop")
    };
    if !executable.is_file() {
        return Err(BridgeError::unavailable("更新包缺少桌面程序。"));
    }
    let resources = if cfg!(target_os = "macos") {
        root.join("Codex Mobile.app/Contents/Resources")
    } else {
        root.to_path_buf()
    };
    if !resources.join("mobile/index.html").is_file() {
        return Err(BridgeError::unavailable("更新包缺少手机网页。"));
    }
    let suffix = if cfg!(windows) { ".exe" } else { "" };
    for name in ["codex-mobile-proxy", "codex-mobile-updater"] {
        if !resources
            .join("bin")
            .join(format!("{name}{suffix}"))
            .is_file()
        {
            return Err(BridgeError::unavailable(format!(
                "更新包缺少运行组件：{name}"
            )));
        }
    }
    Ok(Candidate {
        root: root.into(),
        version: version.into(),
        executable,
        archive_executable: None,
    })
}

fn require_boundary(root: &Path) -> Result<()> {
    #[cfg(target_os = "macos")]
    let root = if root.file_name().is_some_and(|name| name == "MacOS") {
        root.parent().unwrap().join("Resources")
    } else {
        root.to_path_buf()
    };
    if read_json_optional(&root.join("release.json"))?
        .is_none_or(|value| value["runtimeBoundary"] != 2)
    {
        return Err(BridgeError::unavailable(
            "该运行包未声明新的连接边界，禁止自动启动或回退。请安装经过验收的新版本。",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        http::{HeaderMap, StatusCode},
        routing::get,
        Router,
    };
    use std::sync::{Arc, Mutex};

    fn update_archive(version: &str, unsafe_entry: bool) -> Vec<u8> {
        use std::io::{Cursor, Write};
        let name = release_name(version);
        let resources = if cfg!(target_os = "macos") {
            "Codex Mobile.app/Contents/Resources/"
        } else {
            ""
        };
        let executable = if cfg!(windows) {
            WINDOWS_EXECUTABLE
        } else if cfg!(target_os = "macos") {
            "Codex Mobile.app/Contents/MacOS/codex-mobile-desktop"
        } else {
            "codex-mobile-desktop"
        };
        let platform = if cfg!(windows) {
            "win32"
        } else if cfg!(target_os = "macos") {
            "darwin"
        } else {
            "linux"
        };
        let arch = if cfg!(target_arch = "aarch64") {
            "arm64"
        } else {
            "x64"
        };
        let metadata = json!({"backend":"rust","version":version,"platform":platform,"arch":arch,"runtimeBoundary":2}).to_string();
        let mut files = vec![
            (format!("{name}/release.json"), metadata.clone()),
            (
                format!("{name}/{executable}"),
                "synthetic executable".into(),
            ),
            (
                format!("{name}/{resources}mobile/index.html"),
                "synthetic page".into(),
            ),
        ];
        if !resources.is_empty() {
            files.push((format!("{name}/{resources}release.json"), metadata));
        }
        for component in ["codex-mobile-proxy", "codex-mobile-updater"] {
            files.push((
                format!(
                    "{name}/{resources}bin/{component}{}",
                    if cfg!(windows) { ".exe" } else { "" }
                ),
                "synthetic component".into(),
            ));
        }
        if unsafe_entry {
            files.push(("../outside.txt".into(), "must not escape".into()));
        }
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for (name, content) in files {
            zip.start_file(name, zip::write::SimpleFileOptions::default())
                .unwrap();
            zip.write_all(content.as_bytes()).unwrap();
        }
        zip.finish().unwrap().into_inner()
    }

    async fn simulated_release(
        archive: Vec<u8>,
        known_length: bool,
        valid_hash: bool,
        change_manifest: impl FnOnce(&mut Value),
    ) -> (String, tokio::task::JoinHandle<()>, Arc<Mutex<Vec<String>>>) {
        use axum::{body::Body, extract::Request, middleware::Next, response::Response, Json};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let url = format!("{origin}/releases/latest/download/update.json");
        let archive_name = format!("{}.zip", release_name("9.9.9"));
        let archive_path = format!("/releases/download/v9.9.9/{archive_name}");
        let hash = if valid_hash {
            hex::encode(Sha256::digest(&archive))
        } else {
            "0".repeat(64)
        };
        let mut release = json!({"version":"9.9.9","notes":"静态更新说明","assets":[
            {"name":archive_name,"url":format!("{origin}{archive_path}"),"sha256":hash}
        ]});
        change_manifest(&mut release);
        let requests = Arc::new(Mutex::new(Vec::new()));
        let received = requests.clone();
        let app = Router::new()
            .route(
                "/releases/latest/download/update.json",
                get(move |headers: HeaderMap| {
                    assert!(!headers.contains_key("authorization"));
                    let release = release.clone();
                    async move { Json(release) }
                }),
            )
            .route(
                &archive_path,
                get(move |headers: HeaderMap| {
                    assert!(!headers.contains_key("authorization"));
                    let bytes = archive.clone();
                    async move {
                        if known_length {
                            Response::new(Body::from(bytes))
                        } else {
                            let chunks = bytes
                                .chunks(256)
                                .map(|chunk| {
                                    Ok::<_, std::io::Error>(bytes::Bytes::copy_from_slice(chunk))
                                })
                                .collect::<Vec<_>>();
                            Response::new(Body::from_stream(futures_util::stream::iter(chunks)))
                        }
                    }
                }),
            )
            .layer(axum::middleware::from_fn(
                move |request: Request, next: Next| {
                    received
                        .lock()
                        .unwrap()
                        .push(request.uri().path().to_owned());
                    async move { next.run(request).await }
                },
            ));
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        (url, server, requests)
    }

    #[tokio::test]
    async fn simulated_prepare_reports_real_stages_and_bytes_without_changing_legacy_phase() {
        for known_length in [true, false] {
            let archive = update_archive("9.9.9", false);
            let size = archive.len() as u64;
            let (url, server, requests) =
                simulated_release(archive, known_length, true, |_| {}).await;
            let directory = tempfile::tempdir().unwrap();
            let updates = Updates::new(directory.path().into(), true).unwrap();
            std::fs::write(directory.path().join("github-token"), [0xff, 0xfe]).unwrap();
            let observed = Arc::new(Mutex::new(Vec::new()));
            let received = observed.clone();
            let candidate = updates
                .prepare_from("0.3.28", &url, UpdateTrigger::Manual, move |progress| {
                    let received = received.clone();
                    async move {
                        received.lock().unwrap().push(progress);
                    }
                })
                .await
                .unwrap()
                .unwrap();
            assert_eq!(candidate.version, "9.9.9");
            assert!(candidate.executable.is_file());
            assert_eq!(
                updates.release.read().await.as_ref().unwrap().notes,
                "静态更新说明"
            );
            assert_eq!(
                *requests.lock().unwrap(),
                vec![
                    "/releases/latest/download/update.json".to_owned(),
                    format!("/releases/download/v9.9.9/{}.zip", release_name("9.9.9")),
                ]
            );
            let snapshots = observed.lock().unwrap();
            assert!(snapshots.iter().all(|state| state["phase"] == "checking"));
            let mut stages = snapshots
                .iter()
                .map(|state| state["stage"].as_str().unwrap())
                .collect::<Vec<_>>();
            stages.dedup();
            assert_eq!(
                stages,
                ["checking", "downloading", "verifying", "extracting"]
            );
            let last = snapshots.last().unwrap();
            assert_eq!(last["downloadedBytes"], size);
            assert_eq!(
                last["totalBytes"],
                if known_length {
                    json!(size)
                } else {
                    Value::Null
                }
            );
            assert!(last.get("percent").is_none());
            for stage in stages {
                assert!(last["stageTimingsMs"][stage].is_u64());
            }
            assert!(snapshots
                .windows(2)
                .all(|pair| pair[1]["elapsedMs"].as_u64() >= pair[0]["elapsedMs"].as_u64()));
            assert!(!std::fs::read_dir(directory.path().join("updates/native"))
                .unwrap()
                .any(|entry| entry
                    .unwrap()
                    .file_name()
                    .to_string_lossy()
                    .starts_with(".download-")));
            server.abort();
        }
    }

    #[tokio::test]
    async fn simulated_prepare_never_exposes_invalid_or_escaping_packages_and_cleans_temporary_files(
    ) {
        for (valid_hash, unsafe_entry, expected) in
            [(false, false, "SHA256"), (true, true, "越界路径")]
        {
            let (url, server, _) = simulated_release(
                update_archive("9.9.9", unsafe_entry),
                true,
                valid_hash,
                |_| {},
            )
            .await;
            let directory = tempfile::tempdir().unwrap();
            let updates = Updates::new(directory.path().into(), true).unwrap();
            let error = updates
                .prepare_from("0.3.28", &url, UpdateTrigger::Manual, |_| async {})
                .await
                .unwrap_err();
            assert!(error.message.contains(expected), "{}", error.message);
            assert!(!directory
                .path()
                .join("updates/native")
                .join(release_name("9.9.9"))
                .exists());
            assert_eq!(
                std::fs::read_dir(directory.path().join("updates/native"))
                    .unwrap()
                    .count(),
                0
            );
            assert!(!directory.path().join("updates/native/outside.txt").exists());
            server.abort();
        }
    }

    #[tokio::test]
    async fn static_manifest_rejects_invalid_metadata_before_downloading() {
        for (field, value, expected) in [
            ("version", "invalid", "版本编号"),
            ("url", "https://example.invalid/package.zip", "文件地址"),
            (
                "url",
                "https://api.github.com/repos/J-Smile/codex-mobile/releases/assets/1",
                "文件地址",
            ),
            (
                "url",
                "https://github.com/J-Smile/codex-mobile/releases/download/v9.9.8/package.zip",
                "文件地址",
            ),
            ("name", "other-platform.zip", "缺少更新文件"),
            ("sha256", "invalid", "SHA256 格式"),
        ] {
            let (url, server, requests) =
                simulated_release(update_archive("9.9.9", false), true, true, |manifest| {
                    if field == "version" {
                        manifest[field] = json!(value);
                    } else {
                        manifest["assets"][0][field] = json!(value);
                    }
                })
                .await;
            let directory = tempfile::tempdir().unwrap();
            let updates = Updates::new(directory.path().into(), true).unwrap();
            let error = updates
                .prepare_from("0.5.4", &url, UpdateTrigger::Manual, |_| async {})
                .await
                .unwrap_err();
            assert!(error.message.contains(expected), "{}", error.message);
            assert_eq!(requests.lock().unwrap().len(), 1);
            assert!(!directory.path().join("updates/native").exists());
            server.abort();
        }
    }

    #[tokio::test]
    async fn static_manifest_preserves_version_checks_preview_and_prepared_package_reuse() {
        let (url, server, requests) =
            simulated_release(update_archive("9.9.9", false), true, true, |_| {}).await;
        let directory = tempfile::tempdir().unwrap();
        let updates = Updates::new(directory.path().into(), true).unwrap();
        for current in ["9.9.9", "10.0.0"] {
            assert!(updates
                .prepare_from(current, &url, UpdateTrigger::Manual, |_| async {})
                .await
                .unwrap()
                .is_none());
        }
        assert_eq!(requests.lock().unwrap().len(), 2);
        let preview = updates.release.read().await.clone().unwrap();
        assert_eq!(preview.version, "9.9.9");
        assert_eq!(preview.notes, "静态更新说明");
        assert!(preview.published_at.is_none());
        let candidate = updates
            .prepare_from("0.5.4", &url, UpdateTrigger::Automatic, |_| async {})
            .await
            .unwrap()
            .unwrap();
        let reused = updates
            .prepare_from("0.5.4", &url, UpdateTrigger::Manual, |_| async {})
            .await
            .unwrap()
            .unwrap();
        assert_eq!(reused.root, candidate.root);
        assert_eq!(
            requests
                .lock()
                .unwrap()
                .iter()
                .filter(|url| url.ends_with(".zip"))
                .count(),
            1
        );
        write_private(
            &directory.path().join("updates/native/installed.json"),
            &serde_json::to_vec(&Installation {
                current: Candidate {
                    version: "0.5.4".into(),
                    root: directory.path().join("old"),
                    executable: directory.path().join("old/app"),
                    archive_executable: None,
                },
                previous: None,
                failed_version: Some("9.9.9".into()),
            })
            .unwrap(),
        )
        .unwrap();
        assert!(updates
            .prepare_from("0.5.4", &url, UpdateTrigger::Automatic, |_| async {})
            .await
            .unwrap_err()
            .message
            .contains("上次启动失败"));
        assert_eq!(
            requests
                .lock()
                .unwrap()
                .iter()
                .filter(|url| url.ends_with(".zip"))
                .count(),
            1
        );
        let reason = "替换桌面程序失败：拒绝访问。";
        write_private(
            &directory.path().join("updates/native/last-error.json"),
            &serde_json::to_vec(&json!({"message":reason})).unwrap(),
        )
        .unwrap();
        assert!(updates
            .last_failure("0.5.4")
            .unwrap()
            .unwrap()
            .contains(reason));
        assert!(updates.last_failure("9.9.9").unwrap().is_none());
        write_private(
            &directory.path().join("updates/native/last-error.json"),
            &serde_json::to_vec(&json!({"version":"9.9.9","message":reason})).unwrap(),
        )
        .unwrap();
        assert!(updates.last_failure("10.0.0").unwrap().is_none());
        std::fs::write(&candidate.executable, b"broken").unwrap();
        let (invalid, invalid_server, _) =
            simulated_release(update_archive("9.9.9", false), true, false, |_| {}).await;
        assert!(updates
            .prepare_from("0.5.4", &invalid, UpdateTrigger::Manual, |_| async {})
            .await
            .unwrap_err()
            .message
            .contains("SHA256"));
        invalid_server.abort();
        assert_eq!(std::fs::read(&candidate.executable).unwrap(), b"broken");
        let retried = updates
            .prepare_from("0.5.4", &url, UpdateTrigger::Manual, |_| async {})
            .await
            .unwrap()
            .unwrap();
        assert_eq!(retried.version, "9.9.9");
        assert_ne!(std::fs::read(&retried.executable).unwrap(), b"broken");
        assert!(updates
            .prepare_from("0.5.4", &url, UpdateTrigger::Automatic, |_| async {})
            .await
            .unwrap_err()
            .message
            .contains(reason));
        assert_eq!(
            requests
                .lock()
                .unwrap()
                .iter()
                .filter(|url| url.ends_with(".zip"))
                .count(),
            2
        );
        server.abort();

        let (url, server, requests) =
            simulated_release(update_archive("9.9.9", false), true, true, |manifest| {
                manifest["version"] = json!("9.9.9-beta.1")
            })
            .await;
        assert!(updates
            .prepare_from("0.5.4", &url, UpdateTrigger::Manual, |_| async {})
            .await
            .unwrap()
            .is_none());
        assert_eq!(requests.lock().unwrap().len(), 1);
        server.abort();
    }

    #[tokio::test]
    async fn static_manifest_errors_do_not_fall_back_to_the_api_or_report_current() {
        for status in [
            StatusCode::NOT_FOUND,
            StatusCode::FORBIDDEN,
            StatusCode::TOO_MANY_REQUESTS,
            StatusCode::OK,
        ] {
            let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let received = calls.clone();
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!(
                "http://{}/releases/latest/download/update.json",
                listener.local_addr().unwrap()
            );
            let app = Router::new().fallback(move || {
                received.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                async move { (status, "not a manifest") }
            });
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
            let directory = tempfile::tempdir().unwrap();
            let updates = Updates::new(directory.path().into(), true).unwrap();
            let error = updates
                .prepare_from("0.5.4", &url, UpdateTrigger::Manual, |_| async {})
                .await
                .unwrap_err();
            assert!(error.message.contains(if status == StatusCode::OK {
                "格式无效"
            } else {
                "重试"
            }));
            assert!(updates.release.read().await.is_none());
            assert_eq!(calls.load(std::sync::atomic::Ordering::Relaxed), 1);
            assert!(!directory.path().join("updates/native").exists());
            server.abort();
        }
    }

    #[tokio::test]
    async fn public_updates_ignore_legacy_credentials_for_metadata_and_assets() {
        for rejected in [
            StatusCode::UNAUTHORIZED,
            StatusCode::FORBIDDEN,
            StatusCode::NOT_FOUND,
        ] {
            let observed = Arc::new(Mutex::new(Vec::new()));
            let received = observed.clone();
            let app = Router::new().route(
                "/release",
                get(move |headers: HeaderMap| {
                    let received = received.clone();
                    async move {
                        let authenticated = headers.contains_key("authorization");
                        let accept = headers["accept"].to_str().unwrap().to_owned();
                        received.lock().unwrap().push((authenticated, accept));
                        (
                            if authenticated {
                                rejected
                            } else {
                                StatusCode::OK
                            },
                            "public release",
                        )
                    }
                }),
            );
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}/release", listener.local_addr().unwrap());
            let server = tokio::spawn(async move {
                axum::serve(listener, app).await.unwrap();
            });
            let directory = tempfile::tempdir().unwrap();
            let updates = Updates::new(directory.path().into(), true).unwrap();

            assert_eq!(
                updates
                    .get(&url, false, Duration::from_secs(2))
                    .await
                    .unwrap()
                    .text()
                    .await
                    .unwrap(),
                "public release"
            );
            std::fs::write(directory.path().join("github-token"), "expired-fixture").unwrap();
            assert_eq!(
                updates
                    .get(&url, false, Duration::from_secs(2))
                    .await
                    .unwrap()
                    .status(),
                StatusCode::OK
            );
            assert_eq!(
                updates
                    .get(&url, true, Duration::from_secs(2))
                    .await
                    .unwrap()
                    .status(),
                StatusCode::OK
            );
            assert_eq!(
                *observed.lock().unwrap(),
                vec![
                    (false, "application/json".into()),
                    (false, "application/json".into()),
                    (false, "application/octet-stream".into()),
                ]
            );
            assert_eq!(
                std::fs::read_to_string(directory.path().join("github-token")).unwrap(),
                "expired-fixture"
            );
            server.abort();
        }
    }

    #[tokio::test]
    async fn public_requests_do_not_retry_anonymous_errors_or_server_failures() {
        for status in [
            StatusCode::OK,
            StatusCode::UNAUTHORIZED,
            StatusCode::INTERNAL_SERVER_ERROR,
            StatusCode::FORBIDDEN,
            StatusCode::NOT_FOUND,
            StatusCode::TOO_MANY_REQUESTS,
        ] {
            let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let received = calls.clone();
            let app = Router::new().route(
                "/release",
                get(move || {
                    received.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    async move { status }
                }),
            );
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}/release", listener.local_addr().unwrap());
            let server = tokio::spawn(async move {
                axum::serve(listener, app).await.unwrap();
            });
            let directory = tempfile::tempdir().unwrap();
            let updates = Updates::new(directory.path().into(), true).unwrap();
            assert_eq!(
                updates
                    .get(&url, true, Duration::from_secs(2))
                    .await
                    .unwrap()
                    .status(),
                status
            );
            assert_eq!(calls.load(std::sync::atomic::Ordering::Relaxed), 1);
            server.abort();
        }
    }
}
