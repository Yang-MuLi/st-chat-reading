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
// 存储时只写数字编号。旧记录会按这张表解码，新增标签请追加到末尾。
const tags = 'P DIV UL OL LI BLOCKQUOTE PRE CODE TABLE DETAILS SUMMARY HR IMG FIGURE H1 H2 H3 H4 H5 H6 SPAN BR DL DT DD SECTION ARTICLE ASIDE A STRONG EM I B VIDEO AUDIO'.split(' ');
const encode = data => JSON.stringify(data, (key, value) => key === 'tag' ? tags.indexOf(value) : value);
const unsigned = n => Number.isInteger(n) && n >= 0 && n <= 0xffffffff;
const hash = value => SillyTavern.libs.sha256(value).slice(0, 32);
const filePath = name => '/user/files/' + name;

function namespace() {
    if (accountsEnabled && !currentUser?.handle) return null;
    return 'st-chat-reading-v2-' + hash(getCurrentUserHandle()) + '-';
}

// 每个字段都重新挑出来，避免把未来新增的 DOM、消息内容或草稿一起存下。
function position(raw) {
    if (!unsigned(raw?.id) || raw.end || !Number.isFinite(raw.y)) return null;
    const spot = { id: raw.id, y: raw.y };
    for (const key of ['swipe', 'stamp', 'mark', 'count']) {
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
    }
    return spot;
}

function newest(entries) {
    return new Map([...entries].sort((a, b) => b[1].time - a[1].time).slice(0, MAX_SPOTS));
}

// 两台设备恰好在同一毫秒操作时也要有固定顺序，不能由哪个请求先返回决定。
function newer(entry, previous) {
    if (!previous) return true;
    if (entry.time !== previous.time) return entry.time > previous.time;
    return JSON.stringify(entry.spot) > JSON.stringify(previous.spot);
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
    const start = Date.now();
    const response = await request('/api/files/list', signal, { prefix });
    const date = Date.parse(response.headers.get('Date'));
    if (Number.isFinite(date)) calibrate?.(date + 500 - Math.round((start + Date.now()) / 2));
    const names = await response.json();
    const valid = new RegExp('^' + prefix + '[0-9a-f]{24}\\.json$');
    return names.filter(name => typeof name === 'string' && valid.test(name));
}

async function download(name, prefix, signal) {
    const response = await request(filePath(name), signal);
    const text = await response.text();
    if (text.length > MAX_BYTES) return null;
    const file = JSON.parse(text);
    if (file?.format !== FORMAT || name !== prefix + file.device + '.json' || !Array.isArray(file.rows)) return null;
    return decode(file.rows);
}

/** 清理当前登录账号的浏览器缓存和本扩展的进度文件。 */
export async function cleanSync() {
    const prefix = namespace();
    if (!prefix) return;
    try {
        localStorage.removeItem(prefix);
    } catch {
        console.warn('[st-chat-reading] Cannot clear browser cache');
    }
    try {
        const signal = AbortSignal.timeout(4500);
        const names = await list(prefix, signal);
        const results = await Promise.allSettled(names.map(async name => {
            if (await download(name, prefix, signal)) await request('/api/files/delete', signal, { path: filePath(name) });
        }));
        if (results.some(result => result.status === 'rejected')) console.warn('[st-chat-reading] Incomplete file cleanup');
    } catch {
        console.warn('[st-chat-reading] Cannot list files for cleanup');
    }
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
    let state, serialized;
    try {
        if (prefix) {
            serialized = localStorage.getItem(prefix);
            state = JSON.parse(serialized);
        }
    } catch {
        console.warn('[st-chat-reading] Cannot read browser cache');
    }
    let cache = decode(state?.rows);
    const device = typeof state?.device === 'string' && /^[0-9a-f]{24}$/.test(state.device) ? state.device :
        Array.from(crypto.getRandomValues(new Uint8Array(12)), n => n.toString(16).padStart(2, '0')).join('');
    const name = prefix + device + '.json';
    let offset = Number.isSafeInteger(state?.offset) ? state.offset : 0;
    let clockKnown = false;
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
    let own, reading, saving, saveTimer, cacheTimer, opening;
    let revision = 0;
    let dirty = !linked() && Boolean(state?.pending?.length);
    let connection = new AbortController();
    const lifetime = () => AbortSignal.any([signal, connection.signal]);

    function persist(checkTabs = false) {
        clearTimeout(cacheTimer);
        if ((!dirty && !checkTabs) || !prefix) return;
        try {
            // 另一标签页可能刚写入自己的记录，或已经上传/撤销了同一条待传记录。
            const current = localStorage.getItem(prefix);
            if (current && current !== serialized) {
                const stored = JSON.parse(current);
                const rows = decode(stored?.rows);
                const other = queued(stored, rows);
                for (const [id, entry] of rows) {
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
                own = null;
                // 锁外开始的旧读取也可能比另一个标签页的上传更晚返回。
                revision++;
                reading = null;
            }
            for (const [id, entry] of pending) if (cache.get(id) !== entry) pending.delete(id);
            if (!dirty) return;
            const markers = Array.from(pending, ([id, entry]) => [id, entry.time, Number(calibrated.has(entry))]);
            const data = encode({ device, offset, rows: [...cache], pending: markers });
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
    function calibrate(delta) {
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
        if (changed) {
            dirty = true;
            persist();
        }
    }

    async function load() {
        const active = lifetime();
        const ticket = revision;
        const valid = () => ticket === revision && linked() && !active.aborted;
        const queuedBefore = new Map(pending);
        const names = await list(prefix, active, delta => { if (valid()) calibrate(delta); });
        if (!valid()) return null;
        if (!names.includes(name)) {
            if (names.length < MAX_DEVICES) own ??= new Map();
            else console.warn('[st-chat-reading] Device limit reached');
        }
        const result = new Map();
        const files = await Promise.allSettled(names.slice(0, MAX_DEVICES).map(async file => {
            const records = await download(file, prefix, active);
            if (!records || !valid()) return;
            const ceiling = Date.now() + offset + 3000;
            if (file === name) own = newest(merge(own ?? new Map(), records, ceiling));
            merge(result, records, ceiling);
        }));
        if (!valid()) return null;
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

    function local(key) {
        if (!enabled() || !key) return null;
        const entry = cache.get(hash(key));
        return entry ? { time: entry.time, spot: position(entry.spot) } : null;
    }

    // 自动加载上次聊天时，与酒馆读角色和历史并行。只供首次打开消费一次。
    function prefetch() {
        if (linked()) opening = { time: Date.now(), promise: snapshot() };
    }

    async function read(key) {
        if (!linked() || !key) return local(key);
        const id = hash(key);
        const before = cache.get(id);
        const initial = opening;
        const records = await (initial && Date.now() - initial.time < 1500 ? initial.promise : snapshot());
        if (opening === initial) opening = null;
        const entry = records?.get(id);
        // 请求往返期间读者已经翻页，旧响应就不能把新的位置抹掉了。
        const current = cache.get(id);
        if (linked() && entry && (current === before || current?.time === FIRST_VIEW) && newer(entry, current)) {
            pending.delete(id);
            remember(id, entry);
        }
        // 服务器短暂不可用时浏览器不会发 online。借下一次成功读取补传，不另设轮询。
        if (records && linked() && own && pending.size && !saving && saveTimer == null) void flush();
        return local(key);
    }

    function write(key, raw, firstView = false) {
        if (!enabled() || !key) return;
        opening = null;
        const spot = position(raw);
        if (!spot) return;
        const id = hash(key);
        if (firstView && cache.has(id)) return;
        const now = Date.now() + offset;
        const previous = cache.get(id)?.time ?? 0;
        const time = previous > now + 3000 ? now : Math.max(now, previous + 1);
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
        // 只上传这台浏览器主动写过的记录。别的设备和仅本机保存的记录都不跟着走。
        const batch = new Map(pending);
        const records = newest(merge(new Map(own), batch));
        const data = btoa(encode({ format: FORMAT, device, rows: [...records] }));
        const response = await request('/api/files/upload', active, { name, data }, true);
        if ((await response.json()).path !== filePath(name)) throw new Error('Invalid upload response');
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

    // 同设备标签页共用一个文件。在锁内复查缓存，普通单页滚动不会因此多发一次请求。
    async function upload() {
        const active = lifetime();
        let acquired = false;
        try {
            const locks = globalThis.navigator?.locks;
            if (locks) return await locks.request(name, { signal: active }, () => {
                acquired = true;
                return commit(active);
            });
        } catch (error) {
            if (acquired || active.aborted) throw error;
            // 非安全上下文或被浏览器禁用时仍可用本机缓存的变更检测。
        }
        return commit(active);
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
        if (!pending.size) return saving ?? Promise.resolve();
        if (saving) return saving.then(flush);
        saving = upload().catch(() => {
            own = null;
            if (linked()) console.warn('[st-chat-reading] Position saved locally');
        }).finally(() => { saving = null; });
        return saving;
    }

    document.addEventListener('visibilitychange', () => { if (document.hidden) flush(); }, { signal });
    window.addEventListener('pagehide', flush, { signal });
    window.addEventListener('online', flush, { signal });
    signal.addEventListener('abort', () => {
        clearTimeout(saveTimer);
        if (pending.size) dirty = true;
        pending.clear();
        persist();
    }, { once: true });
    if (dirty) persist();
    if (pending.size) saveTimer = setTimeout(flush, SAVE_DELAY);
    return { local, read, write, flush, prefetch };
}
