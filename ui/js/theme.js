/* 主题包（.inktheme.json / .inkpack.json）纯逻辑：令牌校验 + 应用自定义配色
   ------------------------------------------------------------------
   只接受十六进制颜色（#RGB / #RRGGBB / #RRGGBBAA），通过 CSSOM 写入
   document.documentElement 的 CSS 变量，绝不把字符串拼进 CSS 文本。 */

export const THEME_TOKENS = {
  primary: "--md-primary",
  onPrimary: "--md-on-primary",
  primaryContainer: "--md-primary-container",
  onPrimaryContainer: "--md-on-primary-container",
  primaryFixedDim: "--md-primary-fixed-dim",
  secondary: "--md-secondary",
  onSecondary: "--md-on-secondary",
  secondaryContainer: "--md-secondary-container",
  onSecondaryContainer: "--md-on-secondary-container",
  tertiary: "--md-tertiary",
  onTertiary: "--md-on-tertiary",
  tertiaryContainer: "--md-tertiary-container",
  onTertiaryContainer: "--md-on-tertiary-container",
  error: "--md-error",
  onError: "--md-on-error",
  errorContainer: "--md-error-container",
  onErrorContainer: "--md-on-error-container",
  surface: "--md-surface",
  surfaceDim: "--md-surface-dim",
  surfaceBright: "--md-surface-bright",
  surfaceContainerLowest: "--md-surface-container-lowest",
  surfaceContainerLow: "--md-surface-container-low",
  surfaceContainer: "--md-surface-container",
  surfaceContainerHigh: "--md-surface-container-high",
  surfaceContainerHighest: "--md-surface-container-highest",
  onSurface: "--md-on-surface",
  onSurfaceVariant: "--md-on-surface-variant",
  outline: "--md-outline",
  outlineVariant: "--md-outline-variant",
  inverseSurface: "--md-inverse-surface",
  inverseOnSurface: "--md-inverse-on-surface",
  inversePrimary: "--md-inverse-primary",
  muted: "--muted",
  gold: "--gold",
};

export const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

export function isHexColor(v) {
  return typeof v === "string" && HEX_COLOR_RE.test(v.trim());
}

export function activeCustomTheme(prefs) {
  const lib = Array.isArray(prefs?.themeLibrary) ? prefs.themeLibrary : [];
  const id = prefs?.customThemeId || "";
  if (!id) return null;
  return lib.find((t) => t && t.id === id) || null;
}

/** 清掉先前写入的内联主题变量（不删除用户自己其它内联样式） */
export function clearCustomTheme() {
  const st = document.documentElement?.style;
  if (!st) return;
  for (const varName of Object.values(THEME_TOKENS)) st.removeProperty(varName);
}

/** 按当前实际深浅模式应用自定义主题；没有主题时只清理变量 */
export function applyCustomTheme(prefs, actual) {
  clearCustomTheme();
  const t = activeCustomTheme(prefs);
  if (!t) {
    delete document.documentElement.dataset.customTheme;
    return;
  }
  document.documentElement.dataset.customTheme = t.id || "custom";
  const src = actual === "dark" ? t.dark || t.light : t.light || t.dark;
  if (!src) return;
  const st = document.documentElement.style;
  for (const [key, varName] of Object.entries(THEME_TOKENS)) {
    const v = src[key];
    if (isHexColor(v)) st.setProperty(varName, v.trim());
  }
}

/** 校验并规范化主题对象；不合法时抛出中文错误（由调用方 toast） */
export function sanitizeTheme(raw, index = 0) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("主题包格式不正确");
  if (raw.format && raw.format !== "inknote-theme") throw new Error("不是墨云主题包（format 应为 inknote-theme）");
  const clean = (p) => {
    if (!p || typeof p !== "object" || Array.isArray(p)) return {};
    const out = {};
    for (const key of Object.keys(THEME_TOKENS)) {
      if (p[key] == null || p[key] === "") continue;
      if (!isHexColor(p[key])) throw new Error(`颜色「${key}」不是合法十六进制颜色（例如 #1f7a6f）`);
      out[key] = p[key].trim().toLowerCase();
    }
    return out;
  };
  const light = clean(raw.light);
  const dark = clean(raw.dark);
  if (!Object.keys(light).length && !Object.keys(dark).length) {
    throw new Error("主题包里没有可用的颜色（需要 light 或 dark 调色板）");
  }
  const rawName = String(raw.name || "").trim().slice(0, 40);
  const name = rawName || `自定义主题 ${index + 1}`;
  let id = String(raw.id || "").trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
  if (!id) id = `t_${Math.random().toString(36).slice(2, 10)}`;
  return {
    format: "inknote-theme",
    version: 1,
    id,
    name,
    author: String(raw.author || "").trim().slice(0, 40),
    description: String(raw.description || raw.desc || "").trim().slice(0, 160),
    light,
    dark,
  };
}

/** 读取当前界面（内置或已应用）的完整令牌表，作为「导出当前主题」的调色板 */
export function readComputedPalette(mode) {
  const html = document.documentElement;
  const prev = html.dataset.theme || "light";
  html.dataset.theme = mode;
  const cs = getComputedStyle(html);
  const out = {};
  for (const [key, varName] of Object.entries(THEME_TOKENS)) {
    let v = (cs.getPropertyValue(varName) || "").trim();
    if (isHexColor(v)) out[key] = v.toLowerCase();
  }
  html.dataset.theme = prev;
  return out;
}
