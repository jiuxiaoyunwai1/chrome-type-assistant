'use strict';

/* 逐字录入 · 整页截图助手 —— 弹窗逻辑
 * 两个功能共用一个 MV3 扩展：
 *   1) 逐字录入：通过 content script 模拟键盘输入，绕过禁止粘贴；
 *   2) 整页截图：通过 CDP 的 Page.captureScreenshot / printToPDF 一次成图。
 * 全程本地处理，不上传任何数据。
 */

const $ = (id) => document.getElementById(id);

const SPEEDS = {
  slow:   { delay: 90, jitter: 40 },
  normal: { delay: 45, jitter: 35 },
  fast:   { delay: 15, jitter: 30 },
  turbo:  { delay: 2,  jitter: 60 }
};

const TYPE_RESTRICTED = /^(chrome|edge|about|devtools|chrome-extension|moz-extension|view-source|data|chrome-untrusted):/i;
function isShotRestricted(url) {
  return /^(chrome|edge|about|view-source|chrome-extension|devtools|chrome-search):\/\//i.test(url)
    || /chromewebstore\.google\.com|microsoftedge\.microsoft\.com\/addons/i.test(url);
}

let currentTab = null;
let activePanel = 'type';
let typePageOk = false;

/* ==================== 通用 UI ==================== */

function setTypeStatus(msg, kind = '') {
  const el = $('typeStatus');
  el.textContent = msg || '';
  el.className = 'status' + (kind ? ' ' + kind : '');
}

function setShotStatus(msg, kind = '') {
  const el = $('shotStatus');
  el.textContent = msg || '';
  el.className = 'status boxed' + (kind ? ' ' + kind : '');
}

function setTargetState(state, text) {
  $('target').className = 'target' + (state ? ' ' + state : '');
  $('targetText').textContent = text;
}

function switchPanel(name) {
  activePanel = name === 'shot' ? 'shot' : 'type';
  document.querySelectorAll('.tab').forEach((b) => {
    b.classList.toggle('on', b.dataset.tab === activePanel);
  });
  $('panel-type').hidden = activePanel !== 'type';
  $('panel-shot').hidden = activePanel !== 'shot';
  chrome.storage.local.set({ zt_last_tab: activePanel });
}

/* ==================== 逐字录入 ==================== */

function ask(action, extra) {
  return new Promise((resolve) => {
    const tabId = currentTab && currentTab.id;
    if (tabId == null) return resolve(null);
    chrome.runtime.sendMessage(
      Object.assign({ type: 'ZT_FROM_POPUP', action, tabId }, extra || {}),
      (r) => { void chrome.runtime.lastError; resolve(r || null); }
    );
  });
}

function updateCount() {
  $('count').textContent = Array.from($('text').value).length + ' 字';
}

async function showPanel(auto) {
  setTargetState('', '正在定位输入框…');
  const resp = await ask('show_panel');
  if (resp && resp.ok) {
    const info = resp.info || {};
    let label = info.label || '输入框';
    if (info.placeholder) label += ` · ${info.placeholder}`;
    setTargetState('found', label);
    setTypeStatus(auto ? '面板已出现，可直接在页面上操作。' : '面板已显示在输入框旁边。', 'ok');
    return true;
  }
  setTargetState('bad', '未定位到输入框');
  setTypeStatus('请先刷新页面，或先在网页里点一下目标输入框。', 'warn');
  return false;
}

function initType(saved) {
  $('speed').value = (saved.zt_speed && SPEEDS[saved.zt_speed]) ? saved.zt_speed : 'normal';
  $('clear').checked = !!saved.zt_clear;
  $('dock').checked = saved.zt_dock !== false;
  $('autoPanel').checked = saved.zt_auto_panel !== false;
  if (typeof saved.zt_text === 'string' && saved.zt_text) $('text').value = saved.zt_text;
  updateCount();

  if (!currentTab || TYPE_RESTRICTED.test(currentTab.url || '')) {
    typePageOk = false;
    $('showPanel').disabled = true;
    $('start').disabled = true;
    setTargetState('bad', currentTab ? '当前页面不支持（浏览器内置页）' : '无法获取当前标签页');
    return;
  }
  typePageOk = true;
}

function bindTypeEvents() {
  $('showPanel').addEventListener('click', () => showPanel(false));

  $('speed').addEventListener('change', () => chrome.storage.local.set({ zt_speed: $('speed').value }));
  $('clear').addEventListener('change', () => chrome.storage.local.set({ zt_clear: $('clear').checked }));
  $('dock').addEventListener('change', () => chrome.storage.local.set({ zt_dock: $('dock').checked }));
  $('autoPanel').addEventListener('change', () => chrome.storage.local.set({ zt_auto_panel: $('autoPanel').checked }));
  $('text').addEventListener('input', () => {
    updateCount();
    chrome.storage.local.set({ zt_text: $('text').value });
  });

  $('start').addEventListener('click', async () => {
    const text = $('text').value;
    if (!text) {
      setTypeStatus('请先粘贴要录入的内容。', 'warn');
      $('text').focus();
      return;
    }
    const preset = SPEEDS[$('speed').value] || SPEEDS.normal;
    setTypeStatus('正在唤起页面脚本…');

    const resp = await ask('type', {
      text,
      opts: { delay: preset.delay, jitter: preset.jitter, clear: $('clear').checked }
    });

    if (!resp || !resp.ok) {
      setTypeStatus('没有找到可输入的输入框：先在网页点一下目标框再试。', 'err');
      setTargetState('bad', '未定位到输入框');
      return;
    }
    setTypeStatus(`开始录入 ${Array.from(text).length} 个字符，进度显示在页面面板上。`, 'ok');
  });
}

/* ==================== 整页截图 ==================== */

const MAX_DEVICE_PX = 15000;     // Chromium 单次截图约 16384 设备像素，留余量
const CANVAS_MAX_SIDE = 30000;
const CANVAS_MAX_AREA = 250e6;

const shot = { dpr: 2, format: 'png' };
let shotBusy = false;

function selectSeg(containerId, value) {
  document.querySelectorAll(`#${containerId} button`).forEach((b) => {
    b.classList.toggle('on', b.dataset.v === String(value));
  });
}

function updateDprHint() {
  $('dprHint').textContent = `1440 CSS 宽 × ${shot.dpr} ≈ ${1440 * shot.dpr}px 宽`;
}

function saveShotSettings() {
  chrome.storage.local.set({
    dpr: shot.dpr,
    format: shot.format,
    hide: $('hide').value.trim(),
    prescroll: $('prescroll').checked,
    saveas: $('saveas').checked,
  });
}

async function send(target, method, params = {}) {
  const res = await chrome.debugger.sendCommand(target, method, params);
  if (!res) throw new Error(`${method} 未返回数据`);
  return res;
}

async function evaluate(target, expression, awaitPromise = false) {
  const r = await send(target, 'Runtime.evaluate', {
    expression,
    awaitPromise,
    returnByValue: true,
    userGesture: true,
  });
  if (r.exceptionDetails) {
    throw new Error(r.exceptionDetails.text || '页面脚本执行失败');
  }
  return r.result ? r.result.value : undefined;
}

function b64ToBlob(b64, type = 'image/png') {
  return fetch(`data:${type};base64,${b64}`).then((r) => r.blob());
}

/** 从 PNG 的 IHDR 里直接读出真实像素尺寸（避免把浏览器窗口的 DPR 算进去） */
function pngDims(b64) {
  const bin = atob(b64.slice(0, 64));
  const u32 = (i) => ((bin.charCodeAt(i) << 24) | (bin.charCodeAt(i + 1) << 16) |
                      (bin.charCodeAt(i + 2) << 8) | bin.charCodeAt(i + 3)) >>> 0;
  return { w: u32(16), h: u32(20) };
}

function baseName(tab) {
  const title = (tab.title || 'webpage')
    .replace(/[\\/:*?"<>|\r\n]+/g, '_').trim().slice(0, 48) || 'webpage';
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-` +
                `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  return `${title}-${stamp}-${shot.dpr}x`;
}

async function downloadBlob(blob, filename, saveAs) {
  const url = URL.createObjectURL(blob);
  try {
    await chrome.downloads.download({
      url,
      filename,
      saveAs: !!saveAs,
      conflictAction: 'uniquify',
    });
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
}

/** 把多段 PNG 用 canvas 拼成一张；尺寸超过 canvas 上限时返回 null */
async function stitch(slices) {
  const bitmaps = [];
  for (const b64 of slices) {
    bitmaps.push(await createImageBitmap(await b64ToBlob(b64)));
  }
  const w = bitmaps[0].width;
  const h = bitmaps.reduce((sum, b) => sum + b.height, 0);
  if (h > CANVAS_MAX_SIDE || w > CANVAS_MAX_SIDE || w * h > CANVAS_MAX_AREA) {
    bitmaps.forEach((b) => b.close());
    return null;
  }
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  let y = 0;
  for (const b of bitmaps) {
    ctx.drawImage(b, 0, y);
    y += b.height;
    b.close();
  }
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('PNG 编码失败')), 'image/png');
  });
}

function friendlyShotError(e) {
  const m = (e && e.message) || String(e);
  if (/Cannot attach|already attached|Another debugger|Target is already/i.test(m)) {
    return '连接失败：该页面可能已打开 DevTools 或被其他调试器占用，请关闭后重试。';
  }
  if (/permission|not allowed|Access|file scheme/i.test(m)) {
    return '权限不足：本地 file:// 页面请在扩展详情页开启「允许访问文件网址」。';
  }
  if (/restricted|cannot be captured/i.test(m)) {
    return '该页面不允许截图。';
  }
  return `失败：${m}`;
}

async function capture() {
  if (shotBusy) return;
  shotBusy = true;
  $('go').disabled = true;

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id) {
    setShotStatus('找不到当前标签页', 'err');
    shotBusy = false; $('go').disabled = false;
    return;
  }
  if (isShotRestricted(tab.url || '')) {
    setShotStatus('受限页面（chrome:// 、扩展商店等）无法截图，请换一个普通网页。', 'err');
    shotBusy = false; $('go').disabled = false;
    return;
  }

  const target = { tabId: tab.id };
  const saveAs = $('saveas').checked;
  const hide = $('hide').value.trim();
  const prescroll = $('prescroll').checked;
  const name = baseName(tab);
  let attached = false;
  let override = false;

  try {
    setShotStatus('正在连接标签页…', 'busy');
    await chrome.debugger.attach(target, '1.3');
    attached = true;
    await send(target, 'Page.enable', {});
    await send(target, 'Runtime.enable', {});

    // 把窗口自带的缩放归一到 1，让 clip.scale 精确等于选择的 1x/2x/3x
    const vp = await evaluate(target, '({w: innerWidth, h: innerHeight})');
    await send(target, 'Emulation.setDeviceMetricsOverride', {
      width: vp.w, height: vp.h, deviceScaleFactor: 1, mobile: false,
    });
    override = true;

    if (hide) {
      await evaluate(target, `(()=>{try{document.querySelectorAll(${JSON.stringify(hide)})
        .forEach(el=>el.style.setProperty('display','none','important'))}catch(e){}return true})()`);
    }

    if (prescroll) {
      setShotStatus('正在预加载页面内容…', 'busy');
      await evaluate(target, `(async()=>{
        const w = ms => new Promise(r => setTimeout(r, ms));
        try { document.querySelectorAll('img[loading="lazy"]').forEach(i => i.loading = 'eager'); } catch(e) {}
        try { if (document.fonts && document.fonts.ready) await document.fonts.ready; } catch(e) {}
        const H = Math.max(document.documentElement.scrollHeight, document.body.scrollHeight);
        for (let y = 0; y < H; y += 700) { window.scrollTo(0, y); await w(70); }
        window.scrollTo(0, 0); await w(200);
        return true;
      })()`, true);
    }

    const dims = await evaluate(target, `(()=>{
      const sw = document.documentElement.scrollWidth, vw = innerWidth;
      return {
        w: Math.max(vw, Math.min(sw, 4096)),
        h: Math.max(document.documentElement.scrollHeight, document.body.scrollHeight)
      };
    })()`);
    if (!dims || !dims.h || !dims.w) throw new Error('无法读取页面尺寸');

    const dpr = shot.dpr;

    // ---------- PDF ----------
    if (shot.format === 'pdf') {
      setShotStatus('正在生成 PDF…', 'busy');
      const res = await send(target, 'Page.printToPDF', {
        printBackground: true,
        preferCSSPageSize: false,
        paperWidth: Math.min(dims.w / 96, 200),
        paperHeight: Math.min(dims.h / 96, 200),
        marginTop: 0, marginBottom: 0, marginLeft: 0, marginRight: 0,
        transferMode: 'ReturnAsBase64',
      });
      if (!res.data) throw new Error('浏览器未返回 PDF 数据');
      const blob = await b64ToBlob(res.data, 'application/pdf');
      await downloadBlob(blob, `${name}.pdf`, saveAs);
      setShotStatus(`已完成：PDF（${(blob.size / 1024).toFixed(0)} KB）已保存到下载文件夹`, 'ok');
      return;
    }

    // ---------- PNG 分段截取 ----------
    const sliceH = Math.floor(MAX_DEVICE_PX / dpr);
    const slices = [];
    for (let y = 0; y < dims.h; y += sliceH) {
      const h = Math.min(sliceH, dims.h - y);
      setShotStatus(`正在截取 ${Math.round(Math.min(y + h, dims.h) / dims.h * 100)}%…`, 'busy');
      const res = await send(target, 'Page.captureScreenshot', {
        format: 'png',
        fromSurface: true,
        captureBeyondViewport: true,
        clip: { x: 0, y, width: dims.w, height: h, scale: dpr },
      });
      if (!res.data) throw new Error('浏览器未返回图像数据');
      slices.push(res.data);
    }

    const realW = pngDims(slices[0]).w;
    const realH = slices.reduce((sum, b64) => sum + pngDims(b64).h, 0);
    const tooBig = realH > CANVAS_MAX_SIDE || realW > CANVAS_MAX_SIDE ||
                   realW * realH > CANVAS_MAX_AREA;

    if (slices.length === 1) {
      setShotStatus('正在保存…', 'busy');
      await downloadBlob(await b64ToBlob(slices[0]), `${name}.png`, saveAs);
    } else if (tooBig) {
      for (let i = 0; i < slices.length; i++) {
        await downloadBlob(await b64ToBlob(slices[i]), `${name}-part${i + 1}.png`, false);
      }
      setShotStatus(`页面过长，已分 ${slices.length} 段保存为多个 PNG（未拼接）`, 'ok');
      return;
    } else {
      setShotStatus(`正在拼接 ${slices.length} 段…`, 'busy');
      const merged = await stitch(slices);
      if (!merged) throw new Error('画布拼接失败，请降低清晰度后重试');
      await downloadBlob(merged, `${name}.png`, saveAs);
    }
    setShotStatus(`已完成：${realW} × ${realH} px，已保存到下载文件夹`, 'ok');
  } catch (e) {
    console.error('[整页截图]', e);
    setShotStatus(friendlyShotError(e), 'err');
  } finally {
    if (override) {
      try { await send(target, 'Emulation.clearDeviceMetricsOverride', {}); } catch (_) {}
    }
    if (attached) {
      try { await chrome.debugger.detach(target); } catch (_) {}
    }
    shotBusy = false;
    $('go').disabled = false;
  }
}

function initShot(saved) {
  shot.dpr = Number(saved.dpr) || 2;
  shot.format = saved.format === 'pdf' ? 'pdf' : 'png';
  $('hide').value = saved.hide || '';
  $('prescroll').checked = saved.prescroll !== false;
  $('saveas').checked = !!saved.saveas;
  selectSeg('dprSeg', shot.dpr);
  selectSeg('fmtSeg', shot.format);
  updateDprHint();
}

function bindShotEvents() {
  $('dprSeg').addEventListener('click', (ev) => {
    const b = ev.target.closest('button');
    if (!b) return;
    shot.dpr = Number(b.dataset.v);
    selectSeg('dprSeg', shot.dpr);
    updateDprHint();
    saveShotSettings();
  });
  $('fmtSeg').addEventListener('click', (ev) => {
    const b = ev.target.closest('button');
    if (!b) return;
    shot.format = b.dataset.v;
    selectSeg('fmtSeg', shot.format);
    saveShotSettings();
  });
  ['hide', 'prescroll', 'saveas'].forEach((id) => {
    $(id).addEventListener('change', saveShotSettings);
  });
  $('go').addEventListener('click', capture);
}

/* ==================== 启动 ==================== */

(async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTab = tab || null;
  const title = tab ? (tab.title || tab.url || '') : '无法获取当前标签页';
  $('pageTitle').textContent = title;
  $('pageTitle').title = tab && tab.url ? tab.url : '';

  const saved = await chrome.storage.local.get({
    zt_speed: 'normal', zt_clear: false, zt_dock: true, zt_text: '', zt_last_tab: 'type',
    dpr: 2, format: 'png', hide: '', prescroll: true, saveas: false,
  });

  initType(saved);
  initShot(saved);
  bindTypeEvents();
  bindShotEvents();

  document.querySelectorAll('.tab').forEach((b) => {
    b.addEventListener('click', () => switchPanel(b.dataset.tab));
  });

  switchPanel(saved.zt_last_tab);

  // 上次用录入才自动唤起页面面板；上次用截图则不打扰页面
  if (activePanel === 'type' && typePageOk) await showPanel(true);
  else if (!typePageOk && activePanel === 'type') {
    setTypeStatus('请切换到普通网页（http/https）后再使用。', 'warn');
  }
})();
