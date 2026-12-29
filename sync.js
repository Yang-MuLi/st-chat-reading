// getContext 没有登录账号。不能用会随角色卡切换的 name1 来划分本机缓存。
import { accountsEnabled, currentUser, getCurrentUserHandle } from '/scripts/user.js';

const FORMAT = 'st-chat-reading/2';
const MAX_DEVICES = 16;
const MAX_SPOTS = 96;
const MAX_BYTES = 44000; // 加上 Base64 和请求头，仍给 keepalive 的 64 KiB 配额留余量。
const SAVE_DELAY = 1000;
// 最小有效时间只留给未翻过页的首屏。它永远排在真实阅读记录之后。
const FIRST_VIEW = 1;
const TIMEOUT = 3500;
const CLEAR_TIMEOUT = 4500;
const FUTURE_MS = 3000;
const ticks = () => globalThis.performance?.now() ?? Date.now();
// 存储时只写数字编号。旧记录会按这张表解码，新增标签请追加到末尾。
const tags = 'P DIV UL OL LI BLOCKQUOTE PRE CODE TABLE DETAILS SUMMARY HR IMG FIGURE H1 H2 H3 H4 H5 H6 SPAN BR DL DT DD SECTION ARTICLE ASIDE A STRONG EM I B VIDEO AUDIO'.split(' ');
const encode = data => JSON.stringify(data, (key, value) => key === 'tag' ? tags.indexOf(value) : value);
const unsigned = n => Number.isInteger(n) && n >= 0 && n <= 0xffffffff;
const hash = value => SillyTavern.libs.sha256(value).slice(0, 32);
const filePath = name => '/user/files/' + name;
const validDevice = id => typeof id === 'string' && /^[0-9a-f]{24}$/.test(id);
const newDevice = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), n => n.toString(16).padStart(2, '0')).join('');

function namespace() {
    if (accountsEnabled && !currentUser?.handle) return null;
    return 'st-chat-reading-v2-' + hash(getCurrentUserHandle()) + '-';
}

// 每个字段都重新挑出来，避免把未来新增的 DOM、消息内容或草稿一起存下。
function position(raw) {
    if (!unsigned(raw?.id) || raw.end || !Number.isFinite(raw.y)) return null;
    const spot = { id: raw.id, y: raw.y };
    for (const key of ['swipe', 'stamp', 'mark', 'count', 'branch']) {
        if (raw[key] == null) continue;
        if (!unsigned(raw[key])) return null;
        spot[key] = raw[key];
    }
    const block = raw.block;
    const tag = unsigned(block?.tag) ? tags[block.tag] : block?.tag;
    if (unsigned(block?.index) && tags.includes(tag) && Number.isFinite(block.y)) {
        spot.block = { index: block.index, tag, y: block.y };
        if (unsigned(block.offset)) spot.block.offset = block.offset;
        if (Number.isFinite(block.line)) spot.block.line = block.line;
        if (unsigned(block.hint)) spot.block.hint = block.hint;
    }
    return spot;
}

function newest(entries) {
    // 首屏共用最低优先级。同一优先级按写入顺序保留后面的记录，避免容量满后再也记不住新首屏。
    return new Map([...entries].sort((a, b) => a[1].time - b[1].time).slice(-MAX_SPOTS));
}

// 两台设备恰好在同一毫秒操作时也要有固定顺序，不能由哪个请求先返回决定。
function newer(entry, previous) {
    if (!previous) return true;
    if (entry.time !== previous.time) return entry.time > previous.time;
    return JSON.stringify(entry.spot) > JSON.stringify(previous.spot);
}

const sameRow = (row, other) => row && other && row.time === other.time && JSON.stringify(row.spot) === JSON.stringify(other.spot);

// 老版备选按楼层和序号存储。只有调用方认出同一版本，且重建的旧键与这条记录吻合才可使用。
function legacyId(records, fallback) {
    if (!records || !fallback) return null;
    let found = null;
    for (const [id, entry] of records) {
        if (found && !newer(entry, records.get(found))) continue;
        const key = fallback(position(entry.spot));
        if (typeof key === 'string' && key && hash(key) === id) found = id;
    }
    return found;
}

function merge(records, updates, ceiling = Infinity) {
    for (const [id, entry] of updates) {
        if (entry.time <= ceiling && newer(entry, records.get(id))) records.set(id, entry);
    }
    return records;
}

function decode(rows) {
    const records = new Map();
    if (!Array.isArray(rows) || rows.length > MAX_SPOTS) return records;
    for (const row of rows) {
        if (!Array.isArray(row)) continue;
        const [id, entry] = row;
        const spot = position(entry?.spot);
        if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id) || !spot) continue;
        if (Number.isSafeInteger(entry.time) && entry.time > 0) records.set(id, { spot, time: entry.time });
    }
    return records;
}

async function request(url, signal, body, keepalive = false) {
    const timeout = AbortSignal.timeout(TIMEOUT);
    const response = await fetch(url, {
        mode: 'same-origin', credentials: 'same-origin', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        ...(body && { method: 'POST', headers: SillyTavern.getContext().getRequestHeaders(), body: JSON.stringify(body), keepalive }),
    });
    if (!response.ok || Number(response.headers.get('Content-Length')) > MAX_BYTES) throw new Error('Invalid response');
    return response;
}

async function list(prefix, signal, calibrate) {
    const start = ticks();
    const response = await request('/api/files/list', signal, { prefix });
    const date = Date.parse(response.headers.get('Date'));
    if (Number.isFinite(date)) calibrate?.(date + 500 + Math.round((ticks() - start) / 2));
    const names = await response.json();
    const valid = new RegExp('^' + prefix + '[0-9a-f]{24}\\.json$');
    return names.filter(name => typeof name === 'string' && valid.test(name));
}

async function download(name, prefix, signal, strict = false) {
    const response = await request(filePath(name), signal);
    const text = await response.text();
    if (text.length > MAX_BYTES) return null;
    const file = JSON.parse(text);
    if (file?.format !== FORMAT || name !== prefix + file.device + '.json' || !Array.isArray(file.rows)) return null;
    const records = decode(file.rows);
    // 自动校正只能处理能完整还原的本设备文件。遇到未知字段或坏行，宁可整份跳过。
    if (strict && encode({ format: FORMAT, device: file.device, rows: [...records] }) !== JSON.stringify(file)) return null;
    return records;
}

// 清理和上传共用同账号的锁。等待清理的标签页拿到锁后还会复查本机缓存。
async function exclusive(prefix, signal, task) {
    let acquired = false;
    try {
        const locks = globalThis.navigator?.locks;
        if (locks) return await locks.request(prefix, { signal }, () => {
            acquired = true;
            return task();
        });
    } catch (error) {
        if (acquired || signal.aborted) throw error;
        // 部分浏览器或非安全上下文没有可用的 Web Locks。
    }
    return task();
}

async function clearAccount(prefix) {
    if (namespace() !== prefix) return;
    try {
        // 先切断旧标签页的设备编号，再在删除请求结束时清空。中途恢复的标签即使
        // 读到尚未删除的文件，也能识别最后一次清理，丢弃在途响应和缓存。
        localStorage.setItem(prefix, JSON.stringify({ device: newDevice(), clearing: Date.now() }));
    } catch {
        console.warn('[st-chat-reading] Cannot invalidate browser cache');
    }
    try {
        const signal = AbortSignal.timeout(CLEAR_TIMEOUT);
        const names = await list(prefix, signal);
        const results = await Promise.allSettled(names.map(async name => {
            if (await download(name, prefix, signal) && namespace() === prefix) {
                await request('/api/files/delete', signal, { path: filePath(name) });
            }
        }));
        if (results.some(result => result.status === 'rejected')) console.warn('[st-chat-reading] Incomplete file cleanup');
    } catch {
        console.warn('[st-chat-reading] Cannot list files for cleanup');
    } finally {
        try {
            localStorage.removeItem(prefix);
        } catch {
            console.warn('[st-chat-reading] Cannot clear browser cache');
        }
    }
}

/** 清理当前登录账号的浏览器缓存和本扩展的进度文件。 */
export async function cleanSync() {
    const prefix = namespace();
    if (prefix) await exclusive(prefix, AbortSignal.timeout(8500), () => clearAccount(prefix));
}

/**
 * 只收发阅读位置，不在后台轮询或滚动页面。
 * @param {{remember: boolean, sync: boolean}} settings 阅读选项
 * @param {AbortSignal} signal 停用扩展时取消请求和排队中的保存
 */
export function createSync(settings, signal) {
    const prefix = namespace();
    const enabled = () => prefix && !signal.aborted && settings.remember && namespace() === prefix;
    const linked = () => enabled() && settings.sync;
    let state, serialized = null;
    try {
        if (prefix) {
            serialized = localStorage.getItem(prefix);
            state = JSON.parse(serialized);
        }
    } catch {
        console.warn('[st-chat-reading] Cannot read browser cache');
    }
    let cache = decode(state?.rows);
    let device = validDevice(state?.device) ? state.device : newDevice();
    // 清理期间别把旧文件又显示到屏幕上。若清理页被直接关掉，临时标记也会很快失效。
    let clearing = state?.clearing;
    const resetting = () => Number.isSafeInteger(clearing) && Math.abs(Date.now() - clearing) < CLEAR_TIMEOUT + 1000;
    const filename = () => prefix + device + '.json';
    // 系统时间可能在阅读途中被手动或自动校正。翻页使用同一条单调时序，校时只调整它与酒馆的差值。
    const origin = Date.now() - ticks();
    const clock = () => Math.round(origin + ticks());
    let offset = Number.isSafeInteger(state?.offset) ? state.offset : 0;
    let clockKnown = false;
    const now = () => clock() + offset;
    const isFuture = time => clockKnown && Number.isFinite(time) && time > now() + FUTURE_MS;
    const calibrated = new WeakSet();

    // 缓存还包含别的设备读到的位置和关闭同步时的记录，不能拿整份缓存补传。
    // 待传标记和对应行一起写入同一个本机键。只有设备、摘要和操作时间都相符才可恢复。
    function queued(stored, rows) {
        const result = new Map();
        if (!linked() || stored?.device !== device || !Array.isArray(stored.pending) || stored.pending.length > MAX_SPOTS) return result;
        for (const pair of stored.pending) {
            if (!Array.isArray(pair)) continue;
            const entry = rows.get(pair[0]);
            if (!entry || entry.time !== pair[1]) continue;
            result.set(pair[0], entry);
            if (pair[2] === 1) calibrated.add(entry);
        }
        return result;
    }

    const pending = queued(state, cache);
    let own, reading, saving, fixing, saveTimer, cacheTimer, opening;
    let atLimit = false;
    let suspect = new Map();
    let revision = 0;
    let dirty = !linked() && Boolean(state?.pending?.length);
    let connection = new AbortController();
    const lifetime = () => AbortSignal.any([signal, connection.signal]);

    function forgetProfile() {
        connection.abort();
        connection = new AbortController();
        clearTimeout(saveTimer);
        clearTimeout(cacheTimer);
        saveTimer = opening = reading = own = serialized = null;
        pending.clear();
        cache.clear();
        suspect.clear();
        device = newDevice();
        clearing = null;
        dirty = false;
        revision++;
    }

    // 旧版可能已经把异常的未来时间写到了本机。保留可读位置，但不能让它一直压过正常进度。
    function demoteFuture() {
        if (!clockKnown) return;
        const ceiling = now() + FUTURE_MS;
        for (const [id, entry] of cache) {
            if (entry.time <= ceiling) continue;
            cache.set(id, { spot: entry.spot, time: FIRST_VIEW });
            pending.delete(id);
            dirty = true;
        }
        if (own) {
            for (const [id, entry] of own) if (entry.time > ceiling) own.delete(id);
        }
    }

    function reconcile() {
        if (!prefix) return;
        let current;
        try {
            current = localStorage.getItem(prefix);
        } catch {
            return; // 浏览器拒绝访问本机存储不等于用户主动清理。
        }
        if (current === serialized) return;
        if (current === null) {
            forgetProfile();
            return;
        }
        let stored;
        try {
            stored = JSON.parse(current);
        } catch {
            return;
        }
        // 挂起的标签页可能错过清理事件，回来时另一个标签页已开始使用新的设备编号。
        if (validDevice(stored?.device) && stored.device !== device) {
            if (serialized !== null || stored.clearing) forgetProfile();
            device = stored.device;
        }
        clearing = stored?.clearing;
        const rows = decode(stored?.rows);
        const other = queued(stored, rows);
        for (const [id, entry] of rows) {
            if (isFuture(entry.time)) continue;
            const previous = cache.get(id);
            if (newer(entry, previous)) {
                cache.set(id, entry);
                if (other.has(id)) pending.set(id, entry);
                else pending.delete(id);
            } else if (!other.has(id) && !newer(previous, entry)) {
                pending.delete(id);
            }
        }
        cache = newest(cache);
        serialized = current;
        // 锁外开始的旧读取也可能比另一个标签页的上传更晚返回。
        own = opening = reading = null;
        revision++;
    }

    function persist(checkTabs = false) {
        clearTimeout(cacheTimer);
        if ((!dirty && !checkTabs) || !prefix) return;
        try {
            reconcile();
            for (const [id, entry] of pending) if (cache.get(id) !== entry) pending.delete(id);
            if (!dirty) return;
            const markers = Array.from(pending, ([id, entry]) => [id, entry.time, Number(calibrated.has(entry))]);
            const data = encode({ device, offset: now() - Date.now(), rows: [...cache], pending: markers });
            localStorage.setItem(prefix, data);
            serialized = data;
            dirty = false;
        } catch {
            console.warn('[st-chat-reading] Cannot save browser cache');
        }
    }

    function remember(id, entry) {
        cache.set(id, entry);
        if (cache.size > MAX_SPOTS) cache = newest(cache);
        dirty = true;
        clearTimeout(cacheTimer);
        cacheTimer = setTimeout(persist, 120);
    }

    // HTTP Date 的精度只有秒。另一端可能已读到新位置，恢复旧操作时不能再给它校时一次。
    function calibrate(serverTime) {
        const delta = serverTime - clock();
        const next = Math.abs(delta) < 1200 ? 0 : delta;
        const change = Math.abs(next - offset) < 1200 ? 0 : next - offset;
        clockKnown = true;
        let changed = false;
        for (const entry of pending.values()) {
            if (calibrated.has(entry)) continue;
            entry.time += change;
            calibrated.add(entry);
            changed = true;
        }
        offset += change;
        if (changed) dirty = true;
        demoteFuture();
        if (dirty) persist();
    }

    async function upload(name, records, active) {
        const data = btoa(encode({ format: FORMAT, device, rows: [...records] }));
        const response = await request('/api/files/upload', active, { name, data }, true);
        if ((await response.json()).path !== filePath(name)) throw new Error('Invalid upload response');
    }

    // 旧版写进未来的记录一旦进入容差范围，就会再次压过后来读到的位置。
    // 锁内重读本设备的原文件，只改仍然完全相同的异常行，不从本机缓存补入任何内容。
    function fixFuture(name, affected, active) {
        if (fixing) return;
        const valid = () => !active.aborted && linked() && clockKnown && filename() === name && !resetting();
        async function repair() {
            reconcile();
            if (!valid()) return;
            const ticket = revision;
            const records = await download(name, prefix, active, true);
            reconcile();
            // 非安全上下文可能没有 Web Locks。复核途中另一标签改过缓存，就不写这次快照。
            if (!valid() || ticket !== revision || !records) return;
            let changed = false;
            for (const [id, original] of affected) {
                const row = records.get(id);
                if (!sameRow(row, original)) continue;
                row.time = FIRST_VIEW;
                changed = true;
            }
            if (changed) await upload(name, records, active);
            if (valid()) own = newest(merge(new Map(), records, now() + FUTURE_MS));
        }
        // 若这次读取由保存触发，等保存交还锁再校正。失败后等下次正常读取，不重试或轮询。
        fixing = Promise.resolve(saving).then(() => valid() && exclusive(prefix, active, repair)).catch(() => {
            if (valid()) console.warn('[st-chat-reading] Cannot correct position time');
        }).finally(() => { fixing = null; });
    }

    async function load() {
        if (resetting()) return null;
        const active = lifetime();
        const name = filename();
        const ticket = revision;
        const valid = () => ticket === revision && linked() && !active.aborted;
        const queuedBefore = new Map(pending);
        let trusted = false;
        let affected;
        const names = await list(prefix, active, time => {
            if (!valid()) return;
            calibrate(time);
            trusted = true;
        });
        if (!valid()) return null;
        const missing = !names.includes(name);
        const limited = missing && names.length >= MAX_DEVICES;
        if (limited && !atLimit) console.warn('[st-chat-reading] Device limit reached');
        atLimit = limited;
        if (missing) own = limited ? null : new Map();
        const result = new Map();
        const files = await Promise.allSettled(names.slice(0, MAX_DEVICES).map(async file => {
            const records = await download(file, prefix, active);
            if (!records || !valid()) return;
            const ceiling = now() + FUTURE_MS;
            if (file === name) {
                // 上次修正若恰逢断网，即便恢复后时间已追上，也不能再采纳同一条异常记录。
                affected = new Map();
                for (const [id, row] of records) {
                    if (!(trusted && row.time > ceiling) && !sameRow(row, suspect.get(id))) continue;
                    affected.set(id, row);
                    records.set(id, { spot: row.spot, time: FIRST_VIEW });
                }
                suspect = affected;
                own = newest(merge(own ?? new Map(), records, ceiling));
            }
            merge(result, records, ceiling);
        }));
        if (!valid()) return null;
        if (trusted && affected?.size) fixFuture(name, affected, active);
        if (files.some(file => file.status === 'rejected')) console.warn('[st-chat-reading] Incomplete file read');
        // 断网前的旧操作不能抢回另一端后来读到的位置。响应途中刚发生的手势留给下一次同步。
        for (const [id, entry] of queuedBefore) {
            const latest = result.get(id);
            if (entry !== pending.get(id) || !latest || newer(entry, latest)) continue;
            pending.delete(id);
            remember(id, latest);
        }
        return result;
    }

    function snapshot() {
        if (reading) return reading;
        const task = load().catch(() => {
            if (linked()) console.warn('[st-chat-reading] Sync unavailable');
            return null;
        }).finally(() => { if (reading === task) reading = null; });
        reading = task;
        return task;
    }

    function local(key, fallback = null) {
        if (!enabled() || !key) return null;
        reconcile();
        const entry = cache.get(hash(key)) ?? cache.get(legacyId(cache, fallback));
        return entry ? { time: entry.time, spot: position(entry.spot) } : null;
    }

    // 自动加载上次聊天时，与酒馆读角色和历史并行。只供首次打开消费一次。
    function prefetch() {
        if (!linked()) return;
        reconcile();
        if (!resetting()) opening = { time: ticks(), promise: snapshot() };
    }

    async function read(key, fallback = null) {
        if (!linked() || !key) return local(key, fallback);
        reconcile();
        const active = connection.signal;
        let id = hash(key);
        const before = cache.get(id);
        const previous = fallback && !before ? new Map(cache) : null;
        const initial = opening;
        const records = await (initial && ticks() - initial.time < 1500 ? initial.promise : snapshot());
        if (opening === initial) opening = null;
        reconcile();
        if (active.aborted) return local(key, fallback);
        if (previous && !cache.has(id) && !records?.has(id)) id = legacyId(records, fallback) ?? id;
        const entry = records?.get(id);
        // 请求往返期间读者已经翻页，旧响应就不能把新的位置抹掉了。
        const current = cache.get(id);
        if (linked() && entry && (current === (previous?.get(id) ?? before) || current?.time === FIRST_VIEW) && newer(entry, current)) {
            pending.delete(id);
            remember(id, entry);
        }
        // 服务器短暂不可用时浏览器不会发 online。借下一次成功读取补传，不另设轮询。
        if (records && linked() && own && pending.size && !saving && saveTimer == null) void flush();
        return local(key, fallback);
    }

    function write(key, raw, firstView = false) {
        if (!enabled() || !key) return;
        reconcile();
        if (resetting()) return;
        opening = null;
        const spot = position(raw);
        if (!spot) return;
        const id = hash(key);
        if (firstView && cache.has(id)) return;
        const instant = now();
        const previous = cache.get(id)?.time ?? 0;
        const time = previous > instant + FUTURE_MS ? instant : Math.max(instant, previous + 1);
        const entry = { spot, time: firstView ? FIRST_VIEW : time };
        remember(id, entry);
        if (!linked()) return pending.clear();
        if (firstView || clockKnown) calibrated.add(entry);
        pending.set(id, entry);
        if (pending.size > MAX_SPOTS) {
            for (const key of pending.keys()) if (!cache.has(key)) pending.delete(key);
        }
        clearTimeout(saveTimer);
        saveTimer = setTimeout(flush, SAVE_DELAY);
    }

    async function commit(active) {
        if (active.aborted || !linked()) return;
        persist(true);
        if (!pending.size) return;
        if (!own) await snapshot();
        if (!own || active.aborted || !linked() || !pending.size) return;
        const name = filename();
        // 只上传这台浏览器主动写过的记录。别的设备和仅本机保存的记录都不跟着走。
        const batch = new Map(pending);
        const records = newest(merge(new Map(own), batch));
        await upload(name, records, active);
        if (active.aborted || !linked()) return;
        own = records;
        for (const [id, entry] of batch) {
            if (entry === pending.get(id)) {
                pending.delete(id);
                dirty = true;
            }
        }
        persist();
    }

    function flush() {
        clearTimeout(saveTimer);
        saveTimer = null;
        if (!linked()) {
            connection.abort();
            connection = new AbortController();
            reading = null;
            opening = null;
            if (pending.size) dirty = true;
            pending.clear();
        }
        persist();
        if (!pending.size) return fixing ?? saving ?? Promise.resolve();
        if (fixing) return fixing.then(flush);
        if (saving) return saving.then(flush);
        const active = lifetime();
        saving = exclusive(prefix, active, () => commit(active)).catch(() => {
            own = null;
            if (linked()) console.warn('[st-chat-reading] Position saved locally');
        }).finally(() => { saving = null; });
        return saving;
    }

    document.addEventListener('visibilitychange', () => { if (document.hidden) flush(); }, { signal });
    window.addEventListener('pagehide', flush, { signal });
    window.addEventListener('online', flush, { signal });
    window.addEventListener('storage', event => {
        if ((event.key === prefix || event.key === null) && event.newValue === null) reconcile();
    }, { signal });
    signal.addEventListener('abort', () => {
        clearTimeout(saveTimer);
        if (pending.size) dirty = true;
        pending.clear();
        persist();
    }, { once: true });
    if (dirty) persist();
    if (pending.size) saveTimer = setTimeout(flush, SAVE_DELAY);
    return { local, read, write, flush, prefetch, isFuture };
}
