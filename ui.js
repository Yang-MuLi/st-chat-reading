const name = 'st-chat-reading';
const defaults = Object.freeze({
    open: true, remember: true, after: false, keyboard: true, navigation: 'wand', gap: 0, smooth: false,
});

function normalize(input) {
    const result = { ...defaults };
    for (const key of Object.keys(defaults)) {
        if (typeof input?.[key] === 'boolean' && typeof defaults[key] === 'boolean') result[key] = input[key];
    }
    if (['wand', 'pinned', 'hidden'].includes(input?.navigation)) result.navigation = input.navigation;
    if (Number.isFinite(input?.gap)) result.gap = Math.min(80, Math.max(0, Math.round(input.gap)));
    return result;
}

export function loadOptions() {
    return normalize(SillyTavern.getContext().extensionSettings[name]);
}

export function clearOptions() {
    const c = SillyTavern.getContext();
    delete c.extensionSettings[name];
    c.saveSettingsDebounced();
}

function persist(settings) {
    const c = SillyTavern.getContext();
    const previous = c.extensionSettings[name];
    c.extensionSettings[name] = { ...(previous && typeof previous === 'object' ? previous : {}), ...settings };
    c.saveSettingsDebounced();
}

export async function mountControls(settings, reader, signal) {
    const { renderExtensionTemplateAsync } = SillyTavern.getContext();
    const directory = new URL('.', import.meta.url).pathname.split('/').at(-2);
    const template = await renderExtensionTemplateAsync('third-party/' + directory, 'settings');
    if (signal.aborted) return;
    const fragment = document.createElement('template');
    fragment.innerHTML = template;
    const panel = fragment.content.querySelector('#st-chat-reading-settings');
    const nav = fragment.content.querySelector('#st-chat-reading-nav');
    const menu = document.getElementById('extensionsMenu');
    const form = document.getElementById('form_sheld');
    const fields = panel.querySelectorAll('[data-option]');
    const buttons = nav.querySelectorAll('button[data-go]');
    const margin = panel.querySelector('.st-cr-value');
    let frame = null;

    function refresh() {
        frame = null;
        if (!nav.isConnected) return;
        const destinations = reader.destinations();
        const hide = !destinations.available;
        if (nav.hidden !== hide) nav.hidden = hide;
        for (const button of buttons) {
            const disable = !destinations[button.dataset.go];
            if (button.disabled !== disable) button.disabled = disable;
        }
    }

    function schedule() {
        if (frame != null || signal.aborted || !nav.isConnected) return;
        if (settings.navigation === 'wand' && menu?.style.display === 'none') return;
        frame = requestAnimationFrame(refresh);
    }

    function render() {
        for (const field of fields) {
            const value = settings[field.dataset.option];
            if (field.type === 'checkbox') field.checked = value;
            else field.value = value;
        }
        margin.textContent = settings.gap + ' px';
        const pin = settings.navigation === 'pinned';
        if (pin !== (nav.parentElement === form?.parentElement)) reader.keepPosition();
        if (pin && nav.nextElementSibling !== form) form?.before(nav);
        if (settings.navigation === 'wand' && nav.parentElement !== menu) menu?.prepend(nav);
        if (settings.navigation === 'hidden') nav.remove();
        refresh();
    }

    panel.addEventListener('input', event => {
        if (event.target.dataset.option === 'gap') margin.textContent = event.target.value + ' px';
    }, { signal });
    panel.addEventListener('change', event => {
        const field = event.target;
        const key = field.dataset.option;
        if (!Object.hasOwn(defaults, key)) return;
        const value = field.type === 'checkbox' ? field.checked : field.type === 'range' ? field.valueAsNumber : field.value;
        Object.assign(settings, normalize({ ...settings, [key]: value }));
        if (key === 'open' || key === 'remember') reader.interrupt();
        persist(settings);
        render();
    }, { signal });
    panel.querySelector('.st-cr-reset').addEventListener('click', () => {
        Object.assign(settings, defaults);
        reader.reset();
        persist(settings);
        render();
    }, { signal });

    // 桌面点导航时保留输入框的光标和选区。键盘 Tab 仍可进入按钮。
    nav.addEventListener('mousedown', event => {
        if (event.button === 0) event.preventDefault();
    }, { signal });
    nav.addEventListener('click', event => {
        const button = event.target.closest('button[data-go]');
        if (button && !button.disabled) reader.navigate(button.dataset.go);
    }, { signal });
    document.getElementById('extensionsMenuButton')?.addEventListener('click', refresh, { signal });
    window.addEventListener('resize', schedule, { signal, passive: true });
    signal.addEventListener('abort', () => {
        if (frame != null) cancelAnimationFrame(frame);
        nav.remove();
        panel.remove();
    }, { once: true });
    document.getElementById('extensions_settings2')?.append(panel);
    render();
    return schedule;
}
