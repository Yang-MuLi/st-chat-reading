import { createReader } from './reader.js';
import { trackGeneration } from './generation.js';
import { loadOptions, mountControls, clearOptions } from './ui.js';

let active;

function guardComposer(settings, signal) {
    let input, timeout;
    const disarm = () => {
        clearTimeout(timeout);
        input?.removeEventListener('click', preventAutoFocus, true);
        input = null;
    };

    // 酒馆在加载单聊后同步触发 click 和 focus。只在这个调用内跳过自动聚焦。
    // 无需 blur、重写草稿或修改输入法状态，真实点按和正在输入的中文不受影响。
    function preventAutoFocus(event) {
        const field = event.currentTarget;
        if (!settings.keyboard || event.isTrusted || field.inert || document.activeElement === field) return;
        field.inert = true;
        queueMicrotask(() => { field.inert = false; });
    }

    signal.addEventListener('abort', disarm, { once: true });
    return () => {
        disarm();
        if (signal.aborted || !settings.keyboard || !SillyTavern.getContext().isMobile()) return;
        input = document.getElementById('send_textarea');
        if (!input) return;
        // 连续重载会留下不止一次延迟点击，不能在第一次点击后就解除保护。
        input.addEventListener('click', preventAutoFocus, true);
        timeout = setTimeout(disarm, 1000);
    };
}

/** 注册一次，禁用时连同面板、动画帧和所有临时事件一起移除。 */
export async function activate() {
    if (active) return;
    const chat = document.getElementById('chat');
    if (!chat) return;
    active = new AbortController();
    const { signal } = active;
    const { eventTypes: events, eventSource } = SillyTavern.getContext();
    const settings = loadOptions();
    let update;
    const reader = createReader(chat, settings, signal, () => generation.manual(), () => update?.());
    const generation = trackGeneration(reader, settings);
    const listeners = [
        [events.CHAT_CHANGED, () => {
            generation.cancel();
            reader.opened();
        }, true],
        [events.CHAT_LOADED, guardComposer(settings, signal), true],
        [events.GENERATION_AFTER_COMMANDS, generation.start],
        [events.GENERATION_ENDED, generation.ended],
        [events.GENERATION_STOPPED, generation.stopped],
        [events.CHARACTER_MESSAGE_RENDERED, generation.rendered],
        [events.GROUP_WRAPPER_STARTED, generation.groupStart],
        [events.GROUP_WRAPPER_FINISHED, generation.groupEnd],
        [events.MESSAGE_SENT, reader.reset],
        [events.MESSAGE_SWIPED, reader.reset],
        [events.MESSAGE_DELETED, reader.reset],
        [events.MESSAGE_EDITED, reader.reset],
        [events.MORE_MESSAGES_LOADED, () => update?.()],
    ].map(([type, callback, first]) => [type, (...args) => {
        if (!signal.aborted) return callback(...args);
    }, first]);

    signal.addEventListener('abort', () => {
        generation.cancel();
        for (const [type, callback] of listeners) eventSource.removeListener(type, callback);
    }, { once: true });
    for (const [type, callback, first] of listeners) {
        if (first) eventSource.makeFirst(type, callback);
        else eventSource.on(type, callback);
    }
    update = await mountControls(settings, reader, signal);
}

export function deactivate() {
    active?.abort();
    active = undefined;
}

export function clean() {
    deactivate();
    clearOptions();
}
