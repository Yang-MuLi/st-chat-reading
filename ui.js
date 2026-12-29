import { applyTypography, mountPresentation } from './presentation.js';

const name = 'st-chat-reading';
const defaults = Object.freeze({
    steady: true, remember: true, sync: true, silent: true, open: true, after: false,
    keyboard: true, noSwipe: true, explicit: true, gap: 0, smooth: false,
});

// null 代表交给主题；滑块的起点只是调整前的参考值，不写入聊天区。
const ranges = {
    fontSize: { min: 12, max: 32, step: 1, initial: 16, unit: ' px' },
    lineHeight: { min: 1.2, max: 2.6, step: 0.05, initial: 1.5, unit: '×' },
    letterSpacing: { min: 0, max: 4, step: 0.25, initial: 0, unit: ' px' },
    paragraphSpacing: { min: 0, max: 36, step: 1, initial: 10, unit: ' px' },
    width: { min: 60, max: 100, step: 1, initial: 100, unit: '%' },
};
const theme = Object.freeze(Object.fromEntries(Object.keys(ranges).map(key => [key, null])));
const currentDevice = () => SillyTavern.getContext().isMobile() ? 'mobile' : 'desktop';

function normalizeProfile(input, device) {
    const source = input?.[device];
    const profile = { ...theme, progress: true, immersive: false, navigation: 'wand' };
    for (const key of ['progress', 'immersive']) {
        if (typeof source?.[key] === 'boolean') profile[key] = source[key];
    }
    for (const [key, { min, max, step }] of Object.entries(ranges)) {
        const value = source?.[key];
        if (!Number.isFinite(value)) continue;
        const bounded = Math.min(max, Math.max(min, value));
        profile[key] = Number((Math.round(bounded / step) * step).toFixed(2));
    }
    // 1.x 只有一份导航位置。首次修改前，两端都沿用它。
    const navigation = source?.navigation ?? input?.navigation;
    if (['wand', 'pinned', 'hidden'].includes(navigation) || (device === 'desktop' && navigation === 'sidebar')) {
        profile.navigation = navigation;
    }
    return profile;
}

function normalize(input, device) {
    const settings = { ...defaults, desktop: normalizeProfile(input, 'desktop'), mobile: normalizeProfile(input, 'mobile') };
    for (const key of Object.keys(defaults)) {
        if (typeof input?.[key] === 'boolean' && typeof defaults[key] === 'boolean') settings[key] = input[key];
    }
    if (Number.isFinite(input?.gap)) settings.gap = Math.min(80, Math.max(0, Math.round(input.gap)));
    settings.navigation = settings[device].navigation;
    return settings;
}

/** @returns {ReturnType<typeof normalize>} 阅读偏好，首次加载不触发酒馆保存。 */
export function loadOptions() {
    return normalize(SillyTavern.getContext().extensionSettings[name], currentDevice());
}

/** 由酒馆清理本扩展数据时调用。 */
export function clearOptions() {
    const c = SillyTavern.getContext();
    delete c.extensionSettings[name];
    c.saveSettingsDebounced();
}

function persist(patch) {
    const c = SillyTavern.getContext();
    const previous = c.extensionSettings[name];
    const next = { ...(previous && typeof previous === 'object' ? previous : {}), ...patch };
    for (const device of ['desktop', 'mobile']) {
        if (patch[device]) next[device] = { ...previous?.[device], ...patch[device] };
    }
    c.extensionSettings[name] = next;
    c.saveSettingsDebounced();
}

/**
 * @param {ReturnType<typeof loadOptions>} settings
 * @param {ReturnType<typeof import('./reader.js').createReader>} reader
 * @param {AbortSignal} signal
 * @returns {Promise<(() => void) | undefined>} 聊天变化后刷新阅读进度和导航。
 */
export async function mountControls(settings, reader, signal) {
    const { renderExtensionTemplateAsync, translate } = SillyTavern.getContext();
    const directory = new URL('.', import.meta.url).pathname.split('/').at(-2);
    const template = await renderExtensionTemplateAsync('third-party/' + directory, 'settings');
    if (signal.aborted) return;
    const fragment = document.createElement('template');
    fragment.innerHTML = template;
    const panel = fragment.content.querySelector('#st-chat-reading-settings');
    const sample = panel.querySelector('.st-cr-sample');
    const fields = Array.from(panel.querySelectorAll('[data-option]'));
    const tabs = panel.querySelectorAll('[data-device]');
    const device = currentDevice();
    let editing = device;
    const view = mountPresentation(fragment.content, settings, device, reader, signal);
    const themeText = translate('Theme', 'st-cr.theme');

    function displayValue(field, value) {
        const unit = ranges[field.dataset.option]?.unit ?? ' px';
        const text = value == null ? themeText : value + unit;
        field.nextElementSibling.textContent = text;
        field.setAttribute('aria-valuetext', text);
    }

    function render() {
        const profile = settings[editing];
        for (const tab of tabs) tab.setAttribute('aria-pressed', String(tab.dataset.device === editing));
        const sidebar = panel.querySelector('option[value="sidebar"]');
        sidebar.hidden = sidebar.disabled = editing === 'mobile';
        for (const field of fields) {
            const key = field.dataset.option;
            const value = Object.hasOwn(defaults, key) ? settings[key] : profile[key];
            if (field.type === 'checkbox') {
                field.disabled = (key === 'after' && settings.steady) || (key === 'sync' && !settings.remember);
                field.checked = value && !field.disabled;
            } else if (field.type === 'range') {
                field.value = value ?? ranges[key].initial;
                displayValue(field, value);
            } else {
                field.value = value;
            }
        }
        panel.querySelector('.st-cr-sync-hint').hidden = !settings.remember || !settings.sync;
        panel.querySelector('.st-cr-reveal-hint').hidden = !profile.immersive;
        panel.querySelector('.st-cr-after-hint').hidden = !settings.steady;
        panel.querySelector('.st-cr-theme').disabled = Object.keys(theme).every(key => profile[key] == null);
        applyTypography(sample, profile);
    }

    function changeProfile(changes) {
        const before = settings[editing];
        const patch = { [editing]: changes };
        settings[editing] = { ...before, ...changes };
        if (changes.navigation && editing === device) {
            // 更新旧字段时，也要记下另一端原有的导航，否则还没设置过的设备会跟着变。
            const other = device === 'mobile' ? 'desktop' : 'mobile';
            if (!SillyTavern.getContext().extensionSettings[name]?.[other]?.navigation) {
                patch[other] = { navigation: settings[other].navigation };
            }
            patch.navigation = settings.navigation = changes.navigation;
        }
        persist(patch);
        if (editing === device) {
            reader.optionsChanged?.(device, before);
            view.render();
        }
        render();
    }

    for (const tab of tabs) {
        if (tab.dataset.device === device) tab.setAttribute('aria-current', 'true');
        tab.addEventListener('click', () => {
            editing = tab.dataset.device;
            render();
        }, { signal });
    }
    for (const field of fields) {
        const key = field.dataset.option;
        if (!Object.hasOwn(ranges, key)) continue;
        const { min, max, step } = ranges[key];
        Object.assign(field, { min, max, step });
    }

    panel.addEventListener('input', event => {
        const field = event.target;
        if (field.type !== 'range') return;
        const key = field.dataset.option;
        displayValue(field, field.valueAsNumber);
        if (!Object.hasOwn(ranges, key)) return;
        const draft = { ...settings[editing], [key]: field.valueAsNumber };
        applyTypography(sample, draft);
        if (editing === device) view.preview(draft);
    }, { signal });

    panel.addEventListener('change', event => {
        const field = event.target;
        const key = field.dataset.option;
        if (!key || field.disabled) return;
        const value = field.type === 'checkbox' ? field.checked : field.type === 'range' ? field.valueAsNumber : field.value;
        if (Object.hasOwn(defaults, key)) {
            const before = settings[key];
            settings[key] = value;
            persist({ [key]: value });
            if (reader.optionsChanged) reader.optionsChanged(key, before);
            else if (key === 'open' || key === 'remember') reader.interrupt();
            render();
            view.render();
        } else if (Object.hasOwn(settings[editing], key)) {
            changeProfile({ [key]: value });
        }
    }, { signal });
    panel.querySelector('.st-cr-theme').addEventListener('click', () => changeProfile(theme), { signal });
    panel.querySelector('.st-cr-reset').addEventListener('click', () => {
        const before = { ...settings };
        Object.assign(settings, normalize(undefined, device));
        editing = device;
        reader.reset();
        persist({ ...settings });
        reader.optionsChanged?.('reset', before);
        render();
        view.render();
    }, { signal });
    signal.addEventListener('abort', () => panel.remove(), { once: true });
    document.getElementById('extensions_settings2')?.append(panel);
    render();
    view.render();
    return view.schedule;
}
