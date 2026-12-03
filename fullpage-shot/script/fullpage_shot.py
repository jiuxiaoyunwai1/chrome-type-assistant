#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
整页高清截图脚本 —— 直接调用本机已安装的 Chrome / Edge，macOS 与 Windows 通用。

安装依赖（只需一次，两个平台都一样）：
    python -m pip install playwright pillow
    # 用系统 Chrome / Edge 时【不需要】playwright install；
    # 若两者都没装，可再执行 playwright install chromium 作为兜底。

常用命令：
    python fullpage_shot.py https://example.com
    python fullpage_shot.py ./dist/index.html --dpr 3          # 3 倍图，本地 HTML 也支持
    python fullpage_shot.py ./dist/index.html --browser edge --width 1600 --dpr 2
    python fullpage_shot.py https://example.com --hide "#cookie-banner,.chat-widget"
    python fullpage_shot.py https://example.com --headed       # 先手动登录，回车后再截
    python fullpage_shot.py ./dist/index.html --pdf            # 改为输出矢量文字 PDF（不生成 PNG）
    python fullpage_shot.py ./dist/index.html --out ./shot.png # 指定输出文件

参数要点：
    --browser   chrome | edge | auto（默认 auto：Windows 先试 Chrome 再试 Edge，Mac 试 Chrome）
    --dpr       设备像素比，1~4，默认 2。1440 CSS 宽 + dpr 2 = 2880px 宽的 PNG
    --width     CSS 视口宽度，默认 1440；改它会影响响应式布局
    --out       输出路径（文件或目录）；默认保存到 ~/Downloads/<页面名>-<时间>-<dpr>x.png
    --pdf       改为输出单页长图 PDF（文字为矢量，放大不糊；此模式不生成 PNG）
    --hide      截图前隐藏元素的 CSS 选择器，逗号分隔
    --headed    有头模式，方便先登录；会等待你在终端按回车
    --wait      页面加载后的额外等待毫秒数，默认 800
    --no-scroll 跳过预滚动（预滚动用于触发懒加载图片）

已知限制：
    Chromium 单次截图最高约 16384 设备像素高。超过时脚本会自动分段截取并拼接；
    拼接依赖 Pillow。若分段失败，可降 --dpr 1、缩小 --width，或改用 --pdf。
"""

from __future__ import annotations

import argparse
import base64
import io
import platform
import re
import sys
from datetime import datetime
from pathlib import Path

# Chromium 单次 captureScreenshot 的设备像素高度上限约 16384，留出余量
MAX_DEVICE_PX = 15000


def to_url(target: str) -> str:
    """把 URL 或本地文件路径统一成可打开的 URL。"""
    if re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*://", target) or target.startswith("data:"):
        return target
    # 没写协议但明显是域名（example.com/path）时，自动补 https://
    if re.match(r"^[^\s/\\]+\.[a-zA-Z]{2,}([/?#].*)?$", target):
        return "https://" + target
    p = Path(target).expanduser().resolve()
    if not p.exists():
        raise SystemExit(f"[错误] 找不到文件：{p}")
    return p.as_uri()  # 自动处理空格、中文、Windows 盘符


def browser_candidates(choice: str) -> list[str | None]:
    """返回 Playwright 的 channel 列表；None 代表 Playwright 自带的 chromium。"""
    if choice == "chrome":
        return ["chrome"]
    if choice == "edge":
        return ["msedge"]
    if choice == "chromium":
        return [None]
    # auto
    if platform.system() == "Windows":
        return ["chrome", "msedge", None]
    return ["chrome", None]  # macOS / Linux


def launch_browser(p, channels, headed: bool):
    last_err = None
    for ch in channels:
        label = ch or "bundled chromium"
        try:
            kw = {"headless": not headed}
            if ch:
                kw["channel"] = ch
            browser = p.chromium.launch(**kw)
            print(f"[信息] 使用浏览器：{label}")
            return browser
        except Exception as e:  # noqa: BLE001
            last_err = e
            print(f"[信息] {label} 启动失败，尝试下一个…")
    raise SystemExit(
        "[错误] 没有可用的浏览器。请安装 Chrome 或 Edge，"
        "或执行 `playwright install chromium`。\n"
        f"最后一次错误：{last_err}"
    )


def safe_name(s: str) -> str:
    s = re.sub(r"[\\/:*?\"<>|\r\n\t]+", "_", s).strip(" ._")
    return (s or "webpage")[:60]


def resolve_out(out_arg: str | None, title: str, dpr: float, ext: str) -> Path:
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    filename = f"{safe_name(title)}-{stamp}-{dpr:g}x.{ext}"
    if not out_arg:
        base = Path.home() / "Downloads"
        base.mkdir(parents=True, exist_ok=True)
        return base / filename
    p = Path(out_arg).expanduser()
    if p.is_dir() or out_arg.endswith(("/", "\\")):
        p.mkdir(parents=True, exist_ok=True)
        return p / filename
    p.parent.mkdir(parents=True, exist_ok=True)
    return p.with_suffix(f".{ext}")  # --out 给的路径后缀不对时自动纠正


def preload(page, width: int, wait_ms: int, no_scroll: bool):
    """等待字体、强制加载懒加载图片、滚动一遍让图片真正解码。"""
    page.add_style_tag(
        content="html{scrollbar-width:none!important}"
        "::-webkit-scrollbar{display:none!important}"
    )
    page.wait_for_timeout(wait_ms)
    try:
        page.evaluate("() => document.fonts.ready.then(() => true)")
    except Exception:  # noqa: BLE001
        pass
    page.evaluate(
        "() => document.querySelectorAll('img[loading=\"lazy\"]')"
        ".forEach(img => img.loading = 'eager')"
    )
    if not no_scroll:
        height = page.evaluate("() => document.body.scrollHeight")
        step = 700
        for y in range(0, height, step):
            page.evaluate("(y) => window.scrollTo(0, y)", y)
            page.wait_for_timeout(100)
        page.evaluate("() => window.scrollTo(0, 0)")
        page.wait_for_timeout(300)
    return page.evaluate(
        "() => ({ h: Math.max(document.documentElement.scrollHeight,"
        " document.body.scrollHeight) })"
    )["h"]


def capture_slices(ctx, page, page_h: float, width: int, dpr: float):
    """超长页面：用 CDP 分段截图并返回图片列表（每段高度控制在 15000 设备像素内）。

    注意：CDP 的 clip 截图输出尺寸 = CSS 尺寸 × clip.scale，与 context 的
    device_scale_factor 无关，所以这里必须把 scale 设成 dpr 才能和常规整页截图一致。
    """
    from PIL import Image

    cdp = ctx.new_cdp_session(page)
    slice_h = MAX_DEVICE_PX / dpr  # CSS 像素
    images = []
    y = 0.0
    while y < page_h:
        h = min(slice_h, page_h - y)
        res = cdp.send(
            "Page.captureScreenshot",
            {
                "format": "png",
                "fromSurface": True,
                "captureBeyondViewport": True,
                "clip": {"x": 0, "y": y, "width": width, "height": h, "scale": dpr},
            },
        )
        img = Image.open(io.BytesIO(base64.b64decode(res["data"]))).convert("RGB")
        images.append(img)
        y += h
        print(f"[信息] 分段 {len(images)}：y={int(y - h)}~{int(y)} CSS px")
    cdp.detach()
    return images


def stitch(images, path: Path):
    from PIL import Image

    total_h = sum(im.height for im in images)
    canvas = Image.new("RGB", (images[0].width, total_h), "white")
    y = 0
    for im in images:
        canvas.paste(im, (0, y))
        y += im.height
    canvas.save(path, "PNG", optimize=True)


def main():
    ap = argparse.ArgumentParser(
        description="整页高清截图（Chrome / Edge，macOS + Windows）",
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    ap.add_argument("target", help="网页 URL 或本地 HTML 文件路径")
    ap.add_argument("--browser", choices=["auto", "chrome", "edge", "chromium"], default="auto")
    ap.add_argument("--dpr", type=float, default=2, help="设备像素比 1~4，默认 2")
    ap.add_argument("--width", type=int, default=1440, help="CSS 视口宽度，默认 1440")
    ap.add_argument("--viewport-height", type=int, default=900, help="CSS 视口高度，默认 900")
    ap.add_argument("--out", default=None, help="输出文件路径或目录")
    ap.add_argument("--pdf", action="store_true", help="输出单页长图 PDF（矢量文字）")
    ap.add_argument("--hide", default="", help="要隐藏的 CSS 选择器，逗号分隔")
    ap.add_argument("--headed", action="store_true", help="有头模式，按回车后再截图")
    ap.add_argument("--wait", type=int, default=800, help="额外等待毫秒数，默认 800")
    ap.add_argument("--no-scroll", action="store_true", help="跳过预滚动")
    args = ap.parse_args()

    if not 1 <= args.dpr <= 4:
        raise SystemExit("[错误] --dpr 需在 1~4 之间")
    if args.pdf and args.headed:
        raise SystemExit("[错误] --pdf 需要无头模式，请勿与 --headed 同时使用")

    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        raise SystemExit("[错误] 缺少依赖，请先执行：python -m pip install playwright pillow")

    url = to_url(args.target)

    with sync_playwright() as p:
        browser = launch_browser(p, browser_candidates(args.browser), args.headed)
        try:
            ctx = browser.new_context(
                viewport={"width": args.width, "height": args.viewport_height},
                device_scale_factor=args.dpr,
                locale="zh-CN",
            )
            page = ctx.new_page()
            print(f"[信息] 打开：{url}")
            page.goto(url, wait_until="load", timeout=60000)
            if args.hide:
                page.add_style_tag(content=f"{args.hide} {{ display: none !important; }}")
            if args.headed:
                input("[提示] 需要登录或调整页面？处理完后按回车开始截图…")
            page_h = preload(page, args.width, args.wait, args.no_scroll)
            title = page.title() or Path(args.target).stem or "webpage"
            device_h = page_h * args.dpr
            print(f"[信息] 页面高度 {int(page_h)} CSS px → 约 {int(device_h)} 设备像素，dpr={args.dpr}")

            if args.pdf:
                pdf_path = resolve_out(args.out, title, args.dpr, "pdf")
                page.pdf(
                    path=str(pdf_path),
                    width=f"{args.width}px",
                    height=f"{int(page_h)}px",
                    print_background=True,
                    margin={"top": "0", "right": "0", "bottom": "0", "left": "0"},
                    prefer_css_page_size=False,
                )
                print(f"[完成] PDF：{pdf_path}")
                return

            png_path = resolve_out(args.out, title, args.dpr, "png")
            if device_h <= MAX_DEVICE_PX:
                page.screenshot(path=str(png_path), full_page=True, scale="device")
            else:
                print("[信息] 页面超过单次截图上限，改为分段截取并拼接…")
                images = capture_slices(ctx, page, page_h, args.width, args.dpr)
                stitch(images, png_path)

            from PIL import Image

            with Image.open(png_path) as im:
                w, h = im.size
            size_mb = png_path.stat().st_size / 1024 / 1024
            print(f"[完成] PNG：{png_path}")
            print(f"[完成] 尺寸 {w} x {h} px，{size_mb:.2f} MB")
        finally:
            browser.close()


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("\n已取消")
        sys.exit(130)
