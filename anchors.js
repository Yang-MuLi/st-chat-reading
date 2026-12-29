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

function mark(text) {
    return fingerprint(text.slice(0, 96) + '/' + text.length + '/' + text.slice(-48));
}

// 唯一的生成标识能跟随正文编辑。没有标识、或一次生成共用标识时，再核对整篇内容。
// 同一版本连续滚动只算一次。缓存跟随消息对象释放，不把原文写入进度文件。
const versions = new WeakMap();
function reply(item) {
    const text = String(item.mes ?? '');
    const index = item.swipe_id ?? 0;
    const list = item.swipes;
    const time = stamp(item);
    const cached = versions.get(item);
    if (cached && cached.text === text && cached.time === time && cached.index === index
        && cached.list === list && cached.size === list?.length && cached.info === item.swipe_info) return cached;
    const summary = mark(text);
    let stable = item.extra?.gen_id != null && item.send_date != null;
    let ambiguous = false;
    let copies = 1;
    let rank = 0;
    for (let i = 0; i < list?.length; i++) {
        if (i === index) continue;
        const info = item.swipe_info?.[i];
        if (info && (info.send_date !== item.send_date || info.extra?.gen_id !== item.extra?.gen_id)) continue;
        stable = false;
        const other = String(list[i] ?? '');
        if (mark(other) === summary) ambiguous = true;
        if (other !== text) continue;
        copies++;
        if (i < index) rank++;
    }
    // 完全相同、连生成时间也相同的两份备选，只能用相同文本的相对次序区分。
    const full = fingerprint(text);
    const body = copies === 1 ? full : fingerprint(JSON.stringify([full, copies, rank]));
    const result = {
        text, list, size: list?.length, info: item.swipe_info, index,
        time, summary, stable, ambiguous, body, token: stable ? time : body,
    };
    versions.set(item, result);
    return result;
}

function belongs(spot, current) {
    if (spot.stamp !== current.time) return false;
    // 2.0.0 只校验首尾与长度。如果同一消息里有多个候选，不能跨序号猜测旧记录。
    const sameSlot = (spot.swipe ?? 0) === current.index;
    if (spot.branch == null) return spot.mark === current.summary && (sameSlot || !current.ambiguous);
    if (current.stable && spot.branch === current.time) return true;
    if (spot.mark !== current.summary) return false;
    if (spot.branch === current.body) return true;
    // 后来又多了一个相同生成标识的备选，旧记录只在可确认原文时继续使用。
    return spot.branch === current.time && (sameSlot || !current.ambiguous);
}

export function versionOf(key, item) {
    const current = reply(item);
    const versionKey = token => JSON.stringify([key, 'reply', current.time, token]);
    return {
        key: versionKey(current.token),
        // 同步层还要核对真实记录键的会话归属，回查不会额外请求或改写旧进度。
        legacy: saved => {
            if (!belongs(saved, current)) return null;
            return saved.branch == null ? JSON.stringify([key, saved.id, saved.swipe ?? 0]) : versionKey(saved.branch);
        },
    };
}

/** @param {object} spot 阅读位置 @param {object[]} messages 当前会话 */
export function identify(spot, messages, item = messages[spot?.id]) {
    if (!item || !spot) return null;
    const current = reply(item);
    const result = { ...spot, stamp: current.time, mark: current.summary, swipe: current.index };
    if (item.swipes?.length > 1 || current.stable) result.branch = current.token;
    else delete result.branch;
    return result;
}

/** 跨端、重开和切换分支时，不把原版本的位置套在另一篇回复上。 */
export function matchSpot(spot, messages) {
    if (!spot) return null;
    const item = messages[spot.id];
    const same = m => stamp(m) === spot.stamp && belongs(spot, reply(m));
    const resolved = (m, id) => ({ ...spot, id, swipe: m.swipe_id ?? 0 });
    if (item && same(item)) return resolved(item, spot.id);
    // 消息新增或删除时先在附近找。即使原末条的旧编号已经越界，也不应直接丢弃。
    for (let n = 1; n <= 96; n++) {
        for (const id of [spot.id - n, spot.id + n]) {
            const neighbor = messages[id];
            if (neighbor && same(neighbor)) return resolved(neighbor, id);
        }
    }
    // 一条普通回复可以编辑。旧备选的序号被别的版本占用时，不能只凭序号回退。
    if (!item || stamp(item) !== spot.stamp || (item.swipe_id ?? 0) !== (spot.swipe ?? 0)) return null;
    if (spot.branch != null || item.swipes?.length > 1) return null;
    return spot;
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

export function lineDelta(node, block, top) {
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

// 记段落内容的数字摘要。编辑或表格回填在上面插入段落后，旧序号可能已指向另一个段落。
const blockHint = node => fingerprint(node.textContent ?? '');
export function resolveBlock(blocks, block) {
    if (!blocks || !block) return null;
    const original = blocks[block.index];
    if (block.hint == null) return original;
    const matches = node => node?.tagName === block.tag && blockHint(node) === block.hint;
    if (matches(original)) return original;
    for (let n = 1; n <= Math.min(128, Math.max(block.index, blocks.length)); n++) {
        const before = blocks[block.index - n];
        const after = blocks[block.index + n];
        if (matches(before)) return before;
        if (matches(after)) return after;
    }
    return original;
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
            if (y <= 20) spot.block = { index, tag: node.tagName, y, hint: blockHint(node), ...lineAnchor(node, top, rect) };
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
        const block = spot.block && resolveBlock(message.querySelector('.mes_text')?.children, spot.block);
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
