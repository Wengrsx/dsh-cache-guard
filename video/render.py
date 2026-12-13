"""Render frames for the dsh-cache-guard promo video.

Each scene is a pure function of time, drawn with Pillow at 1920x1080 and piped
to ffmpeg. Keeping scenes parametric means no per-frame bookkeeping and lets the
same code produce any duration.
"""

from __future__ import annotations

import math
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

W, H = 1920, 1080
FPS = 30

BG_TOP = (13, 35, 56)
BG_BOTTOM = (6, 16, 27)
INK = (232, 240, 248)
DIM = (138, 160, 180)
ACCENT = (79, 209, 197)
GOLD = (246, 224, 94)
RED = (248, 113, 113)
PANEL = (18, 44, 68)

FONT_DIR = Path("C:/Windows/Fonts")


def font(size: int, bold: bool = False) -> ImageFont.FreeTypeFont:
    name = "msyhbd.ttc" if bold else "msyh.ttc"
    return ImageFont.truetype(str(FONT_DIR / name), size)


MONO = ImageFont.truetype(str(FONT_DIR / "consola.ttf"), 30)
MONO_S = ImageFont.truetype(str(FONT_DIR / "consola.ttf"), 24)
MONO_L = ImageFont.truetype(str(FONT_DIR / "consola.ttf"), 40)


def lerp(a, b, t):
    return tuple(int(round(a[i] + (b[i] - a[i]) * t)) for i in range(3))


def ease_out(t: float) -> float:
    t = max(0.0, min(1.0, t))
    return 1 - (1 - t) ** 3


def ease_in_out(t: float) -> float:
    t = max(0.0, min(1.0, t))
    return t * t * (3 - 2 * t)


def backdrop() -> Image.Image:
    """Vertical gradient with a faint grid.

    The grid is drawn on an RGBA layer and composited, because ImageDraw on an
    RGB image ignores the alpha channel and would paint it solid white.
    """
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
    return img


def fade_in(t: float, start: float, dur: float = 0.5) -> float:
    return ease_out((t - start) / dur) if t >= start else 0.0


def center_text(d, y, text, f, fill, alpha=1.0):
    if alpha <= 0:
        return
    w = d.textlength(text, font=f)
    d.text(((W - w) / 2, y), text, font=f, fill=fill)


def subtitle(img: Image.Image, text: str, t: float, start: float, y: int = 944) -> Image.Image:
    """Reveal a narration line as an on-screen subtitle.

    The voice track was dropped because this machine has no usable Chinese male
    voice, so each line has to be readable on its own. The plate is composited
    through an RGBA layer: ImageDraw drops alpha on an RGB canvas and would paint
    it solid, hiding the text behind an opaque rectangle.

    `y` sits above the bottom edge on purpose — a player's progress bar and
    danmaku layer cover roughly the last 60 px, which would clip the line.
    """
    alpha = ease_out((t - start) / 0.6) if t >= start else 0.0
    if alpha <= 0:
        return img
    f = font(34)
    w = ImageDraw.Draw(img).textlength(text, font=f)
    pad_x, pad_y = 30, 14
    x0 = (W - w) / 2 - pad_x
    x1 = (W + w) / 2 + pad_x

    plate = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    pd = ImageDraw.Draw(plate)
    pd.rounded_rectangle(
        [x0, y - pad_y, x1, y + 54], radius=12,
        fill=(4, 12, 21, int(232 * alpha)),
        outline=(79, 209, 197, int(70 * alpha)),
        width=1,
    )
    out = Image.alpha_composite(img.convert("RGBA"), plate).convert("RGB")
    ImageDraw.Draw(out).text(
        ((W - w) / 2, y), text, font=f, fill=lerp(BG_BOTTOM, INK, alpha)
    )
    return out


def scene_title(t: float, dur: float) -> Image.Image:
    img = backdrop()
    d = ImageDraw.Draw(img)
    a = fade_in(t, 0.1, 0.8)
    sub = fade_in(t, 0.7, 0.8)

    # Three stacked bars echoing the icon, filling in sequence.
    bx, by, bw, gap = W / 2 - 150, 300, 300, 34
    for i, ratio in enumerate((1.0, 0.72, 0.36)):
        prog = ease_out((t - 0.2 - i * 0.22) / 0.7)
        if prog <= 0:
            continue
        h = 26
        y = by + i * (h + gap)
        d.rounded_rectangle(
            [bx, y, bx + bw, y + h], radius=h / 2,
            fill=lerp(BG_BOTTOM, ACCENT, (0.9 - i * 0.3) * prog),
        )

    if a > 0:
        f = font(96, bold=True)
        col = lerp(BG_BOTTOM, INK, a)
        center_text(d, 500, "cache-guard", f, col, a)
    if sub > 0:
        f2 = font(40)
        col2 = lerp(BG_BOTTOM, ACCENT, sub)
        center_text(d, 630, "看清每一次请求，为什么没吃到缓存", f2, col2, sub)
        f3 = font(28)
        col3 = lerp(BG_BOTTOM, DIM, sub)
        center_text(d, 700, "DSH 插件  ·  只观察 不改写", f3, col3, sub)
    return img


@dataclass
class Bar:
    label: str
    value: str
    color: tuple
    note: str


def scene_problem(t: float, dur: float) -> Image.Image:
    """The tools-drift table: small schema change, hit rate collapses."""
    img = backdrop()
    d = ImageDraw.Draw(img)
    head = fade_in(t, 0.1, 0.6)
    f_h = font(56, bold=True)
    if head > 0:
        center_text(d, 110, "工具 schema 变化几百字符", f_h, lerp(BG_BOTTOM, INK, head))

    sub = fade_in(t, 0.5, 0.6)
    if sub > 0:
        center_text(d, 190, "缓存命中率跌到个位数", font(36), lerp(BG_BOTTOM, RED, sub))

    rows = [
        ("26073  →  26466", "26.0%", RED),
        ("26466  →  27153", "25.5%", RED),
        ("27153  →  26760", "9.2%", RED),
    ]
    for i, (change, hit, col) in enumerate(rows):
        appear = fade_in(t, 1.0 + i * 0.35, 0.5)
        if appear <= 0:
            continue
        y = 320 + i * 130
        # Panel slides in from left.
        x0 = 300 - (1 - appear) * 80
        d.rounded_rectangle([x0, y, x0 + 1320, y + 100], radius=14, fill=PANEL)
        d.text((x0 + 44, y + 30), change, font=MONO, fill=lerp(BG_BOTTOM, INK, appear))
        d.text((x0 + 900, y + 28), hit, font=MONO_L, fill=lerp(BG_BOTTOM, col, appear))

    tail = fade_in(t, 2.4, 0.8)
    if tail > 0:
        center_text(d, 740, "tools 在 prompt 里比 system 更靠前 —— 它一变，后面全部作废",
                    font(34), lerp(BG_BOTTOM, INK, tail * 0.92))
    return img


def with_alpha(base: Image.Image, draw_fn) -> Image.Image:
    """Composite a translucent layer onto a base image.

    ImageDraw ignores alpha on an RGB canvas, so shapes that should be see-through
    (an empty track, a soft panel) are painted on their own RGBA layer first.
    """
    layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    draw_fn(ImageDraw.Draw(layer))
    return Image.alpha_composite(base.convert("RGBA"), layer).convert("RGB")


def scene_measure(t: float, dur: float) -> Image.Image:
    """Three-part split: reuse / invalid / new, with the identity spelled out."""
    img = backdrop()

    head = fade_in(t, 0.1, 0.6)
    if head > 0:
        d0 = ImageDraw.Draw(img)
        center_text(d0, 120, "拆开看：到底浪费了多少", font(56, bold=True), lerp(BG_BOTTOM, INK, head))

    parts = [
        ("reuseChars", "能命中缓存", ACCENT, 0.62),
        ("invalidChars", "本该命中却被打破", RED, 0.06),
        ("newChars", "首次进入，本来就没缓存", DIM, 0.32),
    ]
    bx, by, bw, bh = 260, 300, 1400, 90

    # Empty tracks first, as one translucent pass.
    def draw_tracks(painter):
        for i in range(len(parts)):
            appear = fade_in(t, 0.6 + i * 0.45, 0.6)
            if appear <= 0:
                continue
            y = by + i * 160
            painter.rounded_rectangle(
                [bx, y, bx + bw, y + bh], radius=bh / 2,
                fill=(44, 78, 110, int(150 * appear)),
            )

    img = with_alpha(img, draw_tracks)
    d = ImageDraw.Draw(img)

    for i, (name, desc, col, share) in enumerate(parts):
        appear = fade_in(t, 0.6 + i * 0.45, 0.6)
        if appear <= 0:
            continue
        y = by + i * 160
        w = bw * share * appear
        if w > 6:
            d.rounded_rectangle([bx, y, bx + w, y + bh], radius=bh / 2, fill=lerp(BG_BOTTOM, col, appear))
        d.text((bx, y - 46), name, font=MONO_S, fill=lerp(BG_BOTTOM, col, appear))
        d.text((bx + 340, y - 42), desc, font=font(26), fill=lerp(BG_BOTTOM, INK, appear * 0.85))

    idn = fade_in(t, 2.3, 0.8)
    if idn > 0:
        center_text(d, 770, "reuse + invalid + new  =  promptChars", font(40), lerp(BG_BOTTOM, INK, idn))
        center_text(d, 840, "只有 invalid 是浪费", font(34), lerp(BG_BOTTOM, GOLD, idn))
    return img


def scene_log(t: float, dur: float) -> Image.Image:
    """A real log line typed out, then decoded."""
    img = backdrop()
    d = ImageDraw.Draw(img)
    head = fade_in(t, 0.1, 0.6)
    if head > 0:
        center_text(d, 100, "每条请求一行", font(56, bold=True), lerp(BG_BOTTOM, INK, head))

    line = '{"kind":"append","hitRate":0.9979,"reuseChars":958196,'
    line2 = ' "invalidChars":0,"newChars":1300,"promptChars":959496}'
    typed = min(len(line), int((t - 0.4) * 90))
    typed2 = min(len(line2), max(0, int((t - 0.4) * 90) - len(line)))

    px, py = 180, 250
    d.rounded_rectangle([px - 30, py - 30, W - 150, py + 210], radius=16, fill=PANEL)
    if typed > 0:
        d.text((px, py), line[:typed], font=MONO_S, fill=ACCENT)
    if typed2 > 0:
        d.text((px, py + 44), line2[:typed2], font=MONO_S, fill=ACCENT)

    notes = [
        ("append", "历史只追加 → 旧前缀全复用", ACCENT, 2.0),
        ("invalidChars = 0", "没有本该命中却被打破的前缀", GOLD, 2.6),
        ("newChars = 1300", "新增内容，花了钱但不是白花", DIM, 3.2),
    ]
    for idx, (label, text, col, at) in enumerate(notes):
        appear = fade_in(t, at, 0.5)
        if appear <= 0:
            continue
        y = 520 + idx * 110
        d.text((210, y), label, font=MONO, fill=lerp(BG_BOTTOM, col, appear))
        d.text((210, y + 46), text, font=font(28), fill=lerp(BG_BOTTOM, INK, appear * 0.9))
    return img


def scene_guarantee(t: float, dur: float) -> Image.Image:
    """The observation-only guarantee, stated as four lines."""
    img = backdrop()
    d = ImageDraw.Draw(img)
    head = fade_in(t, 0.1, 0.6)
    if head > 0:
        center_text(d, 130, "只观察，不改写", font(64, bold=True), lerp(BG_BOTTOM, ACCENT, head))

    lines = [
        "请求对象只读，从不赋值",
        "chunk 原引用透传，不复制不改写",
        "不注册任何 tool —— 多一个就打断缓存",
        "诊断抛错时退化为纯透传",
    ]
    for i, text in enumerate(lines):
        appear = fade_in(t, 0.7 + i * 0.32, 0.5)
        if appear <= 0:
            continue
        y = 300 + i * 130
        x = 380 - (1 - appear) * 40
        d.ellipse([x - 34, y + 14, x - 6, y + 42], fill=lerp(BG_BOTTOM, GOLD, appear))
        d.text((x + 30, y), text, font=font(38), fill=lerp(BG_BOTTOM, INK, appear))

    foot = fade_in(t, 2.3, 0.8)
    if foot > 0:
        center_text(d, 820, "开启与关闭诊断，next() 收到的字节完全相同",
                    font(30), lerp(BG_BOTTOM, INK, foot * 0.8))
    return img


def scene_end(t: float, dur: float) -> Image.Image:
    img = backdrop()
    d = ImageDraw.Draw(img)
    a = fade_in(t, 0.1, 0.7)
    if a > 0:
        center_text(d, 300, "github.com/Wengrsx/dsh-cache-guard", font(58, bold=True),
                    lerp(BG_BOTTOM, INK, a))
    b = fade_in(t, 0.8, 0.7)
    if b > 0:
        center_text(d, 430, "MIT 协议  ·  219 项测试  ·  零依赖", font(36), lerp(BG_BOTTOM, ACCENT, b))
    c = fade_in(t, 1.5, 0.8)
    if c > 0:
        center_text(d, 560, "dsh plugin add dsh-cache-guard", font(32), lerp(BG_BOTTOM, GOLD, c))
    e = fade_in(t, 2.3, 0.8)
    if e > 0:
        center_text(d, 700, "别再猜钱花在哪儿了", font(34), lerp(BG_BOTTOM, INK, e * 0.85))
    return img


# Durations match the narration timing; subtitles appear partway into each scene.
SCENES = [
    (scene_title, 5.4, "缓存命中率上不去，钱花在哪了？"),
    (scene_problem, 6.6, "工具 schema 改几百字符，命中率掉到 9.2%"),
    (scene_measure, 6.4, "能复用的、被打破的、本来就没缓存的，是三回事"),
    (scene_log, 6.6, "每条请求一行日志，浪费多少 token 一目了然"),
    (scene_guarantee, 6.0, "它只观察，不改写。出错就退化成透传"),
    (scene_end, 5.0, "别再猜钱花在哪儿了"),
]


def main(out: Path) -> None:
    total = sum(d for _, d, _ in SCENES)
    frames = int(total * FPS)
    print(f"总时长 {total}s, {frames} 帧")

    proc = subprocess.Popen(
        [
            "ffmpeg", "-y", "-loglevel", "error",
            "-f", "rawvideo", "-pix_fmt", "rgb24",
            "-s", f"{W}x{H}", "-r", str(FPS), "-i", "-",
            "-c:v", "libx264", "-preset", "medium", "-crf", "20",
            "-pix_fmt", "yuv420p", "-movflags", "+faststart",
            str(out),
        ],
        stdin=subprocess.PIPE,
    )

    # A short dip to black between scenes keeps cuts from feeling abrupt.
    fade = 0.28

    for index, (fn, dur, line) in enumerate(SCENES):
        count = int(dur * FPS)
        for i in range(count):
            t = i / FPS
            frame = fn(t, dur)
            # Subtitles hold for most of the scene, leaving the tail clean.
            frame = subtitle(frame, line, t, start=0.9)
            # Fade from black at the start and to black at the end of each scene.
            edge = min(t, dur - t)
            if edge < fade:
                k = edge / fade
                frame = Image.blend(Image.new("RGB", (W, H), (0, 0, 0)), frame, ease_in_out(k))
            proc.stdin.write(frame.tobytes())
        print(f"  场景 {index + 1}/{len(SCENES)} 完成  ({dur}s)")

    proc.stdin.close()
    proc.wait()
    print(f"输出: {out}  ({out.stat().st_size / 1024 / 1024:.1f} MB)")


if __name__ == "__main__":
    main(Path(sys.argv[1] if len(sys.argv) > 1 else "promo.mp4"))
