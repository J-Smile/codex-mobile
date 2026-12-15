use super::{read_candidate, read_json_optional, release_name, Candidate, WINDOWS_EXECUTABLE};
use crate::{paths::normalized, BridgeError, Result};
use std::{
    fs, io,
    path::{Path, PathBuf},
    time::Duration,
};

fn version_root(data: &Path, version: &str) -> PathBuf {
    data.join("updates/native").join(release_name(version))
}

pub fn resource_root(data: &Path, executable_root: &Path) -> Result<PathBuf> {
    let version = env!("CARGO_PKG_VERSION");
    let local = read_json_optional(&executable_root.join("release.json"))?;
    if local.is_some_and(|release| release["version"] == version) {
        return Ok(executable_root.into());
    }
    // 固定路径只替换桌面程序。手机网页和子进程使用各版本自己的资源目录。
    Ok(read_candidate(&version_root(data, version), version)?.root)
}

pub(super) fn archive_current(data: &Path, mut current: Candidate) -> Result<Candidate> {
    let root = version_root(data, &current.version);
    if !root.exists() {
        let staging = root.with_file_name(format!(".archive-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&staging)?;
        let result = (|| -> Result<()> {
            fs::copy(&current.executable, staging.join(WINDOWS_EXECUTABLE))?;
            fs::copy(
                current.root.join("release.json"),
                staging.join("release.json"),
            )?;
            for directory in ["bin", "mobile"] {
                let source = current.root.join(directory);
                for item in walkdir::WalkDir::new(&source) {
                    let item = item.map_err(|error| BridgeError::unavailable(error.to_string()))?;
                    let target = staging
                        .join(directory)
                        .join(item.path().strip_prefix(&source).unwrap());
                    if item.file_type().is_dir() {
                        fs::create_dir_all(target)?;
                    } else {
                        fs::copy(item.path(), target)?;
                    }
                }
            }
            read_candidate(&staging, &current.version)?;
            fs::rename(&staging, &root)?;
            Ok(())
        })();
        if result.is_err() {
            let _ = fs::remove_dir_all(&staging);
        }
        result?;
    }
    let archive = read_candidate(&root, &current.version)?;
    // 从旧更新器迁入时，正在监听的路径可能正好位于版本目录里。
    let original = root.join("Codex Mobile.original.exe");
    if normalized(&archive.executable) == normalized(&current.executable) && !original.is_file() {
        replace_executable(&current.executable, &original)?;
    }
    let original = if original.is_file() {
        original
    } else {
        archive.executable
    };
    current.root = archive.root;
    current.archive_executable = Some(original);
    Ok(current)
}

pub(super) fn with_listener(candidate: Candidate, current: &Candidate) -> Candidate {
    if current.archive_executable.is_none() {
        return candidate;
    }
    let source = candidate.archive_executable.unwrap_or(candidate.executable);
    Candidate {
        executable: current.executable.clone(),
        archive_executable: Some(source),
        ..candidate
    }
}

pub(super) fn as_archive(mut candidate: Candidate) -> Candidate {
    if let Some(source) = candidate.archive_executable.take() {
        candidate.executable = source;
    }
    candidate
}

pub(super) fn activate(candidate: &Candidate) -> Result<()> {
    if let Some(source) = &candidate.archive_executable {
        replace_executable(source, &candidate.executable)?;
    }
    Ok(())
}

// 旧窗口退出后，Windows 可能仍短暂占用映像。只重试文件操作，不重复启动程序。
pub(super) fn retry_file_operation<T>(
    mut operation: impl FnMut() -> io::Result<T>,
) -> io::Result<T> {
    for delay in [100, 200, 400, 800, 1000, 1500] {
        match operation() {
            Err(error) if matches!(error.raw_os_error(), Some(5 | 32 | 33)) => {
                std::thread::sleep(Duration::from_millis(delay));
            }
            result => return result,
        }
    }
    operation()
}

fn replace_executable(source: &Path, destination: &Path) -> Result<()> {
    let staged = destination.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    let result = retry_file_operation(|| fs::copy(source, &staged))
        .map_err(|error| BridgeError::unavailable(format!("复制桌面程序失败：{error}")))
        .and_then(|_| {
            retry_file_operation(|| fs::rename(&staged, destination))
                .map_err(|error| BridgeError::unavailable(format!("替换桌面程序失败：{error}")))
        });
    if result.is_err() {
        let _ = fs::remove_file(staged);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::windows::fs::OpenOptionsExt;

    #[test]
    fn replacement_waits_for_a_temporary_windows_file_lock() {
        let directory = tempfile::tempdir().unwrap();
        let old = directory.path().join("installed.exe");
        let new = directory.path().join("candidate.exe");
        fs::write(&old, b"old").unwrap();
        fs::write(&new, b"new").unwrap();
        let lock = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&old)
            .unwrap();
        assert!(fs::rename(&new, &old).is_err());
        let release = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(200));
            drop(lock);
        });
        replace_executable(&new, &old).unwrap();
        release.join().unwrap();
        assert_eq!(fs::read(&old).unwrap(), b"new");
        assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 2);
    }

    #[test]
    fn replacement_preserves_original_and_cleans_up_on_failure() {
        let directory = tempfile::tempdir().unwrap();
        let old = directory.path().join("installed.exe");
        fs::write(&old, b"old").unwrap();
        let error = replace_executable(&directory.path().join("missing"), &old).unwrap_err();
        assert!(error.message.contains("复制桌面程序失败"));
        assert_eq!(fs::read(&old).unwrap(), b"old");
        assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 1);
    }
}
