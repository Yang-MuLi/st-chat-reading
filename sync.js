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
// 自动迁移可能要等旧读取完成，再核对一次列表和原记录，最后复查清理状态并上传。
const LEASE_MS = TIMEOUT * 7 + 1000;
const FUTURE_MS = 3000;
const ticks = () => globalThis.performance?.now() ?? Date.now();
// 存储时只写数字编号。旧记录会按这张表解码，新增标签请追加到末尾。
const tags = 'P DIV UL OL LI BLOCKQUOTE PRE CODE TABLE DETAILS SUMMARY HR IMG FIGURE H1 H2 H3 H4 H5 H6 SPAN BR DL DT DD SECTION ARTICLE ASIDE A STRONG EM I B VIDEO AUDIO'.split(' ');
const unsigned = n => Number.isInteger(n) && n >= 0 && n <= 0xffffffff;
const hash = value => SillyTavern.libs.sha256(value).slice(0, 32);
const filePath = name => '/user/files/' + name;
const validDevice = id => typeof id === 'string' && /^[0-9a-f]{24}$/.test(id);
const newDevice = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), n => n.toString(16).padStart(2, '0')).join('');

function accountHandle() {
    return accountsEnabled && !currentUser?.handle ? null : getCurrentUserHandle();
}

function namespace(handle = accountHandle()) {
    return handle == null ? null : 'st-chat-reading-v2-' + hash(handle) + '-';
}

// 每个字段都重新挑出来，避免把未来新增的 DOM、消息内容或草稿一起存下。
// 内部沿用存档的数字标签，只在交给读者时还原。这样改一行再保存时，
// 无需让 JSON 的替换函数重新走过另外 95 行的每个字段。
function position(raw, compact = false) {
    if (!unsigned(raw?.id) || raw.end || !Number.isFinite(raw.y)) return null;
    const spot = { id: raw.id, y: raw.y };
    for (const key of ['swipe', 'stamp', 'mark', 'count', 'branch', 'textHint']) {
        if (raw[key] == null) continue;
        if (!unsigned(raw[key])) return null;
        spot[key] = raw[key];
    }
    const block = raw.block;
    const tag = unsigned(block?.tag) ? block.tag : tags.indexOf(block?.tag);
    if (unsigned(block?.index) && tag >= 0 && tag < tags.length && Number.isFinite(block.y)) {
        spot.block = { index: block.index, tag: compact ? tag : tags[tag], y: block.y };
        if (unsigned(block.offset)) spot.block.offset = block.offset;
        if (Number.isFinite(block.line)) spot.block.line = block.line;
        for (const key of ['hint', 'prev', 'next', 'rowHint', 'rowOffset']) {
            if (unsigned(block[key])) spot.block[key] = block[key];
        }
    }
    return spot;
}

function newest(entries) {
    // 首屏共用最低优先级。同一优先级按写入顺序保留后面的记录，避免容量满后再也记不住新首屏。
    return new Map([...entries].sort((a, b) => a[1].time - b[1].time).slice(-MAX_SPOTS));
}

// 同源标签页往往只动了一条记录。position 已统一字段顺序，逐项核对即可跳过
// 未变的行。遍历实际字段，给位置加新提示时不用在这里维护第二份清单。
function samePosition(a, b) {
    if (a === b) return true;
    if (!a || !b) return false;
    for (const key in a) {
        if (key === 'block' ? !samePosition(a.block, b.block) : a[key] !== b[key]) return false;
    }
    for (const key in b) if (!(key in a)) return false;
    return true;
}

// 两台设备恰好在同一毫秒操作时也要有固定顺序，不能由哪个请求先返回决定。
function newer(entry, previous) {
    if (!previous) return true;
    if (entry.time !== previous.time) return entry.time > previous.time;
    if (samePosition(entry.spot, previous.spot)) return false;
    // 旧版用标签名排同毫秒的先后。新旧设备必须作出相同选择。
    return JSON.stringify(position(entry.spot)) > JSON.stringify(position(previous.spot));
}

const sameRow = (row, other) => row && other && row.time === other.time && samePosition(row.spot, other.spot);

// 老版备选按楼层和序号存储。只有调用方认出同一版本，且重建的旧键与这条记录吻合才可使用。
function legacyId(records, fallback) {
    if (!records || !fallback) return null;
    let found = null;
    for (const [id, entry] of records) {
        if (found && !newer(entry, records.get(found))) continue;
        const spot = position(entry.spot);
        const keys = fallback.alternates?.(spot) ?? [fallback(spot)];
        if (keys.some(key => typeof key === 'string' && key && hash(key) === id)) found = id;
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
        const spot = position(entry?.spot, true);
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
    if (strict && JSON.stringify({ format: FORMAT, device: file.device, rows: [...records] }) !== JSON.stringify(file)) return null;
    return records;
}

// 普通 HTTP 下可能没有 Web Locks。用短事务领取同源锁，等待网络时不占用数据库事务。
// 库里不存进度。过期后另一页可接手，迟到的释放操作不能删掉新所有者的锁。
function openLocks() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open('st-chat-reading-locks', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('owners');
        request.onerror = () => reject(request.error);
        request.onsuccess = () => resolve(request.result);
    });
}

function lease(db, prefix, owner, release = false) {
    return new Promise((resolve, reject) => {
        const tx = db.transaction('owners', 'readwrite');
        const store = tx.objectStore('owners');
        const request = store.get(prefix);
        let acquired = false;
        request.onsuccess = () => {
            const last = request.result;
            if (release) {
                if (last?.owner === owner) store.delete(prefix);
                return;
            }
            const now = globalThis.performance?.timeOrigin != null ? performance.timeOrigin + ticks() : Date.now();
            if (last?.until > now && last.until <= now + LEASE_MS) return;
            acquired = true;
            store.put({ owner, until: now + LEASE_MS }, prefix);
        };
        tx.oncomplete = () => resolve(acquired);
        tx.onabort = () => reject(tx.error);
    });
}

// 清理和上传共用同账号的锁。等待清理的标签页拿到锁后还会复查本机缓存。
async function exclusive(prefix, signal, task) {
    let acquired = false;
    try {
        const locks = globalThis.navigator?.locks;
        if (locks) return await locks.request(prefix, { signal }, () => {
            acquired = true;
            return task(signal);
        });
    } catch (error) {
        if (acquired || signal.aborted) throw error;
        // 部分浏览器或非安全上下文没有可用的 Web Locks。
    }
    let db;
    try {
        if (globalThis.indexedDB) db = await openLocks();
    } catch {
        // 存储被浏览器彻底禁用时仍允许本页使用独立的随机设备编号。
    }
    if (!db) return task(signal);
    const owner = newDevice();
    try {
        while (!signal.aborted) {
            const lifetime = AbortSignal.timeout(LEASE_MS);
            if (await lease(db, prefix, owner)) {
                try {
                    signal.throwIfAborted();
                    return await task(AbortSignal.any([signal, lifetime]));
                } finally {
                    await lease(db, prefix, owner, true);
                }
            }
            await new Promise(resolve => setTimeout(resolve, 125));
        }
        signal.throwIfAborted();
    } finally {
        db.close();
    }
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
    // 旧标签若在持锁时关闭，仍给本次清理留出等待锁过期的时间。
    if (prefix) await exclusive(prefix, AbortSignal.timeout(LEASE_MS + 1000), () => clearAccount(prefix));
}

/**
 * 只收发阅读位置，不在后台轮询或滚动页面。
 * @param {{remember: boolean, sync: boolean}} settings 阅读选项
 * @param {AbortSignal} signal 停用扩展时取消请求和排队中的保存
 */
export function createSync(settings, signal) {
    const handle = accountHandle();
    const prefix = namespace(handle);
    const enabled = () => prefix && !signal.aborted && settings.remember && accountHandle() === handle;
    const linked = () => enabled() && settings.sync;
    // 每次翻页仍核对当前账号。只在本实例复用聊天与备选这两个高频键的摘要。
    const ids = new Map();
    function positionId(key) {
        if (!ids.has(key)) {
            if (ids.size === 2) ids.clear();
            ids.set(key, hash(key));
        }
        return ids.get(key);
    }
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
    // 迁移和改名可能只凭一次远端读取排队。用来源键和旧位置的摘要标记这种副本，
    // 刷新页面或交给另一个标签页保存时，也不能把它升级为一次主动翻页。
    const derived = new WeakMap();

    // 缓存还包含别的设备读到的位置和关闭同步时的记录，不能拿整份缓存补传。
    // 待传标记和对应行一起写入同一个本机键。只有设备、摘要和操作时间都相符才可恢复。
    function queued(stored, rows) {
        const result = new Map();
        if (!linked() || stored?.device !== device || !Array.isArray(stored.pending) || stored.pending.length > MAX_SPOTS) return result;
        for (const pair of stored.pending) {
            if (!Array.isArray(pair)) continue;
            const entry = rows.get(pair[0]);
            if (!entry || entry.time !== pair[1]) continue;
            if (pair.length > 3) {
                const origin = pair[3];
                if (!Array.isArray(origin) || origin.length !== 2
                    || !origin.every(value => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value))) continue;
                derived.set(entry, origin);
            }
            result.set(pair[0], entry);
            if (pair[2] === 1) calibrated.add(entry);
        }
        return result;
    }

    const pending = queued(state, cache);
    let own, reading, saving, fixing, saveTimer, cacheTimer, opening, foreground;
    const batches = new WeakMap();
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
        ids.clear();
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
            } else if (pending.has(id) && !other.has(id) && !newer(previous, entry)) {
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
            const markers = Array.from(pending, ([id, entry]) => {
                const marker = [id, entry.time, Number(calibrated.has(entry))];
                if (derived.has(entry)) marker.push(derived.get(entry));
                return marker;
            });
            const data = JSON.stringify({ device, offset: now() - Date.now(), rows: [...cache], pending: markers });
            localStorage.setItem(prefix, data);
            serialized = data;
            dirty = false;
        } catch {
            console.warn('[st-chat-reading] Cannot save browser cache');
        }
    }

    function remember(id, entry, defer = false) {
        cache.set(id, entry);
        if (cache.size > MAX_SPOTS) cache = newest(cache);
        dirty = true;
        if (defer) return;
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
        const data = btoa(JSON.stringify({ format: FORMAT, device, rows: [...records] }));
        const response = await request('/api/files/upload', active, { name, data }, true);
        if ((await response.json()).path !== filePath(name)) throw new Error('Invalid upload response');
    }

    // 旧版写进未来的记录一旦进入容差范围，就会再次压过后来读到的位置。
    // 锁内重读本设备的原文件，只改仍然完全相同的异常行，不从本机缓存补入任何内容。
    function fixFuture(name, affected, active) {
        if (fixing) return;
        const valid = () => !active.aborted && linked() && clockKnown && filename() === name && !resetting();
        async function repair(guard) {
            reconcile();
            if (!valid()) return;
            const ticket = revision;
            const records = await download(name, prefix, guard, true);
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
            if (changed) await upload(name, records, guard);
            if (valid()) own = newest(merge(new Map(), records, now() + FUTURE_MS));
        }
        // 若这次读取由保存触发，等保存交还锁再校正。失败后等下次正常读取，不重试或轮询。
        fixing = Promise.resolve(saving).then(() => valid() && exclusive(prefix, active, repair)).catch(() => {
            if (valid()) console.warn('[st-chat-reading] Cannot correct position time');
        }).finally(() => { fixing = null; });
    }

    // 只在设备文件消失时丢弃其旧副本。本机阅读位置和独立待传的操作仍可保留。
    function checkDevice(names, name) {
        const missing = !names.includes(name);
        const limited = missing && names.length >= MAX_DEVICES;
        if (limited && !atLimit) console.warn('[st-chat-reading] Device limit reached');
        atLimit = limited;
        if (missing) own = limited ? null : new Map();
        return missing;
    }

    async function load(review, view, readOnly) {
        if (resetting()) return null;
        const account = lifetime();
        const active = view ? AbortSignal.any([account, view.controller.signal]) : account;
        const name = filename();
        const ticket = revision;
        const valid = () => ticket === revision && linked() && !active.aborted;
        // 另一轮保存、校时或迁移已经接管本机文件时，前台仍能读新进度，
        // 但不能用先前下载的文件覆盖现在的上传底稿。
        const before = own;
        const managesFile = () => !readOnly && before === own;
        const queuedBefore = new Map(pending);
        let trusted = false;
        let affected, deviceRows;
        const names = await list(prefix, active, time => {
            if (!valid() || !managesFile()) return;
            calibrate(time);
            trusted = true;
        });
        if (!valid()) return null;
        const origins = review && new WeakMap();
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
                deviceRows = records;
            }
            if (origins) for (const row of records.values()) origins.set(row, file);
            merge(result, records, ceiling);
            return true;
        }));
        if (!valid()) return null;
        if (!managesFile()) return result;
        const missing = checkDevice(names, name);
        if (review && !missing) own = null;
        if (deviceRows) {
            suspect = affected;
            own = newest(merge(own ?? new Map(), deviceRows, now() + FUTURE_MS));
        }
        if (trusted && affected?.size) fixFuture(name, affected, account);
        if (files.some(file => file.status === 'rejected')) console.warn('[st-chat-reading] Incomplete file read');
        // 断网前的旧操作不能抢回另一端后来读到的位置。响应途中刚发生的手势留给下一次同步。
        for (const [id, entry] of queuedBefore) {
            const latest = result.get(id);
            if (entry !== pending.get(id) || !latest || newer(entry, latest)) continue;
            pending.delete(id);
            remember(id, latest);
        }
        // 清理可能发生在首次读取的响应返回之前。上传派生副本时要从头核对原记录，
        // 不能只看同名文件是否还在。网络不完整时留待下次，独立的真实操作仍可保存。
        if (review && files.length === names.length && files.every(file => file.status === 'fulfilled' && file.value)) {
            for (const [id, entry] of queuedBefore) {
                const origin = derived.get(entry);
                if (!origin || pending.get(id) !== entry) continue;
                if (matchesSource(id, entry, result)) {
                    review.set(entry, origins.get(result.get(origin[0])));
                } else {
                    pending.delete(id);
                    dirty = true;
                }
            }
            persist();
        }
        return result;
    }

    function snapshot(review, view) {
        if (!view && reading) {
            // 改名、保存已经借用了这次读取。下一次切回可并行取新进度，不能取消它。
            if (foreground?.promise === reading) foreground.shared = true;
            return reading;
        }
        const readOnly = Boolean(view && (reading || saving || fixing));
        const task = load(review, view, readOnly).catch(() => {
            if (linked() && !view?.controller.signal.aborted) console.warn('[st-chat-reading] Sync unavailable');
            return null;
        }).finally(() => {
            if (reading === task) reading = null;
            if (foreground === view) foreground = null;
        });
        if (!readOnly) reading = task;
        return task;
    }

    // 迁移只复制明确核验过的旧记录，沿用阅读时间。关闭同步期间读过的内容
    // 可以继续留在本机，不能因为升级或改名就变成一次新的上传。
    function copyRecord(original, id, source, records, raw = source.spot) {
        if (source.time <= (cache.get(id)?.time ?? 0) || source.time <= (records?.get(id)?.time ?? 0)) return;
        const spot = position(raw, true);
        if (!spot) return;
        const entry = { spot, time: source.time };
        remember(id, entry);
        pending.delete(id);
        const verified = sameRow(source, records?.get(original));
        if (linked() && (pending.get(original) === source || verified)) {
            const origin = verified ? [original, hash(JSON.stringify(source.spot))] : derived.get(source);
            if (origin) derived.set(entry, origin);
            if (verified || calibrated.has(source)) calibrated.add(entry);
            pending.set(id, entry);
            clearTimeout(saveTimer);
            saveTimer = setTimeout(flush, SAVE_DELAY);
        }
        return entry;
    }

    function local(key, fallback = null, records) {
        if (!enabled() || !key) return null;
        reconcile();
        return lookup(positionId(key), fallback, records);
    }

    // read 已在网络响应之后核对过同源标签页，同一轮取值无需再读整份本机存档。
    function lookup(id, fallback, records) {
        let entry = cache.get(id);
        if (!entry && fallback) {
            const original = legacyId(cache, fallback);
            entry = cache.get(original);
            // 同步开启时复用本次网络读取，避免用本机旧值抢在另一台设备的新阅读记录之前。
            if (entry && (!linked() || records !== undefined) && !resetting()) {
                const upgraded = fallback.upgrade?.(position(entry.spot));
                if (upgraded) entry = copyRecord(original, id, entry, records, upgraded) ?? entry;
            }
        }
        return entry ? { time: entry.time, spot: position(entry.spot) } : null;
    }

    // 只合并同一次交接的通用键与备选键。前一次打开或切回发出的请求，
    // 即使尚未返回，也可能已经拍到了另一端上次翻页之前的位置。
    function startView() {
        if (foreground) {
            foreground.superseded = true;
            if (!foreground.shared) {
                foreground.controller.abort();
                if (reading === foreground.promise) reading = null;
            }
        }
        const view = foreground = { controller: new AbortController() };
        view.promise = snapshot(null, view);
        return view;
    }

    // 自动打开或切换聊天时与宿主读取历史并行。首次读取立即认领预取，不等应答。
    function prefetch() {
        if (!linked()) return;
        reconcile();
        if (!resetting()) opening = { time: ticks(), view: startView() };
    }

    function viewFor(batch) {
        const shared = batches.get(batch);
        if (shared) return shared;
        const initial = opening;
        opening = null;
        if (!batch && !initial) return null;
        const view = initial && (!batch || batch.opening) && ticks() - initial.time < 1500 ? initial.view : startView();
        if (batch) batches.set(batch, view);
        return view;
    }

    async function read(key, fallback = null, batch = null) {
        if (!linked() || !key) return local(key, fallback);
        reconcile();
        const active = connection.signal;
        const primary = positionId(key);
        const before = cache.get(primary);
        const previous = fallback && !before ? new Map(cache) : null;
        const view = viewFor(batch);
        const records = await (view?.promise ?? snapshot());
        reconcile();
        if (view?.superseded || !enabled()) return null;
        if (active.aborted) return lookup(primary, fallback);
        let id = primary;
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
        return lookup(primary, fallback, records);
    }

    // 宿主确认改名后只迁移给定的通用键与备选键。一次核对整批，保留真实阅读时间。
    // 本机缓存可能含关闭同步期间的活动，只有已排队或能在酒馆核实的原记录可以上传。
    async function copy(pairs, isCurrent = () => true) {
        if (!enabled() || !pairs?.length || !isCurrent()) return;
        reconcile();
        if (resetting()) return;
        const active = connection.signal;
        const online = linked();
        const records = online ? await snapshot() : null;
        reconcile();
        if (active.aborted || !enabled() || online !== linked() || resetting() || !isCurrent()) return;
        for (const { from, to, accept } of pairs) {
            if (!from || !to || from === to) continue;
            const original = hash(from);
            const id = hash(to);
            const remote = records?.get(original);
            let source;
            for (const row of [cache.get(original), remote]) {
                if (row && newer(row, source) && accept(position(row.spot))) source = row;
            }
            if (source) copyRecord(original, id, source, records);
        }
    }

    function record(id, spot, firstView, online, defer = false) {
        const instant = now();
        const previous = cache.get(id)?.time ?? 0;
        const time = previous > instant + FUTURE_MS ? instant : Math.max(instant, previous + 1);
        const entry = { spot, time: firstView ? FIRST_VIEW : time };
        remember(id, entry, defer);
        if (!online) return entry.time;
        if (firstView || clockKnown) calibrated.add(entry);
        pending.set(id, entry);
        if (pending.size > MAX_SPOTS) {
            for (const key of pending.keys()) if (!cache.has(key)) pending.delete(key);
        }
        return entry.time;
    }

    // 同一帧的通用键和备选键只核对一次本机缓存，最后一起安排保存。
    // 共享只读位置，向外返回时由 position 复制。时间、校时和待传状态仍各自独立。
    function write(key, raw, firstView = false, variant = null) {
        if (!enabled() || !key) return;
        reconcile();
        if (resetting()) return;
        opening = null;
        const spot = position(raw, true);
        if (!spot) return;
        const id = positionId(key);
        if (firstView && cache.has(id)) return cache.get(id).time;
        const alternate = !firstView && variant && variant !== key ? positionId(variant) : null;
        const online = linked();
        const time = record(id, spot, firstView, online, Boolean(alternate));
        if (alternate) record(alternate, spot, false, online);
        if (online) {
            clearTimeout(saveTimer);
            saveTimer = setTimeout(flush, SAVE_DELAY);
        } else pending.clear();
        return time;
    }

    function matchesSource(id, entry, rows) {
        const [key, digest] = derived.get(entry);
        const source = rows.get(key);
        return source?.time === entry.time && hash(JSON.stringify(source.spot)) === digest
            && entry.time > (rows.get(id)?.time ?? 0);
    }

    // 清理后原设备可能用同一个文件名保存另一条聊天。只为待迁移的来源再读一次，
    // 同一文件的多个备选合并核对。读不到和明确已经删除要分开处理。
    async function confirmSources(review, active) {
        const files = new Map(Array.from(review.values(), name => [name, null]));
        await Promise.allSettled([...files.keys()].map(async name => {
            files.set(name, await download(name, prefix, active));
        }));
        return files;
    }

    async function commit(active) {
        if (active.aborted || !linked()) return;
        persist(true);
        if (!pending.size) return;
        const review = new Map();
        if ([...pending.values()].some(entry => derived.has(entry))) {
            if (reading) await reading;
            if (active.aborted || !linked() || !pending.size) return;
            if (!await snapshot(review)) return;
        } else if (!own) {
            await snapshot();
        }
        if (!own || active.aborted || !linked() || !pending.size) return;
        const carriesOld = ([id, row]) => {
            const next = pending.get(id);
            return !next || derived.has(next) || newer(row, next);
        };
        if (review.size || own.size > pending.size || [...own].some(carriesOld)) {
            // 另一浏览器清理数据不会触发本页的 storage 事件。只有准备把旧行带回文件时
            // 才复核一次文件列表。上面复用的读取也可能在清理前就开始了。
            const name = filename();
            const sources = review.size ? await confirmSources(review, active) : new Map();
            const names = await list(prefix, active);
            reconcile();
            if (active.aborted || !linked() || name !== filename() || !pending.size) return;
            for (const [id, entry] of pending) {
                const file = review.get(entry);
                if (!file) continue;
                const current = sources.get(file);
                if (names.includes(file) && !current) {
                    review.delete(entry);
                } else if (!current || !names.includes(file) || !matchesSource(id, entry, current)) {
                    pending.delete(id);
                    dirty = true;
                }
            }
            persist();
            if (checkDevice(names, name)) {
                // 清理前启动的旧读取不能在下一次翻页时把这些行合并回来。
                revision++;
                opening = reading = null;
                suspect.clear();
            } else if (sources.has(name)) {
                const file = sources.get(name);
                if (!file) {
                    own = null;
                    return;
                }
                for (const [id, row] of file) {
                    if (isFuture(row.time) || sameRow(row, suspect.get(id))) row.time = FIRST_VIEW;
                }
                own = file;
            } else if (!own) {
                await snapshot();
            }
        }
        if (!own || active.aborted || !linked() || !pending.size) return;
        const name = filename();
        // 只上传这台浏览器主动写过的记录。别的设备和仅本机保存的记录都不跟着走。
        const batch = new Map([...pending].filter(([, entry]) => !derived.has(entry) || review.has(entry)));
        if (!batch.size) return;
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
        saving = exclusive(prefix, active, commit).catch(() => {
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
    return { local, read, write, copy, flush, prefetch, isFuture };
}
