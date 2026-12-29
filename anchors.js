// 只记住消息和段落相对聊天区的位置。重载会销毁 DOM，图片也会改变之前的楼高。
export const latest = chat => chat.querySelector(':scope > .mes.last_mes');
const origin = chat => chat.getBoundingClientRect().top + chat.clientTop;
const idOf = message => Number(message.getAttribute('mesid'));

export function conversation(context) {
    if (!context.chatId) return null;
    const owner = context.groupId ?? context.characters[context.characterId]?.avatar;
    return JSON.stringify([context.groupId != null, owner, context.chatId]);
}

export function tailId(messages) {
    const last = messages.at(-1);
    return last && JSON.stringify([messages.length, last.swipe_id ?? 0, last.send_date, last.extra?.gen_id]);
}

export function messageAt(chat, id) {
    return Number.isInteger(id) ? chat.querySelector(`:scope > .mes[mesid="${id}"]`) : null;
}

export function startOf(message, gap) {
    return message ? { id: idOf(message), y: gap } : null;
}

// 酒馆的消息从上到下排列，长对话也只需测量少数几个元素。
function crossing(nodes, line) {
    let lo = 0;
    let hi = nodes.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (nodes[mid].getBoundingClientRect().bottom <= line) lo = mid + 1;
        else hi = mid;
    }
    return lo;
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
            const y = node.getBoundingClientRect().top - top;
            if (y <= 12) spot.block = { index, tag: node.tagName, y };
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
        const delta = node.getBoundingClientRect().top - origin(chat) - offset;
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
