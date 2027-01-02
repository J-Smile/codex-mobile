//! 像平台 shell 那样在 PATH 中查找可执行文件，但不启动 shell。
//!
//! 路径判断与拼接对模拟的平台生效，因此测试可以在任意系统上运行。

use std::collections::HashMap;
use std::path::Path;

/// 目标平台。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Platform {
    Windows,
    Unix,
}

impl Platform {
    /// 当前运行的系统。
    pub const fn current() -> Self {
        if cfg!(windows) {
            Platform::Windows
        } else {
            Platform::Unix
        }
    }

    const fn is_windows(self) -> bool {
        matches!(self, Platform::Windows)
    }
}

/// 环境变量表。Windows 上变量名不区分大小写。
pub type Env = HashMap<String, String>;

/// 读取环境变量；Windows 上名称不区分大小写。
pub fn get_env<'a>(env: &'a Env, name: &str, platform: Platform) -> Option<&'a str> {
    if !platform.is_windows() {
        return env.get(name).map(String::as_str);
    }
    if let Some(value) = env.get(name) {
        return Some(value);
    }
    let upper = name.to_uppercase();
    env.iter()
        .find(|(key, _)| key.to_uppercase() == upper)
        .map(|(_, value)| value.as_str())
}

/// 删除一个变量；Windows 上删除它的所有大小写变体，其他平台只删原名。
pub fn delete_env(env: &mut Env, name: &str, platform: Platform) {
    if !platform.is_windows() {
        env.remove(name);
        return;
    }
    let upper = name.to_uppercase();
    env.retain(|key, _| key.to_uppercase() != upper);
}

/// PATH 中非空的目录项，Windows 上去掉成对的双引号。
pub fn path_entries(env: &Env, platform: Platform) -> Vec<String> {
    let value = get_env(env, "PATH", platform).unwrap_or("");
    let separator = if platform.is_windows() { ';' } else { ':' };
    value
        .split(separator)
        .map(|entry| {
            if platform.is_windows() {
                entry
                    .strip_prefix('"')
                    .and_then(|rest| rest.strip_suffix('"'))
                    .unwrap_or(entry)
                    .to_owned()
            } else {
                entry.to_owned()
            }
        })
        .filter(|entry| !entry.is_empty())
        .collect()
}

const DEFAULT_PATHEXT: &str = ".COM;.EXE;.BAT;.CMD";

fn path_extensions(env: &Env) -> Vec<String> {
    let value = get_env(env, "PATHEXT", Platform::Windows)
        .filter(|value| !value.is_empty())
        .unwrap_or(DEFAULT_PATHEXT);
    value
        .split(';')
        .map(str::trim)
        .filter(|ext| ext.starts_with('.'))
        .map(str::to_owned)
        .collect()
}

const fn is_separator(c: char) -> bool {
    c == '/' || c == '\\'
}

/// 路径是否绝对。Windows 上认作 `C:\`、`C:/`、`\\server` 以及以单个分隔符开头的路径。
pub fn is_absolute(path: &str, platform: Platform) -> bool {
    if !platform.is_windows() {
        return path.starts_with('/');
    }
    let bytes = path.as_bytes();
    if bytes.first() == Some(&b'/') || bytes.first() == Some(&b'\\') {
        return true;
    }
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/')
}

/// 扩展名（含点），取最后一个路径分段中最后一个点之后的部分。
/// 分段开头的点不算，连续的点只保留最后一个之后的内容，与 Node 的 `path.extname` 一致。
pub fn extname(path: &str, platform: Platform) -> String {
    let base_start = if platform.is_windows() {
        path.rfind(['/', '\\']).map_or(0, |index| index + 1)
    } else {
        path.rfind('/').map_or(0, |index| index + 1)
    };
    let base = &path[base_start..];
    match base.rfind('.') {
        Some(index) if index > 0 => base[index..].to_owned(),
        _ => String::new(),
    }
}

/// 拼接目录和文件名。Windows 上把两种分隔符统一成反斜杠，目录末尾已有分隔符时不再重复添加；
/// 其他平台只认 `/`，反斜杠是普通字符。
pub fn join(dir: &str, name: &str, platform: Platform) -> String {
    if !platform.is_windows() {
        return if dir.ends_with('/') {
            format!("{dir}{name}")
        } else {
            format!("{dir}/{name}")
        };
    }
    let normalized = |text: &str| -> String {
        text.chars()
            .map(|c| if is_separator(c) { '\\' } else { c })
            .collect()
    };
    let dir = normalized(dir);
    let name = normalized(name);
    if dir.ends_with('\\') {
        format!("{dir}{name}")
    } else {
        format!("{dir}\\{name}")
    }
}

/// 在一个目录里为 `command` 尝试的文件名。
pub fn candidate_names(command: &str, env: &Env, platform: Platform) -> Vec<String> {
    if !platform.is_windows() {
        return vec![command.to_owned()];
    }
    let extensions = path_extensions(env);
    let ext = extname(command, platform).to_lowercase();
    let has_known_ext =
        !ext.is_empty() && extensions.iter().any(|known| known.to_lowercase() == ext);
    if has_known_ext {
        vec![command.to_owned()]
    } else {
        extensions
            .iter()
            .map(|known| format!("{command}{}", known.to_lowercase()))
            .collect()
    }
}

/// `command` 能解析到的全部文件，按 shell 尝试的顺序排列：每个 PATH 目录只取它最先运行的那个，
/// 重复列出的目录只出现一次。
pub fn find_commands<F>(
    command: &str,
    platform: Platform,
    env: &Env,
    is_executable: F,
) -> Vec<String>
where
    F: Fn(&str) -> bool,
{
    let names = candidate_names(command, env, platform);
    if is_absolute(command, platform) {
        return names
            .into_iter()
            .find(|name| is_executable(name))
            .into_iter()
            .collect();
    }
    if command.contains('/') || (platform.is_windows() && command.contains('\\')) {
        return Vec::new();
    }
    let mut seen = std::collections::HashSet::new();
    let mut found = Vec::new();
    for dir in path_entries(env, platform) {
        if !is_absolute(&dir, platform) {
            continue;
        }
        for name in &names {
            let file = join(&dir, name, platform);
            if !is_executable(&file) {
                continue;
            }
            let key = if platform.is_windows() {
                file.to_lowercase()
            } else {
                file.clone()
            };
            if seen.insert(key) {
                found.push(file);
            }
            break;
        }
    }
    found
}

/// `command` 解析到的第一个文件；当前目录从不搜索。
pub fn find_command<F>(
    command: &str,
    platform: Platform,
    env: &Env,
    is_executable: F,
) -> Option<String>
where
    F: Fn(&str) -> bool,
{
    find_commands(command, platform, env, is_executable)
        .into_iter()
        .next()
}

/// 普通文件且用户可执行；Windows 上由扩展名决定，所以任何普通文件都算。
pub fn is_executable_file(file: impl AsRef<Path>, platform: Platform) -> bool {
    let file = file.as_ref();
    match std::fs::metadata(file) {
        Ok(metadata) if metadata.is_file() => {}
        _ => return false,
    }
    if platform.is_windows() {
        return true;
    }
    #[cfg(unix)]
    {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        let Ok(path) = CString::new(file.as_os_str().as_bytes()) else {
            return false;
        };
        // SAFETY: `path` 是以 NUL 结尾的有效字符串，`access` 只读它。
        unsafe { libc::access(path.as_ptr(), libc::X_OK) == 0 }
    }
    #[cfg(not(unix))]
    {
        let _ = platform;
        false
    }
}

/// Node 启动这些文件时必须经过 shell；`.cmd` 与 `.bat` 在此列。
pub fn needs_shell(file: &str, platform: Platform) -> bool {
    if !platform.is_windows() {
        return false;
    }
    let ext = extname(file, platform).to_lowercase();
    ext == ".cmd" || ext == ".bat"
}

/// 读取当前进程的环境变量。
pub fn current_env() -> Env {
    std::env::vars().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_env(entries: &[(&str, &str)]) -> Env {
        entries
            .iter()
            .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
            .collect()
    }

    #[test]
    fn env_lookup_and_delete() {
        let mut windows = make_env(&[("Path", "C:\\Windows"), ("pathext", ".EXE")]);
        assert_eq!(
            get_env(&windows, "PATH", Platform::Windows),
            Some("C:\\Windows")
        );
        assert_eq!(
            get_env(&windows, "PATHEXT", Platform::Windows),
            Some(".EXE")
        );
        delete_env(&mut windows, "path", Platform::Windows);
        assert_eq!(windows.len(), 1);
        assert!(get_env(&windows, "PATH", Platform::Windows).is_none());
        delete_env(&mut windows, "pathext", Platform::Windows);
        assert!(windows.is_empty());

        let mut unix = make_env(&[("PATH", "/bin"), ("Path", "/other")]);
        assert_eq!(get_env(&unix, "PATH", Platform::Unix), Some("/bin"));
        assert_eq!(get_env(&unix, "Path", Platform::Unix), Some("/other"));
        delete_env(&mut unix, "PATH", Platform::Unix);
        assert_eq!(unix.len(), 1);
    }

    #[test]
    fn path_entries_split_and_strip_quotes() {
        let windows = make_env(&[("PATH", "\"C:\\Program Files\\x\";;C:\\bin;\"\"")]);
        assert_eq!(
            path_entries(&windows, Platform::Windows),
            vec!["C:\\Program Files\\x".to_owned(), "C:\\bin".to_owned(),]
        );
        let unix = make_env(&[("PATH", "/usr/bin::/bin:")]);
        assert_eq!(
            path_entries(&unix, Platform::Unix),
            vec!["/usr/bin", "/bin"]
        );
        assert!(path_entries(&Env::new(), Platform::Unix).is_empty());
    }

    #[test]
    fn candidate_names_use_pathext() {
        let windows = make_env(&[]);
        assert_eq!(
            candidate_names("codex", &windows, Platform::Windows),
            vec!["codex.com", "codex.exe", "codex.bat", "codex.cmd"]
        );
        let custom = make_env(&[("Pathext", ".EXE; .CMD ;.PS1;bad")]);
        assert_eq!(
            candidate_names("codex", &custom, Platform::Windows),
            vec!["codex.exe", "codex.cmd", "codex.ps1"]
        );
        assert_eq!(
            candidate_names("codex.EXE", &windows, Platform::Windows),
            vec!["codex.EXE"]
        );
        assert_eq!(
            candidate_names("codex.ps1", &windows, Platform::Windows),
            vec![
                "codex.ps1.com",
                "codex.ps1.exe",
                "codex.ps1.bat",
                "codex.ps1.cmd"
            ]
        );
        let with_ps1 = make_env(&[("Pathext", ".EXE;.PS1")]);
        assert_eq!(
            candidate_names("codex.ps1", &with_ps1, Platform::Windows),
            vec!["codex.ps1"]
        );
        assert_eq!(
            candidate_names("codex", &windows, Platform::Unix),
            vec!["codex"]
        );
    }

    #[test]
    fn absolute_and_extname_rules() {
        assert!(is_absolute("/usr/bin/codex", Platform::Unix));
        assert!(!is_absolute("bin/codex", Platform::Unix));
        assert!(is_absolute("C:\\tools\\codex.exe", Platform::Windows));
        assert!(is_absolute("c:/tools/codex", Platform::Windows));
        assert!(is_absolute(
            "\\\\server\\share\\codex.exe",
            Platform::Windows
        ));
        assert!(is_absolute("/usr/codex", Platform::Windows));
        assert!(!is_absolute("C:codex", Platform::Windows));
        assert!(!is_absolute("\\codex", Platform::Unix));

        assert_eq!(extname("C:\\dir.x\\codex.exe", Platform::Windows), ".exe");
        assert_eq!(extname("codex", Platform::Windows), "");
        assert_eq!(extname(".codex", Platform::Windows), "");
        assert_eq!(extname("a.b/codex.bat", Platform::Windows), ".bat");
        assert_eq!(extname("a.exe/codex", Platform::Windows), "");
        assert_eq!(extname("/a.b/codex", Platform::Unix), "");
        assert_eq!(extname("dir\\x.CMD", Platform::Windows), ".CMD");
    }

    #[test]
    fn join_uses_platform_separator() {
        assert_eq!(
            join("C:\\bin", "codex.exe", Platform::Windows),
            "C:\\bin\\codex.exe"
        );
        assert_eq!(
            join("C:\\bin\\", "codex.exe", Platform::Windows),
            "C:\\bin\\codex.exe"
        );
        assert_eq!(join("/usr/bin", "codex", Platform::Unix), "/usr/bin/codex");
        assert_eq!(join("/usr/bin/", "codex", Platform::Unix), "/usr/bin/codex");
    }

    #[test]
    fn windows_lookup_tries_each_extension_per_directory() {
        let env = make_env(&[("PATH", "C:\\a;C:\\B;relative;C:\\a\\;C:\\c")]);
        let existing = [
            "c:\\a\\codex.cmd",
            "c:\\b\\codex.exe",
            "c:\\c\\codex.exe",
            "c:\\c\\codex.bat",
        ];
        let found = find_commands("codex", Platform::Windows, &env, |file| {
            existing
                .iter()
                .any(|entry| entry.eq_ignore_ascii_case(file))
        });
        // `C:\a` 只取它最先命中的 .cmd；`C:\a\` 与 `C:\a` 视为同一目录，不重复列出；
        // `C:\c` 里 .exe 排在 .bat 前面，只取 .exe。
        assert_eq!(
            found,
            vec!["C:\\a\\codex.cmd", "C:\\B\\codex.exe", "C:\\c\\codex.exe"]
        );
        assert_eq!(
            find_command("codex", Platform::Windows, &env, |file| file
                == "C:\\B\\codex.exe")
            .as_deref(),
            Some("C:\\B\\codex.exe")
        );
    }

    #[test]
    fn duplicated_directories_are_listed_once_on_windows() {
        let env = make_env(&[("PATH", "C:\\bin;C:\\BIN;C:\\bin\\")]);
        let found = find_commands("tool", Platform::Windows, &env, |file| {
            file.starts_with("C:\\bin") && file.ends_with(".exe")
        });
        assert_eq!(found, vec!["C:\\bin\\tool.exe"]);
    }

    #[test]
    fn unix_lookup_uses_bare_name() {
        let env = make_env(&[("PATH", "/one:/two")]);
        let found = find_commands("codex", Platform::Unix, &env, |file| {
            file == "/one/codex" || file == "/two/codex"
        });
        assert_eq!(found, vec!["/one/codex", "/two/codex"]);
        // 大小写不同视为不同文件。
        let env = make_env(&[("PATH", "/one:/ONE")]);
        let found = find_commands("codex", Platform::Unix, &env, |file| {
            file.ends_with("/codex")
        });
        assert_eq!(found, vec!["/one/codex", "/ONE/codex"]);
    }

    #[test]
    fn absolute_commands_are_checked_directly() {
        let env = make_env(&[("PATH", "C:\\bin")]);
        let found = find_commands("D:\\tools\\codex", Platform::Windows, &env, |file| {
            file == "D:\\tools\\codex.exe"
        });
        assert_eq!(found, vec!["D:\\tools\\codex.exe"]);
        let found = find_commands("D:\\tools\\codex.exe", Platform::Windows, &env, |_| true);
        assert_eq!(found, vec!["D:\\tools\\codex.exe"]);
        assert!(find_commands("D:\\tools\\missing", Platform::Windows, &env, |_| false).is_empty());
        let found = find_commands("/opt/codex", Platform::Unix, &env, |file| {
            file == "/opt/codex"
        });
        assert_eq!(found, vec!["/opt/codex"]);
    }

    #[test]
    fn relative_paths_with_separators_and_relative_path_entries_are_ignored() {
        let env = make_env(&[("PATH", "bin;/usr/bin")]);
        assert!(find_commands("tools/codex", Platform::Unix, &env, |_| true).is_empty());
        assert!(find_commands("tools\\codex", Platform::Windows, &env, |_| true).is_empty());
        assert!(find_commands("tools/codex", Platform::Windows, &env, |_| true).is_empty());
        assert!(find_commands("codex", Platform::Unix, &env, |_| true).is_empty());
        let env = make_env(&[("PATH", "bin;rel\\dir;C:")]);
        assert!(find_commands("codex", Platform::Windows, &env, |_| true).is_empty());
        let env = make_env(&[("PATH", "bin;C:\\bin")]);
        assert_eq!(
            find_commands("codex", Platform::Windows, &env, |file| file
                == "C:\\bin\\codex.exe"),
            vec!["C:\\bin\\codex.exe"]
        );
        // 非 Windows 平台上带反斜杠的名字只是普通名字。
        let env = make_env(&[("PATH", "/usr/bin")]);
        let found = find_commands("dir\\codex", Platform::Unix, &env, |file| {
            file == "/usr/bin/dir\\codex"
        });
        assert_eq!(found, vec!["/usr/bin/dir\\codex"]);
    }

    #[test]
    fn needs_shell_only_for_windows_batch_files() {
        assert!(needs_shell("C:\\bin\\codex.cmd", Platform::Windows));
        assert!(needs_shell("C:\\bin\\codex.BAT", Platform::Windows));
        assert!(!needs_shell("C:\\bin\\codex.exe", Platform::Windows));
        assert!(!needs_shell("codex.cmd", Platform::Unix));
    }

    #[test]
    fn executable_check_on_real_files() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("tool");
        std::fs::write(&file, "x").unwrap();
        assert_eq!(
            is_executable_file(&file, Platform::current()),
            cfg!(windows)
        );
        assert!(!is_executable_file(dir.path(), Platform::current()));
        assert!(!is_executable_file(
            dir.path().join("missing"),
            Platform::current()
        ));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o644)).unwrap();
            assert!(!is_executable_file(&file, Platform::Unix));
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
            assert!(is_executable_file(&file, Platform::Unix));
        }
    }
}
