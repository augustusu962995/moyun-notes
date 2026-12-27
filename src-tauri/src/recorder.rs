//! Android 原生录音插件桥接（MediaRecorder → m4a）。
//!
//! 手机端「录音 · AI 纪要」必须稳定拿到麦克风并持续写文件：
//! WebView 的 getUserMedia/MediaRecorder 在部分机型上会被系统策略拦截或切后台断流，
//! 所以 Android 走 Kotlin `RecorderPlugin`（MediaRecorder + AAC/MP4），
//! 桌面端仍由前端浏览器 MediaRecorder 兜底（本插件在桌面返回「仅 Android」错误）。

use serde_json::Value;
use tauri::{Manager, Runtime, plugin::{Builder as PluginBuilder, TauriPlugin}};

#[cfg(target_os = "android")]
const PLUGIN_IDENTIFIER: &str = "com.inknote.app";

pub struct Recorder<R: Runtime> {
    #[cfg(target_os = "android")]
    handle: tauri::plugin::PluginHandle<R>,
    #[cfg(not(target_os = "android"))]
    _marker: std::marker::PhantomData<fn() -> R>,
}

pub trait RecorderExt<R: Runtime> {
    fn recorder(&self) -> &Recorder<R>;
}

impl<R: Runtime, T: Manager<R>> RecorderExt<R> for T {
    fn recorder(&self) -> &Recorder<R> {
        self.state::<Recorder<R>>().inner()
    }
}

impl<R: Runtime> Recorder<R> {
    fn call(&self, cmd: &str, payload: Value) -> Result<Value, String> {
        #[cfg(target_os = "android")]
        {
            self.handle
                .run_mobile_plugin::<Value>(cmd, payload)
                .map_err(|e| format!("录音失败: {e}"))
        }
        #[cfg(not(target_os = "android"))]
        {
            let _ = (cmd, payload);
            Err("仅 Android 使用原生录音".into())
        }
    }
    pub fn start(&self) -> Result<Value, String> {
        #[cfg(target_os = "android")]
        {
            self.handle
                .run_mobile_plugin::<Value>("start", serde_json::json!({}))
                .map_err(|e| format!("无法开始录音: {e}"))
        }
        #[cfg(not(target_os = "android"))]
        {
            Err("仅 Android 使用原生录音".into())
        }
    }
    pub fn pause(&self) -> Result<Value, String> { self.call("pause", serde_json::json!({})) }
    pub fn rotate(&self) -> Result<Value, String> { self.call("rotate", serde_json::json!({})) }
    pub fn cleanup(&self, paths: Vec<String>) -> Result<Value, String> {
        self.call("cleanup", serde_json::json!({ "paths": paths }))
    }
    pub fn resume(&self) -> Result<Value, String> { self.call("resume", serde_json::json!({})) }
    pub fn stop(&self) -> Result<Value, String> { self.call("stop", serde_json::json!({})) }
    pub fn cancel(&self) -> Result<Value, String> { self.call("cancel", serde_json::json!({})) }
    pub fn amplitude(&self) -> Result<Value, String> { self.call("amplitude", serde_json::json!({})) }
    pub fn state(&self) -> Result<Value, String> { self.call("state", serde_json::json!({})) }
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    PluginBuilder::new("recorder")
        .setup(|app, api| {
            #[cfg(target_os = "android")]
            let state = Recorder {
                handle: api.register_android_plugin(PLUGIN_IDENTIFIER, "RecorderPlugin")?,
            };
            #[cfg(not(target_os = "android"))]
            let state: Recorder<R> = Recorder { _marker: std::marker::PhantomData };
            app.manage(state);
            Ok(())
        })
        .build()
}
