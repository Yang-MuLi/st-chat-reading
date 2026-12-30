import { blockKey, conversation, crossing, identify, lineDelta, matchSpot, messageAt, resolveBlock } from './anchors.js';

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

// 静态副本不可交互，点击定位取不到其中的字。仅在等待时真的滚动了才记录新行。
// 先在加粗、代码等标签里二分找文本节点，再找上沿的字，转屏时沿用这个 Range。
function readingLine(list, top) {
    const row = list.children[crossing(list.children, top + 1)];
    if (!row) return null;
    const blocks = row.querySelector('.mes_text')?.children;
    const node = blocks?.[crossing(blocks, top + 1)] ?? row;
    const rect = node.getBoundingClientRect();
    const block = { row, node, y: rect.top - top };
    if (block.y >= -2 || rect.height < 32) return block;
    const range = document.createRange();
    function at(text, index) {
        range.setStart(text, index);
        range.setEnd(text, index + 1);
        return range.getBoundingClientRect();
    }
    // Markdown 的表格、列表和引用会在各行间留下换行文本。零高节点的 bottom
    // 可能是 0，直接比较会破坏二分的顺序。向右找实际占行的节点，再缩小搜索区间。
    function first(length, bottom) {
        let low = 0;
        let high = length;
        let found = length;
        while (low < high) {
            const mid = (low + high) >>> 1;
            let index = mid;
            let edge = bottom(index);
            while (edge == null && ++index < high) edge = bottom(index);
            if (index === high) high = mid;
            else if (edge <= top + 5) low = index + 1;
            else {
                found = index;
                high = mid;
            }
        }
        return found;
    }
    function findLine(text) {
        while (text?.firstChild) {
            // 表格首列可能只有居中的短编号，真正贴着上沿的是另一格里的长正文。
            if (text.tagName === 'TR') {
                for (const cell of text.cells) {
                    const result = findLine(cell);
                    if (result) return result;
                }
                return null;
            }
            const children = text.childNodes;
            const index = children.length === 1 ? 0 : first(children.length, i => {
                const child = children[i];
                const box = child.nodeType === Node.TEXT_NODE
                    ? child.length && at(child, child.length - 1) : child.getBoundingClientRect();
                return box?.height ? box.bottom : null;
            });
            text = children[index];
        }
        if (text?.nodeType !== Node.TEXT_NODE) return null;
        const index = first(text.length, i => at(text, i).bottom);
        if (index === text.length) return null;
        const line = at(text, index);
        return line.height && Math.abs(line.top - top) <= 50 ? { row, block: node, node: range, y: line.top - top } : null;
    }
    return findLine(node) ?? block;
}

// 只接续独立一段的普通图片。远程或动态资源的查询参数可能直接决定图片内容；
// 只有酒馆按文件路径提供的本地静态图允许缓存参数变化。
function plainImage(node) {
    return node instanceof HTMLImageElement && node.matches('.mes_text > p > img:only-child[src]')
        && !node.matches('[width], [height], [style], [hidden], [srcset], [sizes], [loading="lazy" i]')
        && !node.parentElement.textContent.trim();
}

function sameImage(prior, next) {
    if (prior.alt !== next.alt || !next.src) return false;
    if (prior.src === next.src) return true;
    try {
        const a = new URL(prior.src);
        const b = new URL(next.src);
        return a.origin === location.origin && b.origin === a.origin && a.pathname === b.pathname && a.hash === b.hash
            && /^\/(?:img|user\/images)\/.+\.(?:avif|gif|jpe?g|png|webp)$/i.test(a.pathname);
    } catch {
        return false;
    }
}

// 末页图片还没解码时，浏览器会把 scrollTop 截短。临时给图片标上旧画面中的尺寸，
// 不触碰 src、事件处理器和内联样式。别人重新指定尺寸后，即使值相同也归对方管理。
function holdImage(image, box, held) {
    const parent = image.parentElement;
    const text = parent.parentElement;
    const size = { width: String(Math.round(box.width)), height: String(Math.round(box.height)) };
    for (const key of Object.keys(size)) image.setAttribute(key, size[key]);
    const observer = new MutationObserver(records => {
        if (!image.isConnected || parent.parentElement !== text || records.some(record => record.target === image || record.target === parent)) release(records);
    });
    observer.observe(image, { attributes: true });
    observer.observe(parent, { childList: true });
    observer.observe(text, { childList: true });
    const timer = setTimeout(clear, MAX_WAIT);
    image.addEventListener('load', clear);
    image.addEventListener('error', clear);
    held.set(image, clear);
    function clear() {
        release(observer.takeRecords());
    }
    function release(records) {
        if (!held.delete(image)) return;
        observer.disconnect();
        clearTimeout(timer);
        image.removeEventListener('load', clear);
        image.removeEventListener('error', clear);
        for (const key of Object.keys(size)) {
            if (image.getAttribute(key) === size[key] && !records.some(r => r.attributeName === key)) image.removeAttribute(key);
        }
    }
}

function makeView(chat, rows, sheet, spot, selection, barStyle, progress, boxes, items) {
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
    const pictures = [];
    const expanded = new Set();
    const originals = new WeakMap();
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
        if (source.hasAttribute('mesid') || source.parentElement?.classList.contains('mes_text')) originals.set(element, source);
        if (tag === 'details' && source.open && !source.closest('.mes_reasoning_details, #tableStatusContainer')) {
            const text = source.closest('.mes_text');
            if (text) expanded.add(text);
        }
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
            if (source.complete && source.naturalWidth && source.naturalHeight && plainImage(source)) pictures.push({ source, element });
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
    const block = spot?.block && resolveBlock(row?.querySelector('.mes_text')?.children, spot.block);

    function align(fallback) {
        if (!row) return omitted ? progress * Math.max(0, chat.scrollHeight - chat.clientHeight) : fallback;
        const useBlock = block && block.tagName === spot.block.tag && block.getClientRects().length;
        const node = useBlock ? block : row;
        const offset = useBlock ? spot.block.y : spot.y;
        const top = chat.getBoundingClientRect().top + chat.clientTop;
        const line = useBlock ? lineDelta(block, spot.block, top) : null;
        return chat.scrollTop + (line ?? node.getBoundingClientRect().top - top - offset);
    }

    // 影子树不带 mesid。由原节点找回旧消息，在新的历史中重新核对编号。
    function matchRow(source, position) {
        const item = items.get(source);
        if (!item) return null;
        const messages = SillyTavern.getContext().chat;
        const target = { id: Number(source.getAttribute('mesid')), ...position };
        return matchSpot(identify(target, messages, item), messages, item);
    }

    function reserveImages(held) {
        if (!pictures.length) return;
        const frame = chat.getBoundingClientRect();
        const visible = [], above = [];
        for (const { source, element } of pictures) {
            const box = element.getBoundingClientRect();
            if (box.top >= frame.bottom || box.width < 1 || box.height < 1) continue;
            (box.bottom <= frame.top ? above : visible).push({ source, box });
        }
        // 上方图片解码时也会推走正在读的行，有时比 load 回调早一帧。
        // 只核对屏内和上方最近一批。下方还没读到的图片交给页面正常加载。
        above.sort((a, b) => b.box.bottom - a.box.bottom);
        const matched = new Map();
        for (const { source, box } of visible.concat(above.slice(0, BATCH))) {
            if (!plainImage(source)) continue;
            const row = source.closest('.mes[mesid]');
            if (!matched.has(row)) matched.set(row, matchRow(row));
            const position = matched.get(row);
            if (!position) continue;
            const paragraph = source.parentElement;
            const index = Array.prototype.indexOf.call(paragraph.parentElement.children, paragraph);
            const next = messageAt(chat, position.id)?.querySelector('.mes_text')?.children[index];
            const image = next?.firstElementChild;
            if (!plainImage(image) || image.complete || image.naturalWidth || !sameImage(source, image)) continue;
            if (next.previousElementSibling?.textContent !== paragraph.previousElementSibling?.textContent
                || next.nextElementSibling?.textContent !== paragraph.nextElementSibling?.textContent) continue;
            holdImage(image, box, held);
        }
    }

    // 中途插入楼层时，按旧编号计算的距离可能少展开几条历史。
    function earlier() {
        if (!row) return 0;
        const top = chat.getBoundingClientRect().top + chat.clientTop;
        let visible = first + crossing(list.children, top + 1);
        if (rows[visible]?.id === 'show_more_messages') visible++;
        if (rows[visible] === rows[index]) return 0;
        const start = matchRow(rows[index]);
        const current = matchRow(rows[visible]);
        if (start && current) return Math.max(0, start.id - current.id);
        const id = rows[visible]?.getAttribute('mesid');
        return id == null ? 0 : Math.max(0, spot.id - Number(id));
    }

    // 只延续同一作者、同一楼层里内容未变的普通折叠块。推理栏、表格和互斥分组归原组件管理。
    function reopen() {
        for (const text of expanded) {
            const message = text.closest('.mes[mesid]');
            if (!message || !rows.includes(message)) continue;
            const next = messageAt(chat, Number(message.getAttribute('mesid')));
            if (!next || ['ch_name', 'is_user', 'is_system'].some(key => next.getAttribute(key) !== message.getAttribute(key))) continue;
            const blocks = next.querySelectorAll('.mes_text details');
            text.querySelectorAll('details').forEach((prior, i) => {
                const fresh = blocks[i];
                if (!prior.open || !fresh || fresh.open || prior.hasAttribute('name') || fresh.hasAttribute('name')) return;
                const excluded = '.mes_reasoning_details, #tableStatusContainer';
                if (prior.closest(excluded) || fresh.closest(excluded) || fresh.textContent !== prior.textContent) return;
                if (fresh.querySelector('iframe, object, embed, audio, video, img[loading="lazy"]')) return;
                fresh.open = true;
            });
        }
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
    // 只在交还正文时计算段落摘要。旧画面里跨过的图片可能还没加载，段落也可能已增删。
    // 用读者最终看到的段落和行定位，原节点只在本次重载的弱映射里使用。
    function capture() {
        const top = chat.getBoundingClientRect().top + chat.clientTop;
        const line = readingLine(list, top);
        if (!line) return null;
        const target = { y: line.row.getBoundingClientRect().top - top };
        const node = line.block ?? line.node;
        const prior = originals.get(node);
        if (node !== line.row && prior?.parentElement && target.y <= 0) {
            const blocks = prior.parentElement.children;
            const index = Array.prototype.indexOf.call(blocks, prior);
            target.block = { index, tag: prior.tagName, y: node.getBoundingClientRect().top - top, ...blockKey(blocks, index) };
            if (line.block && prior.textContent === node.textContent) {
                const prefix = document.createRange();
                prefix.setStart(node, 0);
                prefix.setEnd(line.node.startContainer, line.node.startOffset);
                target.block.offset = prefix.toString().length;
                target.block.line = line.y;
            }
        }
        const matched = matchRow(originals.get(line.row), target);
        return matched && messageAt(chat, matched.id) ? matched : null;
    }
    return { host, align, extend, paint, earlier, reopen, capture, reserveImages, reading: () => readingLine(list, chat.getBoundingClientRect().top + chat.clientTop) };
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
    let motion, media, movedSpot;
    const measured = new WeakSet();
    const items = new WeakMap();
    const heldImages = new Map();
    let top = chat.scrollTop;
    let progress = 0;
    let delta = 0;
    let touchMotion = false;
    let carryTouch = false;
    const observer = new MutationObserver(changed);
    const listen = (target, type, handler) => target.addEventListener(type, handler, { passive: true, signal });

    function session() {
        if (!user || (user.accountsEnabled && !user.currentUser?.handle)) return null;
        const c = SillyTavern.getContext();
        if (!c.groupId && !c.characters[c.characterId]?.avatar) return null;
        const name = conversation(c);
        return name && JSON.stringify([user.accountsEnabled, user.getCurrentUserHandle(), name]);
    }

    function reloading() {
        return !signal.aborted && settings.silent && key && chat.isConnected
            && core?.reloadChatMutex?.isBusy === true && !core.chatLoadFailed && key === session();
    }

    const valid = () => !document.hidden && reloading();

    function finish() {
        if (pending) {
            clearTimeout(pending.timer);
            cancelAnimationFrame(pending.frame);
            pending.host?.remove();
        }
        pending = selection = movedSpot = null;
        delta = 0;
        touchMotion = false;
        carryTouch = false;
    }

    function stop() {
        finish();
        for (const clear of heldImages.values()) clear();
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

    // 旋转屏幕会改写每行能容纳的字数。把同一个字或段落放回原位，重排不计作翻页。
    function realign() {
        if (!pending?.host || (pending.width === chat.clientWidth && pending.height === chat.clientHeight)) return;
        pending.width = chat.clientWidth;
        pending.height = chat.clientHeight;
        const base = pending.align(pending.base);
        const line = pending.line;
        const target = line
            ? chat.scrollTop + line.node.getBoundingClientRect().top - chat.getBoundingClientRect().top - chat.clientTop - line.y
            : base + pending.moved;
        chat.scrollTo({ top: target, behavior: 'instant' });
        if (line) pending.moved = chat.scrollTop - Math.round(base);
        pending.base = chat.scrollTop - pending.moved;
    }

    // 上一帧手指确实还在滑动。装回正文时主线程可能忙过整个计时窗口，
    // 最后一次 follow 和交还手势必须按同一帧判断，否则会先把位移抹掉。
    const gliding = () => Boolean(touchMotion && pending?.moved && pending.glideUntil > pending.lastFrame);

    // 连续重载时，上一轮的 scrollChatToBottom 可能到下一帧才执行。
    // 在绘制前拦住它。只累积读者的位移，手指抬起后的连续惯性滚动也算。
    function follow() {
        if (!pending?.host) return;
        if (pending.width !== chat.clientWidth || pending.height !== chat.clientHeight) return;
        const top = chat.scrollTop;
        const expected = pending.base + pending.moved;
        if (top === expected) return;
        const input = motion?.();
        const time = performance.now();
        if (!input && time >= pending.glideUntil && !gliding()) {
            chat.scrollTo({ top: expected, behavior: 'instant' });
            return;
        }
        if (time < input?.until && chat.scrollHeight - chat.clientHeight - top <= 1 && Math.abs(top - input.target) > 3) {
            chat.scrollTo({ top: input.target, behavior: 'instant' });
        }
        if (!input?.until) pending.glideUntil = time + 100;
        pending.moved = chat.scrollTop - pending.base;
        pending.line = pending.moved ? pending.reading() : null;
    }

    function check() {
        if (!pending || !valid()) return stop();
        follow();
        pending.lastFrame = performance.now();
        pending.frame = requestAnimationFrame(check);
    }

    function reveal() {
        if (!pending?.host) return;
        realign();
        follow();
        const target = pending.moved ? pending.capture() : null;
        pending.reopen();
        pending.reserveImages(heldImages);
        clearBar?.();
        clearBar = bridgeTable(chat, pending.host, sheet, () => { clearBar = null; });
        pending.host.remove();
        pending.host = null;
        return target;
    }

    // 酒馆先清空 chat 数组，再移除消息节点。等屏幕清空才取消息就晚了。
    function rememberRows(nodes, messages) {
        for (const row of nodes) {
            if (!row.matches?.('.mes[mesid]')) continue;
            const item = messages[Number(row.getAttribute('mesid'))];
            if (item) items.set(row, item);
        }
    }

    // 读到一半再开启静默时，已有消息不会重新触发插入事件，媒体也要从现在开始量。
    function refresh() {
        if (!settings.silent || signal.aborted || pending) return;
        rememberRows(chat.children, SillyTavern.getContext().chat);
        watchLayout();
    }

    function changed(records) {
        if (heldImages.size && records.some(record => record.removedNodes.length)) {
            for (const [image, clear] of heldImages) if (!chat.contains(image)) clear();
        }
        if (!chat.childElementCount) media?.clear();
        else if (settings.silent) {
            const messages = SillyTavern.getContext().chat;
            for (const record of records) rememberRows(record.addedNodes, messages);
        }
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
            const view = makeView(chat, rows, sheet, spot, selection, barStyle, spot?.end ? 1 : progress, media?.boxes, items);
            pending = { ...view, selection, moved: 0, glideUntil: 0, timer: setTimeout(stop, MAX_WAIT) };
            chat.append(view.host);
            chat.scrollTo({ top: view.align(top), behavior: 'instant' });
            view.paint();
            pending.base = chat.scrollTop;
            pending.width = chat.clientWidth;
            pending.height = chat.clientHeight;
            check();
        } catch (error) {
            stop();
            console.warn('[st-chat-reading] Quiet view unavailable', error);
        }
    }

    function opened() {
        const same = Boolean(pending && valid() && chat.querySelector(':scope > .mes'));
        const target = same && reveal();
        const moved = pending?.moved;
        // 同一个 CHAT_CHANGED 回调同步取走这次手势。装回正文耗时不算作静止。
        const glide = same && gliding();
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
            movedSpot = target;
            carryTouch = glide;
            restoreSelection(chat, marks);
        }
        return same;
    }

    // 与其余控件按注册顺序工作，先取走旧画面，再由控件收回自己的按钮。
    if (!signal.aborted) {
        refresh();
        observer.observe(chat, { childList: true });
    }
    Promise.all([import('../../../../script.js'), import('../../../user.js')]).then(([st, account]) => {
        if (signal.aborted || !st.reloadChatMutex || !account.getCurrentUserHandle || typeof account.accountsEnabled !== 'boolean'
            || !('inert' in chat) || !globalThis.CSSStyleSheet?.prototype.replaceSync) return observer.disconnect();
        core = st;
        user = account;
        key = session();
        watchLayout();
        // 仅把尚未结束的原生触屏惯性带回正文。滚轮、键盘和一次轻点不延长保护窗口。
        listen(chat, 'touchmove', event => { touchMotion = event.isTrusted && event.touches.length === 1; });
        for (const type of ['touchstart', 'touchcancel', 'wheel', 'scrollend']) {
            listen(chat, type, () => { touchMotion = false; });
        }
        for (const type of ['keydown', 'compositionstart']) {
            listen(document, type, () => { touchMotion = false; });
        }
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

    function takeSpot() {
        const result = movedSpot;
        movedSpot = null;
        return result;
    }

    function takeGlide() {
        const result = carryTouch;
        carryTouch = false;
        return result;
    }

    return { opened, reloading, refresh, realign, active: () => Boolean(pending), delta: () => delta, takeSpot, takeGlide, earlier: () => pending?.earlier() ?? 0,
        track, motion: read => { motion = read; }, stop };
}
