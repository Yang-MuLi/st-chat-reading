import { canMove, capture, conversation, createTail, identify, latest, matchSpot, messageAt, nearbyTurns, renameKeys, renamePairs, scrollToSpot, startOf, variantKey, versionOf } from './anchors.js';
import { canCatchUp, canResume, exactMatch, metadataStamp } from './handoff.js';
import { observeNavigation } from './navigation.js';

const context = () => SillyTavern.getContext();
const OPEN_MS = 1600;
const MOVE_MS = 300;
const WHEEL_TAIL_MS = 160;
const WHEEL_STALE_END_MS = 80;
const SCROLL_KEYS = new Set(['PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'Home', 'End', ' ']);
const HISTORY_BATCH = 64;
const HISTORY_MIN_BATCH = 6;
const HISTORY_BATCH_CHARS = 24000;
const HISTORY_HEAVY_COST = 3000;
const HISTORY_HEAVY_RE = /<details\b|```|<iframe\b|<script\b|<style\b|<think/i;
const ENTRY_MS = 650;
const HISTORY_LIMIT_MS = 3500;
const now = () => performance.now();
const selected = chat => {
    const selection = document.getSelection();
    return selection && !selection.isCollapsed && (chat.contains(selection.anchorNode) || chat.contains(selection.focusNode));
};

// CHAT_CHANGED 会等历史展开完才释放酒馆的重载锁。隐藏的标签页可能一直收不到下一帧。
function nextPaint(signal) {
    if (signal.aborted || document.hidden) return;
    return new Promise(resolve => {
        const timer = setTimeout(done, 100);
        const frame = requestAnimationFrame(done);
        document.addEventListener('visibilitychange', done);
        signal.addEventListener('abort', done, { once: true });
        function done() {
            clearTimeout(timer);
            cancelAnimationFrame(frame);
            document.removeEventListener('visibilitychange', done);
            signal.removeEventListener('abort', done);
            resolve();
        }
    });
}

// 酒馆的 scrollChatToBottom 会在绘制前的最后一帧给 #chat.scrollTop 写入整个
// scrollHeight。等 scroll 事件再纠正就已经闪过一帧。只拦这个越过最大滚动值
// 的赋值，保留原生触控、键盘和 scrollTo。已有其他扩展接管时不覆盖它。
function guardBottom(chat, signal, hold, written) {
    if (Object.hasOwn(chat, 'scrollTop') || !Object.isExtensible(chat)) return;
    const native = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
    if (!native?.set || !native.get) return;
    function set(value) {
        if (this === chat && value > 0 && value >= chat.scrollHeight && hold()) return;
        if (this === chat) written();
        native.set.call(this, value);
    }
    Object.defineProperty(chat, 'scrollTop', { configurable: true, get: native.get, set });
    signal.addEventListener('abort', () => {
        if (Object.getOwnPropertyDescriptor(chat, 'scrollTop')?.set === set) delete chat.scrollTop;
    }, { once: true });
}

/** 阅读锚点只由真实移动、主动导航和接手另一台设备的进度改变。 */
export function createReader(chat, settings, signal, onManual, onUpdate, sync, quiet) {
    let key = null;
    let spot = null;
    let origin = null;
    let originItem = null;
    let anchorItem = null;
    let anchorCount = 0;
    let frame, glideFrame, wheelFrame, scriptWriteFrame, idle, focusTimer, wheel, touch, touching, drag, smooth;
    let internalWrite = false;
    let gestureUntil = 0;
    let keyMove = null;
    let shortcutUntil = 0;
    let openUntil = 0;
    let lastTop = chat.scrollTop;
    let appliedTop;
    let revision = 0;
    let manual = false;
    let openedCount = 0;
    let openedAt = -Infinity;
    let remoteAt = 0;
    let handoff = null;
    let entry = null;
    let unloaded = null;
    let baseline = null;
    let integrity = null;
    let renaming = null;
    let composing = false;
    let hadFocus = document.hasFocus();

    const listen = (node, event, handler, capture = false) =>
        node?.addEventListener(event, handler, { signal, capture, passive: true });
    const active = c => !signal.aborted && key && conversation(c ?? context()) === key;
    const live = c => !document.hidden && !quiet.active() && active(c) && chat.clientHeight && latest(chat);
    const atEnd = () => chat.scrollHeight - chat.clientHeight - chat.scrollTop <= 1;
    // 滚轮与画面位移可以分批送达。只等同方向、尚未走完的那一段，不把
    // 主线程忙过 300 毫秒当成松手，也不让一次旧手势放行之后的脚本跳转。
    const pendingWheel = diff => wheel?.remaining && (diff === 0
        || (diff * wheel.remaining > 0 && Math.abs(diff) <= Math.abs(wheel.remaining) + 3));
    const moving = () => touching || drag || smooth || glideFrame != null || now() <= gestureUntil
        || (wheel && waitingForWheel(chat.scrollTop));
    const retained = () => settings.steady || now() < openUntil;
    const tail = createTail(chat);
    const navigation = observeNavigation(chat, signal, () => {
        if (!live()) return;
        interrupt();
        lastTop = chat.scrollTop;
        rememberMovement();
        onUpdate();
    }, () => settings.steady && spot && !moving() && live(), kind => {
        // 同源卡片内发生真实滚轮或触屏滚动时，给外层链式滚动放行手势窗口，
        // 避免卡片滑出屏幕后被误拦导致连续拽回（滚动拖拽）。
        if (kind === 'wheel') {
            wheel = null;
            intent(null, lastTop);
            gestureUntil = now() + 450;
            endSoon();
        } else if (kind === 'touch') {
            wheel = null;
            intent();
            gestureUntil = now() + MOVE_MS;
            endSoon();
        }
    });
    let sizes, avatarHeight, layoutPending = false;
    const observed = new Set();
    // 后台不跟着每个流式片段或图片重算正文。保留一次待核对标记。
    function deferLayout() {
        if (!document.hidden) return false;
        layoutPending = true;
        return true;
    }

    function resized() {
        if (deferLayout()) return;
        layoutPending = false;
        // ResizeObserver 在布局之后、绘制之前运行。图片、折叠、键盘和流式更新都走同一条路径。
        if (quiet.active()) quiet.realign?.();
        else restore(true);
        navigation.layout();
        onUpdate();
    }

    function observeLayout() {
        // 酒馆的输入栏也会按窗口高度差调一次 scrollTop。让我们的观察器排在它之后。
        sizes?.disconnect();
        observed.clear();
        sizes = new ResizeObserver(resized);
        sizes.observe(chat);
        observeMessages();
    }

    function observeMessage(node, attached) {
        if (attached && node.classList?.contains('mes')) {
            if (observed.has(node)) return;
            // 酒馆移动上下文分界线时只改变消息的上边框，正文尺寸不会变。
            sizes.observe(node, { box: 'border-box' });
            observed.add(node);
        } else if (observed.delete(node)) {
            sizes.unobserve(node);
        }
    }

    function observeMessages(records) {
        // 整页卸下后只剩临时画面，逐条解除几百个观察没有必要。
        if (observed.size && (chat.childElementCount === 0
            || (chat.childElementCount === 1 && chat.firstElementChild?.hasAttribute('data-stcr-quiet')))) {
            sizes.disconnect();
            observed.clear();
            sizes.observe(chat);
            return;
        }
        // 同一批里可能先删再插、移动或临时加一条。按回调时的位置判断，
        // 不为单条变化重扫前面已展开的全部历史。
        if (records?.length && records.every(record => record.addedNodes && record.removedNodes)) {
            for (const { addedNodes, removedNodes } of records) {
                for (const node of removedNodes) observeMessage(node, node.parentElement === chat);
                for (const node of addedNodes) observeMessage(node, node.parentElement === chat);
            }
            return;
        }
        // 初次装载、重建观察器或没有增删明细时核对整份列表。
        for (const node of observed) if (node.parentElement !== chat) observeMessage(node, false);
        for (const node of chat.children) observeMessage(node, true);
    }

    function setSpot(target, list = target && context().chat) {
        if (!target?.block) tail.clear();
        spot = target;
        quiet.track?.(target);
        anchorItem = target && list?.[target.id];
        anchorCount = list?.length ?? 0;
    }

    function setOrigin(target, list = target && context().chat) {
        origin = target && identify(target, list);
        originItem = origin && list[origin.id];
    }

    function move(target, animate = false, space) {
        const changed = scrollToSpot(chat, target, animate, space);
        if (!animate) {
            lastTop = chat.scrollTop;
            if (changed) appliedTop = lastTop;
        }
        return changed;
    }

    // 删掉前面的楼层后，原末条的编号会越过数组末尾。必须先按消息对象找回它，
    // 否则按眼前尚未校正的画面重新取位置，恰好会把删掉的高度算成读者翻过的距离。
    function relink(list) {
        if (origin && originItem && list[origin.id] !== originItem) {
            const id = list.indexOf(originItem);
            setOrigin(id < 0 ? null : { ...origin, id }, list);
        }
        if (!spot || !anchorItem || list[spot.id] === anchorItem) return;
        const index = list.indexOf(anchorItem);
        if (index !== -1) setSpot({ ...spot, id: index }, list);
    }

    function restore(reflow = false) {
        if (!spot || !retained() || document.hidden || quiet.active()) return;
        if (moving()) {
            // 读者仍在滑动时，只有明确的布局变化能触发校正。尚未交付的真实
            // 位移优先，唯独新底部比上一帧更靠上，说明是浏览器强制截短了位置。
            if (!reflow || !settings.steady || smooth || glideFrame != null || now() < shortcutUntil) return;
            const top = chat.scrollTop;
            if (top !== lastTop && !(top < lastTop && atEnd())) return;
        }
        const c = context();
        if (!live(c)) return;
        relink(c.chat);
        move(spot, false, settings.steady ? tail : null);
        return true;
    }

    function schedule() {
        if (signal.aborted || !spot || deferLayout() || frame != null) return;
        frame = requestAnimationFrame(() => {
            frame = null;
            const avatars = avatarHeight != null;
            avatarHeight = null;
            restore(avatars);
        });
    }

    function mediaReady(event) {
        if (!spot || !retained() || deferLayout() || quiet.active()) return;
        // 只合并酒馆头像的重复加载。上文的正文图片、折叠块即使同帧出现，
        // 也得在下一格滚轮之前校正，不能把它们改变的高度记成阅读进度。
        const image = event.target;
        const avatar = event.type === 'load' && image.tagName === 'IMG'
            && image.matches('.mes > .mesAvatarWrapper > .avatar > img') && image.closest('.mes').parentElement === chat;
        const height = avatar ? chat.scrollHeight : null;
        // 上文和下文等量伸缩时，页面总高可以不变。仍要核对实际读到的行，
        // 靠近底部时还需要重新算留白，交给完整的校正流程。
        if (avatar && avatarHeight === height && lastTop === chat.scrollTop
            && height - chat.clientHeight - lastTop > 1 && !canMove(chat, spot)) return;
        avatarHeight = height;
        restore(true);
        schedule();
    }

    function cancelGlide() {
        if (glideFrame != null) cancelAnimationFrame(glideFrame);
        glideFrame = null;
    }

    // 撤掉旧画面后，宿主和其他扩展仍可能占着主线程。首帧之前浏览器
    // 还没机会交付滑动，不能按已经静止处理。只等原生位移，绝不补滚。
    function awaitGlide() {
        let until;
        function check() {
            const time = now();
            until ??= time + 100;
            if (!live() || time >= until) {
                glideFrame = null;
                restore();
                return;
            }
            glideFrame = requestAnimationFrame(check);
        }
        glideFrame = requestAnimationFrame(check);
    }

    function cancelWheelFrame() {
        if (wheelFrame != null) cancelAnimationFrame(wheelFrame);
        wheelFrame = null;
    }

    function releaseWheel() {
        cancelWheelFrame();
        clearTimeout(idle);
        wheel = null;
        gestureUntil = 0;
    }

    function cancelPendingInput() {
        // 空闲计时器已经触发时，取消下一帧也必须收回这格的余量。
        // 切出窗口前已滚动、但 scroll 还在排队的那一格仍可正常交付。
        if (wheelFrame != null || (wheel && chat.scrollTop === lastTop)) releaseWheel();
        keyMove = null;
        cancelGlide();
    }

    function releaseTouch() {
        // 原来的触摸目标可能已被酒馆从文档移除，结束事件不一定能再冒泡到 window。
        touch?.target?.removeEventListener('touchmove', onTouchMove, true);
        for (const type of ['touchend', 'touchcancel']) touch?.target?.removeEventListener(type, onTouchEnd, true);
        touch = null;
        touching = false;
    }

    function onTouchMove(event) {
        if (!touch || event.touches.length !== 1) return;
        const finger = event.touches[0];
        const dy = Math.abs(finger.clientY - touch.clientY);
        if (!touching && (dy < 3 || dy < Math.abs(finger.clientX - touch.clientX))) return;
        if (!touching) intent();
        touching = true;
    }

    function onTouchEnd(event) {
        const scrolling = touching;
        releaseTouch();
        if (!scrolling) {
            if (event.type === 'touchcancel') cancelPendingInput();
            return;
        }
        // 安卓浏览器在原生滚动接管已开始的纵向滑动时常派发 touchcancel 而非 touchend。
        // 保留惯性窗口，避免把紧随其后的原生滚动误判并拽回原位。
        gestureUntil = now() + MOVE_MS;
        endSoon();
    }

    function interrupt(keepTouch = false) {
        cancelPendingInput();
        renaming?.finish(false);
        finishEntry();
        unloaded = null;
        navigation.reset();
        revision++;
        gestureUntil = openUntil = shortcutUntil = 0;
        smooth = touching = drag = false;
        if (!keepTouch) releaseTouch();
        wheel = appliedTop = null;
        clearTimeout(idle);
        clearTimeout(focusTimer);
        if (scriptWriteFrame != null) cancelAnimationFrame(scriptWriteFrame);
        scriptWriteFrame = null;
        if (frame != null) cancelAnimationFrame(frame);
        frame = null;
        avatarHeight = null;
    }

    function reset() {
        interrupt();
        manual = false;
        setOrigin(null);
        setSpot(live() ? capture(chat) : null);
        onUpdate();
    }

    // 只记录实际读到的行。即使滚到最底，位置也不绑定到将来尚未追加的消息。
    function bookmark(firstView = false, c = context()) {
        if (!settings.remember || !spot || !active(c) || !anchorItem) return;
        if (c.chat[spot.id] !== anchorItem) return;
        const current = identify(spot, c.chat);
        if (!current) return;
        current.count = firstView ? openedCount : c.chat.length;
        const variant = !firstView && spot.id === c.chat.length - 1 && !anchorItem.is_user
            ? variantKey(key, anchorItem, current) : null;
        remoteAt = sync.write(key, current, firstView, variant) ?? sync.local(key)?.time ?? remoteAt;
    }

    function rememberMovement(known = null, c = context()) {
        if (smooth && navigation.jumping()) {
            if (!navigation.arrived()) return;
            if (!origin) setOrigin(spot, c.chat);
        }
        // 末尾空白在正文之后，先量这一帧的文字，再收回已经翻过的空白，
        // 避免在同一次滚动里刚改完样式就强制重新排版。
        const at = known || capture(chat);
        if (!known && tail.trim()) navigation.layout();
        if (!at) return;
        setSpot(at, c.chat);
        manual = true;
        revision++;
        onManual();
        bookmark(false, c);
    }

    // 只给已确定的目标留出排版时间，不能延长接收远端进度的窗口。
    function allowHistoryBatch() {
        if (entry) entry.renderUntil = Math.min(entry.limit, now() + ENTRY_MS);
    }

    // 轻量对话保持 64 条满批高速展开；含长文、折叠块或前端卡片的重消息自动拆小批，
    // 防止单次同步渲染阻塞主线程，同时让用户在展开中途可以立刻滑动打断。
    function historyBatchSize(list, first, targetId) {
        const remaining = first - targetId;
        if (remaining <= HISTORY_MIN_BATCH) return remaining;
        const cap = Math.min(remaining, HISTORY_BATCH);
        let count = 0;
        let cost = 0;
        for (let id = first - 1; id >= first - cap; id--) {
            const mes = typeof list?.[id]?.mes === 'string' ? list[id].mes : '';
            const weight = mes.length + (HISTORY_HEAVY_RE.test(mes) ? HISTORY_HEAVY_COST : 0);
            if (count >= HISTORY_MIN_BATCH && cost + weight > HISTORY_BATCH_CHARS) break;
            cost += weight;
            count++;
        }
        return count || HISTORY_MIN_BATCH;
    }

    // 酒馆只渲染末尾一段历史。按需分批展开至真正阅读的消息。
    async function expandHistory(target, current) {
        if (!messageAt(chat, target.id) && chat.querySelector('#show_more_messages')) {
            try {
                const { showMoreMessages } = await import('/script.js');
                while (current() && !document.hidden && !messageAt(chat, target.id)) {
                    const first = Number(chat.querySelector(':scope > .mes[mesid]')?.getAttribute('mesid'));
                    if (!Number.isInteger(first) || first <= target.id || !showMoreMessages) break;
                    await showMoreMessages(historyBatchSize(context().chat, first, target.id));
                    const next = Number(chat.querySelector(':scope > .mes[mesid]')?.getAttribute('mesid'));
                    if (next >= first) break;
                    if (next > target.id && current()) {
                        // 位置已经确定，酒馆还在分批渲染旧消息。只有真正补完一批并向前
                        // 推进才续等，卡住的通知、迟到的网络请求和前台阅读都不能续期。
                        allowHistoryBatch();
                        await nextPaint(signal);
                    }
                }
            } catch {
                if (active()) console.warn('[st-chat-reading] Could not expand message history');
            }
        }
    }

    // 等待重载时可以继续往回翻。每批历史补完后再检查，别把新读到的消息截在列表外。
    function prepareHistory() {
        if (!spot || !anchorItem || !active() || !quiet.active() || !chat.querySelector('#show_more_messages')) return;
        const list = context().chat;
        const target = matchSpot(identify(spot, list, anchorItem), list, anchorItem, anchorCount);
        if (!target) return;
        const first = () => Math.max(0, target.id - (quiet.earlier?.() ?? 0));
        const id = first();
        if (messageAt(chat, id)) return;
        const last = latest(chat);
        const same = () => active() && latest(chat) === last;
        const current = () => same() && !document.hidden && quiet.active();
        async function prepare(index) {
            while (current() && !messageAt(chat, index)) {
                await expandHistory({ id: index }, current);
                if (!current() || !messageAt(chat, index)) break;
                index = first();
            }
            return same();
        }
        return prepare(id);
    }

    async function reveal(target, ticket, time = 0, allowed = () => true) {
        const current = () => ticket === revision && active() && allowed();
        if (!target || !current()) return;
        if (!messageAt(chat, target.id)) {
            // 接近截止时才收到有效位置，也给第一批完整的渲染时间。
            allowHistoryBatch();
            await expandHistory(target, current);
        }
        if (!current() || !messageAt(chat, target.id)) return;
        if (time) remoteAt = time;
        setSpot(target);
        manual = true;
        openUntil = now() + OPEN_MS;
        restore();
        schedule();
        // 已确认的历史刚补齐时，较慢的网络读取可能仍在路上。过了接手窗口
        // 就展示本机位置，不要继续等网络，也不能让它稍后盖过这一屏。
        if (entry) {
            entry.renderUntil = 0;
            if (now() >= entry.deadline) finishEntry();
        }
        onUpdate();
    }

    function lastVersion(c = context()) {
        const item = c.chat.at(-1);
        // 删到只剩一个版本时，通用进度可能还属于已经删掉的那个。
        return item && !item.is_user && item.swipes?.length ? versionOf(key, item) : null;
    }

    const localVersion = variant => variant && sync.local(variant.key, variant.legacy);
    const readVersion = (variant, batch) => variant ? sync.read(variant.key, variant.legacy, batch) : null;

    function chooseRecord(record, alternate, list = context().chat) {
        if (record && matchSpot(record.spot, list)) return record;
        // 切回旧版后没有再次滚动时，通用进度仍指向另一个版本，不能丢掉这一版自己的记录。
        if (alternate && (!record || record.spot.id === list.length - 1 || record.spot.id === record.spot.count - 1)) return alternate;
        return null;
    }

    async function resumeFromServer(version = null, returning = false, opening = null) {
        if (!settings.remember || !settings.sync || !active() || quiet.active() || document.hidden) return false;
        if (returning && (composing || !canResume(context()))) return false;
        const ticket = revision;
        const other = !version && lastVersion();
        // 聊天和备选共用本次读取。下一次切回即使紧挨着这次，也要拿到自己的新进度。
        const batch = { opening: !returning && !version };
        const records = await Promise.all([version ? readVersion(version, batch) : sync.read(key, null, batch), readVersion(other, batch)]);
        if (ticket !== revision || (opening && (opening !== entry || now() > opening.deadline))) return false;
        if (returning && (composing || !canResume(context()))) return false;
        if (sync.isFuture(remoteAt)) remoteAt = 0;
        const count = records[0]?.spot.count ?? (records[0]?.spot.id + 1);
        if (returning && settings.silent && records[0]?.time > remoteAt && count > context().chat.length) {
            const current = () => ticket === revision && active() && settings.silent && settings.remember
                && settings.sync && !document.hidden && !moving() && !selected(chat) && !quiet.active();
            if (await canCatchUp(records[0].spot, signal, current, baseline) && current()) {
                handoff = { key, ticket, record: records[0], integrity: context().chatMetadata?.integrity };
                try {
                    await context().reloadCurrentChat();
                } catch {
                    if (!signal.aborted) console.warn('[st-chat-reading] Chat handoff interrupted');
                } finally {
                    handoff = null;
                }
                return true;
            }
            return false;
        }
        const record = chooseRecord(...records);
        if (ticket !== revision || !record || !active() || !settings.remember || !settings.sync || document.hidden) return false;
        if (moving() || selected(chat) || quiet.active() || !latest(chat)) return false;
        if (record.time <= remoteAt) return false;
        const target = matchSpot(record.spot, context().chat);
        if (!target || (version && (version.id !== target.id || version.key !== versionOf(key, context().chat[target.id]).key))) return false;
        // 较老的本地位置可能还在分批展开历史，不能让它迟到一步覆盖新位置。
        // 老历史要分批取回。等第二批时也可能已经开始阅读、打开编辑器或切去后台。
        await reveal(target, ++revision, record.time, () => (!opening || opening === entry)
            && settings.remember && settings.sync && !document.hidden && !moving() && !selected(chat)
            && !quiet.active() && (!returning || (!composing && canResume(context()))));
        return true;
    }

    function finishEntry(token = entry) {
        if (!token || token !== entry) return;
        clearTimeout(token.timer);
        entry = null;
        chat.classList.remove('st-cr-entering');
        onUpdate();
    }

    // 只在新聊天尚未呈现时短暂等待进度。超时后按本机位置读，慢响应留给下次接手。
    // 同一聊天的刷新始终保留旧画面，不走这条路径。
    async function enter(first, history, returning = false, rename = null, deferred = null) {
        const resolve = async token => {
            try {
                if (rename) {
                    const confirmed = await rename.ready;
                    if (rename.ticket !== revision || !active() || document.hidden || (token && token !== entry)) return;
                    if (confirmed) {
                        await reveal(rename.spot, rename.ticket, rename.time);
                        return;
                    }
                }
                const handled = await resumeFromServer(null, returning, token);
                // 跨设备同步开启时，只有确认服务端没有更新进度后才展开本机未渲染的历史，
                // 避免旧缓存抢跑调用 showMoreMessages 击穿 chat_truncation 并挤超时服务端同步。
                if (!handled && deferred && deferred.ticket === revision && active() && !document.hidden
                    && !moving() && !selected(chat) && !quiet.active() && (!token || token === entry)) {
                    await localHistory(deferred.target);
                }
            } finally {
                if (deferred && unloaded === deferred && !deferred.hidden) unloaded = null;
            }
        };
        if (!first || !settings.silent || !settings.steady || document.hidden
            || !(history || deferred || rename || (settings.remember && settings.sync))) return resolve(null);
        const start = now();
        const token = entry = { deadline: start + ENTRY_MS, limit: start + HISTORY_LIMIT_MS, renderUntil: 0 };
        chat.classList.add('st-cr-entering');
        function expire() {
            if (token !== entry) return;
            const remaining = token.renderUntil - now();
            if (remaining > 0) {
                token.timer = setTimeout(expire, Math.ceil(remaining));
                return;
            }
            // 让已经显示的第一屏保持稳定。之后才补齐的历史留到下一次接手。
            revision++;
            if (!manual) remoteAt = 0;
            finishEntry(token);
        }
        token.timer = setTimeout(expire, ENTRY_MS);
        try {
            await Promise.all([history, resolve(token)]);
        } finally {
            finishEntry(token);
        }
    }

    // 后台没有动画帧，先放行酒馆的重载锁。未展开的目标只在当前页面暂存，
    // 无需开启跨设备同步。切换会话或有新手势时，过期的目标不再接管视野。
    function localHistory(target) {
        const job = unloaded = { target, ticket: revision, hidden: document.hidden };
        if (job.hidden) return null;
        return reveal(target, job.ticket).finally(() => {
            if (unloaded === job && !job.hidden) unloaded = null;
        });
    }

    // 酒馆先发 CHAT_CHANGED，装好正文才发 CHAT_RENAMED。两份聊天即使有相同的
    // 校验标识也可能是从同一个分支复制而来，必须等到宿主确认新旧文件名才交接。
    function waitForRename(candidate) {
        const job = renaming = { ...candidate, ticket: revision };
        job.ready = new Promise(resolve => {
            const timer = setTimeout(() => job.finish(false), ENTRY_MS / 2);
            job.finish = confirmed => {
                clearTimeout(timer);
                if (renaming === job) renaming = null;
                resolve(confirmed);
            };
        });
        return job;
    }

    function renamed(event) {
        const names = renameKeys(event);
        if (!names || signal.aborted) return;
        if (renaming?.from === names.from && renaming.to === names.to && active()) renaming.finish(true);
        if (!settings.remember) return;
        // 酒馆切聊天时会原地清空 chat，等待服务器响应期间不能再读取同一个数组。
        const list = names.to === key && active() ? context().chat.slice() : null;
        void sync.copy(renamePairs(names, list)).then(() => sync.flush()).catch(() => {
            if (!signal.aborted) console.warn('[st-chat-reading] Could not copy renamed positions');
        });
    }

    // 等卡片期间 reloadCurrentChat 可能已经返回。交接记录只交给本次打开，
    // 真正落位时仍要核对手势、会话和消息。
    function prepareOpen() {
        const transfer = handoff;
        return transfer ? (restored, delta, first) => opened(restored, delta, first, transfer) : opened;
    }

    function opened(reloading = false, delta = 0, first = false, transfer = handoff) {
        const c = context();
        const next = conversation(c);
        const last = latest(chat);
        const same = next && next === key;
        const transferring = same && transfer?.key === next;
        const moved = same && reloading && quiet.takeSpot?.();
        const incoming = !moved && transferring && transfer.ticket === revision && Math.abs(delta) <= 1
            && !document.hidden && !composing && !moving() && !selected(chat) && settings.sync && settings.remember && settings.silent
            && c.chat.length >= (transfer.record.spot.count ?? 0) && transfer.integrity === c.chatMetadata?.integrity
            && exactMatch(transfer.record.spot, c.chat) && transfer.record.spot;
        const pending = unloaded?.ticket === revision ? unloaded.target : null;
        const previous = pending ?? (spot && anchorItem && identify(spot, c.chat, anchorItem));
        const candidate = !same && key && next && previous && integrity && integrity === c.chatMetadata?.integrity
            && (settings.steady || (settings.remember && manual)) && matchSpot(previous, c.chat);
        const rename = candidate && { from: key, to: next, spot: candidate, time: remoteAt };
        const prior = same && previous && (settings.steady || (settings.remember && manual) || (reloading && delta))
            ? matchSpot(previous, c.chat, pending ? null : anchorItem, pending?.count ?? anchorCount) : null;
        // 松手后浏览器仍可能带着惯性往下走。只接续临时画面上尚在发生的真实手势。
        const glide = same && reloading && quiet.takeGlide?.();
        const continued = same && !smooth && (moving() || touch || glide || wheel?.remaining)
            && { touching, drag, until: gestureUntil, wheel };
        interrupt(Boolean(continued));
        key = next;
        integrity = c.chatMetadata?.integrity;
        openedCount = c.chat.length;
        baseline = null;
        if (!same) {
            tail.clear();
            setOrigin(null);
            remoteAt = 0;
            manual = false;
        }
        if (origin) {
            const back = matchSpot(origin, c.chat);
            setOrigin(back && messageAt(chat, back.id) ? back : null, c.chat);
        }
        openedAt = now();
        observeMessages();
        if (!key || !last) {
            setSpot(null);
            onUpdate();
            return;
        }
        // 刚读取的进度也进了本机缓存。交接在途时，不得从这里绕过上面的二次核对。
        const stored = !transferring && !prior && settings.remember && chooseRecord(sync.local(key), localVersion(lastVersion(c)), c.chat);
        const target = moved || incoming || prior || matchSpot(stored?.spot, c.chat);
        if (incoming) remoteAt = transfer.record.time;
        else if (stored && target) remoteAt = stored.time;
        const deferred = target && !messageAt(chat, target.id);
        const waitRemote = Boolean(deferred && !same && !reloading && settings.remember && settings.sync && !document.hidden);
        manual = Boolean(target && !deferred && (incoming || manual || stored));
        setSpot(target && !deferred ? target : (settings.open ? startOf(last, settings.gap) : capture(chat)), c.chat);
        openUntil = now() + OPEN_MS;
        const deferredJob = waitRemote ? (unloaded = { target, ticket: revision, hidden: false }) : null;
        const history = deferred && !waitRemote ? localHistory(target) : null;
        restore();
        // 短回复无法顶到屏幕上沿。记下面前实际显示的行，后面多出空间也别再挪了。
        if ((!target || deferred) && settings.open && settings.steady && live(c) && atEnd()) setSpot(capture(chat) ?? spot, c.chat);
        if ((moved || delta) && live()) {
            if (!moved) chat.scrollBy({ top: delta, behavior: 'instant' });
            appliedTop = lastTop = chat.scrollTop;
            // 末页的图片还没解码时真实正文会暂时变短。不能把这时屏幕上被迫露出的
            // 前文当成用户的新位置，等楼高恢复后仍按刚才读到的精确行校正。
            rememberMovement(moved);
        }
        // 装回原处之后再交还手势。手指从旧正文划到新正文，仍是同一次滚动。
        if (continued) {
            touching = continued.touching;
            drag = continued.drag;
            if (glide && !touching && !drag) {
                // 只保留这一次交接。若此时轻点停住，不再沿用松手时的旧计时器。
                awaitGlide();
            } else {
                wheel = continued.wheel;
                gestureUntil = continued.until;
                if (!touching && !drag) endSoon();
            }
        }
        schedule();
        onUpdate();
        // 刷新同一会话不接管别处的进度。只有首次打开、切换聊天或设备重新成为前台才交接。
        if (!same && !reloading) void enter(first, history, false, rename && waitForRename(rename), deferredJob);
    }

    function focusChanged(event) {
        // 切回时若上文在后台变高，先按原文定位，避免第一帧的其他回调读到旧坐标。
        if (layoutPending && !document.hidden) resized();
        if (event.type === 'blur' || document.hidden || (event.type !== 'focus' && !document.hasFocus())) {
            cancelPendingInput();
            finishEntry();
            hadFocus = false;
            if (unloaded?.ticket === revision) {
                unloaded.hidden = true;
                unloaded.ticket = revision + 1;
            }
            revision++;
            void sync.flush();
            return;
        }
        schedule();
        if (hadFocus) return;
        hadFocus = true;
        if (unloaded?.hidden && unloaded.ticket === revision && active() && !quiet.active()) {
            const target = matchSpot(unloaded.target, context().chat);
            unloaded = null;
            if (target) {
                if (settings.remember && settings.sync && !messageAt(chat, target.id)) {
                    const deferredJob = unloaded = { target, ticket: revision, hidden: false };
                    return void enter(true, null, true, null, deferredJob);
                }
                return void enter(true, localHistory(target), true);
            }
        }
        if (now() - openedAt < 250) return;
        const ticket = revision;
        clearTimeout(focusTimer);
        focusTimer = setTimeout(() => {
            if (ticket === revision && live() && !moving() && !selected(chat)) void resumeFromServer(null, true);
        }, 90);
    }

    function intent(keyName = null, from = chat.scrollTop) {
        cancelGlide();
        finishEntry();
        if (!key) return;
        revision++;
        keyMove = keyName && { name: keyName, from };
        gestureUntil = now() + MOVE_MS;
        if (quiet.active()) return;
        smooth = false;
        openUntil = 0;
        appliedTop = null;
        lastTop = from;
    }

    function reachedKeyTarget() {
        if (!keyMove || !live() || now() > gestureUntil) return false;
        const top = chat.scrollTop;
        if (top === lastTop) return false;
        if (keyMove.name === 'End') return atEnd();
        if (keyMove.name === 'Home') return top <= 1;
        if (keyMove.name !== 'PageUp' && keyMove.name !== 'PageDown') return false;
        // 翻页只接收已经开始、方向一致且合计不超过一屏的收尾位移。
        const direction = keyMove.name === 'PageUp' ? -1 : 1;
        const moved = direction * (lastTop - keyMove.from);
        const tail = direction * (top - lastTop);
        return tail > 0 && tail <= moved && moved + tail <= chat.clientHeight + 1;
    }

    // 表格收起时浏览器可能先压到新的底部，再把读者的上翻合进同一个
    // scroll。上方内容也可能伸缩，所以只把确认过的位移加到原文锚点上。
    function wheelReflow(top) {
        if (!wheel?.pixels || wheel.remaining >= 0 || top >= lastTop || !settings.steady || !spot?.block) return;
        const diff = top - lastTop;
        // 分步滚动时，第一步也可能先于收起。后续位移与暂存部分刚好
        // 合成一格时一起记下，即使马上切走也不用等 scrollend 才能保存。
        if (wheel.deferred && Math.abs(diff + wheel.deferred - wheel.remaining) < 0.5) {
            return { step: diff + wheel.deferred };
        }
        const end = chat.scrollHeight - chat.clientHeight;
        if ((end === wheel.end && lastTop <= end) || end - top < 0.5) return;
        const clip = Math.min(0, end - lastTop);
        // 整格已走完后才收起，原生位置仍在可见范围内，不能重复扣除高度差。
        if (!clip || Math.abs(diff - wheel.remaining) < 0.5) return { step: diff };
        return { step: diff - clip, deferred: diff > wheel.remaining ? clip : 0 };
    }

    function waitingForWheel(top) {
        return pendingWheel(wheelReflow(top)?.step ?? top - lastTop);
    }

    function reflowStep(step, c) {
        relink(c.chat);
        if (spot && scrollToSpot(chat, spot, false, tail, step)) appliedTop = chat.scrollTop;
        wheel.end = chat.scrollHeight - chat.clientHeight;
        return chat.scrollTop;
    }

    function consumeWheel(diff) {
        if (!wheel || diff * wheel.remaining <= 0) return;
        wheel.remaining = Math.abs(diff) + 0.5 >= Math.abs(wheel.remaining) ? 0 : wheel.remaining - diff;
    }

    function finishMovement(event, painted = false) {
        if (drag || touching) return;
        cancelGlide();
        if (wheel && !document.hidden) {
            // 连续滚轮或刚换方向时，上一格平滑动画迟到的 scrollend 可能落在这一格 wheel 之后。
            // 忽略这份旧结束事件，避免清零新一格的手势窗口导致平滑尾帧或换向残余被抽回。
            if (event?.type === 'scrollend' && now() - wheel.at < WHEEL_STALE_END_MS) return;
            if (wheel.remaining) {
                // scrollend 可能早于最后一次 scroll，甚至属于上一格。已发生的
                // 位移在收尾前记入当前画面，压底、重排仍由原来的检查处理。
                if (quiet.active()) quiet.follow?.();
                else if (chat.scrollTop !== lastTop && waitingForWheel(chat.scrollTop)) scrolled();
                if (wheel?.remaining && !painted) {
                    gestureUntil = 0;
                    wheel.ended = true;
                    if (event?.type === 'scrollend') return;
                    // 主线程忙过整个计时窗口时，队列里可能还有旧帧。给合成
                    // 线程一次新的绘制机会，不按计时器或积压的帧补滚。
                    const resumed = now();
                    if (wheelFrame == null) wheelFrame = requestAnimationFrame(function settle(stamp) {
                        if (stamp <= resumed && !document.hidden) {
                            wheelFrame = requestAnimationFrame(settle);
                            return;
                        }
                        wheelFrame = null;
                        finishMovement(null, true);
                    });
                    return;
                }
            }
        }
        cancelWheelFrame();
        clearTimeout(idle);
        // 酒馆的 Ctrl + Shift 导航用 jQuery 逐帧赋值，每帧都可能触发 scrollend。
        if (now() < shortcutUntil) {
            idle = setTimeout(finishMovement, Math.ceil(shortcutUntil - now()));
            return;
        }
        // 键盘滚动时，浏览器可能先派发 scrollend，最后一个 scroll 才到。
        // 只接收这次按键对应的终点，避免把末尾几像素纠正回上一帧。
        if (event?.type === 'scrollend' && reachedKeyTarget()) {
            lastTop = chat.scrollTop;
            rememberMovement();
        }
        keyMove = null;
        if (smooth && live()) rememberMovement();
        smooth = false;
        wheel = null;
        gestureUntil = 0;
        appliedTop = null;
        schedule();
    }

    function endSoon(delay = MOVE_MS) {
        cancelWheelFrame();
        clearTimeout(idle);
        idle = setTimeout(finishMovement, delay);
    }

    function scrolled(event) {
        if (deferLayout()) return;
        onUpdate();
        // 同步处理这一次位移时共用酒馆上下文。下一次事件仍要核对当前聊天。
        const c = context();
        if (!live(c)) return;
        let top = chat.scrollTop;
        if (appliedTop != null && Math.abs(top - appliedTop) <= 1) {
            appliedTop = null;
            lastTop = top;
            return;
        }
        appliedTop = null;
        const diff = top - lastTop;
        if (Math.abs(diff) < 0.5) return;
        // 图片失效或折叠时，压底的 scroll 可能先于 ResizeObserver 到达。
        // 即使手指还按着，也不能把这次布局变化记成用户主动翻页。
        const reflow = wheelReflow(top);
        if (!reflow && diff < -1 && settings.steady && atEnd() && restore(true)) return;
        // 按键明确要求向上时，迟到的宿主跳底不属于本次翻页。
        if (keyMove && settings.steady && diff > 0
            && (keyMove.name === 'Home' || keyMove.name === 'PageUp' || keyMove.name === 'ArrowUp') && atEnd()) {
            finishMovement();
            restore();
            return;
        }
        const selecting = navigation.selecting(diff);
        let manualScroll = moving();
        // 账面滚轮已走完后的平滑尾巴窗口内，如检测到外部脚本直接写 scrollTop，仍视为非用户跳转。
        if (manualScroll && wheel && !wheel.remaining && scriptWriteFrame != null && settings.steady) {
            releaseWheel();
            manualScroll = false;
        }
        if (!manualScroll && !selecting && navigation.startsJump(lastTop, top)) {
            // 继续酒馆已经启动的动画，只在抵达时记位。
            wheel = null;
            intent();
            manualScroll = smooth = true;
        }
        if (manualScroll) {
            cancelGlide();
            if (wheel) {
                if (reflow) {
                    if (reflow.deferred) wheel.deferred = reflow.deferred;
                    top = reflowStep(reflow.step, c);
                    consumeWheel(reflow.step);
                } else {
                    // 上翻刚离开底部一像素时也算上翻。只纠正向下抢到底的跳转，不误伤平滑尾帧自然滚到底。
                    const jumpLimit = wheel.remaining ? wheel.remaining + 3 : 48;
                    if (diff > 0 && settings.steady && diff > jumpLimit && now() < wheel.until && atEnd()) {
                        internalWrite = true;
                        try {
                            chat.scrollTop = lastTop + (wheel.pixels ? wheel.remaining : 0);
                        } finally {
                            internalWrite = false;
                        }
                        appliedTop = top = chat.scrollTop;
                    }
                    consumeWheel(top - lastTop);
                }
            }
            lastTop = top;
            if (!smooth) rememberMovement(null, c);
            if (wheel && !wheel.remaining && wheel.ended) releaseWheel();
            else if (wheel && !wheel.remaining) {
                // 不在 scrollend 之前抢先清零手势窗口，为平滑滚动尾帧与连续滚轮的合成线程预滚留出短收尾窗。
                gestureUntil = now() + WHEEL_TAIL_MS;
                endSoon(WHEEL_TAIL_MS);
            } else {
                if (!wheel?.ended) gestureUntil = now() + MOVE_MS;
                endSoon();
            }
        } else if (selecting || (event?.isTrusted && navigation.fromFrame(diff))) {
            lastTop = top;
            rememberMovement(null, c);
        } else if (retained()) {
            // 此时仍要从上一个已确认位置判断方向，脚本写入不能变成下一格的起点。
            restore();
        } else {
            lastTop = top;
            setSpot(capture(chat), c.chat);
        }
    }

    function destinations() {
        const last = latest(chat);
        if (!key || !last) return {};
        const turns = nearbyTurns(chat, settings.gap);
        const start = startOf(last, settings.gap);
        const end = atEnd();
        return {
            available: true,
            previous: chat.scrollTop > 1 && turns.previous,
            next: !end && turns.next,
            latest: canMove(chat, start, last) && start,
            end: end ? null : { end: true },
            back: origin,
        };
    }

    function navigate(action, paragraph) {
        const target = action === 'paragraph' ? paragraph : destinations()[action];
        if (!target || !live()) return;
        interrupt();
        const before = origin || capture(chat);
        if (action === 'back') setOrigin(null);
        if (move(target, settings.smooth)) {
            if (action !== 'back') setOrigin(before);
            smooth = settings.smooth && !matchMedia('(prefers-reduced-motion: reduce)').matches;
            if (smooth) {
                onManual();
                endSoon();
            } else {
                rememberMovement();
            }
        }
        onUpdate();
    }

    function beforeGeneration() {
        if (!live()) return;
        revision++;
        if (!settings.steady) return interrupt();
        if (!manual || !spot) setSpot(capture(chat));
        // 自动群聊、后台续写、新备选占位都不能作为阅读动作上传。
        schedule();
    }

    function changed() {
        const c = context();
        if (!active(c) || !latest(chat)) return;
        if (!quiet.active()) relink(c.chat);
        // 刚打开还没划动就收到下一条，换设备或整页刷新也应读到原处。
        // 只记住被挤走的首屏，自动生成的楼层永远不能替代一次真正的翻页。
        if (!manual && settings.steady && settings.remember && openedCount && spot?.id < openedCount
            && c.chat.length > openedCount && !sync.local(key)) bookmark(true, c);
        if (spot && !c.chat[spot.id] && !quiet.active()) {
            setSpot(capture(chat), c.chat);
            setOrigin(null);
        }
        schedule();
        onUpdate();
    }

    function loaded() {
        const c = context();
        if (!active(c)) return;
        integrity = c.chatMetadata?.integrity;
        if (settings.sync && settings.remember) baseline = metadataStamp(c);
    }

    function swiped(id) {
        const index = Number(id);
        const item = context().chat[index];
        if (!active() || !item) return;
        revision++;
        setOrigin(null);
        if (spot?.id === index) {
            interrupt();
            const available = (item.swipe_id ?? 0) < item.swipes?.length;
            const variant = available && { ...versionOf(key, item), id: index };
            const record = settings.remember && localVersion(variant);
            const matched = matchSpot(record?.spot, context().chat);
            const previous = matched?.id === index ? matched : null;
            remoteAt = previous ? record.time : 0;
            manual = Boolean(previous);
            const message = messageAt(chat, index);
            setSpot(previous ?? startOf(message, settings.gap));
            openUntil = now() + OPEN_MS;
            restore();
            if (variant) void resumeFromServer(variant);
        }
        changed();
    }

    function showReply() {
        if (settings.steady || !live()) return;
        interrupt();
        manual = false;
        setSpot(startOf(latest(chat), settings.gap));
        move(spot, settings.smooth);
    }

    function keepPosition() {
        if (!live() || !key) return;
        if (!spot || !settings.steady) setSpot(capture(chat));
        openUntil = now() + OPEN_MS;
        schedule();
    }

    function optionsChanged(option) {
        if (!settings.silent) {
            cancelGlide();
            if (entry) {
                finishEntry();
                revision++;
            }
        }
        if (!settings.steady) tail.clear();
        chat.classList.toggle('st-cr-steady', settings.steady);
        if (['remember', 'sync', 'reset'].includes(option)) {
            finishEntry();
            revision++;
            void sync.flush();
        }
        if (!settings.remember) manual = false;
        if (option === 'steady') reset();
        if (option === 'open' && !settings.open) openUntil = 0;
        onUpdate();
        schedule();
    }

    chat.classList.toggle('st-cr-steady', settings.steady);
    observeLayout();
    guardBottom(chat, signal, () => settings.steady && spot && now() > shortcutUntil && active(), () => {
        navigation.written();
        if (internalWrite) return;
        if (scriptWriteFrame != null) cancelAnimationFrame(scriptWriteFrame);
        scriptWriteFrame = requestAnimationFrame(() => { scriptWriteFrame = null; });
    });
    // 表格没有按时回来时，临时栏消失也会改变末页高度。
    quiet.onTableExpire?.(() => restore(true));
    // 连续重载时，前一次请求的延迟滚动可能落在临时画面上。只采纳有手势的位移。
    quiet.motion?.((expected, top) => {
        const diff = top - expected;
        if (!touching && !drag && now() > gestureUntil && !pendingWheel(diff)) return false;
        if (!wheel) return true;
        const target = wheel.pixels ? expected + wheel.remaining : (wheel.remaining > 0 ? top : expected);
        consumeWheel(diff);
        return { target, until: wheel.until };
    });
    listen(chat, 'wheel', event => {
        if (!event.deltaY || event.ctrlKey) return;
        // 连续滚轮时，合成线程可能已经移动了正文，紧接着才派发 wheel 和
        // scroll。起点只能用上次确认过的位置，否则整段上翻都会被算成零。
        intent(null, lastTop);
        // CSS 缩放影响 scrollTop 的单位。按行或按页滚动时不知道真实像素数，
        // 只用一屏作为等待范围，不拿猜测的行高替读者定位。
        const delta = event.deltaMode ? Math.sign(event.deltaY) * chat.clientHeight : event.deltaY / (chat.currentCSSZoom || 1);
        // 相对位移不会被重载或尾部空间回收改变。换向时立即丢弃原方向的余量。
        const prior = wheel?.remaining * delta > 0 ? wheel.remaining : 0;
        const pixels = !event.deltaMode && (!prior || wheel.pixels);
        wheel = { remaining: prior + delta, pixels, end: chat.scrollHeight - chat.clientHeight, until: now() + 115, at: now() };
        endSoon();
    }, true);
    listen(chat, 'touchstart', event => {
        cancelPendingInput();
        finishEntry();
        wheel = null;
        revision++;
        releaseTouch();
        touch = event.touches.length === 1 ? event.touches[0] : null;
        if (!touch) {
            gestureUntil = 0;
        } else {
            touch.target.addEventListener('touchmove', onTouchMove, { passive: true, capture: true });
            for (const type of ['touchend', 'touchcancel']) {
                touch.target.addEventListener(type, onTouchEnd, { passive: true, capture: true });
            }
        }
    }, true);
    for (const type of ['touchend', 'touchcancel']) listen(window, type, onTouchEnd);
    listen(chat, 'pointerdown', event => {
        finishEntry();
        revision++;
        if (event.pointerType === 'mouse' && (event.target === chat || event.button === 1)) {
            wheel = null;
            drag = true;
            intent();
        }
    }, true);
    for (const type of ['pointerup', 'pointercancel', 'blur']) {
        listen(window, type, () => {
            if (!drag) return;
            drag = false;
            endSoon();
        });
    }
    listen(document, 'keydown', event => {
        if (!event.isTrusted) return;
        cancelPendingInput();
        if (event.isComposing || event.altKey || event.metaKey) return;
        // 酒馆会取消这两个快捷键的默认动作，再自行滚动聊天区。
        if (event.ctrlKey && event.shiftKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
            wheel = null;
            intent();
            shortcutUntil = gestureUntil = now() + 450;
            endSoon();
            return;
        }
        // 等控件处理完按键再判断。按钮上的空格用于激活，翻页键仍交给浏览器，
        // 即使焦点随按钮滚出了画面，下一次翻页也应继续生效。
        if (event.defaultPrevented || event.ctrlKey || !SCROLL_KEYS.has(event.key)) return;
        const target = event.target;
        if (target !== document.body && !chat.contains(target)) return;
        if (target.isContentEditable || target.closest('input, textarea, select, [role="textbox"], [role="combobox"], [role="spinbutton"], [role="slider"]')) return;
        if (event.key === ' ' && target.closest('button, summary, [role="button"]')) return;
        wheel = null;
        intent(event.key);
        endSoon();
    });
    listen(chat, 'scroll', scrolled);
    listen(chat, 'scrollend', finishMovement);
    listen(document, 'compositionstart', () => {
        cancelPendingInput();
        finishEntry();
        composing = true;
        revision++;
    }, true);
    listen(document, 'compositionend', () => { composing = false; }, true);
    listen(document, 'input', event => {
        if (event.target.id === 'send_textarea' || chat.contains(event.target)) {
            if (event.isTrusted) {
                cancelPendingInput();
                finishEntry();
            }
            revision++;
        }
    }, true);
    // 媒体解码时尺寸可能比 ResizeObserver 提前一个动画帧变化。
    for (const type of ['load', 'error', 'loadeddata', 'toggle']) {
        listen(chat, type, mediaReady, true);
    }
    listen(window.visualViewport, 'resize', schedule);
    listen(window, 'resize', schedule);
    listen(document, 'visibilitychange', focusChanged);
    listen(window, 'focus', focusChanged);
    listen(window, 'blur', focusChanged);
    listen(window, 'pageshow', focusChanged);
    const messages = new MutationObserver(records => {
        // 主动切换聊天时，原生界面会先清掉旧列表。趁它读取新聊天，并行取一次进度。
        if (key && settings.silent && !document.hidden && !chat.childElementCount && !quiet.active() && !context().chat.length) {
            sync.prefetch();
        }
        if (!chat.childElementCount && !quiet.active()) tail.clear();
        observeMessages(records);
        schedule();
    });
    messages.observe(chat, { childList: true });
    signal.addEventListener('abort', () => {
        interrupt();
        sizes.disconnect();
        messages.disconnect();
        observed.clear();
        tail.clear();
        chat.classList.remove('st-cr-steady');
    }, { once: true });

    return {
        opened, loaded, renamed, observeLayout, prepareHistory, prepareOpen, interrupt, reset, beforeGeneration, swiped, changed, generated: changed, showReply,
        settleGeneration: schedule, navigate, destinations, keepPosition, optionsChanged,
        isReading: () => Boolean(manual && spot),
    };
}
