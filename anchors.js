// 只记住消息和段落相对聊天区的位置。重载会销毁 DOM，图片也会改变之前的楼高。
export const latest = chat => chat.querySelector(':scope > .mes.last_mes');
const origin = chat => chat.getBoundingClientRect().top + chat.clientTop;
const idOf = message => Number(message.getAttribute('mesid'));

function chatKey(groupId, avatar, name) {
    return name ? JSON.stringify([groupId != null, groupId ?? avatar, name]) : null;
}

export function conversation(context) {
    return chatKey(context.groupId, context.characters?.[context.characterId]?.avatar, context.chatId);
}

// 仅接受酒馆成功改名后发出的文件名。不同人物和群聊即使同名也不能共享进度。
export function renameKeys({ groupId, avatarId, oldFileName, newFileName } = {}) {
    if (groupId == null && !avatarId) return null;
    // 服务器会移除文件名里的冒号等字符，原生事件却仍携带用户输入的名字。
    const parse = file => typeof file === 'string' && file.endsWith('.jsonl')
        && chatKey(groupId, avatarId, file.slice(0, -6).replace(/[<>:"/\\|?*]/g, ''));
    const from = parse(oldFileName), to = parse(newFileName);
    return from && to && from !== to ? { from, to } : null;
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
    // 单聊通常只有 send_date。酒馆为每个新备选保存带毫秒的独立发送时间，
    // 它在同一备选流式写入和编辑时不变。导入的同时间备选仍须用全文区分。
    const ownTime = item.swipe_info?.[index]?.send_date;
    // CHAT_CHANGED 可能先于酒馆补齐唯一备选。补齐前后的同一条回复要能互认。
    const dated = !item.is_user && (!list?.length || ownTime === item.send_date || (list.length === 1 && ownTime == null))
        && (/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(item.send_date) || Number.isSafeInteger(item.send_date));
    let stable = item.send_date != null && (item.extra?.gen_id != null || Boolean(dated));
    let ambiguous = false;
    let copies = 1;
    let rank = 0;
    for (let i = 0; i < list?.length; i++) {
        if (i === index) continue;
        const info = item.swipe_info?.[i];
        if (info && (info.send_date !== item.send_date || info.extra?.gen_id !== item.extra?.gen_id)) {
            if (!info.send_date && item.extra?.gen_id == null) stable = false;
            continue;
        }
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
    const legacy = saved => {
        if (!belongs(saved, current)) return null;
        return saved.branch == null ? JSON.stringify([key, saved.id, saved.swipe ?? 0]) : versionKey(saved.branch);
    };
    // 2.0.1 只有一个备选时仍会写正文键，但记录中没有 branch。首个新备选生成后
    // 还要能找回它。两个旧键都要按原会话和原文核验，不能只靠楼层/时间跨聊天认领。
    legacy.alternates = saved => {
        const old = legacy(saved);
        if (!old) return [];
        return saved.branch == null ? [old, versionKey(current.body)] : [old];
    };
    // 在旧正文仍能核实时沿用它的进度。等编辑或删除另一个备选后再认就太迟了。
    legacy.upgrade = saved => current.stable && saved.branch !== current.token && belongs(saved, current)
        ? { ...saved, branch: current.token } : null;
    return { key: versionKey(current.token), legacy };
}

// 改名只复制已存在的阅读记录，不为没读过的版本补进度。只读临时对象，绝不切换宿主备选。
export function renamePairs({ from, to }, messages) {
    const pairs = [{ from, to, accept: saved => !messages || Boolean(matchSpot(saved, messages)) }];
    const last = messages?.at(-1);
    if (!last || last.is_user || !last.swipes?.length) return pairs;
    const id = messages.length - 1;
    for (let i = 0; i < last.swipes.length; i++) {
        const item = i === last.swipe_id ? last : {
            ...last, ...last.swipe_info?.[i], mes: last.swipes[i], swipe_id: i,
        };
        const current = reply(item);
        const accept = saved => belongs(saved, current);
        const key = (owner, token) => JSON.stringify([owner, 'reply', current.time, token]);
        for (const token of new Set([current.token, current.body, current.time])) {
            pairs.push({ from: key(from, token), to: key(to, token), accept });
        }
        pairs.push({ from: JSON.stringify([from, id, i]), to: JSON.stringify([to, id, i]), accept });
    }
    return pairs;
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

// 部分导入聊天整篇共用一个时间。只有同一页重载才有修改前的原文可比对，
// 允许中间补删段落或图片地址变化，不把旧文字或额外摘要存进记录。
function continuousText(before, after) {
    const a = before?.mes, b = after.mes;
    if (!a || !b || before.name !== after.name || before.is_system !== after.is_system) return false;
    const size = Math.min(a.length, b.length);
    if (size < 32) return false;
    let start = 0, end = 0;
    while (start < size && a[start] === b[start]) start++;
    while (end < size - start && a[a.length - end - 1] === b[b.length - end - 1]) end++;
    return start + end >= Math.max(32, size / 2);
}

/** 跨端、重开和切换分支时，不把原版本的位置套在另一篇回复上。 */
export function matchSpot(spot, messages, prior = null) {
    if (!spot) return null;
    let edited;
    function inspect(id) {
        const item = messages[id];
        if (!item || stamp(item) !== spot.stamp) return null;
        const current = reply(item);
        const match = belongs(spot, current);
        const resolved = { ...spot, id, swipe: current.index };
        if (match && current.summary === spot.mark) return resolved;
        // 导入记录可能让多条消息共用毫秒时间。不要把恰巧占据旧编号的另一条当成编辑版。
        const ordinary = spot.branch == null && !(item.swipes?.length > 1)
            && current.index === (spot.swipe ?? 0) && (id === spot.id || (item.send_date
                && !current.index && Number.isInteger(spot.count) && spot.count !== messages.length));
        if (match || ordinary) edited ??= { item, resolved };
        return null;
    }
    // 楼层被删或插入后，先找原文。即使旧编号已经越界，也不应直接丢弃。
    for (let n = 0; n <= 96; n++) {
        const exact = inspect(spot.id - n) || (n && inspect(spot.id + n));
        if (exact) return exact;
    }
    if (!edited) return null;
    if (prior && edited.resolved.id === spot.id && continuousText(prior, edited.item)) return edited.resolved;
    if (messages.some((m, i) => i !== edited.resolved.id
        && m && m.send_date === edited.item.send_date && stamp(m) === spot.stamp)) return null;
    return edited.resolved;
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
export const blockHint = node => fingerprint(node.textContent ?? '');
export function blockKey(blocks, index) {
    return {
        hint: blockHint(blocks[index]),
        ...(blocks[index - 1] && { prev: blockHint(blocks[index - 1]) }),
        ...(blocks[index + 1] && { next: blockHint(blocks[index + 1]) }),
    };
}

export function resolveBlock(blocks, block) {
    if (!blocks || !block) return null;
    const original = blocks[block.index];
    if (block.hint == null) return original;
    // “……”等分隔句常常重复。先比相邻段落，只有两处前后文同样可信时才选离原位近的。
    const total = Number(block.prev != null) + Number(block.next != null);
    let best = original, score = -1;
    function consider(index) {
        const node = blocks[index];
        if (node?.tagName !== block.tag || blockHint(node) !== block.hint) return false;
        const before = block.prev != null && blocks[index - 1] && blockHint(blocks[index - 1]) === block.prev;
        const after = block.next != null && blocks[index + 1] && blockHint(blocks[index + 1]) === block.next;
        const value = Number(Boolean(before)) + Number(Boolean(after));
        if (value > score) {
            best = node;
            score = value;
        }
        return value === total;
    }
    if (consider(block.index)) return best;
    const limit = Math.min(128, Math.max(block.index, blocks.length));
    for (let n = 1; n <= limit; n++) {
        if (consider(block.index - n) || consider(block.index + n)) break;
    }
    return best;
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
            // 停在段间留白也要记住下一段。首段前的头像和消息头仍跟随整条消息。
            if (y <= 20 || (index > 0 && y < chat.clientHeight)) {
                spot.block = { index, tag: node.tagName, y, ...blockKey(blocks, index), ...lineAnchor(node, top, rect) };
            }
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
        let offset = useBlock ? spot.block.y : spot.y;
        if (useBlock && spot.block.hint != null && offset > 0 && block.previousElementSibling) {
            const gap = block.getBoundingClientRect().top - block.previousElementSibling.getBoundingClientRect().bottom;
            offset = Math.min(offset, Math.max(0, gap));
        }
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
