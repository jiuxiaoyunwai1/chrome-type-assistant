/* 离屏文档：只负责读剪贴板（内容脚本读不到时的兜底） */
function readViaExec() {
  let text = '';
  let ta = null;
  try {
    ta = document.createElement('textarea');
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    document.execCommand('paste');
    text = ta.value || '';
  } catch (e) {
    text = '';
  } finally {
    if (ta && ta.parentNode) ta.parentNode.removeChild(ta);
  }
  return text;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== 'ZT_OFFSCREEN_READ') return;

  (async () => {
    let text = '';
    try {
      if (navigator.clipboard && navigator.clipboard.readText) {
        text = await navigator.clipboard.readText();
      }
    } catch (e) {
      text = '';
    }
    if (!text) text = readViaExec();
    sendResponse({ text: text || '' });
  })();

  return true;
});
