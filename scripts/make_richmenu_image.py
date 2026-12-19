"""会員用リッチメニューの画像をつくる（2500×1686、2行×2列）。
契約前メニュー（LINE管理画面で作成）と同じ見た目：白地、深い緑の枠と仕切り、緑のアイコン、太字の黒い文字。
ボタンの並びは lib/richmenu.js の MEMBER_AREAS と同じ順（左上・右上・左下・右下）。

使い方: python3 scripts/make_richmenu_image.py  → assets/richmenu-member.png
必要なもの: pip install cairocffi pillow、Noto Sans CJK JP Bold
"""
import io
import math
import os

import cairocffi as cairo
from PIL import Image, ImageDraw, ImageFont

W, H = 2500, 1686
GREEN = (1 / 255, 83 / 255, 37 / 255)  # 契約前メニューの緑 #015325
BG = (253 / 255, 251 / 255, 250 / 255)
WHITE = (1, 1, 1)
TEXT = (28, 28, 28)
FONT = '/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc'
LINE_W = 28
OUT = os.path.join(os.path.dirname(__file__), '..', 'assets', 'richmenu-member.png')

LABELS = ['ジョブメドレー管理', '相談する', '会員ページ', '契約・担当者']
CENTERS = [(W / 4, H / 4), (W * 3 / 4, H / 4), (W / 4, H * 3 / 4), (W * 3 / 4, H * 3 / 4)]
ICON_DY = -110  # アイコンの中心（タイルの中心からの上下）
TEXT_DY = 205  # 文字の中心


def rounded_rect(ctx, x, y, w, h, r):
    ctx.new_sub_path()
    ctx.arc(x + w - r, y + r, r, -math.pi / 2, 0)
    ctx.arc(x + w - r, y + h - r, r, 0, math.pi / 2)
    ctx.arc(x + r, y + h - r, r, math.pi / 2, math.pi)
    ctx.arc(x + r, y + r, r, math.pi, 3 * math.pi / 2)
    ctx.close_path()


def person_path(ctx, cx, top, head_r, body_w, body_h):
    """頭（円）と肩（上が丸い台形）の形をつくる（塗るのは呼び出し側）"""
    ctx.new_sub_path()
    ctx.arc(cx, top + head_r, head_r, 0, 2 * math.pi)
    ctx.close_path()
    y0 = top + head_r * 2 + head_r * 0.35
    r = body_w / 2
    ctx.move_to(cx - r, y0 + body_h)
    ctx.line_to(cx - r, y0 + r * 0.9)
    ctx.curve_to(cx - r, y0 - r * 0.05, cx + r, y0 - r * 0.05, cx + r, y0 + r * 0.9)
    ctx.line_to(cx + r, y0 + body_h)
    ctx.close_path()


def person(ctx, cx, top, head_r, body_w, body_h):
    person_path(ctx, cx, top, head_r, body_w, body_h)
    ctx.fill()


def icon_briefcase(ctx, cx, cy):
    """ジョブメドレー管理：かばん（求人の仕事）"""
    ctx.set_source_rgb(*GREEN)
    ctx.set_line_width(30)
    rounded_rect(ctx, cx - 70, cy - 150, 140, 90, 26)
    ctx.stroke()
    rounded_rect(ctx, cx - 165, cy - 95, 330, 235, 36)
    ctx.fill()
    ctx.set_source_rgb(*WHITE)
    ctx.set_line_width(14)
    ctx.move_to(cx - 165, cy + 5)
    ctx.line_to(cx + 165, cy + 5)
    ctx.stroke()
    rounded_rect(ctx, cx - 34, cy - 22, 68, 54, 10)
    ctx.fill()


def icon_chat(ctx, cx, cy):
    """相談する：ふきだし"""
    ctx.set_source_rgb(*GREEN)
    rounded_rect(ctx, cx - 170, cy - 140, 340, 230, 80)
    ctx.fill()
    ctx.move_to(cx - 95, cy + 60)
    ctx.line_to(cx - 125, cy + 150)
    ctx.line_to(cx - 20, cy + 80)
    ctx.close_path()
    ctx.fill()
    ctx.set_source_rgb(*WHITE)
    for dx in (-80, 0, 80):
        ctx.arc(cx + dx, cy - 25, 24, 0, 2 * math.pi)
        ctx.fill()


def icon_page(ctx, cx, cy):
    """会員ページ：ページ（画面）と人"""
    ctx.set_source_rgb(*GREEN)
    ctx.set_line_width(26)
    x, y, w, h = cx - 170, cy - 140, 340, 280
    rounded_rect(ctx, x, y, w, h, 30)
    ctx.stroke()
    rounded_rect(ctx, x, y, w, 62, 30)
    ctx.fill()
    ctx.rectangle(x, y + 36, w, 26)
    ctx.fill()
    ctx.set_source_rgb(*WHITE)
    for i in range(3):
        ctx.arc(x + 42 + i * 38, y + 31, 10, 0, 2 * math.pi)
        ctx.fill()
    ctx.set_source_rgb(*GREEN)
    ctx.save()
    rounded_rect(ctx, x + 13, y + 62, w - 26, h - 75, 18)
    ctx.clip()
    person(ctx, cx, y + 84, 40, 150, 120)
    ctx.restore()


def icon_people(ctx, cx, cy):
    """契約・担当者：ふたり（前の人のまわりを地の色で縁取って、重なりを分ける）"""
    ctx.set_source_rgb(*GREEN)
    person(ctx, cx + 75, cy - 150, 52, 200, 150)
    person_path(ctx, cx - 70, cy - 120, 58, 230, 160)
    ctx.set_source_rgb(*BG)
    ctx.set_line_width(34)
    ctx.set_line_join(cairo.LINE_JOIN_ROUND)
    ctx.stroke_preserve()
    ctx.set_source_rgb(*GREEN)
    ctx.fill()


ICONS = [icon_briefcase, icon_chat, icon_page, icon_people]


def draw_shapes():
    surface = cairo.ImageSurface(cairo.FORMAT_RGB24, W, H)
    ctx = cairo.Context(surface)
    ctx.set_source_rgb(*BG)
    ctx.paint()
    ctx.set_source_rgb(*GREEN)
    ctx.set_line_width(LINE_W)
    half = LINE_W / 2
    rounded_rect(ctx, half + 6, half + 6, W - LINE_W - 12, H - LINE_W - 12, 64)
    ctx.stroke()
    ctx.move_to(W / 2, 6)
    ctx.line_to(W / 2, H - 6)
    ctx.move_to(6, H / 2)
    ctx.line_to(W - 6, H / 2)
    ctx.stroke()
    for (cx, cy), icon in zip(CENTERS, ICONS):
        icon(ctx, cx, cy + ICON_DY)
    buf = io.BytesIO()
    surface.write_to_png(buf)
    buf.seek(0)
    return Image.open(buf).convert('RGB')


def draw_labels(img):
    draw = ImageDraw.Draw(img)
    size = 118
    font = ImageFont.truetype(FONT, size, index=0)  # index 0 = Noto Sans CJK JP
    widest = max(draw.textlength(t, font=font) for t in LABELS)
    assert widest < W / 2 - 140, f'文字がタイルからはみ出します: {widest}'
    for (cx, cy), label in zip(CENTERS, LABELS):
        draw.text((cx, cy + TEXT_DY), label, font=font, fill=TEXT, anchor='mm')
    return img


def main():
    img = draw_labels(draw_shapes())
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    img.save(OUT, 'PNG')
    print(OUT, os.path.getsize(OUT), 'bytes', img.size)


if __name__ == '__main__':
    main()
