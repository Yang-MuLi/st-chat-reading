/**
 * 酒馆的 /chat-jump、键盘聚焦、浏览器拖选及嵌入页都能在外层没有滚轮事件时移动正文。
 * 只在当前聊天区区分主动翻页与脚本定位，不改浏览器原型或酒馆命令。
 * @param {HTMLElement} chat 聊天滚动区
 * @param {AbortSignal} signal 扩展生命周期
 * @param {Function} acceptFocus 立即接纳键盘聚焦造成的聊天区滚动
 * @param {Function} hold 当前是否应该把正文留在原处
 */
export function observeNavigation(chat, signal, acceptFocus, hold, onFrameGesture = null) {
    let goals, press, key;
    const listen = (node, type, handler) => node.addEventListener(type, handler, { capture: true, passive: true, signal });

    // Tab 和酒馆的编辑快捷键会先滚动再发 focusin。就在这一次按键里更新锚点，
    // 避免首帧前被拉回，也不把后台聚焦或随后到达的自动滚动认作主动翻页。
    listen(window, 'keydown', event => {
        key = null;
        if (!event.isTrusted || event.isComposing || event.defaultPrevented || event.altKey || event.metaKey) return;
        const tab = event.key === 'Tab' && !event.ctrlKey;
        const edit = event.key === 'ArrowUp' && !event.shiftKey && event.target.id === 'send_textarea' && !event.target.value;
        const activate = event.key === 'Enter' && !event.ctrlKey && chat.contains(event.target) && event.target.closest('.mes_edit, .mes_reasoning_edit');
        if (!tab && !edit && !activate) return;
        const fullEdit = edit || (activate && event.target.closest('.mes_edit'));
        const action = { tab, fullEdit, top: chat.scrollTop };
        key = action;
        setTimeout(() => { if (key === action) key = null; }, 0);
    });
    listen(document, 'focusin', event => {
        const action = key;
        carry = null;
        key = null;
        const target = event.target;
        if (!action || !event.isTrusted || !chat.contains(target)) return;
        const row = target.closest('.mes');
        const editor = target.matches('#curEditTextarea, .reasoning_edit_textarea');
        if (!row || (!action.tab && !editor)) return;
        // 推理已展开时，酒馆在一次正文编辑里依次聚焦两个输入框。
        // 保留这次按键给同一楼层的正文，单独编辑推理或用 Tab 选中它时仍正常显示。
        if (action.reasoning && (row !== action.reasoning || target.id !== 'curEditTextarea')) return;
        if (action.fullEdit && target.matches('.reasoning_edit_textarea')) {
            action.reasoning = row;
            key = action;
            return;
        }

        // 浏览器有时只露出文本光标附近的一行。放得下时连同编辑工具栏一起显示。
        const height = chat.clientHeight;
        const top = chat.getBoundingClientRect().top + chat.clientTop;
        const box = target.getBoundingClientRect();
        const rowTop = editor ? row.getBoundingClientRect().top : box.top;
        const start = box.bottom - rowTop <= height ? rowTop : box.top;
        if (box.height <= height && start < top) chat.scrollTop += start - top;
        else if (box.height <= height && box.bottom > top + height) chat.scrollTop += box.bottom - top - height;
        if (chat.scrollTop !== action.top) acceptFocus();
    });

    // 状态栏的内页滑到边缘后，浏览器可以继续滚父聊天。同源内页直接被动监听
    // 真实滚轮和触屏手势，彻底消除移出视口后的拖拽锁死和布局误判；跨域内页
    // 仅在总高未变、且近期确实接触过卡片时才走外框兜底。
    const frames = chat.getElementsByTagName?.('iframe');
    let height = 0, viewport = 0, writeFrame, observed, observer;
    let smoothUntil = 0;
    let carry;
    let hoveredFrame = null, hoverNonFrame = false;
    const methods = new Map();
    const attachedFrames = new Map();

    function detachFrame(frame) {
        const entry = attachedFrames.get(frame);
        if (!entry) return;
        entry.controller.abort();
        attachedFrames.delete(frame);
    }

    function attachFrame(frame) {
        if (!frame || !onFrameGesture || !chat.contains(frame)) return;
        let win, doc;
        try {
            win = frame.contentWindow;
            doc = frame.contentDocument;
            if (!win || !doc) return;
        } catch {
            return;
        }
        const existing = attachedFrames.get(frame);
        if (existing?.win === win && existing.doc === doc) return;
        if (existing) detachFrame(frame);
        const controller = new AbortController();
        const opts = { capture: true, passive: true, signal: controller.signal };
        try {
            win.addEventListener('wheel', event => {
                if (event.isTrusted && event.deltaY && !event.ctrlKey) onFrameGesture('wheel', event);
            }, opts);
            win.addEventListener('touchstart', event => {
                if (event.isTrusted && event.touches.length === 1) onFrameGesture('touch', event);
            }, opts);
            win.addEventListener('touchmove', event => {
                if (event.isTrusted && event.touches.length === 1) onFrameGesture('touch', event);
            }, opts);
            attachedFrames.set(frame, { win, doc, controller });
        } catch {
            controller.abort();
        }
    }

    function syncAttachedFrames() {
        for (const frame of attachedFrames.keys()) {
            if (!chat.contains(frame)) detachFrame(frame);
        }
        if (!frames?.length) return;
        for (const frame of frames) attachFrame(frame);
    }

    function written(name, options) {
        if (!height) return;
        const previous = carry;
        carry = null;
        if (options?.behavior === 'smooth') {
            // 已经到底时再跳底不会产生 scrollend。空操作不能占用下一次滚轮。
            const from = chat.scrollTop;
            const to = Number(options.top) + (name === 'scrollBy' ? from : 0);
            const target = Math.max(0, Math.min(to, chat.scrollHeight - chat.clientHeight));
            if (!Number.isFinite(target) || Math.abs(target - from) <= 1) return;
            const time = performance.now();
            smoothUntil = time + 1200;
            // 刚离开卡片时，外来平滑滚动的头几像素可能在 scroll 通知前显示。
            // 等本次同步调用结束再判断，给酒馆 /chat-jump 留出标记目标的机会。
            if (previous && time < previous.until + 100) queueMicrotask(() => {
                if (smoothUntil !== time + 1200 || !hold?.() || chat.scrollTop !== from
                    || chat.querySelector(':scope > .mes[mesid].flash.animated')) return;
                smoothUntil = 0;
                chat.scrollTo({ top: from, behavior: 'instant' });
            });
        }
        if (writeFrame == null) writeFrame = requestAnimationFrame(() => { writeFrame = null; });
    }

    function releaseFrames() {
        if (writeFrame != null) cancelAnimationFrame(writeFrame);
        writeFrame = null;
        height = viewport = smoothUntil = 0;
        carry = null;
        hoveredFrame = null;
        hoverNonFrame = false;
        observer?.disconnect();
        observed = null;
        for (const frame of [...attachedFrames.keys()]) detachFrame(frame);
        for (const [name, method] of methods) if (chat[name] === method) delete chat[name];
        methods.clear();
    }

    function layout() {
        const frame = frames?.[0];
        if (!frame) {
            if (observed || attachedFrames.size) releaseFrames();
            return;
        }
        // 占位块和状态栏可能等高，替换时整层消息没有尺寸变化。用 load
        // 接住装入，只观察第一个外框；它移除后再交给剩余的第一个。
        if (observed !== frame) {
            observer ??= new ResizeObserver(layout);
            observer.disconnect();
            observer.observe(frame);
            observed = frame;
        }
        syncAttachedFrames();
        height = chat.scrollHeight;
        viewport = chat.clientHeight;
        // 脚本滚动也会派发可信的 scroll。仅在有嵌入页时标记当前聊天的
        // 直接调用，保留原方法、参数及返回值，不覆盖其他扩展自定义的方法。
        if (methods.size || !Object.isExtensible(chat)) return;
        for (const name of ['scrollTo', 'scrollBy', 'scroll']) {
            if (Object.hasOwn(chat, name) || typeof chat[name] !== 'function') continue;
            const original = chat[name];
            function method(...args) {
                if (this === chat) written(name, args[0]);
                return original.apply(this, args);
            }
            Object.defineProperty(chat, name, { configurable: true, writable: true, value: method });
            methods.set(name, method);
        }
    }

    function fromFrame(delta) {
        const time = performance.now();
        if (!height || writeFrame != null || time < smoothUntil || !frames[0] || Math.abs(delta) > viewport
            || chat.clientHeight !== viewport || !document.hasFocus()) return false;
        // 总高变化说明刚刚发生布局伸缩（如卡片加载或宏展开），绝不能误认成用户划卡片。
        if (chat.scrollHeight !== height) return false;
        // 跨域小卡片刚被滚出视口时，同一段平滑滚动仍可能由原内页交给外层。
        // 只接续紧挨着的同向位移，脚本定位或外层收到新的滚轮就撤销。
        const previous = carry;
        carry = null;
        if (previous && time < previous.until && delta * previous.delta > 0 && chat.contains(previous.frame)) {
            if (previous.ended) {
                const count = Math.round(previous.delta / delta);
                return count >= 1 && Math.abs(previous.delta - count * delta) <= 1;
            }
            previous.until = time + 180;
            carry = previous;
            return true;
        }
        // 明确悬停在正文而非内嵌页上时，不把突发滚动归因给无关的卡片。
        if (hoverNonFrame && !hoveredFrame) return false;
        // 用滚动前的位置检查可见性，滚轮可能刚好把小卡片移出屏幕。
        const box = chat.getBoundingClientRect();
        const top = box.top + chat.clientTop - delta;
        for (const frame of frames) {
            // 同源内页已直接监听真实 wheel / touch，不靠可见性盲猜，避免把非用户滚动覆写进进度。
            if (attachedFrames.has(frame)) continue;
            const rect = frame.getBoundingClientRect();
            if (!rect.width || !rect.height || rect.bottom <= top || rect.top >= top + viewport
                || rect.right <= box.left || rect.left >= box.right || !frame.closest('.mes_text')) continue;
            const css = getComputedStyle(frame);
            if (css.pointerEvents !== 'none' && css.visibility === 'visible') {
                if (rect.bottom <= top + delta || rect.top >= top + delta + viewport) {
                    carry = { frame, delta, until: time + 180 };
                }
                return true;
            }
        }
        return false;
    }
    listen(chat, 'pointerover', event => {
        if (event.pointerType === 'touch') return;
        const frame = event.target?.tagName === 'IFRAME' ? event.target : null;
        hoveredFrame = frame;
        hoverNonFrame = !frame;
    });
    listen(chat, 'pointerleave', () => { hoveredFrame = null; hoverNonFrame = false; });
    listen(chat, 'wheel', () => { carry = null; });
    listen(chat, 'load', event => {
        if (event.target.tagName === 'IFRAME') {
            attachFrame(event.target);
            layout();
        }
    });
    listen(chat, 'scrollend', () => {
        smoothUntil = 0;
        if (!carry) return;
        // 桌面浏览器可能已经把下一格也发给了刚离屏的卡片。
        // 结束后只再接一格紧邻、同向的位移。前一次可能合并了多格。
        carry.ended = true;
        carry.until = Math.min(carry.until, performance.now() + 16);
    });
    signal.addEventListener('abort', releaseFrames, { once: true });

    // /chat-jump 及其别名在启动平滑滚动后高亮目标行。连续跳到同一行时，
    // 高亮可能没消失，不能依赖 class 变化。仅在原本要拦截的位移上核对目标。
    function startsJump(from, to) {
        goals = [];
        for (const row of chat.querySelectorAll(':scope > .mes[mesid].flash.animated')) {
            if (!row.style.getPropertyValue('--animation-duration')) continue;
            const offset = row.getBoundingClientRect().top - chat.getBoundingClientRect().top;
            const goal = Math.max(0, Math.min(to + offset, chat.scrollHeight - chat.clientHeight));
            if ((to - from) * (goal - from) > 0 && Math.abs(to - from) <= Math.abs(goal - from) + 1) goals.push(goal);
        }
        return goals.length > 0;
    }

    // 普通滚动也可能朝着旧高亮移动。只有停在酒馆算出的目标上才算一次跳转。
    function arrived() {
        const reached = goals.some(goal => Math.abs(goal - chat.scrollTop) <= 1);
        goals = null;
        return reached;
    }

    listen(chat, 'pointerdown', event => {
        press = null;
        if (event.pointerType !== 'mouse' || event.button !== 0 || !event.target.closest('.mes_text')) return;
        press = { id: event.pointerId, y: event.clientY };
    });
    listen(window, 'pointermove', event => {
        if (press?.id !== event.pointerId) return;
        if (event.buttons & 1) press.y = event.clientY;
        else press = null;
    });
    for (const type of ['pointerup', 'pointercancel']) {
        listen(window, type, event => {
            if (event.pointerId === press?.id) press = null;
        });
    }
    // 第一次按正文会使原先聚焦的发送框失焦，只有整个窗口失焦才算中断。
    listen(window, 'blur', event => { if (event.target === window) press = carry = null; });

    function selecting(delta) {
        if (!press) return false;
        const selection = document.getSelection();
        if (!selection || selection.isCollapsed || !chat.contains(selection.anchorNode)) return false;
        const box = chat.getBoundingClientRect();
        return delta > 0 ? press.y >= box.bottom - 4 : press.y <= box.top + 4;
    }

    return { layout, written, fromFrame, startsJump, jumping: () => Boolean(goals?.length), arrived, selecting, reset() { goals = press = key = carry = null; } };
}
