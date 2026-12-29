# -*- coding: utf-8 -*-
"""从 CHANGELOG.md 生成前端内置的版本更新记录 ui/js/changelog.js。

用途：用户跨多个版本更新时（例如 v1.3.70 → v1.3.79），更新弹窗需要把沿途每个
版本的更新说明都展示出来，而不是只显示最新版本那一条。

用法：
  python tools/gen_changelog.py
  （tools/release_gitee.py 发版时也会自动调用本函数重新生成）

只保留最近 MAX_ENTRIES 个版本，控制打包体积。
"""
import io
import json
import os
import re

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
SRC = os.path.join(ROOT, "CHANGELOG.md")
OUT = os.path.join(ROOT, "ui", "js", "changelog.js")
MAX_ENTRIES = 40

HEAD = """/* 内置版本更新记录（自动生成，请勿手改）
   ------------------------------------------------------------------
   来源：CHANGELOG.md，由 tools/gen_changelog.py 生成（发版脚本也会自动回写）。
   用途：跨多个版本更新时，更新弹窗按版本依次列出沿途所有更新说明。        */

export const CHANGELOG = [
"""

TAIL = "];\n"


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


def parse(text):
    entries = []
    cur = None
    buf = []
    for line in text.splitlines():
        m = re.match(r"^##\s+v?(\d+(?:\.\d+)+)\s*$", line.strip())
        if m:
            if cur:
                entries.append((cur, _clean("\n".join(buf))))
            cur = m.group(1)
            buf = []
        elif cur is not None:
            buf.append(line)
    if cur:
        entries.append((cur, _clean("\n".join(buf))))
    return [(v, n) for v, n in entries if n][:MAX_ENTRIES]


def render(entries):
    rows = []
    for v, n in entries:
        rows.append(
            "  { version: %s, notes: %s },"
            % (json.dumps(v, ensure_ascii=False), json.dumps(n, ensure_ascii=False))
        )
    return HEAD + "\n".join(rows) + "\n" + TAIL


def generate(verbose=True):
    text = io.open(SRC, encoding="utf-8").read()
    entries = parse(text)
    if not entries:
        raise RuntimeError("CHANGELOG.md 里没有解析到版本条目")
    io.open(OUT, "w", encoding="utf-8", newline="\n").write(render(entries))
    if verbose:
        print("✔ 已生成 ui/js/changelog.js：%d 个版本（最新 v%s）" % (len(entries), entries[0][0]))
    return entries


if __name__ == "__main__":
    generate()
