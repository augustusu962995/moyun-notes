/* 录音 · AI 纪要（手机端「记录面聊」，参考企业微信「记录面聊」/ 通义听悟 的流程）
 *
 * 一步流程：开始录音 → 结束 → 自动保存录音到附件 → 语音转文字 → AI 生成
 *   标题 / 摘要 / 要点 / 待办 → 可修改 → 保存为新页面或追加到当前页。
 *
 * 能力边界：
 *   - AI 复用「设置 → AI 与服务」里已配置的 OpenAI 兼容接口：/audio/transcriptions 转写 + /chat/completions 总结；
 *   - 语音模型名包含 diarize（如 gpt-4o-transcribe-diarize）时自动请求说话人分离，逐字稿带「说话人A/B」；
 *   - 没配 AI 接口也能录：录音先保存为笔记附件，配置后回到笔记里可继续处理（本弹窗内可点「去配置」）。
 *   - 录音本身：Android 走原生 MediaRecorder（recorder.js → Tauri 插件），桌面/浏览器走 Web MediaRecorder。
 */
import { S, createPage, markDirty, emit, currentPage } from "./store.js";
import * as api from "./api.js";
import * as B from "./blocks.js";
import { $, toast, openModal, closeModal } from "./util.js";
import { preferredSectionId } from "./ui.js";
import { Recorder, recSupported, hasNativeRecorder, fmtClock } from "./recorder.js";

const MAX_MS = 60 * 60 * 1000; // 最长 60 分钟
const MAX_PROMPT_CHARS = 16000;

const SUMMARY_SYS = [
  "你是墨云笔记的会议与面聊纪要助手。用户会给你一段面对面聊天、会议或口述的语音转写稿",
  "（可能没有标点、带口语和少量错别字，也可能带「说话人A：」这样的发言标记）。",
  "请如实整理，不编造没说过的事实、人名、时间或数字。用简洁清晰的中文输出，直接给出可保存为笔记的正文，不要寒暄。",
].join("");

function aiCfg() {
  const c = S.db?.prefs?.ai || {};
  return {
    baseUrl: String(c.baseUrl || "").trim(),
    apiKey: String(c.apiKey || "").trim(),
    model: String(c.model || "").trim(),
    visionModel: String(c.visionModel || "").trim(),
    audioModel: String(c.audioModel || "").trim(),
    audioBaseUrl: String(c.audioBaseUrl || "").trim(),
    audioApiKey: String(c.audioApiKey || "").trim(),
  };
}
function hasAi() {
  const c = aiCfg();
  return !!(c.audioBaseUrl || c.baseUrl) && !!(c.baseUrl || c.audioBaseUrl);
}
function escHtml(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function fmtSize(n) {
  if (!n) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}
function pad2(n) { return String(n).padStart(2, "0"); }
function stampTitle(d = new Date()) {
  return `面聊记录 ${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
function stampFile(d = new Date(), ext = "m4a") {
  return `面聊记录 ${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}-${pad2(d.getMinutes())}.${ext}`;
}

/** AI 输出 → 文字块 HTML：忠实保留换行，转义 HTML，只把 **加粗** 换成 <b>，避免模型吐出的
 *  Markdown 星号原样出现在笔记里；代码块围栏去掉。 */
export function summaryToHtml(text) {
  let s = String(text || "").replace(/\r\n?/g, "\n").trim();
  s = s.replace(/^```[a-zA-Z]*\s*\n?/gm, "").replace(/^```\s*$/gm, "");
  s = s.replace(/#{1,6}\s+/g, "");
  return s
    .split("\n")
    .map((line) => {
      const t = line.replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");
      const safe = escHtml(t).replace(/&lt;b&gt;(.*?)&lt;\/b&gt;/g, "<b>$1</b>");
      return `<div>${safe || "<br>"}</div>`;
    })
    .join("");
}

/** 解析 AI 返回：首行「标题：xxx」单独拿出来，其余作为正文摘要 */
export function parseSummary(raw) {
  let s = String(raw || "").replace(/\r\n?/g, "\n").trim();
  s = s.replace(/^```[a-zA-Z]*\s*\n?/gm, "").replace(/^```\s*$/gm, "").trim();
  let title = "";
  const m = s.match(/^(?:#+\s*)?(?:标题|题目|标题建议)\s*[：:]\s*(.+)$/m);
  if (m) {
    title = m[1].replace(/^[「“"']+|[」”"']+$/g, "").trim().slice(0, 28);
    s = s.replace(m[0], "").replace(/^\s*\n/, "").trim();
  }
  return { title, body: s };
}

function defaultTitleFrom(text) {
  const { title } = parseSummary(text);
  if (title) return title;
  const first = String(text || "").split("\n").map((l) => l.replace(/^[-•*\s]+/, "").trim()).find(Boolean) || "";
  return first ? first.slice(0, 16) : stampTitle();
}

/** 录音 · AI 纪要弹窗（手机端「记录面聊」入口；桌面端也能用） */
export function openRecordModal() {
  openModal({
    title: "录音 · AI 纪要",
    wide: false,
    body: `
      <div class="rec-panel" id="rec-panel" data-state="idle">
        <!-- 待机 -->
        <section class="rec-idle" data-rec-sec="idle">
          <div class="rec-hero">
            <button type="button" class="rec-mic" id="rec-start" title="开始录音" aria-label="开始录音">
              <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M8.5 21h7"/></svg>
            </button>
            <div class="rec-idle-title">点一下开始录音</div>
            <p class="rec-idle-sub">面聊 / 会议 / 口述灵感：结束后自动转成文字，并生成 AI 总结和待办，存进笔记。</p>
          </div>
          <label class="rec-check"><input type="checkbox" id="rec-todo" checked><span>生成待办清单</span></label>
          <div class="rec-ai-hint" id="rec-ai-hint"></div>
          <div class="rec-alt">
            <button type="button" class="rec-link" id="rec-pick-file">已有录音文件？选音频导入</button>
            <input type="file" id="rec-file" accept="audio/*,.m4a,.mp3,.wav,.ogg,.webm,.aac,.amr,.flac" hidden>
          </div>
          <p class="rec-note">${recSupported() ? "录音时请保持墨云笔记在前台；最长 60 分钟，到点自动结束。" : "当前环境不支持直接录音：可在桌面端使用，或导入已录好的音频文件。"}</p>
        </section>

        <!-- 录音中 -->
        <section class="rec-live" data-rec-sec="live" hidden>
          <div class="rec-live-top">
            <span class="rec-live-badge"><i></i><span id="rec-live-label">正在录音</span></span>
            <span class="rec-live-timer" id="rec-timer">00:00</span>
          </div>
          <div class="rec-wave" id="rec-wave" aria-hidden="true">${Array.from({ length: 9 }, () => "<i></i>").join("")}</div>
          <p class="rec-live-tip" id="rec-live-tip">把手机放在桌上，离说话的人近一点，收音更清楚。</p>
          <div class="rec-live-record">
            <div class="rec-live-record-head"><span>文字记录</span><em id="rec-live-trans-state">实时转写</em></div>
            <div class="rec-live-transcript" id="rec-live-transcript"></div>
          </div>
          <div class="rec-live-actions">
            <button type="button" class="btn" id="rec-pause">暂停</button>
            <button type="button" class="btn primary rec-stop-btn" id="rec-stop">■ 结束并整理</button>
            <button type="button" class="btn rec-ghost" id="rec-cancel">取消</button>
          </div>
        </section>

        <!-- 处理中 -->
        <section class="rec-proc" data-rec-sec="proc" hidden>
          <div class="rec-steps" id="rec-steps">
            <div class="rec-step" data-step="save"><i></i><span>保存录音</span></div>
            <div class="rec-step" data-step="transcribe"><i></i><span>语音转文字</span></div>
            <div class="rec-step" data-step="summary"><i></i><span>AI 总结与待办</span></div>
          </div>
          <p class="rec-proc-status" id="rec-proc-status">准备中…</p>
          <p class="rec-proc-sub">长录音的转写与总结可能需要几十秒，请保持页面打开。</p>
        </section>

        <!-- 结果 -->
        <section class="rec-done" data-rec-sec="done" hidden>
          <label class="rec-field"><span>标题</span><input id="rec-title" type="text" maxlength="60" placeholder="面聊记录"></label>
          <div class="rec-audio-row">
            <button type="button" class="btn rec-play-btn" id="rec-play-btn">▶ 试听录音</button>
            <audio id="rec-play" controls preload="none"></audio>
            <span class="rec-audio-info" id="rec-audio-info"></span>
          </div>
          <div class="rec-err" id="rec-err" hidden></div>
          <label class="rec-field"><span>AI 总结 <em>可直接修改</em></span><textarea id="rec-summary" rows="9" placeholder="AI 生成的摘要、要点与待办会出现在这里…"></textarea></label>
          <label class="rec-field"><span>逐字稿 <em>可修改；带「说话人A/B」时为自动区分发言人</em></span><textarea id="rec-transcript" rows="6" placeholder="语音转写的原文会出现在这里，可先改错别字再保存…"></textarea></label>
          <div class="rec-done-tools">
            <button type="button" class="rec-link" id="rec-retry-trans">重试转写</button>
            <button type="button" class="rec-link" id="rec-retry-sum">重新总结</button>
            <button type="button" class="rec-link" id="rec-go-ai-done" hidden>去配置 AI 接口</button>
          </div>
          <p class="rec-note" id="rec-done-note">AI 转写和总结可能有误差，保存前请核对人名、数字和时间。</p>
        </section>
      </div>`,
    foot: `<button class="btn" id="rec-foot-close" data-k="cancel">关闭</button>
           <button class="btn" id="rec-save-cur" hidden>追加到当前页</button>
           <button class="btn primary" id="rec-save-new" hidden>保存为新页面</button>`,
    onMount: (body, foot) => {
      const panel = body.querySelector("#rec-panel");
      const secs = {
        idle: body.querySelector('[data-rec-sec="idle"]'),
        live: body.querySelector('[data-rec-sec="live"]'),
        proc: body.querySelector('[data-rec-sec="proc"]'),
        done: body.querySelector('[data-rec-sec="done"]'),
      };
      const closeBtn = foot.querySelector("#rec-foot-close");
      const saveCurBtn = foot.querySelector("#rec-save-cur");
      const saveNewBtn = foot.querySelector("#rec-save-new");
      const aiHint = body.querySelector("#rec-ai-hint");
      const todoChk = body.querySelector("#rec-todo");
      const timerEl = body.querySelector("#rec-timer");
      const waveEl = body.querySelector("#rec-wave");
      const waveBars = waveEl ? Array.from(waveEl.children) : [];
      const liveLabel = body.querySelector("#rec-live-label");
      const pauseBtn = body.querySelector("#rec-pause");
      const statusEl = body.querySelector("#rec-proc-status");

      const liveTextEl = body.querySelector("#rec-live-transcript");
      const liveTextState = body.querySelector("#rec-live-trans-state");

      let rec = null;
      let tickTimer = null;
      let state = "idle";
      /** 本次录音的上下文：{ meta, take, audioSrc, audioLoaded, transcript, summary, title, durationMs } */
      let take = null;
      /* ---- 实时文字记录（Android 分段录音 → 每段转写 → 边录边显示） ---- */
      const ROTATE_MS = 15000; // 每 15 秒切一段送去转写
      let liveSegs = [];       // [{ path, name, dur, text, status: pending|running|ok|err, err }]
      let livePump = null;
      let liveActive = false;  // 原生录音 + 已配置 AI 才启用分段实时转写
      let rotationUsed = false;
      let rotating = false;
      let lastRotateElapsed = 0;
      let segTimelineMs = 0;   // 已入队各段累计时长 → 下一段在合并录音里的起始时间
      let rotatePromise = null;
      const sessionFiles = new Set(); // 临时录音文件（片段 + 合并文件），关闭/保存后清理

      const setState = (st) => {
        state = st;
        panel.dataset.state = st;
        Object.entries(secs).forEach(([k, el]) => { if (el) el.hidden = k !== st; });
        const modal = $("#modal");
        if (modal) modal.classList.toggle("rec-modal", st === "live" || st === "proc");
        closeBtn.hidden = st === "live" || st === "proc";
        closeBtn.textContent = st === "done" ? "放弃" : "关闭";
        saveCurBtn.hidden = st !== "done";
        saveNewBtn.hidden = st !== "done";
        if (st !== "done") { saveCurBtn.disabled = true; saveNewBtn.disabled = true; }
        else { saveCurBtn.disabled = !currentPage(); saveNewBtn.disabled = false; }
      };

      const refreshAiHint = () => {
        if (!aiHint) return;
        if (hasAi()) {
          const c = aiCfg();
          const model = c.audioModel || "whisper-1";
          const diar = /diarize/i.test(model);
          aiHint.innerHTML = `<span class="rec-ok">● AI 已就绪</span>：转写用 <b>${escHtml(model)}</b>，总结用 <b>${escHtml(c.model || "gpt-4o-mini")}</b>${diar ? "（自动区分发言人）" : ""}`;
        } else {
          aiHint.innerHTML = `<span class="rec-warn">● 还没配置 AI 接口</span>：录音会先存成笔记附件；想自动转文字 + 总结，请先 <button type="button" class="rec-link" id="rec-go-ai">去配置</button>`;
          aiHint.querySelector("#rec-go-ai")?.addEventListener("click", async () => {
            const keep = take && take.meta ? take : null;
            closeModal();
            try {
              const m = await import("./settings.js");
              m.openSettings?.();
              if (keep) toast("配置好 AI 后，重新打开「录音 · AI 纪要」可导入音频生成总结", "ok");
            } catch {}
          });
        }
      };
      refreshAiHint();

      /* ---------- 实时文字记录 ---------- */
      const livePlaceholder = () => {
        if (!hasAi()) return "未配置 AI 接口：本次只录音，不显示实时文字；配置后可边录边出文字记录。";
        if (!hasNativeRecorder()) return "实时文字在手机端录音时显示；本次结束后会在下方生成逐字稿。";
        return "开始说话后每约 15 秒自动转写一段，文字会显示在这里…";
      };
      const renderLive = () => {
        if (!liveTextEl) return;
        const parts = liveSegs.filter((x) => x.text);
        const busy = liveSegs.some((x) => x.status === "running" || x.status === "pending");
        const errs = liveSegs.filter((x) => x.status === "err").length;
        let html = parts.length
          ? parts.map((x) => `<p><span class="rec-live-ts">[${fmtClock(x.t0 || 0)}]</span> ${escHtml(x.text).replace(/\n/g, "<br>")}</p>`).join("")
          : `<span class="rec-live-ph">${escHtml(livePlaceholder())}</span>`;
        if (busy && parts.length) html += `<p class="rec-live-typing">正在识别下一段…</p>`;
        if (errs) html += `<p class="rec-live-err">有 ${errs} 段没转写成功（结束后可整体重试）</p>`;
        liveTextEl.innerHTML = html;
        if (liveTextState) {
          liveTextState.textContent = !liveActive
            ? (hasAi() ? "结束后转写" : "未配置 AI")
            : busy ? "实时转写中…" : parts.length ? `已转写 ${parts.length} 段` : "实时转写";
        }
        liveTextEl.scrollTop = liveTextEl.scrollHeight;
      };
      const pumpLive = () => {
        if (livePump) return livePump;
        livePump = (async () => {
          try {
            for (;;) {
              const seg = liveSegs.find((x) => x.status === "pending");
              if (!seg) break;
              seg.status = "running";
              renderLive();
              try {
                const text = await api.aiTranscribeFile(aiCfg(), seg.path, seg.name || "seg.m4a", "zh");
                seg.text = String(text || "").trim();
                seg.status = "ok";
              } catch (err) {
                seg.status = "err";
                seg.err = String(err?.message || err);
              }
              renderLive();
            }
          } finally {
            livePump = null;
          }
        })();
        return livePump;
      };
      const enqueueSeg = (r) => {
        const size = Number(r?.size) || 0;
        const dur = Number(r?.durationMs) || 0;
        if (!r?.path || size < 300 || (dur > 0 && dur < 700)) return false;
        // t0 = 这一段在最终合并音频里的起始偏移（按已入队片段时长累加；暂停不计时，和合并后的音频对齐）
        const t0 = segTimelineMs;
        if (dur > 0) segTimelineMs += dur;
        liveSegs.push({ path: r.path, name: r.name || "", dur, t0, text: "", status: "pending", err: "" });
        renderLive();
        pumpLive();
        return true;
      };
      const rotateNow = async () => {
        if (!rec || rotating || state !== "live" || !liveActive) return;
        rotating = true;
        try {
          const r = await rec.rotate();
          if (!r) return;
          if (r.aborted) {
            liveActive = false;
            if (r.path) { sessionFiles.add(r.path); enqueueSeg(r); rotationUsed = true; }
            renderLive();
            toast(`分段录音中断：${r.error || "无法继续录音"}，已录内容请点「结束并整理」保存`, "err");
            return;
          }
          if (r.skip) {
            lastRotateElapsed = Number(r.elapsedMs) || lastRotateElapsed;
            return;
          }
          rotationUsed = true;
          lastRotateElapsed = Number(r.elapsedMs) || lastRotateElapsed;
          if (r.path) {
            sessionFiles.add(r.path);
            enqueueSeg(r);
          }
        } catch (err) {
          // 分段失败不打断录音：改回整段录，结束后一次性转写
          liveActive = false;
          renderLive();
          toast(`实时转写暂不可用，结束后会生成完整逐字稿（${String(err?.message || err).slice(0, 40)}）`);
        } finally {
          rotating = false;
        }
      };
      const cleanupSessionFiles = () => {
        if (!hasNativeRecorder() || !sessionFiles.size) return;
        const paths = Array.from(sessionFiles);
        sessionFiles.clear();
        try { api.recCleanup(paths).catch(() => {}); } catch {}
      };
      const collectSegTranscripts = async () => {
        await pumpLive();
        const ok = liveSegs.filter((x) => x.status === "ok" && x.text);
        const errors = liveSegs.filter((x) => x.status === "err").length;
        const segs = ok.map((x) => ({ t: Math.round((x.t0 || 0) / 1000), text: x.text }));
        // 逐字稿每段行首带 [mm:ss] 时间戳；点它可跳到录音对应时间播放（弹窗内同样按段高亮）
        const text = ok.map((x) => `[${fmtClock(x.t0 || 0)}] ${x.text}`).join("\n").trim();
        return { text, segs, errors, total: liveSegs.length };
      };

      /* ---------- 计时 / 波形 ---------- */
      const stopTick = () => { if (tickTimer) { clearInterval(tickTimer); tickTimer = null; } };
      const paintWave = (level, t) => {
        waveBars.forEach((bar, i) => {
          const base = 14 + level * 0.32;
          const k = 0.55 + 0.45 * Math.abs(Math.sin(t / 260 + i * 1.3));
          bar.style.height = `${Math.max(6, Math.min(46, Math.round(base * k)))}px`;
        });
      };
      const tick = async () => {
        if (!rec) return;
        const s = await rec.tick();
        timerEl.textContent = fmtClock(s.elapsedMs);
        paintWave(s.level, Date.now());
        if (liveActive && !s.paused && state === "live" && !rotating && s.elapsedMs - lastRotateElapsed >= ROTATE_MS) {
          lastRotateElapsed = s.elapsedMs; // 先占位，避免请求在途时重复触发
          rotatePromise = rotateNow();
        }
        if (s.elapsedMs >= MAX_MS && state === "live") {
          toast("已到 60 分钟上限，自动结束录音", "ok");
          stopAndProcess();
        }
      };

      /* ---------- 录音控制 ---------- */
      const startLive = async (label) => {
        if (!recSupported()) { toast("当前设备不支持直接录音，可点「选音频导入」", "err"); return; }
        try {
          rec = new Recorder();
          await rec.start();
        } catch (err) {
          rec = null;
          toast(String(err?.message || err), "err");
          return;
        }
        take = null;
        liveSegs = [];
        livePump = null;
        rotationUsed = false;
        rotating = false;
        lastRotateElapsed = 0;
        segTimelineMs = 0;
        liveActive = hasNativeRecorder() && hasAi();
        renderLive();
        timerEl.textContent = "00:00";
        liveLabel.textContent = label || "正在录音";
        pauseBtn.textContent = "暂停";
        panel.classList.remove("is-paused");
        setState("live");
        tick();
        tickTimer = setInterval(tick, 200);
      };

      body.querySelector("#rec-start").onclick = () => startLive("正在录音");

      pauseBtn.onclick = async () => {
        if (!rec) return;
        try {
          if (rec.paused) { await rec.resume(); pauseBtn.textContent = "暂停"; panel.classList.remove("is-paused"); liveLabel.textContent = "正在录音"; }
          else { await rec.pause(); pauseBtn.textContent = "继续"; panel.classList.add("is-paused"); liveLabel.textContent = "已暂停"; }
        } catch (err) { toast(String(err?.message || err), "err"); }
      };

      body.querySelector("#rec-cancel").onclick = async () => {
        stopTick();
        while (rotating) await new Promise((r) => setTimeout(r, 40));
        if (rec) { try { await rec.cancel(); } catch {} rec = null; }
        liveActive = false;
        sessionFiles.clear(); // 原生 cancel 已删除当前会话全部片段
        take = null;
        setState("idle");
        toast("已取消本次录音", "ok");
      };

      body.querySelector("#rec-stop").onclick = () => stopAndProcess();

      body.querySelector("#rec-pick-file").onclick = () => body.querySelector("#rec-file").click();
      body.querySelector("#rec-file").onchange = async () => {
        const f = body.querySelector("#rec-file").files?.[0];
        body.querySelector("#rec-file").value = "";
        if (!f) return;
        const ext = (f.name.split(".").pop() || "m4a").toLowerCase();
        await processTake({ mode: "web", blob: f, name: f.name || `音频.${ext}`, size: f.size, durationMs: 0, fromFile: true });
      };

      async function stopAndProcess() {
        if (!rec) return;
        stopTick();
        while (rotating) await new Promise((r) => setTimeout(r, 40));
        const r = rec;
        rec = null;
        liveActive = false;
        let out;
        try {
          out = await r.stop();
        } catch (err) {
          liveActive = false;
          try { await r.cancel(); } catch {}
          cleanupSessionFiles();
          setState("idle");
          toast(String(err?.message || err), "err");
          return;
        }
        if (out.mode === "native") {
          if (out.path) sessionFiles.add(out.path);
          if (out.last?.path) sessionFiles.add(out.last.path);
        }
        await processTake(out);
      }

      /* ---------- 步骤展示 ---------- */
      const stepEl = (name) => body.querySelector(`.rec-step[data-step="${name}"]`);
      const markStep = (name, kind, text) => {
        const el = stepEl(name);
        if (!el) return;
        el.classList.remove("is-run", "is-ok", "is-err", "is-skip");
        if (kind) el.classList.add(`is-${kind}`);
        if (text) { const sp = el.querySelector("span"); if (sp) sp.textContent = text; }
      };
      const resetSteps = () => {
        markStep("save", "", "保存录音");
        markStep("transcribe", "", "语音转文字");
        markStep("summary", "", "AI 总结与待办");
      };
      const setProc = (msg) => { if (statusEl) statusEl.textContent = msg || ""; };

      const errEl = body.querySelector("#rec-err");
      const setErr = (msg) => {
        if (!errEl) return;
        errEl.hidden = !msg;
        errEl.textContent = msg || "";
      };

      /* ---------- 核心：保存录音 → 转写 → 总结 ---------- */
      async function processTake(out) {
        take = { take: out, meta: null, audioSrc: "", audioLoaded: false, transcript: "", summary: "", title: "", durationMs: out.durationMs || 0, err: "", timeline: [] };
        resetSteps();
        setErr("");
        body.querySelector("#rec-title").value = "";
        body.querySelector("#rec-summary").value = "";
        body.querySelector("#rec-transcript").value = "";
        body.querySelector("#rec-play").hidden = true;
        body.querySelector("#rec-audio-info").textContent = "";
        setState("proc");

        /* 1) 录音入库成附件 */
        markStep("save", "run");
        setProc("正在保存录音…");
        try {
          if (out.mode === "native") {
            const disp = stampFile(new Date(), "m4a");
            const meta = await api.storeRecordingAsset(out.path, disp);
            take.meta = { asset: meta.asset, name: meta.name || disp, size: Number(meta.size) || out.size || 0, mime: meta.mime || "audio/mp4" };
          } else {
            const name = out.fromFile ? out.name : stampFile(new Date(), (out.name.split(".").pop() || "webm"));
            const file = new File([out.blob], name, { type: out.blob.type || "audio/webm" });
            const meta = await api.importAssetFile(file);
            take.meta = { asset: meta.asset, name: meta.name || name, size: Number(meta.size) || file.size || 0, mime: meta.mime || file.type || "audio/webm" };
            take.audioSrc = meta.data_url || "";
          }
          markStep("save", "ok");
          body.querySelector("#rec-audio-info").textContent = `${take.meta.name} · ${fmtSize(take.meta.size)}${take.durationMs ? ` · ${fmtClock(take.durationMs)}` : ""}`;
        } catch (err) {
          markStep("save", "err");
          setProc("");
          setState("done");
          setErr(`录音保存失败：${String(err?.message || err)}`);
          finishResultUi({ transcribeFailed: true, summaryFailed: true });
          return;
        }

        /* 2) 语音转文字 */
        let transcript = "";
        let transErr = "";
        if (!hasAi()) {
          markStep("transcribe", "skip", "语音转文字（未配置 AI）");
          markStep("summary", "skip", "AI 总结与待办（未配置 AI）");
          setProc("");
          setState("done");
          setErr("还没配置 AI 接口，录音已保存。点下方「去配置 AI 接口」填好接口后，再重新导入这段录音即可自动转写和总结。");
          finishResultUi({ noAi: true });
          return;
        }
        try {
          markStep("transcribe", "run");
          setProc("正在把录音转成文字，请稍候…");
          const c = aiCfg();
          if (out.mode === "native" && rotationUsed) {
            // 分段实时转写：最后一段补进队列，等全部片段转写完按顺序拼接
            if (out.last?.path) {
              const tail = out.last;
              if (enqueueSeg(tail)) sessionFiles.add(tail.path);
            }
            const res = await collectSegTranscripts();
            transcript = res.text;
            take.timeline = Array.isArray(res.segs) ? res.segs : [];
            if (!transcript) {
              transErr = res.errors ? "分段转写未成功，可点「重试转写」对整段录音重新转写" : "没有识别到说话内容（可能录音太短或环境太吵）";
              markStep("transcribe", "err");
            } else {
              if (res.errors) toast(`有 ${res.errors} 段转写失败，已保留其余文字；可点「重试转写」整体重转`, "err");
              markStep("transcribe", "ok");
            }
          } else if (out.mode === "native") {
            transcript = await api.aiTranscribeFile(c, out.path, take.meta.name || out.name || "rec.m4a", "zh");
          } else {
            if (!take.audioSrc) throw new Error("读取录音数据失败");
            transcript = await api.aiTranscribe(c, take.audioSrc, take.meta.name || "audio.webm", "zh");
          }
          take.transcript = String(transcript || "").trim();
          take.durationMs ||= 0;
          if (!take.transcript) { if (!transErr) transErr = "没有识别到说话内容（可能录音太短或环境太吵）"; markStep("transcribe", "err"); }
          else if (!transErr) markStep("transcribe", "ok");
        } catch (err) {
          transErr = String(err?.message || err);
          markStep("transcribe", "err");
        }
        body.querySelector("#rec-transcript").value = take.transcript;
        if (transErr) {
          markStep("summary", "skip", "AI 总结与待办（待转写成功）");
          setProc("");
          setState("done");
          setErr(`语音转文字失败：${transErr}`);
          finishResultUi({ transcribeFailed: true });
          return;
        }

        /* 3) AI 总结 */
        try {
          setProc("正在生成 AI 总结与待办…");
          markStep("summary", "run");
          take.summary = await summarize(take.transcript, todoChk?.checked !== false);
          markStep("summary", "ok");
        } catch (err) {
          markStep("summary", "err");
          setProc("");
          setState("done");
          setErr(`AI 总结失败：${String(err?.message || err)}`);
          body.querySelector("#rec-summary").value = "";
          finishResultUi({ summaryFailed: true });
          return;
        }
        setProc("");
        setState("done");
        applySummaryToUi(take.summary);
        finishResultUi({});
      }

      async function summarize(transcript, wantTodo) {
        const c = aiCfg();
        const text = String(transcript || "").trim().slice(0, MAX_PROMPT_CHARS);
        const prompt = `请把下面这段面对面聊天 / 会议 / 口述的语音转写稿整理成一份可直接保存为笔记的纪要。\n` +
          `输出要求（纯文本，不要 Markdown 表格和代码块）：\n` +
          `第一行：标题：不超过 16 个字的短标题（概括这次聊了什么）\n` +
          `空一行后写正文：\n` +
          `【摘要】用 2-3 句话说明聊了什么、得出了什么结论\n` +
          `【要点】3-6 条，每条一行，以「- 」开头；保留关键人名、时间、数字、地点\n` +
          (wantTodo ? `【待办】列出明确约定要做的事，每条一行「- 负责人/时间：事项」；没有明确待办就写「- 无明确待办」\n` : "") +
          `如果转写稿里有「说话人A：」「说话人B：」这样的标记，请在要点里注明每件事是谁说的。\n` +
          `不要编造转写稿里没出现的信息。\n\n转写稿：\n${text}`;
        const out = await api.aiChat(c, SUMMARY_SYS, prompt, 1800);
        return String(out || "").trim();
      }

      function applySummaryToUi(raw) {
        const parsed = parseSummary(raw);
        body.querySelector("#rec-title").value = parsed.title || defaultTitleFrom(raw);
        body.querySelector("#rec-summary").value = parsed.body || raw;
      }

      function finishResultUi({ noAi = false, transcribeFailed = false, summaryFailed = false } = {}) {
        const canTrans = hasAi() && !!take?.meta;
        const canSum = hasAi() && !!String(take?.transcript || "").trim();
        const rt = body.querySelector("#rec-retry-trans");
        const rs = body.querySelector("#rec-retry-sum");
        const gai = body.querySelector("#rec-go-ai-done");
        rt.hidden = !canTrans && !transcribeFailed;
        rs.hidden = !canSum && !summaryFailed;
        if (gai) gai.hidden = !noAi;
        if (noAi) {
          body.querySelector("#rec-done-note").textContent = "未配置 AI 接口：这次只保存了录音。到「设置 → AI 与服务」配置好后，可重新打开本页导入音频自动转写和总结。";
          rt.hidden = true;
          rs.hidden = true;
        } else if (transcribeFailed) {
          body.querySelector("#rec-done-note").textContent = "转写没有成功：录音已保存，可点「重试转写」，或先用其他工具转写后手动粘贴到逐字稿。";
          rs.hidden = true;
        } else if (summaryFailed) {
          body.querySelector("#rec-done-note").textContent = "总结没有成功：逐字稿已在，可点「重新总结」再试一次，也可以直接修改逐字稿保存。";
          rt.hidden = true;
        } else {
          body.querySelector("#rec-done-note").textContent = "AI 转写和总结可能有误差，保存前请核对人名、数字和时间。";
        }
        saveCurBtn.disabled = !currentPage();
        saveNewBtn.disabled = false;
      }

      /* ---------- 结果区交互 ---------- */
      const playBtn = body.querySelector("#rec-play-btn");
      const audioEl = body.querySelector("#rec-play");
      playBtn.onclick = async () => {
        if (!take?.meta) return;
        if (!take.audioSrc) {
          if (hasNativeRecorder()) {
            playBtn.textContent = "正在载入…";
            playBtn.disabled = true;
            try {
              const dataUrl = await api.assetData(take.meta.asset);
              if (dataUrl) take.audioSrc = dataUrl;
            } catch {}
            playBtn.disabled = false;
            playBtn.textContent = "▶ 试听录音";
          }
        }
        if (!take.audioSrc) { toast("无法载入录音文件", "err"); return; }
        audioEl.hidden = false;
        if (audioEl.src !== take.audioSrc) audioEl.src = take.audioSrc;
        audioEl.play().catch(() => {});
      };

      body.querySelector("#rec-go-ai-done")?.addEventListener("click", async () => {
        closeModal();
        try {
          const m = await import("./settings.js");
          m.openSettings?.();
        } catch {}
      });

      body.querySelector("#rec-retry-trans").onclick = async () => {
        if (!take?.meta || !hasAi()) return;
        const out = take.take;
        setErr("");
        setState("proc");
        resetSteps();
        markStep("save", "ok");
        markStep("transcribe", "run");
        setProc("正在重新转写…");
        try {
          const c = aiCfg();
          let transcript = "";
          if (out.mode === "native") transcript = await api.aiTranscribeFile(c, out.path, take.meta.name, "zh");
          else transcript = await api.aiTranscribe(c, take.audioSrc, take.meta.name, "zh");
          take.transcript = String(transcript || "").trim();
          take.timeline = []; // 整段重转没有分段信息，逐字稿按纯文本保存（没有时间戳）
          if (!take.transcript) throw new Error("没有识别到说话内容");
          markStep("transcribe", "ok");
          body.querySelector("#rec-transcript").value = take.transcript;
          setProc("正在生成 AI 总结与待办…");
          markStep("summary", "run");
          take.summary = await summarize(take.transcript, todoChk?.checked !== false);
          markStep("summary", "ok");
          setState("done");
          applySummaryToUi(take.summary);
          finishResultUi({});
        } catch (err) {
          markStep("transcribe", "err");
          setState("done");
          setErr(`语音转文字失败：${String(err?.message || err)}`);
          finishResultUi({ transcribeFailed: true });
        }
      };

      body.querySelector("#rec-retry-sum").onclick = async () => {
        const t = body.querySelector("#rec-transcript").value.trim();
        if (!hasAi()) { toast("还没配置 AI 接口", "err"); return; }
        if (!t) { toast("逐字稿是空的，先转写或手动粘贴文字", "err"); return; }
        setErr("");
        setState("proc");
        markStep("save", "ok");
        markStep("transcribe", "ok");
        markStep("summary", "run");
        setProc("正在重新生成 AI 总结与待办…");
        try {
          take.transcript = t;
          take.summary = await summarize(t, todoChk?.checked !== false);
          markStep("summary", "ok");
          setState("done");
          applySummaryToUi(take.summary);
          finishResultUi({});
        } catch (err) {
          markStep("summary", "err");
          setState("done");
          setErr(`AI 总结失败：${String(err?.message || err)}`);
          finishResultUi({ summaryFailed: true });
        }
      };

      body.querySelector("#rec-transcript").addEventListener("input", () => {
        if (take) take.transcript = body.querySelector("#rec-transcript").value;
      });
      body.querySelector("#rec-summary").addEventListener("input", () => {
        if (take) take.summary = body.querySelector("#rec-summary").value;
      });

      /* ---------- 保存到笔记 ---------- */
      const meetingBlocks = () => {
        const summaryText = body.querySelector("#rec-summary").value.trim();
        const transcriptText = body.querySelector("#rec-transcript").value.trim();
        const title = body.querySelector("#rec-title").value.trim() || defaultTitleFrom(summaryText || transcriptText) || stampTitle();
        const blocks = [];
        const timeline = (Array.isArray(take?.timeline) ? take.timeline : []).filter((x) => x && String(x.text || "").trim());
        if (summaryText) blocks.push({ type: "text", html: `<div><b>AI 纪要</b></div>${summaryToHtml(summaryText)}` });
        let audioAsset = "";
        if (take?.meta) {
          const ab = { type: "file", asset: take.meta.asset, name: take.meta.name, size: take.meta.size, displaySize: fmtSize(take.meta.size) };
          if (timeline.length) { ab.segments = timeline; audioAsset = take.meta.asset; }
          blocks.push(ab);
        }
        if (transcriptText) {
          const tb = { type: "text", html: `<div><b>逐字稿</b></div>${summaryToHtml(transcriptText)}` };
          if (audioAsset) tb.audioAsset = audioAsset; // 逐字稿里的 [mm:ss] 可点击跳到对应录音位置
          blocks.push(tb);
        }
        return { title, blocks };
      };

      const appendBlocks = (blocks) => {
        for (const b of blocks) {
          const { type, ...rest } = b;
          B.addBlock(type, {}, rest);
        }
      };

      async function revealEditor() {
        try {
          const sh = await import("./shell.js");
          if (sh?.isCompact?.()) sh.setView("editor", true);
        } catch {}
      }

      saveNewBtn.onclick = async () => {
        if (!take) return;
        const { title, blocks } = meetingBlocks();
        if (!blocks.length) { toast("没有可保存的内容", "err"); return; }
        const secId = preferredSectionId() || S.sectionId || S.db?.notebooks?.[0]?.sections?.[0]?.id;
        const pg = createPage(secId, { title, top: true });
        if (!pg) { toast("找不到可用的分区，无法新建页面", "err"); return; }
        appendBlocks(blocks);
        try { const ui = await import("./ui.js"); ui.renderAll?.(); } catch {}
        markDirty();
        cleanupSessionFiles();
        closeModal();
        await revealEditor();
        toast(`已保存为新页面「${title}」`, "ok");
      };

      saveCurBtn.onclick = async () => {
        if (!take) return;
        if (!currentPage()) { toast("当前没有打开的页面，请选「保存为新页面」", "err"); return; }
        const { blocks } = meetingBlocks();
        if (!blocks.length) { toast("没有可保存的内容", "err"); return; }
        appendBlocks(blocks);
        markDirty();
        cleanupSessionFiles();
        closeModal();
        toast("已追加到当前页面末尾", "ok");
      };

      /* ---------- 关闭保护：录音中 / 处理中不直接丢数据 ---------- */
      const guardClose = (e) => {
        if (state === "live") {
          e?.preventDefault?.();
          e?.stopPropagation?.();
          toast("正在录音：请点「结束并整理」，或点「取消」放弃本次录音");
          return true;
        }
        if (state === "proc") {
          e?.preventDefault?.();
          e?.stopPropagation?.();
          toast("正在转写 / 总结，请稍等完成");
          return true;
        }
        return false;
      };
      const modalClose = $("#modal-close");
      if (modalClose) {
        const orig = modalClose.onclick;
        modalClose.onclick = (e) => { if (guardClose(e)) return; orig?.call(modalClose, e); };
      }
      const ov = $("#modal-overlay");
      if (ov) {
        const orig = ov.onclick;
        ov.onclick = (e) => { if (e.target === ov && guardClose(e)) return; orig?.call(ov, e); };
      }
      closeBtn.onclick = () => { if (guardClose()) return; closeModal(); };

      // 弹窗被外部关掉（比如其它模块直接 closeModal）：停止录音与计时，避免麦克风一直开着
      const watchdog = setInterval(() => {
        if (!panel.isConnected) {
          clearInterval(watchdog);
          stopTick();
          if (rec) { try { rec.cancel(); } catch {} rec = null; }
          liveActive = false;
          cleanupSessionFiles();
        }
      }, 700);

      setState("idle");
    },
  });
}

export function initMeeting() {
  // 供真机调试 / 自动化测试直接调用
  window.__openRecordModal = openRecordModal;
  window.__recordSummaryToHtml = summaryToHtml;
}
