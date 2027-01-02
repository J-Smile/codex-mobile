//! 启动、等待与停止外部代理进程。
//!
//! 进程启动后由后台任务等待退出；停止时先关闭标准输入等对方自己退出（EOF），
//! 超时再请整个进程树退出：Windows 用 `taskkill /T /F`，其他系统先发 `SIGTERM`，
//! 仍不退出再发 `SIGKILL`。

use std::ffi::OsString;
use std::io;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{ChildStdin, ChildStdout, Command};
use tokio::sync::watch;
use tokio::task::JoinHandle;

use crate::spawn_retry::{retry_transient_spawn_busy, AbortHandle, RetryNotice, SpawnRetryError};

/// 关闭标准输入后等对方自行退出的时间，以及之后每一步终止的时间。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StopTimings {
    pub eof_ms: u64,
    pub term_ms: u64,
}

impl Default for StopTimings {
    fn default() -> Self {
        Self {
            eof_ms: 2000,
            term_ms: 3000,
        }
    }
}

/// [`SpawnedAgent::kill`] 发出强制结束后最多再等多久。
pub const QUIT_KILL_WAIT_MS: u64 = 500;

/// 要启动的命令。
#[derive(Debug, Clone, Default)]
pub struct CommandSpec {
    pub program: PathBuf,
    pub args: Vec<OsString>,
    /// 追加在调用方环境之上的变量，同名时以此为准。
    pub env: Vec<(OsString, OsString)>,
    /// 工作目录；调用方另给目录时以调用方为准。
    pub cwd: Option<PathBuf>,
}

impl CommandSpec {
    pub fn new(program: impl Into<PathBuf>) -> Self {
        Self {
            program: program.into(),
            ..Self::default()
        }
    }

    pub fn arg(mut self, arg: impl Into<OsString>) -> Self {
        self.args.push(arg.into());
        self
    }

    pub fn args<I, S>(mut self, args: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<OsString>,
    {
        self.args.extend(args.into_iter().map(Into::into));
        self
    }

    pub fn env(mut self, key: impl Into<OsString>, value: impl Into<OsString>) -> Self {
        self.env.push((key.into(), value.into()));
        self
    }

    pub fn cwd(mut self, cwd: impl Into<PathBuf>) -> Self {
        self.cwd = Some(cwd.into());
        self
    }
}

type StderrHandler = Arc<dyn Fn(&str) + Send + Sync>;

/// 启动选项。
#[derive(Clone, Default)]
pub struct SpawnOptions {
    /// 传给子进程的环境变量。
    pub env: Vec<(OsString, OsString)>,
    /// 工作目录，优先于 [`CommandSpec::cwd`]。
    pub cwd: Option<PathBuf>,
    /// 每读到一行标准错误就调用一次。
    pub stderr: Option<StderrHandler>,
    pub timings: StopTimings,
}

impl std::fmt::Debug for SpawnOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SpawnOptions")
            .field("env", &self.env)
            .field("cwd", &self.cwd)
            .field("stderr", &self.stderr.as_ref().map(|_| "<handler>"))
            .field("timings", &self.timings)
            .finish()
    }
}

/// 进程结束的情况。
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ExitInfo {
    /// 退出码；被信号结束时为 `None`。
    pub code: Option<i32>,
    /// 结束进程的信号（仅 Unix）。
    pub signal: Option<i32>,
    /// 等待进程时出现的错误描述。
    pub error: Option<String>,
    /// 错误码，例如 `EBUSY`。
    pub error_code: Option<String>,
}

impl ExitInfo {
    /// 是否正常以退出码 0 结束。
    pub fn is_success(&self) -> bool {
        self.code == Some(0) && self.error.is_none()
    }
}

/// 已经启动的进程。
pub struct SpawnedAgent {
    pid: Option<u32>,
    started_at: Instant,
    stdin: Option<ChildStdin>,
    stdout: Option<ChildStdout>,
    exit_rx: watch::Receiver<Option<ExitInfo>>,
    timings: StopTimings,
    stderr_task: Option<JoinHandle<()>>,
    stopped: Option<Result<ExitInfo, String>>,
    killed: bool,
}

impl std::fmt::Debug for SpawnedAgent {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SpawnedAgent")
            .field("pid", &self.pid)
            .field("exited", &self.has_exited())
            .finish()
    }
}

impl SpawnedAgent {
    /// 进程号；进程已退出后也可能保留。
    pub fn pid(&self) -> Option<u32> {
        self.pid
    }

    /// 启动时刻。
    pub fn started_at(&self) -> Instant {
        self.started_at
    }

    /// 标准输入是否还开着。
    pub fn has_stdin(&self) -> bool {
        self.stdin.is_some()
    }

    /// 取出标准输入，交给调用方使用。
    pub fn take_stdin(&mut self) -> Option<ChildStdin> {
        self.stdin.take()
    }

    pub fn stdin_mut(&mut self) -> Option<&mut ChildStdin> {
        self.stdin.as_mut()
    }

    /// 取出标准输出。
    pub fn take_stdout(&mut self) -> Option<ChildStdout> {
        self.stdout.take()
    }

    pub fn stdout_mut(&mut self) -> Option<&mut ChildStdout> {
        self.stdout.as_mut()
    }

    /// 进程是否已经结束（不需要等待）。
    pub fn has_exited(&self) -> bool {
        self.exit_rx.borrow().is_some()
    }

    /// 等到进程结束。
    pub async fn wait_exit(&self) -> ExitInfo {
        if let Some(info) = self.exit_rx.borrow().clone() {
            return info;
        }
        let mut rx = self.exit_rx.clone();
        let info = match rx.wait_for(|value| value.is_some()).await {
            Ok(value) => value.clone().unwrap_or_default(),
            Err(_) => ExitInfo {
                error: Some("exit status unavailable".into()),
                ..ExitInfo::default()
            },
        };
        info
    }

    /// 最多等 `ms` 毫秒；进程在这段时间内结束则返回结束情况。
    async fn wait_exit_within(&self, ms: u64) -> Option<ExitInfo> {
        if let Some(info) = self.exit_rx.borrow().clone() {
            return Some(info);
        }
        let mut rx = self.exit_rx.clone();
        let info = match tokio::time::timeout(
            Duration::from_millis(ms),
            rx.wait_for(|value| value.is_some()),
        )
        .await
        {
            Ok(Ok(value)) => value.clone(),
            _ => None,
        };
        info
    }

    /// 停止进程：先关闭标准输入等它自行退出，再请进程树退出。结果会被记住，重复调用返回同一结果。
    pub async fn stop(&mut self) -> Result<ExitInfo, String> {
        if let Some(result) = &self.stopped {
            return result.clone();
        }
        let result = self.stop_inner().await;
        self.stopped = Some(result.clone());
        result
    }

    async fn stop_inner(&mut self) -> Result<ExitInfo, String> {
        // 关闭标准输入；子进程通常读到 EOF 后自行退出。
        self.stdin.take();
        if let Some(info) = self.wait_exit_within(self.timings.eof_ms).await {
            return Ok(info);
        }
        self.end_tree().await?;
        if let Some(info) = self.wait_exit_within(self.timings.term_ms).await {
            return Ok(info);
        }
        #[cfg(unix)]
        {
            self.signal_group(libc::SIGKILL);
            if let Some(info) = self.wait_exit_within(self.timings.term_ms).await {
                return Ok(info);
            }
            Err("did not exit after SIGKILL".into())
        }
        #[cfg(not(unix))]
        {
            Err("did not exit after taskkill".into())
        }
    }

    /// 请整个进程树退出。Windows 上 `taskkill /T /F` 已包含强制结束；其他系统只发 `SIGTERM`。
    async fn end_tree(&self) -> Result<(), String> {
        let Some(pid) = self.pid else {
            return Ok(());
        };
        #[cfg(unix)]
        {
            self.signal_group(libc::SIGTERM);
            let _ = pid;
            Ok(())
        }
        #[cfg(windows)]
        {
            let exited = run_taskkill(pid).await?;
            if exited || self.has_exited() {
                Ok(())
            } else {
                Err("taskkill failed".into())
            }
        }
    }

    /// 强制结束整个进程树。
    pub async fn kill(&mut self) {
        if self.killed || self.has_exited() {
            return;
        }
        self.killed = true;
        let Some(pid) = self.pid else {
            return;
        };
        #[cfg(unix)]
        {
            self.signal_group(libc::SIGKILL);
            let _ = pid;
        }
        #[cfg(windows)]
        {
            let _ = run_taskkill(pid).await;
        }
        let _ = self.wait_exit_within(QUIT_KILL_WAIT_MS).await;
    }

    #[cfg(unix)]
    fn signal_group(&self, signal: i32) {
        let Some(pid) = self.pid else {
            return;
        };
        // SAFETY: 进程以自身为进程组组长启动，`-pid` 指向该组；信号调用不访问内存。
        unsafe {
            libc::kill(-(pid as libc::pid_t), signal);
        }
    }

    /// 标准错误的读取任务；进程退出后它会自行结束。
    pub fn stderr_task(&mut self) -> Option<JoinHandle<()>> {
        self.stderr_task.take()
    }
}

/// Windows 上运行 `taskkill /PID <pid> /T /F`；返回进程是否已经不存在（taskkill 报告找不到进程）。
#[cfg(windows)]
async fn run_taskkill(pid: u32) -> Result<bool, String> {
    let output = Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .creation_flags(0x0800_0000)
        .output()
        .await
        .map_err(|error| format!("taskkill failed: {error}"))?;
    if output.status.success() {
        return Ok(true);
    }
    let stderr = String::from_utf8_lossy(&output.stderr).to_lowercase();
    if stderr.contains("not found") || stderr.contains("no running instance") {
        return Ok(true);
    }
    Err(format!(
        "taskkill failed: exit {}",
        output.status.code().unwrap_or(-1)
    ))
}

/// 不带窗口地启动进程的标记（CreateProcess 的 CREATE_NO_WINDOW）。
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// 启动进程。环境变量先放调用方的，再放命令自带的，后者覆盖前者。
pub fn spawn(spec: &CommandSpec, options: &SpawnOptions) -> io::Result<SpawnedAgent> {
    let mut command = Command::new(&spec.program);
    command.args(&spec.args);
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    command.kill_on_drop(false);
    for (key, value) in &options.env {
        command.env(key, value);
    }
    for (key, value) in &spec.env {
        command.env(key, value);
    }
    if let Some(cwd) = options.cwd.as_ref().or(spec.cwd.as_ref()) {
        command.current_dir(cwd);
    }
    #[cfg(unix)]
    {
        // 让子进程成为新进程组的组长，停止时可以一次发给整棵树。
        command.process_group(0);
    }
    #[cfg(windows)]
    {
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let started_at = Instant::now();
    let mut child = command.spawn()?;
    let pid = child.id();
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let stderr_task = stderr.map(|stderr| {
        let handler = options.stderr.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(stderr);
            let mut line = String::new();
            loop {
                line.clear();
                match reader.read_line(&mut line).await {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        let text = line.trim_end_matches(['\r', '\n']);
                        if let Some(handler) = &handler {
                            handler(text);
                        }
                        // 没有回调时也继续读，避免管道写满后子进程停住。
                    }
                }
            }
        })
    });

    let (exit_tx, exit_rx) = watch::channel(None);
    tokio::spawn(async move {
        let info = match child.wait().await {
            Ok(status) => exit_from_status(status),
            Err(error) => ExitInfo {
                error: Some(error.to_string()),
                error_code: error.raw_os_error().map(|code| code.to_string()),
                ..ExitInfo::default()
            },
        };
        let _ = exit_tx.send(Some(info));
    });

    Ok(SpawnedAgent {
        pid,
        started_at,
        stdin,
        stdout,
        exit_rx,
        timings: options.timings,
        stderr_task,
        stopped: None,
        killed: false,
    })
}

#[cfg(unix)]
fn exit_from_status(status: std::process::ExitStatus) -> ExitInfo {
    use std::os::unix::process::ExitStatusExt;
    ExitInfo {
        code: status.code(),
        signal: status.signal(),
        error: None,
        error_code: None,
    }
}

#[cfg(not(unix))]
fn exit_from_status(status: std::process::ExitStatus) -> ExitInfo {
    ExitInfo {
        code: status.code(),
        signal: None,
        error: None,
        error_code: None,
    }
}

/// 启动进程；遇到文件忙的短暂错误时按 `delays_ms` 重试。
///
/// Node 版本的启动接口在拿到进程号之前是异步的，忙错误可能晚一步出现；Rust 的
/// [`spawn`] 同步返回错误，所以这里每次尝试都是同一个同步启动。
pub async fn spawn_with_retry<F>(
    spec: &CommandSpec,
    options: SpawnOptions,
    delays_ms: &[u64],
    abort: &AbortHandle,
    on_retry: F,
) -> Result<SpawnedAgent, SpawnRetryError>
where
    F: FnMut(&RetryNotice),
{
    retry_transient_spawn_busy(
        || {
            let options = options.clone();
            async move { spawn(spec, &options) }
        },
        delays_ms,
        abort,
        on_retry,
    )
    .await
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;
    use std::time::Duration;

    use tokio::io::AsyncReadExt;

    use super::*;

    fn shell(script: &str) -> CommandSpec {
        #[cfg(windows)]
        {
            CommandSpec::new("cmd").args(["/C", script])
        }
        #[cfg(unix)]
        {
            CommandSpec::new("sh").args(["-c", script])
        }
    }

    #[tokio::test]
    async fn captures_stdout_and_reports_exit_code() {
        let spec = shell("echo hello-agent-host");
        let mut agent = spawn(&spec, &SpawnOptions::default()).unwrap();
        assert!(agent.pid().is_some());
        assert!(agent.has_stdin());
        let mut stdout = agent.take_stdout().unwrap();
        let mut text = String::new();
        stdout.read_to_string(&mut text).await.unwrap();
        assert!(text.contains("hello-agent-host"), "{text:?}");
        let info = tokio::time::timeout(Duration::from_secs(10), agent.wait_exit())
            .await
            .unwrap();
        assert_eq!(info.code, Some(0));
        assert!(info.error.is_none());
        assert!(info.is_success());
        assert!(agent.has_exited());
        assert_eq!(agent.wait_exit().await, info);
    }

    #[tokio::test]
    async fn reports_non_zero_exit_code() {
        let spec = shell("exit 3");
        let agent = spawn(&spec, &SpawnOptions::default()).unwrap();
        let info = tokio::time::timeout(Duration::from_secs(10), agent.wait_exit())
            .await
            .unwrap();
        assert_eq!(info.code, Some(3));
        assert!(!info.is_success());
    }

    #[tokio::test]
    async fn stderr_handler_receives_lines() {
        let lines = Arc::new(Mutex::new(Vec::<String>::new()));
        let collected = lines.clone();
        let options = SpawnOptions {
            stderr: Some(Arc::new(move |line| {
                collected.lock().unwrap().push(line.to_owned())
            })),
            ..SpawnOptions::default()
        };
        let spec = shell("echo warn-one 1>&2 & echo warn-two 1>&2");
        // `&` 在 POSIX sh 与 cmd 中都可用。
        let mut agent = spawn(&spec, &options).unwrap();
        let info = tokio::time::timeout(Duration::from_secs(10), agent.wait_exit())
            .await
            .unwrap();
        assert_eq!(info.code, Some(0));
        if let Some(task) = agent.stderr_task() {
            let _ = tokio::time::timeout(Duration::from_secs(5), task).await;
        }
        let lines = lines.lock().unwrap();
        assert!(
            lines.iter().any(|line| line.contains("warn-one")),
            "{lines:?}"
        );
    }

    #[tokio::test]
    async fn stop_waits_for_eof_after_stdin_closes() {
        #[cfg(windows)]
        let spec = shell("more >NUL");
        #[cfg(unix)]
        let spec = shell("cat >/dev/null");
        let options = SpawnOptions {
            timings: StopTimings {
                eof_ms: 10_000,
                term_ms: 2000,
            },
            ..SpawnOptions::default()
        };
        let mut agent = spawn(&spec, &options).unwrap();
        let info = tokio::time::timeout(Duration::from_secs(10), agent.stop())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(info.code, Some(0));
        assert!(!agent.has_stdin());
        // 结果被记住。
        let again = agent.stop().await.unwrap();
        assert_eq!(again, info);
    }

    #[tokio::test]
    async fn stop_terminates_a_process_that_ignores_eof() {
        #[cfg(windows)]
        let spec = shell("ping -n 30 127.0.0.1 >NUL");
        #[cfg(unix)]
        let spec = shell("sleep 30");
        let options = SpawnOptions {
            timings: StopTimings {
                eof_ms: 100,
                term_ms: 5000,
            },
            ..SpawnOptions::default()
        };
        let started = Instant::now();
        let mut agent = spawn(&spec, &options).unwrap();
        let result = tokio::time::timeout(Duration::from_secs(15), agent.stop())
            .await
            .unwrap();
        assert!(result.is_ok(), "{result:?}");
        assert!(agent.has_exited());
        assert!(started.elapsed() < Duration::from_secs(12));
    }

    #[tokio::test]
    async fn kill_ends_a_running_process() {
        #[cfg(windows)]
        let spec = shell("ping -n 30 127.0.0.1 >NUL");
        #[cfg(unix)]
        let spec = shell("sleep 30");
        let mut agent = spawn(&spec, &SpawnOptions::default()).unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!agent.has_exited());
        agent.kill().await;
        let info = tokio::time::timeout(Duration::from_secs(5), agent.wait_exit())
            .await
            .unwrap();
        assert!(agent.has_exited());
        assert!(!info.is_success(), "{info:?}");
        // 重复调用不再做任何事。
        agent.kill().await;
    }

    #[tokio::test]
    async fn spawn_with_retry_reports_missing_program() {
        let spec = CommandSpec::new("definitely-missing-agent-host-program").arg("--version");
        let abort = AbortHandle::new();
        let error = spawn_with_retry(&spec, SpawnOptions::default(), &[0, 0], &abort, |_| {
            panic!("not a busy error")
        })
        .await
        .unwrap_err();
        assert!(matches!(error, SpawnRetryError::Spawn(_)));
    }

    #[tokio::test]
    async fn spawn_with_retry_honours_abort_before_spawn() {
        let spec = CommandSpec::new("definitely-missing-agent-host-program");
        let abort = AbortHandle::new();
        abort.abort();
        let error = spawn_with_retry(&spec, SpawnOptions::default(), &[0], &abort, |_| {})
            .await
            .unwrap_err();
        assert!(matches!(error, SpawnRetryError::Aborted(_)));
    }

    #[tokio::test]
    async fn spawn_with_retry_starts_the_process() {
        let spec = shell("exit 0");
        let abort = AbortHandle::new();
        let agent = spawn_with_retry(&spec, SpawnOptions::default(), &[0], &abort, |_| {})
            .await
            .unwrap();
        let info = tokio::time::timeout(Duration::from_secs(10), agent.wait_exit())
            .await
            .unwrap();
        assert_eq!(info.code, Some(0));
    }

    #[tokio::test]
    async fn spec_env_and_cwd_are_applied() {
        let dir = tempfile::tempdir().unwrap();
        #[cfg(windows)]
        let spec = shell("echo %AGENT_HOST_TEST_VAR%& cd");
        #[cfg(unix)]
        let spec = shell("echo \"$AGENT_HOST_TEST_VAR\" && pwd");
        let spec = spec.env("AGENT_HOST_TEST_VAR", "from-spec");
        let options = SpawnOptions {
            env: vec![("AGENT_HOST_TEST_VAR".into(), "from-option".into())],
            cwd: Some(dir.path().to_path_buf()),
            ..SpawnOptions::default()
        };
        let mut agent = spawn(&spec, &options).unwrap();
        let mut stdout = agent.take_stdout().unwrap();
        let mut text = String::new();
        stdout.read_to_string(&mut text).await.unwrap();
        let info = tokio::time::timeout(Duration::from_secs(10), agent.wait_exit())
            .await
            .unwrap();
        assert_eq!(info.code, Some(0), "stdout: {text:?}");
        // 命令自带的变量覆盖调用方的。
        assert_eq!(text.lines().next(), Some("from-spec"));
        let expected = dir
            .path()
            .file_name()
            .unwrap()
            .to_string_lossy()
            .to_string();
        assert!(
            text.to_lowercase().contains(&expected.to_lowercase()),
            "{text:?}"
        );
    }
}
