/* 逐字录入助手 - content script v1.1
 * 核心：不发送 paste 事件，而是 focus 目标元素后逐字符
 *      keydown -> execCommand('insertText') -> keyup，
 *      execCommand 不可用时回退为改 value + 派发 input 事件（兼容 React/Vue 受控组件）。
 *
 * v1.1 变更：
 *   - 页面内浮动面板：手动粘贴输入框 + 读取剪贴板 / 开始录入，贴在目标输入框旁边
 *   - 每次开始前先通知后台停掉其它 frame 里还在跑的会话，杜绝“两个框同时进字”
 *   - 录入结束自动解绑，换框后不会打回上一个框
 */
(() => {
  if (window.__ztLoaded) return;
  window.__ztLoaded = true;

  const SPEEDS = {
    slow: { delay: 90, jitter: 40 },
    normal: { delay: 45, jitter: 35 },
    fast: { delay: 15, jitter: 30 },
    turbo: { delay: 2, jitter: 60 }
  };
  const INPUT_TYPES = new Set([
    'text', 'search', 'url', 'tel', 'email', 'password', 'number',
    'date', 'datetime-local', 'month', 'week', 'time'
  ]);
  const SHIFT_CHARS = '~!@#$%^&*()_+{}|:"<>?';

  let myFrameId = null;
  let lastEditable = null;
  let lastFocusAt = 0;
  let session = null;
  let remoteTarget = null;   // 顶层 frame 记录：子 frame 里最近聚焦的输入框
  let remoteTyping = false;  // 顶层 frame：录入正在子 frame 里进行
  let settings = { delay: 45, jitter: 35, clear: false, autoPanel: true };

  /* ---------------- 与后台通信 ---------------- */

  function bg(msg) {
    return new Promise((resolve) => {
      const attempt = (left) => {
        try {
          chrome.runtime.sendMessage(msg, (r) => {
            const err = chrome.runtime.lastError;
            if ((!r || err) && left > 0) {
              // 后台可能刚被回收，稍等重发一次
              setTimeout(() => attempt(left - 1), 350);
              return;
            }
            void err;
            resolve(r || null);
          });
        } catch (e) {
          if (left > 0) setTimeout(() => attempt(left - 1), 350);
          else resolve(null);
        }
      };
      attempt(1);
    });
  }

  bg({ type: 'ZT_WHOAMI' }).then((r) => {
    if (r && typeof r.frameId === 'number') myFrameId = r.frameId;
  });

  // 供 background 用 scripting.executeScript 读取：本 frame 最近聚焦的输入框
  function publishState(hasTarget) {
    window.__ztState = {
      ts: lastFocusAt,
      hasTarget: !!hasTarget,
      info: hasTarget && lastEditable ? describe(lastEditable) : null
    };
  }

  function loadSettings() {
    chrome.storage.local.get(['zt_speed', 'zt_clear', 'zt_auto_panel'], (o) => {
      const preset = SPEEDS[o.zt_speed] || SPEEDS.normal;
      settings = {
        delay: preset.delay,
        jitter: preset.jitter,
        clear: !!o.zt_clear,
        autoPanel: o.zt_auto_panel !== false
      };
    });
  }
  loadSettings();
  chrome.storage.onChanged.addListener((ch) => {
    if (ch.zt_speed || ch.zt_clear || ch.zt_auto_panel) loadSettings();
  });

  /* ---------------- 目标识别 ---------------- */

  function isEditable(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.hasAttribute && el.hasAttribute('data-zt-temp')) return false; // 读剪贴板用的临时框
    if (el.hasAttribute && el.hasAttribute('data-zt-panel')) return false;
    if (el.hasAttribute && el.hasAttribute('data-zt-dock')) return false;
    // 面板内部的手工粘贴框也是 textarea，不能被当成页面目标
    if (el.hasAttribute && el.hasAttribute('data-zt-panel-field')) return false;
    const shadowRoot = (typeof el.getRootNode === 'function' && el.getRootNode()) || null;
    if (shadowRoot && shadowRoot.host && shadowRoot.host.hasAttribute &&
        shadowRoot.host.hasAttribute('data-zt-panel')) return false;
    const tag = el.tagName;
    if (tag === 'TEXTAREA') return !el.disabled && !el.readOnly;
    if (tag === 'INPUT') {
      const t = String(el.type || 'text').toLowerCase();
      return INPUT_TYPES.has(t) && !el.disabled && !el.readOnly;
    }
    return el.isContentEditable === true;
  }

  function deepActive() {
    let el = document.activeElement;
    while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
    return el;
  }

  function describe(el) {
    if (!el) return null;
    const tag = el.tagName.toLowerCase();
    let label = tag;
    if (tag === 'input') {
      const type = el.getAttribute('type');
      if (type) label += `[type=${type}]`;
    }
    if (el.isContentEditable) label = 'contenteditable';
    if (el.id) label += `#${el.id}`;
    const name = el.getAttribute && el.getAttribute('name');
    if (name) label += `[name=${name}]`;
    return {
      label,
      placeholder: (el.getAttribute && el.getAttribute('placeholder')) || ''
    };
  }

  /* 目标在 iframe 里时，算出它相对「顶层视口」的矩形。
   * 顶层 frame 拿不到 iframe 内部的元素，只能靠子 frame 把坐标报上来，
   * 面板才能真正贴着答题框显示，而不是被丢到屏幕角落。 */
  function rectInTop(node) {
    try {
      const r = node.getBoundingClientRect();
      const box = { left: r.left, top: r.top, width: r.width, height: r.height };
      let w = window;
      let guard = 0;
      while (w !== w.parent && guard++ < 12) {
        let fe = null;
        try { fe = w.frameElement; } catch (e) { return null; } // 跨域访问不可用
        if (!fe) return null;
        const pr = fe.getBoundingClientRect();
        box.left += pr.left;
        box.top += pr.top;
        w = w.parent;
      }
      return box;
    } catch (e) {
      return null;
    }
  }

  function markTarget(node) {
    const changed = lastEditable !== node;
    lastEditable = node;
    lastFocusAt = Date.now();
    publishState(true);

    // 目标在子 frame（如超星富文本编辑器的 iframe）里：上报给顶层，
    // 让右下角控制台也能显示出目标，并能从这里发起录入
    if (window.top !== window.self) {
      bg({
        type: 'ZT_TARGET',
        info: describe(node),
        ts: lastFocusAt,
        rect: rectInTop(node),
        frameId: myFrameId
      });
    }

    if (changed) {
      // 录入脚本自己 focus 同一个目标时，不能被当成"用户换框"而中断会话
      if (session && session.el !== node) stopSession('target-changed');
      bg({ type: 'ZT_STOP_OTHERS' });
      // 换题后，上一题留下的答案不能带进新题
      if (panel.bufferOwner && panel.bufferOwner !== node) panel.dropBuffer();
      if (panel.open && panel.anchor !== node) {
        panel.anchor = node;
        const d = describe(node);
        panel.targetLabel = d.placeholder || d.label;
        panel.setMeta(`目标：${panel.targetLabel}`);
        panel.setState('idle');
        positionPanel();
      }
      dock.sync();
    }

    // 每次聚焦可编辑元素都尝试浮出面板（面板已开 / 正在录入时自动跳过）。
    // 放在 changed 判断之外：关掉面板后重新点同一个框，也能再弹回来。
    autoShowPanel(node);
  }

  /* 聚焦输入框 / 点一下答题区，就把录入面板浮出来。
   * 以前只有点右下角小圆钮才会出现，很多人以为扩展没生效（超星就是这样）。
   * 加 260ms 防抖：拖选文字、连续点来点去时不会闪一堆面板。 */
  let autoPanelTimer = 0;
  function autoShowPanel(node) {
    if (settings.autoPanel === false) return;
    if (panel.open) return;
    if (session) return;
    // 目标在 iframe 里：面板必须在顶层显示，否则会被 iframe 边界裁掉。
    // 这里只负责把坐标报上去，由顶层收到 ZT_TARGET_REMOTE 后弹面板。
    if (window.top !== window.self) return;
    clearTimeout(autoPanelTimer);
    autoPanelTimer = setTimeout(() => {
      if (panel.open || session) return;
      if (node && node.isConnected) {
        panel.show(node);
        dock.setExpanded(false);
        return;
      }
      if (remoteTarget && remoteTarget.info) {
        panel.show(null, remoteTarget.info);
        dock.setExpanded(false);
      }
    }, 260);
  }

  let lastTrackEvt = null;
  function track(e) {
    // 自己合成的键盘事件不能算“用户聚焦”，否则录入过程中会把旧框的时间戳一直刷新
    if (!e || e.__ztSynthetic) return;
    // window 和 document 上各绑了一份，同一个事件只处理一次
    if (lastTrackEvt === e) return;
    lastTrackEvt = e;
    const path = (typeof e.composedPath === 'function' && e.composedPath()) || [];
    for (const node of path) {
      if (node && node.nodeType === 1 && isEditable(node)) { markTarget(node); return; }
    }
    if (isEditable(e.target)) markTarget(e.target);
  }

  /* 事件绑定统一由 bindGlobalEvents() 负责，见文件末尾。
   * 原因：有些页面（典型如超星学习通的 UEditor 答题框）会先建一个 about:blank 的 iframe，
   * 再用 document.write 把整个文档换掉。按 HTML 规范，document.open() 会清空
   * window 和 document 上已注册的事件监听 —— 绑在旧文档上的监听器全部失效，
   * 于是点击编辑区后完全识别不到目标，表现为“输入框无法命中”。
   * 文档被替换后必须重新绑定，所以这里只放函数定义。 */

  // 焦点进入子 iframe 时，本 frame 里记的输入框作废，避免把字打进别的框
  function onFocusOut() {
    setTimeout(() => {
      const ae = deepActive();
      if (ae && ae.tagName === 'IFRAME') {
        lastEditable = null;
        lastFocusAt = 0;
        publishState(false);
      }
    }, 0);
  }

  function getTarget() {
    if (panel.open && panel.anchor && panel.anchor.isConnected) return panel.anchor;
    const ae = deepActive();
    if (isEditable(ae)) return ae;
    if (lastEditable && lastEditable.isConnected) return lastEditable;
    return null;
  }

  /* ---------------- 剪贴板 ---------------- */

  function readClipboard() {
    return new Promise((resolve) => {
      let text = '';
      let ta = null;
      try {
        ta = document.createElement('textarea');
        ta.setAttribute('data-zt-temp', '1');
        ta.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0;';
        (document.body || document.documentElement).appendChild(ta);
        ta.focus();
        document.execCommand('paste');
        text = ta.value || '';
      } catch (e) {
        text = '';
      } finally {
        if (ta && ta.parentNode) ta.parentNode.removeChild(ta);
      }
      if (text) { resolve(text); return; }

      // 回退 1：异步剪贴板 API
      const viaBackground = () => bg({ type: 'ZT_CLIPBOARD' })
        .then((r) => resolve((r && r.text) || ''))
        .catch(() => resolve(''));

      if (navigator.clipboard && navigator.clipboard.readText) {
        navigator.clipboard.readText()
          .then((t) => { if (t) resolve(t); else viaBackground(); })
          .catch(() => viaBackground());
        return;
      }
      // 回退 2：交给后台的离屏文档读
      viaBackground();
    });
  }

  /* ---------------- 录入引擎 ---------------- */

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function nativeSetValue(el, value) {
    let proto = Object.getPrototypeOf(el);
    let desc = null;
    while (proto && !desc) {
      desc = Object.getOwnPropertyDescriptor(proto, 'value');
      proto = Object.getPrototypeOf(proto);
    }
    if (desc && desc.set) desc.set.call(el, value);
    else el.value = value;
  }

  function safeExec(ch) {
    try {
      return document.execCommand('insertText', false, ch);
    } catch (e) {
      return false;
    }
  }

  function insertContentEditableFallback(el, ch) {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) {
      el.appendChild(document.createTextNode(ch === '\n' ? '' : ch));
      return;
    }
    let range = sel.getRangeAt(0);
    if (!el.contains(range.commonAncestorContainer)) {
      const r = document.createRange();
      r.selectNodeContents(el);
      r.collapse(false);
      sel.removeAllRanges();
      sel.addRange(r);
      range = sel.getRangeAt(0);
    }
    range.deleteContents();
    if (ch === '\n') {
      const br = document.createElement('br');
      range.insertNode(br);
      range.setStartAfter(br);
    } else {
      const text = document.createTextNode(ch);
      range.insertNode(text);
      range.setStartAfter(text);
    }
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ch }));
  }

  function insertOneChar(el, ch) {
    if (el.isContentEditable) {
      // execCommand 返回 true 但实际没插进去是常见现象（UEditor 这类富文本尤其明显，
      // 光标/选区没落在编辑区里时它照样返回 true）。所以这里比对插入前后的内容再决定兜底。
      const before = el.innerHTML.length;
      const ok = safeExec(ch);
      if (ok && el.innerHTML.length !== before) return;
      insertContentEditableFallback(el, ch);
      return;
    }
    const before = el.value;
    const ok = safeExec(ch);
    if (ok && (el.value !== before || !ch.trim())) return;

    const start = typeof el.selectionStart === 'number' ? el.selectionStart : before.length;
    const end = typeof el.selectionEnd === 'number' ? el.selectionEnd : before.length;
    const next = before.slice(0, start) + ch + before.slice(end);
    nativeSetValue(el, next);
    if (typeof el.setSelectionRange === 'function') {
      const pos = start + ch.length;
      try { el.setSelectionRange(pos, pos); } catch (e) { /* number 输入框不支持 */ }
    }
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ch }));
  }

  function clearTarget(el) {
    if (el.isContentEditable) {
      el.innerHTML = '';
    } else {
      nativeSetValue(el, '');
      try { el.setSelectionRange(0, 0); } catch (e) { /* ignore */ }
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
  }

  function setCaretEnd(el) {
    try {
      if (el.isContentEditable) {
        const range = document.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      } else if (typeof el.setSelectionRange === 'function') {
        const len = el.value.length;
        el.setSelectionRange(len, len);
      }
    } catch (e) { /* ignore */ }
  }

  function keyInfo(ch) {
    if (ch === '\n') return { key: 'Enter', code: 'Enter', keyCode: 13 };
    if (ch === '\t') return { key: 'Tab', code: 'Tab', keyCode: 9 };
    let code = '';
    if (/^[a-zA-Z]$/.test(ch)) code = 'Key' + ch.toUpperCase();
    else if (/^[0-9]$/.test(ch)) code = 'Digit' + ch;
    const keyCode = ch.length === 1 ? ch.toUpperCase().charCodeAt(0) : 0;
    return { key: ch, code, keyCode };
  }

  function fireKey(el, type, ch) {
    const info = keyInfo(ch);
    const ev = new KeyboardEvent(type, {
      key: info.key,
      code: info.code,
      bubbles: true,
      cancelable: true,
      composed: true,
      shiftKey: /^[A-Z]$/.test(ch) || SHIFT_CHARS.includes(ch)
    });
    try {
      Object.defineProperty(ev, 'keyCode', { get: () => info.keyCode });
      Object.defineProperty(ev, 'which', { get: () => info.keyCode });
    } catch (e) { /* ignore */ }
    ev.__ztSynthetic = true;
    try { el.dispatchEvent(ev); } catch (e) { /* ignore */ }
  }

  function stopSession(reason) {
    if (session) {
      session.stop = true;
      window.__ztLastStop = (reason || 'unknown') + ' @' + (session.done || 0);
    }
  }

  async function runTyping(el, rawText, opts) {
    stopSession('restart');
    const s = { stop: false, el, done: 0 };
    session = s;

    const perChar = Math.max(0, Number(opts && opts.delay) || 0);
    const jitter = Math.max(0, Number(opts && opts.jitter) || 0);
    const multiLine = el.isContentEditable || el.tagName === 'TEXTAREA';
    const chars = Array.from(String(rawText == null ? '' : rawText));
    const list = multiLine ? chars : chars.filter((c) => c !== '\n' && c !== '\r');

    // 目标是 iframe 里的编辑区时，先把该 frame 激活，否则 execCommand 会「成功但没插入」
    try { if (window.top !== window.self) window.focus(); } catch (e) { /* ignore */ }
    try { el.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
    await sleep(30);
    if (s.stop) { if (session === s) session = null; return false; }

    if (opts && opts.clear) clearTarget(el);
    setCaretEnd(el);

    panel.setState('typing');
    panel.setProgress(0, list.length);

    // 录入跑在子 frame 里时，把进度回传给顶层，让顶层面板/控制台也能看到进度
    let lastReport = 0;
    const report = (done, total, running) => {
      if (window.top === window.self) return;
      const now = Date.now();
      if (running && done < total && now - lastReport < 200) return;
      lastReport = now;
      bg({ type: 'ZT_PROGRESS', done, total, running });
    };

    let i = 0;
    for (; i < list.length; i++) {
      if (s.stop) break;
      const ch = list[i];
      fireKey(el, 'keydown', ch);
      insertOneChar(el, ch);
      fireKey(el, 'keyup', ch);
      s.done = i + 1;
      panel.setProgress(i + 1, list.length);
      report(i + 1, list.length, true);

      const d = perChar <= 0 ? 0 : perChar * (1 + (Math.random() * 2 - 1) * (jitter / 100));
      if (d > 0) await sleep(d);
      else if (i % 25 === 0) await sleep(0);
    }

    const completed = !s.stop;
    if (session === s) session = null;
    report(completed ? list.length : i, list.length, false);

    if (completed) {
      panel.setState('done');
      panel.setMeta(`已完成 ${list.length} 个字符`);
      // 自动解绑：结束就断开与这个输入框的关联，下次不会打回旧框
      if (panel.anchor === el) panel.anchor = null;
      if (lastEditable === el) { lastEditable = null; publishState(false); }
      // 延迟隐藏必须可取消：否则旧定时器会在用户重新打开面板后把它关掉
      panel.scheduleAutoHide(2200);
    } else {
      panel.setState('idle');
      panel.setMeta('已停止');
    }
    return completed;
  }

  /* ---------------- 页面内面板 ---------------- */

  const panel = {
    host: null,
    root: null,
    open: false,
    anchor: null,
    buffer: '',
    bufferOwner: null, // buffer 属于哪个输入框；换题后旧答案必须丢弃
    remote: false,     // 目标在子 frame 里，本 frame 没有可直接操作的元素
    els: {},
    timer: 0,

    // 录完自动收起；重新打开/再次交互时取消，避免旧定时器关掉新面板
    scheduleAutoHide(ms) {
      this.cancelAutoHide();
      this.timer = setTimeout(() => {
        this.timer = 0;
        if (!session && this.open) this.hide();
      }, ms);
    },
    cancelAutoHide() {
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = 0;
      }
    },

    // 丢弃上一题留下的内容，并同步清空面板输入框与计数
    dropBuffer() {
      this.buffer = '';
      this.bufferOwner = null;
      if (this.els.paste) this.els.paste.value = '';
      if (this.els.cnt) this.els.cnt.textContent = '';
    },

    build() {
      if (this.host && this.host.isConnected) return;
      const host = document.createElement('div');
      host.setAttribute('data-zt-panel', '1');
      host.style.cssText = 'all:initial;position:absolute;z-index:2147483647;left:0;top:0;';
      const root = host.attachShadow({ mode: 'open' });
      root.innerHTML = `
        <style>
          :host{all:initial}
          .card{
            width:268px;box-sizing:border-box;
            font:12.5px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;
            color:#f3f5fa;background:rgba(26,30,41,.97);
            border:1px solid rgba(255,255,255,.10);border-radius:13px;
            box-shadow:0 12px 34px rgba(12,16,28,.42);
            padding:10px 11px 11px;user-select:none;
          }
          .head{display:flex;align-items:center;gap:7px;margin-bottom:7px}
          .ico{
            width:16px;height:16px;border-radius:5px;flex:none;
            background:linear-gradient(145deg,#5b8bff,#2b56d6);
            position:relative;
          }
          .ico::before{
            content:"";position:absolute;left:4px;top:4px;width:5px;height:1.6px;border-radius:2px;
            background:#fff;box-shadow:0 3px 0 #fff,0 6px 0 #fff;
          }
          .ttl{font-weight:600;font-size:12.5px;letter-spacing:.2px}
          .cnt{margin-left:auto;font-size:11px;color:#8f9ab4;font-variant-numeric:tabular-nums}
          .x{
            all:unset;width:18px;height:18px;line-height:18px;text-align:center;
            border-radius:5px;color:#8f9ab4;cursor:pointer;font-size:12px;
          }
          .x:hover{background:rgba(255,255,255,.1);color:#fff}
          .meta{
            font-size:11.5px;color:#9aa4bd;white-space:nowrap;overflow:hidden;
            text-overflow:ellipsis;margin-bottom:7px;
          }
          .meta.err{color:#ff8b8b}
          .paste{
            width:100%;height:58px;box-sizing:border-box;resize:vertical;
            margin:0 0 8px;padding:7px 8px;border-radius:8px;
            border:1px solid rgba(255,255,255,.14);
            background:rgba(255,255,255,.06);color:#f3f5fa;
            font:12px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;
            outline:none;user-select:text;
          }
          .paste::placeholder{color:#7b859c}
          .paste:focus{border-color:#5b8bff;background:rgba(255,255,255,.09)}
          .paste:disabled{opacity:.55;cursor:not-allowed}
          .bar{height:3px;border-radius:3px;background:rgba(255,255,255,.14);overflow:hidden;margin-bottom:9px}
          .bar i{display:block;height:100%;width:0;background:#5b8bff;border-radius:3px;transition:width .1s linear}
          .card.done .bar i{background:#3ecf8e}
          .foot{display:flex;gap:7px}
          button{
            all:unset;flex:1;text-align:center;cursor:pointer;border-radius:8px;
            padding:7px 0;font-size:12px;font-weight:500;
          }
          .b2{background:rgba(255,255,255,.10);color:#e8ecf6}
          .b2:hover{background:rgba(255,255,255,.17)}
          .b1{background:#3d6fff;color:#fff}
          .b1:hover{filter:brightness(1.08)}
          .b1.stop{background:#d9534f}
          .card.busy .b2{opacity:.5;pointer-events:none}
        </style>
        <div class="card" id="card">
          <div class="head">
            <span class="ico"></span>
            <span class="ttl">逐字录入</span>
            <span class="cnt" id="cnt"></span>
            <button class="x" id="close" title="关闭">✕</button>
          </div>
          <div class="meta" id="meta">未读取内容</div>
          <textarea class="paste" id="paste" data-zt-panel-field="1" spellcheck="false" placeholder="在这里粘贴要录入的内容，也可以点「读取剪贴板」"></textarea>
          <div class="bar"><i id="fill"></i></div>
          <div class="foot">
            <button class="b2" id="read">读取剪贴板</button>
            <button class="b1" id="go">开始录入</button>
          </div>
        </div>`;

      this.host = host;
      this.root = root;
      this.els = {
        card: root.getElementById('card'),
        cnt: root.getElementById('cnt'),
        meta: root.getElementById('meta'),
        paste: root.getElementById('paste'),
        fill: root.getElementById('fill'),
        read: root.getElementById('read'),
        go: root.getElementById('go'),
        close: root.getElementById('close')
      };

      // 防止点面板时把输入框的焦点/光标弄丢，但允许手动粘贴框正常聚焦与输入
      const keepFocus = (e) => {
        // 监听器挂在 shadow host 上，事件会重定向到 host，必须看完整路径
        const path = (typeof e.composedPath === 'function' && e.composedPath()) || [];
        for (const node of path) {
          if (node && node.nodeType === 1 && node.hasAttribute &&
              node.hasAttribute('data-zt-panel-field')) return;
        }
        e.preventDefault();
      };
      host.addEventListener('pointerdown', keepFocus, true);
      host.addEventListener('mousedown', keepFocus, true);

      this.els.paste.addEventListener('input', () => {
        this.buffer = this.els.paste.value;
        this.bufferOwner = this.anchor; // 标记这段内容属于当前目标框
        const n = Array.from(this.buffer).length;
        this.els.cnt.textContent = n ? String(n) : '';
        if (n) this.setMeta(`目标：${this.targetLabel || '输入框'} · 已粘贴 ${n} 个字符`);
      });

      this.els.close.addEventListener('click', () => this.hide());
      this.els.read.addEventListener('click', () => this.handleRead());
      this.els.go.addEventListener('click', () => this.handleGo());

      (document.body || document.documentElement).appendChild(host);
    },

    async handleRead() {
      this.cancelAutoHide(); // 用户正在操作面板，取消待执行的自动收起
      this.setMeta('正在读取剪贴板…');
      const text = await readClipboard();
      if (!text) {
        this.setMeta('读取失败，请在面板输入框里粘贴内容', 'err');
        return;
      }
      this.buffer = text;
      this.bufferOwner = this.anchor;
      if (this.els.paste) this.els.paste.value = text;
      this.setMeta(`已读取 ${Array.from(text).length} 个字符`);
      this.els.cnt.textContent = `${Array.from(text).length}`;
      if (this.anchor && this.anchor.isConnected) {
        try { this.anchor.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
      }
    },

    async handleGo() {
      this.cancelAutoHide();
      if (session || remoteTyping) {
        stopSession('go-toggle');
        remoteTyping = false;
        bg({ type: 'ZT_STOP_OTHERS' }); // 录入跑在子 frame 里时，靠这条消息停掉它
        this.setState('idle');
        this.setMeta('已停止');
        return;
      }

      const el = this.anchor && this.anchor.isConnected ? this.anchor : getTarget();
      if (!el) {
        // 目标在子 frame 里：本 frame 没有元素，交给后台把内容路由到那个 frame 去录
        if (this.remote || (remoteTarget && remoteTarget.info)) return this.handleGoRemote();
        this.setMeta('请先在页面里点一下要填的输入框', 'err');
        return;
      }
      this.remote = false;
      this.anchor = el;
      // 目标换了但内容还是上一题的：丢弃，要求重新粘贴
      if (this.buffer && this.bufferOwner && this.bufferOwner !== el) {
        this.dropBuffer();
        this.setMeta('已切换到新输入框，请重新粘贴内容', 'err');
        return;
      }
      if (!this.buffer) {
        this.setMeta('正在读取剪贴板…');
        const text = await readClipboard();
        if (!text) {
          this.setMeta('剪贴板为空或读取失败，请在面板输入框里粘贴', 'err');
          return;
        }
        this.buffer = text;
        this.bufferOwner = el;
        if (this.els.paste) this.els.paste.value = text;
        this.els.cnt.textContent = `${Array.from(text).length}`;
      }

      // 关键：先让后台把其它 frame 里还在跑的会话停掉，避免两个框一起进字
      await bg({ type: 'ZT_STOP_OTHERS' });
      this.setMeta(`录入中 0 / ${Array.from(this.buffer).length}`);
      runTyping(el, this.buffer, { delay: settings.delay, jitter: settings.jitter, clear: settings.clear });
    },

    // 目标在子 frame 里（超星富文本编辑器、各类 iframe 答题框）：内容交给后台转发
    async handleGoRemote() {
      if (!this.buffer) {
        this.setMeta('正在读取剪贴板…');
        const text = await readClipboard();
        if (!text) {
          this.setMeta('剪贴板为空或读取失败，请在面板输入框里粘贴', 'err');
          return;
        }
        this.buffer = text;
        if (this.els.paste) this.els.paste.value = text;
        this.els.cnt.textContent = `${Array.from(text).length}`;
      }
      const total = Array.from(this.buffer).length;
      this.remote = true;
      this.setMeta(`正在定位答题区… 0 / ${total}`);
      remoteTyping = true;
      dock.sync();

      const opts = { delay: settings.delay, jitter: settings.jitter, clear: settings.clear };
      // 优先直连：答题框所在的 frame 上报目标时已经把自己的 frameId 带过来了，
      // 直接投递即可，不用再全页扫一遍（超星的十几个 iframe 会把这个扫描拖到超时）。
      let r = null;
      if (remoteTarget && remoteTarget.frameId != null) {
        r = await bg({ type: 'ZT_TYPE_TO', frameId: remoteTarget.frameId, text: this.buffer, opts });
      }
      if (!r || !r.ok) {
        r = await bg({ type: 'ZT_TYPE_ANY', text: this.buffer, opts });
      }
      if (!r || !r.ok) {
        remoteTyping = false;
        this.setState('idle');
        this.setMeta('没找到目标输入框，请重新点一下题目里的答题区', 'err');
        dock.sync();
        return;
      }
      this.setState('typing');
      this.setProgress(0, total);
      this.setMeta(`录入中 0 / ${total}`);
    },

    setMeta(text, kind) {
      dock.sync();
      if (!this.els.meta) return;
      this.els.meta.textContent = text;
      this.els.meta.className = 'meta' + (kind ? ' ' + kind : '');
    },

    setState(state) {
      if (!this.els.card) return;
      this.els.card.classList.toggle('done', state === 'done');
      this.els.card.classList.toggle('busy', state === 'typing');
      this.els.go.classList.toggle('stop', state === 'typing');
      this.els.go.textContent = state === 'typing' ? '停止' : '开始录入';
      if (this.els.paste) this.els.paste.disabled = state === 'typing';
      if (state === 'typing') {
        this.els.meta.className = 'meta';
      }
    },

    setProgress(done, total) {
      if (!this.els.fill) return;
      const pct = total ? Math.round((done / total) * 100) : 0;
      this.els.fill.style.width = pct + '%';
      if (this.els.cnt) this.els.cnt.textContent = `${done}/${total}`;
      if (session) this.setMeta(`录入中 ${done} / ${total}`);
    },

    show(el, remoteInfo) {
      // 先取消上一次录入排队的自动收起，否则它会在本次打开后把面板关掉
      this.cancelAutoHide();
      this.build();
      if (el) this.anchor = el;
      this.open = true;
      if (this.anchor && this.buffer && this.bufferOwner && this.bufferOwner !== this.anchor) {
        this.dropBuffer();
      }
      this.buffer = this.buffer || '';
      if (this.els.paste) this.els.paste.value = this.buffer;
      this.setState('idle');
      this.els.cnt.textContent = this.buffer ? `${Array.from(this.buffer).length}` : '';
      const target = this.anchor || getTarget();
      const info = remoteInfo || (remoteTarget && remoteTarget.info) || null;
      if (target) {
        this.anchor = target;
        this.remote = false;
        const d = describe(target);
        this.targetLabel = d.placeholder || d.label;
        this.setMeta(`目标：${this.targetLabel}`);
      } else if (info) {
        // 目标在子 frame 里，本 frame 拿不到元素，只能按描述显示并发起跨 frame 录入
        this.anchor = null;
        this.remote = true;
        this.targetLabel = info.placeholder || info.label || '';
        this.setMeta(`目标：${this.targetLabel}`);
      } else {
        this.remote = false;
        this.setMeta('请先在页面里点一下要填的输入框', 'err');
      }
      positionPanel();
      // 面板高度可能在渲染后才确定，稍后再校正一次
      requestAnimationFrame(positionPanel);
      // 录入面板已展开，控制台收起成小圆钮，避免两个面板重叠
      dock.setExpanded(false);
    },

    hide() {
      this.cancelAutoHide();
      if (session) stopSession('panel-hide');
      this.open = false;
      // 保留手动粘贴的内容，关闭面板后重新打开还能继续用
      this.anchor = null;
      if (this.host && this.host.parentNode) this.host.parentNode.removeChild(this.host);
      this.host = null;
      this.root = null;
      this.els = {};
    }
  };

  /* ---------------- 右下角常驻控制台 ----------------
   * 一个固定在视口右下角的小控件：默认收起成一个圆形按钮，
   * 点开后显示当前定位的目标 + 快捷按钮（打开录入面板 / 开始录入 / 停止）。
   * 只在顶层 frame 注入，避免 iframe 里重复出现。
   */
  const dock = {
    host: null,
    root: null,
    els: {},
    enabled: true,
    expanded: false,

    build() {
      if (this.host && this.host.isConnected) return;
      if (window.top !== window.self) return; // 只在最外层页面显示
      const host = document.createElement('div');
      host.setAttribute('data-zt-dock', '1');
      host.style.cssText = 'all:initial;position:fixed;right:16px;bottom:16px;z-index:2147483646;';
      const root = host.attachShadow({ mode: 'open' });
      root.innerHTML = `
        <style>
          :host{all:initial}
          .fab{
            width:44px;height:44px;border-radius:50%;box-sizing:border-box;
            display:flex;align-items:center;justify-content:center;cursor:pointer;
            color:#fff;font:700 16px/1 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;
            background:linear-gradient(145deg,#5b8bff,#2b56d6);
            border:1px solid rgba(255,255,255,.22);
            box-shadow:0 8px 24px rgba(12,16,28,.4);
            user-select:none;
          }
          .fab:hover{filter:brightness(1.08)}
          .win{
            width:212px;box-sizing:border-box;
            font:12px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;
            color:#f3f5fa;background:rgba(26,30,41,.97);
            border:1px solid rgba(255,255,255,.10);border-radius:12px;
            box-shadow:0 12px 34px rgba(12,16,28,.42);
            padding:9px 10px 10px;user-select:none;
          }
          .head{display:flex;align-items:center;gap:7px;margin-bottom:7px}
          .ico{
            width:15px;height:15px;border-radius:5px;flex:none;
            background:linear-gradient(145deg,#5b8bff,#2b56d6);position:relative;
          }
          .ico::before{
            content:"";position:absolute;left:4px;top:4px;width:5px;height:1.6px;border-radius:2px;
            background:#fff;box-shadow:0 3px 0 #fff,0 6px 0 #fff;
          }
          .ttl{font-weight:600;font-size:12px;letter-spacing:.2px}
          .mini{
            all:unset;margin-left:auto;width:18px;height:18px;line-height:18px;text-align:center;
            border-radius:5px;color:#9aa4bd;cursor:pointer;font-size:12px;
          }
          .mini:hover{background:rgba(255,255,255,.1);color:#fff}
          .target{
            font-size:11px;color:#9aa4bd;white-space:nowrap;overflow:hidden;
            text-overflow:ellipsis;margin-bottom:8px;padding:5px 7px;
            background:rgba(255,255,255,.05);border-radius:6px;
          }
          .row{display:flex;gap:6px;margin-bottom:6px}
          button.ctl{
            all:unset;flex:1;text-align:center;cursor:pointer;border-radius:7px;
            padding:7px 0;font-size:11.5px;font-weight:500;
          }
          .primary{background:#3d6fff;color:#fff}
          .primary:hover{filter:brightness(1.08)}
          .ghost{background:rgba(255,255,255,.10);color:#e8ecf6}
          .ghost:hover{background:rgba(255,255,255,.17)}
          .stop{background:#d9534f;color:#fff}
          .status{font-size:10.5px;color:#8f9ab4;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
          [hidden]{display:none !important}
        </style>
        <div class="fab" id="fab" title="逐字录入控制台">录</div>
        <div class="win" id="win" hidden>
          <div class="head">
            <span class="ico"></span>
            <span class="ttl">逐字录入</span>
            <button class="mini" id="mini" title="收起">✕</button>
          </div>
          <div class="target" id="target">未定位输入框</div>
          <div class="row">
            <button class="ctl primary" id="openPanel">录入面板</button>
            <button class="ctl ghost" id="start">开始录入</button>
          </div>
          <div class="status" id="status">点一下要填的输入框</div>
        </div>`;

      this.host = host;
      this.root = root;
      this.els = {
        fab: root.getElementById('fab'),
        win: root.getElementById('win'),
        target: root.getElementById('target'),
        openPanel: root.getElementById('openPanel'),
        start: root.getElementById('start'),
        status: root.getElementById('status'),
        mini: root.getElementById('mini')
      };

      // 点控件时不抢走目标输入框的焦点
      const keep = (e) => e.preventDefault();
      host.addEventListener('pointerdown', keep, true);
      host.addEventListener('mousedown', keep, true);

      this.els.fab.addEventListener('click', () => this.setExpanded(true));
      this.els.mini.addEventListener('click', () => this.setExpanded(false));
      this.els.openPanel.addEventListener('click', () => this.togglePanel());
      this.els.start.addEventListener('click', () => this.handleStart());

      (document.body || document.documentElement).appendChild(host);
      this.sync();
    },

    setEnabled(on) {
      this.enabled = !!on;
      if (!this.enabled) {
        if (this.host && this.host.parentNode) this.host.parentNode.removeChild(this.host);
        this.host = null;
        this.root = null;
        this.els = {};
        return;
      }
      this.build();
    },

    setExpanded(v) {
      this.expanded = !!v;
      if (!this.els.fab) return;
      this.els.fab.hidden = this.expanded;
      this.els.win.hidden = !this.expanded;
      if (this.expanded) this.sync();
    },

    sync() {
      if (!this.els.target) return;
      const el = getTarget();
      const info = el ? describe(el) : (remoteTarget && remoteTarget.info) || null;
      if (info) {
        this.els.target.textContent = `目标：${info.placeholder || info.label}`;
        this.els.target.title = this.els.target.textContent;
      } else {
        this.els.target.textContent = '未定位输入框';
        this.els.target.title = '';
      }
      const typing = !!session || remoteTyping;
      this.els.start.textContent = typing ? '停止录入' : '开始录入';
      this.els.start.className = 'ctl ' + (typing ? 'stop' : 'ghost');
      if (typing) {
        this.els.status.textContent = `录入中…`;
      } else if (panel.buffer) {
        this.els.status.textContent = `已就绪 ${Array.from(panel.buffer).length} 字`;
      } else {
        this.els.status.textContent = '点一下要填的输入框';
      }
    },

    togglePanel() {
      if (panel.open) {
        panel.hide();
        return;
      }
      const el = getTarget();
      if (el) panel.show(el);
      else if (remoteTarget && remoteTarget.info) panel.show(null, remoteTarget.info);
      else panel.show();
      this.sync();
    },

    handleStart() {
      if (session || remoteTyping) {
        stopSession('dock-stop');
        remoteTyping = false;
        bg({ type: 'ZT_STOP_OTHERS' }); // 录入在子 frame 里跑，用这条停掉它
        this.sync();
        return;
      }
      if (!panel.open) {
        const el = getTarget();
        if (el) panel.show(el);
        else if (remoteTarget && remoteTarget.info) panel.show(null, remoteTarget.info);
      }
      panel.handleGo().then(() => this.sync()).catch(() => {});
    }
  };

  // 首次按设置决定是否创建控制台（默认开启）
  chrome.storage.local.get(['zt_dock'], (o) => {
    dock.setEnabled(o.zt_dock !== false);
  });
  chrome.storage.onChanged.addListener((ch) => {
    if (Object.prototype.hasOwnProperty.call(ch, 'zt_dock')) {
      dock.setEnabled(ch.zt_dock.newValue !== false);
    }
  });

  function positionPanel() {
    const host = panel.host;
    if (!host || !host.isConnected) return;
    const el = panel.anchor;

    // 目标在子 frame 里，本 frame 拿不到元素：用子 frame 报上来的坐标贴着它显示
    if (!el) {
      const W = 268;
      const H = host.offsetHeight || 128;
      const rr = (remoteTarget && remoteTarget.rect) || null;
      host.style.position = 'fixed';
      if (rr && rr.width) {
        let left = rr.left;
        if (left + W > window.innerWidth - 8) left = Math.max(8, window.innerWidth - W - 8);
        if (left < 8) left = 8;
        let top = rr.top + rr.height + 8;
        if (top + H > window.innerHeight - 8) top = Math.max(8, rr.top - H - 8);
        if (top < 8) top = 8;
        host.style.left = Math.round(left) + 'px';
        host.style.top = Math.round(top) + 'px';
        return;
      }
      // 连坐标都拿不到（跨域 iframe）：贴右下角悬浮
      host.style.left = Math.max(8, window.innerWidth - W - 16) + 'px';
      host.style.top = Math.max(8, window.innerHeight - H - 76) + 'px';
      return;
    }
    if (!el.isConnected) return;
    host.style.position = 'absolute';

    const rect = el.getBoundingClientRect();
    const W = 268;
    const H = host.offsetHeight || 108;
    const gap = 8;
    const vw = document.documentElement.clientWidth;

    let left = rect.left + window.scrollX;
    if (left + W > vw - 8) left = Math.max(8, vw - W - 8);
    if (left < 8) left = 8;

    let top = rect.bottom + window.scrollY + gap;
    if (rect.bottom + gap + H > window.innerHeight) {
      const above = rect.top + window.scrollY - H - gap;
      if (above > window.scrollY + 4) top = above;
    }

    host.style.left = Math.round(left) + 'px';
    host.style.top = Math.round(top) + 'px';
  }

  let posTimer = 0;
  function scheduleReposition() {
    if (!panel.open) return;
    clearTimeout(posTimer);
    posTimer = setTimeout(positionPanel, 60);
  }

  /* 事件绑定：document.write 换掉文档后自动重新绑定。
   * document.open() 会清空 window / document 上的全部事件监听，
   * 所以不能只在脚本开头绑一次，必须盯着 document 有没有被换过。 */
  /* 事件绑定：每 300ms 幂等地补绑一次。
   * 为什么不能只在开头绑一次：document.write / document.open() 会清空 window 与
   * document 上的全部事件监听，但 **不会换掉 Document 对象**（身份比对检测不到）。
   * 超星学习通的 UEditor 答题框正是这种结构 —— 表现为点击编辑区完全识别不到目标。
   * addEventListener 对「同一个函数 + 同样的捕获标志」是幂等的，重复调用不会重复触发，
   * 所以定时补绑既安全又能自动从监听被清空的状态里恢复。 */
  let boundRoot = null;
  let replaceCount = 0;
  let bindErr = '';

  /* 节点自愈：老站点（超星就是典型）会整块替换 body 甚至重写文档，
   * 把我们插进去的 host 一起冲掉 —— 表现就是「扩展像没装一样，悬浮窗不见了」。
   * 每 300ms 检查一次，掉了就按当前状态重建。 */
  let healing = false;
  function ensureNodes() {
    if (healing) return;
    healing = true;
    try {
      if (window.top === window.self && dock.enabled &&
          (!dock.host || !dock.host.isConnected)) {
        dock.host = null;
        dock.root = null;
        dock.els = {};
        dock.build();
      }
      if (panel.open && (!panel.host || !panel.host.isConnected)) {
        const el = getTarget();
        const info = (remoteTarget && remoteTarget.info) || null;
        panel.open = false;
        panel.host = null;
        panel.root = null;
        panel.els = {};
        if (el || info) panel.show(el, el ? null : info);
      }
    } catch (e) {
      bindErr = (e && e.message) ? e.message : String(e);
    } finally {
      healing = false;
    }
  }

  function ensureEvents() {
    const root = document.documentElement || null;
    let replaced = false;
    if (boundRoot !== null && root !== null && boundRoot !== root) {
      replaced = true;
      replaceCount++;
    }
    boundRoot = root;

    try {
      if (replaced) {
        // 旧文档里的面板/控制台节点已经不可用了，清掉引用以便按需重建
        panel.host = null;
        panel.root = null;
        panel.els = {};
        panel.open = false;
        dock.host = null;
        dock.root = null;
        dock.els = {};
      }

      window.addEventListener('focusin', track, true);
      window.addEventListener('pointerdown', track, true);
      document.addEventListener('focusin', track, true);
      document.addEventListener('pointerdown', track, true);
      window.addEventListener('focusout', onFocusOut, true);
      document.addEventListener('focusout', onFocusOut, true);
      window.addEventListener('scroll', scheduleReposition, true);
      window.addEventListener('resize', scheduleReposition);

      ensureNodes();
    } catch (e) {
      bindErr = (e && e.message) ? e.message : String(e);
    }
  }
  ensureEvents();
  setInterval(ensureEvents, 300);

  /* ---------------- 消息处理 ---------------- */

  function shouldAnswer(msg) {
    if (msg && msg.onlyFrameId != null && myFrameId != null && msg.onlyFrameId !== myFrameId) return false;
    return true;
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || !msg.type) return;

    if (msg.type === 'ZT_PROBE') {
      if (!shouldAnswer(msg)) return;
      const el = getTarget();
      if (!el) return; // 让有目标的 frame 应答
      sendResponse({ ok: true, info: describe(el) });
      return;
    }

    if (msg.type === 'ZT_SHOW_PANEL') {
      if (!shouldAnswer(msg)) return;
      const el = getTarget();
      const info = msg.info || (remoteTarget && remoteTarget.info) || null;
      if (!el && !info) return;
      panel.show(el, el ? null : info);
      sendResponse({ ok: true, info: el ? describe(el) : info });
      return;
    }

    // 子 frame 上报的目标：顶层控制台据此显示，并支持从这里发起录入
    if (msg.type === 'ZT_TARGET_REMOTE') {
      if (window.top !== window.self) return;
      remoteTarget = {
        info: msg.info || null,
        rect: msg.rect || null,
        frameId: (typeof msg.frameId === 'number' ? msg.frameId : null),
        ts: msg.ts || Date.now()
      };
      if (panel.open && !panel.anchor && remoteTarget.info) {
        const d = remoteTarget.info;
        panel.remote = true;
        panel.targetLabel = d.placeholder || d.label || '';
        panel.setMeta(`目标：${panel.targetLabel}`);
        positionPanel();
      } else if (!panel.open && settings.autoPanel !== false && !session && remoteTarget.info) {
        // 答题框在 iframe 里（超星富文本编辑器就是）：顶层替它把面板浮到编辑区旁边
        clearTimeout(autoPanelTimer);
        autoPanelTimer = setTimeout(() => {
          if (panel.open || session) return;
          if (!remoteTarget || !remoteTarget.info) return;
          panel.show(null, remoteTarget.info);
          dock.setExpanded(false);
        }, 260);
      }
      dock.sync();
      sendResponse({ ok: true });
      return;
    }

    // 子 frame 的录入进度：顶层把状态同步到面板/控制台
    if (msg.type === 'ZT_PROGRESS') {
      if (window.top !== window.self) return;
      remoteTyping = !!msg.running;
      if (msg.running) {
        if (panel.open) {
          panel.setState('typing');
          panel.setProgress(msg.done || 0, msg.total || 0);
        }
      } else {
        if (panel.open) {
          panel.setState(msg.total ? 'done' : 'idle');
          panel.setMeta(msg.total ? `已完成 ${msg.total} 个字符` : '已停止');
          panel.scheduleAutoHide(2200);
        }
      }
      dock.sync();
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'ZT_HIDE_PANEL') {
      if (!shouldAnswer(msg)) return;
      panel.hide();
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'ZT_TYPE') {
      if (!shouldAnswer(msg)) return;
      const el = getTarget();
      if (!el) return;
      sendResponse({ ok: true, info: describe(el) });
      // 从弹窗备用入口触发时，也在页面上给出可见的进度面板。
      // 顶层已经有一份面板了，子 frame 里不再重复弹一个（否则会被 iframe 边界裁掉）
      if (!panel.open && window.top === window.self) panel.show(el);
      if (msg.text) {
        panel.buffer = msg.text;
        panel.bufferOwner = el;
        if (panel.els.paste) panel.els.paste.value = msg.text;
      }
      runTyping(el, msg.text, msg.opts).catch(() => {});
      return;
    }

    if (msg.type === 'ZT_STOP') {
      if (msg.exceptFrameId != null && myFrameId != null && msg.exceptFrameId === myFrameId) {
        sendResponse({ ok: true, skipped: true });
        return;
      }
      stopSession('zt-stop');
      sendResponse({ ok: true });
      return;
    }
  });

  // 调试/自动化测试用：往当前页面自己的输入框里打字
  window.__ztRun = (text, opts) => {
    const el = getTarget();
    if (!el) return false;
    runTyping(el, text, opts).catch(() => {});
    return true;
  };
  window.__ztPanel = () => panel;
  window.__ztRebind = ensureEvents;                  // 手动补绑（测试用）
  window.__ztBound = () => boundRoot === (document.documentElement || null);
  window.__ztBindInfo = () => ({ replaced: replaceCount, err: bindErr });
  window.__ztSession = () => (session ? { stop: session.stop, done: session.done } : null);
})();
