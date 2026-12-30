/* 通用工具 */

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

export const icon = (name, cls = "") =>
  `<svg class="${cls}"><use href="#i-${name}"/></svg>`;

export const uid = (p = "id") =>
  `${p}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

export const esc = (s = "") =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

export const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

export function debounce(fn, ms = 300) {
  let t;
  const wrapped = (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
  wrapped.flush = (...args) => {
    clearTimeout(t);
    fn(...args);
  };
  return wrapped;
}

export function fmtTime(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const p = (n) => String(n).padStart(2, "0");
  if (sameDay) return `今天 ${p(d.getHours())}:${p(d.getMinutes())}`;
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日 ${p(d.getHours())}:${p(d.getMinutes())}`;
  return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())}`;
}

export function fmtSize(bytes = 0) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0",
  hellip: "…", mdash: "—", ndash: "–", middot: "·", bull: "•",
  copy: "©", reg: "®", trade: "™", times: "×", divide: "÷", plusmn: "±",
  laquo: "«", raquo: "»", ldquo: "“", rdquo: "”", lsquo: "‘", rsquo: "’",
};

/** 解码 HTML 实体：数值实体与常见命名实体走纯字符串替换；
 *  仅当仍残留未知命名实体且文本很小时才用 textarea 兜底（不解析大段 HTML）。 */
function decodeEntities(s) {
  if (!s || s.indexOf("&") < 0) return s;
  const out = s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]{1,10});/g, (m, body) => {
    if (body[0] === "#") {
      const hex = body[1] === "x" || body[1] === "X";
      const code = hex ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return m;
      try { return String.fromCodePoint(code); } catch { return m; }
    }
    const v = ENTITIES[body] ?? ENTITIES[body.toLowerCase()];
    return v !== undefined ? v : m;
  });
  if (out.length < 20000 && /&[a-zA-Z][a-zA-Z0-9]{1,10};/.test(out)) {
    try {
      const ta = document.createElement("textarea");
      ta.innerHTML = out;
      return ta.value;
    } catch {}
  }
  return out;
}

/** HTML → 纯文本：纯字符串处理，不创建 DOM、不解析 innerHTML。
 *  数据里可能有几 MB 的文字块（内嵌 base64 图片等），旧实现每次 div.innerHTML = html
 *  都要让浏览器解析整段 HTML，拖慢搜索/镜像/面板刷新；现在只做标签剥离与实体解码。 */
export function stripHtml(html = "") {
  const s = String(html == null ? "" : html);
  if (!s) return "";
  if (s.indexOf("<") < 0) return decodeEntities(s).replace(/\u200b/g, "").trim();
  let t = s
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(div|p|li)>/gi, "\n")
    .replace(/<\/?[a-zA-Z!][^>"']*(?:(?:"[^"]*"|'[^']*')[^>"']*)*>/g, "");
  return decodeEntities(t).replace(/\u200b/g, "").trim();
}

export function toast(msg, kind = "") {
  const box = $("#toasts");
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.textContent = msg;
  box.appendChild(el);
  setTimeout(() => {
    el.style.transition = "opacity .25s";
    el.style.opacity = "0";
    setTimeout(() => el.remove(), 260);
  }, 2200);
}

/* 右键菜单 */
let lastMenuClose = 0;
/** 菜单刚因点击空白而关闭：这次点击不应该再触发“空白处新建块” */
export const menuJustClosed = (ms = 300) => Date.now() - lastMenuClose < ms;

export function showMenu(x, y, items) {
  const menu = $("#menu");
  menu.hidden = false;
  lastMenuClose = 0;
  // 菜单文案走 i18n（全局注入，避免模块循环依赖；未收录的原文保持原样）
  const tr = window.__tr || ((s) => s);
  menu.innerHTML = items
    .map((it, i) =>
      it === "-"
        ? `<div class="ctx-sep"></div>`
        : `<div class="ctx-item ${it.danger ? "danger" : ""}" data-i="${i}">${it.icon ? icon(it.icon) : ""}<span>${esc(tr(it.label))}</span>${it.dot ? '<i class="ctx-dot"></i>' : ""}</div>`
    )
    .join("");
  const w = menu.offsetWidth, h = menu.offsetHeight;
  menu.style.left = `${clamp(x, 8, innerWidth - w - 8)}px`;
  menu.style.top = `${clamp(y, 8, innerHeight - h - 8)}px`;
  menu.onclick = (e) => {
    const item = e.target.closest(".ctx-item");
    if (!item) return;
    menu.hidden = true;
    document.dispatchEvent(new Event("ink-menu-close"));
    const act = items[Number(item.dataset.i)];
    act?.run?.();
  };
  const off = (ev) => {
    if (!menu.contains(ev.target)) {
      menu.hidden = true;
      document.dispatchEvent(new Event("ink-menu-close"));
      lastMenuClose = Date.now();
      document.removeEventListener("pointerdown", off, true);
    }
  };
  setTimeout(() => document.addEventListener("pointerdown", off, true), 0);
}

let modalResolver = null;
export function openModal({ title, body, foot = "", wide = false, onMount }) {
  // 弹窗打开前收起所有浮层（格式弹层、右键菜单、多选对齐工具条），
  // 避免它们浮在设置/云同步等弹窗上方
  try { window.__inknoteCloseFmtUI?.(); } catch {}
  const menuEl = $("#menu");
  if (menuEl) menuEl.hidden = true;
  const searchOv = $("#search-overlay");
  if (searchOv) searchOv.hidden = true;
  const selBar = document.getElementById("sel-bar");
  if (selBar) selBar.hidden = true;
  const ov = $("#modal-overlay");
  const box = $("#modal");
  $("#modal-title").textContent = title;
  $("#modal-body").innerHTML = body;
  $("#modal-foot").innerHTML = foot;
  box.classList.toggle("wide", wide);
  ov.hidden = false;
  $("#modal-close").onclick = closeModal;
  ov.onclick = (e) => { if (e.target === ov) closeModal(); };
  onMount?.($("#modal-body"), $("#modal-foot"));
  return new Promise((res) => (modalResolver = res));
}
export function closeModal(val) {
  $("#modal-overlay").hidden = true;
  const r = modalResolver;
  modalResolver = null;
  r?.(val);
}

export function promptModal(title, value = "", placeholder = "") {
  return new Promise((resolve) => {
    openModal({
      title,
      body: `<input id="pm-input" class="btn" style="width:100%;font-size:14px;padding:9px 12px;outline:none" placeholder="${esc(placeholder)}" value="${esc(value)}" />`,
      foot: `<button class="btn" data-k="cancel">取消</button><button class="btn primary" data-k="ok">确定</button>`,
      onMount: (body, foot) => {
        const input = $("#pm-input", body);
        input.focus();
        input.select();
        const done = (v) => { closeModal(v); resolve(v); };
        const ok = () => { const v = input.value.trim(); if (v) done(v); };
        foot.querySelector('[data-k="ok"]').onclick = ok;
        foot.querySelector('[data-k="cancel"]').onclick = () => done(null);
        input.onkeydown = (e) => {
          if (e.key === "Enter") ok();
          if (e.key === "Escape") done(null);
        };
      },
    });
  });
}

export function confirmModal(title, html, okText = "确定", danger = false) {
  return new Promise((resolve) => {
    openModal({
      title,
      body: html,
      foot: `<button class="btn" data-k="cancel">取消</button><button class="btn ${danger ? "danger" : "primary"}" data-k="ok">${okText}</button>`,
      onMount: (body, foot) => {
        foot.querySelector('[data-k="ok"]').onclick = () => { closeModal(true); resolve(true); };
        foot.querySelector('[data-k="cancel"]').onclick = () => { closeModal(false); resolve(false); };
      },
    });
  });
}


/** 从正文里提炼一个像样的标题（离线、即时；不调用大模型）。
 *  规则：剥掉作者/日期前缀 → 优先从「为什么/如何…」疑问句里取 → 首行短句 → 首句自然截断。 */
export function suggestTitle(texts) {
  const raw = (texts || []).map((t) => String(t || "").replace(/\s+/g, " ").trim()).filter(Boolean);
  if (!raw.length) return "";
  let body = raw.join(" ");
  body = body.replace(/^(文|作者|来源|转载|原文)[\s/／:：|｜]*[^。！？]{0,28}?(?=\s|$)/u, "").trim();
  body = body.replace(/^\d{4}\s*[年\-/.]\s*\d{1,2}\s*[月\-/.]\s*\d{1,2}\s*日?\s*/u, "").trim();
  body = body.replace(/^文[\s/／|｜].{0,20}?\s+/u, "").trim();

  // 1) 疑问句最像标题：优先用整句（含主语），过长才从疑问词起截
  const sentences = body.split(/(?<=[。！？])/).map((x) => x.trim()).filter(Boolean);
  const qSentence = sentences.find((x) => /[？?]$/.test(x) && /(为什么|为何|怎么|怎样|如何|是否|难道|什么|该不该)/.test(x));
  if (qSentence) {
    let t = qSentence.replace(/[？?]$/, "").trim();
    if (t.length > 26) {
      const cut = t.replace(/^[^为怎何难什该]*(?=为什么|为何|怎么|怎样|如何|是否|难道|什么样|该怎么)/, "").trim();
      t = cut.length <= 26 ? cut : cut.slice(0, 24).replace(/[，、：:；\s]+$/, "") + "…";
    }
    if (t.length >= 6) return t;
  }
  // 2) 首个短句（像小标题）
  const firstClause = body.split(/[。！？；\n]/)[0].trim();
  if (firstClause.length >= 4 && firstClause.length <= 26) return firstClause;
  // 3) 首句在标点处截到 24 字内
  let cut = body.slice(0, 30);
  const m = cut.match(/^[\s\S]*[，、：:]/);
  if (m) cut = m[0].replace(/[，、：:]$/, "");
  cut = cut.slice(0, 24).replace(/[，、：:；\s]+$/, "");
  return cut ? cut + "…" : "";
}

/** 旧版表格数据里美式日期文本（M/D/YY 或 M/D/YYYY）→ 中文习惯的 YYYY-MM-DD。
 *  只认完整的「月/日/年」三段（可带时间），避免把分数、比例误改；其它文本原样返回。 */
export function normDateText(v) {
  const s = String(v ?? "");
  const m = /^\s*(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})(\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AaPp][Mm])?)?\s*$/.exec(s);
  if (!m) return s;
  let y = Number(m[3]);
  if (m[3].length === 2) y += y >= 70 ? 1900 : 2000;
  const mo = Number(m[1]), d = Number(m[2]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return s;
  const ymd = `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  const time = m[4] ? m[4].trim().replace(/\s*([AaPp])[Mm]\s*$/, (_, ap) => ` ${ap.toUpperCase()}M`) : "";
  return time ? `${ymd} ${time}` : ymd;
}
