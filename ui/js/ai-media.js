/* AI 识别：截图 / 聊天截图分析 + 语音 / 录音转文字
 * 全部走设置里配置的 OpenAI 兼容接口：
 *   - 识图：POST {base}/chat/completions（多模态 image_url，模型取「识图模型」，留空沿用对话模型）
 *   - 语音：POST {base}/audio/transcriptions（multipart，模型默认 whisper-1）
 * 结果可编辑后一键插入当前页面。 */
import { S } from "./store.js";
import * as api from "./api.js";
import { esc, toast, openModal, closeModal } from "./util.js";
import { tr } from "./i18n.js";
import * as B from "./blocks.js";

const VISION_SYS = "你是墨云笔记的 AI 识别助手。认真读取用户提供的截图或图片，如实提取其中的文字、数据与结构，不编造截图中不存在的信息；如果图片模糊或信息不全，请明确说明。用条理清晰的中文输出，便于直接作为笔记保存。";
const VOICE_SYS = "你是墨云笔记的语音整理助手。把用户的口述或录音转写整理成条理清晰的中文笔记：保留全部关键信息（人名、时间、金额、地址、待办），去掉口语重复与语气词，用简短小标题和要点组织，不编造内容。直接输出整理后的正文，不要寒暄。";

const PROMPT_CHAT = "请分析这张/这些聊天截图：1) 说明是哪个应用或场景、涉及哪些人（昵称/备注）；2) 按时间顺序提炼对话要点与结论；3) 提取所有约定、时间、金额、地址、账号等关键事实；4) 列出待办或需要回复的事项；5) 最后用两三句话总结。只依据截图内容，不要编造。";
const PROMPT_GENERAL = "请识别截图中的全部文字和内容：说明截图类型（如网页/通知/账单/表格/设置页等），完整提取关键文字与数据，提炼要点以及可执行的待办事项。用条理清晰的中文输出，不要编造。";
const PROMPT_TABLE = "请识别图片中的表格或账单数据：按行列整理成清晰的列表或 Markdown 表格，核对金额与数字，并总结关键结论和需要注意的异常。只依据图中内容，不要编造。";

function cfg() {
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
function ensureCfg() {
  const c = cfg();
  if (!c.baseUrl) {
    toast(tr("请先到 设置 → AI 与 MCP 配置接口地址"), "err");
    return null;
  }
  return c;
}

function insertAsBlock(text) {
  const t = String(text || "").trim();
  if (!t) { toast(tr("没有可插入的内容"), "err"); return false; }
  const html = t.split(/\r?\n/).map((l) => (l.trim() ? `<div>${esc(l)}</div>` : "<div><br></div>")).join("");
  B.addBlock("text", {}, { html });
  return true;
}

function fileToDataURL(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result || ""));
    fr.onerror = () => reject(new Error(tr("读取文件失败")));
    fr.readAsDataURL(file);
  });
}

/* 大图压到最长边 2000 / JPEG 0.85，避免上传体积过大、超时或超模型限制 */
async function imageToDataURL(file) {
  const raw = await fileToDataURL(file);
  if (file.size <= 2.2 * 1024 * 1024) return raw;
  try {
    const img = await new Promise((res, rej) => {
      const im = new Image();
      im.onload = () => res(im);
      im.onerror = () => rej(new Error("decode"));
      im.src = raw;
    });
    const max = 2000;
    const scale = Math.min(1, max / Math.max(img.width || 1, img.height || 1));
    const w = Math.max(1, Math.round(img.width * scale));
    const h = Math.max(1, Math.round(img.height * scale));
    const cv = document.createElement("canvas");
    cv.width = w; cv.height = h;
    cv.getContext("2d").drawImage(img, 0, 0, w, h);
    return cv.toDataURL("image/jpeg", 0.85);
  } catch {
    return raw;
  }
}

/* ---------- 系统 OCR（Windows 自带 OCR，离线） ---------- */

/** 把任意图片转成 OCR 友好的 JPEG：最长边压到 2400、透明底铺白、不支持 WebP 的引擎也能读 */
async function toOcrDataUrl(dataUrl) {
  try {
    const img = await new Promise((res, rej) => {
      const im = new Image();
      im.onload = () => res(im);
      im.onerror = () => rej(new Error("decode"));
      im.src = dataUrl;
    });
    const iw = img.naturalWidth || img.width || 1;
    const ih = img.naturalHeight || img.height || 1;
    const max = 2400;
    const scale = Math.min(1, max / Math.max(iw, ih));
    const w = Math.max(1, Math.round(iw * scale));
    const h = Math.max(1, Math.round(ih * scale));
    const cv = document.createElement("canvas");
    cv.width = w; cv.height = h;
    const ctx = cv.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    return cv.toDataURL("image/jpeg", 0.92);
  } catch {
    return dataUrl;
  }
}

function mergeOcrTexts(texts) {
  const list = (texts || []).map((t) => String(t || "").trim());
  const nonEmpty = list.filter(Boolean);
  if (nonEmpty.length <= 1) return nonEmpty[0] || "";
  return list.map((t, i) => `—— ${tr("第")} ${i + 1} ${tr("张")} ——\n${t || `（${tr("未识别到文字")}）`}`).join("\n\n");
}

async function ocrDataUrls(dataUrls, onProgress) {
  const out = [];
  for (let i = 0; i < dataUrls.length; i++) {
    onProgress?.(i + 1, dataUrls.length);
    const prepared = await toOcrDataUrl(dataUrls[i]);
    const text = await api.systemOcr(prepared, `ocr-${i + 1}.jpg`);
    out.push(String(text || ""));
  }
  return out;
}

/** 独立的「系统 OCR（图片转文字）」弹窗：粘贴/拖入/选择图片 → 离线识别 → 修改后插入当前页 */
export function openSystemOcr() {
  openModal({
    title: tr("系统 OCR（图片转文字）"),
    wide: true,
    body: `
      <div class="ai-media">
        <div class="ai-drop" id="ocr-drop" tabindex="0">
          ${tr("粘贴截图（Ctrl+V）、拖入图片，或点击这里选择图片（可多张）")}
        </div>
        <input type="file" id="ocr-files" accept="image/*" multiple hidden>
        <div class="ai-thumbs" id="ocr-thumbs" hidden></div>
        <div class="ai-actions">
          <button type="button" class="btn primary" id="ocr-go" disabled>${tr("开始识别（离线）")}</button>
          <span class="ai-status" id="ocr-status">${tr("使用系统自带 OCR，离线、免配置、不消耗 AI 额度")}</span>
        </div>
        <textarea id="ocr-result" class="ai-result" rows="9" placeholder="${tr("识别结果会显示在这里，可先修改再插入…")}" hidden></textarea>
        <div class="ai-actions" id="ocr-result-actions" hidden>
          <button type="button" class="btn primary" id="ocr-insert">${tr("插入当前页")}</button>
          <button type="button" class="btn" id="ocr-copy">${tr("复制结果")}</button>
        </div>
        <p class="set-note">${tr("适合截图、扫描件、聊天记录、纸质文档；支持 PNG / JPG / BMP 等常见图片。识别语言取决于 Windows 已安装的 OCR 语言包（设置 → 时间和语言 → 语言）。")}</p>
      </div>`,
    foot: `<button class="btn" data-k="cancel">${tr("关闭")}</button>`,
    onMount: (body, foot) => {
      foot.querySelector('[data-k="cancel"]').onclick = () => closeModal();
      const drop = body.querySelector("#ocr-drop");
      const fileInput = body.querySelector("#ocr-files");
      const thumbs = body.querySelector("#ocr-thumbs");
      const goBtn = body.querySelector("#ocr-go");
      const statusEl = body.querySelector("#ocr-status");
      const resultEl = body.querySelector("#ocr-result");
      const resultActions = body.querySelector("#ocr-result-actions");
      const insertBtn = body.querySelector("#ocr-insert");
      const copyBtn = body.querySelector("#ocr-copy");
      const shots = [];
      const setStatus = (msg, bad = false) => {
        statusEl.textContent = msg || "";
        statusEl.style.color = bad ? "var(--md-error, #b3261e)" : "var(--md-on-surface-variant)";
      };
      const renderThumbs = () => {
        thumbs.hidden = !shots.length;
        thumbs.innerHTML = shots.map((s, i) => `<div class="ai-thumb" title="${esc(s.name)}"><img src="${s.dataUrl}" alt=""><button type="button" data-rm="${i}" title="${tr("移除")}">×</button></div>`).join("");
        thumbs.querySelectorAll("[data-rm]").forEach((b) => {
          b.onclick = () => { shots.splice(Number(b.dataset.rm), 1); renderThumbs(); };
        });
        goBtn.disabled = !shots.length || goBtn.dataset.busy === "1";
      };
      const addImages = async (files) => {
        for (const f of Array.from(files || [])) {
          if (!f || !/^image\//i.test(f.type || "")) continue;
          if (shots.length >= 12) { toast(tr("最多添加 12 张图片"), "err"); break; }
          try { shots.push({ name: f.name || "screenshot.png", dataUrl: await fileToDataURL(f) }); } catch {}
        }
        renderThumbs();
        if (shots.length) setStatus(`${tr("已添加")} ${shots.length} ${tr("张图片，点击「开始识别」")}`);
      };
      drop.onclick = () => fileInput.click();
      drop.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") fileInput.click(); };
      fileInput.onchange = async () => { await addImages(fileInput.files); fileInput.value = ""; };
      drop.ondragover = (e) => { e.preventDefault(); drop.classList.add("is-over"); };
      drop.ondragleave = () => drop.classList.remove("is-over");
      drop.ondrop = async (e) => { e.preventDefault(); drop.classList.remove("is-over"); await addImages(e.dataTransfer?.files); };
      const onPaste = async (e) => {
        const items = Array.from(e.clipboardData?.items || []);
        const files = items.filter((it) => it.kind === "file" && /^image\//i.test(it.type)).map((it) => it.getAsFile()).filter(Boolean);
        if (files.length) { e.preventDefault(); await addImages(files); }
      };
      body.addEventListener("paste", onPaste);
      body.tabIndex = -1;
      const onDocPaste = async (e) => {
        if (!body.isConnected) { document.removeEventListener("paste", onDocPaste, true); return; }
        if (!body.contains(document.activeElement) && document.activeElement !== body) return;
        const items = Array.from(e.clipboardData?.items || []);
        const files = items.filter((it) => it.kind === "file" && /^image\//i.test(it.type)).map((it) => it.getAsFile()).filter(Boolean);
        if (files.length) { e.preventDefault(); e.stopPropagation(); await addImages(files); }
      };
      document.addEventListener("paste", onDocPaste, true);

      goBtn.onclick = async () => {
        if (!shots.length || goBtn.dataset.busy === "1") return;
        goBtn.dataset.busy = "1";
        goBtn.disabled = true;
        const old = goBtn.textContent;
        goBtn.textContent = tr("识别中…");
        try {
          const texts = await ocrDataUrls(shots.map((s) => s.dataUrl), (i, n) => setStatus(`${tr("正在识别")} ${i}/${n}…`));
          const merged = mergeOcrTexts(texts);
          if (!merged.trim()) {
            resultEl.hidden = true;
            resultActions.hidden = true;
            setStatus(tr("没有识别到文字（图片可能太模糊，或系统缺少 OCR 语言包）"), true);
            return;
          }
          resultEl.value = merged;
          resultEl.hidden = false;
          resultActions.hidden = false;
          setStatus(`${tr("识别完成")}（${texts.filter((t) => String(t || "").trim()).length}/${shots.length} ${tr("张有文字")}），${tr("可修改后插入笔记")}`);
        } catch (err) {
          setStatus(`${tr("识别失败")}: ${err?.message || err}`, true);
        } finally {
          delete goBtn.dataset.busy;
          goBtn.textContent = old;
          goBtn.disabled = !shots.length;
        }
      };
      insertBtn.onclick = () => {
        if (insertAsBlock(resultEl.value)) { toast(tr("已插入当前页"), "ok"); closeModal(); }
      };
      copyBtn.onclick = async () => {
        try { await navigator.clipboard.writeText(resultEl.value); toast(tr("已复制"), "ok"); }
        catch { toast(tr("复制失败"), "err"); }
      };
    },
  });
}

export function openAiMedia(tab = "vision") {
  openModal({
    title: tr("AI 识别与分析"),
    wide: true,
    body: `
      <div class="ai-media">
        <div class="spp-tabs" style="margin-bottom:12px">
          <button type="button" class="spp-tab ${tab === "vision" ? "is-on" : ""}" data-ai-tab="vision">${tr("截图 / 聊天截图分析")}</button>
          <button type="button" class="spp-tab ${tab === "voice" ? "is-on" : ""}" data-ai-tab="voice">${tr("语音 / 录音转文字")}</button>
        </div>

        <div data-ai-panel="vision" ${tab === "vision" ? "" : "hidden"}>
          <div class="ai-drop" id="aiv-drop" tabindex="0">
            ${tr("粘贴截图（Ctrl+V）、拖入图片，或点击这里选择图片（可多张）")}
          </div>
          <input type="file" id="aiv-files" accept="image/*" multiple hidden>
          <div class="ai-thumbs" id="aiv-thumbs" hidden></div>
          <div class="ai-chips">
            <button type="button" class="ai-chip" data-ai-preset="chat">${tr("聊天截图")}</button>
            <button type="button" class="ai-chip" data-ai-preset="general">${tr("通用截图 / OCR")}</button>
            <button type="button" class="ai-chip" data-ai-preset="table">${tr("表格 / 账单")}</button>
          </div>
          <textarea id="aiv-prompt" class="ai-result" rows="4" placeholder="${tr("告诉 AI 要从截图里提取/分析什么…")}">${esc(PROMPT_CHAT)}</textarea>
          <div class="ai-actions">
            <button class="btn primary" id="aiv-analyze" disabled>${tr("开始分析")}</button>
            <button class="btn" id="aiv-sysocr" disabled title="${tr("调用 Windows 自带 OCR，离线、免配置、不消耗 AI 额度")}">${tr("系统 OCR（离线）")}</button>
            <span class="ai-status" id="aiv-status"></span>
          </div>
          <textarea id="aiv-result" class="ai-result" rows="8" placeholder="${tr("分析结果会显示在这里，可先修改再插入")}" hidden></textarea>
          <div class="ai-actions" id="aiv-result-actions" hidden>
            <button class="btn primary" id="aiv-insert">${tr("插入当前页")}</button>
            <button class="btn" id="aiv-copy">${tr("复制结果")}</button>
          </div>
        </div>

        <div data-ai-panel="voice" ${tab === "voice" ? "" : "hidden"}>
          <div class="ai-actions" style="margin-bottom:8px">
            <button class="btn primary" id="aiv-rec">${tr("● 开始录音")}</button>
            <span class="ai-timer" id="aiv-timer">00:00</span>
            <button class="btn" id="aiv-pick-audio">${tr("选择音频文件")}</button>
            <input type="file" id="aiv-audio-file" accept="audio/*,.mp3,.wav,.m4a,.aac,.ogg,.webm,.amr,.flac" hidden>
          </div>
          <p class="set-note">${tr("按「开始录音」直接说话（浏览器会请求麦克风权限，最长 3 分钟）；也可以选已录好的音频或微信语音文件（mp3 / wav / m4a / webm 等）。")}</p>
          <audio id="aiv-audio" controls hidden style="width:100%;margin:8px 0"></audio>
          <div class="ai-actions">
            <button class="btn primary" id="aiv-trans" disabled>${tr("转成文字")}</button>
            <button class="btn" id="aiv-tidy" disabled>${tr("AI 整理成笔记")}</button>
            <span class="ai-status" id="aiv-vstatus"></span>
          </div>
          <textarea id="aiv-transcript" class="ai-result" rows="8" placeholder="${tr("识别出的文字会出现在这里，可直接修改后再插入…")}"></textarea>
          <div class="ai-actions">
            <button class="btn primary" id="aiv-v-insert" disabled>${tr("插入当前页")}</button>
          </div>
        </div>
      </div>`,
    foot: `<button class="btn" data-k="cancel">${tr("关闭")}</button>`,
    onMount: (body, foot) => {
      foot.querySelector('[data-k="cancel"]').onclick = () => closeModal();

      /* ---------- tab 切换 ---------- */
      body.querySelectorAll("[data-ai-tab]").forEach((b) => {
        b.onclick = () => {
          const t = b.dataset.aiTab;
          body.querySelectorAll("[data-ai-tab]").forEach((x) => x.classList.toggle("is-on", x === b));
          body.querySelectorAll("[data-ai-panel]").forEach((p) => { p.hidden = p.dataset.aiPanel !== t; });
        };
      });

      /* ================= 截图 / 图片分析 ================= */
      const drop = body.querySelector("#aiv-drop");
      const fileInput = body.querySelector("#aiv-files");
      const thumbs = body.querySelector("#aiv-thumbs");
      const promptEl = body.querySelector("#aiv-prompt");
      const goBtn = body.querySelector("#aiv-analyze");
      const statusEl = body.querySelector("#aiv-status");
      const resultEl = body.querySelector("#aiv-result");
      const resultActions = body.querySelector("#aiv-result-actions");
      const insertBtn = body.querySelector("#aiv-insert");
      const copyBtn = body.querySelector("#aiv-copy");
      const shots = [];

      const setStatus = (el, msg, bad = false) => {
        el.textContent = msg || "";
        el.style.color = bad ? "var(--md-error, #b3261e)" : "var(--md-on-surface-variant)";
      };
      const renderThumbs = () => {
        thumbs.hidden = !shots.length;
        thumbs.innerHTML = shots.map((s, i) => `<div class="ai-thumb" title="${esc(s.name)}"><img src="${s.dataUrl}" alt=""><button type="button" data-rm="${i}" title="${tr("移除")}">×</button></div>`).join("");
        thumbs.querySelectorAll("[data-rm]").forEach((b) => {
          b.onclick = () => { shots.splice(Number(b.dataset.rm), 1); renderThumbs(); };
        });
        goBtn.disabled = !shots.length;
        const sysBtn = body.querySelector("#aiv-sysocr");
        if (sysBtn) sysBtn.disabled = !shots.length;
      };
      const addImages = async (files) => {
        for (const f of Array.from(files || [])) {
          if (!f || !/^image\//i.test(f.type || "")) continue;
          if (shots.length >= 8) { toast(tr("最多添加 8 张图片"), "err"); break; }
          try { shots.push({ name: f.name || "screenshot.png", dataUrl: await imageToDataURL(f) }); } catch {}
        }
        renderThumbs();
      };
      drop.onclick = () => fileInput.click();
      drop.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") fileInput.click(); };
      fileInput.onchange = async () => { await addImages(fileInput.files); fileInput.value = ""; };
      drop.ondragover = (e) => { e.preventDefault(); drop.classList.add("is-over"); };
      drop.ondragleave = () => drop.classList.remove("is-over");
      drop.ondrop = async (e) => { e.preventDefault(); drop.classList.remove("is-over"); await addImages(e.dataTransfer?.files); };
      // 弹窗内 Ctrl+V 直接粘贴截图（剪贴板里的图片）
      const onPaste = async (e) => {
        const items = Array.from(e.clipboardData?.items || []);
        const files = items.filter((it) => it.kind === "file" && /^image\//i.test(it.type)).map((it) => it.getAsFile()).filter(Boolean);
        if (files.length) { e.preventDefault(); await addImages(files); }
      };
      body.addEventListener("paste", onPaste);
      body.tabIndex = -1;
      // 全局兜底：焦点在提示词输入框时粘贴图片也照样接住
      const onDocPaste = async (e) => {
        if (!body.isConnected) { document.removeEventListener("paste", onDocPaste, true); return; }
        if (!body.contains(document.activeElement) && document.activeElement !== body) return;
        const items = Array.from(e.clipboardData?.items || []);
        const files = items.filter((it) => it.kind === "file" && /^image\//i.test(it.type)).map((it) => it.getAsFile()).filter(Boolean);
        if (files.length) { e.preventDefault(); e.stopPropagation(); await addImages(files); }
      };
      document.addEventListener("paste", onDocPaste, true);

      body.querySelectorAll("[data-ai-preset]").forEach((b) => {
        b.onclick = () => {
          const p = b.dataset.aiPreset;
          promptEl.value = p === "chat" ? PROMPT_CHAT : p === "table" ? PROMPT_TABLE : PROMPT_GENERAL;
          promptEl.focus();
        };
      });

      goBtn.onclick = async () => {
        const c = ensureCfg();
        if (!c) return;
        if (!shots.length) { setStatus(statusEl, tr("请先添加截图或图片"), true); return; }
        goBtn.disabled = true;
        const oldText = goBtn.textContent;
        goBtn.textContent = tr("分析中…");
        setStatus(statusEl, tr("正在把截图交给 AI 识别，请稍候…"));
        try {
          const out = await api.aiVision(c, VISION_SYS, promptEl.value.trim() || PROMPT_GENERAL, shots.map((s) => s.dataUrl), 1600);
          resultEl.value = out;
          resultEl.hidden = false;
          resultActions.hidden = false;
          setStatus(statusEl, tr("分析完成，可修改后插入笔记"));
        } catch (err) {
          setStatus(statusEl, `${tr("分析失败")}: ${err?.message || err}`, true);
        }
        goBtn.disabled = !shots.length;
        goBtn.textContent = oldText;
      };
      /* 系统 OCR（离线）：不调用 AI 接口，直接对已添加的截图做本地文字识别 */
      const sysBtn = body.querySelector("#aiv-sysocr");
      if (sysBtn) {
        sysBtn.onclick = async () => {
          if (!shots.length) { setStatus(statusEl, tr("请先添加截图或图片"), true); return; }
          const old = sysBtn.textContent;
          sysBtn.disabled = true;
          goBtn.disabled = true;
          sysBtn.textContent = tr("识别中…");
          try {
            const texts = await ocrDataUrls(shots.map((s) => s.dataUrl), (i, n) => setStatus(statusEl, `${tr("正在识别")} ${i}/${n}…`));
            const merged = mergeOcrTexts(texts);
            if (!merged.trim()) { setStatus(statusEl, tr("没有识别到文字（图片可能太模糊）"), true); return; }
            resultEl.value = merged;
            resultEl.hidden = false;
            resultActions.hidden = false;
            setStatus(statusEl, tr("系统 OCR 完成（离线），可修改后插入笔记"));
          } catch (err) {
            setStatus(statusEl, `${tr("系统 OCR 失败")}: ${err?.message || err}`, true);
          }
          sysBtn.textContent = old;
          sysBtn.disabled = !shots.length;
          goBtn.disabled = !shots.length;
        };
      }

      insertBtn.onclick = () => {
        if (insertAsBlock(resultEl.value)) { toast(tr("已插入当前页"), "ok"); closeModal(); }
      };
      copyBtn.onclick = async () => {
        try { await navigator.clipboard.writeText(resultEl.value); toast(tr("已复制"), "ok"); }
        catch { toast(tr("复制失败"), "err"); }
      };

      /* ================= 语音 / 录音转文字 ================= */
      const recBtn = body.querySelector("#aiv-rec");
      const timerEl = body.querySelector("#aiv-timer");
      const pickAudio = body.querySelector("#aiv-pick-audio");
      const audioFile = body.querySelector("#aiv-audio-file");
      const audioEl = body.querySelector("#aiv-audio");
      const transBtn = body.querySelector("#aiv-trans");
      const tidyBtn = body.querySelector("#aiv-tidy");
      const vStatus = body.querySelector("#aiv-vstatus");
      const transcript = body.querySelector("#aiv-transcript");
      const vInsert = body.querySelector("#aiv-v-insert");
      let recorder = null;
      let recTimer = null;
      let recT0 = 0;
      let recChunks = [];
      let audioDataUrl = "";
      let audioName = "";
      let audioObjUrl = "";

      const setAudioReady = (dataUrl, name, blobOrUrl) => {
        audioDataUrl = dataUrl;
        audioName = name;
        if (audioObjUrl) { try { URL.revokeObjectURL(audioObjUrl); } catch {} audioObjUrl = ""; }
        const src = blobOrUrl || dataUrl;
        audioEl.src = src;
        audioEl.hidden = !src;
        transBtn.disabled = !dataUrl;
        tidyBtn.disabled = true;
      };
      const stopRecTimer = () => { if (recTimer) { clearInterval(recTimer); recTimer = null; } };
      const cleanupRec = () => {
        stopRecTimer();
        try { recorder?.stream?.getTracks?.().forEach((t) => t.stop()); } catch {}
        try { if (recorder?.mr && recorder.mr.state !== "inactive") recorder.mr.stop(); } catch {}
        recorder = null;
      };
      // 弹窗被外部关掉时停止录音，避免麦克风一直开着
      const watchdog = setInterval(() => {
        if (!body.isConnected) { clearInterval(watchdog); cleanupRec(); }
      }, 800);

      recBtn.onclick = async () => {
        if (recorder) { // 停止
          try { recorder.mr.stop(); } catch {}
          recBtn.textContent = tr("● 开始录音");
          return;
        }
        if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
          setStatus(vStatus, tr("当前环境不支持直接录音，请改用「选择音频文件」"), true);
          return;
        }
        try {
          setStatus(vStatus, tr("正在请求麦克风权限…"));
          const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
          const mime = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"].find((t) => MediaRecorder.isTypeSupported?.(t)) || "";
          const mr = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
          recChunks = [];
          mr.ondataavailable = (e) => { if (e.data && e.data.size) recChunks.push(e.data); };
          mr.onstop = async () => {
            const blob = new Blob(recChunks, { type: mime || "audio/webm" });
            try { stream.getTracks().forEach((t) => t.stop()); } catch {}
            stopRecTimer();
            recorder = null;
            if (!blob.size) { setStatus(vStatus, tr("没有录到声音，请重试"), true); return; }
            try {
              const ext = /mp4/.test(mime) ? "m4a" : /ogg/.test(mime) ? "ogg" : "webm";
              const dataUrl = await fileToDataURL(blob);
              const url = URL.createObjectURL(blob);
              audioObjUrl = url;
              setAudioReady(dataUrl, `recording.${ext}`, url);
              setStatus(vStatus, tr("录音完成，可试听并点「转成文字」"));
            } catch (err) { setStatus(vStatus, tr("录音保存失败"), true); }
          };
          mr.start();
          recorder = { mr, stream };
          recT0 = Date.now();
          timerEl.textContent = "00:00";
          recTimer = setInterval(() => {
            const s = Math.floor((Date.now() - recT0) / 1000);
            timerEl.textContent = `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
            if (s >= 180) { try { mr.stop(); } catch {} recBtn.textContent = tr("● 开始录音"); }
          }, 500);
          recBtn.textContent = tr("■ 停止录音");
          setStatus(vStatus, tr("正在录音…再点一次「停止录音」结束"));
        } catch (err) {
          setStatus(vStatus, `${tr("无法使用麦克风")}: ${err?.message || err}（${tr("可改用选择音频文件")}）`, true);
        }
      };

      pickAudio.onclick = () => audioFile.click();
      audioFile.onchange = async () => {
        const f = audioFile.files?.[0];
        audioFile.value = "";
        if (!f) return;
        try {
          const dataUrl = await fileToDataURL(f);
          setAudioReady(dataUrl, f.name || "audio.mp3", "");
          setStatus(vStatus, `${tr("已选择音频")}: ${f.name}`);
          transcript.value = "";
        } catch { setStatus(vStatus, tr("读取音频失败"), true); }
      };

      transBtn.onclick = async () => {
        const c = ensureCfg();
        if (!c) return;
        if (!audioDataUrl) { setStatus(vStatus, tr("请先录音或选择音频文件"), true); return; }
        transBtn.disabled = true;
        const old = transBtn.textContent;
        transBtn.textContent = tr("识别中…");
        setStatus(vStatus, tr("正在把语音交给 AI 转文字，请稍候…"));
        try {
          const text = await api.aiTranscribe(c, audioDataUrl, audioName || "audio.webm", "zh");
          transcript.value = text || "";
          vInsert.disabled = !transcript.value.trim();
          tidyBtn.disabled = !transcript.value.trim();
          setStatus(vStatus, text ? tr("识别完成，可修改后插入笔记") : tr("没有识别到文字"));
          if (!text) toast(tr("没有识别到文字"), "err");
        } catch (err) {
          setStatus(vStatus, `${tr("识别失败")}: ${err?.message || err}`, true);
        }
        transBtn.textContent = old;
        transBtn.disabled = !audioDataUrl;
      };

      tidyBtn.onclick = async () => {
        const c = ensureCfg();
        if (!c) return;
        const raw = transcript.value.trim();
        if (!raw) return;
        tidyBtn.disabled = true;
        const old = tidyBtn.textContent;
        tidyBtn.textContent = tr("整理中…");
        setStatus(vStatus, tr("正在把转写整理成笔记…"));
        try {
          const out = await api.aiChat(c, VOICE_SYS, raw, 1400);
          transcript.value = out;
          setStatus(vStatus, tr("已整理，可修改后插入笔记"));
        } catch (err) {
          setStatus(vStatus, `${tr("整理失败")}: ${err?.message || err}`, true);
        }
        tidyBtn.textContent = old;
        tidyBtn.disabled = !transcript.value.trim();
      };

      transcript.oninput = () => {
        const has = !!transcript.value.trim();
        vInsert.disabled = !has;
        tidyBtn.disabled = !has;
      };
      vInsert.onclick = () => {
        if (insertAsBlock(transcript.value)) { toast(tr("已插入当前页"), "ok"); closeModal(); }
      };
    },
  });
}
