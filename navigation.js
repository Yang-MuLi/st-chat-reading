/**
 * 酒馆的 /chat-jump 和浏览器拖选都可能在没有滚轮事件时移动正文。
 * 只识别这两次操作的实际位移，不改酒馆的命令或浏览器的滚动函数。
 * @param {HTMLElement} chat 聊天滚动区
 * @param {AbortSignal} signal 扩展生命周期
 */
export function observeNavigation(chat, signal) {
    let goals, press;
    const listen = (node, type, handler) => node.addEventListener(type, handler, { capture: true, passive: true, signal });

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
    listen(window, 'blur', event => { if (event.target === window) press = null; });

    function selecting(delta) {
        if (!press) return false;
        const selection = document.getSelection();
        if (!selection || selection.isCollapsed || !chat.contains(selection.anchorNode)) return false;
        const box = chat.getBoundingClientRect();
        return delta > 0 ? press.y >= box.bottom - 4 : press.y <= box.top + 4;
    }

    return { startsJump, jumping: () => Boolean(goals?.length), arrived, selecting, reset() { goals = press = null; } };
}
