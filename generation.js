import { conversation, latest } from './anchors.js';

const context = () => SillyTavern.getContext();
const isReply = type => !type || ['normal', 'regenerate', 'swipe', 'continue'].includes(type);

export function trackGeneration(reader, settings) {
    let turn;
    let group = false;
    let frame;

    function cancel() {
        if (frame != null) cancelAnimationFrame(frame);
        frame = null;
        turn = null;
        group = false;
    }

    function start(type, options, dryRun) {
        if (dryRun || !isReply(type)) return;
        const key = conversation(context());
        // 群聊每位成员、自动续写和工具调用都可能再次触发生成。
        // 自动续写可能隔着一次异步保存，上一轮的帧此时已经结束。
        const moved = (turn?.key === key && (group || type === 'continue' || !turn.ended) && turn.moved)
            || (type === 'continue' && reader.isReading());
        if (frame != null) cancelAnimationFrame(frame);
        frame = null;
        reader.beforeGeneration();
        turn = key ? { key, moved, rendered: null, ended: false } : null;
    }

    function groupStart({ type }) {
        if (!isReply(type)) return;
        start(type);
        group = true;
    }

    function manual() {
        if (turn) turn.moved = true;
    }

    function stopped() {
        cancel();
        reader.settleGeneration();
    }

    // 流式可能先 ENDED 再 RENDERED，非流式反过来。停止按钮也会发 ENDED。
    function schedule() {
        if (!turn || group || !turn.ended || turn.rendered == null || frame != null) return;
        frame = requestAnimationFrame(() => {
            frame = null;
            const c = context();
            const id = turn.rendered;
            const item = c.chat[id];
            const last = latest(document.getElementById('chat'));
            const matches = turn.key === conversation(c) && id === c.chat.length - 1
                && item && !item.is_user && !item.is_system && last?.getAttribute('mesid') === String(id);
            const shouldMove = matches && !settings.steady && settings.after && !turn.moved && !c.streamingProcessor?.isStopped;
            const moved = turn.moved;
            cancel();
            if (matches) reader.generated(moved);
            if (shouldMove) reader.showReply();
        });
    }

    function rendered(id, type) {
        if (!turn || type === 'first_message' || type === 'quiet' || type === 'impersonate') return;
        if (context().streamingProcessor?.isStopped) return stopped();
        turn.rendered = Number(id);
        schedule();
    }

    function ended() {
        if (!group) reader.settleGeneration();
        if (!turn) return;
        if (context().streamingProcessor?.isStopped) return stopped();
        turn.ended = true;
        schedule();
    }

    function groupEnd() {
        group = false;
        ended();
    }

    return { start, groupStart, groupEnd, rendered, ended, stopped, manual, cancel };
}
