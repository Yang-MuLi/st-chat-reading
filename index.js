import { releaseMeasurements } from './anchors.js';
import { createQuiet } from './quiet.js';
import { createSync, cleanSync } from './sync.js';
import { guardSwipes } from './guards.js';
import { guardNotices } from './notices.js';
import { createReader } from './reader.js';
import { trackGeneration } from './generation.js';
import { loadOptions, mountControls, clearOptions } from './ui.js';

let active;

function guardComposer(settings, signal, background) {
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
        if (!(settings.keyboard || background()) || event.isTrusted || field.inert || document.activeElement === field) return;
        field.inert = true;
        queueMicrotask(() => { field.inert = false; });
    }

    signal.addEventListener('abort', disarm, { once: true });
    return () => {
        disarm();
        if (signal.aborted || (!background() && !(settings.keyboard && SillyTavern.getContext().isMobile()))) return;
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
    let update, background = false;
    const quiet = createQuiet(chat, settings, signal);
    const notices = guardNotices(settings, signal);
    const sync = createSync(settings, signal);
    if (SillyTavern.getContext().powerUserSettings?.auto_load_chat && !document.hidden && !chat.querySelector(':scope > .last_mes')) {
        sync.prefetch();
    }
    const swipes = guardSwipes(chat, settings, signal);
    const reader = createReader(chat, settings, signal, () => generation.manual(), () => update?.(), sync, quiet);
    const change = reader.optionsChanged;
    reader.optionsChanged = (...args) => {
        change(...args);
        notices();
        swipes();
        if (!settings.silent) quiet.stop();
        else if (args[0] === 'silent' || args[0] === 'reset') quiet.refresh?.();
    };
    const generation = trackGeneration(reader, settings);
    // 核心的作者注释及其他扩展（如记忆表格宏替换）在 CHAT_CHANGED 队列中排在后面。
    // 静默重载时等到队尾再撤去过渡画面，避免抢跑在宏展开和卡片挂载之前造成大幅闪跳。
    let deferredOpen = false;
    let pendingQuietOpen = null;
    const finishQuietOpen = () => {
        const open = pendingQuietOpen;
        pendingQuietOpen = null;
        if (!open || signal.aborted) return;
        const complete = () => {
            const delayed = deferredOpen;
            deferredOpen = false;
            if (signal.aborted) return;
            const restored = quiet.opened();
            swipes();
            open(restored, quiet.delta(), true);
            if (delayed) reader.loaded();
        };
        deferredOpen = Boolean(quiet.waitFrames?.(complete));
        if (!deferredOpen) {
            complete();
            reader.loaded();
        }
    };
    const afterChange = () => {
        if (signal.aborted) return;
        if (pendingQuietOpen) return finishQuietOpen();
        if (!deferredOpen) reader.loaded();
    };
    const listeners = [
        [events.APP_INITIALIZED, () => {
            eventSource.makeLast(events.CHAT_CHANGED, afterChange);
            reader.observeLayout();
        }],
        [events.CHAT_CHANGED, async () => {
            deferredOpen = false;
            pendingQuietOpen = null;
            generation.cancel();
            const pending = reader.prepareHistory();
            if (pending && !await pending) return;
            // CHAT_LOADED 会先于慢卡片触发。此时就记下重载状态，避免自动点击抢焦点。
            // 主动打开同名聊天没有持有重载锁，电脑仍照常聚焦。
            background = Boolean(quiet.reloading?.());
            const open = reader.prepareOpen?.() ?? reader.opened;
            if (quiet.active()) {
                pendingQuietOpen = open;
                return;
            }
            const restored = quiet.opened();
            swipes();
            open(restored, quiet.delta(), true);
        }, true],
        [events.CHAT_LOADED, guardComposer(settings, signal, () => background), true],
        [events.CHAT_RENAMED, reader.renamed],
        [events.GENERATION_AFTER_COMMANDS, generation.start],
        [events.GENERATION_ENDED, generation.ended],
        [events.GENERATION_STOPPED, generation.stopped],
        [events.CHARACTER_MESSAGE_RENDERED, generation.rendered],
        [events.GROUP_WRAPPER_STARTED, generation.groupStart],
        [events.GROUP_WRAPPER_FINISHED, generation.groupEnd],
        [events.MESSAGE_SWIPED, id => { swipes(); reader.swiped(id); }],
        ...[events.MESSAGE_SENT, events.MESSAGE_RECEIVED, events.MESSAGE_EDITED, events.MESSAGE_DELETED,
            events.MESSAGE_UPDATED, events.MORE_MESSAGES_LOADED, events.MESSAGE_SWIPE_DELETED, events.GENERATION_ENDED]
            .map(type => [type, () => { swipes(); reader.changed(); }]),
    ].map(([type, callback, first]) => [type, (...args) => {
        if (!signal.aborted) return callback(...args);
    }, first]);

    signal.addEventListener('abort', () => {
        deferredOpen = false;
        pendingQuietOpen = null;
        generation.cancel();
        releaseMeasurements();
        eventSource.removeListener(events.CHAT_CHANGED, afterChange);
        for (const [type, callback] of listeners) eventSource.removeListener(type, callback);
    }, { once: true });
    for (const [type, callback, first] of listeners) {
        if (first) eventSource.makeFirst(type, callback);
        else eventSource.on(type, callback);
    }
    // 动态启用扩展时 APP_INITIALIZED 已触发过，先挂在队尾确保静默交接一定收尾。
    eventSource.makeLast(events.CHAT_CHANGED, afterChange);
    if (chat.querySelector(':scope > .last_mes')) {
        reader.opened();
        reader.loaded();
    }
    update = await mountControls(settings, reader, signal);
}

export function deactivate() {
    active?.abort();
    active = undefined;
}

export async function clean() {
    deactivate();
    clearOptions();
    await cleanSync();
}
