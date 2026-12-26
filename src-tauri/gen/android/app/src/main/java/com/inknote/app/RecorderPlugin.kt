package com.inknote.app

import android.Manifest
import android.app.Activity
import android.media.MediaRecorder
import android.os.Build
import app.tauri.PermissionState
import app.tauri.annotation.Command
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * 手机端原生录音：MediaRecorder（MPEG_4 + AAC，单声道 44.1kHz / 64kbps）→ cacheDir/recordings 目录下的 m4a 文件。
 * 走原生而不是 WebView 的 MediaRecorder：权限弹窗、切后台、长时间录音都更稳；
 * 录完的文件由 Rust 端入库（assets）并交给语音转写接口，AI 总结后写进笔记页面。
 */
@TauriPlugin(
  permissions = [
    Permission(
      strings = [Manifest.permission.RECORD_AUDIO, Manifest.permission.MODIFY_AUDIO_SETTINGS],
      alias = "microphone"
    )
  ]
)
class RecorderPlugin(private val activity: Activity) : Plugin(activity) {
  private var recorder: MediaRecorder? = null
  private var outFile: File? = null
  private var startedAt = 0L
  private var accumulatedMs = 0L
  private var paused = false

  private fun now(): Long = System.currentTimeMillis()

  private fun elapsedMs(): Long = accumulatedMs + if (paused || recorder == null) 0 else (now() - startedAt)

  @Command
  fun start(invoke: Invoke) {
    val state = getPermissionState("microphone")
    if (state == PermissionState.GRANTED) {
      doStart(invoke)
    } else {
      requestPermissionForAlias("microphone", invoke, "onMicPermission")
    }
  }

  @PermissionCallback
  private fun onMicPermission(invoke: Invoke) {
    if (getPermissionState("microphone") == PermissionState.GRANTED) {
      doStart(invoke)
    } else {
      invoke.reject("没有麦克风权限。请在系统设置 → 应用 → 墨云笔记 → 权限里允许使用麦克风，再点开始录音。")
    }
  }

  @Suppress("DEPRECATION")
  private fun newRecorder(): MediaRecorder =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) MediaRecorder(activity) else MediaRecorder()

  private fun releaseQuietly() {
    try { recorder?.reset() } catch (_: Exception) {}
    try { recorder?.release() } catch (_: Exception) {}
    recorder = null
  }

  private fun doStart(invoke: Invoke) {
    try {
      releaseQuietly()
      val dir = File(activity.cacheDir, "recordings")
      if (!dir.exists()) dir.mkdirs()
      val stamp = SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US).format(Date())
      val file = File(dir, "rec-$stamp.m4a")
      val r = newRecorder()
      r.setAudioSource(MediaRecorder.AudioSource.MIC)
      r.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
      r.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
      r.setAudioSamplingRate(44100)
      r.setAudioEncodingBitRate(64000)
      r.setAudioChannels(1)
      r.setOutputFile(file.absolutePath)
      r.prepare()
      r.start()
      recorder = r
      outFile = file
      startedAt = now()
      accumulatedMs = 0L
      paused = false
      val ret = JSObject()
      ret.put("name", file.name)
      ret.put("startedAt", startedAt)
      invoke.resolve(ret)
    } catch (ex: Exception) {
      releaseQuietly()
      invoke.reject("无法开始录音：${ex.message ?: "麦克风不可用"}")
    }
  }

  @Command
  fun pause(invoke: Invoke) {
    val r = recorder
    if (r == null || paused) { val ret = JSObject(); ret.put("paused", paused); invoke.resolve(ret); return }
    try {
      r.pause()
      accumulatedMs += now() - startedAt
      paused = true
      val ret = JSObject()
      ret.put("paused", true)
      invoke.resolve(ret)
    } catch (ex: Exception) {
      invoke.reject("暂停录音失败：${ex.message ?: ""}")
    }
  }

  @Command
  fun resume(invoke: Invoke) {
    val r = recorder
    if (r == null || !paused) { val ret = JSObject(); ret.put("paused", paused); invoke.resolve(ret); return }
    try {
      r.resume()
      startedAt = now()
      paused = false
      val ret = JSObject()
      ret.put("paused", false)
      invoke.resolve(ret)
    } catch (ex: Exception) {
      invoke.reject("继续录音失败：${ex.message ?: ""}")
    }
  }

  @Command
  fun stop(invoke: Invoke) {
    val r = recorder
    val file = outFile
    if (r == null || file == null) {
      invoke.reject("当前没有在录音")
      return
    }
    if (paused) { accumulatedMs += 0 } else { accumulatedMs += now() - startedAt }
    val duration = accumulatedMs
    recorder = null
    paused = false
    outFile = null
    var stopError: Exception? = null
    try { r.stop() } catch (ex: Exception) { stopError = ex }
    try { r.reset() } catch (_: Exception) {}
    try { r.release() } catch (_: Exception) {}

    if (file.exists() && file.length() > 0) {
      val ret = JSObject()
      ret.put("path", file.absolutePath)
      ret.put("name", file.name)
      ret.put("size", file.length().toDouble())
      ret.put("durationMs", duration.toDouble())
      invoke.resolve(ret)
    } else {
      try { if (file.exists()) file.delete() } catch (_: Exception) {}
      invoke.reject("录音时间太短，没有录到声音（${stopError?.message ?: "文件为空"}）")
    }
  }

  @Command
  fun cancel(invoke: Invoke) {
    val r = recorder
    val file = outFile
    recorder = null
    outFile = null
    paused = false
    if (r != null) {
      try { r.stop() } catch (_: Exception) {}
      try { r.reset() } catch (_: Exception) {}
      try { r.release() } catch (_: Exception) {}
    }
    try { if (file != null && file.exists()) file.delete() } catch (_: Exception) {}
    invoke.resolve()
  }

  /** 音量电平（0..100）与已录时长，供界面上的波形与计时刷新 */
  @Command
  fun amplitude(invoke: Invoke) {
    val r = recorder
    var level = 0
    if (r != null && !paused) {
      try {
        val amp = r.maxAmplitude
        level = Math.min(100, Math.max(0, (amp.toDouble() / 32767.0 * 100.0).toInt()))
      } catch (_: Exception) {
        level = 0
      }
    }
    val ret = JSObject()
    ret.put("level", level)
    ret.put("elapsedMs", elapsedMs())
    ret.put("paused", paused)
    ret.put("recording", recorder != null)
    invoke.resolve(ret)
  }

  @Command
  fun state(invoke: Invoke) {
    val ret = JSObject()
    ret.put("recording", recorder != null)
    ret.put("paused", paused)
    ret.put("elapsedMs", elapsedMs())
    invoke.resolve(ret)
  }
}
