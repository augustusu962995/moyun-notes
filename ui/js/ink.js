/* 手写工具：笔型 / 颜色 / 粗细 / 橡皮 + 悬浮工具条
   ------------------------------------------------------------------
   笔型参考主流笔记 App（GoodNotes / Noteshelf / Notability / 系统备忘录）
   的高频笔种：钢笔、圆珠笔、中性笔、铅笔、毛笔、荧光笔、橡皮。
   笔画数据结构（逐笔独立样式）：
     { pts:[[x,y,p?],...], tool:'pen', color:'#1c1c1e', width:3 }
   旧数据 [[x,y],...] 仍可读，按块的 b.color/b.width 渲染。                 */

import { S } from "./store.js";
import { $, esc } from "./util.js";

/* ---------------- 笔型定义 ---------------- */
export const PENS = [
  { id: "pen",        name: "钢笔",   hint: "压感墨迹，日常书写" },
  { id: "ballpoint",  name: "圆珠笔", hint: "粗细均匀，不受压力影响" },
  { id: "gel",        name: "中性笔", hint: "顺滑饱满，颜色浓郁" },
  { id: "pencil",     name: "铅笔",   hint: "颗粒质感，可轻擦" },
  { id: "brush",      name: "毛笔",   hint: "强压感，笔锋分明" },
  { id: "highlighter",name: "荧光笔", hint: "半透明，划重点" },
  { id: "eraser",     name: "橡皮",   hint: "擦除笔画" },
];

export const PEN_BY_ID = Object.fromEntries(PENS.map((p) => [p.id, p]));

/* 常用色板（全色盘之外的快捷色）；点最后一个色块打开系统全色盘 */
export const SWATCHES = [
  "#1c1c1e", "#ffffff", "#8e8e93", "#6d6d72",
  "#ff3b30", "#ff9500", "#ffcc00", "#34c759",
  "#00c7be", "#0a84ff", "#5e5ce6", "#af52de",
  "#ff2d55", "#a2845e", "#30d158", "#000000",
];

/* 当前工具状态（跨手写块复用） */
export function penState() {
  S.ink ||= { tool: "pen", color: "#1c1c1e", width: 3, size: 3 };
  return S.ink;
}

/* ---------------- 笔画渲染 ---------------- */

function isOldStroke(s) {
  return Array.isArray(s) && !(s && s.pts);
}

function normStroke(s, fallback) {
  if (isOldStroke(s)) {
    return { pts: s.map((p) => [p[0], p[1], 0.5]), tool: fallback.tool || "pen", color: fallback.color, width: fallback.width };
  }
  return {
    pts: s.pts || [],
    tool: PEN_BY_ID[s.tool] ? s.tool : "pen",
    color: s.color || fallback.color,
    width: s.width || fallback.width,
  };
}

/* 取fallback：块级颜色/宽度（旧块用） */
function blockFallback(b) {
  const ink = getComputedStyle(document.documentElement).getPropertyValue("--ink").trim() || "#16201e";
  return { color: b.color || ink, width: b.width || 2.2, tool: "pen" };
}

/* 把一条笔画画到 ctx。逐点用 lineWidth 变化模拟压感/笔锋。 */
function paintStroke(ctx, s, fb) {
  const st = normStroke(s, fb);
  const pts = st.pts;
  if (!pts.length) return;
  const tool = st.tool;
  const base = st.width;

  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.strokeStyle = st.color;
  ctx.fillStyle = st.color;

  if (tool === "eraser") { ctx.restore(); return; } // 橡皮是删除整笔，不绘制

  if (tool === "highlighter") {
    // 荧光笔：粗、半透明、平头、正片叠底（不遮挡下层文字）
    ctx.globalAlpha = 0.32;
    ctx.globalCompositeOperation = "multiply";
    ctx.lineCap = "butt";
    ctx.lineJoin = "round";
    ctx.lineWidth = Math.max(8, base * 3.4);
    ctx.beginPath();
    pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    if (pts.length === 1) ctx.lineTo(pts[0][0] + 0.1, pts[0][1]);
    ctx.stroke();
    ctx.restore();
    return;
  }

  if (tool === "pencil") {
    // 铅笔：略透明、细、带轻微颗粒（用低 alpha 叠两层偏移线模拟）
    ctx.globalAlpha = 0.55;
    ctx.lineWidth = Math.max(1, base * 0.9);
    ctx.beginPath();
    pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    if (pts.length === 1) ctx.lineTo(pts[0][0] + 0.1, pts[0][1]);
    ctx.stroke();
    ctx.globalAlpha = 0.22;
    ctx.beginPath();
    pts.forEach(([x, y], i) => (i ? ctx.lineTo(x + 0.6, y + 0.6) : ctx.moveTo(x + 0.6, y + 0.6)));
    ctx.stroke();
    ctx.restore();
    return;
  }

  if (tool === "ballpoint" || tool === "gel") {
    // 圆珠笔/中性笔：粗细恒定，不受压力影响；中性笔稍粗更饱和
    ctx.lineWidth = tool === "gel" ? base * 1.15 : Math.max(1, base * 0.8);
    if (tool === "gel") { ctx.globalAlpha = 0.95; ctx.shadowColor = st.color; ctx.shadowBlur = 0.4; }
    ctx.beginPath();
    pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    if (pts.length === 1) ctx.lineTo(pts[0][0] + 0.1, pts[0][1]);
    ctx.stroke();
    ctx.restore();
    return;
  }

  // 钢笔 / 毛笔：压感变宽。逐段画，宽度随压力 p（0..1）变化。
  const brush = tool === "brush";
  const minK = brush ? 0.18 : 0.55;   // 最小宽度系数
  const maxK = brush ? 1.65 : 1.15;   // 最大宽度系数
  const segW = (p) => base * (minK + (maxK - minK) * (Number.isFinite(p) ? Math.max(0, Math.min(1, p)) : 0.5));
  if (pts.length === 1) {
    ctx.beginPath();
    ctx.arc(pts[0][0], pts[0][1], segW(pts[0][2]) / 2, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    return;
  }
  for (let i = 1; i < pts.length; i++) {
    const [x0, y0, p0] = pts[i - 1];
    const [x1, y1, p1] = pts[i];
    ctx.lineWidth = segW((p0 + p1) / 2);
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y1);
    ctx.stroke();
  }
  ctx.restore();
}

/** 整块重绘：ctx 已 scale(dpr,dpr)：w/h 为 CSS 像素 */
export function paintAll(ctx, b, w, h, dpr = 1) {
  const fb = blockFallback(b);
  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  for (const s of b.strokes || []) paintStroke(ctx, s, fb);
  ctx.restore();
}

/* 取指针压力：触控笔用真实 pressure，鼠标/手指给中值 */
export function pressureOf(e) {
  const p = e.pressure;
  if (typeof p === "number" && p > 0 && e.pointerType === "pen") return p;
  return 0.5;
}

/* 橡皮命中：点到某条笔画即删除（对象级擦除，避免像素擦除的兼容问题） */
export function hitStroke(b, x, y, tolerance = 10) {
  const fb = blockFallback(b);
  const strokes = b.strokes || [];
  for (let i = strokes.length - 1; i >= 0; i--) {
    const st = normStroke(strokes[i], fb);
    const pts = st.pts;
    const t = Math.max(tolerance, st.width);
    for (let k = 0; k < pts.length; k++) {
      const [px, py] = pts[k];
      if (Math.abs(px - x) <= t && Math.abs(py - y) <= t) return i;
    }
  }
  return -1;
}

/* ---------------- 悬浮工具条 ---------------- */

let barEl = null;
let onColorChange = null;

function buildBar() {
  if (barEl) return barEl;
  barEl = document.createElement("div");
  barEl.id = "ink-toolbar";
  barEl.className = "ink-toolbar";
  barEl.hidden = true;
  document.body.appendChild(barEl);
  renderBar();
  return barEl;
}

function renderBar() {
  const st = penState();
  const pens = PENS.map((p) =>
    `<button class="ink-tool ink-pen ${st.tool === p.id ? "is-on" : ""}" data-tool="${p.id}" title="${p.name} · ${p.hint}">
       <svg viewBox="0 0 24 24" class="ink-ico">${penIcon(p.id)}</svg>
       <span>${p.name}</span>
     </button>`).join("");
  const sw = SWATCHES.map((c) =>
    `<button class="ink-swatch ${st.color.toLowerCase() === c.toLowerCase() ? "is-on" : ""}" data-color="${c}" style="--sw:${c}" title="${c}"></button>`).join("");
  barEl.innerHTML = `
    <div class="ink-row ink-pens">${pens}</div>
    <div class="ink-sep"></div>
    <div class="ink-row ink-colors">
      <div class="ink-swatches">${sw}</div>
      <label class="ink-custom" title="全色盘（任意颜色）">
        <input type="color" id="ink-color-input" value="${esc(st.color)}" />
        <span class="ink-rainbow"></span>
      </label>
    </div>
    <div class="ink-sep"></div>
    <div class="ink-row ink-sizes">
      ${[2, 3, 5, 8, 12].map((n) => `<button class="ink-size ${Number(st.width) === n ? "is-on" : ""}" data-width="${n}" title="${n}px">${n}</button>`).join("")}
    </div>`;

  barEl.querySelectorAll("[data-tool]").forEach((btn) => {
    btn.onclick = () => { st.tool = btn.dataset.tool; renderBar(); };
  });
  barEl.querySelectorAll("[data-color]").forEach((btn) => {
    btn.onclick = () => { st.color = btn.dataset.color; renderBar(); onColorChange?.(st.color); };
  });
  barEl.querySelectorAll("[data-width]").forEach((btn) => {
    btn.onclick = () => { st.width = Number(btn.dataset.width); renderBar(); };
  });
  const input = barEl.querySelector("#ink-color-input");
  if (input) {
    input.oninput = () => {
      st.color = input.value;
      barEl.querySelectorAll("[data-color]").forEach((b) =>
        b.classList.toggle("is-on", b.dataset.color.toLowerCase() === st.color.toLowerCase()));
      onColorChange?.(st.color);
    };
  }
}

function penIcon(id) {
  switch (id) {
    case "pen": return '<path d="M4 20l1.2-4.2L16 5a2 2 0 0 1 2.8 0L20 6.2a2 2 0 0 1 0 2.8L9.2 19.8z"/><path d="M14.5 6.5 17.5 9.5"/>';
    case "ballpoint": return '<path d="M4 20l1-3.5L15.5 6l2.5 2.5L7.5 19z"/><path d="M16 5.5 18.5 8"/>';
    case "gel": return '<path d="M4 20l1.2-4.2L16 5a2 2 0 0 1 2.8 0L20 6.2a2 2 0 0 1 0 2.8L9.2 19.8z"/><circle cx="18.5" cy="17" r="2"/>';
    case "pencil": return '<path d="M4 20h4L19 9l-3-3L5 17z"/><path d="M14 8l3 3"/>';
    case "brush": return '<path d="M6 20c0-3 2-4 3-6 1.5-3-1-5 2-8 2-2 5-2 6 0 1 2-1 4-2 6-1 2 0 4 2 6-3 1-6 2-11 2z"/>';
    case "highlighter": return '<path d="M4 17l9-10 4 4-9 10H4z"/><path d="M4 21h16"/>';
    case "eraser": return '<path d="M4 15l8-8 7 7-6 6H8z"/><path d="M9 20h11"/>';
    default: return '<path d="M4 20l1.2-4.2L16 5a2 2 0 0 1 2.8 0L20 6.2a2 2 0 0 1 0 2.8L9.2 19.8z"/>';
  }
}

/** 显示工具条：定位到手写块上方，贴近块但不遮挡 */
export function showInkBar(inkEl, onChange) {
  const bar = buildBar();
  onColorChange = onChange || null;
  bar.hidden = false;
  const place = () => {
    const r = inkEl.getBoundingClientRect();
    const w = bar.offsetWidth || 460;
    let left = r.left + r.width / 2 - w / 2;
    left = Math.max(8, Math.min(window.innerWidth - w - 8, left));
    let top = r.top - bar.offsetHeight - 10;
    if (top < 8) top = r.bottom + 10; // 上方空间不够就放下面
    bar.style.left = `${Math.max(8, left)}px`;
    bar.style.top = `${top}px`;
  };
  requestAnimationFrame(place);
  return place;
}

export function hideInkBar() {
  if (barEl) barEl.hidden = true;
}

export function refreshInkBar() {
  if (barEl && !barEl.hidden) renderBar();
}
