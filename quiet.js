import { attachBlockContext, blockKey, conversation, crossing, identify, latest, lineDelta, linePosition, matchSpot, messageAt, resolveBlock, visibleLine } from './anchors.js';

const MAX_WAIT = 6000;
const FRAME_WAIT = 5000;
const FRAME_MOUNT_WAIT = 1500;
const FRAME_SETTLE = 260;
const FRAME_MAX_NODES = 600;
const FRAME_MAX_CSS = 200_000;
const FRAME_MAX_IMG = 512;
const FRAME_CACHE_LIMIT = 48;
const FRAME_CACHE_PIXELS = 4_000_000;
const FRAME_BATCH = 3;
const BATCH = 48;
const LOCAL_STYLES = /\/(?:style|st-tailwind|toggle-dependent|mobile-styles|user|fontawesome\.min|solid\.min|bright\.min|guards)\.css$/;
const VUE_SCOPED = /\[data-v-[0-9a-f]+\]/;
const UNSAFE_CSS = /^@import|image-set\s*\(|:host/i;
// 仅放行样式中内联的 base64 静态图片数据（如主题图标遮罩），不产生任何网络请求或脚本执行。
const SAFE_DATA_URL = /url\(\s*(?:"data:image\/(?:svg\+xml|png|jpe?g|webp|gif|avif);base64,[A-Za-z0-9+/=\s]+"|'data:image\/(?:svg\+xml|png|jpe?g|webp|gif|avif);base64,[A-Za-z0-9+/=\s]+'|data:image\/(?:svg\+xml|png|jpe?g|webp|gif|avif);base64,[A-Za-z0-9+/=]+)\s*\)/gi;
const TEXT_TAGS = /^(?:div|span|p|br|hr|a|i|b|em|strong|u|s|small|q|sub|sup|code|pre|blockquote|h[1-6]|ol|ul|li|dl|dt|dd|table|thead|tbody|tfoot|tr|td|th|caption|details|summary|mark|ruby|rt|rp|del|ins|kbd|wbr|section|article|figure|figcaption|font)$/;
const FRAME_TAGS = /^(?:div|span|p|br|hr|a|i|b|em|strong|u|s|small|q|sub|sup|code|pre|blockquote|h[1-6]|ol|ul|li|dl|dt|dd|table|thead|tbody|tfoot|tr|td|th|caption|details|summary|mark|ruby|rt|rp|del|ins|kbd|wbr|section|article|aside|nav|main|header|footer|figure|figcaption|font|button|label|input)$/;
const DISPLAY_ATTRS = /^(?:class|id|hidden|open|dir|lang|start|colspan|rowspan|is_user|is_system|ch_name|bookmark_link|data-has-content|data-state|data-media-display|data-reasoning-state)$/;
const FRAME_ATTRS = /^(?:class|id|role|hidden|open|dir|lang|start|colspan|rowspan|type|checked|disabled|aria-checked|aria-expanded|aria-pressed|aria-hidden|aria-label|data-[a-z0-9_-]+)$/i;
const FRAME_DATA_ATTR = /^data-(?!stcr-|th-)[a-z0-9_-]+$/i;
// 仅保留不影响安全边界的纯显示与排版内联样式，避免静默画面剥离行距/字距/段距造成间距跳变。
const DISPLAY_STYLES = [
    'display', 'visibility', 'opacity', 'color', 'width', 'height', 'maxWidth', 'maxHeight', 'minWidth', 'minHeight',
    'fontSize', 'fontWeight', 'fontStyle', 'lineHeight', 'letterSpacing', 'wordSpacing',
    'textAlign', 'textIndent', 'whiteSpace', 'overflowWrap', 'wordBreak',
    'margin', 'marginTop', 'marginRight', 'marginBottom', 'marginLeft',
    'padding', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
    'borderWidth', 'borderTopWidth', 'borderBottomWidth', 'boxSizing',
    'gap', 'rowGap', 'columnGap', 'flexDirection', 'alignItems', 'justifyContent',
];

const hasUnsafeCss = css => UNSAFE_CSS.test(css) || (/url\s*\(/i.test(css) && /url\s*\(/i.test(css.replace(SAFE_DATA_URL, '')));
const rewriteCss = css => css
    .replace(/#chat(?![\w-])/g, '#st-cr-quiet-list')
    .replace(/(?<![\w.-])img\b/g, 'canvas')
    .replace(/(?<![\w.-])iframe(?![\w-])/gi, '[data-stcr-quiet-media="iframe"]');
const rewriteFrameCss = css => css
    .replace(/:root(?![\w-])/g, '.st-cr-frame-root')
    .replace(/(?<![\w.#-])html(?![\w-])/gi, '.st-cr-frame-root')
    .replace(/(?<![\w.#-])body(?![\w-])/gi, '.st-cr-frame-body')
    .replace(/(?<![\w.-])img\b/g, 'canvas');

function safeDecls(style) {
    if (!style?.cssText) return '';
    if (!hasUnsafeCss(style.cssText)) return style.cssText;
    const parts = [];
    for (let i = 0; i < style.length; i++) {
        const name = style[i];
        const value = style.getPropertyValue(name);
        if (!value || hasUnsafeCss(value)) continue;
        const priority = style.getPropertyPriority(name);
        parts.push(`${name}: ${value}${priority ? ' !' + priority : ''};`);
    }
    return parts.join(' ');
}

function collectRules(rule, out, rewrite, onImport) {
    if (onImport && onImport(rule)) return;
    const header = rule.selectorText ?? (rule.conditionText != null ? rule.cssText.slice(0, rule.cssText.indexOf('{')).trim() : null);
    if (!header) return;
    if (!rule.cssRules?.length) {
        if (!rule.selectorText) return;
        const decls = safeDecls(rule.style);
        if (decls) out.push(`${rewrite(header)} { ${decls} }`);
        return;
    }
    const inner = [];
    if (rule.selectorText) {
        const decls = safeDecls(rule.style);
        if (decls) inner.push(decls);
    }
    for (const child of rule.cssRules) collectRules(child, inner, rewrite, onImport);
    if (inner.length) out.push(`${rewrite(header)} {\n${inner.join('\n')}\n}`);
}

function isHeadStyle(style) {
    const node = style?.ownerNode;
    if (!node || style.href || style.disabled || node.localName !== 'style' || !document.head?.contains(node)) return false;
    return Boolean(node.id) || !VUE_SCOPED.test(node.textContent);
}

function styleSignature() {
    const parts = [];
    for (const style of document.styleSheets) {
        if (isHeadStyle(style)) parts.push(`${style.ownerNode.id}:${style.ownerNode.textContent}`);
    }
    const adopted = document.adoptedStyleSheets;
    if (adopted?.length) {
        for (let i = 0; i < adopted.length; i++) {
            if (adopted[i].disabled) continue;
            parts.push(`adopted:${i}`);
            // 主题切换可能只替换颜色，规则数不变。
            try {
                for (const rule of adopted[i].cssRules) parts.push(rule.cssText);
            } catch {
                // 不可读的样式与 viewStyles 一样跳过。
            }
        }
    }
    return parts.join('\0');
}

// 表格会在整个 document 里找 .last_mes 和表格 ID。影子树保留原生滚动，
// 又让任何查询真实消息的扩展都看不见旧楼层。只复用已加载的样式规则。
function viewStyles() {
    const sheet = new CSSStyleSheet();
    const rules = [];
    const onImport = rule => {
        if (!rule.styleSheet?.href?.endsWith('/guards.css')) return false;
        include(rule.styleSheet);
        return true;
    };
    function include(style) {
        if (style?.disabled) return;
        const isInlineHead = isHeadStyle(style);
        if (!isInlineHead) {
            if (!style.href) return;
            const url = new URL(style.href);
            if (url.origin !== location.origin || !LOCAL_STYLES.test(url.pathname)) return;
        }
        try {
            for (const rule of style.cssRules) collectRules(rule, rules, rewriteCss, onImport);
        } catch {
            // 跨域或尚未就绪的样式表不阻断静默画面。
        }
    }
    for (const style of document.styleSheets) include(style);
    if (document.adoptedStyleSheets) {
        for (const style of document.adoptedStyleSheets) {
            if (style?.disabled) continue;
            try {
                for (const rule of style.cssRules) collectRules(rule, rules, rewriteCss);
            } catch {
                // 跳过不可读的采用样式表。
            }
        }
    }
    // 兜底酒馆助手等外部扩展用 Tailwind hidden! 类隐藏的原始代码块，避免静默画面露出源码。
    rules.push('.hidden\\! { display: none !important; }');
    // 防止安卓浏览器 Font Boosting 在静默影子层与真实正文之间算出不同的文字缩放比例。
    rules.push(':where(#st-cr-quiet-list, .mes_text) { -webkit-text-size-adjust: 100%; text-size-adjust: 100%; }');
    rules.push('* { animation: none !important; transition: none !important; pointer-events: none !important; }');
    sheet.replaceSync(rules.join('\n'));
    return sheet;
}

// 卡片常用同一份主题。按实际规则复用过滤后的样式表，不缓存子文档或它的 CSSRule。
function frameSheet(doc, styles) {
    const lists = [], parts = [];
    let size = 0;
    for (const style of [...doc.styleSheets, ...(doc.adoptedStyleSheets ?? [])]) {
        if (style.disabled) continue;
        try {
            const list = style.cssRules;
            lists.push(list);
            if (size <= FRAME_MAX_CSS) {
                for (const rule of list) {
                    const text = rule.cssText;
                    size += text.length;
                    if (size > FRAME_MAX_CSS) break;
                    parts.push(text);
                }
            }
        } catch {
            // 跨域样式表不读取，也不重新请求。
        }
    }
    const key = size <= FRAME_MAX_CSS ? parts.join('\0') : null;
    if (styles.has(key)) return styles.get(key);
    const rules = [];
    size = 0;
    for (const list of lists) {
        for (const rule of list) {
            const before = rules.length;
            collectRules(rule, rules, rewriteFrameCss);
            for (let i = before; i < rules.length; i++) size += rules[i].length;
            if (size > FRAME_MAX_CSS) return null;
        }
    }
    rules.push('* { animation: none !important; transition: none !important; pointer-events: none !important; }');
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(rules.join('\n'));
    if (key !== null) {
        if (styles.size >= 8) styles.delete(styles.keys().next().value);
        styles.set(key, sheet);
    }
    return sheet;
}

// 仅处理由 watchMedia 登记的同源 srcdoc。快照不带脚本、事件、外部链接或嵌套框架。
function snapshotFrame(doc, styles) {
    try {
        if (!doc?.body || doc.readyState !== 'complete' || !doc.body.childElementCount) return null;
        const sheet = frameSheet(doc, styles);
        if (!sheet) return null;

        const root = document.createElement('div');
        root.className = 'st-cr-frame-root';
        copyFrameAttrs(doc.documentElement, root);
        const body = document.createElement('div');
        body.className = 'st-cr-frame-body';
        copyFrameAttrs(doc.body, body);
        root.append(body);

        let nodes = 0, pixels = 0;
        const canvases = [];
        const images = [];
        function cloneNodeSafe(source, parent) {
            if (nodes > FRAME_MAX_NODES) return;
            if (source.nodeType === Node.TEXT_NODE) return parent.append(source.data);
            if (source.nodeType !== Node.ELEMENT_NODE) return;
            const tag = source.localName;
            if (tag === 'img') {
                if (++nodes > FRAME_MAX_NODES) return;
                const canvas = document.createElement('canvas');
                copyFrameAttrs(source, canvas);
                if (source.complete && source.naturalWidth && source.naturalHeight) {
                    const scale = Math.min(1, FRAME_MAX_IMG / Math.max(source.naturalWidth, source.naturalHeight));
                    canvas.dataset.stcrSnapImg = '';
                    canvas.width = Math.max(1, Math.round(source.naturalWidth * scale));
                    canvas.height = Math.max(1, Math.round(source.naturalHeight * scale));
                    pixels += canvas.width * canvas.height;
                    images.push(source);
                    canvases.push(canvas);
                } else {
                    canvas.width = canvas.height = 0;
                }
                parent.append(canvas);
                return;
            }
            if (!FRAME_TAGS.test(tag)) return;
            if (++nodes > FRAME_MAX_NODES) return;
            const el = document.createElement(tag);
            copyFrameAttrs(source, el);
            if (tag === 'input') {
                if (source.checked) el.setAttribute('checked', '');
                if (source.value && source.type !== 'password') el.setAttribute('value', source.value);
            }
            parent.append(el);
            for (let child = source.firstChild; child; child = child.nextSibling) cloneNodeSafe(child, el);
        }
        for (let child = doc.body.firstChild; child; child = child.nextSibling) cloneNodeSafe(child, body);
        if (nodes > FRAME_MAX_NODES) return null;
        // 多图共用每张卡片的绘制预算，避免前几张大图用完像素后，后面的图全部留白。
        const scale = pixels > 1_000_000 ? Math.sqrt(1_000_000 / pixels) : 1;
        pixels = 0;
        for (let i = 0; i < canvases.length; i++) {
            const canvas = canvases[i];
            if (scale < 1) {
                canvas.width = Math.max(1, Math.floor(canvas.width * scale));
                canvas.height = Math.max(1, Math.floor(canvas.height * scale));
            }
            pixels += canvas.width * canvas.height;
            canvas.getContext('2d')?.drawImage(images[i], 0, 0, canvas.width, canvas.height);
        }
        return { sheet, root, canvases, pixels };
    } catch {
        return null;
    }
}

function copyFrameAttrs(source, target) {
    if (!source?.hasAttributes?.()) return;
    const attrs = source.attributes;
    for (let i = 0; i < attrs.length; i++) {
        const { name, value } = attrs[i];
        if (name === 'class') {
            if (value) target.className = target.className ? `${target.className} ${value}` : value;
        } else if (name === 'style') {
            const decls = safeDecls(source.style);
            if (decls) target.setAttribute('style', decls);
        } else if (FRAME_ATTRS.test(name)) {
            target.setAttribute(name, value);
        }
    }
}

function buildFrameCover(snap, box) {
    const cover = document.createElement('div');
    cover.dataset.stcrQuietFrame = '';
    cover.inert = true;
    cover.setAttribute('aria-hidden', 'true');
    Object.assign(cover.style, {
        width: box?.width || '100%', height: box?.height || '0px',
        display: box?.display || 'block', margin: box?.margin || '0',
        verticalAlign: box?.verticalAlign || '', cssFloat: box?.cssFloat || '',
        overflow: 'hidden', boxSizing: 'border-box', flex: 'none',
        contain: 'layout paint', pointerEvents: 'none',
    });
    if (snap) {
        const shadow = cover.attachShadow({ mode: 'open' });
        shadow.adoptedStyleSheets = [snap.sheet];
        const clone = snap.root.cloneNode(true);
        if (snap.canvases.length) {
            const dst = clone.querySelectorAll('canvas[data-stcr-snap-img]');
            for (let i = 0; i < snap.canvases.length; i++) {
                const src = snap.canvases[i];
                const out = dst[i];
                if (!out) break;
                out.width = src.width;
                out.height = src.height;
                out.getContext('2d')?.drawImage(src, 0, 0);
            }
        }
        shadow.append(clone);
    }
    return cover;
}

// 被移除后 iframe 等元素已量不到尺寸。只观察聊天里实际插入的媒体，
// 对普通媒体仅记布局；对同源 srcdoc 前端卡片额外缓存纯静态快照。
function watchMedia(chat) {
    const boxes = new WeakMap();
    const cards = new WeakMap();
    const styles = new Map();
    const frames = new Map();
    const cached = new Set();
    const visible = new Set(), nearby = new Set();
    const deferred = new Set();
    let wake = 0;
    let pixels = 0, task = 0, margin = -1;
    let screen, ahead, paused = document.hidden;

    function forget(state) {
        if (!cached.delete(state)) return;
        pixels -= state.card.snap.pixels;
        state.card.snap = null;
        state.card.dirty = true;
        state.observer.disconnect();
        state.events?.abort();
        state.events = null;
        deferred.delete(state);
    }

    function trim() {
        // 先淘汰最久未见的远处卡片。密集折叠栏超过预算时，屏内的每一张都保留。
        while (cached.size > FRAME_CACHE_LIMIT || pixels > FRAME_CACHE_PIXELS) {
            let victim;
            for (const state of cached) {
                if (state.visible) continue;
                if (!state.near) { victim = state; break; }
                victim ??= state;
            }
            if (!victim) break;
            forget(victim);
        }
    }

    function schedule() {
        if (!task && !paused && !document.hidden && (visible.size || nearby.size)) task = requestAnimationFrame(run);
    }

    function queue(state) {
        visible.delete(state);
        nearby.delete(state);
        if (state.visible || !state.near) {
            clearTimeout(state.warm);
            state.warm = 0;
        }
        if (paused || deferred.has(state) || !state.doc || state.sized === false || (!state.card.dirty && !state.checkStyle)) return;
        if (state.visible) visible.add(state);
        else if (state.near && !state.warm) nearby.add(state);
        schedule();
    }

    // 同一批变更共用一次唤醒，先把整批分好优先级。逐张设定时器会让外围卡片抢先一帧。
    function delay(state) {
        if (paused || (!state.visible && !state.near)) return;
        visible.delete(state);
        nearby.delete(state);
        deferred.add(state);
        if (wake) return;
        wake = setTimeout(() => {
            wake = 0;
            for (const item of deferred) {
                deferred.delete(item);
                queue(item);
            }
        }, 160);
    }

    function capture(state) {
        const { iframe, doc, card } = state;
        if (!chat.contains(iframe)) return untrackFrame(iframe);
        if (!doc || iframe.contentDocument !== doc || doc.readyState !== 'complete' || !iframe.hasAttribute('srcdoc')
            || !iframe.parentElement?.classList.contains('TH-render')) return;
        state.checkStyle = false;
        if (!card.dirty && card.snap) {
            // CSSOM 的 replaceSync 不发 DOM 变更通知。只复核样式，不重复克隆卡片。
            try {
                card.snap.sheet = frameSheet(doc, styles) ?? card.snap.sheet;
            } catch {
                // 复核失败沿用已过滤的样式。
            }
            return;
        }
        // 多图卡片可能很快用完像素预算。预取不能把刚滑出屏幕的邻居来回挤掉。
        if (!state.visible && !card.snap && (cached.size >= FRAME_CACHE_LIMIT || pixels >= FRAME_CACHE_PIXELS * 0.95)) {
            let cold = false;
            for (const item of cached) {
                if (!item.visible && !item.near) { cold = true; break; }
            }
            if (!cold) return;
        }
        const snap = snapshotFrame(doc, styles);
        card.dirty = false;
        state.watch();
        if (!snap) return;
        if (cached.delete(state)) pixels -= card.snap.pixels;
        card.snap = snap;
        pixels += snap.pixels;
        cached.add(state);
        trim();
        if (card.snap && !state.checked) {
            state.checked = true;
            state.checkStyle = true;
            delay(state);
        }
    }

    function run() {
        task = 0;
        if (paused || document.hidden) return;
        const until = performance.now() + 3;
        for (let i = 0; i < FRAME_BATCH && (visible.size || nearby.size); i++) {
            const batch = visible.size ? visible : nearby;
            const state = batch.values().next().value;
            batch.delete(state);
            capture(state);
            if (performance.now() >= until) break;
        }
        schedule();
    }

    function intersections(entries, key) {
        for (const { target, isIntersecting } of entries) {
            const state = frames.get(target);
            if (!state) continue;
            if (!chat.contains(target)) { untrackFrame(target); continue; }
            // 仅路过预取区的卡片不急着画。进入视口的当帧就取消这段等待。
            if (key === 'near' && isIntersecting && !state.near && !state.visible && !paused && state.card.dirty) {
                state.warm = setTimeout(() => {
                    state.warm = 0;
                    queue(state);
                }, 120);
            }
            state[key] = isIntersecting;
            if (key === 'visible' && isIntersecting && cached.delete(state)) cached.add(state);
            queue(state);
        }
        trim();
    }

    function setMargin(height) {
        const next = Math.ceil(height * 2);
        if (!screen || margin === next) return;
        margin = next;
        ahead?.disconnect();
        // 使用聊天区实际高度，横屏、分屏和软键盘收放后仍各预留两屏。
        ahead = new IntersectionObserver(entries => intersections(entries, 'near'), { root: chat, rootMargin: `${margin}px 0px` });
        for (const iframe of frames.keys()) ahead.observe(iframe);
    }

    function untrackFrame(iframe) {
        const state = frames.get(iframe);
        if (!state) return;
        frames.delete(iframe);
        visible.delete(state);
        nearby.delete(state);
        if (cached.delete(state)) pixels -= state.card.snap.pixels;
        screen?.unobserve(iframe);
        ahead?.unobserve(iframe);
        resize.unobserve(iframe);
        deferred.delete(state);
        clearTimeout(state.warm);
        iframe.removeEventListener('load', state.onLoad);
        state.events?.abort();
        if (state.observer?.takeRecords().length) state.card.dirty = true;
        state.observer?.disconnect();
        if (!frames.size) {
            resize.unobserve(chat);
            screen?.disconnect();
            ahead?.disconnect();
            screen = ahead = null;
            margin = -1;
        }
    }

    function trackFrame(iframe) {
        if (frames.has(iframe) || !iframe.hasAttribute('srcdoc') || !iframe.parentElement?.classList.contains('TH-render')) return;
        if (!frames.size && globalThis.IntersectionObserver) {
            screen = new IntersectionObserver(entries => intersections(entries, 'visible'), { root: chat });
            resize.observe(chat);
        }
        const card = { dirty: true, snap: null, source: null };
        const state = { iframe, card, visible: !screen, near: false };
        cards.set(iframe, card);
        frames.set(iframe, state);
        const changed = records => {
            if (card.dirty) return;
            if (Array.isArray(records)) {
                if (records.every(r => r.type === 'attributes' && r.oldValue === r.target.getAttribute(r.attributeName))) return;
                if (records.every(r => r.target === iframe)) {
                    state.checkStyle = true;
                    delay(state);
                    return;
                }
            }
            card.dirty = true;
            state.observer.disconnect();
            // 首次变更后只等一次。连续更新既不会每帧重建，也不能把更新一直往后推。
            delay(state);
        };
        state.watch = () => {
            const { doc } = state;
            state.observer ??= new MutationObserver(changed);
            state.observer.observe(doc, { childList: true, subtree: true, attributes: true, attributeOldValue: true, characterData: true });
            state.observer.observe(iframe, { attributeFilter: ['data-moonbell-oracle'], attributeOldValue: true });
            if (state.events) return;
            state.events = new AbortController();
            const options = { capture: true, signal: state.events.signal };
            doc.addEventListener('load', changed, options);
            doc.addEventListener('input', changed, options);
            doc.addEventListener('change', changed, options);
        };
        state.onLoad = () => {
            const doc = iframe.hasAttribute('srcdoc') ? iframe.contentDocument : null;
            if (state.doc === doc && card.snap) return;
            state.events?.abort();
            state.events = null;
            state.observer?.disconnect();
            forget(state);
            deferred.delete(state);
            state.doc = doc;
            state.checked = false;
            card.dirty = true;
            // 刚跳到远处就刷新时，观察器还没交付新视区。只弱引用同源文档，供旧画面按需补齐。
            card.source = doc && globalThis.WeakRef ? new globalThis.WeakRef(doc) : null;
            queue(state);
        };
        iframe.addEventListener('load', state.onLoad);
        screen?.observe(iframe);
        ahead?.observe(iframe);
        if (iframe.contentDocument?.readyState === 'complete') state.onLoad();
    }
    const resize = new ResizeObserver(entries => {
        for (const { target, borderBoxSize, contentRect } of entries) {
            if (target === chat) {
                setMargin(contentRect.height);
                continue;
            }
            if (!chat.contains(target)) {
                resize.unobserve(target);
                untrackFrame(target);
                continue;
            }
            const box = borderBoxSize?.[0];
            const style = getComputedStyle(target);
            const sized = Boolean(box?.inlineSize && box.blockSize && !['absolute', 'fixed'].includes(style.position));
            const state = frames.get(target);
            if (state && state.sized !== sized) {
                state.sized = sized;
                queue(state);
            }
            if (!sized) {
                boxes.delete(target);
                continue;
            }
            const horizontal = style.writingMode.startsWith('horizontal');
            boxes.set(target, {
                width: (horizontal ? box.inlineSize : box.blockSize) + 'px',
                height: (horizontal ? box.blockSize : box.inlineSize) + 'px',
                display: style.display.startsWith('inline') ? 'inline-block' : 'block',
                margin: style.margin, verticalAlign: style.verticalAlign, cssFloat: style.cssFloat,
            });
        }
    });
    const isWidget = node => node.localName.includes('-') && node.localName !== 'tablestatus';
    function observeTarget(node) {
        resize.observe(node);
        if (node.localName === 'iframe') trackFrame(node);
    }
    function inspect(node) {
        if (!(node instanceof HTMLElement) || !node.isConnected) return;
        const selector = 'iframe, video, audio, canvas';
        if (node.matches(selector) || isWidget(node)) observeTarget(node);
        else if (node.firstElementChild) {
            for (const child of node.querySelectorAll(selector)) observeTarget(child);
            // 仅顺手观察直接挂在消息块里的自定义组件（如内嵌控制栏），不深扫整棵正文树。
            const blocks = node.classList.contains('mes')
                ? [node.querySelector(':scope > .mes_block')]
                : node.classList.contains('mes_block')
                    ? [node]
                    : node.querySelectorAll(':scope > .mes > .mes_block');
            for (const block of blocks) {
                if (!block) continue;
                for (let child = block.firstElementChild; child; child = child.nextElementSibling) {
                    if (isWidget(child)) resize.observe(child);
                }
            }
        }
    }
    const added = new MutationObserver(records => {
        // 折叠、隐藏的卡片移除时，尺寸和相交状态都可能没变，不能只靠那两个观察器清理。
        if (frames.size) {
            for (const { removedNodes } of records) {
                for (const node of removedNodes) {
                    if (node.nodeType !== Node.ELEMENT_NODE || chat.contains(node)) continue;
                    if (node.localName === 'iframe') untrackFrame(node);
                    else if (node.firstElementChild) {
                        for (const iframe of node.querySelectorAll('iframe')) untrackFrame(iframe);
                    }
                }
            }
        }
        // 整页装回时只查一次媒体，避免在几千条楼层上分别创建空的 NodeList。
        // 流式替换正文或仅展开少量历史时，仍然只检查新插入的那一小段。
        const count = chat.childElementCount;
        if (count >= BATCH) {
            let rows = 0;
            for (const record of records) {
                if (record.target === chat) rows += record.addedNodes.length;
                if (rows * 2 >= count) return inspect(chat);
            }
        }
        for (const { addedNodes } of records) {
            for (let i = 0; i < addedNodes.length; i++) inspect(addedNodes[i]);
        }
    });
    added.observe(chat, { childList: true, subtree: true });
    inspect(chat);
    function cancelTasks() {
        clearTimeout(wake);
        wake = 0;
        deferred.clear();
        cancelAnimationFrame(task);
        task = 0;
        visible.clear();
        nearby.clear();
    }
    function pause() {
        paused = true;
        cancelTasks();
        for (const state of frames.values()) {
            clearTimeout(state.warm);
            state.warm = 0;
        }
    }
    function resume() {
        if (!paused || document.hidden) return;
        paused = false;
        for (const state of frames.values()) queue(state);
    }
    function clear() {
        cancelTasks();
        for (const iframe of frames.keys()) untrackFrame(iframe);
        resize.disconnect();
        styles.clear();
    }
    return {
        boxes, cards, styles, pause, resume, clear,
        stop() { added.disconnect(); clear(); },
    };
}

// 静态副本不可交互，点击定位取不到其中的字。仅在等待时真的滚动了才记录新行。
// 先在加粗、代码等标签里二分找文本节点，再找上沿的字，转屏时沿用这个 Range。
function readingLine(list, top) {
    const row = list.children[crossing(list.children, top + 1)];
    if (!row) return null;
    const blocks = row.querySelector('.mes_text')?.children;
    const node = blocks?.[crossing(blocks, top + 1)] ?? row;
    const rect = node.getBoundingClientRect();
    const block = { row, node, y: rect.top - top };
    if (block.y >= -2 || rect.height < 32) return block;
    const found = visibleLine(node, top);
    return found ? { row, block: node, ...found } : block;
}

// 只接续独立一段的普通图片。远程或动态资源的查询参数可能直接决定图片内容；
// 只有酒馆按文件路径提供的本地静态图允许缓存参数变化。
function plainImage(node) {
    return node instanceof HTMLImageElement && node.matches('.mes_text > p > img:only-child[src]')
        && !node.matches('[width], [height], [style], [hidden], [srcset], [sizes], [loading="lazy" i]')
        && !node.parentElement.textContent.trim();
}

// 插删正文会改变图片的段号。动态资源保留完整查询串，本地静态图只忽略缓存参数。
function pictureKey(image) {
    let src = image.src;
    if (src.startsWith(location.origin + '/') && src.includes('?')) {
        const url = new URL(src);
        if (/^\/(?:img|user\/images)\/.+\.(?:avif|gif|jpe?g|png|webp)$/i.test(url.pathname)) {
            url.search = '';
            src = url.href;
        }
    }
    return image.alt.length + ':' + image.alt + src;
}

function pictureIndex(images) {
    // 只有同一条消息里重复出现的图才按前后文分组，直接用原字符串作键。
    // 连两侧文字都相同时不猜次序。已加载的图和有自定义尺寸的图也参与判重。
    function add(near, image) {
        const p = image.parentElement;
        const prev = p.previousElementSibling?.textContent;
        const next = p.nextElementSibling?.textContent;
        if (!near.has(prev)) near.set(prev, new Map());
        const group = near.get(prev);
        group.set(next, group.has(next) ? null : image);
    }
    const byKey = new Map();
    for (const image of images) {
        const key = pictureKey(image);
        const entry = byKey.get(key);
        if (!entry) {
            byKey.set(key, { image });
            continue;
        }
        if (!entry.near) {
            entry.near = new Map();
            add(entry.near, entry.image);
        }
        add(entry.near, image);
    }
    return byKey;
}

function picturePair(before, after) {
    const selector = ':scope > p > img:only-child[src]';
    const next = after.querySelectorAll(selector);
    // 命中浏览器缓存的常见情况不必取旧段落、序列化长文本或比较图片网址。
    for (const image of next) {
        if (!image.complete && !image.naturalWidth && plainImage(image)) {
            return { before: pictureIndex(before.querySelectorAll(selector)), after: pictureIndex(next) };
        }
    }
    return null;
}

function findPicture(pair, source) {
    const key = pictureKey(source);
    const before = pair.before.get(key);
    const after = pair.after.get(key);
    if (!before || !after) return null;
    const p = source.parentElement;
    const prev = p.previousElementSibling?.textContent;
    const next = p.nextElementSibling?.textContent;
    if (before.near && before.near.get(prev)?.get(next) !== source) return null;
    if (after.near) return after.near.get(prev)?.get(next);
    const image = after.image;
    const left = image.parentElement.previousElementSibling?.textContent === prev;
    const right = image.parentElement.nextElementSibling?.textContent === next;
    if (left && right) return image;
    // 紧挨着图片增删一段时，只剩一侧可比。两边都只有这张图、完整网址不变，
    // 且另一侧有可核对的文字才接续。缺少邻居和空白都不能单独作为证据。
    if (!before.near && source.src === image.src && ((left && prev?.trim()) || (right && next?.trim()))) return image;
    return null;
}

// 末页图片还没解码时，浏览器会把 scrollTop 截短。临时给图片标上旧画面中的尺寸，
// 不触碰 src、事件处理器和内联样式。别人重新指定尺寸后，即使值相同也归对方管理。
function holdImage(image, box, held, intrinsic) {
    const now = performance.now();
    intrinsic.until ??= now + MAX_WAIT;
    const remaining = intrinsic.until - now;
    if (remaining <= 0) return;
    const parent = image.parentElement;
    const text = parent.parentElement;
    const size = { width: String(Math.round(box.width)), height: String(Math.round(box.height)) };
    for (const key of Object.keys(size)) image.setAttribute(key, size[key]);
    const observer = new MutationObserver(records => {
        if (!image.isConnected || parent.parentElement !== text || records.some(record => record.target === image || record.target === parent)) release(records);
    });
    observer.observe(image, { attributes: true });
    observer.observe(parent, { childList: true });
    observer.observe(text, { childList: true });
    const timer = setTimeout(clear, remaining);
    image.addEventListener('load', clear);
    image.addEventListener('error', clear);
    held.set(image, clear);
    function clear() {
        return release(observer.takeRecords());
    }
    function release(records) {
        if (held.get(image) !== clear) return;
        held.delete(image);
        observer.disconnect();
        clearTimeout(timer);
        image.removeEventListener('load', clear);
        image.removeEventListener('error', clear);
        for (const key of Object.keys(size)) {
            if (image.getAttribute(key) === size[key] && !records.some(r => r.attributeName === key)) image.removeAttribute(key);
        }
        // 连续刷新只交接尚未解码、仍归本插件管理的尺寸。原节点立即还原，
        // 接手方也沿用第一次等待的截止时间，不能靠重复刷新无限延长。
        if (!image.isConnected && !image.complete && !records.some(r => r.target === image || r.target === parent)
            && intrinsic.until > performance.now() && plainImage(image)) return intrinsic;
    }
}

// 重载后酒馆助手在 CHAT_LOADED 才异步挂载前端 iframe，首帧会先按默认 150px 渲染，
// 且子文档和外挂主题样式需要数百毫秒才绘制完成。临时沿用旧高度、状态属性并覆盖静态快照，
// 等新框架加载稳定后一次性撤去遮罩，避免折叠栏和面板白屏、闪粉、间距突现或高度抖动。
function holdFrame({ iframe, entry, setPos }, held) {
    const { height, snap, dataAttrs, box } = entry;
    if (!iframe || !height) return;
    let cover = snap ? buildFrameCover(snap, box) : null;
    let ownsHeight = !iframe.style.height;
    if (ownsHeight) iframe.style.height = height;
    const addedAttrs = [];
    if (dataAttrs?.length) {
        for (const [name, value] of dataAttrs) {
            if (!iframe.hasAttribute(name)) {
                iframe.setAttribute(name, value);
                addedAttrs.push([name, value]);
            }
        }
    }
    const render = iframe.parentElement;
    let lockedRender = null;
    if (cover && render) {
        const prevPos = render.style.position;
        const prevHeight = render.style.height;
        const prevOverflow = render.style.overflow;
        if (setPos) render.style.position = 'relative';
        // 子文档尚未完成加载与外挂染色前，自适应脚本可能写入临时的未染色高度引起整页微抖。
        // 遮罩覆盖期间先锁住容器高度，稳定后一次性交还给新 iframe 的最终高度。
        render.style.height = height;
        render.style.overflow = 'hidden';
        lockedRender = { setPos, prevPos, prevHeight, prevOverflow };
        Object.assign(cover.style, {
            position: 'absolute', inset: '0', width: '100%', height: '100%',
            margin: '0', zIndex: '2', overflow: 'hidden', pointerEvents: 'none',
        });
        render.append(cover);
    } else if (cover) {
        cover.remove();
        cover = null;
    }
    let settled = false;
    const dropCover = () => {
        if (cover) {
            cover.remove();
            cover = null;
        }
        if (lockedRender && render) {
            if (lockedRender.setPos && render.style.position === 'relative') render.style.position = lockedRender.prevPos;
            if (render.style.height === height) render.style.height = lockedRender.prevHeight;
            if (render.style.overflow === 'hidden') render.style.overflow = lockedRender.prevOverflow;
            lockedRender = null;
        }
        render?.removeEventListener('pointerdown', dropCover, true);
    };
    if (cover && render) render.addEventListener('pointerdown', dropCover, { capture: true, once: true });
    const observer = new MutationObserver(() => {
        if (ownsHeight && iframe.style.height !== height) {
            ownsHeight = false;
            if (!cover) release(false);
        }
    });
    observer.observe(iframe, { attributes: true, attributeFilter: ['style'] });
    const onLoad = () => {
        if (settled) return;
        settled = true;
        // 正常加载后交由 iframe 内部脚本与外挂主题接管，短暂稳定后撤去覆盖层。
        clearTimeout(timer);
        timer = setTimeout(() => release(false), cover ? FRAME_SETTLE : 180);
    };
    const onError = () => release(true);
    // 慢外链（如 CDN 字体/样式表）或 loading="lazy" 离屏框架可能晚于超时才触发 load；
    // 超时仅撤去遮罩，不把高度回撤成默认 150px、也不移除已承接的状态属性，避免突然撑出白块。
    let timer = setTimeout(() => release(false), FRAME_WAIT);
    iframe.addEventListener('load', onLoad, { once: true });
    iframe.addEventListener('error', onError, { once: true });
    try {
        if (iframe.contentDocument?.readyState === 'complete' && iframe.contentDocument.body?.childElementCount) onLoad();
    } catch {
        // 跨域框架按事件或超时处理。
    }
    const clear = () => release(!settled);
    held.set(iframe, clear);
    function release(revert) {
        if (held.get(iframe) !== clear) return;
        held.delete(iframe);
        observer.disconnect();
        clearTimeout(timer);
        iframe.removeEventListener('load', onLoad);
        iframe.removeEventListener('error', onError);
        dropCover();
        if (revert) {
            if (ownsHeight && iframe.style.height === height) iframe.style.height = '';
            for (const [name, value] of addedAttrs) {
                if (iframe.getAttribute(name) === value) iframe.removeAttribute(name);
            }
        }
        if (!iframe.isConnected && snap) return snap;
    }
}

function makeView(chat, rows, { sheet, spot, selection, barStyle, progress, media, items, carried, carriedFrames, oldCount, table }) {
    const host = document.createElement('div');
    host.dataset.stcrQuiet = '';
    host.inert = true;
    host.setAttribute('aria-hidden', 'true');
    // 限制主题里的绝对定位和固定元素，过渡画面不能越过聊天区盖住输入框。
    Object.assign(host.style, {
        display: 'flex', flexDirection: 'column', alignItems: 'inherit', flex: 'none',
        // 新列表的「显示更多」按 order:-1 排在普通消息之前，别让它把旧画面推下去。
        order: '-2',
        width: '100%', contain: 'layout paint', pointerEvents: 'none', overflowAnchor: 'none',
    });
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.adoptedStyleSheets = [sheet];
    const body = document.createElement('body');
    body.className = document.body.className;
    const list = document.createElement('div');
    list.id = 'st-cr-quiet-list';
    list.className = chat.className;
    list.dataset.showHiddenReasoning = chat.dataset.showHiddenReasoning ?? 'false';
    let container = body;
    if (chat.parentElement?.id === 'sheld') {
        const sheld = document.createElement('div');
        sheld.id = 'sheld';
        sheld.className = chat.parentElement.className;
        sheld.style.setProperty('display', 'contents', 'important');
        body.append(sheld);
        container = sheld;
    }
    for (const element of [body, list]) element.style.setProperty('display', 'contents', 'important');
    shadow.append(body);
    container.append(list);

    // 不重新连接脚本、iframe、自定义元素或原有事件处理器。图片只画已解码的
    // 像素，不复制 src、重播媒体或下载资源。大图限制临时像素用量。
    let pixels = 4_000_000;
    const images = [];
    const pictures = [];
    const frames = [];
    const slotOf = new WeakMap();
    const missing = new Map();
    let lazy;
    const expanded = new Set();
    const originals = new WeakMap();
    const range = selection?.range;
    let selected = false;
    function copy(source, parent) {
        if (source.nodeType === Node.TEXT_NODE) {
            if (range?.start === source) selected = true;
            if (!selected) return parent.append(source.data);
            const from = range.start === source ? range.from : 0;
            const to = range.end === source ? range.to : source.length;
            const highlight = document.createElement('span');
            Object.assign(highlight.style, { backgroundColor: 'Highlight', color: 'HighlightText' });
            highlight.textContent = source.data.slice(from, to);
            parent.append(source.data.slice(0, from), highlight, source.data.slice(to));
            if (range.end === source) selected = false;
            return;
        }
        if (!(source instanceof HTMLElement)) return;
        // 上一轮的真实表格还没回来。只接手我们自己留的那一个占位，仍按白名单复制。
        if (source === table?.gap) return copy(table.prior, parent);
        if (source.hasAttribute('data-stcr-quiet-frame')) return;
        // 酒馆助手用外部样式类 hidden! 隐藏已渲染成 iframe 的原始代码块和折叠按钮，
        // 直接跳过它们，既避免静默画面露出源码，也省去克隆大段 HTML 文本的开销。
        if ((source.classList.contains('hidden!') || source.classList.contains('displayNone'))
            && (!range || (!source.contains(range.start) && !source.contains(range.end)))) return;
        const image = source instanceof HTMLImageElement;
        const tag = source.localName === 'tablestatus' ? 'span' : source.localName;
        if (!image && !TEXT_TAGS.test(tag) && !source.matches('button.st-cr-new-swipe')) {
            const box = media?.boxes.get(source);
            if (!box) return;
            const dataAttrs = [];
            if (tag === 'iframe' && source.parentElement?.classList.contains('TH-render')) {
                const card = media?.cards.get(source);
                const snap = card?.snap ?? carriedFrames?.get(source) ?? null;
                const gap = buildFrameCover(snap, box);
                gap.dataset.stcrQuietMedia = tag;
                for (let i = 0; i < source.attributes.length; i++) {
                    const { name, value } = source.attributes[i];
                    if (FRAME_DATA_ATTR.test(name)) {
                        dataAttrs.push([name, value]);
                        gap.setAttribute(name, value);
                    }
                }
                const info = { height: box.height, box, snap, dataAttrs };
                if (card?.dirty && card.source) missing.set(gap, { info, source: card.source });
                const row = source.closest('.mes[mesid]');
                const text = source.closest('.mes_text');
                if (row && text) {
                    info.row = row;
                    if (!slotOf.has(source.parentElement)) {
                        text.querySelectorAll('.TH-render').forEach((render, i) => slotOf.set(render, i));
                    }
                    info.slot = slotOf.get(source.parentElement);
                    if (info.slot !== undefined) frames.push(info);
                }
                parent.append(gap);
                return;
            }
            const gap = document.createElement('span');
            gap.dataset.stcrQuietMedia = tag;
            Object.assign(gap.style, box, { visibility: 'hidden', overflow: 'hidden', boxSizing: 'border-box', flex: 'none' });
            // 酒馆原样式只在 :has(.mes_video[src]) 时展开容器。这里绝不设置 src。
            if (tag === 'video' && parent.classList.contains('mes_video_container')) parent.style.display = 'flex';
            parent.append(gap);
            return;
        }
        const element = document.createElement(image ? 'canvas' : tag);
        if (source.hasAttribute('mesid') || source.parentElement?.classList.contains('mes_text')) originals.set(element, source);
        if (tag === 'details' && source.open && !source.closest('.mes_reasoning_details, #tableStatusContainer')) {
            const text = source.closest('.mes_text');
            if (text) expanded.add(text);
        }
        if (source.hasAttributes()) {
            const attrs = source.attributes;
            for (let i = 0; i < attrs.length; i++) {
                const attr = attrs[i];
                if (DISPLAY_ATTRS.test(attr.name)) element.setAttribute(attr.name, attr.value);
            }
            if (source.hasAttribute('style')) {
                for (const property of DISPLAY_STYLES) {
                    const val = source.style[property];
                    if (val && !hasUnsafeCss(val)) element.style[property] = val;
                }
            }
            if (barStyle && source.classList.contains('table-preview-bar')) Object.assign(element.style, barStyle);
        }
        parent.append(element);
        if (!image) {
            // 静态画面不能展开折叠栏。只在默认结构、没有选区时跳过隐藏表体，
            // 留下标题和外壳。展开的表、自定义模板和正文仍逐节点过滤。
            if (!selection && source.localName === 'tablestatus' && source.id === 'table_push_to_chat_sheets'
                && source.matches('#tableStatusContainer > .table-preview-bar > details:not([open]) > tablestatus')) return;
            // 单元格和大多数段落只有一个文本节点。选区跨标签时仍按原边界走。
            const head = source.firstChild;
            if (!range && head?.nodeType === Node.TEXT_NODE && !head.nextSibling) element.textContent = head.data;
            else for (let child = head; child; child = child.nextSibling) copy(child, element);
        } else {
            // 先用原图的固有尺寸做布局。未分配绘制预算的图片也保留原来的高度。
            const previous = carried?.get(source);
            const ready = source.complete && source.naturalWidth && source.naturalHeight;
            element.width = source.naturalWidth || previous?.width || source.width;
            element.height = source.naturalHeight || previous?.height || source.height;
            if (pixels && ready) images.push({ source, element });
            if ((ready || previous) && plainImage(source)) {
                const intrinsic = ready ? { width: source.naturalWidth, height: source.naturalHeight } : previous;
                pictures.push({ source, element, intrinsic });
            }
        }
    }

    // 跳过了预取范围，或正文刚改完就遇到重载。对齐后同步补齐所有露出一角的卡片。
    // 等待重载期间若继续翻页，才尝试从尚未回收的旧文档补画后面的卡片。
    function fill(gap) {
        const entry = missing.get(gap);
        if (!entry) return;
        missing.delete(gap);
        lazy?.unobserve(gap);
        const { info, source } = entry;
        const snap = snapshotFrame(source.deref(), media.styles);
        if (!snap) return;
        info.snap = snap;
        const cover = buildFrameCover(snap, info.box);
        cover.dataset.stcrQuietMedia = 'iframe';
        for (const [name, value] of info.dataAttrs) cover.setAttribute(name, value);
        gap.replaceWith(cover);
    }

    // 对齐段落后才知道屏幕上是哪几张图。把测量集中在绘制前，避免一张图触发一次排版。
    function paint() {
        if (!images.length && !missing.size) return;
        const frame = chat.getBoundingClientRect();
        const shown = [];
        for (const gap of missing.keys()) {
            const box = gap.getBoundingClientRect();
            if (box.width && box.height && box.top < frame.bottom && box.bottom > frame.top) shown.push(gap);
            else if (globalThis.IntersectionObserver) {
                lazy ??= new IntersectionObserver(entries => {
                    for (const entry of entries) if (entry.isIntersecting) fill(entry.target);
                }, { root: chat });
                lazy.observe(gap);
            }
        }
        for (const item of images) {
            const box = item.element.getBoundingClientRect();
            item.distance = box.width && box.height ? Math.max(0, frame.top - box.bottom, box.top - frame.bottom) : Infinity;
            const { width, height } = getComputedStyle(item.element);
            item.size = { width, height };
        }
        for (const gap of shown) fill(gap);
        images.sort((a, b) => a.distance - b.distance);
        for (const { source, element, distance, size } of images) {
            if (!pixels || !Number.isFinite(distance)) break;
            const scale = Math.min(1, Math.sqrt(Math.min(pixels, 1_000_000) / (element.width * element.height)));
            if (scale < 1) {
                Object.assign(element.style, size);
                element.width = Math.floor(element.width * scale);
                element.height = Math.floor(element.height * scale);
            }
            if (!element.width || !element.height) break;
            pixels -= element.width * element.height;
            element.getContext('2d')?.drawImage(source, 0, 0, element.width, element.height);
        }
        images.length = 0;
    }

    // 即使锚点已被删掉，也只按此前的滚动比例取附近两批。慢网络下继续翻页时再补。
    const index = spot && !spot.end ? rows.findIndex(row => row.getAttribute('mesid') === String(spot.id)) : -1;
    const omitted = Math.max(0, rows.length - BATCH * 2);
    let first = index < 0 ? Math.round(progress * omitted) : Math.max(0, index - BATCH);
    let end = Math.min(rows.length, index < 0 ? first + BATCH * 2 : index + BATCH);
    for (let i = first; i < end; i++) copy(rows[i], list);
    const row = list.children[index - first];
    const block = spot?.block && resolveBlock(row?.querySelector('.mes_text')?.children, spot.block);

    function align(fallback) {
        if (!row) return omitted ? progress * Math.max(0, chat.scrollHeight - chat.clientHeight) : fallback;
        const useBlock = block && block.tagName === spot.block.tag && block.getClientRects().length;
        const node = useBlock ? block : row;
        const offset = useBlock ? spot.block.y : spot.y;
        const top = chat.getBoundingClientRect().top + chat.clientTop;
        const line = useBlock ? lineDelta(block, spot.block, top) : null;
        return chat.scrollTop + (line ?? node.getBoundingClientRect().top - top - offset);
    }

    // 影子树不带 mesid。由原节点找回旧消息，在新的历史中重新核对编号。
    function matchRow(source, position) {
        const item = items.get(source);
        if (!item) return null;
        const messages = SillyTavern.getContext().chat;
        const target = { id: Number(source.getAttribute('mesid')), ...position };
        return matchSpot(identify(target, messages, item), messages, item, oldCount);
    }

    function reserveImages(held) {
        if (!pictures.length) return;
        const frame = chat.getBoundingClientRect();
        const visible = [], above = [];
        for (const { source, element, intrinsic } of pictures) {
            const box = element.getBoundingClientRect();
            if (box.top >= frame.bottom || box.width < 1 || box.height < 1) continue;
            (box.bottom <= frame.top ? above : visible).push({ source, box, intrinsic });
        }
        // 上方图片解码时也会推走正在读的行，有时比 load 回调早一帧。
        // 只核对屏内和上方最近一批。下方还没读到的图片交给页面正常加载。
        above.sort((a, b) => b.box.bottom - a.box.bottom);
        const matched = new Map();
        for (const { source, box, intrinsic } of visible.concat(above.slice(0, BATCH))) {
            if (!plainImage(source)) continue;
            const row = source.closest('.mes[mesid]');
            if (!matched.has(row)) {
                const position = matchRow(row);
                const text = position && messageAt(chat, position.id)?.querySelector('.mes_text');
                matched.set(row, text && picturePair(source.parentElement.parentElement, text));
            }
            const pair = matched.get(row);
            if (!pair) continue;
            const image = findPicture(pair, source);
            if (!plainImage(image) || image.complete || image.naturalWidth || !image.src) continue;
            holdImage(image, box, held, intrinsic);
        }
    }

    function frameSlots() {
        const byText = new Map();
        const matched = new Map();
        for (const info of frames) {
            if (!matched.has(info.row)) {
                const position = matchRow(info.row);
                matched.set(info.row, position && messageAt(chat, position.id)?.querySelector('.mes_text'));
            }
            const text = matched.get(info.row);
            if (!text) continue;
            let slots = byText.get(text);
            if (!slots) byText.set(text, slots = new Map());
            slots.set(info.slot, info);
        }
        return byText;
    }

    function reserveFrames(held, watches) {
        if (!frames.length) return;
        const batch = [];
        for (const [text, slots] of frameSlots()) {
            let obs, timer;
            function done() {
                clearTimeout(timer);
                obs?.disconnect();
                watches.delete(done);
            }
            const collect = items => {
                const renders = text.querySelectorAll('.TH-render');
                for (const [i, entry] of slots) {
                    const iframe = renders[i]?.querySelector(':scope > iframe');
                    if (!iframe) continue;
                    slots.delete(i);
                    const setPos = entry.snap && getComputedStyle(renders[i]).position === 'static';
                    items.push({ iframe, entry, setPos });
                }
            };
            collect(batch);
            if (!slots.size) continue;
            obs = new MutationObserver(() => {
                if (!text.isConnected) return done();
                const late = [];
                collect(late);
                if (!slots.size) done();
                for (const item of late) holdFrame(item, held);
            });
            timer = setTimeout(done, FRAME_WAIT);
            watches.add(done);
            obs.observe(text, { childList: true, subtree: true });
        }
        // 全部读完再写高度。每张卡片单独读写会迫使浏览器反复排版。
        for (const item of batch) holdFrame(item, held);
    }

    // 中途插入楼层时，按旧编号计算的距离可能少展开几条历史。
    function earlier() {
        if (!row) return 0;
        const top = chat.getBoundingClientRect().top + chat.clientTop;
        let visible = first + crossing(list.children, top + 1);
        if (rows[visible]?.id === 'show_more_messages') visible++;
        if (rows[visible] === rows[index]) return 0;
        const start = matchRow(rows[index]);
        const current = matchRow(rows[visible]);
        if (start && current) return Math.max(0, start.id - current.id);
        const id = rows[visible]?.getAttribute('mesid');
        return id == null ? 0 : Math.max(0, spot.id - Number(id));
    }

    // 只延续同一作者、同一楼层里内容未变的普通折叠块。推理栏、表格和互斥分组归原组件管理。
    function reopen() {
        for (const text of expanded) {
            const message = text.closest('.mes[mesid]');
            if (!message || !rows.includes(message, first)) continue;
            const next = messageAt(chat, Number(message.getAttribute('mesid')));
            if (!next || ['ch_name', 'is_user', 'is_system'].some(key => next.getAttribute(key) !== message.getAttribute(key))) continue;
            const blocks = next.querySelectorAll('.mes_text details');
            text.querySelectorAll('details').forEach((prior, i) => {
                const fresh = blocks[i];
                if (!prior.open || !fresh || fresh.open || prior.hasAttribute('name') || fresh.hasAttribute('name')) return;
                const excluded = '.mes_reasoning_details, #tableStatusContainer';
                if (prior.closest(excluded) || fresh.closest(excluded) || fresh.textContent !== prior.textContent) return;
                if (fresh.querySelector('iframe, object, embed, audio, video, img[loading="lazy"]')) return;
                fresh.open = true;
            });
        }
    }

    function extend() {
        const margin = 2 * chat.clientHeight;
        if (first && chat.scrollTop < margin) {
            const prior = chat.scrollHeight;
            const fragment = document.createDocumentFragment();
            const start = Math.max(0, first - BATCH);
            for (let i = start; i < first; i++) copy(rows[i], fragment);
            first = start;
            list.prepend(fragment);
            const added = chat.scrollHeight - prior;
            chat.scrollTo({ top: chat.scrollTop + added, behavior: 'instant' });
            paint();
            return added;
        }
        if (end < rows.length && chat.scrollHeight - chat.scrollTop - chat.clientHeight < margin) {
            const limit = Math.min(rows.length, end + BATCH);
            for (; end < limit; end++) copy(rows[end], list);
            paint();
        }
        return 0;
    }
    // 只在交还正文时计算段落摘要。旧画面里跨过的图片可能还没加载，段落也可能已增删。
    // 用读者最终看到的段落和行定位，原节点只在本次重载的弱映射里使用。
    function capture() {
        const top = chat.getBoundingClientRect().top + chat.clientTop;
        const line = readingLine(list, top);
        if (!line) return null;
        const target = { y: line.row.getBoundingClientRect().top - top };
        const node = line.block ?? line.node;
        const prior = originals.get(node);
        if (node !== line.row && prior?.parentElement && target.y <= 0) {
            const blocks = prior.parentElement.children;
            const index = Array.prototype.indexOf.call(blocks, prior);
            target.block = { index, tag: prior.tagName, y: node.getBoundingClientRect().top - top, ...blockKey(blocks, index) };
            attachBlockContext(target.block, node);
            if (line.block && prior.textContent === node.textContent) {
                linePosition(node, line.node.startContainer, line.node.startOffset, line.y, target.block);
            }
        }
        const matched = matchRow(originals.get(line.row), target);
        return matched && messageAt(chat, matched.id) ? matched : null;
    }
    function dispose() {
        lazy?.disconnect();
        missing.clear();
    }

    return { host, align, extend, paint, earlier, reopen, capture, reserveImages, reserveFrames, frameSlots, dispose, reading: () => readingLine(list, chat.getBoundingClientRect().top + chat.clientTop) };
}

// 表格扩展在 CHAT_CHANGED 之后异步补上折叠栏。它回来前沿用同样高度，
// 否则原生 scrollTop 会被缩短的末页截去一行。影子树里只放已过滤的静态副本。
function bridgeTable(chat, host, sheet, onDone, until = performance.now() + 350) {
    const prior = host.shadowRoot.querySelector('#tableStatusContainer');
    if (!prior || until <= performance.now() || chat.querySelector('#tableStatusContainer')) return;
    const target = prior.closest('.mes_text') ? latest(chat)?.querySelector('.mes_text') : chat;
    const rect = prior.getBoundingClientRect();
    if (!target || rect.top > chat.getBoundingClientRect().bottom + 1 || !rect.height) return;
    const gap = document.createElement('div');
    gap.dataset.stcrQuietTable = '';
    gap.inert = true;
    gap.setAttribute('aria-hidden', 'true');
    Object.assign(gap.style, { height: rect.height + 'px', width: '100%', flex: 'none', contain: 'layout paint', pointerEvents: 'none' });
    const preview = gap.attachShadow({ mode: 'open' });
    preview.adoptedStyleSheets = [sheet];
    preview.append(prior);
    target.append(gap);
    const observer = new MutationObserver(() => {
        if (!chat.contains(gap) || chat.querySelector('#tableStatusContainer')) remove();
    });
    const timer = setTimeout(() => remove(true), Math.max(0, until - performance.now()));
    // 真实表格可以从聊天底部切到末条正文，反向切换也要同时撤掉旧栏。
    observer.observe(chat, { childList: true, subtree: true });
    function remove(expired = false) {
        clearTimeout(timer);
        observer.disconnect();
        const shrinks = expired && chat.contains(gap) && !chat.querySelector('#tableStatusContainer');
        gap.remove();
        onDone(shrinks);
    }
    return { remove, gap, prior, until };
}

function endpoint(chat, node, offset) {
    const text = node?.closest?.('.mes_text') ?? node?.parentElement?.closest('.mes_text');
    const row = text?.closest('.mes[mesid]');
    if (row?.parentElement !== chat) return null;
    const path = [];
    for (let child = node; child !== text; child = child.parentNode) {
        path.unshift(Array.prototype.indexOf.call(child.parentNode.childNodes, child));
    }
    return { id: Number(row.getAttribute('mesid')), path, offset, node };
}

function restoreSelection(chat, selectionMark) {
    const marks = selectionMark?.marks;
    const selection = document.getSelection();
    if (!marks || !selection?.isCollapsed || document.activeElement?.matches('input, textarea, [contenteditable]')) return;
    const nodes = marks.map(({ id, path, offset, node }) => {
        let target = messageAt(chat, id)?.querySelector('.mes_text');
        for (const index of path) target = target?.childNodes[index];
        // 同一位置的正文已改写时，宁可放弃选区，也别替读者选中另一段。
        if (!target || node.nodeName !== target.nodeName || node.textContent !== target.textContent) return null;
        return offset <= (target.length ?? target.childNodes.length) ? target : null;
    });
    if (nodes.every(Boolean)) selection.setBaseAndExtent(nodes[0], marks[0].offset, nodes[1], marks[1].offset);
}

/**
 * 在同一账号和聊天的原生重载期间临时保留阅读画面。只读酒馆的重载状态，
 * 不替换核心函数。没有这些可选接口时，普通定位和键盘保护仍可独立工作。
 * @param {HTMLElement} chat 聊天滚动区
 * @param {{silent: boolean}} settings 阅读选项
 * @param {AbortSignal} signal 扩展生命周期
 */
export function createQuiet(chat, settings, signal) {
    let core, user, key, sheet, customCss, pending, selection, spot, bridge, barStyle;
    let motion, media, movedSpot, tableExpired, waitReady;
    const measured = new WeakSet();
    const items = new WeakMap();
    const heldImages = new Map();
    const heldFrames = new Map();
    const frameWatches = new Set();
    let top = chat.scrollTop;
    let progress = 0;
    let delta = 0;
    let touchMotion = false;
    let carryTouch = false;
    const observer = new MutationObserver(changed);
    const listen = (target, type, handler) => target.addEventListener(type, handler, { passive: true, signal });

    function session() {
        if (!user || (user.accountsEnabled && !user.currentUser?.handle)) return null;
        const c = SillyTavern.getContext();
        if (!c.groupId && !c.characters[c.characterId]?.avatar) return null;
        const name = conversation(c);
        return name && JSON.stringify([user.accountsEnabled, user.getCurrentUserHandle(), name]);
    }

    function sameChat() {
        return !signal.aborted && settings.silent && key && chat.isConnected && !core.chatLoadFailed && key === session();
    }

    function reloading() {
        return (core?.reloadChatMutex?.isBusy === true || Boolean(waitReady)) && sameChat();
    }

    const valid = () => !document.hidden && reloading();

    function cancelWait() {
        if (!waitReady) return;
        clearTimeout(waitReady.timer);
        waitReady.obs.disconnect();
        waitReady = null;
    }

    function finish() {
        cancelWait();
        if (pending) {
            clearTimeout(pending.timer);
            cancelAnimationFrame(pending.frame);
            pending.dispose();
            pending.host?.remove();
        }
        pending = selection = movedSpot = null;
        delta = 0;
        touchMotion = false;
        carryTouch = false;
    }

    function stop() {
        finish();
        for (const clear of heldImages.values()) clear();
        for (const stopWatch of frameWatches) stopWatch();
        for (const clear of heldFrames.values()) clear();
        bridge?.remove();
        if (!settings.silent || signal.aborted) {
            media?.stop();
            media = null;
        }
    }

    function watchLayout() {
        if (!settings.silent || pending || signal.aborted) return;
        if (core) media ??= watchMedia(chat);
        const bar = document.getElementById('tableStatusContainer')?.querySelector('.table-preview-bar');
        if (!bar || !chat.contains(bar) || measured.has(bar)) return;
        const { padding, color, fontSize, borderRadius } = getComputedStyle(bar);
        barStyle = { padding, color, fontSize, borderRadius };
        measured.add(bar);
    }

    function track(target) {
        spot = target;
        watchLayout();
    }

    // 旋转屏幕会改写每行能容纳的字数。把同一个字或段落放回原位，重排不计作翻页。
    function realign() {
        if (!pending?.host || (pending.width === chat.clientWidth && pending.height === chat.clientHeight)) return;
        pending.width = chat.clientWidth;
        pending.height = chat.clientHeight;
        const base = pending.align(pending.base);
        const line = pending.line;
        const target = line
            ? chat.scrollTop + line.node.getBoundingClientRect().top - chat.getBoundingClientRect().top - chat.clientTop - line.y
            : base + pending.moved;
        chat.scrollTo({ top: target, behavior: 'instant' });
        if (line) pending.moved = chat.scrollTop - Math.round(base);
        pending.base = chat.scrollTop - pending.moved;
    }

    // 上一帧手指确实还在滑动。装回正文时主线程可能忙过整个计时窗口，
    // 最后一次 follow 和交还手势必须按同一帧判断，否则会先把位移抹掉。
    const gliding = () => Boolean(touchMotion && pending?.moved && pending.glideUntil > pending.lastFrame);

    // 连续重载时，上一轮的 scrollChatToBottom 可能到下一帧才执行。
    // 在绘制前拦住它。只累积读者的位移，手指抬起后的连续惯性滚动也算。
    function follow() {
        if (!pending?.host) return;
        if (pending.width !== chat.clientWidth || pending.height !== chat.clientHeight) return;
        const top = chat.scrollTop;
        const expected = pending.base + pending.moved;
        if (top === expected) return;
        const input = motion?.(expected, top);
        const time = performance.now();
        if (!input && time >= pending.glideUntil && !gliding()) {
            chat.scrollTo({ top: expected, behavior: 'instant' });
            return;
        }
        if (top > expected && time < input?.until && top > input.target + 3 && chat.scrollHeight - chat.clientHeight - top <= 1) {
            chat.scrollTo({ top: input.target, behavior: 'instant' });
        }
        if (!input?.until) pending.glideUntil = time + 100;
        pending.moved = chat.scrollTop - pending.base;
        pending.line = pending.moved ? pending.reading() : null;
    }

    function check() {
        if (!pending || !valid()) return stop();
        follow();
        pending.lastFrame = performance.now();
        pending.frame = requestAnimationFrame(check);
    }

    function endBridge(shrinks) {
        bridge = null;
        // 超时撤栏会立即截短末页。只在原聊天仍在前台时请阅读器核对这一行。
        if (shrinks && !pending && !document.hidden && !core.isChatLoading && !core.reloadChatMutex.isBusy && sameChat()) tableExpired?.();
    }

    function reveal() {
        if (!pending?.host) return;
        realign();
        follow();
        const target = pending.moved ? pending.capture() : null;
        pending.reopen();
        pending.reserveImages(heldImages);
        pending.reserveFrames(heldFrames, frameWatches);
        bridge?.remove();
        bridge = bridgeTable(chat, pending.host, sheet, endBridge, pending.barUntil);
        pending.host.remove();
        pending.host = null;
        return target;
    }

    // 酒馆先清空 chat 数组，再移除消息节点。等屏幕清空才取消息就晚了。
    function rememberRows(nodes, messages) {
        for (let i = 0; i < nodes.length; i++) {
            const row = nodes[i];
            if (!row.matches?.('.mes[mesid]')) continue;
            const item = messages[Number(row.getAttribute('mesid'))];
            if (item) items.set(row, item);
        }
    }

    function readProgress() {
        top = chat.scrollTop;
        progress = chat.childElementCount > BATCH * 2
            ? Math.min(1, Math.max(0, top / Math.max(1, chat.scrollHeight - chat.clientHeight))) : 0;
    }

    // 关闭期间不逐帧测量。读到一半再开启时，先取当前进度，已有消息也要重新登记。
    function refresh() {
        if (!settings.silent || signal.aborted || pending) return;
        readProgress();
        rememberRows(chat.children, SillyTavern.getContext().chat);
        watchLayout();
    }

    function changed(records) {
        let carried, carriedFrames;
        if (heldImages.size && records.some(record => record.removedNodes.length)) {
            for (const [image, clear] of heldImages) {
                if (chat.contains(image)) continue;
                const intrinsic = clear();
                if (intrinsic) (carried ??= new WeakMap()).set(image, intrinsic);
            }
        }
        if (heldFrames.size && records.some(record => record.removedNodes.length)) {
            for (const [iframe, clear] of heldFrames) {
                if (chat.contains(iframe)) continue;
                const snap = clear();
                if (snap) (carriedFrames ??= new WeakMap()).set(iframe, snap);
            }
        }
        if (!chat.childElementCount) {
            for (const stopWatch of frameWatches) stopWatch();
            media?.clear();
        } else if (settings.silent) {
            const messages = SillyTavern.getContext().chat;
            for (const record of records) rememberRows(record.addedNodes, messages);
        }
        if (pending) {
            if (!valid() || (pending.host && pending.host.parentNode !== chat)) return stop();
            // 首批真实消息可能只有末尾 24 条。等 opened() 补齐正在读的历史后再撤旧画面。
            return;
        }
        if (chat.childElementCount) return watchLayout();
        if (!core?.isChatLoading || !valid() || !chat.clientHeight) return bridge?.remove();
        const rows = [];
        for (const { removedNodes } of records) {
            for (let i = 0; i < removedNodes.length; i++) {
                const row = removedNodes[i];
                if (row === bridge?.gap || row.matches?.('.mes[mesid], #show_more_messages, #tableStatusContainer')) rows.push(row);
            }
        }
        const last = rows.findLast(row => row.matches('.mes.last_mes'));
        if (!last) return bridge?.remove();
        try {
            // 连续重载不延长等待期限。同一批变更中若真实表格已经回来，以它为准。
            if (bridge && (bridge.until <= performance.now() || bridge.gap.isConnected
                || rows.some(row => row.id === 'tableStatusContainer') || last.querySelector('#tableStatusContainer'))) {
                const index = rows.indexOf(bridge.gap);
                if (index >= 0) rows.splice(index, 1);
                bridge.remove();
            }
            const nextStyleSig = styleSignature();
            if (!sheet || customCss !== nextStyleSig) {
                sheet = viewStyles();
                customCss = nextStyleSig;
            }
            const oldCount = Number(last.getAttribute('mesid')) + 1;
            const view = makeView(chat, rows, {
                sheet, spot, selection, barStyle, progress: spot?.end ? 1 : progress,
                media, items, carried, carriedFrames, oldCount, table: bridge,
            });
            pending = { ...view, selection, barUntil: bridge?.until, moved: 0, glideUntil: 0, timer: setTimeout(stop, MAX_WAIT) };
            bridge?.remove();
            chat.append(view.host);
            chat.scrollTo({ top: view.align(top), behavior: 'instant' });
            view.paint();
            pending.base = chat.scrollTop;
            pending.width = chat.clientWidth;
            pending.height = chat.clientHeight;
            check();
        } catch (error) {
            stop();
            console.warn('[st-chat-reading] Quiet view unavailable', error);
        }
    }

    // 酒馆助手在 CHAT_LOADED（及微任务）后才把原始代码块包成 .TH-render 并挂载 iframe。
    // 含前端卡片的同聊重载短暂保留静默画面，等新楼层全部内嵌页挂载就绪再一次性交接，
    // 既杜绝源码空档与思考栏空白，也避免定位锚点在 .TH-render 尚未生成时误清尾部留白。
    function waitFrames(onReady) {
        cancelWait();
        if (!pending || !valid()) return false;
        // 只核对原楼层的对应位置。别处新添的卡片不能替还没挂载的那一张报到。
        let needed;
        const outstanding = new Set();
        const checkText = text => {
            const renders = text.querySelectorAll('.TH-render');
            for (const index of needed.get(text).keys()) {
                if (!renders[index]?.querySelector(':scope > iframe')) return outstanding.add(text);
            }
            outstanding.delete(text);
        };
        const scan = () => {
            needed = pending.frameSlots();
            outstanding.clear();
            for (const text of needed.keys()) checkText(text);
        };
        scan();
        if (!outstanding.size) return false;
        let done = false;
        const settle = () => {
            if (done || !waitReady) return;
            done = true;
            clearTimeout(waitReady.timer);
            waitReady.obs.disconnect();
            try {
                onReady();
            } finally {
                if (waitReady?.obs === obs) cancelWait();
            }
        };
        const obs = new MutationObserver(records => {
            if (!pending || !sameChat() || document.hidden) return settle();
            // 普通挂载只检查这次变动的楼层。整层或正文容器被换掉时才重新配对。
            if (records.some(r => r.target === chat || r.target.matches?.('.mes, .mes_block'))) {
                scan();
            } else {
                const changed = new Set();
                for (const { target } of records) {
                    const text = target.closest?.('.mes_text');
                    if (needed.has(text)) changed.add(text);
                }
                for (const text of changed) checkText(text);
            }
            if (!outstanding.size) settle();
        });
        const timer = setTimeout(settle, FRAME_MOUNT_WAIT);
        waitReady = { obs, timer, settle };
        obs.observe(chat, { childList: true, subtree: true });
        return true;
    }

    function opened() {
        const same = Boolean(pending && valid() && chat.querySelector(':scope > .mes'));
        const target = same && reveal();
        const moved = pending?.moved;
        // 同一个 CHAT_CHANGED 回调同步取走这次手势。装回正文耗时不算作静止。
        const glide = same && gliding();
        const marks = pending?.selection;
        if (same) finish();
        else stop();
        const next = session();
        if (next !== key) {
            sheet = customCss = spot = barStyle = null;
            progress = 0;
            top = chat.scrollTop;
        }
        key = next;
        if (same) {
            delta = moved;
            movedSpot = target;
            carryTouch = glide;
            restoreSelection(chat, marks);
        }
        return same;
    }

    // 与其余控件按注册顺序工作，先取走旧画面，再由控件收回自己的按钮。
    if (!signal.aborted) {
        refresh();
        observer.observe(chat, { childList: true });
    }
    Promise.all([import('../../../../script.js'), import('../../../user.js')]).then(([st, account]) => {
        if (signal.aborted || !st.reloadChatMutex || !account.getCurrentUserHandle || typeof account.accountsEnabled !== 'boolean'
            || !('inert' in chat) || !globalThis.CSSStyleSheet?.prototype.replaceSync) return observer.disconnect();
        core = st;
        user = account;
        key = session();
        watchLayout();
        // 仅把尚未结束的原生触屏惯性带回正文。滚轮、键盘和一次轻点不延长保护窗口。
        listen(chat, 'touchmove', event => { touchMotion = event.isTrusted && event.touches.length === 1; });
        for (const type of ['touchstart', 'touchcancel', 'wheel', 'scrollend']) {
            listen(chat, type, () => { touchMotion = false; });
        }
        for (const type of ['keydown', 'compositionstart']) {
            listen(document, type, () => { touchMotion = false; });
        }
        listen(chat, 'scroll', () => {
            if (!settings.silent) return;
            if (!pending) {
                if (chat.childElementCount) readProgress();
                return;
            }
            if (!pending.host) return;
            try {
                follow();
                pending.base += pending.extend();
            } catch (error) {
                stop();
                console.warn('[st-chat-reading] Quiet view expansion failed', error);
            }
        });
        listen(document, 'selectionchange', () => {
            selection = null;
            const s = document.getSelection();
            if (!settings.silent || !s || s.isCollapsed || s.rangeCount !== 1) return;
            if (pending) pending.selection = null;
            const a = endpoint(chat, s.anchorNode, s.anchorOffset);
            const b = endpoint(chat, s.focusNode, s.focusOffset);
            if (a && b) {
                selection = { marks: [a, b] };
                const { startContainer: start, startOffset: from, endContainer: end, endOffset: to } = s.getRangeAt(0);
                if (start.nodeType === Node.TEXT_NODE && end.nodeType === Node.TEXT_NODE) selection.range = { start, from, end, to };
            }
        });
        const hide = () => {
            media?.pause();
            // 切后台时只收尾当前会话，不能把已经触发的 CHAT_CHANGED 一起丢掉。
            if (waitReady && sameChat()) waitReady.settle();
            stop();
        };
        listen(document, 'visibilitychange', () => { if (document.hidden) hide(); else media?.resume(); });
        listen(window, 'pagehide', hide);
        listen(window, 'pageshow', () => media?.resume());
    }).catch(error => {
        observer.disconnect();
        console.warn('[st-chat-reading] Quiet reload detection unavailable', error);
    });
    signal.addEventListener('abort', () => {
        observer.disconnect();
        tableExpired = motion = null;
        stop();
    }, { once: true });

    function takeSpot() {
        const result = movedSpot;
        movedSpot = null;
        return result;
    }

    function takeGlide() {
        const result = carryTouch;
        carryTouch = false;
        return result;
    }

    return { opened, waitFrames, reloading, refresh, realign, follow, active: () => Boolean(pending), delta: () => delta, takeSpot, takeGlide, earlier: () => pending?.earlier() ?? 0,
        track, motion: read => { motion = read; }, onTableExpire: callback => { tableExpired = callback; }, stop };
}
