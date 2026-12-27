package com.inknote.app

import android.Manifest
import android.app.Activity
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMuxer
import android.media.MediaRecorder
import android.os.Build
import app.tauri.PermissionState
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File
import java.nio.ByteBuffer
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

@InvokeArg
class CleanupArgs {
  var paths: List<String> = emptyList()
}

/**
 * 手机端原生录音：MediaRecorder（MPEG_4 + AAC，单声道 44.1kHz / 64kbps）写入 cacheDir/recordings。
 *
 * v1.3.70 起支持「分段录音」：录音过程中由前端每 ~15 秒调一次 rotate，
 * 把当前 m4a 片段收尾并立刻开下一个片段；收尾片段交给前端做实时语音转写（实时显示文字记录）。
 * 结束录音 stop 时用 MediaExtractor + MediaMuxer 把所有片段无损拼接成一个 m4a 作为笔记附件。
 * 不支持分段时（没配置 AI）前端不会调 rotate，全程只有一个片段，stop 同样返回完整 m4a。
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
  private var currentFile: File? = null
  private val segments = ArrayList<File>()
  private var sessionDir: File? = null
  private var startedAt = 0L
  private var accumulatedMs = 0L
  private var paused = false
  private var segmentIndex = 0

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

  private fun allKnownFiles(): List<File> {
    val out = ArrayList<File>()
    segments.forEach { out.add(it) }
    currentFile?.let { out.add(it) }
    return out
  }

  private fun deleteFileQuietly(f: File?) {
    try { if (f != null && f.exists()) f.delete() } catch (_: Exception) {}
  }

  /** 清理 24 小时前的临时录音缓存，避免 cacheDir 越积越多 */
  private fun sweepOldSessionFiles(dir: File) {
    try {
      val cutoff = System.currentTimeMillis() - 24L * 3600 * 1000
      dir.listFiles()?.forEach { f ->
        if (f.isFile && f.lastModified() < cutoff) deleteFileQuietly(f)
      }
    } catch (_: Exception) {}
  }

  private fun startSegment(): File {
    val dir = sessionDir ?: File(activity.cacheDir, "recordings").also { it.mkdirs(); sessionDir = it }
    var lastErr: Exception? = null
    for (attempt in 0..2) {
      val stamp = SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US).format(Date())
      val file = File(dir, "seg-" + String.format(Locale.US, "%03d", segmentIndex) + "-" + stamp + ".m4a")
      try {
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
        currentFile = file
        segmentIndex += 1
        startedAt = now()
        return file
      } catch (ex: Exception) {
        lastErr = ex
        releaseQuietly()
        deleteFileQuietly(file)
        try { Thread.sleep(150) } catch (_: Exception) {}
      }
    }
    throw lastErr ?: Exception("无法开始录音")
  }

  /** 结束当前片段并把它放进 segments；返回片段信息（path 为空表示太短/空文件，已删除） */
  private fun finalizeCurrent(): JSObject? {
    val r = recorder ?: return null
    val file = currentFile
    val segDur = if (paused) 0L else (now() - startedAt)
    if (!paused) accumulatedMs += segDur
    recorder = null
    currentFile = null
    paused = false
    var stopErr: Exception? = null
    try { r.stop() } catch (ex: Exception) { stopErr = ex }
    try { r.reset() } catch (_: Exception) {}
    try { r.release() } catch (_: Exception) {}
    val ret = JSObject()
    val ok = file != null && file.exists() && file.length() > 0
    ret.put("name", file?.name ?: "")
    ret.put("durationMs", segDur.toDouble())
    ret.put("elapsedMs", accumulatedMs.toDouble())
    if (ok) {
      val f = file!!
      segments.add(f)
      ret.put("path", f.absolutePath)
      ret.put("size", f.length().toDouble())
    } else {
      deleteFileQuietly(file)
      ret.put("path", "")
      ret.put("size", 0.0)
      if (stopErr != null) ret.put("error", stopErr.message ?: "录音片段为空")
    }
    return ret
  }

  private fun doStart(invoke: Invoke) {
    try {
      releaseQuietly()
      allKnownFiles().forEach { deleteFileQuietly(it) }
      segments.clear()
      currentFile = null
      val dir = File(activity.cacheDir, "recordings")
      if (!dir.exists()) dir.mkdirs()
      sweepOldSessionFiles(dir)
      sessionDir = dir
      segmentIndex = 0
      accumulatedMs = 0L
      paused = false
      val file = startSegment()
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
    if (r == null || paused) {
      val ret = JSObject()
      ret.put("paused", paused)
      invoke.resolve(ret)
      return
    }
    try {
      r.pause()
      accumulatedMs += now() - startedAt
      startedAt = now()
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
    if (r == null || !paused) {
      val ret = JSObject()
      ret.put("paused", paused)
      invoke.resolve(ret)
      return
    }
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

  /**
   * 分段：收尾当前片段并立刻开始下一段，返回刚结束片段的路径 / 大小 / 时长，供前端实时转写。
   * 暂停中不切段（返回 skip=true），恢复后继续录在同一段里。
   */
  @Command
  fun rotate(invoke: Invoke) {
    if (recorder == null) {
      invoke.reject("当前没有在录音")
      return
    }
    if (paused) {
      val ret = JSObject()
      ret.put("skip", true)
      ret.put("elapsedMs", elapsedMs())
      invoke.resolve(ret)
      return
    }
    val seg = finalizeCurrent()
    try {
      startSegment()
    } catch (ex: Exception) {
      // 新片段开不起来：已完成片段仍保留在 segments 里，通知前端录音被迫中断
      val ret = seg ?: JSObject()
      ret.put("skip", false)
      ret.put("aborted", true)
      ret.put("error", ex.message ?: "无法继续录音")
      ret.put("elapsedMs", accumulatedMs.toDouble())
      invoke.resolve(ret)
      return
    }
    val ret = seg ?: JSObject()
    ret.put("skip", false)
    ret.put("elapsedMs", accumulatedMs.toDouble())
    invoke.resolve(ret)
  }

  @Command
  fun stop(invoke: Invoke) {
    if (recorder == null && segments.isEmpty()) {
      invoke.reject("当前没有在录音")
      return
    }
    val last = if (recorder != null) finalizeCurrent() else null
    val total = accumulatedMs
    val files = segments.toList()
    if (files.isEmpty()) {
      invoke.reject("录音时间太短，没有录到声音")
      return
    }
    val dir = files[0].parentFile ?: File(activity.cacheDir, "recordings")
    val stamp = SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US).format(Date())
    val outFile = File(dir, "rec-$stamp.m4a")
    var merged = false
    try {
      merged = if (files.size == 1) {
        files[0].copyTo(outFile, overwrite = true)
        outFile.exists() && outFile.length() > 0
      } else {
        mergeSegments(files, outFile)
      }
    } catch (_: Exception) {
      merged = false
    }
    val chosen = if (merged) outFile else files.last()
    val ret = JSObject()
    ret.put("path", chosen.absolutePath)
    ret.put("name", chosen.name)
    ret.put("size", chosen.length().toDouble())
    ret.put("durationMs", total.toDouble())
    ret.put("merged", merged)
    ret.put("segmentCount", files.size)
    if (last != null) ret.put("last", last)
    segments.clear()
    sessionDir = null
    invoke.resolve(ret)
  }

  /**
   * 把若干 m4a 片段无损拼成一个 m4a（只搬 AAC 采样，不重新编码）。
   * 每个片段依次用 MediaExtractor 读音频轨，按片段时长累加时间戳写进同一个 MediaMuxer。
   */
  private fun mergeSegments(files: List<File>, out: File): Boolean {
    deleteFileQuietly(out)
    val muxer = MediaMuxer(out.absolutePath, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
    var muxerStarted = false
    var outTrack = -1
    var offsetUs = 0L
    var written = 0
    val buf = ByteBuffer.allocateDirect(1024 * 1024)
    val info = MediaCodec.BufferInfo()
    try {
      for (f in files) {
        val ex = MediaExtractor()
        try {
          ex.setDataSource(f.absolutePath)
          var track = -1
          var fmt: MediaFormat? = null
          for (i in 0 until ex.trackCount) {
            val mime = ex.getTrackFormat(i).getString(MediaFormat.KEY_MIME) ?: ""
            if (mime.startsWith("audio/")) {
              track = i
              fmt = ex.getTrackFormat(i)
              break
            }
          }
          if (track < 0 || fmt == null) continue
          if (outTrack < 0) {
            outTrack = muxer.addTrack(fmt)
            muxer.start()
            muxerStarted = true
          }
          ex.selectTrack(track)
          val declaredUs = if (fmt.containsKey(MediaFormat.KEY_DURATION)) fmt.getLong(MediaFormat.KEY_DURATION) else 0L
          var baseUs = -1L
          var lastRel = -1L
          var segSamples = 0
          while (true) {
            buf.clear()
            val size = ex.readSampleData(buf, 0)
            if (size <= 0) break
            val sampleUs = ex.sampleTime
            if (baseUs < 0) baseUs = sampleUs
            if (sampleUs < 0 || (lastRel >= 0 && sampleUs < lastRel)) {
              // 时间戳异常（极少见）：跳过该采样，避免 muxer 报非单调
              ex.advance()
              continue
            }
            val rel = sampleUs - baseUs
            info.offset = 0
            info.size = size
            info.presentationTimeUs = offsetUs + rel
            info.flags = ex.sampleFlags and MediaCodec.BUFFER_FLAG_KEY_FRAME
            muxer.writeSampleData(outTrack, buf, info)
            written += 1
            segSamples += 1
            lastRel = rel
            ex.advance()
          }
          if (segSamples > 0) {
            // 下一片段起点：优先用容器声明的片段时长；缺失时按最后一帧 + 一帧 AAC（1024/44100）
            offsetUs += if (declaredUs > 0) declaredUs else lastRel + 23220L
          }
        } catch (_: Exception) {
          // 单个片段坏了就跳过，保住其余片段
        } finally {
          try { ex.release() } catch (_: Exception) {}
        }
      }
      if (!muxerStarted || written == 0) {
        try { muxer.stop() } catch (_: Exception) {}
        deleteFileQuietly(out)
        return false
      }
      muxer.stop()
      return out.exists() && out.length() > 0
    } catch (_: Exception) {
      deleteFileQuietly(out)
      return false
    } finally {
      try { muxer.release() } catch (_: Exception) {}
    }
  }

  @Command
  fun cancel(invoke: Invoke) {
    val r = recorder
    recorder = null
    paused = false
    if (r != null) {
      try { r.stop() } catch (_: Exception) {}
      try { r.reset() } catch (_: Exception) {}
      try { r.release() } catch (_: Exception) {}
    }
    allKnownFiles().forEach { deleteFileQuietly(it) }
    currentFile = null
    segments.clear()
    sessionDir = null
    invoke.resolve()
  }

  /** 清理接口：前端保存 / 放弃后删除临时片段与合并文件 */
  @Command
  fun cleanup(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(CleanupArgs::class.java)
      args.paths.forEach { p -> deleteFileQuietly(File(p)) }
    } catch (_: Exception) {}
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
