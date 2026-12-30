import { conversation, crossing, messageCrossing } from './anchors.js';

const typography = {
    fontSize: ['st-cr-size', 'px'],
    lineHeight: ['st-cr-line', ''],
    letterSpacing: ['st-cr-letter', 'px'],
    paragraphSpacing: ['st-cr-space', 'px'],
    width: ['st-cr-width', '%'],
};

/**
 * 类名只启用有明确取值的属性，未设置的仍由当前主题决定。
 * @param {HTMLElement} host 聊天区或预览区
 * @param {object} profile 设备排版设置
 */
export function applyTypography(host, profile) {
    for (const [key, [name, unit]] of Object.entries(typography)) {
        const value = profile[key];
        host.classList.toggle(name, value != null);
        if (value == null) host.style.removeProperty('--' + name);
        else host.style.setProperty('--' + name, value + unit);
    }
}

function paragraphPicker(chat, nav, settings, reader, signal) {
    const slider = nav.querySelector('[data-paragraph]');
    const output = slider.nextElementSibling;
    let message, dragging = false;

    function label() {
        const text = slider.value + ' / ' + slider.max;
        if (output.textContent !== text) output.textContent = text;
    }

    slider.addEventListener('input', () => { dragging = true; label(); }, { signal });
    slider.addEventListener('pointercancel', () => { dragging = false; }, { signal });
    slider.addEventListener('change', () => {
        dragging = false;
        const index = slider.valueAsNumber - 1;
        const node = message?.querySelector('.mes_text')?.children[index];
        if (!node || message.parentElement !== chat) return;
        const id = Number(message.getAttribute('mesid'));
        const y = settings.gap;
        reader.navigate('paragraph', { id, y, block: { index, tag: node.tagName, y } });
    }, { signal });

    return visible => {
        if (!visible) {
            message = null;
            dragging = false;
            if (!slider.parentElement.hidden) slider.parentElement.hidden = true;
            return;
        }
        if (dragging && message?.isConnected) return;
        dragging = false;
        const line = chat.getBoundingClientRect().top + chat.clientTop + settings.gap + 1;
        message = messageCrossing(chat, line);
        const blocks = message?.querySelector('.mes_text')?.children;
        const count = blocks?.length ?? 0;
        // 越过短消息时保持侧栏高度，避免按钮在指针下换位。
        const value = count < 2 ? 1 : Math.min(count, crossing(blocks, line) + 1);
        const max = String(Math.max(1, count));
        if (slider.parentElement.hidden) slider.parentElement.hidden = false;
        if (slider.disabled !== (count < 2)) slider.disabled = count < 2;
        if (slider.max !== max) slider.max = max;
        if (slider.valueAsNumber !== value) slider.value = value;
        label();
    };
}

function autoCollapse(chat, form, expand, reader, lifetime) {
    const scope = new AbortController();
    const { signal } = scope;
    const sheld = chat.parentElement;
    const { eventSource, eventTypes } = SillyTavern.getContext();
    const panels = document.querySelectorAll('#left-nav-panel, #right-nav-panel');
    const listen = (node, type, handler) => node.addEventListener(type, handler, { signal, passive: true });
    let timer, start, key, collapsed = false;

    function setCollapsed(next) {
        clearTimeout(timer);
        timer = null;
        if (collapsed === next) return;
        if (!lifetime.aborted) reader.keepPosition();
        collapsed = next;
        key = next ? conversation(SillyTavern.getContext()) : null;
        expand.hidden = !next;
        sheld.classList.toggle('st-cr-reading', next);
        const box = chat.getBoundingClientRect();
        for (const panel of panels) {
            const rect = panel.getBoundingClientRect();
            // 只临时收起聊天区外的左右抽屉，保留酒馆原有的固定和开关状态。
            panel.classList.toggle('st-cr-away', next && (rect.right <= box.left || rect.left >= box.right));
        }
    }

    function reveal() {
        setCollapsed(false);
    }

    function busy() {
        return document.hidden || !form || !chat.clientHeight
            || chat.scrollHeight - chat.clientHeight - chat.scrollTop <= 2
            || form.matches(':focus-within, .isExecutingCommandsFromChatInput')
            || document.getElementById('send_textarea')?.value || document.getElementById('send_form')?.style.display === 'none'
            || form.querySelector('#file_form:not(.displayNone), #mes_stop[style*="flex"]')
            || document.querySelector('dialog[open], #curEditTextarea, .reasoning_edit_textarea')
            || document.activeElement?.matches('input, textarea, [contenteditable]')
            || !document.getSelection()?.isCollapsed;
    }

    // 只有主动滚动正文才触发收起，避免重载、恢复位置或流式生成时误触。
    function intend() {
        if (collapsed) return;
        if (!timer) start = chat.scrollTop;
        clearTimeout(timer);
        timer = setTimeout(() => {
            timer = null;
            const c = SillyTavern.getContext();
            if (Math.abs(chat.scrollTop - start) > 2 && c.chatId && !c.isGenerating() && !busy()) setCollapsed(true);
        }, 380);
    }

    listen(chat, 'wheel', event => { if (event.deltaY && !event.ctrlKey) intend(); });
    listen(chat, 'touchmove', intend);
    listen(document, 'keydown', event => {
        if (event.key === 'Escape') reveal();
        if (!event.isComposing && (event.target === document.body || chat.contains(event.target))
            && ['PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'Home', ' '].includes(event.key)) intend();
    });
    listen(document, 'pointerdown', event => { if (!chat.contains(event.target) && !expand.contains(event.target)) reveal(); });
    listen(document, 'focusin', event => { if (!expand.contains(event.target)) reveal(); });
    listen(document, 'dragenter', reveal);
    listen(chat, 'click', reveal);
    listen(expand, 'click', reveal);
    function generation(type, options, dryRun) {
        if (!dryRun && type !== 'quiet') reveal();
    }

    function changed() {
        if (timer || (collapsed && key !== conversation(SillyTavern.getContext()))) reveal();
    }

    eventSource.on(eventTypes.GENERATION_STARTED, generation);
    eventSource.on(eventTypes.CHAT_CHANGED, changed);
    signal.addEventListener('abort', () => {
        eventSource.removeListener(eventTypes.GENERATION_STARTED, generation);
        eventSource.removeListener(eventTypes.CHAT_CHANGED, changed);
        reveal();
    }, { once: true });

    return {
        check() { if (collapsed && busy()) reveal(); },
        stop() { scope.abort(); },
    };
}

/**
 * @param {DocumentFragment} fragment 本扩展的界面模板
 * @param {object} settings
 * @param {'mobile'|'desktop'} device
 * @param {ReturnType<typeof import('./reader.js').createReader>} reader
 * @param {AbortSignal} signal
 * @returns {{render: Function, preview: Function, schedule: Function}}
 */
export function mountPresentation(fragment, settings, device, reader, signal) {
    const profile = () => settings[device];
    const chat = document.getElementById('chat');
    const form = document.getElementById('form_sheld');
    const menu = document.getElementById('extensionsMenu');
    const nav = fragment.querySelector('#st-chat-reading-nav');
    const progress = fragment.querySelector('#st-chat-reading-progress');
    const expand = fragment.querySelector('#st-chat-reading-expand');
    const buttons = nav.querySelectorAll('button[data-go]');
    const paragraphs = paragraphPicker(chat, nav, settings, reader, signal);
    // 只保留实时查询函数。它读取酒馆当前的角色或群聊，不缓存上一个聊天的编号。
    const chatId = SillyTavern.getContext().getCurrentChatId ?? (() => SillyTavern.getContext().chatId);
    let frame, old = {}, mode, immersion, lastRatio;

    function refreshNav() {
        if (!nav.isConnected) return;
        const destinations = reader.destinations();
        paragraphs(mode === 'sidebar' && destinations.available);
        if (nav.hidden === Boolean(destinations.available)) nav.hidden = !destinations.available;
        for (const button of buttons) {
            const disable = !destinations[button.dataset.go];
            if (button.disabled !== disable) button.disabled = disable;
        }
    }

    function refresh() {
        frame = null;
        if (signal.aborted || document.hidden || chat.firstElementChild?.hasAttribute('data-stcr-quiet')) return;
        immersion?.check();
        const showProgress = profile().progress;
        const distance = showProgress ? chat.scrollHeight - chat.clientHeight : 0;
        const ratio = distance > 0 ? Math.max(0, Math.min(1, chat.scrollTop / distance)) : 1;
        // 先量导航所需的行和段落，最后再改进度条样式。
        if (mode !== 'wand' || menu?.style.display !== 'none') refreshNav();
        if (showProgress) {
            const percent = String(Math.round(ratio * 100));
            if (progress.getAttribute('aria-valuenow') !== percent) progress.setAttribute('aria-valuenow', percent);
            if (lastRatio !== ratio) {
                progress.firstElementChild.style.transform = 'scaleX(' + ratio + ')';
                lastRatio = ratio;
            }
            const hide = !chat.childElementCount || !chatId();
            if (progress.hidden !== hide) progress.hidden = hide;
        }
    }

    function schedule() {
        if (!profile().progress && !immersion && (mode === 'hidden' || (mode === 'wand' && menu?.style.display === 'none'))) return;
        if (frame == null && !signal.aborted && !document.hidden) frame = requestAnimationFrame(refresh);
    }

    function preview(draft) {
        if (!Object.keys(typography).some(key => draft[key] !== (old[key] ?? null))) return;
        reader.keepPosition();
        applyTypography(chat, draft);
        old = { ...draft };
        schedule();
    }

    function positionNav() {
        let next = profile().navigation;
        if (next === 'sidebar') {
            const box = chat.parentElement.getBoundingClientRect();
            // 窄窗和可拖动面板保留普通横栏，绝不把侧栏挤到文字上方。
            if (innerWidth - box.right < 128 || document.body.classList.contains('movingUI')) next = 'pinned';
            else nav.style.setProperty('--st-cr-left', box.right + 10 + 'px');
        }
        if (next === mode) return;
        if (next === 'pinned' || mode === 'pinned') reader.keepPosition();
        mode = next;
        nav.classList.toggle('st-cr-sidebar', next === 'sidebar');
        if (next === 'pinned' || next === 'sidebar') form?.before(nav);
        if (next === 'wand') menu?.prepend(nav);
        if (next === 'hidden') nav.remove();
        if (next !== 'sidebar') paragraphs(false);
    }

    function render() {
        if (profile().immersive) {
            immersion ??= autoCollapse(chat, form, expand, reader, signal);
        } else if (immersion) {
            immersion.stop();
            immersion = null;
        }
        preview(profile());
        if (!profile().progress) progress.hidden = true;
        positionNav();
        if (mode === 'wand' && menu?.style.display === 'none') refreshNav();
        refresh();
    }

    // 桌面点导航按钮保留原选区，滑块和键盘仍能正常获得焦点。
    nav.addEventListener('mousedown', event => {
        if (event.button === 0 && event.target.closest('button')) event.preventDefault();
    }, { signal });
    nav.addEventListener('click', event => {
        const button = event.target.closest('button[data-go]');
        if (button && !button.disabled) reader.navigate(button.dataset.go);
    }, { signal });
    document.getElementById('extensionsMenuButton')?.addEventListener('click', refreshNav, { signal });
    const resize = () => { positionNav(); schedule(); };
    const sizes = new ResizeObserver(resize);
    sizes.observe(chat);
    window.addEventListener('resize', resize, { signal, passive: true });
    document.addEventListener('visibilitychange', schedule, { signal });
    signal.addEventListener('abort', () => {
        if (frame != null) cancelAnimationFrame(frame);
        sizes.disconnect();
        immersion?.stop();
        applyTypography(chat, {});
        nav.remove();
        expand.remove();
        progress.remove();
    }, { once: true });

    chat.before(progress);
    form?.before(expand);
    return { render, preview, schedule };
}
