# 整页高清截图 · FullPage Shot（命令行部分）

一套**纯本地**的网页整页长图工具。它的浏览器扩展部分已经融合进本仓库的 **`../chrome-type-assistant/`**（与「逐字录入助手」共用一个 MV3 扩展，弹窗里切换到「整页截图」标签即可使用），这里保留的是命令行脚本、测试页和打包工具。

| | 浏览器扩展 | 命令行脚本 |
|---|---|---|
| 位置 | `../chrome-type-assistant/` | 本目录 `script/fullpage_shot.py` |
| 平台 | Chrome / Edge（Windows / macOS） | Windows / macOS / Linux |
| 依赖 | 无（用系统已装浏览器） | Python + Playwright + Pillow |
| 适合 | 临时看到网页，点两下存图 | 批量、定时、接进构建流程 |
| 高清 | 1x / 2x / 3x | `--dpr 1~4` |
| 提示条 | 会出现「正在调试此浏览器」 | 无 |

两者都基于 Chromium DevTools Protocol 的 `Page.captureScreenshot`（`captureBeyondViewport`），**一次渲染成图**，不是滚动逐屏拼接，因此没有接缝、错位、固定页头重复的问题；只有超过 Chromium 单次截图上限的超长页面才分段。支持 PNG 长图与矢量 PDF。**所有处理都在本机完成，不上传任何数据。**

## 目录结构

```
fullpage-shot/
├── README.md                 本文件
├── requirements.txt          Python 脚本依赖
├── script/
│   └── fullpage_shot.py      命令行脚本
├── examples/
│   └── demo.html             本地测试页，用来验证长截图清晰度
└── tools/
    └── pack.py               把合并后的扩展重新打包为 zip
```

---

## 一、命令行脚本

### 安装

```bash
python -m pip install -r requirements.txt      # macOS 用 python3
```

用系统已装的 Chrome / Edge 即可，**不需要** `playwright install`。若镜像源找不到 playwright，加 `-i https://pypi.org/simple`。

### 用法

```bash
# Windows + Edge（截本地 HTML，最贴合本地工具链）
python script/fullpage_shot.py "D:\mdnotes\dist\index.html" --browser edge --dpr 2

# macOS + Chrome
python3 script/fullpage_shot.py ./dist/index.html --browser chrome --dpr 3

# 在线网页 / 矢量 PDF / 隐藏元素 / 指定输出
python script/fullpage_shot.py https://example.com
python script/fullpage_shot.py examples/demo.html --pdf
python script/fullpage_shot.py https://example.com --hide "#banner,.chat" --headed
python script/fullpage_shot.py examples/demo.html --out ./out/shot.png
```

默认输出到 `~/Downloads/页面标题-时间-2x.png`，终端会打印实际像素尺寸。

### 参数

| 参数 | 说明 | 默认 |
|---|---|---|
| `target` | 网页 URL、裸域名或本地 HTML 路径 | 必填 |
| `--browser` | `auto` / `chrome` / `edge` / `chromium` | `auto`（Windows 依次试 Chrome→Edge→自带 chromium，Mac 试 Chrome→chromium） |
| `--dpr` | 设备像素比 1~4，`1440 CSS宽 × 2 = 2880px` | 2 |
| `--width` | CSS 视口宽度（改变响应式布局） | 1440 |
| `--viewport-height` | CSS 视口高度 | 900 |
| `--out` | 输出文件或目录 | `~/Downloads` |
| `--pdf` | 改为输出单页长图 PDF（矢量文字，不生成 PNG） | 关 |
| `--hide` | 截图前隐藏的 CSS 选择器 | 无 |
| `--headed` | 有头模式，先手动登录再按回车截图 | 关 |
| `--wait` | 加载后额外等待毫秒 | 800 |
| `--no-scroll` | 跳过预滚动 | 关 |

### 常见问题

- **提示缺少依赖** → 执行 `python -m pip install -r requirements.txt`。
- **提示没有可用浏览器** → 安装 Chrome / Edge，或 `playwright install chromium` 兜底。
- **长图缺图 / 内容没渲染完** → 加大 `--wait 3000`。
- **图片太大打不开** → 降 `--dpr 1` 或改用 `--pdf`。
- **页面要登录** → 加 `--headed`。

---

## 二、重新打包扩展

改动 `../chrome-type-assistant/` 里的扩展代码后执行：

```bash
python tools/pack.py
```

生成 `dist/chrome-type-assistant-extension.zip`，可解压后加载，或作为 Release 附件发布（`dist/` 已被 `.gitignore` 忽略，不建议提交二进制包）。

---

## 三、实现要点与验证情况

- 高清靠 CDP `Page.captureScreenshot` 的 `clip.scale`；**输出尺寸 = CSS 尺寸 × `clip.scale`**。
- 窗口自带 DPR（Windows 150% 缩放、Retina 2x）会与 `clip.scale` 相乘导致倍率不准，因此截图前用 `Emulation.setDeviceMetricsOverride` 把 `deviceScaleFactor` 归一到 1，结束后 `clearDeviceMetricsOverride` 恢复。
- Chromium 单次截图上限约 **16384 设备像素**，本项目以 **15000** 为安全阈值，超过则分段截取 + 拼接。
- 分段时用 PNG IHDR 读取真实像素尺寸，不用「CSS × dpr」估算。
- 截图前会等待字体、把 `loading="lazy"` 改为 eager 并滚动一遍，避免长图缺图。

**已实测**（Windows，Chrome 157 / Edge）：

| 场景 | 结果 |
|---|---|
| 2x 常规长页 | 2560 × 12008 px |
| 3x 常规长页 | 3840 × 18012 px |
| 超长页分段拼接 | 2560 × 29218 px，接缝处内容连续 |
| PDF | 有效 `%PDF-1.4` |
| Edge 2x | 2560 × 12008 px |

> macOS 尚未实机验证：代码使用标准 MV3 / CDP API，脚本用 `pathlib.Path.as_uri()` 处理本地路径，均按跨平台实现。

---

## 四、来源

原始项目托管在 Gitee（私有）：<https://gitee.com/catching-the-moonlight/fullpage-shot>，默认分支 `main`。现已融合到本仓库并公开。
