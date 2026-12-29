import { canMove, capture, conversation, latest, messageAt, nearbyTurns, scrollToSpot, startOf, tailId } from './anchors.js';

// 酒馆加载后 200 ms 才检查媒体，接下来一秒内仍可能滚到底部。
const SETTLE_MS = 1500;
const MEDIA_MS = 6000;
const context = () => SillyTavern.getContext();

export function createReader(chat, settings, signal, onManual, onUpdate) {
    let key = conversation(context());
    let messages = context().chat;
    let saved, origin;
    let layout, timer, frame;
    let mediaUntil = 0;
    let recovery = null;
    let gestureUntil = 0;
    let gestureTop = 0;
    let dragging = false;
    let reflow = null;

    const atEnd = () => chat.scrollHeight - chat.clientHeight - chat.scrollTop <= 1;
    const sizes = new ResizeObserver(schedule);
    const listen = (node, type, handler, capture = false) =>
        node.addEventListener(type, handler, { passive: true, capture, signal });

    function stopLayout() {
        clearTimeout(timer);
        if (frame != null) cancelAnimationFrame(frame);
        frame = null;
        sizes.disconnect();
        layout = null;
    }

    function interrupt() {
        stopLayout();
        recovery = null;
        reflow = null;
        gestureUntil = mediaUntil = 0;
        dragging = false;
    }

    function reset() {
        interrupt();
        saved = origin = null;
        onUpdate();
    }

    function apply() {
        frame = null;
        if (!layout || document.hidden || !chat.clientHeight) return;
        const { last, spot } = layout;
        if (last.parentElement !== chat || !last.classList.contains('last_mes')) return stopLayout();
        if (layout.waiting && context().isGenerating()) return;
        if (layout.waiting) resume();
        scrollToSpot(chat, spot);
    }

    function schedule() {
        if (layout && frame == null && !document.hidden) frame = requestAnimationFrame(apply);
    }

    function resume() {
        if (!layout) return;
        clearTimeout(timer);
        if (document.hidden) return;
        if (layout.waiting && context().isGenerating()) {
            // 有的扩展结束时只清理发送状态，不发 ENDED，补一次检查后停止等待。
            timer = setTimeout(() => {
                if (!context().isGenerating()) settleGeneration();
                else timer = setTimeout(stopLayout, 30000);
            }, SETTLE_MS);
        } else {
            layout.waiting = false;
            timer = setTimeout(stopLayout, SETTLE_MS);
        }
        mediaUntil = performance.now() + MEDIA_MS;
        schedule();
    }

    function opened() {
        interrupt();
        const c = context();
        const next = conversation(c);
        const last = latest(chat);
        messages = c.chat;
        const tail = tailId(messages);
        if (!next || next !== key || !last) saved = origin = null;
        key = next;
        if (origin && !messageAt(chat, origin.id)) origin = null;
        if (saved && (!settings.remember || saved.tail !== tail || (!saved.spot.end && !messageAt(chat, saved.spot.id)))) saved = null;
        onUpdate();
        if (!key || !last) return;

        // 只根据读者主动滚动留下的书签恢复。此时旧 DOM 已被移除，不能再取 scrollTop。
        const spot = saved?.spot ?? (settings.open ? startOf(last, settings.gap) : null);
        if (!spot) return;
        layout = { last, spot, waiting: c.isGenerating() };
        sizes.observe(chat);
        sizes.observe(last);
        const target = messageAt(chat, spot.id);
        if (target && target !== last) sizes.observe(target);
        resume();
    }

    function settleGeneration() {
        if (!layout?.waiting) return;
        layout.waiting = false;
        resume();
    }

    function save(spot) {
        if (spot) saved = { spot, tail: tailId(messages) };
    }

    function generated(moved) {
        // 续写会更新 send_date，只延续本次生成中手动选过的位置。
        if (!moved) saved = origin = null;
        else if (saved) saved.tail = tailId(messages);
        onUpdate();
    }

    function showReply() {
        const last = latest(chat);
        if (!last) return;
        interrupt();
        scrollToSpot(chat, startOf(last, settings.gap), settings.smooth);
    }

    function intend() {
        if (!key) return;
        reflow = null;
        stopLayout();
        recovery = null;
        gestureTop = chat.scrollTop;
        gestureUntil = performance.now() + 340;
    }

    function scrolled() {
        onUpdate();
        if (layout && atEnd()) schedule();
        // 脚本滚动同样会产生 isTrusted 的 scroll，必须先看到用户的操作和真实位移。
        if (!key || recovery || (!dragging && performance.now() > gestureUntil)) return;
        if (Math.abs(chat.scrollTop - gestureTop) < 0.5 || !latest(chat)) return;
        gestureTop = chat.scrollTop;
        gestureUntil = performance.now() + 160;
        const spot = capture(chat);
        if (!spot) return;
        save(spot);
        onManual();
    }

    function mediaLoaded(event) {
        if (!event.target.matches?.('img, video, audio')) return;
        if (layout) return schedule();
        if (recovery || !saved || performance.now() > mediaUntil) return;
        // 图片之后，浏览器和酒馆原生滚动可能各改一次位置。等两帧合并为一次纠正。
        const token = recovery = saved;
        requestAnimationFrame(() => requestAnimationFrame(() => {
            if (token !== recovery) return;
            recovery = null;
            gestureUntil = 0;
            if (token === saved && key === conversation(context())) scrollToSpot(chat, token.spot);
        }));
    }

    function isReading() {
        return Boolean(saved && !saved.spot.end && saved.tail === tailId(messages));
    }

    // 酒馆会按输入区高度差补偿滚动。切换常驻导航栏时保留原行，已在底部则贴底。
    function keepPosition() {
        const last = latest(chat);
        if (!last || layout || !key) return;
        const token = reflow = atEnd() ? { end: true } : capture(chat);
        if (!token) return;
        requestAnimationFrame(() => requestAnimationFrame(() => {
            if (reflow !== token || last.parentElement !== chat) return;
            reflow = null;
            scrollToSpot(chat, token);
            onUpdate();
        }));
    }

    function destinations() {
        const last = latest(chat);
        if (!key || !last) return {};
        const turns = nearbyTurns(chat, settings.gap);
        const start = startOf(last, settings.gap);
        return {
            available: true,
            previous: chat.scrollTop > 1 && turns.previous,
            next: !atEnd() && turns.next,
            latest: canMove(chat, start) && start,
            end: atEnd() ? null : { end: true },
            back: origin,
        };
    }

    function navigate(action) {
        const target = destinations()[action];
        if (!target) return;
        interrupt();
        const before = origin || capture(chat);
        if (action === 'back') origin = null;
        if (scrollToSpot(chat, target, settings.smooth)) {
            if (action !== 'back') origin = before;
            save(target);
            onManual();
        }
        onUpdate();
    }

    listen(chat, 'wheel', event => { if (event.deltaY && !event.ctrlKey) intend(); }, true);
    listen(chat, 'touchmove', intend, true);
    listen(chat, 'pointerdown', event => {
        if (event.target.closest('summary, #show_more_messages, .mes_edit, input, textarea, button, [contenteditable]')) stopLayout();
        if (event.pointerType === 'mouse' && (event.target === chat || event.button === 1)) {
            dragging = true;
            intend();
        }
    }, true);
    for (const type of ['pointerup', 'pointercancel', 'blur']) {
        listen(window, type, () => { dragging = false; });
    }
    listen(document, 'keydown', event => {
        if (event.isComposing || event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) return;
        if (event.target !== document.body && !chat.contains(event.target)) return;
        if (event.target.closest('input, textarea, button, select, [contenteditable]')) return;
        if (['PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'Home', 'End', ' '].includes(event.key)) intend();
    });
    listen(chat, 'scroll', scrolled);
    for (const type of ['load', 'error', 'loadeddata']) listen(chat, type, mediaLoaded, true);
    listen(document, 'visibilitychange', resume);
    signal.addEventListener('abort', interrupt, { once: true });

    return { opened, interrupt, reset, generated, showReply, settleGeneration, navigate, destinations, keepPosition, isReading };
}
