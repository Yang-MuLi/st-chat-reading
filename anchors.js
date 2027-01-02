// 只记住消息和段落相对聊天区的位置。重载会销毁 DOM，图片也会改变之前的楼高。
export function latest(chat) {
    // 一条带表格的消息可能就有上千个后代。先从末尾略过状态栏等同级元素，
    // 仅在酒馆正在更换末条标记时，才需要按原选择器找回带标记的楼层。
    for (let row = chat.lastElementChild; row; row = row.previousElementSibling) {
        if (!row.classList.contains('mes')) continue;
        if (row.classList.contains('last_mes')) return row;
        break;
    }
    return chat.querySelector(':scope > .mes.last_mes');
}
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
        time, summary, full, stable, ambiguous, body, token: stable ? time : body,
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

function replyKey(key, time, token) {
    return JSON.stringify([key, 'reply', time, token]);
}

// 只供同一次保存紧接 identify 调用。普通单备选可以省略 branch，但导入异常或
// 正在删除备选时，正文摘要未必等于版本键。只有本条刚确认的版本相符才复用。
export function variantKey(key, item, identified) {
    const cached = identified && versions.get(item);
    const current = cached && cached.time === identified.stamp && cached.token === (identified.branch ?? identified.textHint)
        ? cached : reply(item);
    return replyKey(key, current.time, current.token);
}

export function versionOf(key, item) {
    const current = reply(item);
    const versionKey = token => replyKey(key, current.time, token);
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
        for (const token of new Set([current.token, current.body, current.time])) {
            pairs.push({ from: replyKey(from, current.time, token), to: replyKey(to, current.time, token), accept });
        }
        pairs.push({ from: JSON.stringify([from, id, i]), to: JSON.stringify([to, id, i]), accept });
    }
    return pairs;
}

/** @param {object} spot 阅读位置 @param {object[]} messages 当前会话 */
export function identify(spot, messages, item = messages[spot?.id]) {
    if (!item || !spot) return null;
    const current = reply(item);
    const result = { ...spot, stamp: current.time, mark: current.summary, swipe: current.index, textHint: current.full };
    if (item.swipes?.length > 1 || current.stable) result.branch = current.token;
    else delete result.branch;
    return result;
}

// 部分导入聊天整篇共用一个时间。只有同一页重载才有修改前的原文可比对，
// 允许中间补删段落或图片地址变化，不把旧文字或额外摘要存进记录。
function continuousText(before, after, messages) {
    const a = before?.mes, b = after.mes;
    if (!a || !b || before.name !== after.name || before.is_system !== after.is_system) return false;
    const size = Math.min(a.length, b.length);
    if (size < 32) return false;
    let start = 0, end = 0;
    while (start < size && a[start] === b[start]) start++;
    while (end < size - start && a[a.length - end - 1] === b[b.length - end - 1]) end++;
    if (start + end >= Math.max(32, size / 2)) return true;

    // 前面插段、末尾续写，首尾同时变化。只在原楼层、同一备选且旧原文还在时，
    // 尝试找一段独有的正文。整段必须连续，公用的模板、重复句和短片段不能认领。
    if (size < 96 || Math.max(a.length, b.length) > size * 2
        || (before.swipe_id ?? 0) !== (after.swipe_id ?? 0)) return false;
    // 删掉正在读的楼层后，下一条可能也用了相同的清单模板。原文两端的
    // 身份线索必须仍在（前后加字不影响），不能只因为中段很长就认作同一条。
    const edge = Math.min(48, Math.floor(size / 6));
    if (start < edge && !b.includes(a.slice(0, edge))) return false;
    if (end < edge && !b.includes(a.slice(-edge))) return false;
    const middle = Math.floor((start + a.length - end) / 2);
    const radius = Math.min(96, Math.floor((a.length - start - end) / 3));
    const sample = a.slice(middle - radius, middle + radius);
    const at = b.indexOf(sample);
    if (at < start || at + sample.length > b.length - end
        || b.indexOf(sample, at + 1) !== -1 || a.indexOf(sample) !== a.lastIndexOf(sample)) return false;
    let left = middle - radius, right = middle + radius;
    const shift = at - left;
    while (left > start && left + shift > start && a[left - 1] === b[left + shift - 1]) left--;
    while (right < a.length - end && right + shift < b.length - end && a[right] === b[right + shift]) right++;
    if (start + end + right - left < size * 0.75) return false;
    return !messages.some(item => item && item !== after && item.send_date === after.send_date
        && item.is_user === after.is_user && item.name === after.name && item.mes?.includes(sample));
}

/** 跨端、重开和切换分支时，不把原版本的位置套在另一篇回复上。 */
export function matchSpot(spot, messages, prior = null, previousCount = spot?.count) {
    if (!spot) return null;
    let edited;
    function inspect(id) {
        const item = messages[id];
        if (!item || stamp(item) !== spot.stamp) return null;
        const current = reply(item);
        const match = belongs(spot, current);
        const resolved = { ...spot, id, swipe: current.index };
        // 同一个模板只改了中间几个字，首尾和字数仍相同。旧记录保留原来的校验，
        // 新记录复用备选识别时已算好的全文摘要，不必每次滚动重读长文。
        if (match && current.summary === spot.mark && (spot.textHint == null || current.full === spot.textHint)
            && (prior?.mes == null || prior.mes === item.mes)) return resolved;
        // 导入记录可能让多条消息共用毫秒时间。不要把恰巧占据旧编号的另一条当成编辑版。
        const ordinary = spot.branch == null && !(item.swipes?.length > 1)
            && current.index === (spot.swipe ?? 0) && (id === spot.id || (item.send_date
                && !current.index && Number.isInteger(previousCount) && previousCount !== messages.length));
        if ((match && current.stable) || ordinary) edited ??= { item, resolved };
        return null;
    }
    // 楼层被删或插入后，先找原文。即使旧编号已经越界，也不应直接丢弃。
    for (let n = 0; n <= 96; n++) {
        const exact = inspect(spot.id - n) || (n && inspect(spot.id + n));
        if (exact) return exact;
    }
    if (!edited) return null;
    const { item, resolved } = edited;
    if (resolved.id !== spot.id) {
        // 仅切换备选时，旧版的发送时间可能恰好出现在更早的楼层。原文已经查完，
        // 未发生增删、又没有独立生成标识时，不把另一楼的不同正文当成编辑。
        if (item.extra?.gen_id == null && (previousCount == null || previousCount === messages.length)) return null;
        const source = messages[spot.id];
        const index = spot.swipe ?? 0;
        if (source?.swipe_id !== index && source?.swipes?.[index] != null
            && mark(String(source.swipes[index])) === spot.mark
            && stamp({ ...source, ...source.swipe_info?.[index] }) === spot.stamp) return null;
    } else if (previousCount > messages.length && item.extra?.gen_id == null) {
        // 两条同时间的消息删到只剩一条，遍历新聊天已经看不到时间冲突。
        // 原文、楼数都变了，不能只靠占据旧序号来接手被删消息的进度。
        return null;
    } else if (prior && continuousText(prior, item, messages)) {
        return resolved;
    }
    if (messages.some((m, i) => i !== resolved.id
        && m && m.send_date === item.send_date && stamp(m) === spot.stamp)) return null;
    return resolved;
}

export function messageAt(chat, id) {
    if (!Number.isInteger(id)) return null;
    // 已展开的消息通常连续，首条之前可能还有“显示更多”。编号只用来猜位置，
    // 每次都核验真实节点。删层、插入插件面板、重载换节点时仍按原编号查找。
    const rows = chat.children;
    let start = 0;
    while (rows?.[start] && !rows[start].classList.contains('mes')) start++;
    if (rows?.[start]) {
        const row = rows[start + id - idOf(rows[start])];
        if (row?.classList.contains('mes') && row.getAttribute('mesid') === String(id)) return row;
    }
    return chat.querySelector(`:scope > .mes[mesid="${id}"]`);
}

export function startOf(message, gap) {
    return message ? { id: idOf(message), y: gap } : null;
}

// 连续滚动通常还在这一楼或相邻几行。只记上次的序号，不留节点和坐标。
// 每一边都用本次排版核对。跳转、插删楼层或碰到零高行时，余下范围照常二分。
const recent = new WeakMap();
function firstPast(length, line, bottom, list, stride = 1) {
    let low = 0, high = length, found = length;
    if (list && length >= 8) {
        let index = recent.get(list);
        for (let i = 0; i < 4 && index >= low && index < high; i++) {
            const edge = bottom(index);
            if (edge == null) break;
            if (edge <= line) {
                low = index + 1;
                index += stride;
            } else {
                found = high = index;
                index -= i === 0 ? 1 : stride;
            }
            // 换行后仍可能是同一行首，先核对前一个字。已经跳出附近几行时直接二分。
            if (stride > 1 && Math.abs(edge - line) > 100) break;
        }
    }
    // 表格各行之间可能有换行文本，楼层中间也可能夹着面板。
    // 没有可比较的下沿时，向右找有内容的节点，不能把缺失高度当成 0。
    while (low < high) {
        const mid = (low + high) >>> 1;
        let index = mid;
        let edge = bottom(index);
        while (edge == null && ++index < high) edge = bottom(index);
        if (index === high) high = mid;
        else if (edge <= line) low = index + 1;
        else {
            found = index;
            high = mid;
        }
    }
    if (list && length >= 8) recent.set(list, found);
    return found;
}

// 刚被收起的上一段会报告全零矩形，不能据此认定它已经滚过了上沿。
function lowerEdge(node) {
    const rect = node.getBoundingClientRect();
    return rect.height === 0 && rect.bottom === 0 ? null : rect.bottom;
}

export function crossing(nodes, line) {
    return firstPast(nodes.length, line, i => lowerEdge(nodes[i]), nodes);
}

// 正文内改个类名也会使 getElementsByClassName 重新扫描所有后代。
// 酒馆的楼层都是聊天区的直接子节点，表内标签和卡片里的同名元素不参与查找。
export function messageCrossing(chat, line) {
    const rows = chat.children;
    const index = firstPast(rows.length, line, i => {
        const row = rows[i];
        return row.classList.contains('mes') ? lowerEdge(row) : null;
    }, rows);
    return rows[index];
}

// 同一段在手机上可能有几十行。只定位屏幕上沿那一个字符，避免跨端照搬像素距离。
function character(rect, node, offset) {
    const range = document.createRange();
    range.setStart(node, offset);
    range.setEnd(node, Math.min(node.length, offset + 1));
    const box = range.getBoundingClientRect();
    return box.height ? box.top - rect : null;
}

// 只为当前块保留一份文本索引。相邻两块也可能是长表，只保留它们的摘要。
// 只缓存字符序号，绝不复用坐标。
// takeRecords 兼顾同一任务内刚写完 DOM 就要定位的情况，切换或停用会解除观察。
let measured = new WeakMap();
let indexes = new WeakMap();
let measuredCount = 0;
let tracker;
export function releaseMeasurements() {
    tracker?.disconnect();
    measured = new WeakMap();
    indexes = new WeakMap();
    measuredCount = 0;
}

function measure(block, large = false) {
    if (typeof MutationObserver === 'undefined' || block?.nodeType !== 1) return;
    const current = measured.get(block);
    if (current && !tracker.takeRecords().length) return current;
    if (!current && !large && block.tagName !== 'TABLE' && block.tagName !== 'PRE' && block.tagName !== 'BLOCKQUOTE'
        && block.childElementCount < 12
        && !(block.firstChild?.length >= 512)) return;
    if (current || measuredCount >= 3) releaseMeasurements();
    tracker ??= new MutationObserver(releaseMeasurements);
    tracker.observe(block, { childList: true, characterData: true, subtree: true });
    measuredCount++;
    const data = {};
    measured.set(block, data);
    return data;
}

// 首次读到长表开头时，不必先给表尾几万格也编好号。只遍历到所需节点或字符，
// 继续下翻从断点补齐，已读部分按字符二分、按节点直接查。编辑会使游标和索引一起失效。
function textIndex(node, target) {
    if (node.tagName === 'TR' || node.tagName === 'LI' || (!node.firstChild?.nextSibling && node.firstChild?.nodeType === Node.TEXT_NODE)) return;
    const key = measure(node);
    if (!key) return;
    let data = indexes.get(key);
    const offset = typeof target === 'number' ? target : Infinity;
    if (!data) {
        data = { starts: new WeakMap(), parts: [], end: 0, walker: document.createTreeWalker(node, NodeFilter.SHOW_TEXT) };
        indexes = new WeakMap([[key, data]]);
    } else if (data.end > offset || (offset === Infinity && data.starts.has(target))) return data;
    while (data.walker) {
        const part = data.walker.nextNode();
        if (!part) {
            data.walker = null;
            break;
        }
        if (!part.length) continue;
        data.starts.set(part, data.end);
        data.parts.push({ part, start: data.end });
        data.end += part.length;
        if (part === target || data.end > offset) break;
    }
    return data;
}

function offsetIn(node, part, index) {
    if (node.firstChild === part) return index;
    const start = textIndex(node, part)?.starts.get(part);
    if (start != null) return start + index;
    const prefix = document.createRange();
    prefix.setStart(node, 0);
    prefix.setEnd(part, index);
    return prefix.toString().length;
}

function partAt(node, offset) {
    if (node.firstChild?.nodeType === Node.TEXT_NODE && offset < node.firstChild.length) {
        return { part: node.firstChild, start: 0 };
    }
    const lookup = textIndex(node, offset);
    if (lookup) {
        const { parts } = lookup;
        let low = 0, high = parts.length;
        while (low < high) {
            const mid = (low + high) >>> 1;
            if (parts[mid].start <= offset) low = mid + 1;
            else high = mid;
        }
        const found = parts[low - 1];
        return found && offset < found.start + found.part.length ? found : null;
    }
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    let start = 0;
    while (walker.nextNode()) {
        const part = walker.currentNode;
        if (offset < start + part.length) return { part, start };
        start += part.length;
    }
    return null;
}

// 临时画面不可点击。正常表格的首列又常常只有垂直居中的编号。
// 两边都先二分定位行，再选真正贴近上沿的文字，避免跨端照搬整张表的高度。
export function visibleLine(node, top) {
    const range = document.createRange();
    function at(text, index) {
        range.setStart(text, index);
        range.setEnd(text, index + 1);
        return range.getBoundingClientRect();
    }
    function findLine(text) {
        while (text?.firstChild) {
            // 表格首列可能只有居中的短编号，真正贴着上沿的是另一格里的长正文。
            if (text.tagName === 'TABLE' && text.rows?.length) {
                const rows = text.rows;
                text = rows[firstPast(rows.length, top + 5, i => {
                    const box = rows[i].getBoundingClientRect();
                    return box.height ? box.bottom : null;
                }, rows)];
                continue;
            }
            if (text.tagName === 'TR') {
                let nearest = null;
                for (const cell of text.cells) {
                    const result = findLine(cell);
                    if (!result) continue;
                    if (result.y <= 5) return result;
                    if (!nearest || result.y < nearest.y) nearest = result;
                }
                return nearest;
            }
            const children = text.childNodes;
            const index = children.length === 1 ? 0 : firstPast(children.length, top + 5, i => {
                const child = children[i];
                const box = child.nodeType === Node.TEXT_NODE
                    ? child.length && at(child, child.length - 1) : child.getBoundingClientRect?.();
                return box?.height ? box.bottom : null;
            }, children);
            text = children[index];
        }
        if (text?.nodeType !== Node.TEXT_NODE) return null;
        // 静默重载的临时画面不能点选文字。长段通常只移动了一两行，
        // 从上次的字符附近按 32 字探测，缩小范围后仍逐字二分到同一行首。
        const index = firstPast(text.length, top + 5, i => at(text, i).bottom, text.length >= 256 && text, 32);
        if (index === text.length) return null;
        const line = at(text, index);
        return line.height && Math.abs(line.top - top) <= 50 ? { node: range.cloneRange(), y: line.top - top } : null;
    }
    return findLine(node);
}

function rowsOf(block) {
    if (block.tagName === 'TABLE') return block.rows;
    if (block.tagName === 'UL' || block.tagName === 'OL') return block.children;
}

const TEXT_BLOCK_TAGS = new Set(['P', 'DIV', 'ARTICLE', 'SECTION', 'BLOCKQUOTE', 'LI']);
// 仅在当前页面内存中保留阅读行附近的短文本特征，绝不写入本地或云端同步记录。
// 宏展开、正则替换或段落拆并改变字符序号时，借前后文重新找回读者正在看的那一句。
const lineContexts = new WeakMap();

function sliceNearbyText(block, part, index) {
    let before = part.data.slice(Math.max(0, index - 32), index);
    let after = part.data.slice(index, index + 48);
    if (before.length < 32 || after.length < 48) {
        const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
        walker.currentNode = part;
        if (before.length < 32) {
            for (let steps = 0; steps < 6 && before.length < 32; steps++) {
                const prev = walker.previousNode();
                if (!prev) break;
                const need = 32 - before.length;
                before = prev.data.slice(Math.max(0, prev.data.length - need)) + before;
            }
            walker.currentNode = part;
        }
        if (after.length < 48) {
            for (let steps = 0; steps < 6 && after.length < 48; steps++) {
                const next = walker.nextNode();
                if (!next) break;
                after += next.data.slice(0, 48 - after.length);
            }
        }
    }
    return { before, after };
}

function edgeText(block) {
    if (!block || block.tagName === 'TABLE') return null;
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    let head = '';
    for (let steps = 0; steps < 6 && head.length < 48; steps++) {
        const next = walker.nextNode();
        if (!next) break;
        head += next.data.slice(0, 48 - head.length);
    }
    let tail = '';
    let node = block.lastChild;
    while (node && node.nodeType !== Node.TEXT_NODE) node = node.lastChild;
    if (node?.nodeType === Node.TEXT_NODE) {
        tail = node.data.slice(-48);
        if (tail.length < 48) {
            const back = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
            back.currentNode = node;
            for (let steps = 0; steps < 6 && tail.length < 48; steps++) {
                const prev = back.previousNode();
                if (!prev) break;
                const need = 48 - tail.length;
                tail = prev.data.slice(Math.max(0, prev.data.length - need)) + tail;
            }
        }
    }
    head = head.trim();
    tail = tail.trim();
    return head || tail ? { head, tail } : null;
}

function scoreContextMatch(text, pos, before, after) {
    let left = 0;
    while (left < before.length && pos - 1 - left >= 0 && text[pos - 1 - left] === before[before.length - 1 - left]) left++;
    let right = 0;
    while (right < after.length && pos + right < text.length && text[pos + right] === after[right]) right++;
    return left + right;
}

function matchContextInText(text, ctx, oldOffset = 0) {
    if (!text || !ctx) return null;
    const before = ctx.before ?? '';
    const after = ctx.after ?? '';
    if (!before && !after) return null;
    const probes = [];
    if (before.length >= 4 && after.length >= 6) {
        const pre = before.slice(-8);
        probes.push({ needle: pre + after.slice(0, 16), shift: pre.length });
    }
    if (after.length >= 6) {
        probes.push({ needle: after.slice(0, 24), shift: 0 });
        if (after.length > 14) probes.push({ needle: after.slice(0, 12), shift: 0 });
        if (after.length >= 18) probes.push({ needle: after.slice(6, 24), shift: -6 });
    }
    if (before.length >= 6) {
        const tail24 = before.slice(-24);
        probes.push({ needle: tail24, shift: tail24.length });
        if (before.length > 14) {
            const tail12 = before.slice(-12);
            probes.push({ needle: tail12, shift: tail12.length });
        }
    }
    const candidates = new Set();
    for (const { needle, shift } of probes) {
        if (!needle || !needle.trim()) continue;
        let from = 0, hits = 0;
        while (hits < 32) {
            const at = text.indexOf(needle, from);
            if (at < 0) break;
            const pos = at + shift;
            if (pos >= 0 && pos < text.length) candidates.add(pos);
            from = at + Math.max(1, needle.length >> 1);
            hits++;
        }
        if (candidates.size) break;
    }
    if (!candidates.size) return null;
    const minScore = Math.min(10, Math.max(6, Math.floor((before.length + after.length) * 0.35)));
    let bestPos = null, bestScore = minScore - 1, bestDist = Infinity;
    for (const pos of candidates) {
        const score = scoreContextMatch(text, pos, before, after);
        if (score < minScore) continue;
        const dist = Math.abs(pos - oldOffset);
        if (score > bestScore || (score === bestScore && dist < bestDist)) {
            bestPos = pos;
            bestScore = score;
            bestDist = dist;
        }
    }
    return bestPos == null ? null : { offset: bestPos, score: bestScore };
}

// 保留旧版可读的全文 offset。另记所在行的数字摘要和行内偏移，表格或列表前插行时才用。
export function linePosition(block, part, index, line, target = null) {
    const result = target ?? {};
    result.offset = offsetIn(block, part, index);
    result.line = line;
    const rows = rowsOf(block);
    if (rows?.length > 1) {
        const row = part.parentElement.closest(block.tagName === 'TABLE' ? 'tr' : 'li');
        if (row && (row.parentElement === block || row.parentElement?.parentElement === block)) {
            // 行很长时连续翻动通常还在同一个单元格。只保留当前文本节点在
            // 该行中的起点，插行或编辑后与整块索引一起失效，坐标仍然现量。
            const data = measured.has(block) && measure(block);
            let last = data?.lastRow;
            if (last?.row !== row || last.part !== part) {
                last = { row, part, hint: blockHint(row), start: offsetIn(row, part, 0) };
                if (data) data.lastRow = last;
            }
            result.rowHint = last.hint;
            result.rowOffset = last.start + index;
        }
    }
    const nearby = sliceNearbyText(block, part, index);
    if (nearby.before.trim() || nearby.after.trim()) {
        const existing = lineContexts.get(result);
        lineContexts.set(result, existing ? { ...existing, ...nearby } : nearby);
    }
    return result;
}

function lineAnchor(block, top, rect) {
    if (rect.top >= top - 2 || rect.height < 32 || !block.firstChild) return;
    if (block.tagName !== 'TABLE') {
        const x = Math.min(rect.right - 1, rect.left + 4);
        const y = Math.min(rect.bottom - 1, top + 5);
        const caret = document.caretPositionFromPoint?.(x, y) ?? document.caretRangeFromPoint?.(x, y);
        const node = caret?.offsetNode ?? caret?.startContainer;
        if (node?.nodeType === Node.TEXT_NODE && block.contains(node) && node.length) {
            const index = Math.min(node.length - 1, caret.offset ?? caret.startOffset);
            const line = character(top, node, index);
            if (line != null && Math.abs(line) <= 50) return linePosition(block, node, index, line);
        }
    }
    const result = visibleLine(block, top);
    if (result) return linePosition(block, result.node.startContainer, result.node.startOffset, result.y);
}

export function lineDelta(node, block, top) {
    if (!Number.isInteger(block.offset) || !Number.isFinite(block.line)) return null;
    let offset = block.offset;
    const changed = block.hint != null && blockHint(node) !== block.hint;
    const rows = rowsOf(node);
    if (rows?.length && block.rowHint != null && Number.isInteger(block.rowOffset) && changed) {
        const row = uniqueRow(node, rows, block.rowHint);
        if (row) {
            node = row;
            offset = block.rowOffset;
        }
    } else if (changed) {
        const ctx = lineContexts.get(block);
        const matched = ctx && matchContextInText(node.textContent ?? '', ctx, offset);
        if (matched) offset = matched.offset;
    }
    const found = partAt(node, offset);
    if (!found) return null;
    const y = character(top, found.part, offset - found.start);
    return y == null ? null : y - block.line;
}

function uniqueRow(node, rows, hint) {
    // 只在正文真的改变时才查行。找一个摘要就够了，不为沿途每张表创建整张行索引。
    const data = measured.has(node) && measure(node);
    if (data?.lookup?.hint === hint) return data.lookup.found;
    let found;
    for (let i = 0; i < rows.length; i++) {
        if (blockHint(rows[i]) !== hint) continue;
        if (found) {
            found = null; // 与从未出现过的 undefined 区分，重复行不能改去匹配另一张表。
            break;
        }
        found = rows[i];
    }
    if (data) data.lookup = { hint, found };
    return found;
}

// 记段落内容的数字摘要。编辑或表格回填在上面插入段落后，旧序号可能已指向另一个段落。
export function blockHint(node, nearby = false) {
    let data = (nearby || measured.has(node)) && measure(node);
    if (data?.hint != null) return data.hint;
    const text = node.textContent ?? '';
    // 长段以加粗、链接等行内标签开头时，首个子节点看不出全文长度。
    // 只在眼前及相邻两段复用这次读取，不为定位途中扫过的每一段建观察器。
    if (!data && nearby && text.length >= 512) data = measure(node, true);
    const hint = fingerprint(text);
    if (data) data.hint = hint;
    return hint;
}
// 短段两侧都可能是几千行的大表，翻动时无需重读邻表。
function measureAround(blocks, index) {
    measure(blocks[index]);
    measure(blocks[index - 1]);
    measure(blocks[index + 1]);
}

export function blockKey(blocks, index) {
    return {
        hint: blockHint(blocks[index], true),
        ...(blocks[index - 1] && { prev: blockHint(blocks[index - 1], true) }),
        ...(blocks[index + 1] && { next: blockHint(blocks[index + 1], true) }),
    };
}

export function resolveBlock(blocks, block) {
    if (!blocks || !block) return null;
    const original = blocks[block.index];
    if (block.hint == null) return original;
    if (original) measureAround(blocks, block.index);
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
    // 前面增删段落、表内又增删了行，原块的序号和摘要会同时失效。
    // 先查完完全吻合的块，只有找不到时才用行摘要；两处都能对上时不跨块猜测。
    if (score < 0 && block.rowHint != null) {
        let candidate;
        const end = Math.min(block.index + limit, blocks.length - 1);
        for (let i = Math.max(0, block.index - limit); i <= end; i++) {
            const node = blocks[i];
            if (node.tagName !== block.tag) continue;
            const rows = rowsOf(node);
            if (!rows?.length) continue;
            const row = uniqueRow(node, rows, block.rowHint);
            if (row === undefined) continue;
            if (candidate || !row) return original;
            candidate = node;
        }
        if (candidate) best = candidate;
    }
    // 普通正文段发生增删、拆分、合并或微改标点时，按内存前后文特征重新定位原句所在块。
    if (score < 0 && best === original) {
        const ctx = lineContexts.get(block);
        if (ctx) {
            const searchLimit = Math.min(48, limit);
            const start = Math.max(0, block.index - searchLimit);
            const end = Math.min(blocks.length - 1, block.index + searchLimit);
            const allowCrossTag = TEXT_BLOCK_TAGS.has(block.tag);
            let bestNode = null, bestRank = 0, bestDist = Infinity;
            for (let i = start; i <= end; i++) {
                const node = blocks[i];
                const sameTag = node.tagName === block.tag;
                if (!sameTag && !(allowCrossTag && TEXT_BLOCK_TAGS.has(node.tagName))) continue;
                const text = node.textContent ?? '';
                if (!text.trim()) continue;
                let rank = 0;
                const hit = matchContextInText(text, ctx, block.offset ?? 0);
                if (hit) {
                    rank = hit.score * 4;
                } else {
                    const head = ctx.head?.length >= 10 ? ctx.head.slice(0, 24) : '';
                    const tail = ctx.tail?.length >= 10 ? ctx.tail.slice(-24) : '';
                    if (head && text.includes(head)) rank += head.length * 2;
                    if (tail && text.includes(tail)) rank += tail.length * 2;
                }
                if (!rank) continue;
                if (sameTag) rank += 8;
                if (block.prev != null && blocks[i - 1] && blockHint(blocks[i - 1]) === block.prev) rank += 16;
                if (block.next != null && blocks[i + 1] && blockHint(blocks[i + 1]) === block.next) rank += 16;
                const dist = Math.abs(i - block.index);
                if (rank > bestRank || (rank === bestRank && dist < bestDist)) {
                    bestNode = node;
                    bestRank = rank;
                    bestDist = dist;
                }
            }
            if (bestNode) best = bestNode;
        }
    }
    // 旧序号可能早已偏离表格。后续布局校正直接复用实际目标的摘要和行。
    if (best !== original) measure(best);
    return best;
}

export function attachBlockContext(block, node) {
    if (!block || !node) return block;
    const edge = edgeText(node);
    if (!edge) return block;
    const existing = lineContexts.get(block);
    lineContexts.set(block, existing ? { ...edge, ...existing } : edge);
    return block;
}

export function capture(chat) {
    const top = origin(chat);
    const message = messageCrossing(chat, top + 1) ?? latest(chat);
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
                const anchored = lineAnchor(node, top, rect);
                const block = { index, tag: node.tagName, y, ...blockKey(blocks, index), ...anchored };
                const ctx = anchored && lineContexts.get(anchored);
                if (ctx) lineContexts.set(block, ctx);
                attachBlockContext(block, node);
                spot.block = block;
            }
        }
    }
    return spot;
}

// 末页变短时，浏览器会把 scrollTop 截到新底部。只在正文后补足读到的这一行，
// 不往聊天里插节点，也不让已失效的图片继续占着原来的尺寸。
export function createTail(chat) {
    let size = 0, spacing = '';
    function set(value) {
        if (value === size) return;
        if (!size || !value) chat.toggleAttribute('data-stcr-tail', Boolean(value));
        size = value;
        if (size) chat.style.setProperty('--st-cr-tail', size + 'px');
        else {
            spacing = '';
            chat.style.removeProperty('--st-cr-tail');
            chat.style.removeProperty('--st-cr-tail-gap');
        }
        return true;
    }

    // 主题的纵向间距也会加在 ::after 前面。只差几像素时，不抵消这段
    // 间距就会反复补空、收回。row-gap 的百分比按内容高度，margin 却按宽度。
    function matchGap(height) {
        const css = getComputedStyle(chat);
        let gap = css.rowGap;
        if (gap === 'normal' || gap === '0px') gap = '';
        if (gap.includes('%')) {
            const inner = height - parseFloat(css.paddingTop) - parseFloat(css.paddingBottom);
            gap = gap.replace(/([\d.]+)%/g, (_, amount) => inner * amount / 100 + 'px');
        }
        if (spacing === gap) return false;
        spacing = gap;
        chat.style.setProperty('--st-cr-tail-gap', gap);
        return true;
    }

    function fit(wanted, end, block, mark, line) {
        if (!size && wanted <= end + 1) return end;
        const contentKept = mark.hint === blockHint(block)
            || (line != null && (mark.rowHint != null || lineContexts.has(mark)));
        if (wanted <= 1 || !block || !contentKept
            || (line == null && block.getBoundingClientRect().height + mark.y <= 0)) {
            set(0);
            return Math.max(0, chat.scrollHeight - chat.clientHeight);
        }
        const height = chat.clientHeight;
        const target = Math.round(wanted);
        if (matchGap(height) && size) end = chat.scrollHeight - height;
        // 内容不足一屏时，scrollHeight 被抬到了 clientHeight。临时补一屏再量，
        // 得到真实末尾（含主题的间距），不会在短聊天里多留整屏空白。
        if (!end) {
            set(height);
            end = chat.scrollHeight - height;
        }
        const natural = end - size;
        set(Math.min(height, Math.max(0, target - natural)));
        return Math.max(0, natural + size);
    }

    function trim() {
        if (!size) return;
        if (chat.scrollTop <= 1) return set(0);
        const remaining = chat.scrollHeight - chat.clientHeight - chat.scrollTop;
        if (remaining >= 1) return set(Math.max(0, size - Math.round(remaining)));
    }
    return { fit, trim, clear: () => set(0) };
}

function destination(chat, spot, tail, step = 0, known) {
    const end = Math.max(0, chat.scrollHeight - chat.clientHeight);
    let target = end;
    if (!spot.end) {
        const message = known?.parentElement === chat && known.classList.contains('mes')
            && known.getAttribute('mesid') === String(spot.id) ? known : messageAt(chat, spot.id);
        if (!message?.getClientRects().length) {
            tail?.clear();
            return null;
        }
        const block = spot.block && resolveBlock(message.querySelector('.mes_text')?.children, spot.block);
        const compatibleTag = block && (block.tagName === spot.block.tag
            || (TEXT_BLOCK_TAGS.has(block.tagName) && TEXT_BLOCK_TAGS.has(spot.block.tag)));
        const useBlock = compatibleTag && block.getClientRects().length;
        const node = useBlock ? block : message;
        let offset = useBlock ? spot.block.y : spot.y;
        if (useBlock && spot.block.hint != null && offset > 0 && block.previousElementSibling) {
            const gap = block.getBoundingClientRect().top - block.previousElementSibling.getBoundingClientRect().bottom;
            offset = Math.min(offset, Math.max(0, gap));
        }
        const top = origin(chat);
        const line = useBlock ? lineDelta(node, spot.block, top) : null;
        const delta = line ?? (node.getBoundingClientRect().top - top - offset);
        // 同帧收起表格并滚动时，一次算出最终位置，避免先回旧行再翻一遍。
        const wanted = Math.max(0, chat.scrollTop + delta + step);
        const limit = tail ? tail.fit(wanted, end, useBlock && block, spot.block, line) : end;
        target = Math.min(wanted, limit);
    }
    return Math.abs(target - chat.scrollTop) > 1 ? target : null;
}

export function canMove(chat, spot, known) {
    return destination(chat, spot, null, 0, known) != null;
}

export function scrollToSpot(chat, spot, smooth = false, tail, step) {
    const target = destination(chat, spot, tail, step);
    if (target == null) return false;
    const animate = smooth && !matchMedia('(prefers-reduced-motion: reduce)').matches;
    chat.scrollTo({ top: target, behavior: animate ? 'smooth' : 'instant' });
    return true;
}

// “轮”从用户消息算起，只在已经显示的范围内导航，不自动展开几百条历史。
export function nearbyTurns(chat, gap) {
    const line = origin(chat) + gap;
    const user = row => row.classList.contains('mes') && row.getAttribute('is_user') === 'true';
    function find(rows, filtered) {
        let lo = 0, hi = rows.length, next = hi;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            let i = mid;
            while (!filtered && i < hi && !user(rows[i])) {
                if (++i - mid >= 32) return;
            }
            if (i < hi && rows[i].getBoundingClientRect().top < line - 2) lo = i + 1;
            else {
                if (i < hi) next = i;
                hi = mid;
            }
        }
        if (next < rows.length && rows[next].getBoundingClientRect().top <= line + 2) {
            const start = ++next;
            while (!filtered && next < rows.length && !user(rows[next])) {
                if (++next - start >= 32) return;
            }
        }
        return { previous: startOf(rows[lo - 1], gap), next: startOf(rows[next], gap) };
    }
    // 群聊可能连续几千条都是角色发言。遇到这种长空档才请浏览器一次筛出用户楼层，
    // 不在每帧逐条读属性，也不必长期监听整段聊天的属性变化。
    return find(chat.children, false) ?? find(chat.querySelectorAll(':scope > .mes[is_user="true"]'), true);
}
