# -*- coding: utf-8 -*-
"""从 CHANGELOG.md 生成前端内置的版本更新记录 ui/js/changelog.js。

用途：
  - 用户跨多个版本更新时（例如 v1.3.70 → v1.3.83），更新弹窗按版本依次列出沿途每个版本的说明；
  - 点击右上角版本号查看「更新内容」时，列出每个版本及其发布日期。

日期来源：CHANGELOG.md 版本标题行，例如 `## v1.3.83 · 2026-12-29`；
          标题里没写日期的版本，自动取该条目在 git 历史里首次出现的提交日期（没有 git 时留空）。

用法：
  python tools/gen_changelog.py
  （tools/release_gitee.py 发版时也会自动调用本函数重新生成）

只保留最近 MAX_ENTRIES 个版本，控制打包体积。
"""
import io
import json
import os
import re
import subprocess

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
SRC = os.path.join(ROOT, "CHANGELOG.md")
OUT = os.path.join(ROOT, "ui", "js", "changelog.js")
MAX_ENTRIES = 40

HEAD = """/* 内置版本更新记录（自动生成，请勿手改）
   ------------------------------------------------------------------
   来源：CHANGELOG.md，由 tools/gen_changelog.py 生成（发版脚本也会自动回写）。
   用途：跨多个版本更新时更新弹窗按版本列全；点右上角版本号查看「更新内容」。        */

export const CHANGELOG = [
"""

TAIL = "];\n"

_TITLE_RE = re.compile(
    r"^##\s+v?(\d+(?:\.\d+)+)\s*(?:[·\-—|(（]\s*(\d{4}-\d{2}-\d{2})\s*[)）]?)?\s*$"
)
_SECTION_RE = re.compile(r"^###\s*(新功能|改进|修复)\s*$")
_SECTIONS = ("新功能", "改进", "修复")


def _clean(block):
    """Markdown 列表 → 弹窗里显示的纯文本：去粗体/行内代码反引号，保留换行与条目。"""
    lines = []
    for raw in block.splitlines():
        line = raw.rstrip()
        s = line.strip()
        if not s:
            if lines and lines[-1] != "":
                lines.append("")
            continue
        s = re.sub(r"\*\*(.+?)\*\*", r"\1", s)
        s = s.replace("`", "")
        s = re.sub(r"\[([^\]]+)\]\(([^)]+)\)", r"\1（\2）", s)
        lines.append(s)
    while lines and lines[0] == "":
        lines.pop(0)
    while lines and lines[-1] == "":
        lines.pop()
    return "\n".join(lines)


def _parse_sections(block):
    """解析「新功能 / 改进 / 修复」三段；没有这些标题时返回空字典（兼容旧版本）。"""
    secs = {k: [] for k in _SECTIONS}
    cur_name = None
    found = False
    for raw in block.splitlines():
        line = raw.strip()
        ms = _SECTION_RE.match(line)
        if ms:
            cur_name = ms.group(1)
            found = True
            continue
        if cur_name and line.startswith("- "):
            item = re.sub(r"\*\*(.+?)\*\*", r"\1", line[2:].strip()).replace("`", "")
            item = re.sub(r"\[([^\]]+)\]\(([^)]+)\)", r"\1（\2）", item)
            if item:
                secs[cur_name].append(item)
    if not found:
        return {}
    return {k: v for k, v in secs.items() if v}


def _git_date(version):
    """取该版本条目在 git 历史中首次出现的提交日期（YYYY-MM-DD）；取不到返回空串。"""
    try:
        out = subprocess.run(
            ["git", "log", "-S", "## v%s" % version, "--format=%ad", "--date=short", "--", "CHANGELOG.md"],
            cwd=ROOT, capture_output=True, text=True, timeout=15,
        ).stdout.strip().splitlines()
        if out:
            return out[-1].strip()
    except Exception:
        pass
    return ""


def parse(text, fill_dates=True):
    entries = []
    cur = None
    cur_date = ""
    buf = []
    for line in text.splitlines():
        m = _TITLE_RE.match(line.strip())
        if m:
            if cur:
                entries.append((cur, cur_date, _clean("\n".join(buf)), "\n".join(buf)))
            cur = m.group(1)
            cur_date = m.group(2) or ""
            buf = []
        elif cur is not None:
            buf.append(line)
    if cur:
        entries.append((cur, cur_date, _clean("\n".join(buf)), "\n".join(buf)))
    out = []
    for v, d, n, raw in entries:
        if not n:
            continue
        if not d and fill_dates:
            d = _git_date(v)
        out.append((v, d, n, _parse_sections(raw)))
    return out[:MAX_ENTRIES]


def render(entries):
    rows = []
    for v, d, n, secs in entries:
        fields = ["version: %s" % json.dumps(v, ensure_ascii=False)]
        if d:
            fields.append("date: %s" % json.dumps(d))
        if secs:
            fields.append("sections: %s" % json.dumps(secs, ensure_ascii=False, separators=(",", ":")))
        fields.append("notes: %s" % json.dumps(n, ensure_ascii=False))
        rows.append("  { %s }," % ", ".join(fields))
    return HEAD + "\n".join(rows) + "\n" + TAIL


def generate(verbose=True):
    text = io.open(SRC, encoding="utf-8").read()
    entries = parse(text)
    if not entries:
        raise RuntimeError("CHANGELOG.md 里没有解析到版本条目")
    io.open(OUT, "w", encoding="utf-8", newline="\n").write(render(entries))
    if verbose:
        dated = sum(1 for _, d, _, _ in entries if d)
        grouped = sum(1 for _, _, _, secs in entries if secs)
        print("✔ 已生成 ui/js/changelog.js：%d 个版本（最新 v%s，带日期 %d 个，三段式 %d 个）"
              % (len(entries), entries[0][0], dated, grouped))
    return entries


if __name__ == "__main__":
    generate()
