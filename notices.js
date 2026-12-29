const table = 'st-memory-enhancement';
const version = '2.2.20';
const muted = 'st-cr-table-notice';
const messages = new Map([
    ['独立填表完成！', 'toast-success'],
    ['表格已恢复到上一版本。', 'toast-success'],
    ['已选择“一直选是”，操作将在后台自动执行...', 'toast-info'],
]);

// 表格的 consoleMessageToEditor 没有给通知附加来源。只认这一版的纯文字短提示，
// 保留带标题、链接、按钮、进度条的通知，以及同文字的错误和警告。
function matches(toast) {
    if (toast.tagName !== 'DIV' || toast.childNodes.length !== 1 || toast.getAttribute('aria-live') !== 'polite') return false;
    const message = toast.firstElementChild;
    if (message?.tagName !== 'DIV' || message.className !== 'toast-message' || message.childNodes.length !== 1) return false;
    if (message.firstChild.nodeType !== Node.TEXT_NODE || message.attributes.length !== 1) return false;
    const kind = messages.get(message.textContent);
    if (!kind || toast.onclick || ![null, 'status'].includes(toast.getAttribute('role'))) return false;
    const classes = toast.classList;
    return classes.contains('toast') && classes.contains(kind) && classes.contains('interactable')
        && classes.length === (classes.contains(muted) ? 4 : 3);
}

/**
 * 只在主界面收起表格后台通知，保留酒馆原有的消失计时与事件。
 * @param {{ silent: boolean }} settings 阅读选项
 * @param {AbortSignal} signal 扩展生命周期
 * @returns {Function} 修改静默选项后重新检查
 */
export function guardNotices(settings, signal) {
    const installed = SillyTavern.getContext().getExtensionManifest?.(table)?.version === version;
    const hidden = new Set();
    let container;
    const body = new MutationObserver(attach);
    const notices = new MutationObserver(inspect);

    function inspect() {
        const c = SillyTavern.getContext();
        const options = c.powerUserSettings?.muyoo_dataTable ?? c.extensionSettings?.muyoo_dataTable;
        const active = settings.silent === true && !signal.aborted && container?.parentElement === document.body
            && window.stMemoryEnhancement?.VERSION === version && c.chatId
            && options?.step_by_step === true && options.isExtensionAble !== false
            && !c.extensionSettings?.disabledExtensions?.includes('third-party/' + table);
        for (const toast of hidden) {
            if (active && toast.parentElement === container && matches(toast)) continue;
            toast.classList.remove(muted);
            hidden.delete(toast);
        }
        if (!active) return;
        for (const toast of container.children) {
            if (!matches(toast) || hidden.has(toast)) continue;
            hidden.add(toast);
            toast.classList.add(muted);
        }
    }

    // toastr 在最后一条消失时会移除容器，酒馆打开对话框时也会把它搬进去。
    function attach() {
        const node = document.getElementById('toast-container');
        const next = node?.parentElement === document.body ? node : null;
        if (container === next) return;
        notices.disconnect();
        container = next;
        if (container) notices.observe(container, {
            childList: true, subtree: true, characterData: true, attributeFilter: ['class', 'role', 'aria-live', 'onclick'],
        });
        inspect();
    }

    function refresh() {
        if (installed && settings.silent === true && !signal.aborted) {
            body.observe(document.body, { childList: true });
            attach();
        } else {
            body.disconnect();
            notices.disconnect();
            container = null;
            for (const toast of hidden) toast.classList.remove(muted);
            hidden.clear();
        }
    }

    signal.addEventListener('abort', refresh, { once: true });
    refresh();
    return refresh;
}
