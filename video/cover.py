"""Render the cover image for the Bilibili upload.

Bilibili shows covers at a wide aspect; 16:9 at 1920x1080 is safe for both the
list thumbnail and the player poster.
"""

from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

W, H = 1920, 1080
FONT_DIR = Path("C:/Windows/Fonts")

BG_TOP = (13, 35, 56)
BG_BOTTOM = (6, 16, 27)
INK = (232, 240, 248)
ACCENT = (79, 209, 197)
GOLD = (246, 224, 94)
RED = (248, 113, 113)


def font(size, bold=False):
    return ImageFont.truetype(str(FONT_DIR / ("msyhbd.ttc" if bold else "msyh.ttc")), size)


def mono(size):
    return ImageFont.truetype(str(FONT_DIR / "consola.ttf"), size)


def lerp(a, b, t):
    return tuple(int(round(a[i] + (b[i] - a[i]) * t)) for i in range(3))


img = Image.new("RGB", (W, H), BG_TOP)
d = ImageDraw.Draw(img)
for y in range(H):
    d.line([(0, y), (W, y)], fill=lerp(BG_TOP, BG_BOTTOM, y / H))

grid = Image.new("RGBA", (W, H), (0, 0, 0, 0))
gd = ImageDraw.Draw(grid)
for x in range(0, W, 80):
    gd.line([(x, 0), (x, H)], fill=(255, 255, 255, 9))
for y in range(0, H, 80):
    gd.line([(0, y), (W, y)], fill=(255, 255, 255, 9))
img = Image.alpha_composite(img.convert("RGBA"), grid).convert("RGB")
d = ImageDraw.Draw(img)

# Left column: title stack.
d.text((120, 300), "缓存命中率", font=font(76, True), fill=INK)
d.text((120, 396), "为什么上不去", font=font(76, True), fill=INK)

d.rounded_rectangle([120, 520, 700, 590], radius=35, fill=(30, 62, 90))
d.text((150, 535), "dsh-cache-guard", font=mono(34), fill=ACCENT)

d.text((120, 640), "看清每一次请求的浪费", font=font(40), fill=INK)
d.text((120, 706), "只观察 · 不改写 · 零依赖", font=font(34), fill=lerp(BG_BOTTOM, INK, 0.7))

# Right column: the hit-rate collapse table, the hook of the video.
rows = [("26073 → 26466", "26.0%"), ("26466 → 27153", "25.5%"), ("27153 → 26760", "9.2%")]
base_y = 300
for i, (change, hit) in enumerate(rows):
    y = base_y + i * 130
    d.rounded_rectangle([880, y, 1800, y + 100], radius=14, fill=(18, 44, 68))
    d.text((920, y + 30), change, font=mono(30), fill=INK)
    d.text((1590, y + 26), hit, font=mono(40), fill=RED)

d.text((880, 730), "工具 schema 只改几百字符", font=font(34), fill=INK)
d.text((880, 786), "缓存就从 99% 掉到 9.2%", font=font(34), fill=GOLD)

img.save(Path(__file__).parent / "cover.png")
print("cover.png 已生成")
