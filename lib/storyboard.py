#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Turn an animated GIF into a labelled contact sheet for a single-image model input.

The sheet is read left-to-right, top-to-bottom in time order.  Every cell has
the original frame number and its start time.  The source GIF is never edited.
"""
import argparse
import io
import json
import math
import os
import sys

from PIL import Image, ImageDraw, ImageFont, ImageOps

MAX_SHOWN = 12
STORY_VERSION = 2


def load_font(size, bold=False):
    windir = os.environ.get("WINDIR", r"C:\Windows")
    names = ["arialbd.ttf", "arial.ttf"] if bold else ["arial.ttf", "segoeui.ttf"]
    for name in names:
        try:
            return ImageFont.truetype(os.path.join(windir, "Fonts", name), max(8, int(size)))
        except Exception:
            pass
    try:
        return ImageFont.load_default(size=max(8, int(size)))
    except Exception:
        return ImageFont.load_default()


def choose_indices(total, limit):
    if total <= limit:
        return list(range(total))
    return [int(round(k * (total - 1) / (limit - 1))) for k in range(limit)]


def render_sheet(gif_path, max_w, max_h, max_bytes):
    im = Image.open(gif_path)
    total = int(getattr(im, "n_frames", 1) or 1)
    # 2026-12-23: 大 GIF 护栏——先看帧数和单帧像素，太大就退回原图首帧，别为读时长把内存吃穿。
    if total > 1200 or (im.width * im.height) > 16_000_000:
        return {"animated": False, "frames_total": total, "total_ms": 0, "too_big": True}, None
    durations = []
    starts = []
    acc = 0
    for i in range(total):
        im.seek(i)
        starts.append(acc)
        d = int(im.info.get("duration", 100) or 0)
        durations.append(d)
        acc += d
    total_ms = acc

    if total <= 1:
        return {"animated": False, "frames_total": total, "total_ms": total_ms}, None

    idx = choose_indices(total, MAX_SHOWN)
    shown = len(idx)
    cols = 1 if shown == 1 else (2 if shown <= 4 else (3 if shown <= 9 else 4))
    rows = int(math.ceil(shown / cols))

    # Fit all cells inside the model request target.  A hard cap keeps one
    # chat GIF from eating a silly amount of vision tokens while still leaving
    # enough resolution for small cartoon frames.
    # Tiny emoticons (88x88) are still worth enlarging for a readable 3x4
    # sheet; the route accepts our replacement at this size even though its
    # original target was only the source's 88px.  Cap large GIFs at 1200.
    cap = min(1200, max(720, int(max_w), int(max_h)))
    pad = 12
    gap = 8
    title_h = 28 if cap >= 520 else 20
    label_h = 22 if cap >= 520 else 15
    title_font = load_font(title_h - 10, bold=True)
    label_font = load_font(label_h - 7)

    # Pick a neutral canvas colour from the first shown frame's brightness.
    im.seek(idx[0])
    probe = im.convert("RGBA")
    flat = Image.alpha_composite(Image.new("RGBA", probe.size, (245, 247, 250, 255)), probe).convert("RGB")
    mean = ImageOps.grayscale(flat).resize((1, 1), Image.Resampling.BOX).getpixel((0, 0))
    if mean < 115:
        bg, cell_bg, ink = (24, 27, 34), (42, 46, 56), (235, 237, 240)
    else:
        bg, cell_bg, ink = (231, 235, 240), (248, 249, 251), (30, 36, 46)

    avail_w = max(20, cap - 2 * pad - gap * (cols - 1))
    avail_h = max(20, cap - 2 * pad - title_h - rows * label_h - gap * (rows - 1))
    cell = int(min(avail_w // cols, avail_h // rows, 300))
    cell = max(32, cell)

    canvas_w = 2 * pad + cols * cell + gap * (cols - 1)
    canvas_h = 2 * pad + title_h + rows * (cell + label_h) + gap * (rows - 1)
    canvas = Image.new("RGB", (canvas_w, canvas_h), bg)
    draw = ImageDraw.Draw(canvas)

    if total == shown:
        title = "GIF  |  %d frames  |  %.2fs  |  in time order" % (total, total_ms / 1000.0)
    else:
        title = "GIF  |  %d frames, %.2fs  |  %d sampled, in time order" % (total, total_ms / 1000.0, shown)
    draw.text((pad, pad - 2), title, font=title_font, fill=ink)

    for k, fi in enumerate(idx):
        col = k % cols
        row = k // cols
        x = pad + col * (cell + gap)
        y = pad + title_h + row * (cell + label_h + gap)
        draw.rectangle((x, y, x + cell - 1, y + cell - 1), fill=cell_bg)
        im.seek(fi)
        fr = im.convert("RGBA")
        scale = min(cell / max(1, fr.width), cell / max(1, fr.height))
        nw = max(1, int(round(fr.width * scale)))
        nh = max(1, int(round(fr.height * scale)))
        if (nw, nh) != fr.size:
            fr = fr.resize((nw, nh), Image.Resampling.LANCZOS)
        canvas.paste(fr, (x + (cell - nw) // 2, y + (cell - nh) // 2), fr)
        label = "#%02d  %.2fs" % (fi + 1, starts[fi] / 1000.0)
        draw.text((x + 2, y + cell + 2), label, font=label_font, fill=ink)

    # Encode under the route's byte budget: lower quality first, then shrink.
    for shrink in (1.0, 0.85, 0.72, 0.6, 0.5):
        pic = canvas
        if shrink < 1.0:
            pic = canvas.resize((max(1, int(canvas_w * shrink)), max(1, int(canvas_h * shrink))), Image.Resampling.LANCZOS)
        for quality in (85, 75, 65, 55):
            buf = io.BytesIO()
            pic.save(buf, "JPEG", quality=quality, optimize=True, progressive=False)
            data = buf.getvalue()
            if len(data) <= max_bytes:
                meta = {
                    "animated": True,
                    "frames_total": total,
                    "shown": shown,
                    "shown_indices": idx,
                    "starts_ms": [starts[i] for i in idx],
                    "total_ms": total_ms,
                    "v": STORY_VERSION,
                    "out_w": pic.width,
                    "out_h": pic.height,
                    "bytes": len(data),
                }
                return meta, data
    raise RuntimeError("could not encode storyboard under byte budget")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--gif", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--max-width", type=int, required=True)
    ap.add_argument("--max-height", type=int, required=True)
    ap.add_argument("--max-bytes", type=int, required=True)
    args = ap.parse_args()

    meta_path = args.out + ".json"
    if os.path.isfile(meta_path) and (os.path.isfile(args.out) or os.path.isfile(meta_path)):
        try:
            with open(meta_path, "r", encoding="utf-8") as f:
                cached = json.load(f)
            if cached.get("v") == STORY_VERSION and (not cached.get("animated", True) or os.path.isfile(args.out)):
                print(json.dumps(cached, ensure_ascii=True))
                return
        except Exception:
            pass

    meta, data = render_sheet(args.gif, args.max_width, args.max_height, args.max_bytes)
    os.makedirs(os.path.dirname(args.out), exist_ok=True)
    if data is not None:
        tmp = args.out + ".tmp-%d" % os.getpid()
        with open(tmp, "wb") as f:
            f.write(data)
        os.replace(tmp, args.out)
    tmp_meta = meta_path + ".tmp-%d" % os.getpid()
    with open(tmp_meta, "w", encoding="utf-8") as f:
        json.dump(meta, f, ensure_ascii=True)
    os.replace(tmp_meta, meta_path)
    print(json.dumps(meta, ensure_ascii=True))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        sys.stderr.write("storyboard failed: %s\n" % exc)
        sys.exit(1)
