/* 逐字录入助手 - popup（设置 + 备用入口） */
const $ = (sel) => document.querySelector(sel);

const SPEEDS = {
  slow:   { delay: 90, jitter: 40 },
  normal: { delay: 45, jitter: 35 },
  fast:   { delay: 15, jitter: 30 },
  turbo:  { delay: 2,  jitter: 60 }
};

const RESTRICTED = /^(chrome|edge|about|devtools|chrome-extension|moz-extension|view-source|data|chrome-untrusted):/i;

const el = {
  target: $('#target'),
  targetText: $('.target-text'),
  showPanel: $('#showPanel'),
  speed: $('#speed'),
  clear: $('#clear'),
  text: $('#text'),
  count: $('#count'),
  start: $('#start'),
  status: $('#status')
};

let tabId = null;
let pageOk = false;

function setStatus(msg, kind) {
  el.status.textContent = msg || '';
  el.status.className = 'status' + (kind ? ' ' + kind : '');
}

function setTargetState(state, text) {
  el.target.className = 'target' + (state ? ' ' + state : '');
  el.targetText.textContent = text;
}

function updateCount() {
  el.count.textContent = Array.from(el.text.value).length + ' 字';
}

function ask(action, extra) {
  return new Promise((resolve) => {
    if (tabId == null) return resolve(null);
    chrome.runtime.sendMessage(
      Object.assign({ type: 'ZT_FROM_POPUP', action, tabId }, extra || {}),
      (r) => { void chrome.runtime.lastError; resolve(r || null); }
    );
  });
}

/* ---------------- 初始化 ---------------- */

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) {
    setTargetState('bad', '无法获取当前标签页');
    return;
  }
  tabId = tab.id;

  const saved = await chrome.storage.local.get(['zt_speed', 'zt_clear', 'zt_text']);
  el.speed.value = (saved.zt_speed && SPEEDS[saved.zt_speed]) ? saved.zt_speed : 'normal';
  el.clear.checked = !!saved.zt_clear;
  if (typeof saved.zt_text === 'string' && saved.zt_text) el.text.value = saved.zt_text;
  updateCount();

  if (RESTRICTED.test(tab.url || '')) {
    pageOk = false;
    setTargetState('bad', '当前页面不支持（浏览器内置页）');
    setStatus('请切换到普通网页（http/https）后再使用。', 'warn');
    el.showPanel.disabled = true;
    return;
  }

  pageOk = true;
  await showPanel(true);
}

/* 打开弹窗时自动把面板叫出来，用户不用多点一次 */
async function showPanel(auto) {
  setTargetState('', '正在定位输入框…');
  const resp = await ask('show_panel');
  if (resp && resp.ok) {
    const info = resp.info || {};
    let label = info.label || '输入框';
    if (info.placeholder) label += ` · ${info.placeholder}`;
    setTargetState('found', label);
    if (auto) setStatus('面板已出现，可直接在页面上操作。', 'ok');
    else setStatus('面板已显示在输入框旁边。', 'ok');
    return true;
  }
  setTargetState('bad', '未定位到输入框');
  setStatus('请先刷新页面，或先在网页里点一下目标输入框。', 'warn');
  return false;
}

/* ---------------- 交互 ---------------- */

el.showPanel.addEventListener('click', () => showPanel(false));

el.speed.addEventListener('change', () => chrome.storage.local.set({ zt_speed: el.speed.value }));
el.clear.addEventListener('change', () => chrome.storage.local.set({ zt_clear: el.clear.checked }));

el.text.addEventListener('input', () => {
  updateCount();
  chrome.storage.local.set({ zt_text: el.text.value });
});

el.start.addEventListener('click', async () => {
  const text = el.text.value;
  if (!text) {
    setStatus('请先粘贴要录入的内容。', 'warn');
    el.text.focus();
    return;
  }
  const preset = SPEEDS[el.speed.value] || SPEEDS.normal;
  setStatus('正在唤起页面脚本…');

  const resp = await ask('type', {
    text,
    opts: { delay: preset.delay, jitter: preset.jitter, clear: el.clear.checked }
  });

  if (!resp || !resp.ok) {
    setStatus('没有找到可输入的输入框：先在网页点一下目标框再试。', 'err');
    setTargetState('bad', '未定位到输入框');
    return;
  }
  setStatus(`开始录入 ${Array.from(text).length} 个字符，进度显示在页面面板上。`, 'ok');
});

// 打开即定位，稍等渲染
init();
