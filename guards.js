import { latest } from './anchors.js';

const context = () => SillyTavern.getContext();

function canGenerate(c) {
    const item = c.chat.at(-1);
    if (!item || item.extra?.swipeable === false || item.extra?.isSmallSys) return false;
    const behavior = item.extra?.overswipe_behavior;
    if (behavior) return ['regenerate', 'edit_generate'].includes(behavior);
    return !item.is_user && !item.is_system && (c.chat.length > 1 || c.chatMetadata?.tainted);
}

function atBoundary(c) {
    const item = c.chat.at(-1);
    return canGenerate(c) && (item.swipe_id ?? 0) >= (item.swipes?.length ?? 1) - 1;
}

/**
 * 拦截酒馆识别出的横滑，不取消原生触摸。保留纵向惯性、文本选择和浏览器缩放。
 * @param {HTMLElement} chat 聊天容器
 * @param {object} settings 当前设置
 * @param {AbortSignal} signal 扩展生命周期
 * @returns {Function} 设置或消息变化后更新按钮
 */
export function guardSwipes(chat, settings, signal) {
    const shelf = document.getElementById('sheld') ?? chat;
    const { translate } = context();
    const capture = { signal, capture: true };
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'st-cr-new-swipe';
    button.textContent = translate('Generate alternative', 'st_cr_new_swipe');
    button.title = translate('Generate a new alternative reply', 'st_cr_generate_swipe');

    function refresh() {
        if (signal.aborted) return;
        chat.classList.toggle('st-cr-explicit', settings.explicit);
        const c = context();
        const last = latest(chat);
        const block = last?.querySelector('.mes_block');
        if (!settings.explicit || !block || !canGenerate(c) || Number(last.getAttribute('mesid')) !== c.chat.length - 1) {
            disarmSpace();
            button.remove();
        } else if (button.parentElement !== block) {
            disarmSpace();
            block.append(button);
        }
    }

    function gesture(event) {
        const c = context();
        if ((settings.noSwipe && c.isMobile()) || (settings.explicit && event.type === 'swiped-left' && atBoundary(c))) {
            event.stopPropagation();
        }
    }
    for (const type of ['swiped-left', 'swiped-right']) shelf.addEventListener(type, gesture, capture);

    // 酒馆会从不同焦点经 jQuery 触发末箭头。只挡这个动作，让文本框、滑块和菜单保留方向键。
    const boundary = event => {
        if (settings.explicit && atBoundary(context())) {
            event.preventDefault();
            event.stopPropagation();
        }
    };
    const selector = '.last_mes .swipe_right';
    $(chat).on('click.stChatReading', selector, boundary);
    signal.addEventListener('abort', () => $(chat).off('click.stChatReading', selector, boundary), { once: true });

    // 只有角色发言，或用户发言还在折叠的历史中时，酒馆会对空目标调用 querySelector。
    // 仅在没有可编辑目标时拦下这个组合键，保留 ↑ 编辑末条和 Ctrl + Shift + ↑ 导航。
    document.getElementById('send_textarea')?.addEventListener('keydown', event => {
        if (!settings.explicit || event.key !== 'ArrowUp' || !event.ctrlKey || event.shiftKey || event.altKey || event.metaKey
            || event.isComposing || event.defaultPrevented || event.currentTarget.value || !latest(chat)) return;
        if (!chat.querySelector(':scope > .mes[is_user="true"]')) {
            event.preventDefault();
            event.stopPropagation();
        }
    }, { signal });

    // 仅丢弃从一次拖动合成的点击。手动点按、键盘激活和屏幕阅读器不需要二次确认。
    let press;
    chat.addEventListener('pointerdown', event => {
        press = event.pointerType === 'touch'
            ? { id: event.pointerId, x: event.clientX, y: event.clientY, top: chat.scrollTop, moved: false } : null;
    }, { ...capture, passive: true });
    chat.addEventListener('pointermove', event => {
        if (press?.id === event.pointerId && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 12) press.moved = true;
    }, { ...capture, passive: true });
    chat.addEventListener('click', event => {
        const dragged = press && event.detail && (press.moved || Math.abs(chat.scrollTop - press.top) > 8);
        press = null;
        if (dragged && settings.noSwipe && event.target.closest('.swipe_left, .swipe_right, .st-cr-new-swipe, .mes_edit, .mes_edit_delete, .mes_delete')) {
            event.preventDefault();
            event.stopPropagation();
        } else if (settings.explicit && event.target.closest('.last_mes .swipe_right') && atBoundary(context())) {
            event.preventDefault();
            event.stopPropagation();
        }
    }, capture);

    // 在画面外取消过一次空格松手，浏览器仍可能保留按钮的按下状态。
    // 只认这一次完整的可见按键。辅助技术直接发来的 click 不经过这里。
    let spaceArmed = false;
    function visible() {
        const box = button.getBoundingClientRect();
        const top = chat.getBoundingClientRect().top + chat.clientTop;
        // 只露出几像素边框时仍然看不到按钮文字。
        const center = box.top + box.height / 2;
        return box.height > 0 && center >= Math.max(0, top) && center < Math.min(innerHeight, top + chat.clientHeight);
    }
    function disarmSpace() {
        if (!spaceArmed) return;
        spaceArmed = false;
        chat.removeEventListener('scroll', checkSpace);
        window.removeEventListener('resize', checkSpace);
    }
    function checkSpace() {
        if (!visible()) disarmSpace();
    }
    function guardActivation(event) {
        if (!event.isTrusted || (event.key !== 'Enter' && event.key !== ' ')) return;
        if (event.repeat) return event.preventDefault();
        const down = event.type === 'keydown';
        if (!down) {
            if (event.key === 'Enter') return;
            if (!spaceArmed) return event.preventDefault();
        }
        disarmSpace();
        if (event.defaultPrevented || document.hidden || !visible()) return event.preventDefault();
        if (down && event.key === ' ') {
            // 只在按住空格时跟踪可见性，平时滚动无需测量按钮。
            spaceArmed = true;
            chat.addEventListener('scroll', checkSpace, { signal, passive: true });
            window.addEventListener('resize', checkSpace, { signal, passive: true });
        }
    }
    button.addEventListener('keydown', guardActivation, { signal });
    button.addEventListener('keyup', guardActivation, { signal });
    button.addEventListener('blur', disarmSpace, { signal });
    window.addEventListener('blur', disarmSpace, { signal });
    document.addEventListener('visibilitychange', disarmSpace, { signal });

    let busy = false;
    button.addEventListener('click', async event => {
        event.stopPropagation();
        const c = context();
        if (!event.isTrusted || busy || !settings.explicit || !c.swipe?.isAllowed() || !canGenerate(c) || !latest(chat)?.contains(button)) return;
        busy = true;
        button.disabled = true;
        try {
            // 酒馆自己创建新版本、处理群聊、保存 swipe_info 以及处理取消和错误。
            const count = Math.max(1, c.chat.at(-1).swipes?.length ?? 1);
            await c.swipe.to(null, 'right', { forceSwipeId: count });
        } finally {
            busy = false;
            button.disabled = false;
            refresh();
        }
    }, { signal });

    // 只关注消息的增删，流式输出每个 token 都会替换正文，但不会影响按钮。
    const rows = new MutationObserver(refresh);
    rows.observe(chat, { childList: true });
    signal.addEventListener('abort', () => {
        rows.disconnect();
        button.remove();
        chat.classList.remove('st-cr-explicit');
    }, { once: true });
    refresh();
    return refresh;
}
