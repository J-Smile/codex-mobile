use crate::{BridgeError, Result};
use objc2::rc::Retained;
use objc2_app_kit::{NSRunningApplication, NSWorkspace, NSWorkspaceOpenConfiguration};
use objc2_foundation::{NSArray, NSDictionary, NSError, NSString, NSURL};
use std::{collections::BTreeMap, path::Path, sync::Mutex};

pub(super) async fn launch(
    command: &tokio::process::Command,
    background: bool,
) -> Result<Option<Retained<NSRunningApplication>>> {
    let command = command.as_std();
    let executable = Path::new(command.get_program());
    let Some(bundle) = executable
        .parent()
        .filter(|path| path.file_name().is_some_and(|name| name == "MacOS"))
        .and_then(Path::parent)
        .filter(|path| path.file_name().is_some_and(|name| name == "Contents"))
        .and_then(Path::parent)
        .filter(|path| path.extension().is_some_and(|extension| extension == "app"))
    else {
        return Ok(None);
    };
    let result = {
        let configuration = NSWorkspaceOpenConfiguration::configuration();
        configuration.setCreatesNewApplicationInstance(true);
        configuration.setAllowsRunningApplicationSubstitution(false);
        configuration.setAddsToRecentItems(false);
        configuration.setActivates(!background);
        let arguments: Vec<_> = command
            .get_args()
            .map(|value| NSString::from_str(&value.to_string_lossy()))
            .collect();
        configuration.setArguments(&NSArray::from_retained_slice(&arguments));
        let mut environment: BTreeMap<_, _> = std::env::vars_os().collect();
        for (key, value) in command.get_envs() {
            if let Some(value) = value {
                environment.insert(key.into(), value.into());
            } else {
                environment.remove(key);
            }
        }
        let environment: Vec<_> = environment
            .iter()
            .map(|(key, value)| {
                (
                    NSString::from_str(&key.to_string_lossy()),
                    NSString::from_str(&value.to_string_lossy()),
                )
            })
            .collect();
        configuration.setEnvironment(&NSDictionary::from_slices(
            &environment
                .iter()
                .map(|(key, _)| &**key)
                .collect::<Vec<_>>(),
            &environment
                .iter()
                .map(|(_, value)| &**value)
                .collect::<Vec<_>>(),
        ));
        let (sender, receiver) = tokio::sync::oneshot::channel();
        let sender = Mutex::new(Some(sender));
        let completion =
            block2::RcBlock::new(move |app: *mut NSRunningApplication, error: *mut NSError| {
                // AppKit 在回调期间持有返回对象；保留应用句柄供超时清理使用。
                let result = unsafe { Retained::retain(app) }.ok_or_else(|| {
                    let message = unsafe { error.as_ref() }
                        .map(|error| error.localizedDescription().to_string())
                        .unwrap_or_else(|| "系统未返回桌面程序。".into());
                    BridgeError::unavailable(message)
                });
                if let Some(sender) = sender.lock().unwrap().take() {
                    let _ = sender.send(result);
                }
            });
        // 让 LaunchServices 启动独立应用，避免继承旧入口的进程归属而留下第二个 Dock 图标。
        NSWorkspace::sharedWorkspace().openApplicationAtURL_configuration_completionHandler(
            &NSURL::fileURLWithPath(&NSString::from_str(&bundle.to_string_lossy())),
            &configuration,
            Some(&completion),
        );
        receiver
    };
    result
        .await
        .map_err(|_| BridgeError::unavailable("系统应用启动回调中断。"))?
        .map(Some)
}
