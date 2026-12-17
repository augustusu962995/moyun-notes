# -*- coding: utf-8 -*-
"""把 Noto Sans SC 可变字体子集化为 woff2（常用汉字 + 拉丁 + 标点），供界面内嵌使用。"""
import io, os, subprocess, sys

SRC = r"C:/Windows/Fonts/NotoSansSC-VF.ttf"
OUT_DIR = r"D:/inknote/ui/fonts"
OUT = os.path.join(OUT_DIR, "noto-sc-vf.woff2")

# 常用字：GB2312 一级字表（3755 字）+ ASCII + 常用标点/符号
def gb2312_level1():
    chars = []
    # GB2312 一级汉字：区 16-55，位 1-94
    for qu in range(16, 56):
        for wei in range(1, 95):
            try:
                b = bytes([qu + 0xA0, wei + 0xA0])
                ch = b.decode("gb2312")
                if ch.strip():
                    chars.append(ch)
            except Exception:
                pass
    return "".join(chars)

text = ""
text += "".join(chr(c) for c in range(0x20, 0x7F))          # ASCII
text += "，。、；：？！“”‘’（）《》〈〉【】—…·～￥％＋－×÷＝"
text += "①②③④⑤⑥⑦⑧⑨⑩℃±≤≥≠√∑π→←↑↓★☆✓✗•§¶‰㎡"
text += gb2312_level1()

os.makedirs(OUT_DIR, exist_ok=True)
txt_path = os.path.join(OUT_DIR, "_subset_chars.txt")
io.open(txt_path, "w", encoding="utf-8").write(text)

py = sys.executable
cmd = [py, "-m", "fontTools.subset", SRC,
       f"--text-file={txt_path}",
       "--flavor=woff2",
       "--layout-features=*",
       "--name-IDs=*",
       "--drop-tables+=DSIG",
       f"--output-file={OUT}"]
r = subprocess.run(cmd, capture_output=True, text=True)
print("exit:", r.returncode)
if r.returncode != 0:
    print(r.stdout[-800:])
    print(r.stderr[-1500:])
else:
    print("woff2:", round(os.path.getsize(OUT) / 1024 / 1024, 2), "MB")
os.remove(txt_path)
