import { conversation, messageAt } from './anchors.js';

const MAX_WAIT = 6000;
const BATCH = 48;
const LOCAL_STYLES = /\/(?:style|st-tailwind|toggle-dependent|mobile-styles|user|fontawesome\.min|solid\.min|bright\.min|guards)\.css$/;
const TEXT_TAGS = /^(?:div|span|p|br|hr|a|i|b|em|strong|u|s|small|q|sub|sup|code|pre|blockquote|h[1-6]|ol|ul|li|dl|dt|dd|table|thead|tbody|tfoot|tr|td|th|caption|details|summary|mark|ruby|rt|rp|del|ins|kbd|wbr|section|article|figure|figcaption|font)$/;
const DISPLAY_ATTRS = /^(?:class|id|hidden|open|dir|lang|start|colspan|rowspan|is_user|is_system|ch_name|bookmark_link|data-has-content|data-state|data-media-display|data-reasoning-state)$/;

// 表格会在整个 document 里找 .last_mes 和表格 ID。影子树保留原生滚动，
// 又让任何查询真实消息的扩展都看不见旧楼层。只复用已加载的样式规则。
function viewStyles() {
    const sheet = new CSSStyleSheet();
    const rules = [];
    function include(style) {
        if (style?.disabled || !style?.href) return;
        const url = new URL(style.href);
        if (url.origin !== location.origin || !LOCAL_STYLES.test(url.pathname)) return;
        for (const rule of style.cssRules) {
            if (rule.styleSheet?.href?.endsWith('/guards.css')) include(rule.styleSheet);
            if (!rule.selectorText && !rule.media?.mediaText) continue;
            const css = rule.cssText;
            if (/^@import|(?:url|image-set)\s*\(|:host/i.test(css)) continue;
            rules.push(css.replace(/#chat(?![\w-])/g, '#st-cr-quiet-list').replace(/(?<![\w.-])img\b/g, 'canvas'));
        }
    }
    for (const style of document.styleSheets) include(style);
    rules.push('* { animation: none !important; transition: none !important; pointer-events: none !important; }');
    sheet.replaceSync(rules.join('\n'));
    return sheet;
}

// 被移除后 iframe 等元素已量不到尺寸。只观察聊天里实际插入的媒体，
// 仅记布局，不读取子文档或像素。流式追加的文本不需要重新搜索整条聊天。
function watchMedia(chat) {
    const boxes = new WeakMap();
    const resize = new ResizeObserver(entries => {
        for (const { target, borderBoxSize } of entries) {
            if (!chat.contains(target)) {
                resize.unobserve(target);
                continue;
            }
            const box = borderBoxSize?.[0];
            const style = getComputedStyle(target);
            if (!box?.inlineSize || !box.blockSize || ['absolute', 'fixed'].includes(style.position)) {
                boxes.delete(target);
                continue;
            }
            const horizontal = style.writingMode.startsWith('horizontal');
            boxes.set(target, {
                width: (horizontal ? box.inlineSize : box.blockSize) + 'px',
                height: (horizontal ? box.blockSize : box.inlineSize) + 'px',
                display: style.display.startsWith('inline') ? 'inline-block' : 'block',
                margin: style.margin, verticalAlign: style.verticalAlign, cssFloat: style.cssFloat,
            });
        }
    });
    function inspect(node) {
        if (!(node instanceof HTMLElement) || !node.isConnected) return;
        const selector = 'iframe, video, audio, canvas';
        if (node.matches(selector)) resize.observe(node);
        else if (node.firstElementChild) for (const child of node.querySelectorAll(selector)) resize.observe(child);
    }
    const added = new MutationObserver(records => {
        for (const record of records) for (const node of record.addedNodes) inspect(node);
    });
    added.observe(chat, { childList: true, subtree: true });
    inspect(chat);
    return { boxes, clear: () => resize.disconnect(), stop() { added.disconnect(); resize.disconnect(); } };
}

function makeView(chat, rows, sheet, spot, selection, barStyle, progress, boxes) {
    const host = document.createElement('div');
    host.dataset.stcrQuiet = '';
    host.inert = true;
    host.setAttribute('aria-hidden', 'true');
    // 限制主题里的绝对定位和固定元素，过渡画面不能越过聊天区盖住输入框。
    Object.assign(host.style, {
        display: 'flex', flexDirection: 'column', alignItems: 'inherit', flex: 'none',
        // 新列表的「显示更多」按 order:-1 排在普通消息之前，别让它把旧画面推下去。
        order: '-2',
        width: '100%', contain: 'layout paint', pointerEvents: 'none', overflowAnchor: 'none',
    });
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.adoptedStyleSheets = [sheet];
    const body = document.createElement('body');
    body.className = document.body.className;
    const list = document.createElement('div');
    list.id = 'st-cr-quiet-list';
    list.className = chat.className;
    list.dataset.showHiddenReasoning = chat.dataset.showHiddenReasoning ?? 'false';
    for (const element of [body, list]) element.style.setProperty('display', 'contents', 'important');
    shadow.append(body);
    body.append(list);

    // 不重新连接脚本、iframe、自定义元素或原有事件处理器。图片只画已解码的
    // 像素，不复制 src、重播媒体或下载资源。大图限制临时像素用量。
    let pixels = 4_000_000;
    const images = [];
    const range = selection?.range;
    let selected = false;
    function copy(source, parent) {
        if (source.nodeType === Node.TEXT_NODE) {
            if (range?.start === source) selected = true;
            if (!selected) return parent.append(source.data);
            const from = range.start === source ? range.from : 0;
            const to = range.end === source ? range.to : source.length;
            const highlight = document.createElement('span');
            Object.assign(highlight.style, { backgroundColor: 'Highlight', color: 'HighlightText' });
            highlight.textContent = source.data.slice(from, to);
            parent.append(source.data.slice(0, from), highlight, source.data.slice(to));
            if (range.end === source) selected = false;
            return;
        }
        if (!(source instanceof HTMLElement)) return;
        const image = source instanceof HTMLImageElement;
        const tag = source.localName === 'tablestatus' ? 'span' : source.localName;
        if (!image && !TEXT_TAGS.test(tag) && !source.matches('button.st-cr-new-swipe')) {
            const box = boxes?.get(source);
            if (!box) return;
            const gap = document.createElement('span');
            gap.dataset.stcrQuietMedia = tag;
            Object.assign(gap.style, box, { visibility: 'hidden', overflow: 'hidden', boxSizing: 'border-box', flex: 'none' });
            // 酒馆原样式只在 :has(.mes_video[src]) 时展开容器。这里绝不设置 src。
            if (tag === 'video' && parent.classList.contains('mes_video_container')) parent.style.display = 'flex';
            parent.append(gap);
            return;
        }
        const element = document.createElement(image ? 'canvas' : tag);
        for (const { name, value } of source.attributes) {
            if (DISPLAY_ATTRS.test(name)) element.setAttribute(name, value);
        }
        if (source.hasAttribute('style')) {
            for (const property of ['display', 'visibility', 'opacity', 'color', 'width', 'height', 'maxWidth', 'maxHeight']) {
                if (source.style[property]) element.style[property] = source.style[property];
            }
        }
        if (barStyle && source.classList.contains('table-preview-bar')) Object.assign(element.style, barStyle);
        parent.append(element);
        if (!image) {
            for (const child of source.childNodes) copy(child, element);
        } else {
            // 先用原图的固有尺寸做布局。未分配绘制预算的图片也保留原来的高度。
            element.width = source.naturalWidth || source.width;
            element.height = source.naturalHeight || source.height;
            if (pixels && source.complete && source.naturalWidth && source.naturalHeight) images.push({ source, element });
        }
    }

    // 对齐段落后才知道屏幕上是哪几张图。把测量集中在绘制前，避免一张图触发一次排版。
    function paint() {
        if (!images.length) return;
        const frame = chat.getBoundingClientRect();
        for (const item of images) {
            const box = item.element.getBoundingClientRect();
            item.distance = box.width && box.height ? Math.max(0, frame.top - box.bottom, box.top - frame.bottom) : Infinity;
            const { width, height } = getComputedStyle(item.element);
            item.size = { width, height };
        }
        images.sort((a, b) => a.distance - b.distance);
        for (const { source, element, distance, size } of images) {
            if (!pixels || !Number.isFinite(distance)) break;
            const scale = Math.min(1, Math.sqrt(Math.min(pixels, 1_000_000) / (element.width * element.height)));
            if (scale < 1) {
                Object.assign(element.style, size);
                element.width = Math.floor(element.width * scale);
                element.height = Math.floor(element.height * scale);
            }
            if (!element.width || !element.height) break;
            pixels -= element.width * element.height;
            element.getContext('2d')?.drawImage(source, 0, 0, element.width, element.height);
        }
        images.length = 0;
    }

    // 即使锚点已被删掉，也只按此前的滚动比例取附近两批。慢网络下继续翻页时再补。
    const index = spot && !spot.end ? rows.findIndex(row => row.getAttribute('mesid') === String(spot.id)) : -1;
    const omitted = Math.max(0, rows.length - BATCH * 2);
    let first = index < 0 ? Math.round(progress * omitted) : Math.max(0, index - BATCH);
    let end = Math.min(rows.length, index < 0 ? first + BATCH * 2 : index + BATCH);
    for (let i = first; i < end; i++) copy(rows[i], list);
    const row = list.children[index - first];
    const block = spot?.block && row?.querySelector('.mes_text')?.children[spot.block.index];

    function align(fallback) {
        if (!row) return omitted ? progress * Math.max(0, chat.scrollHeight - chat.clientHeight) : fallback;
        const useBlock = block && block.tagName === spot.block.tag && block.getClientRects().length;
        const node = useBlock ? block : row;
        const offset = useBlock ? spot.block.y : spot.y;
        return chat.scrollTop + node.getBoundingClientRect().top - chat.getBoundingClientRect().top - chat.clientTop - offset;
    }

    function extend() {
        const margin = 2 * chat.clientHeight;
        if (first && chat.scrollTop < margin) {
            const prior = chat.scrollHeight;
            const fragment = document.createDocumentFragment();
            const start = Math.max(0, first - BATCH);
            for (let i = start; i < first; i++) copy(rows[i], fragment);
            first = start;
            list.prepend(fragment);
            const added = chat.scrollHeight - prior;
            chat.scrollTo({ top: chat.scrollTop + added, behavior: 'instant' });
            paint();
            return added;
        }
        if (end < rows.length && chat.scrollHeight - chat.scrollTop - chat.clientHeight < margin) {
            const limit = Math.min(rows.length, end + BATCH);
            for (; end < limit; end++) copy(rows[end], list);
            paint();
        }
        return 0;
    }
    return { host, align, extend, paint };
}

// 表格扩展在 CHAT_CHANGED 之后异步补上折叠栏。它回来前沿用同样高度，
// 否则原生 scrollTop 会被缩短的末页截去一行。影子树里只放已过滤的静态副本。
function bridgeTable(chat, host, sheet, onDone) {
    const prior = host.shadowRoot.querySelector('#tableStatusContainer');
    if (!prior || chat.querySelector('#tableStatusContainer')) return;
    const target = prior.closest('.mes_text') ? chat.querySelector(':scope > .last_mes .mes_text') : chat;
    const rect = prior.getBoundingClientRect();
    if (!target || rect.top > chat.getBoundingClientRect().bottom + 1 || !rect.height) return;
    const gap = document.createElement('div');
    gap.dataset.stcrQuietTable = '';
    gap.inert = true;
    gap.setAttribute('aria-hidden', 'true');
    Object.assign(gap.style, { height: rect.height + 'px', width: '100%', flex: 'none', contain: 'layout paint', pointerEvents: 'none' });
    const preview = gap.attachShadow({ mode: 'open' });
    preview.adoptedStyleSheets = [sheet];
    preview.append(prior);
    target.append(gap);
    const observer = new MutationObserver(() => {
        if (!gap.isConnected || target.querySelector('#tableStatusContainer')) remove();
    });
    const timer = setTimeout(remove, 350);
    observer.observe(target, { childList: true });
    function remove() {
        clearTimeout(timer);
        observer.disconnect();
        gap.remove();
        onDone();
    }
    return remove;
}

function endpoint(chat, node, offset) {
    const text = node?.closest?.('.mes_text') ?? node?.parentElement?.closest('.mes_text');
    const row = text?.closest('.mes[mesid]');
    if (row?.parentElement !== chat) return null;
    const path = [];
    for (let child = node; child !== text; child = child.parentNode) {
        path.unshift(Array.prototype.indexOf.call(child.parentNode.childNodes, child));
    }
    return { id: Number(row.getAttribute('mesid')), path, offset, node };
}

function restoreSelection(chat, selectionMark) {
    const marks = selectionMark?.marks;
    const selection = document.getSelection();
    if (!marks || !selection?.isCollapsed || document.activeElement?.matches('input, textarea, [contenteditable]')) return;
    const nodes = marks.map(({ id, path, offset, node }) => {
        let target = messageAt(chat, id)?.querySelector('.mes_text');
        for (const index of path) target = target?.childNodes[index];
        // 同一位置的正文已改写时，宁可放弃选区，也别替读者选中另一段。
        if (!target || node.nodeName !== target.nodeName || node.textContent !== target.textContent) return null;
        return offset <= (target.length ?? target.childNodes.length) ? target : null;
    });
    if (nodes.every(Boolean)) selection.setBaseAndExtent(nodes[0], marks[0].offset, nodes[1], marks[1].offset);
}

/**
 * 在同一账号和聊天的原生重载期间临时保留阅读画面。只读酒馆的重载状态，
 * 不替换核心函数。没有这些可选接口时，普通定位和键盘保护仍可独立工作。
 * @param {HTMLElement} chat 聊天滚动区
 * @param {{silent: boolean}} settings 阅读选项
 * @param {AbortSignal} signal 扩展生命周期
 */
export function createQuiet(chat, settings, signal) {
    let core, user, key, sheet, pending, selection, spot, clearBar, barStyle;
    let motion, media;
    const measured = new WeakSet();
    let top = chat.scrollTop;
    let progress = 0;
    let delta = 0;
    const observer = new MutationObserver(changed);
    const listen = (target, type, handler) => target.addEventListener(type, handler, { passive: true, signal });

    function session() {
        if (!user || (user.accountsEnabled && !user.currentUser?.handle)) return null;
        const c = SillyTavern.getContext();
        if (!c.groupId && !c.characters[c.characterId]?.avatar) return null;
        const name = conversation(c);
        return name && JSON.stringify([user.accountsEnabled, user.getCurrentUserHandle(), name]);
    }

    function valid() {
        return !signal.aborted && settings.silent && key && !document.hidden && chat.isConnected
            && core?.reloadChatMutex?.isBusy === true && !core.chatLoadFailed && key === session();
    }

    function finish() {
        if (pending) {
            clearTimeout(pending.timer);
            cancelAnimationFrame(pending.frame);
            pending.host?.remove();
        }
        pending = selection = null;
        delta = 0;
    }

    function stop() {
        finish();
        clearBar?.();
        clearBar = null;
        if (!settings.silent || signal.aborted) {
            media?.stop();
            media = null;
        }
    }

    function watchLayout() {
        if (!settings.silent || pending || signal.aborted) return;
        if (core) media ??= watchMedia(chat);
        const bar = document.getElementById('tableStatusContainer')?.querySelector('.table-preview-bar');
        if (!bar || !chat.contains(bar) || measured.has(bar)) return;
        const { padding, color, fontSize, borderRadius } = getComputedStyle(bar);
        barStyle = { padding, color, fontSize, borderRadius };
        measured.add(bar);
    }

    function track(target) {
        spot = target;
        watchLayout();
    }

    // 连续重载时，上一轮的 scrollChatToBottom 可能到下一帧才执行。
    // 在绘制前拦住它。只累积读者的位移，手指抬起后的连续惯性滚动也算。
    function follow() {
        if (!pending?.host) return;
        const top = chat.scrollTop;
        const expected = pending.base + pending.moved;
        if (top === expected) return;
        const input = motion?.();
        const time = performance.now();
        if (!input && time >= pending.glideUntil) {
            chat.scrollTo({ top: expected, behavior: 'instant' });
            return;
        }
        if (time < input?.until && chat.scrollHeight - chat.clientHeight - top <= 1 && Math.abs(top - input.target) > 3) {
            chat.scrollTo({ top: input.target, behavior: 'instant' });
        }
        if (!input?.until) pending.glideUntil = time + 100;
        pending.moved = chat.scrollTop - pending.base;
    }

    function check() {
        if (!pending || !valid()) return stop();
        follow();
        pending.frame = requestAnimationFrame(check);
    }

    function reveal() {
        if (!pending?.host) return;
        follow();
        clearBar?.();
        clearBar = bridgeTable(chat, pending.host, sheet, () => { clearBar = null; });
        pending.host.remove();
        pending.host = null;
    }

    function changed(records) {
        if (!chat.childElementCount) media?.clear();
        if (pending) {
            if (!valid() || (pending.host && pending.host.parentNode !== chat)) return stop();
            // 首批真实消息可能只有末尾 24 条。等 opened() 补齐正在读的历史后再撤旧画面。
            return;
        }
        if (chat.childElementCount) return watchLayout();
        if (!core?.isChatLoading || !valid() || !chat.clientHeight) return;
        const rows = records.flatMap(record => Array.from(record.removedNodes))
            .filter(row => row.matches?.('.mes[mesid], #show_more_messages, #tableStatusContainer'));
        if (!rows.some(row => row.matches('.mes.last_mes'))) return;
        try {
            sheet ??= viewStyles();
            const view = makeView(chat, rows, sheet, spot, selection, barStyle, spot?.end ? 1 : progress, media?.boxes);
            pending = { host: view.host, extend: view.extend, selection, moved: 0, glideUntil: 0, timer: setTimeout(stop, MAX_WAIT) };
            chat.append(view.host);
            chat.scrollTo({ top: view.align(top), behavior: 'instant' });
            view.paint();
            pending.base = chat.scrollTop;
            check();
        } catch (error) {
            stop();
            console.warn('[st-chat-reading] Quiet view unavailable', error);
        }
    }

    function opened() {
        const same = Boolean(pending && valid() && chat.querySelector(':scope > .mes'));
        if (same) reveal();
        const moved = pending?.moved;
        const marks = pending?.selection;
        if (same) finish();
        else stop();
        const next = session();
        if (next !== key) {
            sheet = spot = barStyle = null;
            progress = 0;
            top = chat.scrollTop;
        }
        key = next;
        if (same) {
            delta = moved;
            restoreSelection(chat, marks);
        }
        return same;
    }

    // 与其余控件按注册顺序工作，先取走旧画面，再由控件收回自己的按钮。
    if (!signal.aborted) observer.observe(chat, { childList: true });
    Promise.all([import('../../../../script.js'), import('../../../user.js')]).then(([st, account]) => {
        if (signal.aborted || !st.reloadChatMutex || !account.getCurrentUserHandle || typeof account.accountsEnabled !== 'boolean'
            || !('inert' in chat) || !globalThis.CSSStyleSheet?.prototype.replaceSync) return observer.disconnect();
        core = st;
        user = account;
        key = session();
        watchLayout();
        listen(chat, 'scroll', () => {
            if (!pending && chat.childElementCount) {
                top = chat.scrollTop;
                if (chat.childElementCount > BATCH * 2) progress = Math.min(1, Math.max(0, top / Math.max(1, chat.scrollHeight - chat.clientHeight)));
            }
            if (!pending?.host) return;
            try {
                follow();
                pending.base += pending.extend();
            } catch (error) {
                stop();
                console.warn('[st-chat-reading] Quiet view expansion failed', error);
            }
        });
        listen(document, 'selectionchange', () => {
            selection = null;
            const s = document.getSelection();
            if (!settings.silent || !s || s.isCollapsed || s.rangeCount !== 1) return;
            if (pending) pending.selection = null;
            const a = endpoint(chat, s.anchorNode, s.anchorOffset);
            const b = endpoint(chat, s.focusNode, s.focusOffset);
            if (a && b) {
                selection = { marks: [a, b] };
                const { startContainer: start, startOffset: from, endContainer: end, endOffset: to } = s.getRangeAt(0);
                if (start.nodeType === Node.TEXT_NODE && end.nodeType === Node.TEXT_NODE) selection.range = { start, from, end, to };
            }
        });
        listen(document, 'visibilitychange', () => { if (document.hidden) stop(); });
        listen(window, 'pagehide', stop);
    }).catch(error => {
        observer.disconnect();
        console.warn('[st-chat-reading] Quiet reload detection unavailable', error);
    });
    signal.addEventListener('abort', () => {
        observer.disconnect();
        stop();
    }, { once: true });

    return { opened, active: () => Boolean(pending), delta: () => delta, track, motion: read => { motion = read; }, stop };
}
