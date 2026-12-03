/* 逐字录入助手 - background service worker
 * 职责：
 *  1) 精准定位：向标签页里所有 frame 并行询问"你最近聚焦的输入框是谁"，取最新的那个
 *  2) 单会话：每次开始录入前，先给其它 frame 广播停止指令，杜绝两个框同时进字
 *  3) 剪贴板兜底：内容脚本读不到时，用离屏文档读
 */
let focusEvents = 0;

function send(tabId, msg, opts) {
  return new Promise((resolve) => {
    try {
      chrome.tabs.sendMessage(tabId, msg, opts || {}, (r) => {
        void chrome.runtime.lastError;
        resolve(r || null);
      });
    } catch (e) {
      resolve(null);
    }
  });
}

/* 并行问所有 frame：谁最后被聚焦 */
async function scanFrames(tabId) {
  try {
    const list = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      world: 'ISOLATED',
      func: () => (window.__ztState || null)
    });
    const cands = list
      .filter((r) => r && r.result && r.result.hasTarget)
      .sort((a, b) => (b.result.ts || 0) - (a.result.ts || 0));
    if (cands.length) {
      return { frameId: cands[0].frameId, info: cands[0].result.info || null };
    }
  } catch (e) {
    // 某些页面禁止注入，退回广播探测
  }
  const probe = await send(tabId, { type: 'ZT_PROBE' });
  if (probe && probe.ok) return { frameId: null, info: probe.info };
  return null;
}

/* ---------- 离屏文档读剪贴板 ---------- */

let creatingOffscreen = null;

async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument()) return true;
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['CLIPBOARD'],
      justification: '读取剪贴板文本，用于逐字录入'
    });
  }
  try {
    await creatingOffscreen;
    return true;
  } catch (e) {
    return false;
  } finally {
    creatingOffscreen = null;
  }
}

async function readClipboard() {
  if (!(await ensureOffscreen())) return '';
  try {
    const r = await chrome.runtime.sendMessage({ type: 'ZT_OFFSCREEN_READ' });
    return (r && r.text) || '';
  } catch (e) {
    return '';
  }
}

/* ---------- 消息入口 ---------- */

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const tabId = sender.tab && sender.tab.id;

  switch (msg && msg.type) {
    case 'ZT_WHOAMI':
      sendResponse({ frameId: sender.frameId, tabId });
      return false;

    case 'ZT_FOCUS':
      focusEvents++;
      sendResponse({ ok: true });
      return false;

    // 内容脚本读不到剪贴板时的兜底
    case 'ZT_CLIPBOARD':
      readClipboard().then((text) => sendResponse({ text }));
      return true;

    // 面板点"开始录入"前调用：停掉其它 frame 里还在跑的会话
    case 'ZT_STOP_OTHERS':
      if (tabId == null) { sendResponse({ ok: false }); return false; }
      send(tabId, { type: 'ZT_STOP', exceptFrameId: sender.frameId })
        .then(() => sendResponse({ ok: true }));
      return true;

    // popup：显示面板 / 备用录入
    case 'ZT_FROM_POPUP':
      (async () => {
        const id = msg.tabId;
        if (id == null) { sendResponse({ ok: false, error: 'NO_TAB' }); return; }

        const found = await scanFrames(id);
        if (!found) { sendResponse({ ok: false, error: 'NO_TARGET' }); return; }

        const opts = found.frameId == null ? {} : { frameId: found.frameId };

        if (msg.action === 'show_panel') {
          const r = await send(id, { type: 'ZT_SHOW_PANEL' }, opts);
          sendResponse(r && r.ok ? { ok: true, info: r.info } : { ok: false, error: 'NO_PANEL' });
          return;
        }

        if (msg.action === 'type') {
          await send(id, { type: 'ZT_STOP', exceptFrameId: found.frameId });
          const r = await send(id, {
            type: 'ZT_TYPE',
            text: msg.text,
            opts: msg.opts,
            onlyFrameId: found.frameId
          }, opts);
          sendResponse(r && r.ok ? { ok: true, info: r.info } : { ok: false, error: 'NO_TARGET' });
        }
      })();
      return true;

    // 诊断
    case 'ZT_DEBUG':
      (async () => {
        const found = await scanFrames(msg.tabId);
        sendResponse({ ok: true, focusEvents, found });
      })();
      return true;
  }
  return false;
});
