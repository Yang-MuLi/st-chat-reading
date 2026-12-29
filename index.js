// SillyTavern 1.20.2 会在 200 ms 后检查媒体，并在接下来 1 秒内再次滚到底部。
const LAYOUT_WINDOW_MS = 1500;
const FOCUS_WINDOW_MS = 1000;
const PIXEL_TOLERANCE = 1;

let layout;
let keyboard;
let unsubscribe;

function stopAligning() {
    layout?.abort();
    layout = undefined;
}

function alignOnOpen(chatId) {
    stopAligning();
    if (!chatId) return;

    const chat = document.getElementById('chat');
    const message = chat?.querySelector(':scope > .mes.last_mes');
    if (!message) return;

    const controller = new AbortController();
    const { signal } = controller;
    layout = controller;
    let frame = null;
    let timeout;
    let reading = false;
    let movement = 0;
    const { eventSource, eventTypes, isGenerating } = SillyTavern.getContext();
    let finishing = isGenerating();

    const atEnd = () => chat.scrollHeight - chat.clientHeight - chat.scrollTop <= PIXEL_TOLERANCE;
    const current = () => !signal.aborted && message.parentElement === chat && message.classList.contains('last_mes');

    function align() {
        frame = null;
        if (!current() || reading || (finishing && isGenerating())) return;
        if (!chat.clientHeight || !message.getClientRects().length) return;
        // 只在聊天区内滚动。短消息贴底即可，别给它补一屏空白。
        const delta = message.getBoundingClientRect().top - chat.getBoundingClientRect().top - chat.clientTop;
        const end = chat.scrollHeight - chat.clientHeight;
        const target = Math.max(0, Math.min(chat.scrollTop + delta, end));
        if (Math.abs(target - chat.scrollTop) > PIXEL_TOLERANCE) {
            chat.scrollTo({ top: target, behavior: 'instant' });
        }
    }

    function schedule() {
        if (!signal.aborted && !reading && frame === null) frame = requestAnimationFrame(align);
    }

    function onInteraction(event) {
        if (!chat.contains(event.target) || event.type === 'keydown') {
            stopAligning();
            return;
        }
        reading = true;
        movement++;
    }

    function onMedia() {
        if (!reading) return schedule();
        // 图片到达时，酒馆可能在下一帧再次滚到底。只撤销紧跟这次加载的跳底，
        // 读者继续滑动、切换聊天或开始生成后，旧位置就作废。
        const position = chat.scrollTop;
        const mark = movement;
        requestAnimationFrame(() => requestAnimationFrame(() => {
            if (current() && mark === movement && atEnd() && chat.scrollTop > position + PIXEL_TOLERANCE) {
                chat.scrollTo({ top: position, behavior: 'instant' });
            }
        }));
    }

    function onVisible() {
        clearTimeout(timeout);
        if (document.hidden) return;
        timeout = setTimeout(stopAligning, LAYOUT_WINDOW_MS);
        schedule();
    }

    // 分步填表可能在上一轮生成释放发送按钮之前重载同一聊天。
    function onFinished() {
        finishing = false;
        schedule();
    }
    if (finishing) eventSource.on(eventTypes.GENERATION_ENDED, onFinished);
    document.addEventListener('visibilitychange', onVisible, { signal });
    for (const event of ['pointerdown', 'touchmove', 'wheel', 'keydown']) {
        document.addEventListener(event, onInteraction, { capture: true, passive: true, signal });
    }
    chat.addEventListener('scroll', () => {
        if (atEnd()) schedule();
    }, { passive: true, signal });
    for (const event of ['load', 'loadeddata', 'error']) {
        chat.addEventListener(event, onMedia, { capture: true, signal });
    }
    const sizes = new ResizeObserver(schedule);
    sizes.observe(chat);
    sizes.observe(message);
    signal.addEventListener('abort', () => {
        clearTimeout(timeout);
        eventSource.removeListener(eventTypes.GENERATION_ENDED, onFinished);
        sizes.disconnect();
        if (frame !== null) cancelAnimationFrame(frame);
    }, { once: true });
    onVisible();
}

function guardComposer() {
    const input = document.getElementById('send_textarea');
    if (!input || !SillyTavern.getContext().isMobile()) return;

    keyboard?.abort();
    const controller = new AbortController();
    keyboard = controller;
    const { signal } = controller;
    const timeout = setTimeout(() => controller.abort(), FOCUS_WINDOW_MS);
    signal.addEventListener('abort', () => clearTimeout(timeout), { once: true });

    // 酒馆加载单聊后会连续调用 click 和 focus。只在这个同步调用内跳过聚焦，
    // 保留原有的可编辑状态，也让手指点按、Tab 和正文编辑照常工作。
    input.addEventListener('click', event => {
        if (event.isTrusted || input.inert || document.activeElement === input) return;
        input.inert = true;
        queueMicrotask(() => { input.inert = false; });
    }, { capture: true, signal });
}

/** 注册酒馆的聊天事件。重复启用时沿用原来的监听器。 */
export function activate() {
    if (unsubscribe) return;
    const { eventTypes, eventSource } = SillyTavern.getContext();
    const listeners = [
        [eventTypes.CHAT_CHANGED, alignOnOpen],
        [eventTypes.CHAT_LOADED, guardComposer],
        [eventTypes.GENERATION_STARTED, (type, options, dryRun) => {
            if (!dryRun && type !== 'quiet') stopAligning();
        }],
        [eventTypes.MESSAGE_SENT, stopAligning],
        [eventTypes.MESSAGE_SWIPED, stopAligning],
        [eventTypes.MESSAGE_DELETED, stopAligning],
        [eventTypes.MESSAGE_EDITED, stopAligning],
    ];
    for (const [type, callback] of listeners) eventSource.on(type, callback);
    unsubscribe = () => {
        for (const [type, callback] of listeners) eventSource.removeListener(type, callback);
    };
}

/** 释放本次打开聊天期间的所有监听和计时器。扩展不保存用户数据。 */
export function deactivate() {
    unsubscribe?.();
    unsubscribe = undefined;
    stopAligning();
    keyboard?.abort();
    keyboard = undefined;
}
