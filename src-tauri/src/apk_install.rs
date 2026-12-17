//! Android 安装包调起插件
//!
//! 桌面端更新是直接替换 exe；Android 上必须把下载好的 APK 交给系统安装器。
//! 通用 opener 插件把私有目录路径当 file:// 用 ACTION_VIEW 打开，既没有
//! FileProvider 的 content:// 授权，也没设 APK 的 MIME 类型，系统安装器不认，
//! 用户只能自己去文件夹里手动安装。这里注册一个专用 Kotlin 插件来正确调起。

use tauri::{Manager, Runtime, plugin::{Builder as PluginBuilder, TauriPlugin}};

#[cfg(target_os = "android")]
const PLUGIN_IDENTIFIER: &str = "com.inknote.app";

/// 由插件 setup 注入应用状态，供命令调用
pub struct ApkInstall<R: Runtime> {
    #[cfg(target_os = "android")]
    handle: tauri::plugin::PluginHandle<R>,
    // 用 fn() -> R 而非 R，避免把 Send+Sync 约束传给 R（官方插件同款写法）
    #[cfg(not(target_os = "android"))]
    _marker: std::marker::PhantomData<fn() -> R>,
}

pub trait ApkInstallExt<R: Runtime> {
    fn apk_install(&self) -> &ApkInstall<R>;
}

impl<R: Runtime, T: Manager<R>> ApkInstallExt<R> for T {
    fn apk_install(&self) -> &ApkInstall<R> {
        self.state::<ApkInstall<R>>().inner()
    }
}

impl<R: Runtime> ApkInstall<R> {
    pub fn install(&self, path: &str) -> Result<(), String> {
        #[cfg(target_os = "android")]
        {
            self.handle
                .run_mobile_plugin::<()>("install", serde_json::json!({ "path": path }))
                .map_err(|e| format!("调起安装失败: {e}"))
        }
        #[cfg(not(target_os = "android"))]
        {
            let _ = path;
            Err("仅 Android 支持系统安装器".into())
        }
    }
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    PluginBuilder::new("apk_install")
        .setup(|app, api| {
            #[cfg(target_os = "android")]
            let state = ApkInstall {
                handle: api.register_android_plugin(PLUGIN_IDENTIFIER, "InstallPlugin")?,
            };
            #[cfg(not(target_os = "android"))]
            let state: ApkInstall<R> = ApkInstall { _marker: std::marker::PhantomData };
            app.manage(state);
            Ok(())
        })
        .build()
}
