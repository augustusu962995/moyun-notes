/* 录音抽象层：Android 走原生 RecorderPlugin（MediaRecorder → m4a，切后台更稳），
 * 桌面 / 浏览器预览走 Web MediaRecorder（webm/opus 或 mp4）。
 * 两种模式对外统一成：start() / pause() / resume() / tick() / stop() / cancel()。
 *
 * stop() 返回：
 *   Android 原生：{ mode: "native", path, name, size, durationMs, merged, segmentCount, last }
 *   Web 浏览器： { mode: "web", blob, name, size, durationMs }
 */
import * as api from "./api.js";

export const isAndroidUA = () => /android/i.test(navigator.userAgent || "");
export const hasNativeRecorder = () => !!api.isTauri && isAndroidUA();

export function recSupported() {
  return hasNativeRecorder() || (!!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== "undefined");
}

export class Recorder {
  constructor() {
    this.mode = "";
    this.stream = null;
    this.mr = null;
    this.chunks = [];
    this.mime = "";
    this.startedAt = 0;
    this.pausedAt = 0;
    this.pausedTotal = 0;
    this.paused = false;
    this.ctx = null;
    this.analyser = null;
    this.buf = null;
    this._stopping = null;
  }

  async start() {
    if (this.mode) throw new Error("已经在录音了");
    if (hasNativeRecorder()) {
      const r = await api.recStart();
      this.mode = "native";
      this.startedAt = Number(r?.startedAt) || Date.now();
      this.paused = false;
      this.pausedTotal = 0;
      return { mode: "native", name: r?.name || "rec.m4a" };
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      throw new Error("当前环境不支持直接录音");
    }
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch (e) {
      const n = e?.name || "";
      if (n === "NotAllowedError" || n === "SecurityError") throw new Error("没有麦克风权限，请在系统设置里允许使用麦克风");
      if (n === "NotFoundError" || n === "DevicesNotFoundError") throw new Error("没有检测到麦克风设备");
      throw new Error(`无法使用麦克风：${e?.message || e}`);
    }
    const mime = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"].find((t) => MediaRecorder.isTypeSupported?.(t)) || "";
    let mr;
    try {
      mr = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    } catch {
      mr = new MediaRecorder(stream);
    }
    this.stream = stream;
    this.mr = mr;
    this.mime = mime || mr.mimeType || "audio/webm";
    this.chunks = [];
    this.mode = "web";
    this.startedAt = Date.now();
    this.paused = false;
    this.pausedTotal = 0;
    mr.ondataavailable = (e) => { if (e.data && e.data.size) this.chunks.push(e.data); };
    // 音量电平（实时波形）；创建失败不影响录音
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) {
        this.ctx = new AC();
        const src = this.ctx.createMediaStreamSource(stream);
        this.analyser = this.ctx.createAnalyser();
        this.analyser.fftSize = 512;
        src.connect(this.analyser);
        this.buf = new Uint8Array(this.analyser.fftSize);
      }
    } catch { this.ctx = null; this.analyser = null; }
    mr.start(1000);
    return { mode: "web", name: "recording.webm" };
  }

  elapsedMs() {
    if (!this.mode) return 0;
    if (this.mode === "native") {
      // 原生模式由 tick() 返回的 elapsedMs 覆盖；这里只做本地推算兜底
      if (this._nativeElapsed != null) return this._nativeElapsed;
    }
    const running = this.paused ? this.pausedAt : Date.now();
    return Math.max(0, running - this.startedAt - this.pausedTotal);
  }

  async pause() {
    if (!this.mode || this.paused) return;
    if (this.mode === "native") {
      await api.recPause();
    } else {
      try { this.mr?.pause(); } catch {}
      this.pausedAt = Date.now();
    }
    this.paused = true;
  }

  async resume() {
    if (!this.mode || !this.paused) return;
    if (this.mode === "native") {
      await api.recResume();
    } else {
      if (this.pausedAt) this.pausedTotal += Date.now() - this.pausedAt;
      this.pausedAt = 0;
      try { this.mr?.resume(); } catch {}
    }
    this.paused = false;
  }

  /** 分段录音（仅 Android 原生）：收尾当前片段并立刻开下一段，返回刚结束片段信息供实时转写 */
  async rotate() {
    if (!this.mode) return { skip: true };
    if (this.mode !== "native") return { skip: true, elapsedMs: this.elapsedMs() };
    return (await api.recRotate()) || { skip: true };
  }

  /** 定时调用：返回 { level: 0..100, elapsedMs, paused } */
  async tick() {
    if (!this.mode) return { level: 0, elapsedMs: 0, paused: false };
    if (this.mode === "native") {
      try {
        const r = await api.recAmp();
        this._nativeElapsed = Number(r?.elapsedMs) || 0;
        return { level: this.paused ? 0 : Number(r?.level) || 0, elapsedMs: this._nativeElapsed, paused: !!r?.paused };
      } catch {
        return { level: 0, elapsedMs: this.elapsedMs(), paused: this.paused };
      }
    }
    let level = 0;
    if (this.analyser && this.buf && !this.paused) {
      try {
        this.analyser.getByteTimeDomainData(this.buf);
        let sum = 0;
        for (let i = 0; i < this.buf.length; i++) {
          const v = (this.buf[i] - 128) / 128;
          sum += v * v;
        }
        const rms = Math.sqrt(sum / this.buf.length);
        level = Math.min(100, Math.round(rms * 260));
      } catch {}
    }
    return { level: this.paused ? 0 : Math.max(level, 2), elapsedMs: this.elapsedMs(), paused: this.paused };
  }

  stop() {
    if (!this.mode) return Promise.reject(new Error("当前没有在录音"));
    if (this.mode === "native") {
      const mode = this.mode;
      this.mode = "";
      this.paused = false;
      this._nativeElapsed = null;
      return api.recStop().then((r) => ({
        mode,
        path: String(r?.path || ""),
        name: String(r?.name || "rec.m4a"),
        size: Number(r?.size) || 0,
        durationMs: Number(r?.durationMs) || 0,
        merged: r?.merged !== false,
        segmentCount: Number(r?.segmentCount) || 1,
        last: r?.last || null,
      }));
    }
    const mr = this.mr;
    const stream = this.stream;
    const mime = this.mime;
    const durationMs = this.elapsedMs();
    const chunks = this.chunks;
    if (this._stopping) return this._stopping;
    this._stopping = new Promise((resolve, reject) => {
      if (!mr) { reject(new Error("录音器已关闭")); return; }
      const finish = () => {
        cleanup();
        const blob = new Blob(chunks, { type: mime.split(";")[0] || "audio/webm" });
        if (!blob.size) { reject(new Error("没有录到声音，请重试")); return; }
        const ext = /mp4/.test(mime) ? "m4a" : /ogg/.test(mime) ? "ogg" : "webm";
        resolve({ mode: "web", blob, name: `recording.${ext}`, size: blob.size, durationMs });
      };
      const cleanup = () => {
        try { stream?.getTracks?.().forEach((t) => t.stop()); } catch {}
        try { if (this.ctx && this.ctx.state !== "closed") this.ctx.close(); } catch {}
        this.mode = ""; this.mr = null; this.stream = null; this.chunks = []; this.analyser = null; this.buf = null; this.ctx = null; this._stopping = null;
        this.paused = false;
      };
      mr.onstop = finish;
      mr.onerror = () => { cleanup(); reject(new Error("录音器出错")); };
      try {
        if (mr.state !== "inactive") mr.stop();
        else finish();
      } catch {
        cleanup();
        reject(new Error("结束录音失败"));
      }
    });
    return this._stopping;
  }

  async cancel() {
    if (!this.mode) return;
    if (this.mode === "native") {
      this.mode = "";
      this.paused = false;
      this._nativeElapsed = null;
      try { await api.recCancel(); } catch {}
      return;
    }
    const mr = this.mr, stream = this.stream;
    try { if (mr) { mr.onstop = null; mr.ondataavailable = null; if (mr.state !== "inactive") mr.stop(); } } catch {}
    try { stream?.getTracks?.().forEach((t) => t.stop()); } catch {}
    try { if (this.ctx && this.ctx.state !== "closed") this.ctx.close(); } catch {}
    this.mode = ""; this.mr = null; this.stream = null; this.chunks = []; this.analyser = null; this.buf = null; this.ctx = null; this._stopping = null;
    this.paused = false;
  }
}

export function fmtClock(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
  const mm = String(m).padStart(2, "0"), ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}
