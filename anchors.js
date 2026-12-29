// 只记住消息和段落相对聊天区的位置。重载会销毁 DOM，图片也会改变之前的楼高。
export const latest = chat => chat.querySelector(':scope > .mes.last_mes');
const origin = chat => chat.getBoundingClientRect().top + chat.clientTop;
const idOf = message => Number(message.getAttribute('mesid'));

export function conversation(context) {
    if (!context.chatId) return null;
    const owner = context.groupId ?? context.characters[context.characterId]?.avatar;
    return JSON.stringify([context.groupId != null, owner, context.chatId]);
}

// 消息序号会因插入和删除而变化。用时间与版本指纹作二次校验，不持久化原文。
function fingerprint(value) {
    let result = 2166136261;
    for (let i = 0; i < value.length; i++) result = Math.imul(result ^ value.charCodeAt(i), 16777619);
    return result >>> 0;
}

function stamp(item) {
    return fingerprint(JSON.stringify([item.send_date, item.is_user, item.extra?.gen_id]));
}

function mark(item) {
    const text = String(item.mes ?? '');
    return fingerprint(text.slice(0, 96) + '/' + text.length + '/' + text.slice(-48));
}

/** @param {object} spot 阅读位置 @param {object[]} messages 当前会话 */
export function identify(spot, messages, item = messages[spot?.id]) {
    return item ? { ...spot, stamp: stamp(item), mark: mark(item), swipe: item.swipe_id ?? 0 } : null;
}

/** 跨端、重开和切换分支时，不把原版本的位置套在另一篇回复上。 */
export function matchSpot(spot, messages) {
    if (!spot) return null;
    const item = messages[spot.id];
    const version = m => (m.swipe_id ?? 0) === (spot.swipe ?? 0);
    const same = m => version(m) && stamp(m) === spot.stamp;
    if (item && same(item) && mark(item) === spot.mark) return spot;
    // 修改过的同一条消息优先使用原段落。邻近插入或删掉了一条时先找精确匹配。
    for (let n = 1; n <= 96; n++) {
        for (const id of [spot.id - n, spot.id + n]) {
            const neighbor = messages[id];
            if (neighbor && same(neighbor) && mark(neighbor) === spot.mark) return { ...spot, id };
        }
    }
    return item && same(item) ? spot : null;
}

export function messageAt(chat, id) {
    return Number.isInteger(id) ? chat.querySelector(`:scope > .mes[mesid="${id}"]`) : null;
}

export function startOf(message, gap) {
    return message ? { id: idOf(message), y: gap } : null;
}

// 酒馆的消息从上到下排列，长对话也只需测量少数几个元素。
export function crossing(nodes, line) {
    let lo = 0;
    let hi = nodes.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (nodes[mid].getBoundingClientRect().bottom <= line) lo = mid + 1;
        else hi = mid;
    }
    return lo;
}

// 同一段在手机上可能有几十行。只定位屏幕上沿那一个字符，避免跨端照搬像素距离。
function character(rect, node, offset) {
    const range = document.createRange();
    range.setStart(node, offset);
    range.setEnd(node, Math.min(node.length, offset + 1));
    const box = range.getBoundingClientRect();
    return box.height ? box.top - rect : null;
}

function lineAnchor(block, top, rect) {
    if (rect.top >= top - 2 || rect.height < 32 || !block.firstChild) return;
    const x = Math.min(rect.right - 1, rect.left + 4);
    const y = Math.min(rect.bottom - 1, top + 5);
    const caret = document.caretPositionFromPoint?.(x, y) ?? document.caretRangeFromPoint?.(x, y);
    const node = caret?.offsetNode ?? caret?.startContainer;
    if (node?.nodeType !== Node.TEXT_NODE || !block.contains(node) || !node.length) return;
    const index = Math.min(node.length - 1, caret.offset ?? caret.startOffset);
    const line = character(top, node, index);
    if (line == null || Math.abs(line) > 50) return;
    const prefix = document.createRange();
    prefix.setStart(block, 0);
    prefix.setEnd(node, index);
    return { offset: prefix.toString().length, line };
}

function lineDelta(node, block, top) {
    if (!Number.isInteger(block.offset) || !Number.isFinite(block.line)) return null;
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    let left = block.offset;
    while (walker.nextNode()) {
        const part = walker.currentNode;
        if (left < part.length) {
            const y = character(top, part, left);
            return y == null ? null : y - block.line;
        }
        left -= part.length;
    }
    return null;
}

export function capture(chat) {
    const top = origin(chat);
    const messages = chat.getElementsByClassName('mes');
    const message = messages[crossing(messages, top + 1)] ?? latest(chat);
    if (!message || message.parentElement !== chat) return null;
    const spot = startOf(message, message.getBoundingClientRect().top - top);
    const blocks = message.querySelector('.mes_text')?.children;
    if (blocks?.length && spot.y <= 0) {
        const index = crossing(blocks, top + 1);
        const node = blocks[index];
        if (node) {
            const rect = node.getBoundingClientRect();
            const y = rect.top - top;
            if (y <= 20) spot.block = { index, tag: node.tagName, y, ...lineAnchor(node, top, rect) };
        }
    }
    return spot;
}

function destination(chat, spot) {
    const end = Math.max(0, chat.scrollHeight - chat.clientHeight);
    let target = end;
    if (!spot.end) {
        const message = messageAt(chat, spot.id);
        if (!message?.getClientRects().length) return null;
        const block = spot.block && message.querySelector('.mes_text')?.children[spot.block.index];
        const useBlock = block && block.tagName === spot.block.tag && block.getClientRects().length;
        const node = useBlock ? block : message;
        const offset = useBlock ? spot.block.y : spot.y;
        const top = origin(chat);
        const line = useBlock ? lineDelta(node, spot.block, top) : null;
        const delta = line ?? (node.getBoundingClientRect().top - top - offset);
        target = Math.max(0, Math.min(chat.scrollTop + delta, end));
    }
    return Math.abs(target - chat.scrollTop) > 1 ? target : null;
}

export function canMove(chat, spot) {
    return destination(chat, spot) != null;
}

export function scrollToSpot(chat, spot, smooth = false) {
    const target = destination(chat, spot);
    if (target == null) return false;
    const animate = smooth && !matchMedia('(prefers-reduced-motion: reduce)').matches;
    chat.scrollTo({ top: target, behavior: animate ? 'smooth' : 'instant' });
    return true;
}

// “轮”从用户消息算起，只在已经显示的范围内导航，不自动展开几百条历史。
export function nearbyTurns(chat, gap) {
    const turns = chat.querySelectorAll(':scope > .mes[is_user="true"]');
    const line = origin(chat) + gap;
    let lo = 0;
    let hi = turns.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (turns[mid].getBoundingClientRect().top < line - 2) lo = mid + 1;
        else hi = mid;
    }
    const previous = turns[lo - 1];
    if (turns[lo]?.getBoundingClientRect().top <= line + 2) lo++;
    return { previous: startOf(previous, gap), next: startOf(turns[lo], gap) };
}
