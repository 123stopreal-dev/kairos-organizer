#!/usr/bin/env python3
"""生成 Kairos 整理器的图标（Pillow）。

用法：
  python scripts/make_icons.py

输出：
  android/res/mipmap-*/ic_launcher.png
  android/res/mipmap-*/ic_launcher_round.png
  android/res/mipmap-*/ic_launcher_foreground.png
  docs/icon-preview.png
"""
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter

ROOT = Path(__file__).resolve().parent.parent
RES = ROOT / 'android' / 'res'
SS = 4  # 超采样倍数

# 以 432x432 的自适应画布为基准的构图（在 66dp 安全区内）
FRONT = (118, 156, 282, 300, 30)
BACK = (150, 132, 314, 276, 30)
SUN = (244, 192, 13)
MOUNTAINS = [(132, 280), (176, 220), (208, 250), (236, 228), (266, 280)]

BLUE = (10, 132, 255)
WHITE = (255, 255, 255)


def draw_stack(canvas, center, scale, shadow=True):
    """在 RGBA 画布的指定位置画卡片堆。scale 是 432 坐标系到画布的倍率。"""
    w, h = canvas.size
    d = ImageDraw.Draw(canvas, 'RGBA')

    def box(rect):
        l, t, r, b, _ = rect
        cx = (l + r) / 2 - 216
        cy = (t + b) / 2 - 216
        bw = (r - l) * scale
        bh = (b - t) * scale
        return (center[0] + cx * scale - bw / 2, center[1] + cy * scale - bh / 2,
                center[0] + cx * scale + bw / 2, center[1] + cy * scale + bh / 2)

    def radius(rect):
        return max(2, int(rect[4] * scale))

    # 柔和阴影
    if shadow:
        sh = Image.new('RGBA', canvas.size, (0, 0, 0, 0))
        sd = ImageDraw.Draw(sh)
        for rect, alpha in ((BACK, 80), (FRONT, 110)):
            x0, y0, x1, y1 = box(rect)
            off = max(2, int(5 * scale))
            sd.rounded_rectangle((x0, y0 + off, x1, y1 + off), radius=radius(rect),
                                 fill=(0, 0, 0, alpha))
        sh = sh.filter(ImageFilter.GaussianBlur(max(1.5, 7 * scale)))
        canvas.alpha_composite(sh)
        d = ImageDraw.Draw(canvas, 'RGBA')

    # 后面一张卡片
    x0, y0, x1, y1 = box(BACK)
    d.rounded_rectangle((x0, y0, x1, y1), radius=radius(BACK), fill=(255, 255, 255, 148))
    # 前面一张卡片
    x0, y0, x1, y1 = box(FRONT)
    d.rounded_rectangle((x0, y0, x1, y1), radius=radius(FRONT), fill=(255, 255, 255, 255))

    # 照片图标：太阳 + 山
    def p(x, y):
        return (center[0] + (x - 216) * scale, center[1] + (y - 216) * scale)

    sx, sy, sr = SUN
    cxp, cyp = p(sx, sy)
    r = sr * scale
    d.ellipse((cxp - r, cyp - r, cxp + r, cyp + r), fill=(10, 132, 255, 255))
    d.polygon([p(x, y) for x, y in MOUNTAINS], fill=(10, 132, 255, 255))


def gradient(size):
    """左上到右下的蓝色渐变。"""
    import numpy as np
    w = h = size
    yy, xx = np.mgrid[0:h, 0:w]
    t = ((xx + yy) / (w + h - 2)).astype('float32')
    start = np.array([11, 135, 255], dtype='float32')
    end = np.array([0, 80, 200], dtype='float32')
    rgb = start[None, None, :] * (1 - t[..., None]) + end[None, None, :] * t[..., None]
    arr = np.clip(rgb, 0, 255).astype('uint8')
    return Image.fromarray(arr, 'RGB').convert('RGBA')


def make_legacy(size, round_icon):
    n = size * SS
    img = gradient(n)
    mask = Image.new('L', (n, n), 0)
    md = ImageDraw.Draw(mask)
    if round_icon:
        md.ellipse((0, 0, n - 1, n - 1), fill=255)
    else:
        md.rounded_rectangle((0, 0, n - 1, n - 1), radius=int(n * 0.225), fill=255)
    img.putalpha(mask)
    stack = Image.new('RGBA', (n, n), (0, 0, 0, 0))
    content_scale = (size / 432.0) * (1.28 if round_icon else 1.42)
    draw_stack(stack, (n / 2, n / 2), content_scale * SS)
    img.alpha_composite(stack)
    return img.resize((size, size), Image.LANCZOS)


def make_foreground(size):
    n = size * SS
    canvas = Image.new('RGBA', (n, n), (0, 0, 0, 0))
    draw_stack(canvas, (n / 2, n / 2), (size / 432.0) * SS)
    return canvas.resize((size, size), Image.LANCZOS)


def main():
    densities = {'mdpi': 1, 'hdpi': 1.5, 'xhdpi': 2, 'xxhdpi': 3, 'xxxhdpi': 4}
    for name, mult in densities.items():
        folder = RES / f'mipmap-{name}'
        folder.mkdir(parents=True, exist_ok=True)
        legacy = int(48 * mult)
        fg = int(108 * mult)
        make_legacy(legacy, False).save(folder / 'ic_launcher.png')
        make_legacy(legacy, True).save(folder / 'ic_launcher_round.png')
        make_foreground(fg).save(folder / 'ic_launcher_foreground.png')
    docs = ROOT / 'docs'
    docs.mkdir(exist_ok=True)
    preview = make_legacy(384, False)
    # 附带一个圆角遮罩预览，方便检查自适应安全区
    bg = gradient(384 * SS).resize((384, 384), Image.LANCZOS)
    fg = make_foreground(384).resize((384, 384), Image.LANCZOS)
    preview = bg.copy()
    preview.alpha_composite(fg)
    mask = Image.new('L', (384, 384), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, 383, 383), radius=86, fill=255)
    preview.putalpha(mask)
    preview.save(docs / 'icon-preview.png')
    print('icons generated')


if __name__ == '__main__':
    main()
