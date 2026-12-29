/* 同步配置配对码：用 WebCrypto（PBKDF2-SHA256 + AES-256-GCM）把同步凭据加密成可粘贴文本。
   目的：换设备/换手机时不用重复找 COS SecretKey 或坚果云应用密码，同时避免密钥明文躺在聊天记录里。
   配对码（10 位、去掉易混字符）作为口令单独传输；配对串格式：INKPAIR1.<salt>.<iv>.<ciphertext>（base64url）。 */

const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // 去掉易混的 0/O、1/I/L
const ITERATIONS = 210000;
const enc = new TextEncoder();
const dec = new TextDecoder();

function b64u(bytes) {
  const a = new Uint8Array(bytes);
  let s = "";
  for (let i = 0; i < a.length; i++) s += String.fromCharCode(a[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function unb64u(str) {
  const s = atob(String(str).replace(/-/g, "+").replace(/_/g, "/"));
  const a = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) a[i] = s.charCodeAt(i);
  return a;
}

export function normalizeCode(code) {
  return String(code || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/** 生成 10 位配对码（XXXXX-XXXXX），约 49 bit 熵；仅作一次性传输口令 */
export function randomPairCode() {
  const r = new Uint8Array(10);
  crypto.getRandomValues(r);
  let out = "";
  for (let i = 0; i < r.length; i++) out += ALPHABET[r[i] % ALPHABET.length];
  return `${out.slice(0, 5)}-${out.slice(5)}`;
}

async function deriveKey(code, salt) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error("当前环境不支持 WebCrypto，无法生成/导入配对码");
  const base = await subtle.importKey("raw", enc.encode(normalizeCode(code)), "PBKDF2", false, ["deriveKey"]);
  return subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: ITERATIONS, hash: "SHA-256" },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

export async function createPairing(payload) {
  const code = randomPairCode();
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(code, salt);
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(JSON.stringify(payload)));
  return { code, blob: `INKPAIR1.${b64u(salt)}.${b64u(iv)}.${b64u(ct)}` };
}

/** 把配对码与配对串合成一段配对文本（INKPAIR2.<配对码>.<INKPAIR1.…>）：
 *  新设备只粘贴一段就能导入，不用分别抄配对码和配对串。
 *  配对码仍只用于本地解密，不会让配对串在没有配对码时更易读。 */
export function packPairing(code, blob) {
  const c = normalizeCode(code);
  const b = String(blob || "").trim();
  if (!c || !b) throw new Error("配对码或配对串为空");
  return `INKPAIR2.${c}.${b}`;
}

/** 解析配对文本：支持 INKPAIR2（含配对码）与旧的 INKPAIR1 配对串（无配对码）。 */
export function unpackPairing(text) {
  const t = String(text || "").trim();
  if (t.startsWith("INKPAIR2.")) {
    const parts = t.split(".");
    const code = parts[1] || "";
    const blob = parts.slice(2).join(".");
    if (!code || !blob.startsWith("INKPAIR1.")) throw new Error("配对文本格式不对");
    return { code, blob };
  }
  if (t.startsWith("INKPAIR1.")) return { code: "", blob: t };
  throw new Error("配对文本格式不对（应以 INKPAIR2. 或 INKPAIR1. 开头）");
}

export async function openPairing(codeInput, blob) {
  const parts = String(blob || "").trim().split(".");
  if (parts.length !== 4 || parts[0] !== "INKPAIR1") throw new Error("配对串格式不对（应以 INKPAIR1. 开头）");
  const salt = unb64u(parts[1]);
  const iv = unb64u(parts[2]);
  const ct = unb64u(parts[3]);
  const key = await deriveKey(codeInput, salt);
  let pt;
  try {
    pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct);
  } catch {
    throw new Error("配对码不对或配对串已损坏");
  }
  return JSON.parse(dec.decode(pt));
}
