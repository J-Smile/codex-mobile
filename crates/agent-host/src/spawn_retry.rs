//! 启动进程时遇到文件忙（EBUSY / ETXTBSY）的短暂错误，稍等后重试。

use std::fmt;
use std::future::Future;
use std::io;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::Notify;

/// 默认的重试等待时间，共五次。
pub const DEFAULT_SPAWN_BUSY_RETRY_DELAYS_MS: [u64; 5] = [50, 100, 200, 400, 800];

/// 中止错误使用的错误码。
pub const ABORT_CODE: &str = "ABORT_ERR";

/// 重试因中止信号而停止。
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("Process start aborted")]
pub struct SpawnRetryAborted;

impl SpawnRetryAborted {
    /// 错误码。
    pub const fn code(&self) -> &'static str {
        ABORT_CODE
    }
}

/// 可以跨任务触发的中止信号。
#[derive(Debug, Clone, Default)]
pub struct AbortHandle {
    aborted: Arc<AtomicBool>,
    notify: Arc<Notify>,
}

impl AbortHandle {
    pub fn new() -> Self {
        Self::default()
    }

    /// 触发中止；之后等待中的睡眠会立刻醒来。
    pub fn abort(&self) {
        self.aborted.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    pub fn is_aborted(&self) -> bool {
        self.aborted.load(Ordering::SeqCst)
    }

    /// 等到信号被触发；已经触发时立刻完成。
    pub async fn cancelled(&self) {
        if self.is_aborted() {
            return;
        }
        let notified = self.notify.notified();
        tokio::pin!(notified);
        // 先登记再复查，避免检查与登记之间触发而丢失通知。
        notified.as_mut().enable();
        if self.is_aborted() {
            return;
        }
        notified.await;
    }
}

/// 等待指定毫秒；期间被中止时返回 `false`。
pub async fn sleep_with_abort(ms: u64, abort: &AbortHandle) -> bool {
    if abort.is_aborted() {
        return false;
    }
    if ms == 0 {
        return !abort.is_aborted();
    }
    tokio::select! {
        biased;
        _ = abort.cancelled() => false,
        _ = tokio::time::sleep(Duration::from_millis(ms)) => !abort.is_aborted(),
    }
}

/// 错误链上显式系统错误码的三种情况。
enum ExplicitCode {
    /// 显式的文件忙错误码。
    Busy(&'static str),
    /// 有显式错误码，但不是文件忙。
    NotBusy,
    /// 整条错误链上都没有系统错误码。
    NoCode,
}

/// 检查错误及其 source 链上显式给出的系统错误码（不看消息）。
fn explicit_code(error: &io::Error) -> ExplicitCode {
    #[cfg(unix)]
    {
        match error.raw_os_error() {
            Some(libc::EBUSY) => return ExplicitCode::Busy("EBUSY"),
            Some(libc::ETXTBSY) => return ExplicitCode::Busy("ETXTBSY"),
            Some(_) => return ExplicitCode::NotBusy,
            None => {}
        }
    }
    #[cfg(windows)]
    {
        // ERROR_SHARING_VIOLATION 与 ERROR_ACCESS_DENIED 不是可重试的文件忙错误；
        // ERROR_BUSY (32) 才是。
        match error.raw_os_error() {
            Some(32) => return ExplicitCode::Busy("EBUSY"),
            Some(_) => return ExplicitCode::NotBusy,
            None => {}
        }
    }
    // 没有系统错误码时，看内部错误链：Tokio / 标准库包装的 io 错误可能挂在 source 上。
    let mut source: Option<&(dyn std::error::Error + 'static)> = std::error::Error::source(error);
    for _ in 0..3 {
        let Some(current) = source else {
            break;
        };
        if let Some(inner) = current.downcast_ref::<io::Error>() {
            match explicit_code(inner) {
                ExplicitCode::NoCode => {}
                other => return other,
            }
        }
        source = current.source();
    }
    ExplicitCode::NoCode
}

/// 从错误消息里识别启动时的文件忙错误。
fn message_error_code(message: &str) -> Option<&'static str> {
    let lower = message.to_lowercase();
    if !lower.contains("spawn") {
        return None;
    }
    if lower.contains("ebusy") {
        Some("EBUSY")
    } else if lower.contains("etxtbsy") {
        Some("ETXTBSY")
    } else {
        None
    }
}

/// 错误是否为可重试的文件忙错误；是则返回它的错误码。
///
/// 显式的系统错误码优先：它不是忙错误时不再按消息匹配。
pub fn transient_spawn_busy_code(error: &io::Error) -> Option<&'static str> {
    match explicit_code(error) {
        ExplicitCode::Busy(code) => return Some(code),
        ExplicitCode::NotBusy => return None,
        ExplicitCode::NoCode => {}
    }
    let message = error.to_string();
    let from_message = message_error_code(&message);
    if from_message.is_some() {
        return from_message;
    }
    let mut source: Option<&(dyn std::error::Error + 'static)> = std::error::Error::source(error);
    for _ in 0..3 {
        let Some(current) = source else {
            break;
        };
        if let Some(code) = message_error_code(&current.to_string()) {
            return Some(code);
        }
        source = current.source();
    }
    None
}

/// 只有错误码和消息时（例如从另一进程传回的失败描述）判断是否可重试。
pub fn transient_spawn_busy_failure_code(
    error_code: Option<&str>,
    message: Option<&str>,
) -> Option<&'static str> {
    if let Some(code) = error_code {
        return match code {
            "EBUSY" => Some("EBUSY"),
            "ETXTBSY" => Some("ETXTBSY"),
            _ => None,
        };
    }
    message.and_then(message_error_code)
}

/// 一次重试前发出的通知。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RetryNotice {
    /// 触发重试的错误码。
    pub code: &'static str,
    /// 第几次重试，从一开始。
    pub attempt: usize,
    /// 最多重试几次。
    pub max_attempts: usize,
    /// 本次等待的毫秒数。
    pub delay_ms: u64,
}

impl RetryNotice {
    /// 便于记录的描述。
    pub fn message(&self) -> String {
        format!(
            "{} (attempt {}/{}, retrying in {}ms)",
            self.code, self.attempt, self.max_attempts, self.delay_ms
        )
    }
}

impl fmt::Display for RetryNotice {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message())
    }
}

/// 反复调用 `operation`，直到成功、遇到不可重试的错误、被中止，或等待次数用尽。
///
/// 等待次数用尽时返回最后一次的错误原文。
pub async fn retry_transient_spawn_busy<T, F, Fut, N>(
    mut operation: F,
    delays_ms: &[u64],
    abort: &AbortHandle,
    mut on_retry: N,
) -> Result<T, SpawnRetryError>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = io::Result<T>>,
    N: FnMut(&RetryNotice),
{
    let max_attempts = delays_ms.len();
    let mut attempt = 0usize;
    loop {
        if abort.is_aborted() {
            return Err(SpawnRetryError::Aborted(SpawnRetryAborted));
        }
        match operation().await {
            Ok(value) => return Ok(value),
            Err(error) => {
                let Some(code) = transient_spawn_busy_code(&error) else {
                    return Err(SpawnRetryError::Spawn(error));
                };
                if attempt >= max_attempts {
                    return Err(SpawnRetryError::Spawn(error));
                }
                if abort.is_aborted() {
                    return Err(SpawnRetryError::Aborted(SpawnRetryAborted));
                }
                let delay_ms = delays_ms[attempt];
                attempt += 1;
                on_retry(&RetryNotice {
                    code,
                    attempt,
                    max_attempts,
                    delay_ms,
                });
                if !sleep_with_abort(delay_ms, abort).await {
                    return Err(SpawnRetryError::Aborted(SpawnRetryAborted));
                }
            }
        }
    }
}

/// 重试流程的失败原因。
#[derive(Debug, thiserror::Error)]
pub enum SpawnRetryError {
    #[error(transparent)]
    Aborted(#[from] SpawnRetryAborted),
    #[error(transparent)]
    Spawn(#[from] io::Error),
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::AtomicUsize;
    use std::sync::Mutex;

    use super::*;

    fn busy() -> io::Error {
        // 没有系统错误码、只有消息，按消息匹配。
        io::Error::other("spawn helper EBUSY")
    }

    #[test]
    fn default_delays() {
        assert_eq!(DEFAULT_SPAWN_BUSY_RETRY_DELAYS_MS, [50, 100, 200, 400, 800]);
    }

    #[test]
    fn busy_codes_from_raw_os_errors() {
        #[cfg(unix)]
        {
            let ebusy = io::Error::from_raw_os_error(libc::EBUSY);
            assert_eq!(transient_spawn_busy_code(&ebusy), Some("EBUSY"));
            let etxt = io::Error::from_raw_os_error(libc::ETXTBSY);
            assert_eq!(transient_spawn_busy_code(&etxt), Some("ETXTBSY"));
            let other = io::Error::from_raw_os_error(libc::ENOENT);
            assert_eq!(transient_spawn_busy_code(&other), None);
        }
        #[cfg(windows)]
        {
            assert_eq!(
                transient_spawn_busy_code(&io::Error::from_raw_os_error(32)),
                Some("EBUSY")
            );
            assert_eq!(
                transient_spawn_busy_code(&io::Error::from_raw_os_error(2)),
                None
            );
        }
    }

    #[test]
    fn explicit_code_never_falls_back_to_message() {
        // 仅有消息时按消息判断，错误链中的明确系统码优先。
        let error = io::Error::other("spawn EBUSY");
        assert_eq!(transient_spawn_busy_code(&error), Some("EBUSY"));

        #[cfg(unix)]
        {
            #[derive(Debug, thiserror::Error)]
            #[error("spawn EBUSY")]
            struct SpawnFailure(#[source] io::Error);
            let custom = io::Error::other(SpawnFailure(io::Error::from_raw_os_error(libc::ENOENT)));
            assert_eq!(transient_spawn_busy_code(&custom), None);
        }
    }

    #[test]
    fn message_matching_rules() {
        assert_eq!(message_error_code("spawn codex ETXTBSY"), Some("ETXTBSY"));
        assert_eq!(message_error_code("Failed to spawn EBUSY"), Some("EBUSY"));
        assert_eq!(message_error_code("EBUSY while reading"), None);
        assert_eq!(message_error_code("spawn codex ENOENT"), None);
        assert_eq!(
            transient_spawn_busy_failure_code(Some("EBUSY"), None),
            Some("EBUSY")
        );
        assert_eq!(
            transient_spawn_busy_failure_code(Some("ETXTBSY"), Some("x")),
            Some("ETXTBSY")
        );
        assert_eq!(
            transient_spawn_busy_failure_code(Some("ENOENT"), Some("spawn EBUSY")),
            None
        );
        assert_eq!(
            transient_spawn_busy_failure_code(None, Some("spawn EBUSY")),
            Some("EBUSY")
        );
        assert_eq!(transient_spawn_busy_failure_code(None, None), None);
    }

    #[test]
    fn notice_text() {
        let notice = RetryNotice {
            code: "EBUSY",
            attempt: 2,
            max_attempts: 5,
            delay_ms: 100,
        };
        assert_eq!(notice.message(), "EBUSY (attempt 2/5, retrying in 100ms)");
        assert_eq!(notice.to_string(), notice.message());
    }

    #[test]
    fn spawn_retry_aborted_error_text() {
        let aborted = SpawnRetryAborted;
        assert_eq!(aborted.code(), "ABORT_ERR");
        assert_eq!(aborted.to_string(), "Process start aborted");
    }

    #[tokio::test]
    async fn retries_until_success() {
        let calls = AtomicUsize::new(0);
        let notices = Mutex::new(Vec::new());
        let abort = AbortHandle::new();
        let result: Result<&str, SpawnRetryError> = retry_transient_spawn_busy(
            || {
                let call = calls.fetch_add(1, Ordering::SeqCst);
                async move {
                    if call < 2 {
                        Err(busy())
                    } else {
                        Ok("started")
                    }
                }
            },
            &[0, 0, 0],
            &abort,
            |notice| notices.lock().unwrap().push(notice.clone()),
        )
        .await;
        assert_eq!(result.unwrap(), "started");
        assert_eq!(calls.load(Ordering::SeqCst), 3);
        let notices = notices.into_inner().unwrap();
        assert_eq!(notices.len(), 2);
        assert_eq!(notices[0].attempt, 1);
        assert_eq!(notices[1].attempt, 2);
        assert_eq!(notices[0].max_attempts, 3);
        assert_eq!(notices[0].code, "EBUSY");
    }

    #[tokio::test]
    async fn exhaustion_returns_the_original_error() {
        let calls = AtomicUsize::new(0);
        let abort = AbortHandle::new();
        let error = retry_transient_spawn_busy::<(), _, _, _>(
            || {
                calls.fetch_add(1, Ordering::SeqCst);
                async { Err(busy()) }
            },
            &[0, 0],
            &abort,
            |_| {},
        )
        .await
        .unwrap_err();
        match error {
            SpawnRetryError::Spawn(error) => assert_eq!(error.to_string(), "spawn helper EBUSY"),
            other => panic!("unexpected {other:?}"),
        }
        // 一次初试加两次重试。
        assert_eq!(calls.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn non_busy_errors_are_returned_immediately() {
        let calls = AtomicUsize::new(0);
        let abort = AbortHandle::new();
        let error = retry_transient_spawn_busy::<(), _, _, _>(
            || {
                calls.fetch_add(1, Ordering::SeqCst);
                async {
                    Err(io::Error::new(
                        io::ErrorKind::NotFound,
                        "spawn codex ENOENT",
                    ))
                }
            },
            &[0, 0],
            &abort,
            |_| panic!("must not retry"),
        )
        .await
        .unwrap_err();
        assert!(matches!(error, SpawnRetryError::Spawn(_)));
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn abort_before_start() {
        let abort = AbortHandle::new();
        abort.abort();
        assert!(abort.is_aborted());
        abort.cancelled().await;
        let error = retry_transient_spawn_busy::<(), _, _, _>(
            || async { panic!("must not run") },
            &[0],
            &abort,
            |_| panic!("must not notify"),
        )
        .await
        .unwrap_err();
        assert!(matches!(error, SpawnRetryError::Aborted(SpawnRetryAborted)));
    }

    #[tokio::test]
    async fn abort_during_sleep_stops_the_wait() {
        let abort = AbortHandle::new();
        let waiter = abort.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(20)).await;
            waiter.abort();
        });
        let started = std::time::Instant::now();
        let result = retry_transient_spawn_busy::<(), _, _, _>(
            || async { Err(busy()) },
            &[10_000, 10_000],
            &abort,
            |_| {},
        )
        .await;
        assert!(matches!(result, Err(SpawnRetryError::Aborted(_))));
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[tokio::test]
    async fn sleep_with_abort_reports_state() {
        let abort = AbortHandle::new();
        assert!(sleep_with_abort(0, &abort).await);
        assert!(sleep_with_abort(1, &abort).await);
        abort.abort();
        assert!(!sleep_with_abort(0, &abort).await);
        assert!(!sleep_with_abort(1000, &abort).await);
    }

    #[tokio::test]
    async fn cancelled_resolves_for_a_handle_already_aborted() {
        let abort = AbortHandle::new();
        abort.abort();
        tokio::time::timeout(Duration::from_millis(100), abort.cancelled())
            .await
            .expect("already aborted resolves at once");
    }
}
