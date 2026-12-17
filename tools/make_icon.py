"""Generate InkNote app icons (pure stdlib: zlib + struct)."""
import math, os, struct, zlib

OUT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "src-tauri", "icons")
os.makedirs(OUT, exist_ok=True)


def lerp(a, b, t):
    return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))


def rounded_rect(px, py, x0, y0, x1, y1, r):
    if px < x0 or px > x1 or py < y0 or py > y1:
        return False
    cx = min(max(px, x0 + r), x1 - r)
    cy = min(max(py, y0 + r), y1 - r)
    return (px - cx) ** 2 + (py - cy) ** 2 <= r * r


def seg_dist(px, py, ax, ay, bx, by):
    dx, dy = bx - ax, by - ay
    l2 = dx * dx + dy * dy
    t = 0.0 if l2 == 0 else max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / l2))
    return math.hypot(px - (ax + t * dx), py - (ay + t * dy))


def shade(x, y, n):
    """Return (r,g,b,a) for a point in a n x n icon (float coords)."""
    # palette: deep ink teal -> mint
    top = (18, 62, 66)
    bot = (45, 158, 143)
    t = min(1.0, max(0.0, (x / n) * 0.55 + (y / n) * 0.45))
    bg = lerp(top, bot, t)

    # rounded square body
    if not rounded_rect(x, y, n * 0.045, n * 0.045, n * 0.955, n * 0.955, n * 0.21):
        return (0, 0, 0, 0)

    # paper sheet
    if rounded_rect(x, y, n * 0.26, n * 0.20, n * 0.745, n * 0.80, n * 0.045):
        # subtle folded corner
        if x > n * 0.63 and y < n * 0.33:
            if (x - n * 0.63) + (n * 0.33 - y) < n * 0.11:
                return (206, 233, 228, 255)
        col = (247, 251, 250, 255)
        # 字母 N：左竖 + 右竖 + 对角斜线（家族风格：深青墨线）
        w = n * 0.040
        top_y, bot_y = n * 0.315, n * 0.685
        lx, rx = n * 0.360, n * 0.640
        v = (26, 96, 98, 255)
        if (abs(x - lx) < w and top_y - w < y < bot_y + w) or \
           (abs(x - rx) < w and top_y - w < y < bot_y + w):
            col = v
        elif seg_dist(x, y, lx, top_y, rx, bot_y) < w:
            col = v
        return col

    # pen stroke sweeping across bottom left
    d = seg_dist(x, y, n * 0.20, n * 0.72, n * 0.55, n * 0.90)
    if d < n * 0.038:
        return (255, 214, 120, 255)
    return (bg[0], bg[1], bg[2], 255)


def render(n, ss=3):
    """Supersampled render -> RGBA bytes."""
    acc = [[0.0, 0.0, 0.0, 0.0] for _ in range(n * n)]
    for sy in range(ss):
        for sx in range(ss):
            for y in range(n):
                for x in range(n):
                    px = x + (sx + 0.5) / ss
                    py = y + (sy + 0.5) / ss
                    r, g, b, a = shade(px, py, n)
                    i = y * n + x
                    acc[i][0] += r * a
                    acc[i][1] += g * a
                    acc[i][2] += b * a
                    acc[i][3] += a
    out = bytearray()
    k = ss * ss
    for i in range(n * n):
        r, g, b, a = acc[i]
        if a <= 0:
            out += bytes((0, 0, 0, 0))
        else:
            out += bytes((int(r / a), int(g / a), int(b / a), int(a / k)))
    return bytes(out)


def png(n):
    raw = render(n)
    stride = n * 4
    data = bytearray()
    for y in range(n):
        data.append(0)
        data += raw[y * stride:(y + 1) * stride]

    def chunk(tag, payload):
        c = tag + payload
        return struct.pack(">I", len(payload)) + c + struct.pack(">I", zlib.crc32(c) & 0xFFFFFFFF)

    ihdr = struct.pack(">IIBBBBB", n, n, 8, 6, 0, 0, 0)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr)
            + chunk(b"IDAT", zlib.compress(bytes(data), 9)) + chunk(b"IEND", b""))


sizes = {16: render(16), 32: render(32), 48: render(48), 64: render(64), 128: render(128), 256: render(256)}
cache = {}
for n in sizes:
    cache[n] = png(n)

# standalone pngs used by tauri bundle config
for name, n in (("32x32.png", 32), ("128x128.png", 128), ("128x128@2x.png", 256), ("icon.png", 256)):
    with open(os.path.join(OUT, name), "wb") as f:
        f.write(cache[n])

# multi-size ico with PNG payloads
entries = sorted(sizes)
head = struct.pack("<HHH", 0, 1, len(entries))
offset = 6 + 16 * len(entries)
dirs, blobs = b"", b""
for n in entries:
    blob = cache[n]
    dirs += struct.pack("<BBBBHHII", n if n < 256 else 0, n if n < 256 else 0, 0, 0, 1, 32, len(blob), offset)
    blobs += blob
    offset += len(blob)
with open(os.path.join(OUT, "icon.ico"), "wb") as f:
    f.write(head + dirs + blobs)

print("icons written:", sorted(os.listdir(OUT)))
