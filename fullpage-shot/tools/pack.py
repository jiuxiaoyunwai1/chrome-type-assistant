#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把合并后的 chrome-type-assistant/ 扩展重新打包成可加载 / 可发布的 zip。

用法：python tools/pack.py
输出：dist/chrome-type-assistant-extension.zip
"""

from pathlib import Path
import zipfile

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT.parent / "chrome-type-assistant"
OUT_DIR = ROOT / "dist"
OUT = OUT_DIR / "chrome-type-assistant-extension.zip"
PREFIX = "chrome-type-assistant"

SKIP_NAMES = {".DS_Store", "Thumbs.db", "__pycache__"}


def main() -> None:
    if not (SRC / "manifest.json").is_file():
        raise SystemExit(f"[错误] 找不到 {SRC / 'manifest.json'}")
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    files = sorted(
        p for p in SRC.rglob("*")
        if p.is_file() and p.name not in SKIP_NAMES
    )
    with zipfile.ZipFile(OUT, "w", zipfile.ZIP_DEFLATED) as z:
        for p in files:
            z.write(p, f"{PREFIX}/{p.relative_to(SRC).as_posix()}")
    print(f"[完成] {OUT}")
    print(f"[完成] {len(files)} 个文件，{OUT.stat().st_size / 1024:.1f} KB")
    for p in files:
        print("  " + p.relative_to(SRC).as_posix())


if __name__ == "__main__":
    main()
