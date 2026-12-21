/* 墨云笔记网页剪藏 · 浏览器扩展弹窗（Manifest V3，无后台、无网络请求）
 * 流程：读取当前标签页（activeTab 授权）→ 注入脚本取页面 HTML / 选区 HTML →
 *       编码进剪贴板 text/html 的 <!--INKNOTE-CLIP:1:…--> 注释 → 墨云笔记里 Ctrl+V 生成页面。 */
const $ = (id) => document.getElementById(id);
const MARK = "INKNOTE-CLIP:1:";
let tab = null;

document.addEventListener("DOMContentLoaded", async () => {
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    tab = tabs[0];
    if (tab) {
      $("pageTitle").textContent = tab.title || "（无标题）";
      $("pageUrl").textContent = tab.url || "";
    }
    const ok = !!(tab && /^https?:\/\//i.test(tab.url || ""));
    if (!ok) {
      $("pageTitle").textContent = "当前页面不支持剪藏";
      $("pageUrl").textContent = "请切换到 http / https 网页，或刷新页面后再点扩展图标";
      $("clipPage").disabled = true;
      $("clipSelection").disabled = true;
    }
  } catch (e) {
    setStatus(`读取当前标签页失败：${e?.message || e}`, "err");
  }
  $("clipPage").onclick = () => doClip("page");
  $("clipSelection").onclick = () => doClip("selection");
});

function setStatus(msg, cls = "") {
  const el = $("status");
  el.className = `status ${cls}`;
  el.textContent = msg || "";
}

function escapeHtml(s) {
  return String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function toBase64Utf8(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

/** 在页面里执行（会被序列化注入到当前标签页，不能引用本文件其他变量） */
function grabPage(mode) {
  const BAD = "script,style,noscript,template,svg,canvas,iframe,object,embed,link[rel='preload']";
  const MAX = 6 * 1024 * 1024;
  try {
    const url = location.href;
    const docTitle = (document.title || "").trim();
    let title = docTitle;
    let html = "";
    if (mode === "selection") {
      const sel = window.getSelection();
      const text = sel ? String(sel) : "";
      if (!sel || sel.isCollapsed || !text.trim()) {
        return { error: "没有选中内容：请先在网页上用鼠标选中要剪藏的文字，再点「只剪藏选中的内容」" };
      }
      const box = document.createElement("div");
      box.appendChild(sel.getRangeAt(0).cloneContents());
      box.querySelectorAll(BAD).forEach((n) => n.remove());
      const h1 = document.querySelector("h1");
      if (h1 && (h1.innerText || "").trim()) title = h1.innerText.trim();
      const og = document.querySelector("meta[property='og:title']");
      if (og && og.content && (!h1 || h1.innerText.trim().length < 2)) title = og.content.trim();
      html = `<!doctype html><html><head><meta charset="utf-8"><title>${title.replace(/[<>&]/g, "")}</title></head><body><article>${box.innerHTML}</article></body></html>`;
    } else {
      const og = document.querySelector("meta[property='og:title']");
      if (og && og.content && og.content.trim()) title = og.content.trim();
      const root = document.documentElement.cloneNode(true);
      root.querySelectorAll(BAD).forEach((n) => n.remove());
      // 去掉注释（含条件注释）与内联事件，减小体积
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_COMMENT);
      const comments = [];
      while (walker.nextNode()) comments.push(walker.currentNode);
      comments.forEach((n) => n.remove());
      html = `<!doctype html>${root.outerHTML}`;
    }
    if (html.length > MAX) {
      return { error: "页面太大（超过 6MB），请改用「只剪藏选中的内容」" };
    }
    return { title: title || docTitle || "", url, html };
  } catch (e) {
    return { error: `读取页面失败：${e?.message || e}` };
  }
}

async function copyHtml(html, text) {
  try {
    await navigator.clipboard.write([
      new ClipboardItem({
        "text/html": new Blob([html], { type: "text/html" }),
        "text/plain": new Blob([text], { type: "text/plain" }),
      }),
    ]);
    return true;
  } catch {}
  // 兜底：copy 事件写入两种格式
  return await new Promise((resolve) => {
    let done = false;
    const onCopy = (e) => {
      try {
        e.clipboardData.setData("text/html", html);
        e.clipboardData.setData("text/plain", text);
        e.preventDefault();
        done = true;
      } catch {}
    };
    document.addEventListener("copy", onCopy, true);
    let ok = false;
    try { ok = document.execCommand("copy"); } catch {}
    document.removeEventListener("copy", onCopy, true);
    resolve(ok || done);
  });
}

async function doClip(mode) {
  if (!tab || !/^https?:\/\//i.test(tab.url || "")) { setStatus("当前页面不支持剪藏（仅支持 http / https 网页）", "err"); return; }
  const bPage = $("clipPage"), bSel = $("clipSelection");
  bPage.disabled = true; bSel.disabled = true;
  setStatus(mode === "selection" ? "正在读取选中的内容…" : "正在读取当前网页…");
  try {
    const out = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: grabPage, args: [mode] });
    const data = out && out[0] && out[0].result;
    if (!data || data.error) { setStatus(data?.error || "没有拿到网页内容，请刷新页面后重试", "err"); return; }
    const payload = {
      v: 1, mode,
      title: data.title || tab.title || "",
      url: data.url || tab.url || "",
      html: data.html,
      withImages: !!$("withImages").checked,
    };
    const b64 = toBase64Utf8(JSON.stringify(payload));
    const markerHtml = `<!--${MARK}${b64}--><h1>${escapeHtml(payload.title)}</h1><p>${escapeHtml(payload.url)}</p>`;
    const plain = `${payload.title}\n${payload.url}`;
    const ok = await copyHtml(markerHtml, plain);
    if (!ok) { setStatus("复制失败：请确认浏览器允许写入剪贴板后重试（或再点一次按钮）", "err"); return; }
    const kb = Math.max(1, Math.round(data.html.length / 1024));
    setStatus(`已复制${mode === "selection" ? "选中内容" : "整页"}（约 ${kb} KB）。切到墨云笔记，在页面空白处按 Ctrl+V 即可生成剪藏页面。`, "ok");
  } catch (e) {
    setStatus(`剪藏失败：${e?.message || e}`, "err");
  } finally {
    if (tab && /^https?:\/\//i.test(tab.url || "")) { bPage.disabled = false; bSel.disabled = false; }
  }
}
