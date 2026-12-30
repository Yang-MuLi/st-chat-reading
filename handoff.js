import { identify } from './anchors.js';

/** 编辑、输入、生成或弹窗期间，前台接手不能抢走滚动和焦点。 */
export function canResume(c) {
    const editor = document.activeElement;
    return !document.hidden && !c.isGenerating() && !document.getElementById('send_textarea')?.value
        && !c.chatInput?.getFiles()?.length && !editor?.isContentEditable
        && !document.querySelector('#curEditTextarea, #chat .reasoning_edit_textarea, dialog[open]')
        && !document.getElementById('dialogue_del_mes')?.getClientRects().length;
}

/** 只保留当前会话元数据的内存摘要。原生重载会取消排队中的保存，不能只看 isChatSaving。 */
export function metadataStamp(c) {
    try {
        return SillyTavern.libs.sha256(JSON.stringify(c.chatMetadata ?? {}));
    } catch {
        return null;
    }
}

/** 新楼与当前聊天必须严格匹配，不能用普通编辑后的近似段落回退。 */
export function exactMatch(spot, list) {
    const actual = identify(spot, list);
    return actual && spot.stamp === actual.stamp && spot.mark === actual.mark && spot.swipe === actual.swipe
        && (spot.branch == null || spot.branch === actual.branch)
        && (spot.textHint == null || spot.textHint === actual.textHint);
}

// 对有备选、附件、表格或其他扩展数据的消息也做完整核对。原生渲染会补默认的单个备选。
function compatible(local, saved) {
    if (!saved) return false;
    for (const key of new Set([...Object.keys(local), ...Object.keys(saved)])) {
        if (JSON.stringify(local[key]) === JSON.stringify(saved[key])) continue;
        if (key === 'swipe_id' && (local[key] ?? 0) === (saved[key] ?? 0)) continue;
        if (!saved.swipes && local.swipes?.length === 1 && local.swipes[0] === local.mes) {
            if (key === 'swipes') continue;
            if (key === 'swipe_info' && local.swipe_info?.length === 1) {
                const info = local.swipe_info[0];
                if (info && Object.keys(info).every(k => JSON.stringify(info[k]) === JSON.stringify(local[k]))) continue;
            }
        }
        return false;
    }
    return true;
}

function mightInitializeTable(c, list) {
    // 2.2.20 在没有实际数据行时会重建模板并保存，不能因设备交接触发这次写入。
    if (!window.stMemoryEnhancement?.VERSION || c.extensionSettings?.disabledExtensions?.includes('third-party/st-memory-enhancement')) return false;
    return !list.some(m => Object.values(m.hash_sheets ?? {}).some(sheet => Array.isArray(sheet) && sheet.length > 1));
}

/**
 * 只为已切回前台、进度超出本地历史的旧页面核对新增消息。平时不轮询、不代替酒馆保存。
 * @param {object} spot 另一端阅读的记录
 * @param {AbortSignal} signal 扩展生命周期
 * @param {Function} current 核对会话和阅读意图
 * @param {?string} baseline 上次加载后元数据的摘要
 * @returns {Promise<boolean>} 是否允许酒馆重新读取同一聊天
 */
export async function canCatchUp(spot, signal, current, baseline) {
    let c = SillyTavern.getContext();
    if (!spot || !c.chatId || !c.chat.length || !current() || !canResume(c)) return false;
    try {
        const core = await import('/script.js');
        const safe = () => current() && canResume(c) && core.reloadChatMutex && !core.reloadChatMutex.isBusy
            && !core.isChatLoading && !core.isChatSaving && !core.chatLoadFailed;
        if (!safe()) return false;
        const group = c.groupId != null;
        const owner = c.characters[c.characterId];
        if (!group && !owner?.avatar) return false;
        const body = group ? { id: c.chatId } : { file_name: c.chatId, avatar_url: owner.avatar };
        const response = await fetch(group ? '/api/chats/group/get' : '/api/chats/get', {
            method: 'POST', headers: c.getRequestHeaders(), body: JSON.stringify(body),
            mode: 'same-origin', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
            signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
        });
        if (!response.ok || !safe()) return false;
        const list = await response.json();
        // 请求期间插件可能通过 updateChatMetadata 整体替换元数据，必须重新取上下文。
        c = SillyTavern.getContext();
        if (!Array.isArray(list) || !safe()) return false;
        const header = (!group || Object.hasOwn(list[0] ?? {}, 'chat_metadata')) && list.shift();
        const integrity = header?.chat_metadata?.integrity;
        if (integrity && c.chatMetadata?.integrity && integrity !== c.chatMetadata.integrity) return false;
        if (list.length <= c.chat.length || list.length < (spot.count ?? 0) || !exactMatch(spot, list)) return false;
        if (list.slice(c.chat.length).some(item => typeof item?.mes !== 'string')) return false;
        if (mightInitializeTable(c, list)) return false;
        const stamp = metadataStamp(c);
        if (!stamp || (stamp !== baseline && stamp !== metadataStamp({ chatMetadata: header?.chat_metadata }))) return false;
        return c.chat.every((item, index) => compatible(item, list[index]));
    } catch {
        if (!signal.aborted) console.warn('[st-chat-reading] Could not confirm newer messages');
        return false;
    }
}
