use std::path::PathBuf;
use tokio::sync::watch;

/// 监听已通过原生桌面校验的聊天文件，只通知读取方重新取快照。
pub(crate) struct RolloutWatch {
    path: PathBuf,
    changes: watch::Receiver<bool>,
    #[cfg(not(target_os = "macos"))]
    _watcher: notify::RecommendedWatcher,
}

impl RolloutWatch {
    #[cfg(target_os = "macos")]
    pub(crate) fn open(path: PathBuf) -> Option<Self> {
        if !path.is_file() {
            return None;
        }
        let changes = watch_macos_files(path.parent()?, vec![path.clone()])?;
        Some(Self { path, changes })
    }

    #[cfg(not(target_os = "macos"))]
    pub(crate) fn open(path: PathBuf) -> Option<Self> {
        use notify::{EventKind, RecursiveMode, Watcher};

        if !path.is_file() {
            return None;
        }
        let file_name = path.file_name()?.to_owned();
        let (updates, changes) = watch::channel(true);
        let mut watcher =
            notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
                if let Ok(event) = &event {
                    if !event.need_rescan()
                        && (matches!(event.kind, EventKind::Access(_))
                            || !event
                                .paths
                                .iter()
                                .any(|path| path.file_name() == Some(&file_name)))
                    {
                        return;
                    }
                }
                updates.send_modify(|valid| *valid &= event.is_ok());
            })
            .ok()?;
        watcher
            .watch(path.parent()?, RecursiveMode::NonRecursive)
            .ok()?;
        Some(Self {
            path,
            changes,
            _watcher: watcher,
        })
    }

    pub(crate) fn file_exists(&self) -> bool {
        self.path.is_file()
    }

    pub(crate) async fn changed(&mut self) -> bool {
        self.changes.changed().await.is_ok() && *self.changes.borrow_and_update()
    }
}

/// 目录只监听官方索引及项目设置；文件通知只触发只读核对。
pub(crate) struct CatalogWatch {
    changes: watch::Receiver<bool>,
    #[cfg(not(target_os = "macos"))]
    _watcher: notify::RecommendedWatcher,
}

impl CatalogWatch {
    #[cfg(target_os = "macos")]
    pub(crate) fn open(home: &std::path::Path) -> Option<Self> {
        let files = [
            "state_5.sqlite",
            "state_5.sqlite-wal",
            ".codex-global-state.sqlite",
            ".codex-global-state.sqlite-wal",
            ".codex-global-state.json",
        ]
        .iter()
        .map(|name| home.join(name))
        .collect();
        Some(Self {
            changes: watch_macos_files(home, files)?,
        })
    }

    #[cfg(not(target_os = "macos"))]
    pub(crate) fn open(home: &std::path::Path) -> Option<Self> {
        use notify::{EventKind, RecursiveMode, Watcher};
        let (updates, changes) = watch::channel(true);
        let mut watcher =
            notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
                if let Ok(event) = &event {
                    if !event.need_rescan()
                        && (matches!(event.kind, EventKind::Access(_))
                            || !event.paths.iter().any(|path| {
                                let name = path
                                    .file_name()
                                    .and_then(|name| name.to_str())
                                    .unwrap_or("");
                                ["state_5.sqlite", ".codex-global-state.sqlite"].iter().any(
                                    |source| name == *source || name == format!("{source}-wal"),
                                ) || name == ".codex-global-state.json"
                            }))
                    {
                        return;
                    }
                }
                updates.send_modify(|valid| *valid &= event.is_ok());
            })
            .ok()?;
        watcher.watch(home, RecursiveMode::NonRecursive).ok()?;
        Some(Self {
            changes,
            _watcher: watcher,
        })
    }

    pub(crate) async fn changed(&mut self) -> bool {
        self.changes.changed().await.is_ok() && *self.changes.borrow_and_update()
    }
}

// macOS 的目录 vnode 不报告已有文件写入，FSEvents 对保持打开的 WAL 又可能延后。
// 因此直接监听指定文件；父目录只用于发现这些文件的创建和替换，不遍历聊天目录。
#[cfg(target_os = "macos")]
fn watch_macos_files(
    directory: &std::path::Path,
    paths: Vec<PathBuf>,
) -> Option<watch::Receiver<bool>> {
    use std::{
        fs::File,
        io,
        os::{
            fd::{AsRawFd, FromRawFd, OwnedFd},
            unix::fs::MetadataExt,
        },
    };

    fn open(path: &std::path::Path) -> io::Result<Option<File>> {
        match File::open(path) {
            Ok(file) => Ok(Some(file)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error),
        }
    }
    fn register(queue: &OwnedFd, file: &File) -> io::Result<()> {
        let event = libc::kevent {
            ident: file.as_raw_fd() as usize,
            filter: libc::EVFILT_VNODE,
            flags: libc::EV_ADD | libc::EV_CLEAR,
            fflags: libc::NOTE_WRITE | libc::NOTE_EXTEND | libc::NOTE_DELETE | libc::NOTE_RENAME,
            data: 0,
            udata: std::ptr::null_mut(),
        };
        // 描述符由 OwnedFd/File 管理；注册只借用它们，不转移所有权。
        if unsafe {
            libc::kevent(
                queue.as_raw_fd(),
                &event,
                1,
                std::ptr::null_mut(),
                0,
                std::ptr::null(),
            )
        } < 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    let descriptor = unsafe { libc::kqueue() };
    if descriptor < 0 {
        return None;
    }
    let queue = unsafe { OwnedFd::from_raw_fd(descriptor) };
    let parent = File::open(directory).ok()?;
    register(&queue, &parent).ok()?;
    let mut files = Vec::with_capacity(paths.len());
    for path in &paths {
        let file = open(path).ok()?;
        if let Some(file) = &file {
            register(&queue, file).ok()?;
        }
        files.push(file);
    }
    let (updates, changes) = watch::channel(true);
    std::thread::Builder::new()
        .name("codex-file-events".into())
        .spawn(move || {
            let _parent = parent;
            // 超时仅检查订阅是否已释放；空闲时不扫描文件或读取数据库。
            let timeout = libc::timespec {
                tv_sec: 0,
                tv_nsec: 250_000_000,
            };
            while !updates.is_closed() {
                let mut events: [libc::kevent; 16] = unsafe { std::mem::zeroed() };
                let count = unsafe {
                    libc::kevent(
                        queue.as_raw_fd(),
                        std::ptr::null(),
                        0,
                        events.as_mut_ptr(),
                        events.len() as i32,
                        &timeout,
                    )
                };
                if count < 0 {
                    if io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {
                        continue;
                    }
                    updates.send_replace(false);
                    break;
                }
                if count == 0 {
                    continue;
                }
                if events[..count as usize]
                    .iter()
                    .any(|event| event.flags & libc::EV_ERROR != 0)
                {
                    updates.send_replace(false);
                    break;
                }
                let mut changed = events[..count as usize].iter().any(|event| {
                    files
                        .iter()
                        .flatten()
                        .any(|file| file.as_raw_fd() as usize == event.ident)
                });
                for (path, file) in paths.iter().zip(&mut files) {
                    let identity = |metadata: std::fs::Metadata| (metadata.dev(), metadata.ino());
                    let previous = file
                        .as_ref()
                        .and_then(|file| file.metadata().ok())
                        .map(identity);
                    let current = path.metadata().ok().map(identity);
                    if previous == current {
                        continue;
                    }
                    // 关闭旧文件同时移除它的内核监听，再监听相同路径的新文件。
                    *file = None;
                    let replacement = open(path).and_then(|next| {
                        if let Some(next) = &next {
                            register(&queue, next)?;
                        }
                        Ok(next)
                    });
                    match replacement {
                        Ok(next) => *file = next,
                        Err(_) => {
                            updates.send_replace(false);
                            return;
                        }
                    }
                    changed = true;
                }
                if changed {
                    updates.send_modify(|_| {});
                }
            }
        })
        .ok()?;
    Some(changes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, time::Duration};
    use tokio::time::timeout;

    #[tokio::test]
    async fn catalog_watches_new_wal_and_replaced_settings() {
        let directory = tempfile::tempdir().unwrap();
        let settings = directory.path().join(".codex-global-state.json");
        fs::write(&settings, "{}").unwrap();
        let mut subscription = CatalogWatch::open(directory.path()).unwrap();
        let wal = directory.path().join("state_5.sqlite-wal");
        fs::write(&wal, "first commit").unwrap();
        assert!(timeout(Duration::from_secs(2), subscription.changed())
            .await
            .unwrap());
        fs::write(&wal, "next commit").unwrap();
        assert!(timeout(Duration::from_secs(2), subscription.changed())
            .await
            .unwrap());

        let replacement = directory.path().join("settings.tmp");
        fs::write(&replacement, "{\"projects\":[]}").unwrap();
        fs::rename(replacement, &settings).unwrap();
        assert!(timeout(Duration::from_secs(2), subscription.changed())
            .await
            .unwrap());
        fs::write(settings, "{\"projects\":[\"updated\"]}").unwrap();
        assert!(timeout(Duration::from_secs(2), subscription.changed())
            .await
            .unwrap());
    }

    #[tokio::test]
    async fn wakes_for_the_selected_rollout_only() {
        let directory = tempfile::tempdir().unwrap();
        let selected = directory.path().join("selected.jsonl");
        let unrelated = directory.path().join("unrelated.jsonl");
        assert!(RolloutWatch::open(selected.clone()).is_none());

        fs::write(&selected, b"first turn\n").unwrap();
        let mut subscription = RolloutWatch::open(selected.clone()).unwrap();
        fs::write(unrelated, b"different chat\n").unwrap();
        assert!(timeout(Duration::from_millis(200), subscription.changed())
            .await
            .is_err());

        fs::write(&selected, b"first turn\nassistant reply\n").unwrap();
        assert!(timeout(Duration::from_secs(2), subscription.changed())
            .await
            .unwrap());
    }
}
